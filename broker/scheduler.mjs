import { defaultDiagnosticLogger, redactDiagText } from '../core/diagnostic_log.mjs'

const AGENTS = ['antigravity', 'codex', 'dsh']
export const LOCAL_INPROC_AGENTS = Object.freeze([...AGENTS])
const MEMBER_AGENTS = new Set([...AGENTS, 'muse'])
export const DEFAULT_AGENT_HEARTBEAT_MS = 45000
export const DEFAULT_PIPE_HEARTBEAT_MS = 15000
export const DEFAULT_CLOUD_HEARTBEAT_MS = 45000

const TRANSPORT_CODES = new Set([
  'DSH_DESKTOP_UNAVAILABLE', 'DSH_DESKTOP_RETRYABLE', 'REQUEST_TIMEOUT', 'NO_RESPONSE', 'SIDECAR_OFFLINE', 'SIDECAR_TIMED_OUT',
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ENOENT', 'EAI_AGAIN', 'EPIPE', 'ENOTCONN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'TRANSPORT_ERROR',
])
const TRANSPORT_CODE_PATTERN = /(^|_)(OFFLINE|UNREACHABLE|TRANSPORT_ERROR)(_|$)/
const TRANSPORT_NAME_PATTERN = /^(TRANSPORTERROR|CONNECTIONERROR|SOCKETERROR|FETCHERROR|SIDECAROFFLINE)$/i
const TRANSPORT_MESSAGE_PATTERN = /\b(?:offline|unreachable|econnrefused|econnreset|econnaborted|etimedout|esockettimedout|enetunreach|ehostunreach|enotfound|eai_again|epipe|enotconn|socket hang up|fetch failed|connection refused|connection reset|network is down|network is unreachable|sidecar unavailable|transport (?:failed|error|unavailable))\b/i

/** True only for lower-layer connectivity failures, never for ordinary task/business errors. */
export function isAgentTransportFailure(err) {
  const pending = [err], seen = new Set()
  while (pending.length) {
    const current = pending.shift()
    if (current == null) continue
    if (typeof current === 'string') {
      if (TRANSPORT_MESSAGE_PATTERN.test(current)) return true
      continue
    }
    if (typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    const code = String(current.code || current.errno || '').trim().toUpperCase()
    const name = String(current.name || '').trim()
    if (TRANSPORT_CODES.has(code) || TRANSPORT_CODE_PATTERN.test(code) || TRANSPORT_NAME_PATTERN.test(name)) return true
    if (code === 'CONVERSATION_HTTP_ERROR' && Number(current.httpStatus) >= 500 && Number(current.httpStatus) <= 599) return true
    if (TRANSPORT_MESSAGE_PATTERN.test(String(current.message || ''))) return true
    if (current.cause) pending.push(current.cause)
    if (current.error && current.error !== current) pending.push(current.error)
  }
  return false
}

const intervalOr = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback

/**
 * Durable presence for local agents and cloud Muse. Local auto-renewal is paused on transport
 * failure and resumes after a completed task or an authenticated member Pipe request.
 */
export function createAgentHeartbeats({ store, now = Date.now, pipeIntervalMs = DEFAULT_PIPE_HEARTBEAT_MS, cloudIntervalMs = DEFAULT_CLOUD_HEARTBEAT_MS } = {}) {
  if (!store?.get || !store?.run) throw new TypeError('agent heartbeats require a store')
  const clock = typeof now === 'function' ? now : Date.now
  const pipeThrottle = intervalOr(pipeIntervalMs, DEFAULT_PIPE_HEARTBEAT_MS)
  const cloudThrottle = intervalOr(cloudIntervalMs, DEFAULT_CLOUD_HEARTBEAT_MS)
  const cloudCaps = JSON.stringify({ cloud: true })
  const degraded = new Set()
  let lastCloudWriteAt = null

  const readHeartbeat = (agent) => store.get('SELECT last_heartbeat_at FROM agent_capabilities WHERE agent=?', agent)
  const touchLocal = (agent, at) => store.run(
    "UPDATE agent_capabilities SET last_heartbeat_at=? WHERE agent=? AND adapter_pipe='local-inproc' AND last_heartbeat_at<?",
    at, agent, at,
  ).changes > 0

  function renewLocal() {
    const at = clock()
    let changed = 0
    for (const agent of LOCAL_INPROC_AGENTS) {
      if (degraded.has(agent)) continue
      if (touchLocal(agent, at)) changed++
    }
    return changed
  }

  function recordSuccess(agent) {
    if (!LOCAL_INPROC_AGENTS.includes(agent)) return false
    degraded.delete(agent)
    return touchLocal(agent, clock())
  }

  function recordFailure(agent, err) {
    if (!LOCAL_INPROC_AGENTS.includes(agent) || !isAgentTransportFailure(err)) return false
    degraded.add(agent)
    return true
  }

  function recordPipe(agent) {
    if (!MEMBER_AGENTS.has(agent)) return false
    if (LOCAL_INPROC_AGENTS.includes(agent)) degraded.delete(agent)
    const at = clock(), existing = readHeartbeat(agent)
    if (existing) {
      if (at - Number(existing.last_heartbeat_at || 0) < pipeThrottle) return false
      return store.run('UPDATE agent_capabilities SET last_heartbeat_at=? WHERE agent=? AND last_heartbeat_at<?', at, agent, at).changes > 0
    }
    if (agent === 'muse') {
      store.run("INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES('muse','cloud-mailbox',?,?)", cloudCaps, at)
    } else {
      store.run('INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES(?,?,?,?)', agent, 'local-inproc', '{}', at)
    }
    return true
  }

  function recordCloud({ force = false } = {}) {
    const at = clock()
    if (!force && lastCloudWriteAt != null && at - lastCloudWriteAt < cloudThrottle) return false
    store.run(
      "INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES('muse','cloud-mailbox',?,?) ON CONFLICT(agent) DO UPDATE SET adapter_pipe='cloud-mailbox',capabilities_json=excluded.capabilities_json,last_heartbeat_at=excluded.last_heartbeat_at",
      cloudCaps, at,
    )
    lastCloudWriteAt = at
    return true
  }

  return {
    renewLocal, recordSuccess, recordFailure, recordPipe, recordCloud,
    isDegraded: (agent) => degraded.has(agent),
  }
}

export function createScheduler({ store, executeClaim, verifyBlocked, onWakeup = null, patrolIntervalMs = 300000, patrolTimeoutMs = 900000, scanMs = 2500, leaseMs = 30000, stopUnconfirmedTtlMs, desktopUnknownTtlMs, onError = console.error, diagLog = defaultDiagnosticLogger, heartbeats = null, heartbeatIntervalMs = DEFAULT_AGENT_HEARTBEAT_MS, now = Date.now, pipeHeartbeatMs, cloudHeartbeatMs }) {
  let lastPatrol = -Infinity
  const reminded = new Set()
  function runCollabPatrol({ now: at = now() } = {}) {
    if (!onWakeup) return []
    const cutoff = at - patrolTimeoutMs
    const items = store.all(`SELECT task_id AS id,room_id,reviewer_agent AS target,'待验收' AS kind,delivered_at AS stamp
      FROM tasks WHERE delivery_status='pending_review' AND delivered_at<=? AND collab_state NOT IN ('accepted','integrated','changes_requested')
      UNION ALL SELECT task_id,room_id,origin_agent,'任务无进展',updated_at FROM tasks
      WHERE exec_status IN ('claimed','accepted','delivered','running') AND updated_at<=?
      UNION ALL SELECT wait_id,room_id,owner_agent,'写锁等待',created_at FROM collab_claim_waiters
      WHERE status='waiting' AND created_at<=?`,cutoff,cutoff,cutoff)
    const sent = []
    for (const item of items) {
      const key = ['patrol',item.kind,item.id,item.stamp].join(':')
      if (!item.target || !item.room_id || reminded.has(key) || store.get('SELECT 1 FROM collab_notices WHERE notice_key=?',key)) continue
      const receipt = onWakeup({ roomId:item.room_id,targetAgent:item.target,kind:'patrol',taskId:item.id,
        content:'@' + item.target + ' [巡检] ' + item.kind + ' ' + item.id, idempotencyKey:key })
      if (receipt?.dispatched === false) continue
      store.run('INSERT OR IGNORE INTO collab_notices VALUES(?,?)',key,at)
      reminded.add(key)
      sent.push(item)
    }
    return sent
  }
  const pending = new Set(), running = new Map()
  const presence = heartbeats || createAgentHeartbeats({ store, now, pipeIntervalMs: pipeHeartbeatMs, cloudIntervalMs: cloudHeartbeatMs })
  const localHeartbeatMs = Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0 ? heartbeatIntervalMs : 0
  let scan, heartbeat, localHeartbeat, enabled = false
  const report = (level, event, err, data = {}) => {
    try { diagLog?.[level]?.('scheduler', event, { code: err?.code || 'SCHEDULER_ERROR', error: redactDiagText(err?.message || err), ...data }) } catch {}
  }

  function requestDrain(agent) {
    if (!enabled || !AGENTS.includes(agent) || pending.has(agent)) return
    pending.add(agent)
    setImmediate(() => {
      pending.delete(agent)
      try { drainAgent(agent) } catch (err) { report('error', 'scheduler_error', err, { agent, reason: 'drain_failed' }); onError(err) }
    })
  }
  const drainAll = () => { for (const a of AGENTS) requestDrain(a) }
  const abortAttempt = (attemptId, reason = 'cancel_requested') => { running.get(attemptId)?.controller.abort(reason) }

  const checking = new Map()
  function inspect(agent, node) {
    if (!verifyBlocked || !enabled) return
    const wake = node === 'wake'
    const rows = store.all(`SELECT b.room_id,b.agent AS target_agent,t.task_id,t.target_session_id,
      t.attempt_no,t.updated_at,t.exec_status FROM topic_bindings b LEFT JOIN tasks t ON t.task_id=(
        SELECT u.task_id FROM tasks u WHERE u.room_id=b.room_id AND u.target_agent=b.agent
          AND (u.target_session_id IS NULL OR u.target_session_id=b.native_session_id)
          AND (u.exec_status='unknown' OR (b.session_state='isolated' AND u.exec_status='failed'
            AND u.last_error_code IN ('STOP_UNCONFIRMED_ISOLATED','DSH_DESKTOP_UNKNOWN_ISOLATED')))
          ORDER BY (u.exec_status='unknown') DESC,u.updated_at DESC LIMIT 1)
      WHERE b.agent=? AND b.session_state<>'archived' AND (
        (?=1 AND (b.session_state='isolated' OR t.exec_status='unknown') AND EXISTS (
          SELECT 1 FROM tasks q WHERE q.room_id=b.room_id AND q.target_agent=b.agent AND q.exec_status='queued'))
        OR (?=0 AND t.exec_status='unknown' AND (
          (t.executor_kind='dsh-desktop' AND coalesce(t.unknown_since,t.finished_at,t.updated_at)<=?) OR
          (t.last_error_code='STOP_UNCONFIRMED' AND t.updated_at<=?))))`,
      agent, Number(wake), Number(wake), now() - (desktopUnknownTtlMs ?? 60000), now() - (stopUnconfirmedTtlMs ?? 60000))
    for (const row of rows) {
      const key = JSON.stringify([agent, row.room_id])
      if (checking.has(key)) continue
      const job = verifyBlocked(row, node).then(changed => {
        if (changed) requestDrain(agent)
      }).catch(onError).finally(() => checking.delete(key))
      checking.set(key, job)
    }
  }

  function drainAgent(agent) {
    inspect(agent, 'wake')
    while (enabled) {
      const claim = store.claimNextTask(agent, { leaseMs })
      if (!claim) break
      const { taskId, attemptId } = claim
      const controller = new AbortController()
      const job = Promise.resolve().then(() => executeClaim(claim, controller)).catch((err) => {
        const status = store.getTask(taskId).exec_status === 'cancel_requested' ? 'cancelled' : 'failed'
        store.finishAttempt(taskId, attemptId, status, { timestamp: Date.now(), pid: process.pid }, err.message, err)
        report(status === 'failed' ? 'error' : 'warn', 'task_state_changed', err, { taskId, attemptId, agent, state: status, execStatus: status, reason: 'scheduler_execution_error' })
        onError(err)
      }).catch((err) => { report('error', 'scheduler_job_failed', err, { taskId, attemptId, agent }); onError(err) }).finally(() => {
        running.delete(attemptId)
        drainAll()
      })
      running.set(attemptId, { taskId, controller, job })
    }
  }

  function start() {
    if (enabled) return
    enabled = true
    drainAll()
    scan = setInterval(() => {
      try {
        store.recoverExpiredLeases()
        if (onWakeup && now() - lastPatrol >= Math.max(300000,patrolIntervalMs)) {
          lastPatrol = now()
          runCollabPatrol({ now:lastPatrol })
        }
        // Global reconciliation cannot skip a protected row while its probe is in flight.
        if (verifyBlocked) for (const agent of AGENTS) inspect(agent, 'isolate')
        else store.reconcileStopUnconfirmed?.(stopUnconfirmedTtlMs, desktopUnknownTtlMs)
        drainAll()
      } catch (err) { report('error', 'scheduler_error', err, { reason: 'maintenance_failed' }); onError(err) }
    }, scanMs).unref()
    heartbeat = setInterval(() => {
      for (const [id, { taskId, controller }] of running) {
        try {
          if (!store.heartbeatSlot(taskId, id, leaseMs)) controller.abort('lease_lost')
          else if (store.getTask(taskId).exec_status === 'cancel_requested') controller.abort('cancel_requested')
        } catch (err) { report('error', 'scheduler_error', err, { taskId, reason: 'heartbeat_failed' }); onError(err) }
      }
    }, Math.max(1, Math.floor(leaseMs / 4))).unref()
    if (localHeartbeatMs) {
      localHeartbeat = setInterval(() => {
        try { presence.renewLocal() } catch (err) { report('error', 'scheduler_error', err, { reason: 'agent_heartbeat_failed' }); onError(err) }
      }, localHeartbeatMs).unref()
    }
  }

  async function stop() {
    enabled = false
    clearInterval(scan)
    clearInterval(localHeartbeat)
    // Desktop bridge tasks are detached, not cancelled: the next Broker instance re-attaches
    // the same taskId/fingerprint. Other adapters keep their existing graceful drain behavior.
    for (const { taskId, controller } of running.values()) {
      try {
        if (store.getTask(taskId).executor_kind === 'dsh-desktop' && !controller.signal.aborted) controller.abort('shutdown')
      } catch {}
    }
    await Promise.allSettled([...running.values()].map((r) => r.job))
    await Promise.allSettled(checking.values())
    clearInterval(heartbeat)
  }

  return { start, stop, requestDrain, drainAgent, drainAll, abortAttempt, runCollabPatrol, heartbeats: presence }
}
