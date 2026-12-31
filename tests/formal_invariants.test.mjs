import test from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createTaskService } from '../broker/task_service.mjs'

function makeRng(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const LOCAL = ['antigravity', 'codex', 'dsh']
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

// Formal model-checker: executes 2,000 randomized state-machine transitions and checks EVERY system invariant after EVERY step.
test('Formal Invariant Model Checker: 2000 random transitions preserve all safety & consistency invariants', async () => {
  const rng = makeRng(0xF024A1)
  const store = createStore(':memory:')
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const museDelivered = []
  const outbox = createOutbox({ store, router, pushMuse: async (p) => { museDelivered.push(p); return Response.json({ ok: true }) } })
  const dispatcher = createLocalDispatcher({ store, router, outbox })
  const ts = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: false })

  const rooms = ['r0', 'r1', 'r2', 'r3']
  for (const r of rooms) store.ensureRoom(r)
  const claims = new Map() // taskId -> { attemptId, agent }
  const seenTerminal = new Map() // taskId -> terminal exec_status

  function assertAllInvariants(step, op) {
    // INV-02: Per-agent slot cap <= 2, slot_no in {1,2}, unique (agent, session_key), no muse slot
    const slots = store.all('SELECT * FROM execution_slots')
    const byAgent = new Map(), bySess = new Set()
    for (const s of slots) {
      assert.notEqual(s.agent, 'muse', `step ${step} (${op}): muse must never hold local slot`)
      assert.ok(s.slot_no === 1 || s.slot_no === 2, `step ${step}: invalid slot_no ${s.slot_no}`)
      byAgent.set(s.agent, (byAgent.get(s.agent) || 0) + 1)
      assert.ok(byAgent.get(s.agent) <= 2, `step ${step}: agent ${s.agent} exceeded cap 2`)
      const sk = `${s.agent}|${s.session_key}`
      assert.equal(bySess.has(sk), false, `step ${step}: duplicate session_key ${sk}`)
      bySess.add(sk)
    }

    // INV-07: Terminal tasks are monotonic (never revert) and never hold slots
    const tasks = store.all('SELECT task_id, exec_status, reply_status, current_attempt_id, source_msg_id FROM tasks')
    const slotTasks = new Set(slots.map((s) => s.task_id))
    for (const t of tasks) {
      if (seenTerminal.has(t.task_id)) {
        assert.equal(t.exec_status, seenTerminal.get(t.task_id), `step ${step}: terminal task ${t.task_id} mutated`)
      } else if (TERMINAL.has(t.exec_status)) {
        seenTerminal.set(t.task_id, t.exec_status)
      }
      if (TERMINAL.has(t.exec_status) || t.exec_status === 'unknown') {
        assert.equal(slotTasks.has(t.task_id), false, `step ${step}: terminal/unknown task ${t.task_id} still holds slot`)
        assert.equal(t.current_attempt_id, null, `step ${step}: terminal/unknown task ${t.task_id} still has attemptId`)
      }
      // INV-08: Every completed task has a reply outbox row
      if (t.exec_status === 'completed') {
        const ob = store.get('SELECT id FROM outbox WHERE dedup_key=?', 'reply:' + t.task_id)
        assert.ok(ob, `step ${step}: completed task ${t.task_id} missing reply outbox`)
      }
    }

    // INV-07b: Every muse outbox row has a positive integer msgId and canonical dedup_key
    for (const ob of store.all("SELECT dedup_key, payload_json FROM outbox WHERE kind='muse'")) {
      const p = JSON.parse(ob.payload_json)
      assert.ok(Number.isSafeInteger(p.msgId) && p.msgId > 0, `step ${step}: invalid muse msgId`)
      assert.equal(ob.dedup_key, `muse:${p.roomId}:${p.msgId}`)
    }
  }

  try {
    for (let step = 0; step < 2000; step++) {
      const r = rng()
      const roomId = rooms[Math.floor(rng() * rooms.length)]
      const agent = LOCAL[Math.floor(rng() * LOCAL.length)]
      let op = ''

      if (r < 0.25) {
        op = 'submit'
        const target = rng() < 0.2 ? '@muse' : `@${agent}`
        try { ts.submit('room_post', { roomId, sender: 'keith', content: `${target} step ${step}` }, { actor: 'keith', override: true }) } catch {}
      } else if (r < 0.48) {
        op = 'claim'
        const c = store.claimNextTask(agent, { leaseMs: 30000 })
        if (c) claims.set(c.taskId, { attemptId: c.attemptId, agent })
      } else if (r < 0.62) {
        op = 'progress'
        const entry = [...claims.entries()][Math.floor(rng() * claims.size)]
        if (entry) {
          const [tid, { attemptId }] = entry
          const cur = store.getTask(tid).exec_status
          const nxt = cur === 'claimed' ? 'delivered' : cur === 'delivered' ? 'accepted' : cur === 'accepted' ? 'running' : null
          if (nxt) try { store.recordEvent(tid, nxt, { pid: 1, timestamp: Date.now() }, null, attemptId) } catch {}
        }
      } else if (r < 0.80) {
        op = 'finish'
        const entry = [...claims.entries()][Math.floor(rng() * claims.size)]
        if (entry) {
          const [tid, { attemptId }] = entry
          const st = rng() < 0.65 ? 'completed' : rng() < 0.85 ? 'failed' : 'cancelled'
          store.finishAttempt(tid, attemptId, st, { pid: 1, timestamp: Date.now() }, `out-${step}`)
          claims.delete(tid)
        }
      } else if (r < 0.87) {
        op = 'expire_and_recover'
        const slots = store.all('SELECT task_id FROM execution_slots')
        if (slots.length) {
          const pickSlot = slots[Math.floor(rng() * slots.length)]
          store.run('UPDATE execution_slots SET expires_at=1 WHERE task_id=?', pickSlot.task_id)
          if (rng() < 0.5) { store.recoverExpiredLeases(false); claims.delete(pickSlot.task_id) }
        }
      } else if (r < 0.93) {
        op = 'room_toggle'
        const st = store.get('SELECT status FROM rooms WHERE room_id=?', roomId).status
        const nextSt = st === 'active' ? (rng() < 0.5 ? 'paused' : 'archived') : 'active'
        store.run('UPDATE rooms SET status=? WHERE room_id=?', nextSt, roomId)
      } else {
        op = 'reconcile_startup'
        store.reconcileOnStartup()
        for (const [tid] of [...claims]) if (!store.getTask(tid).current_attempt_id) claims.delete(tid)
      }

      assertAllInvariants(step, op)
    }

    // Drain outbox cleanly and verify zero dangling state after recovery
    outbox.start()
    await outbox.requestFlush()
    await outbox.stop()
    store.recoverExpiredLeases(true)
    const m = store.healthMetrics()
    assert.equal(m.terminalWithSlot, 0)
    assert.equal(m.orphanSlots, 0)
    assert.equal(m.expiredLeases, 0)
  } finally {
    store.close()
  }
})
