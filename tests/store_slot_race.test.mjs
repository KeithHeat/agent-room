import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('P0 slot race: a new room binding written on session creation cannot pierce the first task slot', async () => {
  const dir = makeTmpDir('broker-slot-race-')
  const store = createStore(path.join(dir, 'broker.db'))
  const router = createRouter(store)
  let release
  let enteredResolve
  const gate = new Promise((resolve) => { release = resolve })
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  let adapterCalls = 0
  const dispatcher = createLocalDispatcher({
    store, router,
    schedulerOptions: { scanMs: 60000, leaseMs: 30000 },
    adapters: {
      dsh: async (args) => {
        adapterCalls += 1
        // Mirrors the durable desktop adapter persisting the native session after /submit is accepted.
        args.onSessionCreated('dsh-native-slot-race')
        enteredResolve()
        await gate
        return {
          sessionId: 'dsh-native-slot-race', model: args.model, resultText: 'first done',
          evidence: { pid: process.pid, exit_code: 0, raw_event_id: 'dsh-desktop:dsh-native-slot-race:0', timestamp: Date.now() },
        }
      },
    },
  })
  let t1Run
  try {
    // The first task is created and claimed in a new room while no native binding exists.
    const t1 = store.createTask({ roomId: 'room-slot-race', originAgent: 'keith', targetAgent: 'dsh', model: 'qwenwork/deepseek-v4.1-flash', prompt: 'first' })
    dispatcher.scheduler.start()
    t1Run = dispatcher.runTaskAsync(t1.task_id)
    await entered
    assert.equal(adapterCalls, 1)
    const slot1 = store.get('SELECT task_id,session_key FROM execution_slots WHERE task_id=?', t1.task_id)
    assert.equal(slot1.session_key, 'room:room-slot-race', 'the first slot was acquired before any topic binding existed')
    assert.equal(store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', 'room-slot-race', 'dsh').native_session_id, 'dsh-native-slot-race')

    // This follow-up is queued only after onSessionCreated persisted the binding.
    const t2 = store.createTask({ roomId: 'room-slot-race', originAgent: 'keith', targetAgent: 'dsh', prompt: 'second' })
    assert.equal(store.getTask(t2.task_id).target_session_id, 'dsh-native-slot-race')
    dispatcher.scheduler.drainAgent('dsh')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(adapterCalls, 1, 'the bound follow-up must not run concurrently with the still-held room slot')
    assert.equal(store.getTask(t2.task_id).exec_status, 'queued')
    assert.equal(store.get('SELECT count(*) n FROM execution_slots WHERE agent=?', 'dsh').n, 1)
    assert.equal(store.healthMetrics().queuedWithFreeSlot, 0, 'the queued follow-up has no free same-session slot')

    release()
    await t1Run
    assert.equal(store.getTask(t1.task_id).exec_status, 'completed')
  } finally {
    release()
    if (t1Run) await t1Run.catch(() => {})
    await dispatcher.scheduler.stop()
    router.signals.removeAllListeners?.()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P0 preview: Broker auto status replies are excluded from both task context boundary branches', () => {
  const dir = makeTmpDir('broker-preview-status-')
  const store = createStore(path.join(dir, 'broker.db'))
  const router = createRouter(store)
  try {
    const earlier = router.postMessage({ roomId: 'room-preview', sender: 'keith', content: 'earlier ordinary message', mentions: [] })
    const statusReply = router.recordBrokerStatusReply({
      roomId: 'room-preview', sender: 'keith', agent: 'dsh', content: '进度？', reply: '状态：running，已运行 3 秒',
    })
    const boundary = router.postMessage({ roomId: 'room-preview', sender: 'keith', content: 'new substantive request', mentions: [] })
    const replyRow = store.get('SELECT msg_type,sender FROM messages WHERE msg_id=?', statusReply.replyMsgId)
    assert.deepEqual({ ...replyRow }, { msg_type: 'status', sender: 'broker' })

    const withBoundary = store.createTask({
      roomId: 'room-preview', originAgent: 'keith', targetAgent: 'dsh', prompt: 'new substantive request', sourceMsgId: boundary.msgId,
    })
    const first = store.previewContext(withBoundary)
    const ids = first.rows.map((row) => row.msg_id)
    assert.ok(ids.includes(earlier.msgId), 'ordinary earlier chat remains in context')
    assert.ok(ids.includes(statusReply.msgId), 'the human question itself is not a Broker reply')
    assert.ok(!ids.includes(statusReply.replyMsgId), 'source boundary branch excludes msg_type=status')
    assert.equal(first.rows.some((row) => row.sender === 'broker'), false)

    const withoutBoundary = store.createTask({
      roomId: 'room-preview', originAgent: 'keith', targetAgent: 'dsh', prompt: 'later work without a source message',
    })
    const second = store.previewContext(withoutBoundary)
    assert.ok(second.rows.some((row) => row.msg_id === statusReply.msgId), 'normal chat remains visible in the fallback branch')
    assert.equal(second.rows.some((row) => row.msg_id === statusReply.replyMsgId), false, 'fallback branch excludes msg_type=status')
    assert.equal(second.rows.some((row) => row.sender === 'broker'), false)
  } finally {
    router.signals.removeAllListeners?.()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
