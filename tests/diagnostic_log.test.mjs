import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDiagnosticLogger, redactDiagText, maskDiagSessionId, summarizeDiagFailure, formatProcessFailure, installProcessDiagnostics, DEFAULT_DIAG_MAX_BYTES, DEFAULT_DIAG_MAX_ARCHIVES } from '../core/diagnostic_log.mjs'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createControlService } from '../broker/control_service.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { executeCodexTask } from '../adapters/codex/adapter.mjs'
import { executeDshTask } from '../adapters/dsh/adapter.mjs'
import { inspectAntigravitySidecar, probeAntigravitySidecar } from '../adapters/antigravity/adapter.mjs'
import { createAntigravitySidecarBridge } from '../plugins/antigravity-agent-room/sidecars/bridge/main.mjs'

const PROMPT = 'PROMPT_SECRET_7c1e_do_not_log_this_sentence'
const CSRF = 'csrf-secret-82a5b9d1f4'
const KEY = 'broker-key-secret-9a6e2d8c3b7f'
const PASSWORD = 'password-secret-4f8a2c1e'
const TOKEN = 'bearer-token-secret-7e3d1f'
const OLD_SID = 'agy-original-session-0123456789'

function tmpDir(t, prefix = 'diag-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function readEntries(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('L01 JSONL format uses allowlisted fields, masks sessions and redacts credentials', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'nested', 'broker-diag.jsonl')
  const fixed = Date.parse('2026-12-28T03:30:00.000Z')
  const log = createDiagnosticLogger({ file, maxBytes: 2048, maxArchives: 1, now: () => fixed })
  const rawError = `upstream failed Authorization: Bearer ${TOKEN} csrfToken=${CSRF} broker.key=${KEY} password=${PASSWORD} sk-abcdefghijklmnop ${'x'.repeat(500)}`
  assert.equal(log.info('control_service', 'switch_model', {
    roomId: 'main-group', agent: 'antigravity', decision: 'reuse_session', reason: 'sidecar_in_place_switch', applied: true, ok: true,
    previousModel: 'gemini-4-neon-medium', model: 'claude-opus-5-5-high', previousSessionId: OLD_SID, sessionId: 'short',
    probed: true, online: true, hasRuntime: true, modelSwitchOnFollowup: true, durationMs: 17,
    error: rawError, prompt: PROMPT, headers: `Authorization: Bearer ${TOKEN}`, unknown: 'drop me',
  }), true)
  assert.equal(log.warn('!bad component!', 'bad event!', { code: 'X'.repeat(500) }), true)
  assert.equal(log.log('verbose', 'ignored', 'ignored', {}), false, 'invalid level must not write')
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  assert.equal(lines.length, 2)
  const e = JSON.parse(lines[0])
  assert.equal(e.ts, '2026-12-28T03:30:00.000Z')
  assert.equal(e.level, 'info')
  assert.equal(e.component, 'control_service')
  assert.equal(e.event, 'switch_model')
  assert.equal(e.decision, 'reuse_session')
  assert.equal(e.durationMs, 17)
  assert.equal(e.previousSessionId, maskDiagSessionId(OLD_SID))
  assert.equal(e.previousSessionId, 'agy-orig…')
  assert.equal(e.sessionId, 'shor…')
  for (const key of ['prompt', 'headers', 'unknown']) assert.equal(Object.hasOwn(e, key), false)
  for (const secret of [TOKEN, CSRF, KEY, PASSWORD, 'sk-abcdefghijklmnop']) assert.equal(e.error.includes(secret), false, `leaked ${secret}`)
  assert.match(e.error, /\[redacted\]/)
  assert.ok(e.error.length <= 300 && e.error.endsWith('…'))
  const second = JSON.parse(lines[1])
  assert.equal(second.component, '_bad_component_')
  assert.ok(second.code.length <= 160)
  assert.ok(!lines.join('\n').includes(PROMPT))
})

test('L02 redaction handles prompts, JSON escaping and safe error summaries', () => {
  const quoted = 'say "hello"\nnext line'
  const escaped = JSON.stringify(quoted).slice(1, -1)
  const out = redactDiagText(`prompt=${quoted} raw=${escaped} key=${CSRF} ${'z'.repeat(900)}`, { omit: [quoted], secrets: [CSRF], max: 120 })
  assert.equal(out.includes('hello'), false)
  assert.equal(out.includes(CSRF), false)
  assert.ok(out.length <= 120)
  assert.equal(redactDiagText('https://alice:hunter2@example.test/a').includes('hunter2'), false)
  assert.equal(redactDiagText('password=hunter2 cookie=sessionvalue').includes('hunter2'), false)
  assert.equal(redactDiagText('password=hunter2 cookie=sessionvalue').includes('sessionvalue'), false)
  assert.equal(redactDiagText('Cookie: sid=abcdef123456').includes('abcdef123456'), false)
  assert.equal(summarizeDiagFailure(Object.assign(new Error(`failed ${PROMPT} password=${PASSWORD}`), { code: 'ENOENT' }), 'FALLBACK'), 'Error (code=ENOENT)')
  assert.equal(summarizeDiagFailure(Object.assign(new Error('x'), { code: 1 }), 'FALLBACK'), 'Error (code=1)')
  assert.equal(formatProcessFailure(Object.assign(new Error(PROMPT), { code: 'FATAL' }), 'unhandledRejection'), 'Error code=FATAL (unhandledRejection)')
})

test('L03 size-based rotation keeps bounded JSONL archives', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'broker-diag.jsonl')
  assert.equal(DEFAULT_DIAG_MAX_BYTES, 5 * 1024 * 1024)
  assert.equal(DEFAULT_DIAG_MAX_ARCHIVES, 2)
  const maxBytes = 520
  const log = createDiagnosticLogger({ file, maxBytes, maxArchives: 2 })
  for (let attempts = 0; attempts < 11; attempts++) assert.equal(log.info('diag_test', 'tick', { attempts, error: 'e'.repeat(100) }), true)
  const names = ['.2', '.1', ''].map((suffix) => file + suffix)
  assert.ok(fs.existsSync(file), 'active file exists')
  assert.ok(fs.existsSync(file + '.1'), 'first archive exists')
  assert.equal(fs.existsSync(file + '.3'), false, 'archive count is bounded')
  const all = []
  for (const name of names) {
    if (!fs.existsSync(name)) continue
    assert.ok(fs.statSync(name).size <= maxBytes, `${name} respects limit`)
    const text = fs.readFileSync(name, 'utf8')
    assert.ok(text.endsWith('\n'))
    for (const line of text.split('\n').filter(Boolean)) {
      const e = JSON.parse(line)
      assert.equal(e.component, 'diag_test')
      all.push(e.attempts)
    }
  }
  assert.ok(all.length >= 3 && all.length < 11, 'old lines are discarded')
  assert.equal(all.at(-1), 10)
  all.forEach((v, i) => { if (i > 0) assert.equal(v, all[i - 1] + 1) })
  const zero = createDiagnosticLogger({ file: path.join(dir, 'zero.jsonl'), maxBytes: 180, maxArchives: 0 })
  for (let i = 0; i < 3; i++) zero.info('diag_test', 'tick', { attempts: i, error: 'q'.repeat(80) })
  assert.equal(fs.existsSync(path.join(dir, 'zero.jsonl.1')), false)
  assert.equal(readEntries(path.join(dir, 'zero.jsonl')).at(-1).attempts, 2)
})

test('L04 logger write failures are swallowed and never block control operations', async (t) => {
  const dir = tmpDir(t)
  const brokenFs = { statSync() { throw Object.assign(new Error('disk offline'), { code: 'EIO' }) }, mkdirSync() { throw Error('disk offline') }, appendFileSync() { throw Error('disk offline') } }
  const broken = createDiagnosticLogger({ file: path.join(dir, 'unwritable.jsonl'), fsImpl: brokenFs })
  assert.equal(broken.error('process', 'fatal_startup', { code: 'EIO' }), false)
  assert.equal(createDiagnosticLogger({ file: dir }).info('diag_test', 'isdir', {}), false)

  const store = createStore(':memory:')
  t.after(() => store.close())
  store.ensureRoom('main-group', '主群')
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','antigravity',?,'gemini-4-neon-medium','D:\\Workspace',1000)", OLD_SID)
  const ctrl = createControlService({ store, diagLog: broken, fetchDshModels: () => [], probeAntigravitySidecar: async () => ({ online: true, modelSwitchOnFollowup: true, pid: 1 }) })
  const res = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high' } })
  assert.equal(res.result.ok, true)
  assert.equal(res.result.applied, true)
  assert.equal(res.result.sessionId, OLD_SID)
  assert.equal(store.get("SELECT model FROM topic_bindings WHERE room_id='main-group' AND agent='antigravity'").model, 'claude-opus-5-5-high')
})

test('C01 control decisions record probe result, masked sessions and never raw prompts or keys', async (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file })
  const store = createStore(':memory:')
  t.after(() => store.close())
  store.ensureRoom('main-group', '主群')
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','antigravity',?,'gemini-4-neon-medium','D:\\Workspace',1000)", OLD_SID)
  const ctrl = createControlService({ store, diagLog, fetchDshModels: () => [], probeAntigravitySidecar: async () => ({ online: true, hasRuntime: true, modelSwitchOnFollowup: true, pid: 12 }) })
  const control = (payload) => ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', roomId: 'main-group', agent: 'antigravity', ...payload } })
  const reused = await control({ action: 'switch_model', model: 'claude-opus-5-5', reasoningEffort: 'high' })
  assert.equal(reused.result.applied, true)
  assert.equal(reused.result.sessionId, OLD_SID)
  const reset = await control({ action: 'new_session' })
  assert.equal(reset.result.ok, true)
  assert.equal(reset.result.sessionId, null)
  // Real hasRuntime=true must be preserved even when modelSwitchOnFollowup=false.
  const ctrlNoSwitch = createControlService({
    store, diagLog, fetchDshModels: () => [],
    probeAntigravitySidecar: async () => ({ online: true, hasRuntime: true, modelSwitchOnFollowup: false, pid: 13 }),
  })
  store.run("UPDATE topic_bindings SET native_session_id=?,model='gemini-4-neon-medium' WHERE room_id='main-group' AND agent='antigravity'", OLD_SID)
  const denied = await ctrlNoSwitch.executeControl({ owner: 'muse', payload: { kind: 'control', roomId: 'main-group', agent: 'antigravity', action: 'switch_model', model: 'claude-opus-5-5', reasoningEffort: 'high' } })
  assert.equal(denied.result.requiresConfirmNewSession, true)
  const entries = readEntries(file).filter((e) => e.component === 'control_service')
  assert.equal(entries.length, 3)
  const [a, b, c] = entries
  assert.equal(a.event, 'switch_model')
  assert.equal(a.roomId, 'main-group')
  assert.equal(a.agent, 'antigravity')
  assert.equal(a.decision, 'reuse_session')
  assert.equal(a.reason, 'sidecar_in_place_switch')
  assert.equal(a.probed, true)
  assert.equal(a.online, true)
  assert.equal(a.hasRuntime, true)
  assert.equal(a.modelSwitchOnFollowup, true)
  assert.equal(a.previousModel, 'gemini-4-neon-medium')
  assert.equal(a.model, 'claude-opus-5-5-high')
  assert.equal(a.previousSessionId, 'agy-orig…')
  assert.equal(a.sessionId, 'agy-orig…')
  assert.ok(a.durationMs >= 0)
  assert.equal(b.event, 'new_session')
  assert.equal(b.decision, 'new_session')
  assert.equal(b.reason, 'explicit_new_session')
  assert.equal(b.previousSessionId, 'agy-orig…')
  assert.equal(b.sessionId, null)
  assert.equal(c.online, true)
  assert.equal(c.hasRuntime, true)
  assert.equal(c.modelSwitchOnFollowup, false)
  assert.equal(c.decision, 'new_session')
  assert.equal(c.reason, 'sidecar_switch_unsupported')
  assert.ok(!fs.readFileSync(file, 'utf8').includes(OLD_SID))
})

async function dispatchHarness(t, diagLog, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-dispatch-'))
  const store = createStore(path.join(dir, 'broker.db'))
  store.ensureRoom('r1', 'R1')
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('r1','antigravity',?,'gemini-4-neon-medium','D:\\Workspace',1000)", OLD_SID)
  const router = createRouter(store)
  let seq = 0
  const dispatcher = createLocalDispatcher({
    store, router, diagLog, schedulerOptions: { scanMs: 25 },
    probeAntigravitySidecar: async () => state.online ? { online: true, hasRuntime: true, modelSwitchOnFollowup: true, pid: 321 } : { online: false, hasRuntime: false, modelSwitchOnFollowup: false },
    adapters: { antigravity: async ({ sessionId, model, prompt, onSessionCreated }) => {
      if (state.fail) throw Object.assign(new Error(`upstream failed password=${PASSWORD} Authorization: Bearer ${TOKEN} prompt=${prompt}`), { code: 'UPSTREAM_500' })
      const cid = sessionId || `agy-new-${++seq}`
      if (!sessionId) onSessionCreated?.(cid)
      return { conversationId: cid, model, resultText: 'ok', evidence: { pid: 1, exit_code: 0, timestamp: Date.now() } }
    } },
  })
  const outbox = createOutbox({ store, router, diagLog })
  const ts = createTaskService({ store, router, dispatcher, outbox })
  dispatcher.scheduler.start()
  t.after(async () => { await dispatcher.scheduler.stop(); await outbox.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const run = async (model, text) => {
    const out = ts.submit('room_post', { roomId: 'r1', sender: 'keith', content: `@antigravity ${text}`, models: { antigravity: model } }, { actor: 'keith', override: true })
    const id = out.dispatched.find((d) => d.agent === 'antigravity')?.taskId
    assert.ok(id)
    return dispatcher.runTaskAsync(id)
  }
  return { store, run }
}

test('D01 dispatcher records online reuse, offline new-session and redacted failed state', async (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file })
  const state = { online: true, fail: false }
  const { store, run } = await dispatchHarness(t, diagLog, state)
  let task = await run('claude-opus-5-5-high', `cross family ${PROMPT}`)
  assert.equal(task.exec_status, 'completed')
  let entries = readEntries(file).filter((e) => e.component === 'dispatcher' && e.event === 'session_decision')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].decision, 'reuse_session')
  assert.equal(entries[0].reason, 'sidecar_model_switch_supported')
  assert.equal(entries[0].online, true)
  assert.equal(entries[0].hasRuntime, true)
  assert.equal(entries[0].modelSwitchOnFollowup, true)
  assert.equal(entries[0].previousModel, 'gemini-4-neon-medium')
  assert.equal(entries[0].model, 'claude-opus-5-5-high')
  assert.equal(entries[0].previousSessionId, 'agy-orig…')
  assert.equal(entries[0].sessionId, 'agy-orig…')
  assert.ok(entries[0].durationMs >= 0)

  store.run("UPDATE topic_bindings SET model='gemini-4-neon-medium' WHERE room_id='r1' AND agent='antigravity'")
  state.online = false
  task = await run('claude-opus-5-5-high', 'offline cross family turn')
  assert.equal(task.exec_status, 'completed')
  entries = readEntries(file).filter((e) => e.component === 'dispatcher' && e.event === 'session_decision')
  assert.equal(entries.length, 2)
  assert.equal(entries[1].decision, 'new_session')
  assert.equal(entries[1].reason, 'sidecar_offline')
  assert.equal(entries[1].online, false)
  assert.equal(entries[1].hasRuntime, false)
  assert.equal(entries[1].modelSwitchOnFollowup, false)
  assert.equal(entries[1].previousSessionId, 'agy-orig…')
  assert.equal(entries[1].sessionId, null)

  state.fail = true
  task = await run('claude-opus-5-5-high', `failing turn ${PROMPT}`)
  assert.equal(task.exec_status, 'failed')
  const raw = fs.readFileSync(file, 'utf8')
  const states = readEntries(file).filter((e) => e.component === 'dispatcher' && e.event === 'task_state_changed')
  const failure = states.find((e) => e.state === 'failed')
  assert.ok(failure)
  assert.equal(failure.agent, 'antigravity')
  assert.equal(failure.code, 'UPSTREAM_500')
  assert.equal(failure.execStatus, 'failed')
  assert.match(failure.error, /\[redacted\]/)
  for (const secret of [PROMPT, PASSWORD, TOKEN, OLD_SID]) assert.equal(raw.includes(secret), false, `log leaked ${secret}`)
})

test('A01 real adapters log failures by safe summary without prompt or credentials', async (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file })
  await assert.rejects(executeCodexTask({ taskId: 't-codex', model: 'test-model', prompt: PROMPT, diagLog, spawnImpl() { throw Object.assign(new Error(`spawn failed ${PROMPT} Authorization: Bearer ${TOKEN} password=${PASSWORD}`), { code: 'ENOENT' }) } }))
  await assert.rejects(executeDshTask({ taskId: 't-dsh', model: `bad model ${PROMPT} password=${PASSWORD}`, prompt: PROMPT, diagLog }))
  const entries = readEntries(file)
  const codex = entries.find((e) => e.component === 'codex_adapter' && e.event === 'adapter_call_failed')
  const dsh = entries.find((e) => e.component === 'dsh_adapter' && e.event === 'adapter_call_failed')
  assert.ok(codex && dsh)
  assert.equal(codex.taskId, 't-codex')
  assert.equal(codex.provider, 'codex')
  assert.equal(codex.code, 'ENOENT')
  assert.equal(codex.error, 'Error (code=ENOENT)')
  assert.ok(codex.durationMs >= 0)
  assert.equal(dsh.taskId, 't-dsh')
  assert.equal(dsh.provider, 'dsh')
  assert.equal(dsh.code, 'DSH_FAILED')
  assert.equal(dsh.error, 'Error (code=DSH_FAILED)')
  const raw = fs.readFileSync(file, 'utf8')
  for (const secret of [PROMPT, TOKEN, PASSWORD]) assert.equal(raw.includes(secret), false)

  const keyFile = path.join(dir, 'broker.key')
  fs.writeFileSync(keyFile, KEY + '\n', 'utf8')
  const inspected = await inspectAntigravitySidecar({
    baseUrl: 'http://127.0.0.1:1', brokerKeyPath: keyFile, diagLog,
    fetchImpl: async () => Response.json({ ok: true, mode: 'antigravity-sidecar', pid: 42, hasRuntime: true, modelSwitchOnFollowup: false }),
  })
  assert.deepEqual(inspected, { online: true, hasRuntime: true, modelSwitchOnFollowup: false, pid: 42 })
  const probe = await probeAntigravitySidecar({ baseUrl: 'http://127.0.0.1:1', brokerKeyPath: keyFile, diagLog, fetchImpl: async () => { throw new Error(`connect failed Bearer ${TOKEN} broker.key=${KEY} password=${PASSWORD}`) } })
  assert.equal(probe.online, false)
  const health = readEntries(file).find((e) => e.component === 'antigravity_adapter' && e.event === 'sidecar_health_failed')
  assert.ok(health)
  assert.equal(health.operation, '/health')
  assert.equal(health.method, 'GET')
  assert.equal(health.code, 'REQUEST_FAILED')
  assert.ok(health.durationMs >= 0)
  const raw2 = fs.readFileSync(file, 'utf8')
  for (const secret of [TOKEN, KEY, PASSWORD]) assert.equal(raw2.includes(secret), false)
})

test('B01 bridge logs upstream failure with status and duration but no prompt, token or key', async (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file })
  const keyFile = path.join(dir, 'broker.key')
  fs.writeFileSync(keyFile, KEY + '\n', 'utf8')
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: CSRF, ANTIGRAVITY_AGENTAPI_EXE: 'C:\\mock\\language_server.exe', ANTIGRAVITY_PROJECT_ID: 'p' }
  const bridge = createAntigravitySidecarBridge({ host: '127.0.0.1', port: 0, brokerKeyPath: keyFile, env, diagLog, runFile: async () => { throw Object.assign(new Error(`failed ${PROMPT} ${CSRF} ${KEY}`), { code: 1, stdout: `csrf=${CSRF} key=${KEY} prompt=${PROMPT}`, stderr: '' }) } })
  const address = await bridge.start()
  t.after(() => bridge.close())
  const res = await fetch(`http://127.0.0.1:${address.port}/send-message`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ conversationId: 'cid-1', prompt: PROMPT }) })
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.equal(body.code, 'ANTIGRAVITY_SEND_FAILED')
  const entry = readEntries(file).find((e) => e.component === 'antigravity_sidecar_bridge' && e.event === 'external_call_failed')
  assert.ok(entry)
  assert.equal(entry.status, 502)
  assert.equal(entry.operation, 'agentapi send-message')
  assert.equal(entry.route, '/send-message')
  assert.ok(entry.durationMs >= 0)
  const raw = fs.readFileSync(file, 'utf8')
  for (const secret of [PROMPT, CSRF, KEY]) assert.equal(raw.includes(secret), false)
})

test('O01 outbox records HTTP failure status, duration and retry attempt', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-outbox-'))
  const file = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file })
  const store = createStore(path.join(dir, 'broker.db'))
  store.ensureRoom('r-outbox', 'Outbox')
  const router = createRouter(store)
  let pushes = 0
  const outbox = createOutbox({ store, router, diagLog, scanMs: 5, pushMuse: async () => { pushes++; return new Response('bad gateway', { status: 502 }) } })
  t.after(async () => { await outbox.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const taskService = createTaskService({ store, router, outbox, dispatcher: { dispatchWakeups: () => ({ dispatched: [], waitAll: async () => [] }) }, autoDispatch: false })
  taskService.submit('room_post', { roomId: 'r-outbox', sender: 'keith', content: '@muse ping', mentions: ['muse'] }, { actor: 'keith', override: true })
  outbox.start()
  for (let i = 0; i < 100 && !readEntries(file).some((e) => e.component === 'outbox'); i++) await new Promise((r) => setTimeout(r, 10))
  const entry = readEntries(file).find((e) => e.component === 'outbox' && e.event === 'outbox_delivery_failed')
  assert.ok(entry)
  assert.ok(pushes >= 1)
  assert.equal(entry.provider, 'muse')
  assert.equal(entry.status, 502)
  assert.equal(entry.level, 'error')
  assert.equal(entry.code, 'HTTP_ERROR')
  assert.equal(entry.kind, 'muse')
  assert.equal(entry.attempts, 0)
  assert.ok(entry.durationMs >= 0)
})

test('P01 process monitor logs only error type/code and can be removed', () => {
  const entries = []
  const listeners = new Map()
  const proc = { on(ev, fn) { listeners.set(ev, fn) }, removeListener(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev) } }
  const diagLog = { error: (...args) => entries.push(args) }
  const off = installProcessDiagnostics(diagLog, proc)
  const listener = listeners.get('uncaughtExceptionMonitor')
  assert.equal(typeof listener, 'function')
  listener(Object.assign(new Error(`sensitive ${PROMPT}`), { code: 'EUNEXPECTED' }), 'unhandledRejection')
  assert.equal(entries.length, 1)
  assert.equal(entries[0][0], 'process')
  assert.equal(entries[0][1], 'unhandled_rejection')
  assert.equal(entries[0][2].origin, 'unhandledRejection')
  assert.equal(entries[0][2].error, 'Error code=EUNEXPECTED (unhandledRejection)')
  assert.equal(JSON.stringify(entries).includes(PROMPT), false)
  off()
  assert.equal(listeners.has('uncaughtExceptionMonitor'), false)
})
