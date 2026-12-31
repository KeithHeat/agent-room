import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createDesktopBridge } from '../plugins/dsh-agent-room/index.js'
import { ensureBrokerKey } from '../broker/auth.mjs'
import { startBrokerServer } from '../broker/server.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { executeDshTask } from '../adapters/dsh/adapter.mjs'

async function waitUntil(pred, timeoutMs = 8000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred()) return
    await delay(stepMs)
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

// Real desktop bridge with a controllable native runtime. The runtime deliberately lives outside
// the Broker stores, like the real DSH desktop process: restarting the Broker must not touch it.
async function makeHarness(prefix) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const baseDir = path.join(tmpDir, 'broker-base')
  fs.mkdirSync(baseDir, { recursive: true })
  const { keyPath } = ensureBrokerKey(path.join(baseDir, 'secrets'))
  const events = [], live = new Map(), selections = [], cancels = [], created = [], followups = []
  const sessionId = 'session-native-' + crypto.randomBytes(3).toString('hex')
  const session = { seq: 0, snapshotEvents: (from, to) => events.filter((e) => e.seq >= from && e.seq < to) }
  const agent = {
    id: sessionId, status: 'idle', session, release: null,
    model: { async select(selection) { selections.push(selection); agent.selected = selection } },
    followup(message) {
      const prompt = message.content[0].text
      followups.push({ prompt, role: message.role, source: message.source, turn: followups.length + 1 })
      agent.status = 'running'
      agent.idle = new Promise((resolve) => { agent.release = resolve })
      events.push({ type: 'turn/start', seq: events.length, data: { turn: followups.length } })
      session.seq = events.length
    },
    async whenIdle() { await agent.idle },
    async cancel(cause) { cancels.push(cause); agent.status = 'idle'; agent.release?.() },
  }
  const finishNative = (text) => {
    const turn = followups.length
    events.push({ type: 'assistant/message', seq: events.length, time: Date.now(), data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } } })
    session.seq = events.length
    agent.status = 'idle'
    agent.release?.()
  }
  live.set(sessionId, agent)
  const ctx = {
    agents: { get: (id) => live.get(id) },
    sessionController: {
      async create({ cwd }) { created.push(cwd); return { sessionId } },
      async resolveAgent(id) { return live.has(id) ? { agent: live.get(id) } : { error: { code: 'session/not-found', message: 'not found' } } },
    },
    on() { return () => {} },
  }
  const bridge = createDesktopBridge(ctx, { port: 0, keyPath })
  const address = await bridge.start()
  const baseUrl = `http://127.0.0.1:${address.port}`
  const startBroker = (tag, extra = {}) => startBrokerServer({
    baseDir, enableBoard: false, pipePath: `\\\\.\\pipe\\LOCAL\\m1-dsh-${prefix}-${tag}-${crypto.randomBytes(5).toString('hex')}`,
    createDispatcher: (opts) => createLocalDispatcher({
      ...opts,
      schedulerOptions: { scanMs: 25, leaseMs: 5000, stopUnconfirmedTtlMs: 50 },
      adapters: { dsh: (args) => executeDshTask({ ...args, desktopBaseUrl: baseUrl, brokerKeyPath: keyPath, pollMs: 12, requestTimeoutMs: 700, maxTransientFailures: 2, ...extra }) },
    }),
  })
  const cleanup = async () => {
    await bridge.close().catch(() => {})
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  return { tmpDir, baseDir, keyPath, bridge, agent, finishNative, events, selections, cancels, created, followups, sessionId, startBroker, cleanup }
}

const submit = (srv, roomId, content) => {
  const r = srv.taskService.submit('room_post', { roomId, sender: 'keith', content, mentions: ['dsh'] }, { actor: 'keith', override: true })
  return r.dispatched[0].taskId
}

const replies = (store, roomId) => store.all("SELECT * FROM messages WHERE room_id=? AND sender='dsh' AND msg_type='reply' ORDER BY msg_id", roomId)

test('M1 restart: real Broker stop/restart re-attaches the same DSH desktop task; followup, result and reply stay single and the session/cursor continue', async () => {
  const h = await makeHarness('m1-dsh-restart-')
  let broker1, broker2
  try {
    broker1 = await h.startBroker('one')
    const room = 'm1-restart-room'
    const taskId = submit(broker1, room, '@dsh restart continuity probe')
    await waitUntil(() => broker1.store.getTask(taskId).exec_status === 'running' && h.followups.length === 1 && broker1.store.getTask(taskId).executor_kind === 'dsh-desktop'
      && broker1.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh')?.native_session_id === h.sessionId)
    const before = broker1.store.getTask(taskId)
    const bindingBefore = broker1.store.get('SELECT * FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh')
    const acceptedBefore = h.bridge.records.get(taskId).acceptedAt
    const fingerprint = before.executor_fingerprint
    const persistedRequest = JSON.parse(before.executor_request_json)
    assert.equal(bindingBefore.native_session_id, h.sessionId)
    assert.ok(fingerprint)
    assert.equal(h.bridge.records.get(taskId).state, 'running')
    assert.equal(h.cancels.length, 0)

    // Actually stop Broker 1 while the native turn is still running.
    await broker1.close(); broker1 = null
    assert.equal(h.agent.status, 'running', 'stopping the Broker must not stop or cancel the native task')
    assert.equal(h.followups.length, 1, 'graceful Broker stop must not redispatch the followup')

    // Cold start Broker 2 from the same persisted database.
    broker2 = await h.startBroker('two')
    await waitUntil(() => broker2.store.getTask(taskId).exec_status === 'running' && broker2.store.getTask(taskId).attempt_no === before.attempt_no + 1)
    const afterRestart = broker2.store.getTask(taskId)
    assert.equal(afterRestart.executor_kind, 'dsh-desktop')
    assert.equal(afterRestart.executor_fingerprint, fingerprint)
    assert.deepEqual(JSON.parse(afterRestart.executor_request_json), persistedRequest)
    assert.equal(afterRestart.prompt, persistedRequest.prompt)
    assert.equal(afterRestart.target_session_id, h.sessionId)
    assert.equal(before.target_session_id ?? bindingBefore.native_session_id, afterRestart.target_session_id)
    assert.equal(afterRestart.recovery_needed, 0)
    assert.equal(h.bridge.records.get(taskId).acceptedAt, acceptedBefore, 'the bridge replayed the same durable task')
    assert.equal(h.bridge.records.get(taskId).state, 'running')
    await delay(250)
    assert.equal(h.followups.length, 1, 'recovery must not issue a second native followup')
    assert.equal(h.bridge.records.size, 1, 'recovery must not create a replacement native task')
    assert.equal(h.created.length, 1, 'recovery must not create a replacement session')
    assert.equal(replies(broker2.store, room).length, 0)

    h.finishNative('答复:restart-continuity')
    await waitUntil(() => broker2.store.getTask(taskId).exec_status === 'completed')
    const done = broker2.store.getTask(taskId)
    assert.equal(done.result_text, '答复:restart-continuity')
    const proof = JSON.parse(broker2.store.get("SELECT evidence_json FROM task_events WHERE task_id=? AND event_type='completed' ORDER BY event_id DESC LIMIT 1", taskId).evidence_json)
    assert.equal(proof.raw_event_id, `dsh-desktop:${h.sessionId}:1`)
    assert.equal(proof.exit_code, 0)
    assert.equal(h.followups.length, 1)
    assert.equal(h.cancels.length, 0)
    await waitUntil(() => replies(broker2.store, room).length === 1)
    assert.match(replies(broker2.store, room)[0].content, /restart-continuity/)
    const cursor1 = broker2.store.get('SELECT last_msg_id FROM execution_cursors WHERE room_id=? AND agent=?', room, 'dsh').last_msg_id
    const binding1 = broker2.store.get('SELECT * FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh')
    assert.equal(binding1.native_session_id, h.sessionId)
    assert.equal(binding1.native_session_id, bindingBefore.native_session_id)

    // A subsequent task in the same room continues the same bound native session and advances the cursor.
    const task2 = submit(broker2, room, '@dsh second turn after recovery')
    await waitUntil(() => h.followups.length === 2)
    assert.equal(h.created.length, 1, 'the next task reuses the recovered binding')
    assert.match(h.followups[1].prompt, /second turn after recovery/)
    assert.ok(h.events.some((e) => e.type === 'assistant/message' && /restart-continuity/.test(e.data.message.content[0].text)))
    h.finishNative('答复:second-turn')
    await waitUntil(() => broker2.store.getTask(task2).exec_status === 'completed')
    assert.equal(broker2.store.getTask(task2).result_text, '答复:second-turn')
    await waitUntil(() => replies(broker2.store, room).length === 2)
    const cursor2 = broker2.store.get('SELECT last_msg_id FROM execution_cursors WHERE room_id=? AND agent=?', room, 'dsh').last_msg_id
    assert.ok(cursor2 > cursor1, 'execution cursor must keep moving forward without regressing')
    assert.equal(broker2.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh').native_session_id, h.sessionId)
    assert.deepEqual(h.followups.map((f) => f.turn), [1, 2])
    assert.equal(h.cancels.length, 0)
    assert.equal(h.bridge.records.get(taskId).state, 'completed')
    assert.equal(h.bridge.records.get(taskId).acceptedAt, acceptedBefore)
  } finally {
    await broker1?.close().catch(() => {})
    await broker2?.close().catch(() => {})
    await h.cleanup()
  }
})

test('M1 cancel recovery: cancel intent is durable before any native cancel; the restarted Broker resumes stopping the original task and settles cancelled', async () => {
  const h = await makeHarness('m1-dsh-cancel-recovery-')
  let broker1, broker2
  try {
    let unreachable = false
    const firstFetch = (url, init) => unreachable
      ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'simulated Broker outage' }), { status: 503, headers: { 'Content-Type': 'application/json' } }))
      : fetch(url, init)
    broker1 = await h.startBroker('one', { desktopFetch: firstFetch })
    const room = 'm1-cancel-room'
    const taskId = submit(broker1, room, '@dsh wait for durable cancel')
    await waitUntil(() => broker1.store.getTask(taskId).exec_status === 'running' && h.followups.length === 1 && broker1.store.getTask(taskId).executor_kind === 'dsh-desktop'
      && broker1.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh')?.native_session_id === h.sessionId)
    const before = broker1.store.getTask(taskId)
    const bindingBefore = broker1.store.get('SELECT * FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh')
    const acceptedBefore = h.bridge.records.get(taskId).acceptedAt

    // Simulate a dead bridge from the Broker's point of view before requesting cancel.
    unreachable = true
    broker1.router.cancelTask({ taskId, sender: 'keith' })
    // cancel_requested is committed synchronously before any network cancellation can be sent.
    const recorded = broker1.store.getTask(taskId)
    assert.equal(recorded.exec_status, 'cancel_requested')
    assert.equal(recorded.recovery_needed, 0)
    assert.ok(recorded.cancel_requested_at, 'cancel intent timestamp is durable')
    assert.ok(broker1.store.all("SELECT event_type FROM task_events WHERE task_id=?", taskId).some((e) => e.event_type === 'cancel_requested'))
    assert.equal(h.cancels.length, 0)
    await waitUntil(() => broker1.store.getTask(taskId).exec_status === 'cancel_requested' && broker1.store.getTask(taskId).recovery_needed === 1 && broker1.store.getTask(taskId).current_attempt_id === null)
    assert.equal(h.cancels.length, 0, 'no native cancel reached the runtime before the outage')
    assert.equal(h.bridge.records.get(taskId).state === 'running' || h.bridge.records.get(taskId).state === 'cancel_requested', true)

    // Actually stop Broker 1. The durable cancel intent survives; the binding is untouched.
    await broker1.close(); broker1 = null
    assert.equal(h.cancels.length, 0)

    broker2 = await h.startBroker('two')
    await waitUntil(() => broker2.store.getTask(taskId).exec_status === 'cancelled', 8000)
    const done = broker2.store.getTask(taskId)
    assert.equal(done.cancel_requested_at, recorded.cancel_requested_at)
    assert.equal(done.recovery_needed, 0)
    assert.equal(h.cancels.length, 1, 'the restarted Broker must continue driving native cancel exactly once')
    assert.deepEqual(h.cancels[0], { kind: 'user' })
    assert.equal(h.bridge.records.get(taskId).state, 'cancelled')
    assert.equal(h.bridge.records.get(taskId).cancelRequested, true)
    assert.equal(h.bridge.records.get(taskId).acceptedAt, acceptedBefore, 'cancel recovery targets the same native task')
    assert.equal(h.followups.length, 1, 'cancel recovery must not redispatch the prompt')
    assert.equal(h.created.length, 1)
    assert.equal(broker2.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh').native_session_id, bindingBefore.native_session_id)
    assert.equal(broker2.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh').native_session_id, h.sessionId)
    assert.equal(replies(broker2.store, room).length, 0, 'a cancelled task must not produce a reply')
    assert.equal(/答复|completed/.test(done.result_text || ''), false, 'cancelled error text is not a successful result')
    assert.equal(done.current_attempt_id, null)
    assert.ok(broker2.store.all("SELECT event_type FROM task_events WHERE task_id=? AND event_type='cancel_requested'", taskId).length >= 1)
    // A terminal cancel is idempotent and never deletes the binding.
    await delay(100)
    assert.equal(broker2.store.getTask(taskId).exec_status, 'cancelled')
    assert.equal(h.cancels.length, 1)
    assert.equal(h.followups.length, 1)
  } finally {
    await broker1?.close().catch(() => {})
    await broker2?.close().catch(() => {})
    await h.cleanup()
  }
})

test('M1 completion/cancel race: a native completed result wins over the local cancel request and is persisted/replied once', async () => {
  const h = await makeHarness('m1-dsh-cancel-race-')
  let broker
  try {
    broker = await h.startBroker('one')
    const room = 'm1-race-room'
    const taskId = submit(broker, room, '@dsh finish before cancel lands')
    await waitUntil(() => broker.store.getTask(taskId).exec_status === 'running' && h.followups.length === 1 && broker.store.getTask(taskId).executor_kind === 'dsh-desktop' && h.bridge.records.get(taskId).state === 'running'
      && broker.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh')?.native_session_id === h.sessionId)
    // The native turn produces its terminal reply first; the Broker has not observed terminal yet.
    h.finishNative('答复:completed-wins')
    assert.notEqual(broker.store.getTask(taskId).exec_status, 'completed')
    broker.router.cancelTask({ taskId, sender: 'keith' })
    await waitUntil(() => broker.store.getTask(taskId).exec_status === 'completed')
    const done = broker.store.getTask(taskId)
    assert.equal(done.result_text, '答复:completed-wins')
    assert.equal(h.bridge.records.get(taskId).state, 'completed')
    assert.equal(h.cancels.length, 0, 'a completed native turn must not be reported as cancelled')
    await waitUntil(() => replies(broker.store, room).length === 1)
    await delay(200)
    assert.equal(replies(broker.store, room).length, 1)
    assert.match(replies(broker.store, room)[0].content, /completed-wins/)
    assert.equal(h.bridge.records.get(taskId).state, 'completed')
    assert.equal(h.followups.length, 1)
    assert.equal(broker.store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', room, 'dsh').native_session_id, h.sessionId)
    const types = broker.store.all('SELECT event_type FROM task_events WHERE task_id=? ORDER BY event_id', taskId).map((e) => e.event_type)
    assert.ok(types.includes('completed'))
    assert.ok(types.indexOf('completed') < types.indexOf('pending_return'))
    assert.ok(!types.includes('cancelled'))
  } finally {
    await broker?.close().catch(() => {})
    await h.cleanup()
  }
})
