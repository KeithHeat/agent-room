import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createControlService } from '../broker/control_service.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'
import { resolveAuthActor } from '../broker/auth.mjs'
import { CURRENT_MODEL_FALLBACKS } from '../broker/model_selection.mjs'
import vm from 'node:vm'

test('INT-01: POST /api/sessions/new enforces admin auth, clears session and preserves model', async (t) => {
  const store = createStore(':memory:')
  t.after(() => store.close())
  store.ensureRoom('r-new')
  store.saveBinding('r-new', 'codex', 'codex-old-sid', { model: 'gpt-6.3-astra@high' })
  const before = store.getBinding('r-new', 'codex')
  assert.equal(before.binding_version, 1)

  const keithToken = randomUUID(), codexToken = randomUUID(), legacyKey = randomUUID()
  const hash = (s) => createHash('sha256').update(s).digest('hex')
  const keyStore = {
    version: 1,
    allowLegacySharedKey: true,
    keys: [
      { agent: 'keith', keyId: 'k-keith', tokenHash: hash(keithToken), revokedAt: null, scopes: ['room:read', 'room:post', 'control:admin'] },
      { agent: 'codex', keyId: 'k-codex', tokenHash: hash(codexToken), revokedAt: null, scopes: ['room:read', 'room:post'] },
    ],
  }
  const controlService = createControlService({ store, diagLog: null })
  const board = await startBoardHttpServer({
    port: 0,
    store,
    router: {},
    dispatcher: {},
    controlService,
    diagLog: null,
    authenticate: (tok) => resolveAuthActor(tok, tok === legacyKey ? 'dsh' : null, keyStore, legacyKey),
  })
  t.after(() => board.close())

  const post = (tok, body) => fetch(new URL('/api/sessions/new', board.url), {
    method: 'POST',
    headers: tok ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok } : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  // Unauthenticated -> 401
  assert.equal((await post(null, { roomId: 'r-new', agent: 'codex' })).status, 401)
  // Legacy shared key -> 403 LEGACY_PRIVILEGE_DENIED
  const legRes = await post(legacyKey, { roomId: 'r-new', agent: 'codex' })
  assert.equal(legRes.status, 403)
  assert.equal((await legRes.json()).code, 'LEGACY_PRIVILEGE_DENIED')
  // Non-admin agent -> 403
  assert.equal((await post(codexToken, { roomId: 'r-new', agent: 'codex' })).status, 403)
  // Keith admin -> 200, clears native_session_id, bumps version, preserves model
  const okRes = await post(keithToken, { roomId: 'r-new', agent: 'codex' })
  assert.equal(okRes.status, 200)
  const data = await okRes.json()
  assert.equal(data.ok, true)
  assert.equal(data.previousSessionId, 'codex-old-sid')
  assert.equal(data.sessionId, null)
  assert.equal(data.model, 'gpt-6.3-astra@high')
  assert.equal(data.bindingVersion, 2)
  const after = store.getBinding('r-new', 'codex')
  assert.equal(after.native_session_id, '')
  assert.equal(after.model, 'gpt-6.3-astra@high')
  assert.equal(after.session_state, 'idle')
  assert.equal(after.binding_version, 2)
})

test('INT-02: Antigravity dispatcher inherits recent/current model instead of downgrading to flash_lite', async (t) => {
  const store = createStore(':memory:')
  t.after(() => store.close())
  const router = createRouter(store, createLeaseWorktree(store))
  store.ensureRoom('r-prev')
  store.ensureRoom('r-fresh')
  // Simulate another room holding Keith's recent Antigravity model selection
  store.saveBinding('r-prev', 'antigravity', 'agy-prev-1', { model: 'gemini-4-neon-medium' })

  const seenModels = []
  const dispatcher = createLocalDispatcher({
    store,
    router,
    diagLog: null,
    adapters: {
      antigravity: async ({ model, onSessionCreated }) => {
        seenModels.push(model)
        onSessionCreated?.('agy-fresh-1')
        return { conversationId: 'agy-fresh-1', resultText: 'ok', evidence: { timestamp: Date.now(), pid: process.pid } }
      },
    },
  })
  dispatcher.scheduler.start()
  t.after(() => dispatcher.scheduler.stop())
  const task = router.dispatchTask({ roomId: 'r-fresh', sender: 'dsh', targetAgent: 'antigravity', prompt: 'check' })
  await dispatcher.runTaskAsync(task.taskId)
  assert.deepEqual(seenModels, ['gemini-4-neon-medium'])
  assert.notEqual(seenModels[0], 'flash_lite')

  // Brand-new store with zero prior bindings falls back to CURRENT_MODEL_FALLBACKS.antigravity (never flash_lite)
  const freshStore = createStore(':memory:')
  t.after(() => freshStore.close())
  const freshRouter = createRouter(freshStore, createLeaseWorktree(freshStore))
  freshStore.ensureRoom('r-brand-new')
  const brandNewModels = []
  const freshDisp = createLocalDispatcher({
    store: freshStore,
    router: freshRouter,
    diagLog: null,
    adapters: {
      antigravity: async ({ model, onSessionCreated }) => {
        brandNewModels.push(model)
        onSessionCreated?.('agy-brand-new-1')
        return { conversationId: 'agy-brand-new-1', resultText: 'ok', evidence: { timestamp: Date.now(), pid: process.pid } }
      },
    },
  })
  freshDisp.scheduler.start()
  t.after(() => freshDisp.scheduler.stop())
  const t2 = freshRouter.dispatchTask({ roomId: 'r-brand-new', sender: 'codex', targetAgent: 'antigravity', prompt: 'hello' })
  await freshDisp.runTaskAsync(t2.taskId)
  assert.deepEqual(brandNewModels, [CURRENT_MODEL_FALLBACKS.antigravity])
  assert.notEqual(brandNewModels[0], 'flash_lite')
})

test('INT-03: Board UI app.js wires explicit /pause, /api/sessions/new and Bearer auth header', () => {
  const appJs = fs.readFileSync(new URL('../broker/board-ui/app.js', import.meta.url), 'utf8')
  assert.ok(appJs.includes("'/pause'"), 'STOP ALL should call explicit /api/rooms/:id/pause')
  assert.ok(appJs.includes("'/api/sessions/new'"), 'UI should wire explicit new_session button')
  assert.ok(appJs.includes("'Bearer ' + boardAuthToken"), 'api() should forward Bearer auth token when present')
})

test('INT-04: Pre-Phase-1 DB migration is one-time, preserves data, and stays clean across restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-int-mig-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'broker.db')

  // Seed a realistic pre-Phase-1 database (without session_state, binding_version, migration_markers, wakeup_events)
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE rooms(room_id TEXT PRIMARY KEY,title TEXT,status TEXT DEFAULT 'active',round_count INTEGER DEFAULT 0,wakeup_count INTEGER DEFAULT 0,created_at INTEGER);
    CREATE TABLE topic_bindings(room_id TEXT,agent TEXT,native_session_id TEXT,model TEXT,workspace_cwd TEXT,updated_at INTEGER,PRIMARY KEY(room_id,agent));
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY,room_id TEXT,origin_agent TEXT,target_agent TEXT,target_session_id TEXT,exec_status TEXT,created_at INTEGER,updated_at INTEGER);
    INSERT INTO rooms VALUES('main-group','Main','active',0,0,1000);
    INSERT INTO topic_bindings VALUES('main-group','antigravity','agy-legacy-1','gemini-4-neon-high',NULL,1000);
    INSERT INTO topic_bindings VALUES('main-group','codex','codex-legacy-1','gpt-6.3-astra',NULL,1000);
  `)
  raw.close()

  // First open: migrates schema & marks one-time migration
  const s1 = createStore(dbPath)
  const agy1 = s1.getBinding('main-group', 'antigravity')
  assert.equal(agy1.native_session_id, 'agy-legacy-1')
  assert.equal(agy1.model, 'gemini-4-neon-high')
  assert.equal(agy1.session_state, 'idle')
  assert.equal(agy1.binding_version, 1)
  assert.ok(s1.get("SELECT key FROM migration_markers WHERE key='legacy_unknown_isolated_migrated'"))
  s1.recordWakeupEvent({ roomId: 'main-group', sender: 'codex', targets: ['dsh'], kind: 'direct' })
  assert.equal(s1.countWakeupWindow({ roomId: 'main-group', sender: 'codex', kind: 'direct' }), 1)
  // Explicitly reset codex session
  const reset = s1.resetSessionBinding('main-group', 'codex', { model: 'gpt-6.3-astra' })
  assert.equal(reset.bindingVersion, 2)
  s1.close()

  // Restart open: preserves all rows, never re-runs migration or mis-isolates reset session
  const s2 = createStore(dbPath)
  try {
    const codex2 = s2.getBinding('main-group', 'codex')
    assert.equal(codex2.native_session_id, '')
    assert.equal(codex2.session_state, 'idle')
    assert.equal(codex2.binding_version, 2)
    assert.equal(s2.countWakeupWindow({ roomId: 'main-group', sender: 'codex', kind: 'direct' }), 1)
  } finally {
    s2.close()
  }
})
/* ---- Board UI 401 auth UX（看板 401 鉴权体验） ---- */

function extractAppJsBlock(source, startMarker, tail) {
  const idx = source.indexOf(startMarker)
  assert.ok(idx >= 0, 'marker not found: ' + startMarker)
  const brace = source.indexOf('{', idx)
  let depth = 0
  for (let i = brace; i < source.length; i++) {
    const c = source[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return source.slice(idx, i + 1) + tail
    }
  }
  throw new Error('unbalanced braces for: ' + startMarker)
}

function makeMemoryStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: (k) => { m.delete(k) },
    peek: (k) => (m.has(k) ? m.get(k) : null),
  }
}

function buildBoardAppVm(appJs, { promptImpl, fetchImpl, urlToken = null, storedToken = null, legacyToken = null, documentImpl = undefined }) {
  const boardAuthTokenBlock = extractAppJsBlock(appJs, 'let boardAuthToken = (() => {', ')();')
  const reqTokenBlock = 'let pendingTokenPrompt = null;\n' + extractAppJsBlock(appJs, 'const requestBoardToken = () => {', ';')
  const apiBlock = extractAppJsBlock(appJs, 'const api = async (p, opts) => {', ';')
  const localStorage = makeMemoryStorage()
  const sessionStorage = makeMemoryStorage()
  if (storedToken) localStorage.setItem('ab_board_token', storedToken)
  if (legacyToken) sessionStorage.setItem('ab_board_token', legacyToken)
  const search = urlToken ? '?token=' + encodeURIComponent(urlToken) : ''
  const sandbox = {
    URL, URLSearchParams, Headers,
    URL_PARAMS: new URLSearchParams(search),
    location: { href: 'http://board.local/' + search, search, pathname: '/' },
    history: { replaceState: () => {} },
    localStorage, sessionStorage,
    window: { prompt: promptImpl },
    document: documentImpl,
    fetch: fetchImpl,
    MOCK_MODE: false,
    mockApi: () => { throw new Error('mockApi should not be reached') },
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(
    boardAuthTokenBlock + '\n' + reqTokenBlock + '\n' + apiBlock + '\n;globalThis.__api = api; globalThis.__getToken = () => boardAuthToken;',
    ctx
  )
  return { ctx, localStorage, sessionStorage }
}

test('INT-05: Board UI persists board token to localStorage and migrates legacy sessionStorage', () => {
  const appJs = fs.readFileSync(new URL('../broker/board-ui/app.js', import.meta.url), 'utf8')

  const fromUrl = buildBoardAppVm(appJs, { promptImpl: () => '', fetchImpl: async () => { throw new Error('no fetch') }, urlToken: 'url-tok' })
  assert.equal(fromUrl.ctx.__getToken(), 'url-tok')
  assert.equal(fromUrl.localStorage.peek('ab_board_token'), 'url-tok')

  const fromLocal = buildBoardAppVm(appJs, { promptImpl: () => '', fetchImpl: async () => { throw new Error('no fetch') }, storedToken: 'local-tok', legacyToken: 'legacy-tok' })
  assert.equal(fromLocal.ctx.__getToken(), 'local-tok')

  const fromLegacy = buildBoardAppVm(appJs, { promptImpl: () => '', fetchImpl: async () => { throw new Error('no fetch') }, legacyToken: 'legacy-tok' })
  assert.equal(fromLegacy.ctx.__getToken(), 'legacy-tok')
  assert.equal(fromLegacy.localStorage.peek('ab_board_token'), 'legacy-tok')
})

test('INT-06: Board UI prompts for token on 401, auto-retries once and succeeds', async () => {
  const appJs = fs.readFileSync(new URL('../broker/board-ui/app.js', import.meta.url), 'utf8')
  let calls = 0
  let secondAuth = null
  const fetchImpl = async (p, opts) => {
    calls++
    if (calls === 1) return { status: 401, ok: false, text: async () => '{"ok":false,"error":"unauthorized"}' }
    secondAuth = opts && opts.headers ? opts.headers.get('Authorization') : null
    return { status: 200, ok: true, text: async () => '{"ok":true,"items":[]}' }
  }
  const { ctx, localStorage } = buildBoardAppVm(appJs, { promptImpl: () => 'fresh-tok', fetchImpl })
  const r = await ctx.__api('/api/rooms')
  assert.equal(r.ok, true)
  assert.equal(calls, 2)
  assert.equal(secondAuth, 'Bearer fresh-tok')
  assert.equal(localStorage.peek('ab_board_token'), 'fresh-tok')
  assert.equal(ctx.__getToken(), 'fresh-tok')
})

test('INT-07: Board UI clears invalid token when retry still returns 401', async () => {
  const appJs = fs.readFileSync(new URL('../broker/board-ui/app.js', import.meta.url), 'utf8')
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return { status: 401, ok: false, text: async () => '{"ok":false,"error":"unauthorized"}' }
  }
  const { ctx, localStorage } = buildBoardAppVm(appJs, { promptImpl: () => 'bad-tok', fetchImpl })
  const r = await ctx.__api('/api/rooms')
  assert.equal(r.ok, false)
  assert.match(r.error, /无效/)
  assert.equal(calls, 2)
  assert.equal(localStorage.peek('ab_board_token'), null)
  assert.equal(ctx.__getToken(), '')
})

test('INT-08: Board UI skips retry when token prompt is cancelled', async () => {
  const appJs = fs.readFileSync(new URL('../broker/board-ui/app.js', import.meta.url), 'utf8')
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return { status: 401, ok: false, text: async () => '{"ok":false,"error":"unauthorized"}' }
  }
  const { ctx, localStorage } = buildBoardAppVm(appJs, { promptImpl: () => null, fetchImpl })
  const r = await ctx.__api('/api/rooms')
  assert.equal(r.ok, false)
  assert.equal(calls, 1)
  assert.equal(localStorage.peek('ab_board_token'), null)
})

test('INT-09: Board UI uses DOM auth modal when document.body exists (WebView/iframe safe without window.prompt)', async () => {
  const appJs = fs.readFileSync(new URL('../broker/board-ui/app.js', import.meta.url), 'utf8')
  const nodes = []
  const makeEl = (tag) => {
    const el = {
      tag,
      id: '',
      style: { cssText: '' },
      children: [],
      value: '',
      appendChild(c) { this.children.push(c); return c },
      remove() { this.removed = true },
      focus() {},
    }
    nodes.push(el)
    return el
  }
  const body = makeEl('body')
  const documentImpl = {
    body,
    getElementById: () => null,
    createElement: makeEl,
  }
  let calls = 0
  let secondAuth = null
  const fetchImpl = async (p, opts) => {
    calls++
    if (calls === 1) return { status: 401, ok: false, text: async () => '{"ok":false,"error":"unauthorized"}' }
    secondAuth = opts && opts.headers ? opts.headers.get('Authorization') : null
    return { status: 200, ok: true, text: async () => '{"ok":true,"msgId":99}' }
  }
  const { ctx, localStorage } = buildBoardAppVm(appJs, { promptImpl: undefined, fetchImpl, documentImpl })
  const pending = ctx.__api('/api/post', { method: 'POST', body: '{}' })
  await new Promise((r) => setTimeout(r, 10))
  const input = nodes.find((n) => n.tag === 'input')
  const okBtn = nodes.find((n) => n.tag === 'button' && n.textContent === '确认并重试')
  assert.ok(input && okBtn, 'DOM auth modal input and submit button should mount')
  input.value = 'webview-tok'
  okBtn.onclick()
  const r = await pending
  assert.equal(r.ok, true)
  assert.equal(calls, 2)
  assert.equal(secondAuth, 'Bearer webview-tok')
  assert.equal(localStorage.peek('ab_board_token'), 'webview-tok')
})
