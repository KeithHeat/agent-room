import { createScheduler } from './scheduler.mjs'
import { knowledgeHints } from '../core/shared_knowledge.mjs'
import { scrubSensitiveText } from '../core/collab_workflows.mjs'
import { probeSessionState as antigravity } from '../adapters/antigravity/adapter.mjs'
import { probeSessionState as dsh } from '../adapters/dsh/adapter.mjs'
import { probeSessionState as codex } from '../adapters/codex/adapter.mjs'
import { executeAntigravityTask, ANTIGRAVITY_CAPABILITIES, getAntigravityModelFamily, inspectAntigravitySidecar as defaultInspectAntigravitySidecar } from '../adapters/antigravity/adapter.mjs'
import { executeCodexTask, CODEX_CAPABILITIES } from '../adapters/codex/adapter.mjs'
import { executeDshTask, DSH_CAPABILITIES } from '../adapters/dsh/adapter.mjs'
import { isUsableCurrentModel, resolveCurrentModelSelection } from './model_selection.mjs'
import { DEFAULT_WORKSPACE_CWD } from '../core/workspace_defaults.mjs'
import { defaultDiagnosticLogger, redactDiagText } from '../core/diagnostic_log.mjs'

const DEFAULT_CWD = {
  antigravity: DEFAULT_WORKSPACE_CWD,
  codex: DEFAULT_WORKSPACE_CWD,
  dsh: DEFAULT_WORKSPACE_CWD,
}


const FAILURE_NOTICE_MAX = 300
const PROMPT_REDACT_MIN = 16

// 失败通知只保留单行短文本：去掉 prompt 与常见凭据形态，防止命令行或令牌灌进群聊和下一轮上下文。
export function formatFailureNotice(err, prompt = '') {
  let text = String(err?.message ?? err ?? '')
  const exactPrompt = String(prompt || '')
  for (const variant of [exactPrompt, exactPrompt.replace(/\s+/g, ' ').trim()]) {
    if (variant.length >= PROMPT_REDACT_MIN) text = text.split(variant).join('[prompt omitted]')
  }
  text = text
    .replace(/(csrf[_-]?token["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[redacted]')
    .replace(/\s+/g, ' ').trim()
  if (!text) text = '未知错误'
  const prefix = '[执行失败] '
  const room = FAILURE_NOTICE_MAX - prefix.length
  if (text.length > room) text = text.slice(0, room - 1) + '…'
  return prefix + text
}

export function collabPrompt(store, task, prompt, options = {}) {
  if (options.injectContext === false || prompt.includes('[CollabContext]')) return prompt
  const ctx = store.getTaskContext?.(task.task_id)
  const hints = ctx?.memoryHints && ctx?.skillHints ? ctx : knowledgeHints(task.prompt,task.target_agent,options)
  if (!ctx && !hints.memoryHints.length && !hints.skillHints.length) return prompt
  const campaign = task.campaign_id && store.getCampaign(task.campaign_id)
  const phase = campaign?.phases.find(p => p.key === (task.phase_key || campaign.currentPhaseKey))
  const rows = ['[CollabContext]', campaign && '长任务：' + campaign.title + ' / ' + (phase?.title || campaign.status),
    ctx && '目标：' + ctx.goal, ctx?.writeScope?.length && '写域：' + ctx.writeScope.join(', '),
    ctx?.verifyCommands?.length && '验收：' + ctx.verifyCommands.join('；'),
    ...hints.skillHints.slice(0,3).map(h => '技能：' + (h.path || h.name) + ' ' + h.summary),
    ...hints.memoryHints.slice(0,3).map(h => '历史参考：' + h.summary)]
  let block = rows.filter(Boolean).map(s => scrubSensitiveText(s,180)).join('\n')
  if (task.target_agent === 'muse') block = block.replace(/[a-z]:[\\/]\S*/gi,'[本地路径]')
  return block.slice(0,1198) + '\n\n' + prompt
}

export function createLocalDispatcher({ store, router, outbox, adapters = {}, injectContext = true, mnemonDir, skillsDir, schedulerOptions = {}, probeAntigravitySidecar: injectedProbeAntigravitySidecar, probeAgySidecar, probeSidecar, diagLog = defaultDiagnosticLogger, onTaskCompleted = null, eventBus = null } = {}) {
  const emitEvent = (type, payload, meta = {}) => {
    if (!eventBus || typeof eventBus.emit !== 'function') return
    try { eventBus.emit(type, payload, meta) } catch {}
  }
  const probeAgy = probeSidecar || probeAgySidecar || injectedProbeAntigravitySidecar || defaultInspectAntigravitySidecar
  const now = Date.now()
  for (const [agent, caps] of [['antigravity', ANTIGRAVITY_CAPABILITIES], ['codex', CODEX_CAPABILITIES], ['dsh', DSH_CAPABILITIES]]) {
    store.run(
      'INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES(?,?,?,?) ON CONFLICT(agent) DO UPDATE SET capabilities_json=excluded.capabilities_json,last_heartbeat_at=excluded.last_heartbeat_at',
      agent, 'local-inproc', JSON.stringify(caps), now
    )
  }

  const waiters = new Map()
  const scheduler = createScheduler({ store, executeClaim, verifyBlocked, ...schedulerOptions })
  const probes = { antigravity, dsh, codex }
  const flights = new Map()
  function verifyBlocked(t, node, version, through) {
    const key = JSON.stringify([t.room_id, t.target_agent])
    if (flights.has(key)) return flights.get(key)
    const job = verify(t, node, version, through).finally(() => flights.delete(key))
    flights.set(key, job)
    return job
  }

  async function verify(t, node, version, through) {
    const { room_id: room, target_agent: agent, task_id: taskId } = t
    const binding = store.getBinding(room, agent)
    const sid = binding?.native_session_id
    if (!sid || (version != null && version !== binding.binding_version) ||
        (t.target_session_id && t.target_session_id !== sid)) return false
    const probe = adapters[agent]?.probeSessionState ?? adapters.probeSessionState ?? (adapters[agent] ? null : probes[agent])
    let p
    try { p = await probe?.({ sessionId: sid, taskId, binding: { ...binding }, diagLog, node }) } catch {}
    if (p?.verified !== true || p.authenticated !== true || p.nativeSessionId !== sid ||
        (p.bindingVersion != null && p.bindingVersion !== binding.binding_version) || !['idle','running'].includes(p.state)) {
      diagLog?.warn?.('dispatcher', 'task_state_changed', { taskId, agent, roomId: room, reason: 'live_probe_unverified', state: node })
      return false
    }
    const completed = p.hasResult === true && typeof p.resultText === 'string' && !!p.resultText.trim()
    let isolatedNow = false
    const changed = store.atomic(() => {
      const current = store.getBinding(room, agent)
      if (current?.native_session_id !== sid || current.binding_version !== binding.binding_version ||
          current.session_state !== binding.session_state || store.get(`SELECT 1 FROM execution_slots WHERE agent=?
            AND session_key IN (?,?) AND expires_at>?`, agent, 'native:' + sid, 'room:' + room, Date.now())) return false
      const old = taskId && store.getTask(taskId)
      if (old && (old.exec_status !== t.exec_status || old.attempt_no !== t.attempt_no || old.updated_at !== t.updated_at)) return false
      const isolated = binding.session_state === 'isolated'
      const now = Date.now()
      if (p.hasUnconfirmedWrites === true || p.state === 'running' || p.activeRuns > 0) {
        if (!isolated && !(p.state === 'running' && p.hasProgress && p.hasUnconfirmedWrites === false)) {
          const reason = old?.executor_kind === 'dsh-desktop' ? 'DSH_DESKTOP_UNKNOWN_ISOLATED' : 'STOP_UNCONFIRMED_ISOLATED'
          store.isolateSessionBinding(room, agent, sid, { reason, now })
          isolatedNow = true
          // The binding now owns the block. A lingering unknown would veto manual recovery.
          if (old?.exec_status === 'unknown') {
            store.run(`UPDATE tasks SET exec_status='failed',last_error_code=?,unknown_since=NULL,
              recovery_needed=0,current_attempt_id=NULL,updated_at=?,finished_at=? WHERE task_id=?`, reason, now, now, taskId)
            store.run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
              taskId, 'failed', JSON.stringify({ timestamp: now, code: reason }), now)
          }
        }
        return false
      }
      if (p.hasUnconfirmedWrites !== false) return false
      if (isolated) {
        const rec = store.recoverSessionBinding(room, agent, { expectedVersion: binding.binding_version, mode: 'auto',
          actor: 'broker', evidence: { ...p, sameNativeSessionId: true, terminalConfirmed: true } })
        if (!rec.recovered) return false
      } else store.saveBinding(room, agent, sid, { expectedVersion: binding.binding_version, sessionState: 'idle' })
      if (old && (old.exec_status === 'unknown' || (isolated && old.exec_status === 'failed' && old.last_error_code?.endsWith('_ISOLATED')))) {
        const status = completed ? 'completed' : 'failed'
        store.run(`UPDATE tasks SET exec_status=?,result_text=?,last_error_code=?,last_error=NULL,
          recovery_needed=0,unknown_since=NULL,current_attempt_id=NULL,updated_at=?,finished_at=? WHERE task_id=?`,
          status, completed ? p.resultText : null, completed ? null : 'RESULT_MISSING_IDLE', now, now, taskId)
        const ev = { ...proof(), raw_event_id: 'live:' + taskId }
        store.run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)', taskId, status, JSON.stringify(ev), now)
        if (completed) {
          store.queueReply(taskId, ev)
          const cursor = through ?? old.executor_through
          if (Number.isInteger(cursor)) store.confirmContext(old, cursor)
        }
      }
      return true
    })
    if (isolatedNow) {
      emitEvent('session.state_changed', { roomId: room, agent, sessionState: 'isolated', sessionId: sid }, { roomId: room, taskId })
    }
    if (changed && taskId) {
      emitEvent('task.changed', { taskId, roomId: room, agent, execStatus: completed ? 'completed' : 'failed', reason: 'live_probe_verified' }, { roomId: room, taskId })
    }
    if (changed && completed && taskId) {
      outbox?.requestFlush()
      try { onTaskCompleted?.(taskId) } catch {}
    }
    return changed
  }
  router.signals.on('queued', scheduler.requestDrain)
  const proof = () => ({ pid: process.pid, timestamp: Date.now() })

  const settle = (taskId) => {
    const task = store.getTask(taskId)
    for (const resolve of waiters.get(taskId) || []) resolve(task)
    waiters.delete(taskId)
  }

  function runTaskAsync(taskId) {
    const t = store.getTask(taskId)
    if (t.target_agent === 'muse' || !['queued', 'claimed', 'delivered', 'accepted', 'running', 'cancel_requested'].includes(t.exec_status))
      return Promise.resolve(t)
    scheduler.requestDrain(t.target_agent)
    return new Promise((resolve) => {
      let list = waiters.get(taskId)
      if (!list) waiters.set(taskId, list = [])
      list.push(resolve)
    })
  }

  router.signals.on('cancel_task', ({ taskId }) => {
    const t = store.getTask(taskId)
    if (['completed', 'failed', 'cancelled', 'cancel_requested'].includes(t.exec_status)) return
    if (t.current_attempt_id) {
      store.recordEvent(taskId, 'cancel_requested', proof(), null, t.current_attempt_id)
      // CE-03 fix: abort via scheduler's single authoritative controller map (no race window)
      scheduler.abortAttempt(t.current_attempt_id, 'cancel_requested')
    } else if (t.executor_kind === 'dsh-desktop' && t.executor_request_json && t.recovery_needed === 1 && t.exec_status === 'queued') {
      // A durable desktop task waiting to re-attach may already own a native turn. Persist the
      // cancel intent first; the recovery claim replays the same taskId and then drives /cancel.
      store.recordEvent(taskId, 'cancel_requested', proof())
      scheduler.drainAll()
    } else if (t.executor_kind === 'dsh-desktop' && t.exec_status === 'unknown') {
      // No native terminal evidence: keep the conservative unknown state and its binding.
      return
    } else {
      store.recordEvent(taskId, 'cancelled', proof())
      settle(taskId)
      scheduler.drainAll()
    }
  })

  const saveBinding = (roomId, agent, nativeId, model, cwd, { expectedVersion = null, sessionState = null, taskId = null } = {}) => {
    if (!nativeId) return { saved: false }
    const out = store.saveBinding(roomId, agent, nativeId, { model, workspaceCwd: cwd, expectedVersion, sessionState })
    if (out.conflict) {
      try {
        diagLog?.warn?.('dispatcher', 'session.stale_callback_ignored', {
          taskId, roomId, agent, code: 'BINDING_VERSION_CONFLICT', reason: 'stale_binding_version', sessionId: nativeId,
        })
      } catch {}
    }
    return out
  }

  async function executeClaim(task, ctrl) {
    const { taskId, attemptId, target_agent: agent } = task
    const cancelled = () => store.getTask(taskId).exec_status === 'cancel_requested'
    const dshImpl = adapters.dsh ?? executeDshTask
    // Any adapter that delegates to executeDshTask receives the durable-executor hooks.
    // Plain custom adapters simply ignore them and keep their legacy semantics.
    const recoveredDesktop = agent === 'dsh' && Boolean(task.recovered) && task.executor_kind === 'dsh-desktop'
    let deferred = false
    let capturedVersion, contextThrough
    try {
      // A recovered desktop task carrying a durable cancel intent must reach the bridge first.
      if (cancelled() && !recoveredDesktop) return store.finishAttempt(taskId, attemptId, 'cancelled', proof())
      const binding = store.getBinding(task.room_id, agent)
      if (binding?.session_state === 'isolated' && !recoveredDesktop) {
        throw Object.assign(new Error(`Session for ${agent} in ${task.room_id} is isolated (${binding.isolated_reason || 'unknown'}); recover or start a new session first`), { status: 409, code: 'SESSION_ISOLATED' })
      }
      if (!cancelled()) for (const ev of ['delivered', 'accepted', 'running']) store.recordEvent(taskId, ev, proof(), null, attemptId)

      capturedVersion = binding ? Number(binding.binding_version) : 0
      const recordCreatedBinding = (sid, model, cwd) => {
        const res = saveBinding(task.room_id, agent, sid, model, cwd, { expectedVersion: capturedVersion, sessionState: 'running', taskId })
        if (res.saved && Number.isInteger(res.currentVersion)) {
          capturedVersion = res.currentVersion
          store.run('UPDATE tasks SET target_session_id=? WHERE task_id=? AND current_attempt_id=?', sid, taskId, attemptId)
        }
        if (res.saved) {
          emitEvent('session.state_changed', {
            roomId: task.room_id, agent, sessionId: sid, sessionState: 'running',
            bindingVersion: Number.isInteger(res.currentVersion) ? res.currentVersion : null,
          }, { roomId: task.room_id, taskId })
        }
      }
      const sessionId = task.target_session_id || binding?.native_session_id || null
      const cwd = binding?.workspace_cwd || DEFAULT_CWD[agent]
      let sessionTitle = `Group-${task.room_id}`
      try {
        const title = store.get('SELECT title FROM rooms WHERE room_id=?', task.room_id)?.title
        if (typeof title === 'string' && title.trim() && title.trim() !== task.room_id) sessionTitle = `AgentRoom · ${title.trim()}`
      } catch {}
      const { rows: delta, through } = store.previewContext(task)
      contextThrough = through
      const fullPrompt = collabPrompt(store, task, (delta.length
        ? '【群聊增量上下文】\n' + delta.map((m) => `[#${m.msg_id} ${m.sender}]: ${m.content}`).join('\n') + '\n\n【当前指令】\n'
        : '') + task.prompt, { injectContext,mnemonDir,skillsDir })

      let res, requestedModel = null
      if (agent === 'antigravity') {
        requestedModel = (typeof task.model === 'string' && task.model.trim())
          ? task.model.trim()
          : (isUsableCurrentModel('antigravity', binding?.model)
              ? binding.model.trim()
              : resolveCurrentModelSelection({ agent: 'antigravity', store }))
        const sameFamily = getAntigravityModelFamily(task.model) === getAntigravityModelFamily(binding?.model)
        let agySid = sessionId
        const agyCrossFamily = Boolean(sessionId && !process.env.ANTIGRAVITY_IS_SIDECAR && task.model && binding?.model && !sameFamily)
        let decision = sessionId ? 'reuse_session' : 'new_session'
        let reason = sessionId ? 'no_model_switch_required' : 'no_existing_session'
        let bridge = null
        let probeError = null
        let probeMs = null
        if (agyCrossFamily) {
          const probeStartedAt = Date.now()
          try { bridge = await probeAgy({ diagLog }) } catch (err) { probeError = err }
          probeMs = Math.max(0, Date.now() - probeStartedAt)
          const inPlaceSwitch = !probeError && bridge?.modelSwitchOnFollowup === true && bridge?.online !== false
          decision = inPlaceSwitch ? 'reuse_session' : 'new_session'
          reason = probeError ? 'probe_failed' : bridge?.online === false ? 'sidecar_offline' : inPlaceSwitch ? 'sidecar_model_switch_supported' : 'model_switch_not_supported'
          if (!inPlaceSwitch) agySid = undefined
        }
        try {
          diagLog?.info?.('dispatcher', 'session_decision', {
            taskId, roomId: task.room_id, agent, decision, reason,
            previousModel: binding?.model || null, model: requestedModel, previousSessionId: sessionId || null, sessionId: agySid || null,
            probed: Boolean(agyCrossFamily), online: agyCrossFamily ? (probeError ? null : bridge?.online === true) : null,
            hasRuntime: agyCrossFamily ? (probeError ? null : (typeof bridge?.hasRuntime === 'boolean' ? bridge.hasRuntime : null)) : null,
            modelSwitchOnFollowup: agyCrossFamily ? (probeError ? null : bridge?.modelSwitchOnFollowup === true) : null,
            durationMs: probeMs, code: probeError ? (probeError?.code || 'PROBE_FAILED') : null,
            error: probeError ? redactDiagText(probeError?.message || probeError, { omit: [task.prompt] }) : null,
          })
        } catch {}
        const onSessionCreated = (cid) => recordCreatedBinding(cid, requestedModel, cwd)
        res = await (adapters.antigravity ?? executeAntigravityTask)({ signal: ctrl.signal, taskId, sessionId: agySid, title: sessionTitle, model: requestedModel, prompt: fullPrompt, onSessionCreated, diagLog })
      } else if (agent === 'codex') {
        requestedModel = task.model || binding?.model || 'gpt-6.3-astra'
        const onSessionCreated = (sid) => recordCreatedBinding(sid, requestedModel, cwd)
        res = await (adapters.codex ?? executeCodexTask)({ taskId, sessionId, model: requestedModel, prompt: fullPrompt, cwd, signal: ctrl.signal, onSessionCreated, diagLog })
      } else if (agent === 'dsh') {
        // Never fall back to the removed nth profile. Prefer an explicit task model, then a
        // usable same-room binding, then the broker-wide current selection. A legacy nth
        // binding keeps its native session id but the followup switches to the current model.
        const explicitDshModel = typeof task.model === 'string' && task.model.trim() !== ''
        if (explicitDshModel) requestedModel = task.model.trim()
        else if (isUsableCurrentModel('dsh', binding?.model)) requestedModel = binding.model.trim()
        else {
          try {
            requestedModel = resolveCurrentModelSelection({ agent: 'dsh', store })
          } catch (err) {
            throw Object.assign(new Error(`DSH model selection unavailable: ${err?.message || err}`), { code: 'DSH_MODEL_UNAVAILABLE', cause: err })
          }
        }
        // Reusing a live desktop session without an explicit task model must preserve the session's
        // live selection: the bridge skips its own model.select() and mirrors the session model back.
        const preserveSessionModel = Boolean(sessionId && !explicitDshModel && isUsableCurrentModel('dsh', binding?.model))
        const onSessionCreated = (sid) => recordCreatedBinding(sid, requestedModel, cwd)
        const resume = recoveredDesktop && task.executor_request_json
          ? { request: JSON.parse(task.executor_request_json), fingerprint: task.executor_fingerprint } : null
        // Recovery confirms exactly the context boundary that was persisted with the prompt.
        const confirmThrough = recoveredDesktop && Number.isInteger(task.executor_through) ? task.executor_through : through
        const onExecutor = (info) => {
          const saved = info.kind === 'dsh-desktop'
            ? store.setTaskExecutor(taskId, attemptId, { kind: 'dsh-desktop', fingerprint: info.fingerprint, request: info.request, through: confirmThrough })
            : store.setTaskExecutor(taskId, attemptId, { kind: 'dsh-headless', fingerprint: null, request: null, through: null })
          if (!saved) throw Error('stale attempt while persisting executor intent')
        }
        res = await dshImpl({
          taskId, sessionId, model: requestedModel, prompt: fullPrompt, cwd, signal: ctrl.signal, onSessionCreated, onExecutor, diagLog, preserveSessionModel,
          ...(resume ? { desktopResume: resume, cancelRequested: cancelled() || Boolean(task.cancel_requested_at) } : {}),
        })
        task = { ...task, executor_through: confirmThrough }
      }

      const nativeDesktop = agent === 'dsh' && store.getTask(taskId).executor_kind === 'dsh-desktop'
      // A desktop completion confirmed by /status wins over a local cancel_requested flag.
      // Generic adapters keep their historical cancellation-wins cleanup semantics.
      if (cancelled() && !(nativeDesktop && res)) return store.finishAttempt(taskId, attemptId, 'cancelled', proof())
      const completed = store.atomic(() => {
        if (!store.finishAttempt(taskId, attemptId, 'completed', res.evidence, res.resultText)) return false
        store.confirmContext(task, Number.isInteger(task.executor_through) ? task.executor_through : through)
        const boundModel = agent === 'antigravity' ? requestedModel : (task.model || res.model || requestedModel)
        saveBinding(task.room_id, agent, res.conversationId ?? res.sessionId, boundModel, cwd, { expectedVersion: capturedVersion, sessionState: 'idle', taskId })
        return true
      })
      if (completed) {
        try { scheduler.heartbeats.recordSuccess(agent) } catch {}
        outbox?.requestFlush()
        emitEvent('task.changed', { taskId, roomId: task.room_id, agent, execStatus: 'completed' }, { roomId: task.room_id, taskId })
        emitEvent('session.state_changed', { roomId: task.room_id, agent, sessionId: res?.conversationId ?? res?.sessionId ?? null, sessionState: 'idle' }, { roomId: task.room_id, taskId })
        try { onTaskCompleted?.(taskId) } catch {}
      }
    } catch (err) {
      try { scheduler.heartbeats.recordFailure(agent, err) } catch {}
      const current = store.getTask(taskId)
      const safeError = () => redactDiagText(err?.message || err, { omit: [task.prompt] })
      const diagTask = (level, event, data = {}) => { try { diagLog?.[level]?.('dispatcher', event, { taskId, attemptId, roomId: task.room_id, agent, code: err?.code || 'TASK_FAILED', error: safeError(), ...data }) } catch {} }
      if (agent === 'dsh' && current.executor_kind === 'dsh-desktop' && current.current_attempt_id === attemptId &&
          ['DSH_DESKTOP_RETRYABLE', 'DSH_EXECUTION_DETACHED'].includes(err?.code)) {
        // Retryable transport loss / graceful detachment is not a terminal state and never
        // releases the binding or confirmation cursor. The same task is re-attached later.
        const row = store.deferDesktopAttempt(taskId, attemptId, err, { delayMs: err.code === 'DSH_DESKTOP_RETRYABLE' ? 1000 : 0 })
        if (row) {
          deferred = true
          diagTask('warn', 'task_state_changed', { state: 'deferDesktopAttempt', execStatus: 'deferred', reason: 'desktop_attempt_deferred', timeoutMs: err.code === 'DSH_DESKTOP_RETRYABLE' ? 1000 : 0 })
          return
        }
      }
      const timeout = ['TIMEOUT', 'ETIMEDOUT'].includes(err?.code) || /timed out/i.test(err?.message || '')
      if (timeout && !cancelled() && !err?.code?.startsWith?.('DSH_')) err.code = 'STOP_UNCONFIRMED'
      const status = err?.code === 'DSH_DESKTOP_UNKNOWN' ? 'unknown'
        : err?.code === 'STOP_UNCONFIRMED' ? 'unknown'
          : err?.code === 'DSH_TASK_CANCELLED' ? 'cancelled'
            : err?.code === 'DSH_DESKTOP_FAILED' || err?.code === 'DSH_DESKTOP_REJECTED' ? 'failed'
              : cancelled() ? 'cancelled' : 'failed'
      const finished = store.finishAttempt(taskId, attemptId, status, proof(), err?.message, err)
      if (finished) emitEvent('task.changed', { taskId, roomId: task.room_id, agent, execStatus: status, reason: err?.code || 'adapter_exception' }, { roomId: task.room_id, taskId })
      if (finished && status === 'unknown') {
        if (await verifyBlocked(finished, 'timeout', capturedVersion, contextThrough)) return
      }
      diagTask(status === 'unknown' ? 'warn' : status === 'failed' ? 'error' : 'info', 'task_state_changed', { state: status, execStatus: finished ? status : current.exec_status, reason: 'adapter_exception' })
      if (finished && status === 'failed')
        router.postMessage({ roomId: task.room_id, sender: agent, content: formatFailureNotice(err, task.prompt), msgType: 'notify' })
    } finally {
      if (!deferred && store.getTask(taskId).attempt_no === task.attempt_no) settle(taskId)
    }
  }

  function dispatchWakeups({ dispatched }) {
    if (!Array.isArray(dispatched)) throw Error('submit through TaskService first')
    return {
      dispatched,
      waitAll: () => Promise.all(dispatched.filter((d) => d.taskId).map(async (d) => {
        const t = await runTaskAsync(d.taskId)
        return { ...d, status: t.exec_status, text: t.result_text || '', model: t.model, sessionId: t.target_session_id }
      })),
    }
  }

  return { runTaskAsync, dispatchWakeups, scheduler }
}
