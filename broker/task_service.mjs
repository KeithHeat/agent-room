import { createHash } from 'node:crypto'
import path from 'node:path'
import { knowledgeHints } from '../core/shared_knowledge.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { scrubSensitiveText } from '../core/collab_workflows.mjs'
import { resolveMentions } from '../core/router.mjs'
import { isPureStatusQuery, findActiveAgentTasks, findActiveAgents, formatBrokerStatusReply } from './status_intent.mjs'

const fingerprint = (input) => createHash('sha256').update(JSON.stringify(input, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v
)).digest('hex')

export function createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch = true, now = Date.now, eventBus = null, mnemonDir, skillsDir }) {
  let claims
  function recordAssignment(input, taskId, agent) {
    if (agent === input.sender || store.getTaskContext(taskId)) return
    const { prompt, roomId } = input
    const lines = prompt.replace(/[\x60*]/g,'').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    const goal = scrubSensitiveText(input.goal || lines.find(s => /^(目标|goal)\s*[:：]/i.test(s)) || lines[0],240)
    const worktreePath = input.worktreePath || prompt.match(/(?:worktree(?:Path)?|工作树|工作区)[\s:：=\x60*]+([a-z]:[\\/][^\s\x60，；]+|\/[^\s\x60，；]+)/i)?.[1]
    const branch = input.branch || prompt.match(/(?:分支|branch)[\s:：=\x60*]+([\w./-]+)/i)?.[1]
    const files = []
    let writing = false
    for (const line of lines) {
      if (/禁止|严禁|不改|不做|只读|验收|验证|non-goals|verify/i.test(line)) writing = false
      else if (/写域|写入范围|允许改动|修改文件|write.?scope/i.test(line)) writing = true
      if (writing) files.push(...(line.match(/(?:[\w.-]+[\\/])*[\w-]+\.[a-z0-9]{1,10}\b/gi) ?? []))
    }
    const writeScope = [...new Set((Array.isArray(input.writeScope) ? input.writeScope : files)
      .filter(s => typeof s === 'string' && !s.includes('..') && !path.isAbsolute(s)))]
    const verifyCommands = lines.map(s => s.match(/\b(?:node --(?:check|test)|git diff --check|npm test).*/)?.[0])
      .filter(Boolean).map(s => scrubSensitiveText(s,300))
    const context = { roomId, goal, writeScope, verifyCommands, worktreePath, branch,
      ...knowledgeHints(prompt,agent,{ mnemonDir,skillsDir }) }
    const active = store.listCampaigns({ roomId,status:'active' })
    const campaign = input.campaignId ? active.find(c => c.campaignId === input.campaignId) : active.length === 1 && active[0]
    if (input.campaignId && !campaign) throw Object.assign(Error('INVALID_CAMPAIGN'),{ status:400,code:'INVALID_CAMPAIGN' })
    if (campaign && input.stepKey) store.linkTaskToCampaign(taskId,{ campaignId:campaign.campaignId,
      phaseKey:input.phaseKey ?? campaign.currentPhaseKey, stepKey:input.stepKey })
    else if (campaign) store.run('UPDATE tasks SET campaign_id=?,phase_key=? WHERE task_id=?',
      campaign.campaignId,campaign.currentPhaseKey,taskId)
    store.run('UPDATE tasks SET title=? WHERE task_id=?',goal.slice(0,60),taskId)
    if (writeScope.length && typeof worktreePath === 'string' && path.isAbsolute(worktreePath) &&
        !writeScope.some(s => /(?:secret|credential|\.env|production)/i.test(s))) {
      claims ??= createCollabCenter({ store,leaseMgr,eventBus })
      try {
        const existing = store.get("SELECT claim_id FROM write_claims WHERE status='active' AND owner_agent=? AND lower(worktree_path)=lower(?)",agent,path.resolve(worktreePath))
        if (existing) context.blockers = ['已有写权，保留原认领 ' + existing.claim_id]
        else claims.claimWrite({ ownerAgent:agent,actor:agent,taskId,roomId,project:input.project || 'agent-room',
          repoPath:input.repoPath || worktreePath,worktreePath,branch,scope:writeScope,resourceTier:'unclaimed_related',decisionLevel:'L1' })
      } catch (err) {
        if (!err.code || !err.status) throw err
        context.blockers = [err.code]
      }
    }
    store.saveTaskContext(taskId,context)
  }
  const emitEvent = (type, payload, meta = {}) => {
    if (!eventBus || typeof eventBus.emit !== 'function') return
    try { eventBus.emit(type, payload, meta) } catch {}
  }
  const LOCAL_AGENTS = ['codex', 'dsh', 'antigravity']
  const AGENT_NAMES = ['codex', 'dsh', 'antigravity', 'muse']
  const HEARTBEAT_STALE_MS = 120000

  // P2-2: one feedback state per @ target; never infer isolation from stale task state alone.
  function deliveryState(agent, roomId) {
    const binding = store.get('SELECT session_state, isolated_reason, binding_version FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent)
    const meta = { sessionState: binding?.session_state ?? null, bindingVersion: binding?.binding_version ?? null }
    const blockedUnknown = Boolean(store.get(`SELECT 1 AS x FROM tasks t
      WHERE t.room_id=? AND t.target_agent=? AND t.exec_status='unknown'
        AND NOT (t.last_error_code='LEASE_LOST' AND NOT EXISTS (SELECT 1 FROM execution_slots s WHERE s.task_id=t.task_id))
      LIMIT 1`, roomId, agent))
    const queued = Number(store.get("SELECT count(*) AS n FROM tasks WHERE target_agent=? AND exec_status='queued'", agent).n)
    const active = Number(store.get("SELECT count(*) AS n FROM tasks WHERE target_agent=? AND exec_status IN ('claimed','delivered','accepted','running')", agent).n)
    if (binding?.session_state === 'isolated' || blockedUnknown) {
      return {
        agent, status: 'isolated_blocked',
        reason: binding?.session_state === 'isolated' ? (binding.isolated_reason || 'isolated') : 'unknown_blocked',
        waitingCount: queued, ...meta,
      }
    }
    const cap = store.get('SELECT last_heartbeat_at FROM agent_capabilities WHERE agent=?', agent)
    if (cap && (Number(cap.last_heartbeat_at || 0) <= 0 || now() - Number(cap.last_heartbeat_at) > HEARTBEAT_STALE_MS)) {
      return { agent, status: 'offline_retrying', reason: 'heartbeat_stale', waitingCount: queued, ...meta }
    }
    if (active > 0) return { agent, status: 'busy_queued', waitingCount: queued, ...meta }
    if (queued > 1) return { agent, status: 'busy_queued', waitingCount: queued - 1, ...meta }
    return { agent, status: 'idle_waking', waitingCount: 0, ...meta }
  }

  function buildWakeupFeedback({ roomId, sender, msgId, posted, deliverable, explicit }) {
    const feedback = []
    if (!deliverable) {
      const row = store.get('SELECT mentions_json FROM messages WHERE msg_id=?', msgId)
      let names = []
      try { names = JSON.parse(row?.mentions_json ?? '[]') } catch {}
      for (const agent of (names.includes('all') ? AGENT_NAMES : names)) {
        if (!AGENT_NAMES.includes(agent)) continue
        if (!explicit && agent === sender) continue
        feedback.push({ agent, status: 'silent_skipped', reason: 'silent', waitingCount: 0 })
      }
      return feedback
    }
    const seen = new Set()
    for (const agent of posted.wakeups) {
      seen.add(agent)
      feedback.push(deliveryState(agent, roomId))
    }
    for (const t of posted.throttled ?? []) {
      if (seen.has(t.agent)) continue
      feedback.push({ agent: t.agent, status: 'throttled', reason: t.reason ?? 'throttled' })
    }
    return feedback
  }

  function submit(kind, input, { actor = input.sender, cloud = false, override = false, authActor = null, allowCrossRoom = false } = {}) {
    const direct = kind === 'task_dispatch'
    const { sender, roomId, idempotencyKey: key } = input
    const content = direct ? input.prompt : input.content
    // 契约 1.1.5：封死 payload 自报 input.override，仅接受受控 options.override，且 legacy 凭据无条件禁 override。
    const allowOverride = actor === 'keith' && override === true && authActor?.legacy !== true
    const result = store.atomic(() => {
      if (sender !== actor) throw Error('sender mismatch')
      if (!direct && kind !== 'room_post') throw Error('invalid submission')
      if (typeof roomId !== 'string' || !roomId.trim() || typeof content !== 'string' || !content.trim()) throw Error('invalid room or content')
      if (key != null && (typeof key !== 'string' || !key.trim())) throw Error('invalid key')
      const hash = key && fingerprint({ kind, input, cloud })
      const old = key && store.get('SELECT * FROM request_dedup WHERE dedup_key=?', key)
      if (old) {
        if (old.fingerprint !== hash) throw Error('key conflict')
        return { ...JSON.parse(old.result_json), deduplicated: true }
      }
      const save = (value) => {
        if (key) store.run('INSERT INTO request_dedup VALUES(?,?,?,?)', key, hash, JSON.stringify(value), Date.now())
        return value
      }
      // Public room messages only. Explicit task_dispatch, silent replies, broadcasts and non-human
      // senders keep their original semantics. A clear status question to one in-flight target is
      // answered from Broker task rows without creating work, charging wakeups, or moving cursors.
      if (!direct && (input.broadcast === undefined || input.broadcast === false) && (input.msgType ?? 'chat') === 'chat' && sender === 'keith') {
        const targets = resolveMentions({ content, sender, msgType: 'chat', expectReply: Boolean(input.expectReply), mentions: input.mentions, explicit: false })
        let agent = targets.length === 1 ? targets[0] : null
        // No @mention: unambiguous only when this room has exactly one agent with in-flight work.
        if (!agent && targets.length === 0) {
          const activeAgents = findActiveAgents(store, roomId)
          if (activeAgents.length === 1 && isPureStatusQuery(content, activeAgents[0])) agent = activeAgents[0]
        }
        if (agent && isPureStatusQuery(content, agent)) {
          const observedAt = now()
          const tasks = findActiveAgentTasks(store, { roomId, agent, observedAt })
          if (tasks.length) {
            const reply = formatBrokerStatusReply(agent, tasks, observedAt)
            const exchange = router.recordBrokerStatusReply({ roomId, sender, agent, content, reply })
            return save({
              ...exchange, dispatched: [], intercepted: true, intent: 'status_query',
              status: { agent, observedAt, tasks }, wakeupFeedback: [],
            })
          }
        }
      }
      if (direct) {
        if (!['muse', 'codex', 'antigravity', 'dsh'].includes(input.targetAgent) || !['queue', 'parallel', 'notify', 'steer'].includes(input.mode ?? 'queue'))
          throw Error('invalid dispatch')
        if (input.mode === 'steer' && input.taskId) return save(router.dispatchTask(input))
        const prev = store.duplicate({ ...input, originAgent: sender })
        if (prev) return save({ ...prev, taskId: prev.task_id, deduplicated: true, wake: false })
      } else if (!['chat', 'notify', 'system', 'reply'].includes(input.msgType ?? 'chat')) throw Error('invalid message type')

      if (cloud && sender === 'muse') leaseMgr.acquireOrRenewLease({ roomId, agent: sender, ttlMs: 300000 })
      // Phase 3 护栏①（ISSUE-015）：非人类 Agent 向房间派单/发帖时，若其自身当前活跃运行任务在别的房间，
      // 未显式 allowCrossRoom: true 一律 409，杜绝专群回调误发 main-group 造成串房。
      const crossRoomAllowed = allowCrossRoom === true || input.allowCrossRoom === true
      if (sender !== 'keith' && AGENT_NAMES.includes(sender) && !cloud && !crossRoomAllowed) {
        const active = store.get("SELECT task_id,room_id FROM tasks WHERE target_agent=? AND exec_status IN ('claimed','delivered','accepted','running') AND room_id<>? ORDER BY rowid DESC LIMIT 1", sender, roomId)
        if (active) {
          throw Object.assign(new Error(`agent ${sender} already has an active task in another room: ${active.task_id}`), {
            status: 409, code: 'CROSS_ROOM_MISMATCH',
            expectedRoomId: active.room_id, requestedRoomId: roomId,
          })
        }
      }
      const posted = router.postMessage(
        direct ? { roomId, sender, content, mentions: [input.targetAgent], msgType: input.mode === 'notify' ? 'notify' : 'chat', override: allowOverride, deliverNotice: input.deliverNotice === true }
               : { ...input, override: allowOverride },
        { defer: true, explicit: direct, cloud, authActor }
      )
      const msgType = direct ? (input.mode === 'notify' ? 'notify' : 'chat') : (input.msgType ?? 'chat')
      const deliverable = direct
        ? (msgType !== 'notify' || input.deliverNotice === true)
        : (msgType !== 'notify' || input.deliverNotice === true) && (msgType !== 'reply' || Boolean(input.expectReply))
      const msgId = posted.msgId, dispatched = []
      // ISSUE-012: a local agent posting directly to the task room during its active task is its turn reply.
      if (!direct && LOCAL_AGENTS.includes(sender) && typeof store.markTaskTurnPosted === 'function') {
        const active = store.get("SELECT task_id FROM tasks WHERE room_id=? AND target_agent=? AND exec_status IN ('claimed','delivered','accepted','running') ORDER BY rowid DESC LIMIT 1", roomId, sender)
        if (active) store.markTaskTurnPosted(active.task_id, msgId)
      }
      let task
      for (const agent of posted.wakeups) {
        if (agent === 'muse') {
          store.enqueueOutbox('muse', 'muse:' + roomId + ':' + msgId, { roomId, msgId, source_msg_id: msgId, sender, content })
          dispatched.push({ agent, taskId: null, wake: true })
          continue
        }
        const model = direct ? input.model : input.models?.[agent]
        if (model != null && (typeof model !== 'string' || !model.trim())) throw Error('invalid model')
        const mode = direct ? (input.mode === 'notify' ? 'parallel' : input.mode) : 'parallel'
        task = router.dispatchTask({
          roomId, sender, targetAgent: agent, prompt: content, model, mode,
          parentTaskId: direct ? input.parentTaskId : undefined,
          idempotencyKey: direct ? key : undefined,
        }, msgId)
        if (task?.taskId) store.run('UPDATE tasks SET source_room_id=? WHERE task_id=?', roomId, task.taskId)
        if (direct && task?.taskId && !task.deduplicated) recordAssignment(input,task.taskId,agent)
        dispatched.push({ agent, taskId: task.taskId, wake: task.wake })
        const binding = store.get('SELECT session_state FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent)
        const blocked = binding?.session_state === 'isolated' ||
          Boolean(store.get("SELECT 1 AS x FROM tasks WHERE room_id=? AND target_agent=? AND exec_status='unknown' LIMIT 1", roomId, agent))
        store.upsertMessageDelivery?.({
          msgId, roomId, agent, taskId: task.taskId ?? null, deliveryStatus: 'queued',
          wakeupStatus: blocked ? 'failed' : (task.wake ? 'sent' : 'pending'),
          reason: blocked ? 'isolated_blocked' : null, now: now(),
        })
      }
      const feedback = buildWakeupFeedback({ roomId, sender, msgId, posted, deliverable, explicit: direct })
      return save(direct
        ? { ...(task ?? { mode: input.mode ?? 'queue', wake: !!dispatched.length }), msgId, dispatched, wakeupFeedback: feedback }
        : { ...posted, dispatched, wakeupFeedback: feedback })
    })

    if (result.deduplicated) return { ...result, wake: false }
    if (result.intercepted) return result
    for (const d of result.dispatched ?? []) {
      if (d.taskId) emitEvent('task.changed', { taskId: d.taskId, roomId: result.roomId ?? input.roomId, actor, action: 'task_submitted', agent: d.agent }, { roomId: result.roomId ?? input.roomId })
      emitEvent('delivery.updated', { msgId: result.msgId, roomId: result.roomId ?? input.roomId, agent: d.agent, taskId: d.taskId ?? null, deliveryStatus: 'queued' }, { roomId: result.roomId ?? input.roomId })
    }
    emitEvent('task.changed', { taskId: result.taskId ?? null, roomId: result.roomId ?? input.roomId, actor, action: 'message_posted', msgId: result.msgId }, { roomId: result.roomId ?? input.roomId })
    for (const action of result.cancel ?? []) router.signals.emit('cancel_task', action)
    outbox.requestFlush()
    if (autoDispatch && result.dispatched?.length) {
      const local = result.dispatched.filter((d) => d.taskId)
      if (dispatcher.scheduler) for (const d of local) dispatcher.scheduler.requestDrain(d.agent)
      else if (local.length) {
        if (direct) setImmediate(() => dispatcher.runTaskAsync(result.taskId).catch(console.error))
        else dispatcher.dispatchWakeups({ ...input, msgId: result.msgId, wakeups: local.map((d) => d.agent), dispatched: local })
      }
    }
    return result
  }

  function submitCloud(item, opts = {}) {
    if (!item.id) throw Error('missing cloud command id')
    // 主体必须由 A 层验签推导后显式传入（authActor/actor）；缺失或非法一律 403，严禁 item.owner 兜底
    const actor = opts.authActor?.agentId ?? opts.actor
    if (typeof actor !== 'string' || !/^(muse|codex|dsh|antigravity|keith)$/.test(actor)) throw Error('forbidden')
    const p = item.payload ?? {}, sender = actor
    const roomId = typeof p.roomId === 'string' ? p.roomId.trim() : ''
    if (!roomId) throw Error('missing roomId in cloud payload')
    const msgType = p.msgType || 'chat'
    const expectReply = Boolean(p.expectReply)
    const isSilentReply = msgType === 'notify' || (msgType === 'reply' && !expectReply)
    return submit('room_post', {
      roomId, sender, content: p.prompt || p.content,
      msgType, expectReply,
      mentions: p.mentions ?? (!isSilentReply && p.targetAgent ? [p.targetAgent] : undefined),
      models: p.models ?? (p.model && p.targetAgent ? { [p.targetAgent]: p.model } : {}),
      ...(p.deliverNotice === true ? { deliverNotice: true } : {}),
      idempotencyKey: 'cloud:' + item.id,
    }, { actor: sender, cloud: true, authActor: opts.authActor ?? null })
  }

  return { submit, submitCloud }
}
