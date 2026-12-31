import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createControlService } from '../broker/control_service.mjs'
import { executeAntigravityTask } from '../adapters/antigravity/adapter.mjs'

const idle = { verified: true, authenticated: true, nativeSessionId: 'sid', state: 'idle', hasUnconfirmedWrites: false, activeRuns: 0 }
function setup(t, probe, scanMs = 60000) {
  const store = createStore(':memory:')
  store.ensureRoom('r', 'R')
  store.saveBinding('r', 'codex', 'sid', { model: 'gpt-6.3-astra' })
  const queue = () => store.createTask({ roomId: 'r', originAgent: 'keith', targetAgent: 'codex', prompt: 'test' }).task_id
  const first = queue(), calls = [], nodes = []
  const dispatcher = createLocalDispatcher({ store, router: createRouter(store), diagLog: {},
    schedulerOptions: { scanMs, stopUnconfirmedTtlMs: 0 }, adapters: {
      async codex({ taskId }) {
        calls.push(taskId)
        if (taskId === first) throw Object.assign(Error('timeout'), { code: 'STOP_UNCONFIRMED' })
        return { sessionId: 'sid', resultText: 'next', evidence: { pid: 1, timestamp: Date.now() } }
      },
      async probeSessionState(p) { nodes.push(p.node); return probe(p, store) },
    } })
  t.after(async () => { await dispatcher.scheduler.stop(); store.close() })
  dispatcher.scheduler.start()
  return { store, queue, first, calls, nodes, run: dispatcher.runTaskAsync, binding: () => store.getBinding('r', 'codex') }
}

for (const [label, fields, expected, isolated] of [
  ['result', { hasResult: true, resultText: 'late' }, 'completed', false],
  ['missing', {}, 'failed', false],
  ['progress', { state: 'running', hasProgress: true }, 'unknown', false],
  ['unverified', { verified: false }, 'unknown', false],
  ['wrong native', { nativeSessionId: 'other' }, 'unknown', false],
  ['wrong version', { bindingVersion: 99 }, 'unknown', false],
  ['busy', { state: 'running' }, 'failed', true],
  ['writes', { hasUnconfirmedWrites: true }, 'failed', true],
]) test('timeout ' + label, async t => {
  const x = setup(t, () => ({ ...idle, ...fields }))
  const task = await x.run(x.first)
  assert.equal(task.exec_status, expected)
  assert.equal(x.binding().session_state === 'isolated', isolated)
  assert.equal(x.binding().binding_version, isolated ? 2 : 1)
  assert.deepEqual(x.nodes, ['timeout'])
  if (expected === 'failed') assert.equal(task.last_error_code, isolated ? 'STOP_UNCONFIRMED_ISOLATED' : 'RESULT_MISSING_IDLE')
  if (expected === 'completed') assert.equal(task.result_text, 'late')
})

test('binding replaced during probe', async t => {
  const x = setup(t, (_, store) => { store.saveBinding('r', 'codex', 'new'); return idle })
  assert.equal((await x.run(x.first)).exec_status, 'unknown')
  assert.equal(x.binding().native_session_id, 'new')
})

test('maintenance rechecks before isolation', async t => {
  const x = setup(t, p => p.node === 'isolate' ? idle : null, 15)
  await x.run(x.first)
  for (let i = 0; i < 100 && !x.nodes.includes('isolate'); i++) await sleep(10)
  assert.equal(x.store.getTask(x.first).last_error_code, 'RESULT_MISSING_IDLE')
  assert.equal(x.binding().session_state, 'idle')
})

test('wake verifies once and only runs queued work', { timeout: 3000 }, async t => {
  const x = setup(t, p => p.node === 'wake' ? idle : { ...idle, hasUnconfirmedWrites: true })
  await x.run(x.first)
  const next = x.queue()
  assert.equal((await x.run(next)).exec_status, 'completed')
  assert.deepEqual(x.calls, [x.first, next])
  assert.deepEqual(x.nodes, ['timeout','wake'])
})

test('unverified timeout blocks until wake confirms idle', { timeout: 3000 }, async t => {
  const x = setup(t, p => p.node === 'wake' ? idle : null)
  await x.run(x.first)
  const next = x.queue()
  await x.run(next)
  assert.equal(x.store.getTask(x.first).last_error_code, 'RESULT_MISSING_IDLE')
  assert.deepEqual(x.calls, [x.first, next])
})

test('recovery checks version before closing slotless lease loss', async t => {
  const x = setup(t, () => null)
  await x.run(x.first)
  x.store.run(`UPDATE tasks SET last_error_code='LEASE_LOST' WHERE task_id=?`, x.first)
  x.store.isolateSessionBinding('r', 'codex', 'sid')
  const service = createControlService({ store: x.store, diagLog: {} })
  const recover = expectedVersion => service.executeControl({ owner: 'keith', payload: { kind: 'control',
    action: 'recover_session', roomId: 'r', agent: 'codex', mode: 'manual', expectedVersion } })
  assert.equal((await recover(1)).result.ok, false)
  assert.equal(x.store.getTask(x.first).exec_status, 'unknown')
  assert.equal((await recover(2)).result.ok, true)
  assert.equal(x.store.getTask(x.first).last_error_code, 'LEASE_LOST_RECOVERED')
  const next = x.queue()
  await x.run(next)
  assert.deepEqual(x.calls, [x.first, next])
})

test('Antigravity refreshes idle deadline on advancing steps', async () => {
  let step = 0
  const result = await executeAntigravityTask({ taskId: 'progress', timeoutMs: 400, pollMs: 110,
    runtime: { lsAddress: 'mock', csrfToken: 'fixture' }, brokerKeyPath: 'missing-fixture',
    sidecarFetch: async () => { throw Error('offline') }, diagLog: {},
    fetchImpl: async url => ({ ok: true, json: async () => url.endsWith('CreateConversation') ? { id: 'sid' } :
      { runState: ++step >= 6 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING', stepIndex: step } }),
    readReply: () => ({ content: 'done', stepIndex: step }),
  })
  assert.equal(result.resultText, 'done')
})
