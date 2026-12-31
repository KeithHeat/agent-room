// P2-2 offline coverage: message_deliveries ledger, ISSUE-011 notify/coordinator,
// ISSUE-012 duplicate reply suppression, and wakeupFeedback states.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../core/store.mjs'
import { createRouter, AGENT_DIRECT_WAKEUP_LIMIT } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { authorize } from '../broker/auth.mjs'

function setup(t) {
  const store = createStore(':memory:')
  t.after(() => store.close())
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const dispatcher = { scheduler: { requestDrain() {} } }
  const outbox = { requestFlush() {} }
  const service = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: false })
  return { store, leaseMgr, router, service }
}

test('message_deliveries rows are written in the postMessage atomic transaction', (t) => {
  const { store, router } = setup(t)
  const posted = router.postMessage({ roomId: 'r', sender: 'keith', content: '@dsh 开工', mentions: ['dsh'] })
  const rows = store.listMessageDeliveries({ msgId: posted.msgId })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].agent, 'dsh')
  assert.equal(rows[0].deliveryStatus, 'queued')
  assert.equal(rows[0].wakeupStatus, 'pending')
  assert.equal(rows[0].acked, false)
  assert.equal(store.get('SELECT count(*) AS n FROM messages WHERE msg_id=?', posted.msgId).n, 1)

  // Silent notify gets a skipped ledger row instead of a wakeup, without consuming wakeup quota.
  const silent = router.postMessage({ roomId: 'r', sender: 'codex', content: 'fyi', msgType: 'notify', mentions: ['dsh'] })
  assert.deepEqual(silent.wakeups, [])
  const skipped = store.listMessageDeliveries({ msgId: silent.msgId, agent: 'dsh' })[0]
  assert.equal(skipped.wakeupStatus, 'skipped')
  assert.equal(skipped.reason, 'silent')

  // Isolated binding blocks delivery and records the reason.
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,updated_at,session_state,isolated_reason,isolated_at,binding_version) VALUES('r','antigravity','native-ag',?,'isolated','STALE_NATIVE',?,1)", Date.now(), Date.now())
  const blocked = router.postMessage({ roomId: 'r', sender: 'keith', content: '@antigravity 帮忙', mentions: ['antigravity'] })
  const blockedRow = store.listMessageDeliveries({ msgId: blocked.msgId, agent: 'antigravity' })[0]
  assert.equal(blockedRow.wakeupStatus, 'failed')
  assert.equal(blockedRow.reason, 'isolated_blocked')

  // Rejected broadcast writes neither message nor delivery rows.
  const msgCount = store.get('SELECT count(*) AS n FROM messages').n
  const deliveryCount = store.get('SELECT count(*) AS n FROM message_deliveries').n
  assert.throws(() => router.postMessage({ roomId: 'r', sender: 'codex', content: 'x', msgType: 'notify', broadcast: true }), /invalid broadcast/)
  assert.equal(store.get('SELECT count(*) AS n FROM messages').n, msgCount)
  assert.equal(store.get('SELECT count(*) AS n FROM message_deliveries').n, deliveryCount)
})

test('throttled wakeups still persist delivery rows with wakeup_status throttled', (t) => {
  const { store, router } = setup(t)
  let last
  for (let i = 0; i < AGENT_DIRECT_WAKEUP_LIMIT + 1; i++) last = router.postMessage({ roomId: 'q', sender: 'codex', content: '@muse ping' })
  assert.deepEqual(last.wakeups, [])
  const row = store.listMessageDeliveries({ msgId: last.msgId, agent: 'muse' })[0]
  assert.equal(row.wakeupStatus, 'throttled')
  assert.equal(row.reason, 'window')
  assert.equal(row.deliveryStatus, 'queued')
})

test('muse outbox delivery marks delivered without implying acked; ack is a separate fact', async (t) => {
  const { store, router, service } = setup(t)
  const res = service.submit('room_post', { roomId: 'r', sender: 'keith', content: '@muse 你好', mentions: ['muse'] }, { actor: 'keith' })
  const before = store.listMessageDeliveries({ msgId: res.msgId, agent: 'muse' })
  assert.equal(before.length, 1)
  assert.equal(before[0].deliveryStatus, 'queued')
  assert.equal(before[0].wakeupStatus, 'pending')

  const outbox = createOutbox({ store, router, scanMs: 1000, diagLog: null, pushMuse: async () => Response.json({ ok: true }) })
  await outbox.start()
  const delivered = store.listMessageDeliveries({ msgId: res.msgId, agent: 'muse' })[0]
  assert.equal(delivered.deliveryStatus, 'delivered')
  assert.equal(delivered.wakeupStatus, 'sent')
  assert.equal(delivered.acked, false)
  assert.equal(delivered.deliveredAt > 0, true)
  assert.equal(delivered.attempts, 1)

  store.run("INSERT INTO collab_broadcast_acks(msg_id,room_id,agent,status,note,acked_at) VALUES(?,?,?,?,?,?)", res.msgId, 'r', 'muse', 'acked', '', Date.now())
  const acked = store.listMessageDeliveries({ msgId: res.msgId, agent: 'muse' })[0]
  assert.equal(acked.acked, true)
  assert.equal(acked.deliveryStatus, 'delivered')
  assert.equal(acked.wakeupStatus, 'sent')
  await outbox.stop()
})

test('muse outbox transport failure records offline delivery and retry overwrites it', async (t) => {
  const { store, router, service } = setup(t)
  const res = service.submit('room_post', { roomId: 'r', sender: 'keith', content: '@muse ping', mentions: ['muse'] }, { actor: 'keith' })
  let fail = true
  const outbox = createOutbox({
    store, router, scanMs: 1000, diagLog: null,
    pushMuse: async () => {
      if (fail) throw new Error('Muse transport unavailable')
      return Response.json({ ok: true })
    },
  })
  await outbox.start()
  const failed = store.listMessageDeliveries({ msgId: res.msgId, agent: 'muse' })[0]
  assert.equal(failed.deliveryStatus, 'failed')
  assert.equal(failed.wakeupStatus, 'offline')
  assert.equal(failed.reason, 'offline')
  assert.equal(failed.attempts, 1)
  assert.match(failed.lastError, /transport unavailable/)

  fail = false
  store.run('UPDATE outbox SET next_attempt_at=0')
  await outbox.requestFlush()
  const ok = store.listMessageDeliveries({ msgId: res.msgId, agent: 'muse' })[0]
  assert.equal(ok.deliveryStatus, 'delivered')
  assert.equal(ok.wakeupStatus, 'sent')
  assert.equal(ok.lastError, null)
  assert.equal(ok.attempts, 2)
  await outbox.stop()
})

test('ISSUE-011: notify stays one-way, deliverNotice delivers, multi-target notify needs coordinator scope', (t) => {
  const { store, router, service } = setup(t)
  store.ensureRoom('r')
  const before = store.get('SELECT count(*) AS n FROM messages').n
  assert.throws(() => router.postMessage({ roomId: 'r', sender: 'codex', content: 'x', msgType: 'notify', broadcast: true }), /invalid broadcast/)
  assert.equal(store.get('SELECT count(*) AS n FROM messages').n, before)

  // Default notify stays silent: no wakeups, ledger skipped row.
  const silent = router.postMessage({ roomId: 'r', sender: 'keith', content: 'FYI', msgType: 'notify', mentions: ['dsh'] })
  assert.deepEqual(silent.wakeups, [])
  const silentRow = store.listMessageDeliveries({ msgId: silent.msgId, agent: 'dsh' })[0]
  assert.equal(silentRow.wakeupStatus, 'skipped')
  assert.equal(silentRow.reason, 'silent')

  // deliverNotice: delivered to target while expect_reply stays 0 and msg_type notify.
  const notice = service.submit('room_post', { roomId: 'r', sender: 'keith', content: '单向通知', msgType: 'notify', mentions: ['dsh'], deliverNotice: true }, { actor: 'keith' })
  const msg = store.get('SELECT msg_type, expect_reply FROM messages WHERE msg_id=?', notice.msgId)
  assert.equal(msg.msg_type, 'notify')
  assert.equal(msg.expect_reply, 0)
  assert.deepEqual(notice.wakeups, ['dsh'])
  assert.equal(notice.wakeupFeedback[0].agent, 'dsh')
  assert.notEqual(notice.wakeupFeedback[0].status, 'silent_skipped')
  const noticeRow = store.listMessageDeliveries({ msgId: notice.msgId, agent: 'dsh' })[0]
  assert.notEqual(noticeRow.wakeupStatus, 'skipped')
  assert.equal(noticeRow.taskId != null, true)

  // Unprivileged multi-target notify is rejected.
  assert.throws(() => router.postMessage({ roomId: 'r', sender: 'dsh', content: '@codex @antigravity 通知', mentions: ['codex', 'antigravity'], msgType: 'notify', deliverNotice: true }), /forbidden/)
  // Legacy credentials never get the coordinator allowance.
  assert.throws(() => router.postMessage(
    { roomId: 'r', sender: 'dsh', content: '@codex @antigravity 通知', mentions: ['codex', 'antigravity'], msgType: 'notify', deliverNotice: true },
    { authActor: { agentId: 'dsh', keyId: 'legacy-shared', scopes: ['room:post', 'collab:coordinate'], legacy: true } }
  ), /forbidden/)

  // Independent coordinator key with collab:coordinate may fan out one-way notices.
  const coord = router.postMessage(
    { roomId: 'r', sender: 'dsh', content: '@codex @antigravity 通知', mentions: ['codex', 'antigravity'], msgType: 'notify', deliverNotice: true },
    { authActor: { agentId: 'dsh', keyId: 'k1', scopes: ['collab:coordinate'], legacy: false } }
  )
  assert.deepEqual(coord.wakeups, ['codex', 'antigravity'])
  assert.equal(store.get('SELECT expect_reply FROM messages WHERE msg_id=?', coord.msgId).expect_reply, 0)
  assert.equal(store.listMessageDeliveries({ msgId: coord.msgId }).length, 2)

  const actor = Object.freeze({ agentId: 'dsh', keyId: 'k1', scopes: Object.freeze(['collab:coordinate']), legacy: false })
  assert.equal(authorize(actor, 'room_post', { sender: 'dsh' }).actor, 'dsh')
})

test('ISSUE-012: outbox reply is skipped after the agent posted its turn directly in the room', async (t) => {
  const { store, router, service } = setup(t)
  const dispatched = service.submit('task_dispatch', { roomId: 'r', sender: 'keith', targetAgent: 'dsh', prompt: '处理这个', mode: 'queue' }, { actor: 'keith' })
  const taskId = dispatched.taskId
  assert.ok(taskId)
  store.run("UPDATE tasks SET exec_status='running' WHERE task_id=?", taskId)
  const turn = service.submit('room_post', { roomId: 'r', sender: 'dsh', content: '已完成，详见结果', msgType: 'chat', mentions: [] }, { actor: 'dsh' })
  assert.equal(store.getTask(taskId).turn_posted_msg_id, turn.msgId)
  store.run("UPDATE tasks SET exec_status='completed', result_text='完成总结', reply_status='pending_return' WHERE task_id=?", taskId)

  const roomMessages = () => store.get('SELECT count(*) AS n FROM messages WHERE room_id=?', 'r').n
  const msgCount = roomMessages()
  store.enqueueOutbox('reply', 'reply:' + taskId, { taskId })
  const outbox = createOutbox({ store, router, scanMs: 1000, diagLog: null })
  await outbox.start()
  await outbox.stop()

  assert.equal(roomMessages(), msgCount)
  const row = store.get("SELECT status FROM outbox WHERE kind='reply' AND dedup_key=?", 'reply:' + taskId)
  assert.equal(row.status, 'sent')
  const ev = store.get("SELECT evidence_json FROM task_events WHERE task_id=? AND event_type='returned' ORDER BY event_id DESC LIMIT 1", taskId)
  const evd = JSON.parse(ev.evidence_json)
  assert.equal(evd.skippedDuplicateReply, true)
  assert.equal(evd.turnPostedMsgId, turn.msgId)

  // A task without a direct turn reply still returns its reply body normally.
  const plain = service.submit('task_dispatch', { roomId: 'r', sender: 'keith', targetAgent: 'dsh', prompt: '普通任务', mode: 'queue' }, { actor: 'keith' })
  assert.ok(plain.taskId)
  const afterPlain = roomMessages()
  store.run("UPDATE tasks SET exec_status='completed', result_text='普通结果', reply_status='pending_return' WHERE task_id=?", plain.taskId)
  store.enqueueOutbox('reply', 'reply:' + plain.taskId, { taskId: plain.taskId })
  const outbox2 = createOutbox({ store, router, scanMs: 1000, diagLog: null })
  await outbox2.start()
  await outbox2.stop()
  assert.equal(roomMessages(), afterPlain + 1)
})

test('wakeupFeedback reports all six @ wakeup states', (t) => {
  const { store, router, service } = setup(t)

  // idle_waking
  const idle = service.submit('room_post', { roomId: 'fb', sender: 'keith', content: '@dsh 开工', mentions: ['dsh'] }, { actor: 'keith' })
  assert.equal(idle.wakeupFeedback.length, 1)
  assert.equal(idle.wakeupFeedback[0].agent, 'dsh')
  assert.equal(idle.wakeupFeedback[0].status, 'idle_waking')
  assert.equal(idle.wakeupFeedback[0].waitingCount, 0)

  // busy_queued: target already has a running task
  store.run("UPDATE tasks SET exec_status='running' WHERE task_id=?", idle.dispatched[0].taskId)
  const busy = service.submit('room_post', { roomId: 'fb', sender: 'keith', content: '@dsh 再来一个', mentions: ['dsh'] }, { actor: 'keith' })
  assert.equal(busy.wakeupFeedback[0].status, 'busy_queued')
  assert.equal(busy.wakeupFeedback[0].waitingCount, 1)

  // isolated_blocked
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,updated_at,session_state,isolated_reason,isolated_at,binding_version) VALUES('fb','antigravity','native-ag',?,'isolated','STALE_NATIVE',?,2)", Date.now(), Date.now())
  const iso = service.submit('room_post', { roomId: 'fb', sender: 'keith', content: '@antigravity 帮忙', mentions: ['antigravity'] }, { actor: 'keith' })
  assert.equal(iso.wakeupFeedback[0].status, 'isolated_blocked')
  assert.equal(iso.wakeupFeedback[0].reason, 'STALE_NATIVE')
  assert.equal(iso.wakeupFeedback[0].sessionState, 'isolated')
  assert.equal(iso.wakeupFeedback[0].bindingVersion, 2)
  assert.equal(iso.wakeupFeedback[0].waitingCount, 1)
  const isoRow = store.listMessageDeliveries({ msgId: iso.msgId, agent: 'antigravity' })[0]
  assert.equal(isoRow.wakeupStatus, 'failed')
  assert.equal(isoRow.reason, 'isolated_blocked')

  // offline_retrying: stale heartbeat capability row
  store.run("INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES('codex','pipe','{}',?)", Date.now() - 600000)
  const off = service.submit('room_post', { roomId: 'fb', sender: 'keith', content: '@codex 在吗', mentions: ['codex'] }, { actor: 'keith' })
  assert.equal(off.wakeupFeedback[0].status, 'offline_retrying')

  // silent_skipped: notify without deliverNotice
  const silent = service.submit('room_post', { roomId: 'fb', sender: 'dsh', content: 'FYI', msgType: 'notify', mentions: ['codex'] }, { actor: 'dsh' })
  assert.equal(silent.wakeupFeedback.length, 1)
  assert.equal(silent.wakeupFeedback[0].agent, 'codex')
  assert.equal(silent.wakeupFeedback[0].status, 'silent_skipped')
  assert.equal(silent.wakeupFeedback[0].reason, 'silent')

  // throttled: direct wakeup window exhausted
  let last
  for (let i = 0; i < AGENT_DIRECT_WAKEUP_LIMIT + 1; i++) {
    last = service.submit('room_post', { roomId: 'fb-thr', sender: 'codex', content: '@antigravity ping', mentions: ['antigravity'] }, { actor: 'codex' })
  }
  assert.equal(last.wakeupFeedback.length, 1)
  assert.equal(last.wakeupFeedback[0].agent, 'antigravity')
  assert.equal(last.wakeupFeedback[0].status, 'throttled')
  assert.equal(last.wakeupFeedback[0].reason, 'window')
})
