// P3-2 offline coverage: four-gate review workflow bound to commit hash (ISSUE-015 #1)
// and multi-room three guardrails (#2 cross-room, #3 room-title session binding,
// #4 delivery auto-wake reviewer) with event bus emissions.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'

const rejectsCode = async (fn, code, status) => {
  await assert.rejects(async () => fn(), (err) => {
    assert.equal(err.code, code)
    if (status != null) assert.equal(err.status, status)
    return true
  })
}

function makeCollabFixture(t) {
  const store = createStore(':memory:')
  const wakeups = []
  const events = []
  const center = createCollabCenter({
    store,
    onWakeup: (w) => { wakeups.push(w); return { dispatched: true } },
    eventBus: { emit: (type, payload, meta) => events.push({ type, payload, meta }) },
  })
  t.after(() => { try { store.close() } catch {} })
  store.ensureRoom('room-p3', 'Phase 3')
  const makeTask = (targetAgent = 'dsh', originAgent = 'antigravity') =>
    store.createTask({ roomId: 'room-p3', originAgent, targetAgent, prompt: `task for ${targetAgent}` }).task_id
  return { store, center, wakeups, events, makeTask }
}

test('P3-2 four-gate review workflow: delivery binds commit, auto-wakes reviewer, gate verdict validates', async (t) => {
  const { store, center, wakeups, events, makeTask } = makeCollabFixture(t)
  const taskId = makeTask('dsh', 'antigravity')

  const submitted = center.submitDelivery({ taskId, actor: 'dsh', commit: 'abc1234', summary: '实现完成' })
  assert.equal(submitted.delivery_status, 'pending_review')
  assert.equal(submitted.delivery_commit, 'abc1234')
  assert.equal(submitted.reviewer_agent, 'antigravity')

  // self_test gate auto-recorded for the delivered commit
  let gates = center.listReviewGates(taskId, { commitHash: 'abc1234' })
  assert.equal(gates.length, 1)
  assert.equal(gates[0].stage, 'self_test')
  assert.equal(gates[0].status, 'passed')
  assert.equal(gates[0].reviewerAgent, 'dsh')
  assert.equal(gates[0].commitHash, 'abc1234')

  // delivery auto-wakes the reviewer (delivery_review_wakeup) with idempotency key containing taskId:commit
  assert.equal(wakeups.length, 1)
  assert.equal(wakeups[0].kind, 'delivery_review_wakeup')
  assert.equal(wakeups[0].targetAgent, 'antigravity')
  assert.equal(wakeups[0].taskId, taskId)
  assert.equal(wakeups[0].idempotencyKey, `collab:delivery-review:${taskId}:abc1234`)
  assert.ok(wakeups[0].content.includes('abc1234'))
  assert.ok(events.some((e) => e.type === 'task.changed' && e.payload.action === 'delivery_submitted'))

  // field validation
  await rejectsCode(() => center.recordGateVerdict({ taskId, commit: 'abc1234', stage: 'bogus', verdict: 'passed', actor: 'antigravity' }), 'INVALID_GATE_STAGE', 400)
  await rejectsCode(() => center.recordGateVerdict({ taskId, commit: 'not-a-sha', stage: 'independent_review', verdict: 'passed', actor: 'antigravity' }), 'INVALID_COMMIT_HASH', 400)
  await rejectsCode(() => center.recordGateVerdict({ taskId, commit: 'abc1234', stage: 'independent_review', verdict: 'bogus', actor: 'antigravity' }), 'INVALID_GATE_STATUS', 400)

  // developer cannot independently review own delivery
  await rejectsCode(() => center.recordGateVerdict({ taskId, commit: 'abc1234', stage: 'independent_review', verdict: 'passed', actor: 'dsh' }), 'SELF_REVIEW_FORBIDDEN', 403)

  // commit must match current delivery commit
  await rejectsCode(() => center.recordGateVerdict({ taskId, commit: 'deadbee', stage: 'independent_review', verdict: 'passed', actor: 'antigravity' }), 'GATE_COMMIT_MISMATCH', 409)

  // changes_requested sets collab state and wakes the original executor with note + repro steps
  const back = center.recordGateVerdict({
    taskId, commit: 'abc1234', stage: 'independent_review', verdict: 'changes_requested', actor: 'antigravity',
    note: '边界未处理', reproSteps: 'node --test tests/p3_review_gates_guardrails.test.mjs',
  })
  assert.equal(back.status, 'changes_requested')
  assert.equal(back.reviewerAgent, 'antigravity')
  assert.equal(store.getTask(taskId).collab_state, 'changes_requested')
  const reworkWake = wakeups[wakeups.length - 1]
  assert.equal(reworkWake.kind, 'gate_changes_requested_wakeup')
  assert.equal(reworkWake.targetAgent, 'dsh')
  assert.equal(reworkWake.idempotencyKey, `collab:gate-changes:${taskId}:abc1234:independent_review`)
  assert.ok(reworkWake.content.includes('边界未处理'))
  assert.ok(reworkWake.content.includes('node --test tests/p3_review_gates_guardrails.test.mjs'))

  // new commit invalidates passed gates of the old commit only
  const reSubmitted = center.submitDelivery({ taskId, actor: 'dsh', commit: 'abc1235', summary: '修复完成' })
  assert.equal(reSubmitted.delivery_commit, 'abc1235')
  const allGates = center.listReviewGates(taskId)
  assert.equal(allGates.find((g) => g.commitHash === 'abc1234' && g.stage === 'self_test').status, 'invalidated')
  assert.equal(allGates.find((g) => g.commitHash === 'abc1234' && g.stage === 'independent_review').status, 'changes_requested')
  assert.equal(allGates.find((g) => g.commitHash === 'abc1235' && g.stage === 'self_test').status, 'passed')

  // remaining three gates pass on the new commit; independent pass marks task accepted
  const ind = center.recordGateVerdict({ taskId, commit: 'abc1235', stage: 'independent_review', verdict: 'passed', actor: 'antigravity' })
  assert.equal(ind.status, 'passed')
  assert.equal(store.getTask(taskId).collab_state, 'accepted')
  center.recordGateVerdict({ taskId, commit: 'abc1235', stage: 'integration_review', verdict: 'passed', actor: 'antigravity' })
  center.recordGateVerdict({ taskId, commit: 'abc1235', stage: 'final_approval', verdict: 'passed', actor: 'keith' })
  const finalGates = center.listReviewGates(taskId, { commitHash: 'abc1235' })
  assert.deepEqual(finalGates.map((g) => g.stage).sort(), ['final_approval', 'independent_review', 'integration_review', 'self_test'])
  for (const g of finalGates) assert.equal(g.status, 'passed')
  assert.equal(finalGates.find((g) => g.stage === 'final_approval').reviewerAgent, 'keith')
  assert.ok(events.some((e) => e.type === 'task.changed' && e.payload.action === 'gate_verdict' && e.payload.stage === 'final_approval'))

  // failed verdict is accepted and lands as changes_requested rework
  const task2 = makeTask('dsh', 'antigravity')
  center.submitDelivery({ taskId: task2, actor: 'dsh', commit: 'fedcba9', summary: 'v1' })
  const failed = center.recordGateVerdict({ taskId: task2, commit: 'fedcba9', stage: 'independent_review', verdict: 'failed', actor: 'antigravity', note: '断言失败' })
  assert.equal(failed.status, 'changes_requested')
  assert.equal(store.getTask(task2).collab_state, 'changes_requested')
  assert.equal(wakeups[wakeups.length - 1].targetAgent, 'dsh')

  // legacy short commit keeps old delivery-only behaviour (no gates recorded)
  const task3 = makeTask('dsh', 'antigravity')
  const legacy = center.submitDelivery({ taskId: task3, actor: 'dsh', commit: 'abc123', summary: 'legacy' })
  assert.equal(legacy.delivery_status, 'pending_review')
  assert.equal(center.listReviewGates(task3).length, 0)
})

test('ISSUE-015 #4: submitDelivery falls back to origin_agent when reviewer is the delivering agent', (t) => {
  const { center, wakeups, makeTask } = makeCollabFixture(t)
  const taskId = makeTask('codex', 'antigravity')
  center.submitDelivery({ taskId, actor: 'codex', commit: 'aaa1111', summary: 'done', reviewerAgent: 'codex' })
  assert.equal(wakeups.length, 1)
  assert.equal(wakeups[0].kind, 'delivery_review_wakeup')
  assert.equal(wakeups[0].targetAgent, 'antigravity')
  assert.equal(wakeups[0].idempotencyKey, `collab:delivery-review:${taskId}:aaa1111`)
})

test('ISSUE-015 #2: cross-room guardrail blocks non-human active agent posting elsewhere unless allowCrossRoom', (t) => {
  const store = createStore(':memory:')
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const events = []
  const dispatcher = { scheduler: { requestDrain() {} } }
  const outbox = { requestFlush() {} }
  const service = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: false, eventBus: { emit: (type, payload, meta) => events.push({ type, payload, meta }) } })
  t.after(() => { try { store.close() } catch {} })
  store.ensureRoom('room-A', 'Phase 2')
  store.ensureRoom('main-group', 'main')
  const activeTask = store.createTask({ roomId: 'room-A', originAgent: 'antigravity', targetAgent: 'codex', prompt: 'working on phase' })
  store.run("UPDATE tasks SET exec_status='claimed' WHERE task_id=?", activeTask.task_id)

  // codex's sole active task is in room-A; posting to main-group must be rejected
  assert.throws(() => service.submit('room_post', { roomId: 'main-group', sender: 'codex', content: '@antigravity 回调完成', mentions: ['antigravity'] }, { actor: 'codex' }), (err) => {
    assert.equal(err.code, 'CROSS_ROOM_MISMATCH')
    assert.equal(err.status, 409)
    assert.equal(err.expectedRoomId, 'room-A')
    assert.equal(err.requestedRoomId, 'main-group')
    return true
  })
  // task_dispatch inside the room is allowed (same room as active task)
  const sameRoom = service.submit('task_dispatch', { roomId: 'room-A', sender: 'codex', targetAgent: 'dsh', prompt: '继续', mode: 'queue' }, { actor: 'codex' })
  assert.ok(sameRoom.msgId)
  // task_dispatch from another room is blocked too
  assert.throws(() => service.submit('task_dispatch', { roomId: 'main-group', sender: 'codex', targetAgent: 'dsh', prompt: '串房', mode: 'queue' }, { actor: 'codex' }), (err) => err.code === 'CROSS_ROOM_MISMATCH' && err.expectedRoomId === 'room-A' && err.requestedRoomId === 'main-group')

  // explicit allowCrossRoom release hatch (options or payload)
  const released = service.submit('room_post', { roomId: 'main-group', sender: 'codex', content: '@antigravity 显式跨群', mentions: ['antigravity'], allowCrossRoom: true }, { actor: 'codex' })
  assert.ok(released.dispatched.some((d) => d.agent === 'antigravity'))
  // source_room_id is stamped on created tasks
  const created = store.get('SELECT source_room_id FROM tasks WHERE task_id=?', released.dispatched.find((d) => d.agent === 'antigravity').taskId)
  assert.equal(created.source_room_id, 'main-group')
  // options allowCrossRoom also releases
  const releasedOpt = service.submit('room_post', { roomId: 'main-group', sender: 'codex', content: '第二跳', mentions: ['dsh'] }, { actor: 'codex', allowCrossRoom: true })
  assert.ok(releasedOpt.dispatched.some((d) => d.agent === 'dsh'))
  // keith (human) is never blocked
  const human = service.submit('room_post', { roomId: 'main-group', sender: 'keith', content: '@dsh 人类群发' }, { actor: 'keith' })
  assert.ok(human.dispatched.some((d) => d.agent === 'dsh'))
  // event bus emissions
  assert.ok(events.some((e) => e.type === 'delivery.updated'))
  assert.ok(events.some((e) => e.type === 'task.changed' && e.payload.action === 'task_submitted'))
})

test('ISSUE-015 #3: dispatcher binds new session title from rooms.title and emits session/task events', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-rooms-title-'))
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => { try { store.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true }) })
  store.ensureRoom('room-title', 'Phase 2')
  store.ensureRoom('room-xyz', 'room-xyz')
  const router = createRouter(store)
  const events = []
  const titles = []
  const dispatcher = createLocalDispatcher({
    store, router, outbox: { requestFlush() {} },
    eventBus: { emit: (type, payload, meta) => events.push({ type, payload, meta }) },
    adapters: {
      antigravity: async ({ title, model, onSessionCreated }) => {
        titles.push(title)
        const cid = `agy-sess-${titles.length}`
        onSessionCreated?.(cid)
        return { conversationId: cid, model, resultText: 'ok', evidence: { pid: 1, exit_code: 0, timestamp: Date.now() } }
      },
    },
  })
  t.after(async () => { try { await dispatcher.scheduler.stop() } catch {} })
  dispatcher.scheduler.start()

  const t1 = router.dispatchTask({ sender: 'keith', roomId: 'room-title', targetAgent: 'antigravity', prompt: 'hi', model: 'gemini-4-neon-medium' })
  await dispatcher.runTaskAsync(t1.taskId)
  const t2 = router.dispatchTask({ sender: 'keith', roomId: 'room-xyz', targetAgent: 'antigravity', prompt: 'hi2', model: 'gemini-4-neon-medium' })
  await dispatcher.runTaskAsync(t2.taskId)
  assert.equal(titles[0], 'AgentRoom · Phase 2')
  assert.equal(titles[1], 'Group-room-xyz')

  const sessionEvents = events.filter((e) => e.type === 'session.state_changed')
  assert.ok(sessionEvents.some((e) => e.payload.agent === 'antigravity' && e.payload.sessionState === 'running'))
  assert.ok(sessionEvents.some((e) => e.payload.agent === 'antigravity' && e.payload.sessionState === 'idle'))
  assert.ok(events.some((e) => e.type === 'task.changed' && e.payload.execStatus === 'completed' && e.payload.taskId === t1.taskId))
})

test('P3 review gates reject unknown stage directly at store boundary', () => {
  const store = createStore(':memory:')
  try {
    store.ensureRoom('r', 'r')
    const taskId = store.createTask({ roomId: 'r', originAgent: 'antigravity', targetAgent: 'dsh', prompt: 'x' }).task_id
    assert.throws(() => store.recordReviewGate({ taskId, commitHash: 'abc1234', stage: 'bogus', status: 'passed', reviewerAgent: 'antigravity' }), (err) => err.code === 'INVALID_GATE_STAGE' || /stage/i.test(err.message))
    assert.throws(() => store.recordReviewGate({ taskId, commitHash: 'zzzz', stage: 'self_test', status: 'passed' }), (err) => /commit/i.test(err.message) || err.code === 'INVALID_COMMIT_HASH')
  } finally { store.close() }
})
