// Stage 2: pure status/progress questions are answered by the Broker without a model turn.
// Harness is fully offline: temp DB per test, stub dispatcher, no bridge or DSH runtime.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import {
  activeTaskState, isPureStatusQuery, findActiveAgentTasks, formatBrokerStatusReply,
} from '../broker/status_intent.mjs'

function setup(t, { now } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-broker-status-intent-'))
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => {
    try { store.close() } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  const router = createRouter(store, {})
  const drain = [], cancels = [], flushes = []
  const dispatcher = { scheduler: { requestDrain: (agent) => { drain.push(agent) } } }
  router.signals.on('cancel_task', (action) => { cancels.push(action) })
  const outbox = { requestFlush: () => { flushes.push(Date.now()) } }
  const service = createTaskService({
    store, router, dispatcher, outbox, autoDispatch: true, ...(now ? { now } : {}),
  })
  return { store, router, service, drain, cancels, flushes }
}

function bindDesktopSession(store, roomId, agent = 'dsh') {
  store.run(
    'INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)',
    roomId, agent, 'native-status-session', 'qwenwork/deepseek-flash', 'C:/offline-status-test', 1,
  )
}

// Seed a task directly in a chosen persisted state. This models rows produced by the dispatcher.
function seedTask(store, {
  roomId = 'room-status', agent = 'dsh', status = 'running', startedAt = null,
  createdAt = Date.now(), recoveryNeeded = 0, prompt = '原始长任务',
} = {}) {
  const row = store.createTask({
    roomId, originAgent: 'keith', targetAgent: agent, prompt, mode: 'parallel',
  })
  store.run(
    'UPDATE tasks SET exec_status=?,started_at=?,created_at=?,recovery_needed=? WHERE task_id=?',
    status, startedAt, createdAt, recoveryNeeded, row.task_id,
  )
  return store.getTask(row.task_id)
}

const dump = (value) => JSON.stringify(value)
const messagesIn = (store, roomId = 'room-status') =>
  store.all('SELECT msg_id,room_id,sender,mentions_json,msg_type,expect_reply,task_id,content FROM messages WHERE room_id=? ORDER BY msg_id', roomId)

test('five consecutive pure status follow-ups: one task intact, cursors and bindings untouched, no dispatch', (t) => {
  const clock = Date.now()
  const h = setup(t, { now: () => clock })
  const roomId = 'room-five'
  bindDesktopSession(h.store, roomId)
  const task = seedTask(h.store, {
    roomId, status: 'running', startedAt: clock - 125_000, createdAt: clock - 200_000,
  })
  assert.equal(task.target_session_id, 'native-status-session')
  h.store.run('INSERT INTO cursors(room_id,agent,last_read_msg_id) VALUES(?,?,?)', roomId, 'dsh', 41)
  h.store.run('INSERT INTO execution_cursors(room_id,agent,last_msg_id) VALUES(?,?,?)', roomId, 'dsh', 17)
  const taskBefore = dump(h.store.getTask(task.task_id))
  const cursorsBefore = dump(h.store.all('SELECT * FROM cursors ORDER BY room_id,agent'))
  const execBefore = dump(h.store.all('SELECT * FROM execution_cursors ORDER BY room_id,agent'))
  const bindingBefore = dump(h.store.all('SELECT * FROM topic_bindings ORDER BY room_id,agent'))
  const eventsBefore = dump(h.store.all('SELECT * FROM task_events ORDER BY event_id'))

  const questions = ['@dsh 你死了？', '@dsh 死了没', '@dsh 做到哪了？', '进度？', '@dsh 还在跑吗']
  for (const content of questions) {
    const res = h.service.submit('room_post', { roomId, sender: 'keith', content })
    assert.equal(res.intercepted, true, content)
    assert.equal(res.intent, 'status_query')
    assert.deepEqual(res.wakeups, [])
    assert.deepEqual(res.dispatched, [])
    assert.equal(res.status.agent, 'dsh')
    assert.equal(res.status.tasks.length, 1)
    assert.equal(res.status.tasks[0].taskId, task.task_id)
    assert.equal(res.status.tasks[0].state, 'running')
    assert.equal(res.status.tasks[0].elapsedMs, 125_000)
    const reply = h.store.get('SELECT * FROM messages WHERE msg_id=?', res.replyMsgId)
    assert.equal(reply.sender, 'broker')
    assert.equal(reply.msg_type, 'status')
    assert.equal(reply.expect_reply, 0)
    assert.equal(reply.task_id, null)
    assert.match(reply.content, new RegExp(task.task_id))
    assert.match(reply.content, /running，已运行 2 分 5 秒/)
    assert.match(reply.content, /未调用模型/)
  }

  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
  assert.equal(dump(h.store.getTask(task.task_id)), taskBefore)
  assert.equal(dump(h.store.all('SELECT * FROM cursors ORDER BY room_id,agent')), cursorsBefore)
  assert.equal(dump(h.store.all('SELECT * FROM execution_cursors ORDER BY room_id,agent')), execBefore)
  assert.equal(dump(h.store.all('SELECT * FROM topic_bindings ORDER BY room_id,agent')), bindingBefore)
  assert.equal(dump(h.store.all('SELECT * FROM task_events ORDER BY event_id')), eventsBefore)
  assert.equal(h.store.get('SELECT count(*) n FROM outbox').n, 0)
  assert.deepEqual(h.drain, [])
  assert.deepEqual(h.cancels, [])
  assert.deepEqual(h.flushes, [])

  const messages = messagesIn(h.store, roomId)
  assert.equal(messages.length, 10)
  for (let i = 0; i < questions.length; i++) {
    const question = messages[2 * i], reply = messages[2 * i + 1]
    assert.equal(question.sender, 'keith')
    assert.equal(question.msg_type, 'chat')
    assert.equal(question.expect_reply, 0)
    assert.equal(question.content, questions[i])
    assert.equal(question.mentions_json, '["dsh"]')
    assert.equal(reply.sender, 'broker')
    assert.equal(reply.msg_type, 'status')
  }
})

test('active states accepted, running and recovering are answered from Broker rows with elapsed time', async (t) => {
  const clock = Date.now()
  await t.test('accepted uses createdAt and is waiting', (t) => {
    const h = setup(t, { now: () => clock })
    const task = seedTask(h.store, { status: 'accepted', createdAt: clock - 5_000 })
    const res = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content: '@dsh 状态' })
    assert.equal(res.intercepted, true)
    assert.equal(res.status.tasks[0].state, 'accepted')
    assert.equal(res.status.tasks[0].elapsedMs, 5_000)
    const reply = h.store.get('SELECT content FROM messages WHERE msg_id=?', res.replyMsgId)
    assert.match(reply.content, new RegExp(`${task.task_id}：accepted，已等待 5 秒`))
    assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
    assert.deepEqual(h.drain, [])
  })
  await t.test('deferred retry row with recovery_needed=1 is recovering even when its raw status is queued', (t) => {
    const h = setup(t, { now: () => clock })
    const task = seedTask(h.store, {
      status: 'queued', recoveryNeeded: 1, createdAt: clock - 3_700_000, startedAt: clock - 3_600_000,
    })
    const res = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content: '@dsh 还在跑吗' })
    assert.equal(res.intercepted, true)
    assert.equal(res.status.tasks[0].state, 'recovering')
    assert.equal(res.status.tasks[0].elapsedMs, 3_600_000)
    const reply = h.store.get('SELECT content FROM messages WHERE msg_id=?', res.replyMsgId)
    assert.match(reply.content, new RegExp(`${task.task_id}：recovering，已运行 1 小时`))
    assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
    assert.deepEqual(h.drain, [])
  })
  await t.test('explicit recovering and cancel_requested rows are active', (t) => {
    const h = setup(t, { now: () => clock })
    // The status projection orders active rows by created_at, then task_id. Give the two
    // rows distinct creation times so the expected order cannot depend on random UUID ties.
    const recovering = seedTask(h.store, { status: 'recovering', recoveryNeeded: 1, startedAt: clock - 65_000, createdAt: clock - 70_000 })
    const cancelling = seedTask(h.store, { status: 'cancel_requested', recoveryNeeded: 1, startedAt: clock - 65_000, createdAt: clock - 60_000 })
    assert.equal(activeTaskState(recovering), 'recovering')
    assert.equal(activeTaskState(cancelling), 'cancel_requested')
    const res = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content: '@dsh 进度' })
    assert.equal(res.intercepted, true)
    assert.deepEqual(res.status.tasks.map((row) => [row.taskId, row.state]), [
      [recovering.task_id, 'recovering'], [cancelling.task_id, 'cancel_requested'],
    ])
    assert.equal(res.status.tasks[0].elapsedMs, 65_000)
    const reply = h.store.get('SELECT content FROM messages WHERE msg_id=?', res.replyMsgId)
    assert.match(reply.content, /2 个在途任务/)
    assert.match(reply.content, /recovering，已运行 1 分 5 秒/)
    assert.match(reply.content, /cancel_requested，已运行 1 分 5 秒/)
    assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 2)
    assert.deepEqual(h.drain, [])
  })
})

test('substantive or ambiguous messages pass conservatively and queue in the same bound session', (t) => {
  const h = setup(t)
  const roomId = 'room-boundary'
  bindDesktopSession(h.store, roomId)
  const existing = seedTask(h.store, { roomId, status: 'running', startedAt: Date.now() - 10_000 })
  const allowed = [
    '@dsh 方案不对换一个',
    '@dsh 顺便检查一下',
    '@dsh 进度太慢了，换一个方案',
    '@dsh 检查一下进度',
    '@dsh 你死了？顺便把日志发我',
    '@dsh 状态不对，重新跑一遍',
    '@dsh 做完了吗？做完了就把报告发我',
    '@dsh 为什么还没好',
    '@dsh 有问题，帮我看看这个报错',
    '@dsh 继续',
    '@dsh 等一下，我有新要求',
  ]
  for (const content of allowed) {
    const before = h.store.get('SELECT count(*) n FROM tasks').n
    const res = h.service.submit('room_post', { roomId, sender: 'keith', content })
    assert.equal(res.intercepted, undefined, content)
    assert.ok(Array.isArray(res.dispatched) && res.dispatched.length >= 1, content)
    assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, before + 1, content)
    const row = h.store.getTask(res.dispatched[0].taskId)
    assert.equal(row.exec_status, 'queued', content)
    assert.equal(row.target_agent, 'dsh', content)
    assert.equal(row.target_session_id, 'native-status-session', content)
    assert.equal(row.prompt, content, content)
    assert.equal(row.source_msg_id, res.msgId, content)
    assert.equal(row.recovery_needed, 0, content)
  }
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, allowed.length + 1)
  assert.equal(h.store.get('SELECT count(*) n FROM messages WHERE sender=?', 'broker').n, 0)
  assert.deepEqual(h.drain, Array(allowed.length).fill('dsh'))
  assert.deepEqual(h.cancels, [])
  const original = h.store.getTask(existing.task_id)
  assert.equal(original.exec_status, 'running')
  assert.equal(original.target_session_id, 'native-status-session')
})

test('idempotency deduplicates status replies and normal messages; conflicting reuse of a key is rejected', (t) => {
  const clock = Date.now()
  const h = setup(t, { now: () => clock })
  const existing = seedTask(h.store, { status: 'running', startedAt: clock - 7_000 })
  const key = 'status-retry-1'
  const input = { roomId: 'room-status', sender: 'keith', content: '@dsh 死了没？', idempotencyKey: key }
  const first = h.service.submit('room_post', input)
  assert.equal(first.intercepted, true)
  assert.equal(first.deduplicated, undefined)
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
  assert.equal(messagesIn(h.store).length, 2)
  const second = h.service.submit('room_post', { ...input })
  assert.equal(second.deduplicated, true)
  assert.equal(second.wake, false)
  assert.equal(second.intercepted, true)
  assert.equal(second.replyMsgId, first.replyMsgId)
  assert.equal(second.msgId, first.msgId)
  assert.equal(second.status.tasks[0].elapsedMs, 7_000)
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
  assert.equal(messagesIn(h.store).length, 2)
  assert.equal(h.store.get('SELECT count(*) n FROM request_dedup').n, 1)
  assert.deepEqual(h.drain, [])
  assert.deepEqual(h.flushes, [])
  assert.throws(() => h.service.submit('room_post', { ...input, content: '@dsh 进度' }), /key conflict/i)
  assert.equal(messagesIn(h.store).length, 2)
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)

  // The same dedupe contract applies when the first message is real work that is not intercepted.
  const work = { roomId: 'room-status', sender: 'keith', content: '@dsh 方案不对换一个', idempotencyKey: 'work-retry-1' }
  const workFirst = h.service.submit('room_post', work)
  assert.equal(workFirst.intercepted, undefined)
  assert.equal(workFirst.dispatched.length, 1)
  const workTaskId = workFirst.dispatched[0].taskId
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 2)
  assert.deepEqual(h.drain, ['dsh'])
  const workSecond = h.service.submit('room_post', { ...work })
  assert.equal(workSecond.deduplicated, true)
  assert.equal(workSecond.wake, false)
  assert.equal(workSecond.dispatched[0].taskId, workTaskId)
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 2)
  assert.deepEqual(h.drain, ['dsh'])
  assert.equal(h.store.get('SELECT count(*) n FROM messages').n, 3)
  assert.equal(h.store.getTask(existing.task_id).exec_status, 'running')
  assert.throws(() => h.service.submit('room_post', { ...work, content: '@dsh 顺便检查一下' }), /key conflict/i)
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 2)
  assert.deepEqual(h.drain, ['dsh'])
})

test('stop instructions are not swallowed: only explicit pause stops and emits the existing cancel signal', (t) => {
  const h = setup(t)
  const task = seedTask(h.store, { status: 'running', startedAt: Date.now() - 10_000 })
  for (const instruction of ['停止', '取消', '停下！', '@dsh 别跑了，停下来']) {
    assert.equal(isPureStatusQuery(instruction, 'dsh'), false, instruction)
  }
  const res = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content: '停止' })
  assert.equal(res.intercepted, undefined)
  assert.equal(h.cancels.length, 0)
  assert.equal(h.router.pauseRoom({roomId:'room-status',actor:'keith',reason:'停止'}).paused, true)
  assert.equal(h.store.get('SELECT status FROM rooms WHERE room_id=?', 'room-status').status, 'paused')
  assert.equal(h.cancels.length, 1)
  assert.equal(h.cancels[0].taskId, task.task_id)
  assert.equal(h.cancels[0].agent, 'dsh')
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
  assert.equal(h.store.get('SELECT count(*) n FROM messages WHERE sender=?', 'broker').n, 0)
  const saved = messagesIn(h.store)
  assert.equal(saved.length, 2)
  assert.equal(saved[1].msg_type, 'system')
  assert.match(saved[1].content, /停止|暂停/)
  assert.deepEqual(h.drain, [])
  assert.equal(h.flushes.length, 1)
})

test('explicit task_cancel keeps using router.cancelTask independently of status interception', (t) => {
  const h = setup(t)
  const task = seedTask(h.store, { status: 'running', startedAt: Date.now() - 10_000 })
  const action = h.router.cancelTask({ sender: 'keith', taskId: task.task_id, reason: '用户取消' })
  assert.equal(action.taskId, task.task_id)
  assert.equal(action.agent, 'dsh')
  assert.equal(h.cancels.length, 1)
  assert.deepEqual(h.cancels[0], action)
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 1)
  assert.equal(h.store.get('SELECT count(*) n FROM messages WHERE sender=?', 'broker').n, 0)
})

for (const status of ['queued', 'completed', 'failed', 'cancelled', 'unknown']) {
  test(`no active task: status text is not intercepted when the only task is ${status}`, (t) => {
    const h = setup(t)
    const existing = seedTask(h.store, { status })
    assert.equal(activeTaskState(existing), null)
    const content = '@dsh 你死了？'
    const res = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content })
    assert.equal(res.intercepted, undefined)
    assert.equal(res.dispatched.length, 1)
    assert.notEqual(res.dispatched[0].taskId, existing.task_id)
    const fresh = h.store.getTask(res.dispatched[0].taskId)
    assert.equal(fresh.exec_status, 'queued')
    assert.equal(fresh.prompt, content)
    assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 2)
    assert.equal(h.store.get('SELECT count(*) n FROM messages WHERE sender=?', 'broker').n, 0)
    const saved = messagesIn(h.store)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].msg_type, 'chat')
    assert.equal(saved[0].content, content)
    assert.deepEqual(h.drain, ['dsh'])
  })
}

test('active tasks for another room or another target agent do not trigger interception', (t) => {
  const h = setup(t)
  const otherRoom = seedTask(h.store, { roomId: 'room-other', status: 'running', startedAt: Date.now() - 5_000 })
  const otherAgent = seedTask(h.store, { roomId: 'room-status', agent: 'codex', status: 'running', startedAt: Date.now() - 5_000 })
  assert.equal(activeTaskState(otherRoom), 'running')
  assert.equal(activeTaskState(otherAgent), 'running')
  assert.deepEqual(findActiveAgentTasks(h.store, { roomId: 'room-status', agent: 'dsh', observedAt: Date.now() }), [])
  const content = '@dsh 进度？'
  const res = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content })
  assert.equal(res.intercepted, undefined)
  assert.equal(res.dispatched.length, 1)
  assert.equal(res.dispatched[0].agent, 'dsh')
  assert.notEqual(res.dispatched[0].taskId, otherAgent.task_id)
  const fresh = h.store.getTask(res.dispatched[0].taskId)
  assert.equal(fresh.exec_status, 'queued')
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 3)
  assert.equal(h.store.get('SELECT count(*) n FROM messages WHERE sender=?', 'broker').n, 0)
  assert.deepEqual(h.drain, ['dsh'])
})

test('multi-target, task_dispatch, silent notify and non-Keith posts stay on existing paths', (t) => {
  const h = setup(t)
  seedTask(h.store, { agent: 'dsh', status: 'running', startedAt: Date.now() - 5_000 })
  seedTask(h.store, { agent: 'codex', status: 'running', startedAt: Date.now() - 5_000 })
  const broadcast = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content: '@dsh @codex 进度？' })
  assert.equal(broadcast.intercepted, undefined)
  assert.equal(broadcast.dispatched.length, 2)
  const direct = h.service.submit('task_dispatch', { roomId: 'room-status', sender: 'keith', targetAgent: 'dsh', prompt: '进度？' })
  assert.equal(direct.intercepted, undefined)
  assert.ok(direct.taskId)
  const notify = h.service.submit('room_post', { roomId: 'room-status', sender: 'codex', content: '进度？', msgType: 'notify' })
  assert.equal(notify.intercepted, undefined)
  const otherActor = h.service.submit('room_post', { roomId: 'room-status', sender: 'muse', content: '@dsh 进度？' })
  assert.equal(otherActor.intercepted, undefined)
  // Without an @mention, two active agents make the target ambiguous: pass conservatively.
  const implicit = h.service.submit('room_post', { roomId: 'room-status', sender: 'keith', content: '进度？' })
  assert.equal(implicit.intercepted, undefined)
  assert.deepEqual(implicit.wakeups, [])
  assert.deepEqual(implicit.dispatched, [])
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 6)
  assert.equal(h.store.get('SELECT count(*) n FROM messages WHERE sender=?', 'broker').n, 0)
})

test('classifier and formatter unit edges are conservative', () => {
  for (const text of [
    '你死了？', '死了没', '做到哪了？', '进度', '状态怎么样', '还在跑吗', '还活着吗',
    '现在什么情况？', '进展如何', '好了吗', '有没有卡住', '还正常吗', '进行到哪一步了',
    '进展到哪了', '做的怎么样了', '跑完没', '进度呢？',
  ]) assert.equal(isPureStatusQuery(text, 'dsh'), true, text)
  for (const text of [
    '', '方案不对换一个', '顺便检查一下', '进度太慢了换个方案', '状态不对重新跑',
    '进度报告写一下', '帮我看看状态为什么是 failed', '取消', '停止', '别做了', '放弃吧',
    '不要停继续做', '还跑吗，顺便发日志', '进度？然后重启服务', '你死了？把日志发我',
    '检查一下进度', '怎么还没做完，加快速度', '做完之后发给我', '进度 100% 了吗',
    '进度\u0000', '进度\u200b吗', 'a'.repeat(37), '现在有空吗', '停了吗',
  ]) assert.equal(isPureStatusQuery(text, 'dsh'), false, JSON.stringify(text))
  assert.equal(isPureStatusQuery('进度？', 'keith'), false)
  assert.equal(isPureStatusQuery('Are you alive?', 'codex'), true)
  for (const raw of [{ exec_status: 'completed' }, { exec_status: 'failed' }, { exec_status: 'cancelled' }, { exec_status: 'unknown' }, { exec_status: 'queued' }, { exec_status: 'queued', recovery_needed: 0 }]) {
    assert.equal(activeTaskState(raw), null)
  }
  assert.equal(activeTaskState({ exec_status: 'accepted' }), 'accepted')
  assert.equal(activeTaskState({ exec_status: 'queued', recovery_needed: 1 }), 'recovering')
  assert.equal(activeTaskState({ exec_status: 'claimed' }), 'claimed')
  assert.equal(activeTaskState({ exec_status: 'delivered' }), 'delivered')
  const now = Date.now()
  const reply = formatBrokerStatusReply('dsh', [{ taskId: 't-1', state: 'running', startedAt: now - 3_661_000, elapsedMs: 3_661_000 }], now)
  assert.match(reply, /dsh 在本房间有 1 个在途任务/)
  assert.match(reply, /t-1：running，已运行 1 小时 1 分/)
})
