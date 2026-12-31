import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'
import { executeDshTask } from '../adapters/dsh/adapter.mjs'
import { executeAntigravityTask } from '../adapters/antigravity/adapter.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred()) return
    await delay(stepMs)
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

test('T1: DSH HTTP 504 is retryable, never cancels or falls back, and the same native task completes once', async () => {
  const dir = makeTmpDir('broker-t1-')
  const keyFile = path.join(dir, 'broker.key')
  fs.writeFileSync(keyFile, 'test-key', 'utf8')
  let cancelCalls = 0
  let spawnCalls = 0
  const requests = []
  const nativeTasks = new Map()
  const statusFailuresLeft = new Map()
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const desktopFetch = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname
    requests.push({ pathname, method: init.method || 'GET' })
    if (pathname === '/submit') {
      const body = JSON.parse(init.body)
      if (!nativeTasks.has(body.taskId)) {
        nativeTasks.set(body.taskId, { taskId: body.taskId, prompt: body.prompt, replies: 0, first: nativeTasks.size === 0, turn: nativeTasks.size + 1 })
        // Only the first native task loses its first two status observations; later tasks report normally.
        statusFailuresLeft.set(body.taskId, nativeTasks.size === 1 ? 2 : 0)
      }
      return reply({ ok: true, taskId: body.taskId, sessionId: 'dsh-session-t1', state: 'accepted', acceptedAt: Date.now() }, 202)
    }
    if (pathname.startsWith('/status/')) {
      const taskId = decodeURIComponent(pathname.slice('/status/'.length))
      const left = statusFailuresLeft.get(taskId) || 0
      if (left > 0) {
        statusFailuresLeft.set(taskId, left - 1)
        return new Response('Gateway Timeout', { status: 504 })
      }
      const task = nativeTasks.get(taskId)
      if (!task) return reply({ ok: false, code: 'TASK_NOT_FOUND' }, 404)
      task.replies += 1
      return reply({
        ok: true, taskId, sessionId: 'dsh-session-t1', state: 'completed', model: 'nth/deepseek-v4.1-flash',
        acceptedAt: Date.now(), startedAt: Date.now(), finishedAt: Date.now(), resultText: task.first ? 'first ok' : 'second ok',
        evidence: { pid: process.pid, exit_code: 0, raw_event_id: 'dsh-desktop:dsh-session-t1:' + task.turn, timestamp: Date.now() },
      })
    }
    if (pathname === '/cancel') { cancelCalls++; return reply({ ok: true, cancelled: true }) }
    return reply({ ok: false, error: 'unexpected route ' + pathname }, 404)
  }

  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router, scanMs: 30 })
  const dispatcher = createLocalDispatcher({
    store, router, outbox,
    schedulerOptions: { scanMs: 40, stopUnconfirmedTtlMs: 5000 },
    adapters: {
      dsh: (args) => executeDshTask({ ...args, desktopFetch, brokerKeyPath: keyFile, timeoutMs: 2000, pollMs: 5, maxTransientFailures: 2, spawnImpl: () => { spawnCalls += 1; throw new Error('no headless fallback after accepted'); } }),
    },
  })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  outbox.start()
  dispatcher.scheduler.start()
  try {
    const r1 = svc.submit('room_post', { roomId: 'r1', sender: 'keith', content: '@dsh first', mentions: ['dsh'] }, { actor: 'keith', override: true })
    const r2 = svc.submit('room_post', { roomId: 'r1', sender: 'keith', content: '@dsh second', mentions: ['dsh'] }, { actor: 'keith', override: true })
    const t1Id = r1.dispatched[0].taskId
    const t2Id = r2.dispatched[0].taskId

    // Two consecutive 504 observations exhaust the adapter's transient budget. The Broker
    // defers the SAME desktop task for recovery; it is not terminal and nothing is cancelled.
    await waitUntil(() => store.getTask(t1Id).exec_status === 'queued' && store.getTask(t1Id).recovery_needed === 1 && store.getTask(t1Id).last_error_code === 'DSH_DESKTOP_RETRYABLE', 3000, 5)
    const deferred = store.getTask(t1Id)
    assert.equal(deferred.last_error_code, 'DSH_DESKTOP_RETRYABLE')
    assert.equal(deferred.last_error_code === 'STOP_UNCONFIRMED', false)
    assert.equal(deferred.executor_kind, 'dsh-desktop')
    assert.equal(deferred.finished_at, null)
    assert.equal(cancelCalls, 0, '5xx must not automatically cancel the native task')
    assert.equal(spawnCalls, 0, 'an accepted desktop task must never fall back to headless')
    assert.equal(nativeTasks.size, 1, 'only the first task is admitted while the desktop task is recovering')
    assert.equal(store.getTask(t2Id).exec_status, 'queued', 'same-room work stays blocked until the original outcome is known')
    assert.equal(store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', 'r1', 'dsh')?.native_session_id, 'dsh-session-t1')
    assert.equal(store.healthMetrics().blockedByStopUnconfirmed, 0)

    await waitUntil(() => store.getTask(t1Id).exec_status === 'completed' && store.getTask(t2Id).exec_status === 'completed', 6000)
    assert.equal(cancelCalls, 0)
    assert.equal(spawnCalls, 0)
    assert.equal(store.getTask(t1Id).result_text, 'first ok')
    assert.equal(store.getTask(t2Id).result_text, 'second ok')
    assert.deepEqual([...nativeTasks.values()].map((task) => [task.first ? 'first' : 'second', task.replies]), [['first', 1], ['second', 1]], 'each native task produced exactly one terminal reply')
    assert.equal(requests.filter((request) => request.pathname === '/submit' && nativeTasks.size >= 1).length >= 3, true)
    assert.equal(requests.some((request) => request.pathname === '/cancel' || request.pathname === '/run'), false)
    assert.equal(requests.filter((request) => request.method === 'POST' && request.pathname === '/submit').length, 3, 't1 submitted twice with the same id (deferred recovery), t2 once')
    const types = store.all('SELECT event_type FROM task_events WHERE task_id=? ORDER BY event_id', t1Id).map((event) => event.event_type)
    assert.ok(types.includes('recovering'))
    assert.ok(!types.includes('cancelled') && !types.includes('failed') && !types.includes('unknown'))
    assert.equal(store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', 'r1', 'dsh').native_session_id, 'dsh-session-t1')
    assert.equal(store.getTask(t1Id).attempt_no >= 2, true)
    assert.equal(store.getTask(t1Id).recovery_needed, 0)
  } finally {
    await dispatcher.scheduler.stop()
    await outbox.stop()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T2: unknown desktop evidence keeps binding and blocks the room; restart re-attaches and reuses the same native task', async () => {
  const dir = makeTmpDir('broker-t2-')
  const keyFile = path.join(dir, 'broker.key')
  fs.writeFileSync(keyFile, 'test-key', 'utf8')
  const dbPath = path.join(dir, 'broker.db')
  const sessionId = 'dsh-old-session'
  let t1Id = null
  let t2Id = null
  let recovered = false
  let cancelCalls = 0
  let spawnCalls = 0
  const requests = []
  const records = new Map()
  const submitBodies = new Map()
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const desktopFetch = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname
    requests.push({ pathname, method: init.method || 'GET' })
    if (pathname === '/submit') {
      const body = JSON.parse(init.body)
      const existing = records.has(body.taskId)
      if (!submitBodies.has(body.taskId)) submitBodies.set(body.taskId, [])
      submitBodies.get(body.taskId).push(body)
      if (!existing) records.set(body.taskId, { taskId: body.taskId, sessionId: body.sessionId || sessionId, acceptedAt: Date.now(), nativeFollowups: 1 })
      const record = records.get(body.taskId)
      return reply({ ok: true, taskId: record.taskId, sessionId: record.sessionId, state: existing ? 'running' : 'accepted', acceptedAt: record.acceptedAt, ...(existing ? { startedAt: record.acceptedAt + 1 } : {}) }, 202)
    }
    if (pathname === '/cancel') { cancelCalls++; return reply({ ok: true, cancelled: true }) }
    if (pathname.startsWith('/status/')) {
      const taskId = decodeURIComponent(pathname.slice('/status/'.length))
      const record = records.get(taskId)
      if (!record) return reply({ ok: false, code: 'TASK_NOT_FOUND' }, 404)
      if (taskId === t1Id && !recovered) {
        return reply({ ok: true, taskId, sessionId: record.sessionId, state: 'unknown', acceptedAt: record.acceptedAt, code: 'DSH_DESKTOP_UNKNOWN', error: 'native outcome not confirmed yet' })
      }
      const first = taskId === t1Id
      return reply({
        ok: true, taskId, sessionId: record.sessionId, state: 'completed', model: 'nth/deepseek-v4.1-flash',
        acceptedAt: record.acceptedAt, startedAt: record.acceptedAt + 1, finishedAt: Date.now(),
        resultText: first ? 'old-native-ok' : 'new-room-ok',
        evidence: { pid: process.pid, exit_code: 0, raw_event_id: 'dsh-desktop:' + record.sessionId + ':' + (first ? 1 : 2), timestamp: Date.now() },
      })
    }
    return reply({ ok: false, error: 'unexpected route ' + pathname }, 404)
  }
  const startBroker = (store, tag) => {
    const leaseMgr = createLeaseWorktree(store)
    const router = createRouter(store, leaseMgr)
    const outbox = createOutbox({ store, router, scanMs: 30 })
    const dispatcher = createLocalDispatcher({
      store, router, outbox,
      schedulerOptions: { scanMs: 30, stopUnconfirmedTtlMs: 120 },
      adapters: {
        dsh: (args) => executeDshTask({ ...args, desktopFetch, brokerKeyPath: keyFile, timeoutMs: 2000, pollMs: 5, spawnImpl: () => { spawnCalls++; throw new Error('explicit desktop recovery must not use headless'); } }),
      },
    })
    const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
    return { tag, leaseMgr, router, outbox, dispatcher, svc }
  }

  const store = createStore(dbPath, { stopUnconfirmedTtlMs: 120 })
  store.ensureRoom('r2', 'R2')
  store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)',
    'r2', 'dsh', sessionId, 'deepseek-v4.1-flash', null, Date.now())
  const firstBroker = startBroker(store, 'first')
  firstBroker.outbox.start()
  firstBroker.dispatcher.scheduler.start()
  let secondBroker = null
  let store2 = null
  try {
    const r1 = firstBroker.svc.submit('room_post', { roomId: 'r2', sender: 'keith', content: '@dsh first', mentions: ['dsh'] }, { actor: 'keith', override: true })
    const r2 = firstBroker.svc.submit('room_post', { roomId: 'r2', sender: 'keith', content: '@dsh second', mentions: ['dsh'] }, { actor: 'keith', override: true })
    t1Id = r1.dispatched[0].taskId
    t2Id = r2.dispatched[0].taskId

    await waitUntil(() => store.getTask(t1Id).exec_status === 'unknown')
    const bindingQuery = 'SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?'
    assert.equal(store.getTask(t1Id).last_error_code, 'DSH_DESKTOP_UNKNOWN')
    assert.equal(store.getTask(t2Id).exec_status, 'queued')
    assert.equal(store.get(bindingQuery, 'r2', 'dsh').native_session_id, sessionId)
    const beforeRestart = store.get(bindingQuery, 'r2', 'dsh')
    // Longer than stopUnconfirmedTtlMs plus several scheduler scans: desktop unknown is never isolated as an old headless session.
    await delay(350)
    assert.equal(store.getTask(t1Id).exec_status, 'unknown')
    assert.equal(store.getTask(t1Id).last_error_code, 'DSH_DESKTOP_UNKNOWN')
    assert.equal(store.getTask(t2Id).exec_status, 'queued')
    assert.equal(store.get(bindingQuery, 'r2', 'dsh').native_session_id, sessionId)
    assert.equal(cancelCalls, 0)
    assert.equal(spawnCalls, 0)
    assert.equal(records.size, 1)
    assert.equal(records.get(t1Id).nativeFollowups, 1)
    assert.equal(store.healthMetrics().stopUnconfirmedTasks, 0)

    await firstBroker.dispatcher.scheduler.stop()
    await firstBroker.outbox.stop()
    store.close()

    // A real Broker restart reopens the durable journal. Unknown explicit desktop work is offered
    // back to the same native task; the persisted request and binding are reused.
    recovered = true
    store2 = createStore(dbPath, { stopUnconfirmedTtlMs: 120 })
    assert.equal(store2.reconcileOnStartup(), 1)
    assert.equal(store2.reconcileOnStartup(), 0, 'startup reconciliation is idempotent')
    const reattached = store2.getTask(t1Id)
    assert.equal(reattached.exec_status, 'queued')
    assert.equal(reattached.recovery_needed, 1)
    assert.equal(reattached.executor_kind, 'dsh-desktop')
    assert.equal(reattached.current_attempt_id, null)
    assert.match(reattached.executor_request_json, new RegExp(t1Id))
    assert.equal(store2.getTask(t2Id).exec_status, 'queued')
    assert.equal(store2.get(bindingQuery, 'r2', 'dsh').native_session_id, sessionId)

    secondBroker = startBroker(store2, 'second')
    secondBroker.outbox.start()
    secondBroker.dispatcher.scheduler.start()
    await waitUntil(() => store2.getTask(t1Id).exec_status === 'completed' && store2.getTask(t2Id).exec_status === 'completed', 6000)
    assert.equal(store2.getTask(t1Id).result_text, 'old-native-ok')
    assert.equal(store2.getTask(t2Id).result_text, 'new-room-ok')
    assert.equal(store2.getTask(t1Id).attempt_no, 2)
    assert.equal(store2.getTask(t1Id).recovery_needed, 0)
    assert.equal(records.get(t1Id).nativeFollowups, 1, 'restart re-attached the original native task; it did not issue a second native followup')
    assert.equal(records.get(t1Id).sessionId, sessionId)
    assert.equal(records.get(t2Id).sessionId, sessionId)
    assert.equal(records.size, 2, 'exactly two native tasks were ever created: the original plus the newly admitted queued task')
    assert.deepEqual(submitBodies.get(t1Id), [submitBodies.get(t1Id)[0], submitBodies.get(t1Id)[0]], 'recovery replays the exact same taskId and core request')
    assert.equal(submitBodies.get(t1Id)[0].sessionId, sessionId)
    assert.equal(submitBodies.get(t1Id)[0].prompt.includes('first'), true)
    assert.equal(store2.get(bindingQuery, 'r2', 'dsh').native_session_id, sessionId)
    assert.equal(store2.healthMetrics().stopUnconfirmedTasks, 0)
    assert.equal(store2.healthMetrics().blockedByStopUnconfirmed, 0)
    const types = store2.all('SELECT event_type FROM task_events WHERE task_id=? ORDER BY event_id', t1Id).map((event) => event.event_type)
    assert.ok(types.includes('recovered') && types.includes('completed'))
    assert.ok(!types.includes('failed') && !types.includes('cancelled') && !types.includes('isolated'))
    assert.equal(cancelCalls, 0)
    assert.equal(spawnCalls, 0)
    assert.equal(requests.some((request) => request.pathname === '/run'), false)
    assert.equal(requests.filter((request) => request.method === 'POST' && request.pathname === '/submit').length, 3)
    assert.equal(beforeRestart.native_session_id, sessionId)
  } finally {
    await secondBroker?.dispatcher.scheduler.stop()
    await secondBroker?.outbox.stop()
    store2?.close()
    try { await firstBroker.dispatcher.scheduler.stop() } catch {}
    try { await firstBroker.outbox.stop() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T3 & T4: Antigravity reuses session on alias model, binds early on creation, and recreates only on real model switch', async () => {
  const dir = makeTmpDir('broker-t34-')
  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router, scanMs: 25 })

  const calls = []
  let seq = 0
  const dispatcher = createLocalDispatcher({
    store, router, outbox, probeAntigravitySidecar: async () => ({ online: false, modelSwitchOnFollowup: false }),
    schedulerOptions: { scanMs: 30 },
    adapters: {
      antigravity: async ({ sessionId, model, onSessionCreated }) => {
        calls.push({ sessionId, model })
        const cid = sessionId || `agy-sess-${++seq}`
        if (!sessionId) onSessionCreated?.(cid)
        return {
          conversationId: cid,
          model: 'MODEL_底层真实枚举名_' + model,
          resultText: `reply-${calls.length}`,
          evidence: { pid: process.pid, exit_code: 0, raw_event_id: `agy:${calls.length}`, timestamp: Date.now() },
        }
      },
    },
  })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  outbox.start()
  dispatcher.scheduler.start()
  try {
    const post = (content, model) => {
      const r = svc.submit('room_post', { roomId: 'r3', sender: 'keith', content, mentions: ['antigravity'], models: { antigravity: model } }, { actor: 'keith', override: true })
      return r.dispatched[0].taskId
    }
    const t1 = post('@antigravity turn 1', 'flash_lite')
    await waitUntil(() => store.getTask(t1).exec_status === 'completed')
    const t2 = post('@antigravity turn 2', 'flash_lite')
    await waitUntil(() => store.getTask(t2).exec_status === 'completed')
    const t3 = post('@antigravity turn 3', 'pro')
    await waitUntil(() => store.getTask(t3).exec_status === 'completed')
    const t4 = post('@antigravity turn 4', 'pro')
    await waitUntil(() => store.getTask(t4).exec_status === 'completed')

    assert.equal(calls[0].sessionId, null)
    assert.equal(calls[1].sessionId, 'agy-sess-1')
    assert.equal(calls[2].sessionId, undefined)
    assert.equal(calls[3].sessionId, 'agy-sess-2')
    assert.equal(seq, 2)
    const binding = store.get('SELECT native_session_id, model FROM topic_bindings WHERE room_id=? AND agent=?', 'r3', 'antigravity')
    assert.equal(binding.native_session_id, 'agy-sess-2')
    assert.equal(binding.model, 'pro')

    // T4b: early binding even when first GetConversation fails
    let createdCid = null
    let getCalls = 0
    await assert.rejects(() => executeAntigravityTask({
      taskId: 'early-fail', sessionId: null, prompt: 'hi', model: 'flash_lite', timeoutMs: 3000, pollMs: 10, sidecarFetch: async () => { throw new Error('offline test: sidecar disabled') },
      runtime: { lsAddress: '127.0.0.1:9999', csrfToken: 'tok', agentApiExe: 'fake.exe', projectId: 'p1' },
      readReply: () => null,
      onSessionCreated: (cid) => { createdCid = cid },
      fetchImpl: async (url) => {
        if (url.endsWith('/CreateConversation')) return new Response(JSON.stringify({ conversation: { id: 'agy-early-1' } }), { status: 200 })
        getCalls++
        return new Response('err', { status: 500 })
      },
    }), /GetConversation failed 3 times/)
    assert.equal(createdCid, 'agy-early-1')
    assert.equal(getCalls, 3)
  } finally {
    await dispatcher.scheduler.stop()
    await outbox.stop()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T5: Muse outbox exposes queued -> retrying -> delivered -> replied stages via /api/state', async () => {
  const dir = makeTmpDir('broker-t5-')
  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  let pushAttempts = 0
  let shouldSucceed = false
  const outbox = createOutbox({
    store, router, scanMs: 30,
    pushMuse: async () => {
      pushAttempts++
      if (!shouldSucceed) return new Response('bad gateway', { status: 502 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })
  const dispatcher = createLocalDispatcher({ store, router, outbox, schedulerOptions: { scanMs: 50 } })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  const board = await startBoardHttpServer({ store, router, dispatcher, taskService: svc, port: 0 })
  const getState = async () => (await fetch(`http://127.0.0.1:${board.port}/api/state?roomId=r5`)).json()
  try {
    svc.submit('room_post', { roomId: 'r5', sender: 'keith', content: '@muse ping', mentions: ['muse'] }, { actor: 'keith', override: true })
    let st = await getState()
    assert.equal(st.metrics.pendingMuseOutbox, 1)
    assert.equal(st.museOutbox[0].delivery_stage, 'queued')

    outbox.start()
    await waitUntil(() => pushAttempts >= 1)
    st = await getState()
    assert.equal(st.museOutbox[0].delivery_stage, 'retrying')
    assert.match(st.museOutbox[0].last_error, /502/)

    shouldSucceed = true
    store.run("UPDATE outbox SET next_attempt_at=0 WHERE kind='muse'")
    outbox.requestFlush()
    await waitUntil(() => store.healthMetrics().pendingMuseOutbox === 0)
    st = await getState()
    assert.equal(st.museOutbox[0].delivery_stage, 'delivered')

    router.postMessage({ roomId: 'r5', sender: 'muse', content: 'pong from muse', msgType: 'reply', expectReply: false })
    st = await getState()
    assert.equal(st.museOutbox[0].delivery_stage, 'replied')
  } finally {
    await outbox.stop()
    await board.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T7 & T8 & T9: Restart recovery, stale late attempt rejection, and idempotencyKey deduplication', async () => {
  const dir = makeTmpDir('broker-t789-')
  const dbPath = path.join(dir, 'broker.db')
  const s1 = createStore(dbPath)
  s1.ensureRoom('r7', 'R7')
  const tStuck = s1.createTask({ roomId: 'r7', originAgent: 'keith', targetAgent: 'dsh', prompt: 'stuck' })
  const tQueued = s1.createTask({ roomId: 'r7', originAgent: 'keith', targetAgent: 'dsh', prompt: 'queued-after-stuck' })
  const claim1 = s1.claimNextTask('dsh', { leaseMs: 1000 })
  assert.equal(claim1.taskId, tStuck.task_id)
  s1.finishAttempt(tStuck.task_id, claim1.attemptId, 'unknown', { pid: process.pid, timestamp: Date.now() }, '504', { code: 'STOP_UNCONFIRMED', message: '504' })
  assert.equal(s1.healthMetrics().blockedByStopUnconfirmed, 1)
  s1.close()

  // T7: Restart reconciles and unblocks queue
  const s2 = createStore(dbPath)
  try {
    const recovered = s2.reconcileOnStartup()
    assert.ok(recovered >= 1)
    assert.equal(s2.getTask(tStuck.task_id).exec_status, 'failed')
    assert.equal(s2.getTask(tStuck.task_id).last_error_code, 'STOP_UNCONFIRMED_ISOLATED')
    const claim2 = s2.claimNextTask('dsh', { leaseMs: 1000 })
    assert.equal(claim2.taskId, tQueued.task_id)

    // T8: Stale attempt from tStuck cannot overwrite or pollute
    const staleRes = s2.finishAttempt(tStuck.task_id, claim1.attemptId, 'completed', { pid: process.pid, timestamp: Date.now() }, 'late reply')
    assert.equal(staleRes, null)
    assert.equal(s2.getTask(tStuck.task_id).exec_status, 'failed')
    assert.notEqual(s2.getTask(tStuck.task_id).result_text, 'late reply')

    // Complete tQueued cleanly
    const okRes = s2.finishAttempt(tQueued.task_id, claim2.attemptId, 'completed', { pid: process.pid, timestamp: Date.now() }, 'clean reply')
    assert.equal(okRes.exec_status, 'completed')

    // T9: Duplicate message with same idempotencyKey executes only once
    const leaseMgr = createLeaseWorktree(s2)
    const router = createRouter(s2, leaseMgr)
    const outbox = createOutbox({ store: s2, router, scanMs: 30 })
    let codexCalls = 0
    const dispatcher = createLocalDispatcher({
      store: s2, router, outbox, schedulerOptions: { scanMs: 30 },
      adapters: {
        codex: async ({ sessionId }) => {
          codexCalls++
          return { sessionId: sessionId || 'cx-1', model: 'gpt-6.3-astra', resultText: 'once', evidence: { pid: process.pid, exit_code: 0, raw_event_id: `cx:${codexCalls}`, timestamp: Date.now() } }
        },
      },
    })
    const svc = createTaskService({ store: s2, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
    outbox.start()
    dispatcher.scheduler.start()
    try {
      const a = svc.submit('room_post', { roomId: 'r7', sender: 'keith', content: '@codex once', mentions: ['codex'], idempotencyKey: 'idem-t9' }, { actor: 'keith', override: true })
      const b = svc.submit('room_post', { roomId: 'r7', sender: 'keith', content: '@codex once', mentions: ['codex'], idempotencyKey: 'idem-t9' }, { actor: 'keith', override: true })
      assert.equal(b.deduplicated, true)
      await waitUntil(() => s2.getTask(a.dispatched[0].taskId).exec_status === 'completed')
      await delay(80)
      assert.equal(codexCalls, 1)
    } finally {
      await dispatcher.scheduler.stop()
      await outbox.stop()
    }
  } finally {
    s2.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T10: 10-round 4-agent wakeup loop has zero missed replies, zero duplicates, and single session per local agent', async () => {
  const dir = makeTmpDir('broker-t10-')
  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const createdSessions = { antigravity: 0, codex: 0, dsh: 0 }
  let museDelivered = 0
  const outbox = createOutbox({
    store, router, scanMs: 20,
    pushMuse: async (payload) => {
      museDelivered++
      router.postMessage({ roomId: payload.roomId, sender: 'muse', content: `muse-ack-${payload.msgId}`, msgType: 'reply', expectReply: false })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })
  const makeAdapter = (agent, actualModel) => async ({ sessionId, onSessionCreated }) => {
    let sid = sessionId
    if (!sid) {
      createdSessions[agent]++
      sid = `${agent}-s${createdSessions[agent]}`
      onSessionCreated?.(sid)
    }
    return {
      conversationId: sid, sessionId: sid, model: actualModel,
      resultText: `${agent}-ok`,
      evidence: { pid: process.pid, exit_code: 0, raw_event_id: `${agent}:${Date.now()}:${Math.random()}`, timestamp: Date.now() },
    }
  }
  const dispatcher = createLocalDispatcher({
    store, router, outbox, schedulerOptions: { scanMs: 25 },
    adapters: {
      antigravity: makeAdapter('antigravity', 'MODEL_ACTUAL_FLASH_LITE'),
      codex: makeAdapter('codex', 'gpt-6.3-astra'),
      dsh: makeAdapter('dsh', 'nth/deepseek-v4.1-flash'),
    },
  })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  outbox.start()
  dispatcher.scheduler.start()
  try {
    for (let i = 1; i <= 10; i++) {
      const r = svc.submit('room_post', {
        roomId: 'r10', sender: 'keith', content: `@所有人 round ${i}`,
        mentions: ['antigravity', 'codex', 'dsh', 'muse'],
        models: { antigravity: 'flash_lite', codex: 'gpt-6.3-astra', dsh: 'deepseek-v4.1-flash' },
        idempotencyKey: `r10-round-${i}`,
      }, { actor: 'keith', override: true })
      const localIds = r.dispatched.filter((d) => d.taskId).map((d) => d.taskId)
      await waitUntil(() =>
        localIds.every((id) => store.getTask(id).reply_status === 'returned') && museDelivered >= i
      , 5000)
    }
    assert.deepEqual(createdSessions, { antigravity: 1, codex: 1, dsh: 1 })
    assert.equal(museDelivered, 10)
    for (const agent of ['antigravity', 'codex', 'dsh', 'muse']) {
      const cnt = store.get("SELECT count(*) c FROM messages WHERE room_id='r10' AND sender=? AND msg_type='reply'", agent).c
      assert.equal(cnt, 10, `${agent} should have exactly 10 replies`)
    }
    const m = store.healthMetrics()
    assert.equal(m.orphanSlots, 0)
    assert.equal(m.expiredLeases, 0)
    assert.equal(m.blockedByStopUnconfirmed, 0)
    assert.equal(m.pendingOutbox, 0)
  } finally {
    await dispatcher.scheduler.stop()
    await outbox.stop()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T11 & T12: Muse cloud reply posts without waking; saturated direct window throttles (not rejects) cloud wake; Keith stays exempt', async () => {
  const dir = makeTmpDir('broker-t1112-')
  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router, scanMs: 30 })
  const dispatcher = createLocalDispatcher({ store, router, outbox, schedulerOptions: { scanMs: 30 } })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: false })
  try {
    store.ensureRoom('r11', 'R11')
    // Saturate Muse's direct wakeup window to 12 (sliding 10-minute window, not a room counter)
    for (let i = 0; i < 12; i++) store.recordWakeupEvent({ roomId: 'r11', sender: 'muse', targets: ['dsh'], kind: 'direct' })

    // T12: Muse cloud reply posts visibly without waking targetAgent (silent reply)
    const replyRes = svc.submitCloud({
      id: 'cloud-reply-1', owner: 'muse',
      payload: { roomId: 'r11', targetAgent: 'dsh', msgType: 'reply', prompt: '缪大斯纯回复展示' },
    }, { actor: 'muse' })
    assert.equal(replyRes.dispatched.length, 0)
    const saved = store.get('SELECT sender,msg_type,content FROM messages WHERE msg_id=?', replyRes.msgId)
    assert.equal(saved.sender, 'muse')
    assert.equal(saved.msg_type, 'reply')
    assert.equal(saved.content, '缪大斯纯回复展示')

    // T12: Non-reply cloud wakeup is throttled (not rejected) while the window is saturated; message still persists
    const beforeMsgs = store.get("SELECT count(*) n FROM messages WHERE room_id='r11'").n
    const blocked = svc.submitCloud({
      id: 'cloud-chat-blocked', owner: 'muse',
      payload: { roomId: 'r11', targetAgent: 'dsh', prompt: '@dsh check' },
    }, { actor: 'muse' })
    assert.equal(blocked.dispatched.length, 0)
    assert.equal(blocked.throttled.length, 1)
    assert.equal(blocked.throttled[0].agent, 'dsh')
    assert.equal(blocked.throttled[0].reason, 'window')
    assert.equal(store.get("SELECT count(*) n FROM messages WHERE room_id='r11'").n, beforeMsgs + 1)

    // T11: Keith is exempt from Agent windows and can always wake dsh
    const keithWake = svc.submit('room_post', { roomId: 'r11', sender: 'keith', content: '@dsh new turn', mentions: ['dsh'] }, { actor: 'keith', override: true })
    assert.equal(keithWake.dispatched.length, 1)
    assert.equal(keithWake.dispatched[0].agent, 'dsh')

    // Muse remains throttled while its own window is saturated, even after Keith's message
    const stillBlocked = svc.submitCloud({
      id: 'cloud-chat-still-blocked', owner: 'muse',
      payload: { roomId: 'r11', targetAgent: 'dsh', prompt: '@dsh still blocked' },
    }, { actor: 'muse' })
    assert.equal(stillBlocked.dispatched.length, 0)
    assert.equal(stillBlocked.throttled[0].reason, 'window')
  } finally {
    await outbox.stop()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
test('T13: Agent Room exposes real Antigravity desktop models and labels DSH models with Provider ID', async () => {
  const dir = makeTmpDir('broker-t13-')
  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router, scanMs: 50 })
  const dispatcher = createLocalDispatcher({ store, router, outbox, schedulerOptions: { scanMs: 50 } })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: false })
  const board = await startBoardHttpServer({ store, router, dispatcher, taskService: svc, port: 0 })
  try {
    const base = `http://127.0.0.1:${board.port}`
    const agyRes = await (await fetch(`${base}/api/antigravity-models`)).json()
    assert.equal(agyRes.ok, true)
    assert.equal(agyRes.models.length, 10)
    const expandedIds = new Set(agyRes.models.flatMap((m) => (m.efforts?.length ? m.efforts.map((e) => e.modelId) : [m.id])))
    for (const expected of ['gemini-4-neon-high', 'gemini-helium-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5-medium', 'gemini-3.8-flash-tiered']) {
      assert.ok(expandedIds.has(expected), `missing ${expected}`)
    }
    assert.equal(expandedIds.has('flash_lite'), false)

    // Pixel UI: the catalog and provider-label logic moved from the inline HTML into same-origin app.js.
    const uiJs = await (await fetch(`${base}/app.js`)).text()
    assert.ok(uiJs.includes("api('/api/antigravity-models')"))
    assert.ok(uiJs.includes("Claude Opus 5.5"))
    assert.ok(uiJs.includes("base.startsWith('[' + prov + ']')"))
    assert.ok(uiJs.includes("'[' + prov + '] ' + base"))
  } finally {
    await outbox.stop()
    await board.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
