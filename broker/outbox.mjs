import { defaultDiagnosticLogger, redactDiagText } from '../core/diagnostic_log.mjs'

export function createOutbox({ store, router, pushMuse, scanMs = 2000, onError = console.error, diagLog = defaultDiagnosticLogger }) {
  let timer, active, dirty
  const { atomic, get, run, all } = store
  const markSent = (id) =>
    run("UPDATE outbox SET status='sent',attempts=attempts+1,last_error=NULL,updated_at=? WHERE id=? AND status='pending'", Date.now(), id)

  async function deliver(row) {
    const startedAt = Date.now()
    let remoteStatus = null
    try {
      const payload = JSON.parse(row.payload_json)
      if (row.kind === 'reply') {
        atomic(() => {
          if (!get("SELECT 1 FROM outbox WHERE id=? AND status='pending'", row.id)) return
          const t = store.getTask(payload.taskId)
          if (t.exec_status !== 'completed' || t.reply_status !== 'pending_return') throw Error('invalid reply state')
          // ISSUE-012: the agent already answered directly in this room during its turn; skip the duplicate reply body.
          if (t.turn_posted_msg_id != null) {
            store.recordEvent(t.task_id, 'returned', {
              timestamp: Date.now(), raw_event_id: 'skipped-duplicate-reply:' + t.task_id,
              skippedDuplicateReply: true, turnPostedMsgId: t.turn_posted_msg_id,
            })
            markSent(row.id)
            return
          }
          const { msgId } = router.postMessage({ roomId: t.room_id, sender: t.target_agent, content: t.result_text || '(空回复)', msgType: 'reply', expectReply: false })
          run('UPDATE messages SET task_id=? WHERE msg_id=?', t.task_id, msgId)
          store.recordEvent(t.task_id, 'returned', { timestamp: Date.now(), raw_event_id: 'message:' + msgId })
          markSent(row.id)
        })
        return
      }
      if (row.kind !== 'muse' || !Number.isSafeInteger(payload.msgId) || payload.msgId <= 0 || row.dedup_key !== 'muse:' + payload.roomId + ':' + payload.msgId)
        throw Error('invalid Muse envelope')
      if (!pushMuse) throw Error('Muse transport unavailable')
      const res = await pushMuse({ ...payload, idempotencyKey: row.dedup_key })
      remoteStatus = Number.isFinite(Number(res?.status)) ? Number(res.status) : null
      if (!(res?.status >= 200 && res.status < 300)) throw Object.assign(Error('Muse HTTP ' + res?.status), { httpStatus: remoteStatus, code: 'HTTP_ERROR' })
      if ((await res.json())?.ok !== true) throw Object.assign(Error('Muse acknowledgement rejected'), { httpStatus: remoteStatus, code: 'ACK_REJECTED' })
      const okAt = Date.now()
      atomic(() => {
        if (!get("SELECT 1 FROM outbox WHERE id=? AND status='pending'", row.id)) return
        store.upsertMessageDelivery?.({
          msgId: payload.msgId, roomId: payload.roomId, agent: 'muse',
          deliveryStatus: 'delivered', wakeupStatus: 'sent', deliveredAt: okAt, incrementAttempt: true, now: okAt,
        })
        markSent(row.id)
      })
      return
    } catch (err) {
      const now = Date.now(), msg = String(err.message).slice(0, 500)
      try {
        const status = typeof err?.httpStatus === 'number' ? err.httpStatus : remoteStatus
        diagLog?.[status >= 500 ? 'error' : 'warn']?.('outbox', 'outbox_delivery_failed', {
          outboxId: row.id, kind: row.kind, provider: row.kind === 'muse' ? 'muse' : 'broker', status,
          code: err?.code || (row.kind === 'reply' && err.message === 'archived' ? 'ROOM_ARCHIVED' : 'DELIVERY_FAILED'),
          durationMs: Math.max(0, Date.now() - startedAt), attempts: row.attempts, error: redactDiagText(msg),
        })
      } catch {}
      // CE-08 fix: stop infinite retry loops when room is permanently archived
      if (row.kind === 'reply' && err.message === 'archived') {
        atomic(() => {
          const p = JSON.parse(row.payload_json)
          run("UPDATE outbox SET status='failed',attempts=attempts+1,last_error=?,updated_at=? WHERE id=? AND status='pending'", msg, now, row.id)
          try { store.recordEvent(p.taskId, 'return_failed', { timestamp: now, raw_event_id: 'archived:' + p.taskId }) } catch {}
        })
        return
      }
      if (row.kind === 'muse') {
        try {
          const p = JSON.parse(row.payload_json)
          const valid = Number.isSafeInteger(p.msgId) && p.msgId > 0 && typeof p.roomId === 'string' &&
            row.dedup_key === 'muse:' + p.roomId + ':' + p.msgId
          if (valid) {
            const transport = err?.httpStatus == null && remoteStatus == null
            store.upsertMessageDelivery?.({
              msgId: p.msgId, roomId: p.roomId, agent: 'muse',
              deliveryStatus: 'failed', wakeupStatus: transport ? 'offline' : 'failed',
              reason: transport ? 'offline' : (err?.code || 'DELIVERY_FAILED'),
              lastError: msg, incrementAttempt: true, now,
            })
          }
        } catch {}
      }
      run("UPDATE outbox SET attempts=attempts+1,last_error=?,next_attempt_at=?,updated_at=? WHERE id=? AND status='pending'",
        msg, now + Math.min(300000, 1000 * 2 ** row.attempts), now, row.id)
    }
  }

  async function pump() {
    do {
      dirty = false
      const rows = all("SELECT * FROM outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY id LIMIT 32", Date.now())
      await Promise.all(rows.map(deliver))
      if (rows.length === 32) dirty = true
    } while (dirty && timer)
  }
  function requestFlush() {
    if (!timer) return
    dirty = true
    active ??= Promise.resolve().then(pump).catch((err) => {
      try { diagLog?.error?.('outbox', 'outbox_pump_failed', { code: err?.code || 'OUTBOX_PUMP_FAILED', error: redactDiagText(err?.message || err) }) } catch {}
      return onError(err)
    }).finally(() => { active = null; if (dirty && timer) requestFlush() })
    return active
  }
  const start = () => { timer ??= setInterval(requestFlush, scanMs).unref(); return requestFlush() }
  const stop = async () => { clearInterval(timer); timer = null; await active }
  return { start, stop, requestFlush }
}
