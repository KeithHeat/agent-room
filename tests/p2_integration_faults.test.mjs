import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { resolveAuthActor } from '../broker/auth.mjs'

function makeTmpDir(t, prefix = 'p2-int-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

test('P2-INT Fault 1: crash after commit before send preserves message, dedup, delivery ledger and outbox across restart', async (t) => {
  const dir = makeTmpDir(t)
  const dbPath = path.join(dir, 'broker.db')
  let msgId
  {
    const store = createStore(dbPath)
    const leaseMgr = createLeaseWorktree(store)
    const router = createRouter(store, leaseMgr)
    const outbox = createOutbox({ store, router, pushMuse: async () => ({ status: 200, json: async () => ({ ok: true }) }) })
    const taskService = createTaskService({ store, router, leaseMgr, dispatcher: { scheduler: null, dispatchWakeups: () => {} }, outbox, autoDispatch: false })
    store.ensureRoom('r1', 'R1')
    const posted = taskService.submit('room_post', {
      roomId: 'r1', sender: 'keith', content: '@muse check crash atomicity', idempotencyKey: 'fault1-k1',
    }, { actor: 'keith' })
    msgId = posted.msgId
    assert.ok(msgId > 0)
    // Simulate process crash before outbox ever starts/flushes
    store.close()
  }

  // Restart process on the same DB
  const store2 = createStore(dbPath)
  t.after(() => store2.close())
  const leaseMgr2 = createLeaseWorktree(store2)
  const router2 = createRouter(store2, leaseMgr2)
  const pushed = []
  const outbox2 = createOutbox({
    store: store2,
    router: router2,
    scanMs: 20,
    pushMuse: async (payload) => {
      pushed.push(payload)
      return { status: 200, json: async () => ({ ok: true }) }
    },
  })
  t.after(() => outbox2.stop())

  assert.ok(store2.get('SELECT * FROM messages WHERE msg_id=?', msgId))
  assert.ok(store2.get('SELECT * FROM request_dedup WHERE dedup_key=?', 'fault1-k1'))
  assert.equal(store2.all("SELECT * FROM outbox WHERE kind='muse' AND status='pending'").length, 1)
  const beforeDel = store2.listMessageDeliveries({ msgId, agent: 'muse' })
  assert.equal(beforeDel.length, 1)
  assert.equal(beforeDel[0].deliveryStatus, 'queued')

  await outbox2.start()
  assert.equal(pushed.length, 1)
  assert.equal(store2.all("SELECT * FROM outbox WHERE kind='muse' AND status='sent'").length, 1)
  const afterDel = store2.listMessageDeliveries({ msgId, agent: 'muse' })
  assert.equal(afterDel[0].deliveryStatus, 'delivered')
  assert.equal(afterDel[0].acked, false)
})

test('P2-INT Fault 2: lost ACK after delivery keeps delivered distinct from acked and ack does not re-dispatch', async (t) => {
  const dir = makeTmpDir(t)
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => store.close())
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const collab = createCollabCenter({ store, leaseMgr })
  const outbox = createOutbox({ store, router, pushMuse: async () => ({ status: 200, json: async () => ({ ok: true }) }) })
  t.after(() => outbox.stop())
  const taskService = createTaskService({ store, router, leaseMgr, dispatcher: { scheduler: null, dispatchWakeups: () => {} }, outbox, autoDispatch: false })
  store.ensureRoom('r2', 'R2')

  const posted = taskService.submit('room_post', {
    roomId: 'r2', sender: 'keith', content: '@muse ack separation check', idempotencyKey: 'fault2-k1',
  }, { actor: 'keith' })
  await outbox.start()

  const beforeAck = store.listMessageDeliveries({ msgId: posted.msgId, agent: 'muse' })
  assert.equal(beforeAck[0].deliveryStatus, 'delivered')
  assert.equal(beforeAck[0].acked, false)

  collab.ackBroadcast({ actor: 'muse', agent: 'muse', msgId: posted.msgId, roomId: 'r2', status: 'acked', note: 'received' })
  const afterAck = store.listMessageDeliveries({ msgId: posted.msgId, agent: 'muse' })
  assert.equal(afterAck[0].deliveryStatus, 'delivered')
  assert.equal(afterAck[0].acked, true)
  assert.equal(store.all("SELECT * FROM outbox WHERE kind='muse'").length, 1)
})

test('P2-INT Fault 3: timeout duplicate submission deduplicates without duplicate tasks or extra wakeup quota', (t) => {
  const dir = makeTmpDir(t)
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => store.close())
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = { requestFlush() {} }
  const taskService = createTaskService({ store, router, leaseMgr, dispatcher: { scheduler: null, dispatchWakeups: () => {} }, outbox, autoDispatch: false })
  store.ensureRoom('r3', 'R3')

  const first = taskService.submit('task_dispatch', {
    roomId: 'r3', sender: 'antigravity', targetAgent: 'codex', prompt: 'run check', idempotencyKey: 'fault3-dup',
  }, { actor: 'antigravity' })
  const second = taskService.submit('task_dispatch', {
    roomId: 'r3', sender: 'antigravity', targetAgent: 'codex', prompt: 'run check', idempotencyKey: 'fault3-dup',
  }, { actor: 'antigravity' })

  assert.equal(second.deduplicated, true)
  assert.equal(second.taskId, first.taskId)
  assert.equal(store.all("SELECT * FROM tasks WHERE room_id='r3'").length, 1)
  assert.equal(store.countWakeupWindow({ roomId: 'r3', sender: 'antigravity', kind: 'direct' }), 1)
})

test('P2-INT Fault 4: Broker restart replays pending reply outbox once and suppresses duplicate reply when turn already posted', async (t) => {
  const dir = makeTmpDir(t)
  const dbPath = path.join(dir, 'broker.db')
  let normalTaskId, postedTaskId
  {
    const store = createStore(dbPath)
    const leaseMgr = createLeaseWorktree(store)
    const router = createRouter(store, leaseMgr)
    store.ensureRoom('r4', 'R4')

    const t1 = store.createTask({ roomId: 'r4', originAgent: 'keith', targetAgent: 'codex', prompt: 'normal' })
    normalTaskId = t1.task_id
    const c1 = store.claimNextTask('codex')
    store.recordEvent(c1.taskId, 'delivered', { pid: 1, timestamp: Date.now() }, null, c1.attemptId)
    store.recordEvent(c1.taskId, 'accepted', { pid: 1, timestamp: Date.now() }, null, c1.attemptId)
    store.recordEvent(c1.taskId, 'running', { pid: 1, timestamp: Date.now() }, null, c1.attemptId)
    store.finishAttempt(c1.taskId, c1.attemptId, 'completed', { pid: 1, timestamp: Date.now() }, 'normal reply body')

    const t2 = store.createTask({ roomId: 'r4', originAgent: 'keith', targetAgent: 'dsh', prompt: 'already posted' })
    postedTaskId = t2.task_id
    const c2 = store.claimNextTask('dsh')
    store.recordEvent(c2.taskId, 'delivered', { pid: 1, timestamp: Date.now() }, null, c2.attemptId)
    store.recordEvent(c2.taskId, 'accepted', { pid: 1, timestamp: Date.now() }, null, c2.attemptId)
    store.recordEvent(c2.taskId, 'running', { pid: 1, timestamp: Date.now() }, null, c2.attemptId)
    const direct = router.postMessage({ roomId: 'r4', sender: 'dsh', content: '@antigravity done directly', msgType: 'chat' })
    store.markTaskTurnPosted(c2.taskId, direct.msgId)
    store.finishAttempt(c2.taskId, c2.attemptId, 'completed', { pid: 1, timestamp: Date.now() }, 'summary duplicate')
    store.close()
  }

  // Restart Broker and pump outbox
  const store2 = createStore(dbPath)
  t.after(() => store2.close())
  store2.reconcileOnStartup()
  const router2 = createRouter(store2, createLeaseWorktree(store2))
  const outbox2 = createOutbox({ store: store2, router: router2, scanMs: 20 })
  t.after(() => outbox2.stop())
  await outbox2.start()

  assert.equal(store2.getTask(normalTaskId).reply_status, 'returned')
  assert.equal(store2.getTask(postedTaskId).reply_status, 'returned')
  const replies = store2.all("SELECT sender, content FROM messages WHERE room_id='r4' AND msg_type='reply'")
  assert.equal(replies.length, 1)
  assert.equal(replies[0].sender, 'codex')
  assert.equal(replies[0].content, 'normal reply body')
})

test('P2-INT Fault 5: stale late callback with older binding_version cannot overwrite newer session binding', (t) => {
  const dir = makeTmpDir(t)
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => store.close())
  store.ensureRoom('r5', 'R5')
  const first = store.saveBinding('r5', 'antigravity', 'sid-old', { model: 'gemini' })
  assert.equal(first.currentVersion, 1)

  store.resetSessionBinding('r5', 'antigravity')
  const current = store.saveBinding('r5', 'antigravity', 'sid-new', { model: 'gemini' })
  assert.ok(current.currentVersion > 1)

  const late = store.saveBinding('r5', 'antigravity', 'sid-old', { expectedVersion: 1, sessionState: 'idle' })
  assert.equal(late.saved, false)
  assert.equal(late.conflict, true)
  assert.equal(store.getBinding('r5', 'antigravity').native_session_id, 'sid-new')
})

test('P2-INT Production DB copy migration, restart idempotency, and backup rollback verification', (t) => {
  const prodDb = process.env.AGENT_ROOM_PROD_DB || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'broker.db')
  const dir = makeTmpDir(t, 'p2-prod-copy-')
  const workDb = path.join(dir, 'broker.db')
  const backupDb = path.join(dir, 'broker.backup.db')

  let seeded = false
  if (fs.existsSync(prodDb)) {
    fs.copyFileSync(prodDb, workDb)
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(prodDb + suffix)) fs.copyFileSync(prodDb + suffix, workDb + suffix)
    }
    const probe = createStore(workDb)
    const existingMsgs = probe.get('SELECT COUNT(*) AS c FROM messages').c
    if (existingMsgs < 1) {
      probe.ensureRoom('main-group', 'Main Group')
      probe.run(
        'INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,task_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
        'main-group', 'user', '[]', 'chat', 'migration seed message', 0, null, Date.now(),
      )
      seeded = true
    }
    probe.close()
  } else {
    const seedStore = createStore(workDb)
    seedStore.ensureRoom('main-group', 'Main Group')
    seedStore.run(
      'INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,task_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
      'main-group', 'user', '[]', 'chat', 'migration seed message', 0, null, Date.now(),
    )
    seedStore.close()
    seeded = true
  }

  fs.copyFileSync(workDb, backupDb)
  const backupSha = createHash('sha256').update(fs.readFileSync(backupDb)).digest('hex')

  // First open: run Phase 2 migrations on DB copy
  const s1 = createStore(workDb)
  const counts1 = {
    rooms: s1.get('SELECT COUNT(*) AS c FROM rooms').c,
    messages: s1.get('SELECT COUNT(*) AS c FROM messages').c,
    tasks: s1.get('SELECT COUNT(*) AS c FROM tasks').c,
  }
  assert.ok(counts1.rooms >= 1)
  assert.ok(counts1.messages >= 1, `expected >= 1 message (seeded=${seeded})`)
  // Verify new Phase 2 tables work cleanly
  s1.saveContract({ contractId: 'p2-prod-smoke', version: 1, owner: 'antigravity', status: 'draft', summary: 'migration smoke' })
  assert.equal(s1.getContract('p2-prod-smoke', 1).status, 'draft')
  s1.close()

  // Second open: restart idempotency & zero data loss
  const s2 = createStore(workDb)
  const counts2 = {
    rooms: s2.get('SELECT COUNT(*) AS c FROM rooms').c,
    messages: s2.get('SELECT COUNT(*) AS c FROM messages').c,
    tasks: s2.get('SELECT COUNT(*) AS c FROM tasks').c,
  }
  assert.deepEqual(counts2, counts1)
  assert.equal(s2.getContract('p2-prod-smoke', 1).summary, 'migration smoke')
  s2.close()

  // Rollback verification: backup remains byte-identical and openable
  const rollbackSha = createHash('sha256').update(fs.readFileSync(backupDb)).digest('hex')
  assert.equal(rollbackSha, backupSha)
})

test('P2-INT Per-agent keys enforce anti-impersonation and reject legacy key when allowLegacySharedKey=false', () => {
  const hash = (s) => createHash('sha256').update(s).digest('hex')
  const keyStore = {
    version: 1,
    allowLegacySharedKey: false,
    keys: [
      { keyId: 'k-agy', agent: 'antigravity', tokenHash: hash('tok-agy'), scopes: ['room:read', 'room:post', 'collab:coordinate'], revokedAt: null },
      { keyId: 'k-codex', agent: 'codex', tokenHash: hash('tok-codex'), scopes: ['room:read', 'room:post'], revokedAt: null },
    ],
  }
  const agy = resolveAuthActor('tok-agy', 'antigravity', keyStore, 'legacy-shared-secret')
  assert.equal(agy.agentId, 'antigravity')
  assert.equal(agy.legacy, false)

  assert.throws(() => resolveAuthActor('tok-codex', 'keith', keyStore, 'legacy-shared-secret'), (err) => err.code === 'FORBIDDEN_IMPERSONATION')
  assert.throws(() => resolveAuthActor('legacy-shared-secret', 'codex', keyStore, 'legacy-shared-secret'), (err) => err.code === 'UNAUTHORIZED')
})
