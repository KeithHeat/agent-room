import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import vm from 'node:vm'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startBrokerServer, boardFetch } from './identity_fixture.mjs'
import { callBroker } from '../broker/client.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const SHA = 'b'.repeat(40)
const BASELINE = '8fd54f6'

function mcpClient(pipePath, keyPath, agent = 'dsh') {
  const child = spawn(process.execPath, ['mcp/broker-mcp.mjs', `--agent=${agent}`], {
    cwd: repoRoot,
    env: { ...process.env, KEITH_BROKER_PIPE: pipePath, KEITH_BROKER_KEY: keyPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  let buf = ''
  let nextId = 1
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    }
  })
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)) }, 8000)
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return { child, rpc }
}

function sliceBetween(source, start, end) {
  const s = source.indexOf(start)
  const e = source.indexOf(end, s)
  assert.ok(s >= 0 && e > s, `function block boundaries missing: ${start}`)
  return source.slice(s, e)
}

test('P2-4 wiring: HTTP routes, bindings, wakeupFeedback, MCP tools, permissions and board UI markers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-wiring-'))
  const pipePath = process.platform === 'win32'
    ? String.raw`\\.\pipe\LOCAL\p2-wiring-` + crypto.randomUUID()
    : path.join(dir, 'broker.sock')
  const srv = await startBrokerServer({ baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false })
  t.after(async () => {
    try { await srv.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const url = (route) => new URL(route, srv.board.url)
  const reqHttp = async (method, route, body) => {
    const res = await boardFetch(url(route), {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const rawHttp = async (method, route) => {
    const res = await fetch(url(route), { method })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  // 1) /api/state exposes bindings (session_state, isolated_reason, isolated_at, binding_version, waitingCount)
  srv.store.ensureRoom('wire-room', 'Wiring Room')
  const now = Date.now()
  srv.store.run(
    'INSERT OR REPLACE INTO topic_bindings(room_id,agent,native_session_id,session_state,isolated_reason,isolated_at,binding_version,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    'wire-room', 'dsh', 'sess-wire-1', 'isolated', 'lease_lost_unknown', now - 5000, 2, now
  )
  srv.store.run(
    'INSERT INTO tasks(task_id,root_task_id,room_id,origin_agent,target_agent,prompt,exec_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    't-wait', 't-wait', 'wire-room', 'keith', 'dsh', 'waiting task', 'queued', now, now
  )
  const stateRes = await reqHttp('GET', '/api/state?roomId=wire-room')
  assert.equal(stateRes.status, 200)
  assert.ok(Array.isArray(stateRes.body.bindings), 'bindings must be present')
  assert.ok(Array.isArray(stateRes.body.roomBindings), 'roomBindings alias must be present')
  const binding = stateRes.body.bindings.find((b) => b.agent === 'dsh')
  assert.ok(binding, 'bindings must include dsh binding')
  assert.equal(binding.session_state, 'isolated')
  assert.equal(binding.isolated_reason, 'lease_lost_unknown')
  assert.equal(binding.isolated_at, now - 5000)
  assert.equal(binding.binding_version, 2)
  assert.equal(binding.waitingCount, 1)

  // 2) /api/post returns wakeupFeedback per @ target
  const postRes = await reqHttp('POST', '/api/post', { roomId: 'wire-room', content: '@dsh 请恢复后处理', mentions: ['dsh'] })
  assert.equal(postRes.status, 200)
  assert.equal(postRes.body.ok, true)
  assert.ok(Array.isArray(postRes.body.wakeupFeedback))
  const fb = postRes.body.wakeupFeedback.find((f) => f.agent === 'dsh')
  assert.ok(fb, 'wakeupFeedback must include mentioned agent')
  assert.equal(fb.status, 'isolated_blocked')
  assert.equal(fb.reason, 'lease_lost_unknown')
  assert.equal(fb.waitingCount, 2)
  const postedMsgId = postRes.body.posted.msgId
  const postRes2 = await reqHttp('POST', '/api/post', { roomId: 'wire-room', content: '@codex 看一下', mentions: ['codex'] })
  assert.equal(postRes2.status, 200)
  const fb2 = postRes2.body.wakeupFeedback.find((f) => f.agent === 'codex')
  assert.ok(fb2, 'wakeupFeedback must include codex')
  assert.ok(['idle_waking', 'busy_queued', 'offline_retrying'].includes(fb2.status), `unexpected codex feedback ${fb2.status}`)

  // 3) message_deliveries ledger over HTTP + auth gates on new GET routes
  for (const route of ['/api/deliveries', '/api/tasks/t-ctx/context', '/api/contracts', '/api/contracts/c-wire', '/api/collab/conflicts?project=p']) {
    assert.equal((await rawHttp('GET', route)).status, 401, `GET ${route} must require auth`)
  }
  const delRes = await reqHttp('GET', `/api/deliveries?msgId=${postedMsgId}&roomId=wire-room&agent=dsh`)
  assert.equal(delRes.status, 200)
  assert.equal(delRes.body.ok, true)
  assert.ok(Array.isArray(delRes.body.deliveries))
  assert.equal(delRes.body.deliveries.length, 1)
  const delivery = delRes.body.deliveries[0]
  assert.equal(delivery.agent, 'dsh')
  assert.equal(delivery.msgId, postedMsgId)
  assert.equal(delivery.deliveryStatus, 'queued')
  assert.equal(delivery.wakeupStatus, 'failed')
  assert.equal(delivery.reason, 'isolated_blocked')
  assert.equal(delivery.acked, false)

  // 4) task_context HTTP: PUT set/get + injectionText + merge + auth/impersonation gates
  srv.store.run(
    'INSERT INTO tasks(task_id,root_task_id,room_id,origin_agent,target_agent,prompt,exec_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    't-ctx', 't-ctx', 'wire-room', 'keith', 'dsh', 'context task', 'queued', now, now
  )
  const ctxSpoof = await reqHttp('PUT', '/api/tasks/t-ctx/context', { actor: 'antigravity', goal: 'hijack' })
  assert.equal(ctxSpoof.status, 403)
  assert.equal(ctxSpoof.body.code, 'FORBIDDEN_IMPERSONATION')
  const ctxSet = await reqHttp('PUT', '/api/tasks/t-ctx/context', {
    roomId: 'wire-room',
    packet: {
      goal: 'wire task context',
      writeScope: ['broker/server.mjs'],
      verifyCommands: ['node --test tests/p2_wiring_and_board.test.mjs'],
      reviewerAgent: 'antigravity',
    },
  })
  assert.equal(ctxSet.status, 200)
  assert.equal(ctxSet.body.ok, true)
  assert.equal(ctxSet.body.context.goal, 'wire task context')
  assert.deepEqual(ctxSet.body.context.writeScope, ['broker/server.mjs'])
  const ctxMerge = await reqHttp('PUT', '/api/tasks/t-ctx/context', {
    roomId: 'wire-room', stage: 'implemented', decisions: ['use wire'], blockers: ['awaiting review'],
  })
  assert.equal(ctxMerge.status, 200)
  assert.equal(ctxMerge.body.context.goal, 'wire task context')
  assert.equal(ctxMerge.body.context.stage, 'implemented')
  assert.deepEqual(ctxMerge.body.context.decisions, ['use wire'])
  const ctxGet = await reqHttp('GET', '/api/tasks/t-ctx/context?includeInjection=1')
  assert.equal(ctxGet.status, 200)
  assert.equal(ctxGet.body.context.goal, 'wire task context')
  assert.equal(typeof ctxGet.body.injection, 'string')
  assert.equal(typeof ctxGet.body.injectionText, 'string')
  assert.equal(ctxGet.body.injectionText, ctxGet.body.injection)
  assert.ok(ctxGet.body.injectionText.includes('wire task context'))
  assert.ok(ctxGet.body.injectionText.includes('broker/server.mjs'))
  const ctxGetPlain = await reqHttp('GET', '/api/tasks/t-ctx/context')
  assert.equal(ctxGetPlain.status, 200)
  assert.equal(typeof ctxGetPlain.body.injection, 'string')
  assert.equal(ctxGetPlain.body.injectionText, undefined)

  // 5) contracts HTTP: create draft -> PATCH update (diff + affectedTasks) -> GET item -> freeze
  const cSpoof = await reqHttp('POST', '/api/contracts', { actor: 'antigravity', contractId: 'c-spoof' })
  assert.equal(cSpoof.status, 403)
  assert.equal(cSpoof.body.code, 'FORBIDDEN_IMPERSONATION')
  const cCreate = await reqHttp('POST', '/api/contracts', {
    contractId: 'c-wire', version: 1, baseCommit: SHA, participants: ['dsh', 'codex'],
    interfaces: [{ name: 'wireApi' }], acceptanceTests: ['node --test tests/p2_wiring_and_board.test.mjs'], summary: 'wire contract',
  })
  assert.equal(cCreate.status, 200)
  assert.equal(cCreate.body.ok, true)
  assert.equal(cCreate.body.contract.status, 'draft')
  assert.equal(cCreate.body.contract.owner, 'keith')
  srv.store.run("UPDATE tasks SET contract_id='c-wire', contract_version=1 WHERE task_id='t-ctx'")
  const cPatchSpoof = await reqHttp('PATCH', '/api/contracts/c-wire', { actor: 'antigravity', summary: 'hijack' })
  assert.equal(cPatchSpoof.status, 403)
  assert.equal(cPatchSpoof.body.code, 'FORBIDDEN_IMPERSONATION')
  const cPatch = await reqHttp('PATCH', '/api/contracts/c-wire', { version: 1, summary: 'wire contract updated' })
  assert.equal(cPatch.status, 200)
  assert.equal(cPatch.body.ok, true)
  assert.equal(cPatch.body.contract.summary, 'wire contract updated')
  assert.ok(cPatch.body.diff.changedFields.includes('summary'))
  assert.ok(cPatch.body.affectedTaskIds.includes('t-ctx'))
  const cItem = await reqHttp('GET', '/api/contracts/c-wire')
  assert.equal(cItem.status, 200)
  assert.equal(cItem.body.contract.summary, 'wire contract updated')
  const cList = await reqHttp('GET', '/api/contracts?contractId=c-wire')
  assert.equal(cList.status, 200)
  assert.equal(cList.body.contracts.length, 1)
  const cFreezeFail = await reqHttp('POST', '/api/contracts/c-wire/freeze', { version: 1, frozenCommit: 'not-a-sha' })
  assert.equal(cFreezeFail.status, 400)
  assert.equal(cFreezeFail.body.code, 'INVALID_CONTRACT_FREEZE')
  const cFreeze = await reqHttp('POST', '/api/contracts/c-wire/freeze', { version: 1, frozenCommit: SHA })
  assert.equal(cFreeze.status, 200)
  assert.equal(cFreeze.body.ok, true)
  assert.equal(cFreeze.body.contract.status, 'frozen')
  assert.equal(cFreeze.body.contract.frozenCommit, SHA)
  const cFreezeAgain = await reqHttp('POST', '/api/contracts/c-wire/freeze', { version: 1, frozenCommit: SHA })
  assert.equal(cFreezeAgain.status, 409)
  assert.equal(cFreezeAgain.body.code, 'CONTRACT_ALREADY_FROZEN')

  // 6) write claims HTTP: POST /api/collab/claims/extend + GET /api/collab/conflicts
  const claim = srv.collabCenter.claimWrite({
    ownerAgent: 'dsh', project: 'agent-room-wire', repoPath: path.join(dir, 'repo'),
    worktreePath: path.join(dir, 'wt'), branch: 'feat/wire', scope: ['broker/server.mjs'],
    roomId: 'wire-room',
  })
  const claimId = claim.claim.claimId
  const extSpoof = await reqHttp('POST', '/api/collab/claims/extend', { claimId, addScope: ['broker/extra.mjs'], actor: 'antigravity' })
  assert.equal(extSpoof.status, 403)
  assert.equal(extSpoof.body.code, 'FORBIDDEN_IMPERSONATION')
  const ext = await reqHttp('POST', '/api/collab/claims/extend', { claimId, addScope: ['broker/extra.mjs'], reason: 'wiring test' })
  assert.equal(ext.status, 200)
  assert.equal(ext.body.ok, true)
  assert.ok(ext.body.claim.scope.includes('broker/extra.mjs'))
  const conflicts = await reqHttp('GET', '/api/collab/conflicts?project=agent-room-wire&scope=broker%2Fextra.mjs')
  assert.equal(conflicts.status, 200)
  assert.equal(conflicts.body.ok, true)
  assert.ok(Array.isArray(conflicts.body.conflicts))
  assert.ok(conflicts.body.conflicts.some((c) => c.claimId === claimId && c.overlappingScope.includes('broker/extra.mjs')))

  // 7) Named Pipe: normal calls for every new handler + legacy permission and impersonation interception
  const pipeCodex = (action, payload) => callBroker({ pipePath, keyPath: srv.keyPath, agent: 'codex', action, payload })
  const pipeDsh = (action, payload) => callBroker({ pipePath, keyPath: srv.keyPath, agent: 'dsh', action, payload })
  const pContextSet = await pipeCodex('task_context_set', { taskId: 't-ctx', stage: 'pipe-configured', roomId: 'wire-room' })
  assert.equal(pContextSet.ok, true)
  assert.equal(pContextSet.data.stage, 'pipe-configured')
  const pContextGet = await pipeCodex('task_context_get', { taskId: 't-ctx', includeInjection: true })
  assert.equal(pContextGet.ok, true)
  assert.equal(typeof pContextGet.data.injectionText, 'string')
  assert.ok(pContextGet.data.injectionText.includes('wire task context'))
  const pContractCreate = await pipeCodex('contract_create', { contractId: 'c-pipe', version: 1, baseCommit: SHA, acceptanceTests: ['node --test'], summary: 'pipe contract' })
  assert.equal(pContractCreate.ok, true)
  assert.equal(pContractCreate.data.status, 'draft')
  assert.equal(pContractCreate.data.owner, 'codex')
  const pContractUpdate = await pipeCodex('contract_update', { contractId: 'c-pipe', version: 1, summary: 'pipe contract updated' })
  assert.equal(pContractUpdate.ok, true)
  assert.equal(pContractUpdate.data.contract.summary, 'pipe contract updated')
  assert.ok(pContractUpdate.data.diff.changedFields.includes('summary'))
  const pContractGet = await pipeCodex('contract_get', { contractId: 'c-pipe', version: 1 })
  assert.equal(pContractGet.ok, true)
  assert.equal(pContractGet.data.contract.summary, 'pipe contract updated')
  const pContractList = await pipeCodex('contract_list', { contractId: 'c-pipe' })
  assert.equal(pContractList.ok, true)
  assert.equal(pContractList.data.contracts.length, 1)
  const pContractFreeze = await pipeCodex('contract_freeze', { contractId: 'c-pipe', version: 1, frozenCommit: SHA })
  assert.equal(pContractFreeze.ok, true)
  assert.equal(pContractFreeze.data.status, 'frozen')
  const pCollabState = await pipeCodex('task_collab_state', { taskId: 't-ctx', collabState: 'reviewing' })
  assert.equal(pCollabState.ok, true)
  assert.equal(pCollabState.data.collabState, 'reviewing')
  const pDeliveries = await pipeCodex('message_deliveries', { roomId: 'wire-room' })
  assert.equal(pDeliveries.ok, true)
  assert.ok(pDeliveries.data.deliveries.some((d) => d.agent === 'dsh'))
  const pConflicts = await pipeCodex('write_conflicts', { project: 'agent-room-wire', scope: ['broker/extra.mjs'] })
  assert.equal(pConflicts.ok, true)
  assert.ok(pConflicts.data.conflicts.some((c) => c.claimId === claimId))
  const pExtend = await pipeDsh('write_extend', { claimId, addScope: ['broker/pipe-extra.mjs'], reason: 'pipe extend' })
  assert.equal(pExtend.ok, true)
  assert.ok(pExtend.data.claim.scope.includes('broker/pipe-extra.mjs'))
  const pLegacyAdmin = await pipeCodex('room_pause', { roomId: 'wire-room', reason: 'nope' })
  assert.equal(pLegacyAdmin.ok, false)
  assert.equal(pLegacyAdmin.error.status, 403)
  assert.equal(pLegacyAdmin.error.code, 'LEGACY_PRIVILEGE_DENIED')
  const pImpersonate = await pipeCodex('task_context_set', { taskId: 't-ctx', goal: 'hijack', actor: 'antigravity' })
  assert.equal(pImpersonate.ok, false)
  assert.equal(pImpersonate.error.status, 403)
  assert.equal(pImpersonate.error.code, 'FORBIDDEN_IMPERSONATION')

  // 8) MCP: all 10 new tools exposed and callable end-to-end + permission interception
  const { child, rpc } = mcpClient(pipePath, srv.keyPath, 'dsh')
  t.after(() => { try { child.kill() } catch {} })
  const listed = await rpc('tools/list')
  assert.equal(listed.result.tools.length, 39)
  const names = listed.result.tools.map((x) => x.name)
  for (const name of ['task_context_set', 'task_context_get', 'contract_create', 'contract_update', 'contract_freeze', 'contract_list', 'write_extend', 'write_conflicts', 'message_deliveries', 'task_collab_state']) {
    assert.ok(names.includes(name), `MCP tools/list missing ${name}`)
  }
  const tool = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args })
    assert.ok(r.result, `MCP ${name} no result`)
    const parsed = JSON.parse(r.result.content[0].text)
    return { isError: r.result.isError, parsed }
  }
  const mCtxSet = await tool('task_context_set', { taskId: 't-ctx', stage: 'mcp-configured', decisions: ['mcp decision'] })
  assert.equal(mCtxSet.isError, false)
  assert.equal(mCtxSet.parsed.ok, true)
  assert.equal(mCtxSet.parsed.data.stage, 'mcp-configured')
  const mCtxGet = await tool('task_context_get', { taskId: 't-ctx', includeInjection: true })
  assert.equal(mCtxGet.isError, false)
  assert.ok(mCtxGet.parsed.data.injectionText.includes('wire task context'))
  const mCctxCreate = await tool('contract_create', { contractId: 'c-mcp', version: 1, baseCommit: SHA, acceptanceTests: ['node --test'], summary: 'mcp contract' })
  assert.equal(mCctxCreate.isError, false)
  assert.equal(mCctxCreate.parsed.data.status, 'draft')
  assert.equal(mCctxCreate.parsed.data.owner, 'dsh')
  const mCtxUpdate = await tool('contract_update', { contractId: 'c-mcp', version: 1, summary: 'mcp contract updated' })
  assert.equal(mCtxUpdate.isError, false)
  assert.equal(mCtxUpdate.parsed.data.contract.summary, 'mcp contract updated')
  assert.ok(mCtxUpdate.parsed.data.diff.changedFields.includes('summary'))
  const mCtxFreeze = await tool('contract_freeze', { contractId: 'c-mcp', version: 1, frozenCommit: SHA })
  assert.equal(mCtxFreeze.isError, false)
  assert.equal(mCtxFreeze.parsed.data.status, 'frozen')
  const mCtxFreezeBad = await tool('contract_freeze', { contractId: 'c-mcp', version: 1, frozenCommit: 'bad' })
  assert.equal(mCtxFreezeBad.isError, true)
  assert.equal(mCtxFreezeBad.parsed.error.code, 'CONTRACT_ALREADY_FROZEN')
  const mContractList = await tool('contract_list', { contractId: 'c-wire' })
  assert.equal(mContractList.isError, false)
  assert.equal(mContractList.parsed.data.contracts.length, 1)
  const mExtend = await tool('write_extend', { claimId, addScope: ['broker/mcp-extra.mjs'], reason: 'mcp extend' })
  assert.equal(mExtend.isError, false)
  assert.ok(mExtend.parsed.data.claim.scope.includes('broker/mcp-extra.mjs'))
  const mConflicts = await tool('write_conflicts', { project: 'agent-room-wire', scope: ['broker/extra.mjs'] })
  assert.equal(mConflicts.isError, false)
  assert.ok(Array.isArray(mConflicts.parsed.data.conflicts))
  const mDeliveries = await tool('message_deliveries', { roomId: 'wire-room' })
  assert.equal(mDeliveries.isError, false)
  assert.ok(mDeliveries.parsed.data.deliveries.some((d) => d.agent === 'dsh'))
  const mCollabState = await tool('task_collab_state', { taskId: 't-ctx', collabState: 'blocked', blockedReason: 'waiting wire', blockedOwner: 'dsh', unblockCondition: 'claim released' })
  assert.equal(mCollabState.isError, false)
  assert.equal(mCollabState.parsed.data.collabState, 'blocked')
  assert.equal(mCollabState.parsed.data.blockedReason, 'waiting wire')
  const mImpersonate = await tool('task_context_set', { taskId: 't-ctx', goal: 'hijack', actor: 'antigravity' })
  assert.equal(mImpersonate.isError, true)
  assert.equal(mImpersonate.parsed.error.code, 'FORBIDDEN_IMPERSONATION')
  child.kill()

  // 9) Board UI: static markers + real DOM behavior of feedback/isolation-banner helpers + collaboration center untouched
  const uiJs = await (await boardFetch(url('/app.js'))).text()
  for (const marker of [
    '/api/sessions/recover', '/api/sessions/new', 'wakeupFeedback', 'describeWakeupFeedback',
    'renderIsolationBanner', 'abIsolatedBanner', '恢复原会话', '新建会话', '原因：', '等待任务：',
    '空闲唤醒', '忙碌排队', '隔离阻塞', '离线重试', '限流', '新会话',
  ]) {
    assert.ok(uiJs.includes(marker), `app.js missing ${marker}`)
  }
  assert.ok(uiJs.includes('.bindings ||'), 'refresh must read state bindings')
  assert.ok(uiJs.includes('[data-new-session='), 'data-new-session compatibility selector missing')
  assert.equal(uiJs.includes('window.prompt('), false)
  assert.equal(uiJs.includes('alert('), false)

  const norm = (s) => s.replace(/\r\n/g, '\n')
  const currentCollab = sliceBetween(norm(uiJs), 'function renderCollabOverview(host, data) {', 'async function refreshCollabOverview() {')
  let baselineApp = null
  try {
    baselineApp = execFileSync('git', ['-C', repoRoot, 'show', `${BASELINE}:broker/board-ui/app.js`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    baselineApp = null
  }
  if (baselineApp) {
    const baselineCollab = sliceBetween(norm(baselineApp), 'function renderCollabOverview(host, data) {', 'async function refreshCollabOverview() {')
    assert.equal(currentCollab, baselineCollab, 'renderCollabOverview must remain byte-identical to baseline')
  } else {
    assert.ok(currentCollab.includes('renderCollabOverview(host, data)'), 'shallow/orphan repo must still preserve renderCollabOverview')
  }

  // DOM smoke test extracted from app.js (no real browser): banner + onclick recovery/new-session calls
  const fnSource = sliceBetween(uiJs, 'function describeWakeupFeedback(items) {', 'async function sendMsg() {')
  const toasts = [], apiCalls = []
  let bannerEl = null
  const feedWrap = { firstChild: null, children: [], insertBefore(el) { this.firstChild = el; this.children.unshift(el); bannerEl = el } }
  const makeEl = () => ({
    id: '', type: '', className: '', style: { cssText: '' }, children: [], textContent: '', attrs: {}, onclick: null,
    setAttribute(k, v) { this.attrs[k] = v },
    appendChild(c) { this.children.push(c) },
    remove() { bannerEl = null },
  })
  const sandbox = {
    role: (a) => ({ label: String(a || '') }),
    document: {
      querySelector: (sel) => (sel === '.feed-wrap' ? feedWrap : null),
      getElementById: (id) => (bannerEl && bannerEl.id === id ? bannerEl : null),
      createElement: () => makeEl(),
    },
    currentRoom: 'wire-room',
    lastEtag: '',
    toast: (m, k) => toasts.push({ m, k }),
    api: async (p, opts) => { apiCalls.push({ path: p, opts }); return { ok: true } },
    refresh: async () => {},
  }
  vm.createContext(sandbox)
  vm.runInContext(fnSource, sandbox, { filename: 'board-ui/app.js#p2-4-extract' })
  const described = sandbox.describeWakeupFeedback([
    { agent: 'dsh', status: 'idle_waking' },
    { agent: 'codex', status: 'busy_queued', waitingCount: 2 },
    { agent: 'muse', status: 'isolated_blocked', reason: 'lease_lost_unknown', waitingCount: 3 },
    { agent: 'antigravity', status: 'offline_retrying', reason: 'heartbeat_stale', waitingCount: 1 },
    { agent: 'codex', status: 'throttled', reason: 'wakeup_rate_limited' },
  ])
  assert.deepEqual(described, [
    'dsh：空闲唤醒',
    'codex：忙碌排队（待处理 2）',
    'muse：隔离阻塞（lease_lost_unknown，等待 3）',
    'antigravity：离线重试（heartbeat_stale）',
    'codex：限流（wakeup_rate_limited）',
  ])
  sandbox.renderIsolationBanner([
    { agent: 'dsh', session_state: 'isolated', isolated_reason: 'lease_lost_unknown', isolated_at: now, binding_version: 2, waitingCount: 3 },
  ])
  assert.ok(bannerEl, 'isolation banner must be inserted into .feed-wrap')
  assert.equal(bannerEl.id, 'abIsolatedBanner')
  assert.equal(bannerEl.attrs.role, 'status')
  assert.ok(bannerEl.children[0].textContent.includes('隔离态会话需要恢复或新建'))
  const row = bannerEl.children[1]
  assert.ok(row.children[0].textContent.includes('dsh'))
  assert.ok(row.children[0].textContent.includes('lease_lost_unknown'))
  assert.ok(row.children[0].textContent.includes('等待任务：3'))
  assert.equal(row.children[1].textContent, '恢复原会话')
  assert.equal(row.children[2].textContent, '新建会话')
  await row.children[1].onclick()
  assert.equal(apiCalls[0].path, '/api/sessions/recover')
  assert.deepEqual(JSON.parse(apiCalls[0].opts.body), { roomId: 'wire-room', agent: 'dsh', expectedVersion: 2, mode: 'manual' })
  assert.ok(toasts.some((x) => x.m.includes('已恢复')))
  await row.children[2].onclick()
  assert.equal(apiCalls[1].path, '/api/sessions/new')
  assert.deepEqual(JSON.parse(apiCalls[1].opts.body), { roomId: 'wire-room', agent: 'dsh' })
  assert.ok(toasts.some((x) => x.m.includes('新建会话')))
  sandbox.renderIsolationBanner([])
  assert.equal(bannerEl, null, 'banner must be removed when no agent is isolated')
})
