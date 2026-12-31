const COLLAB_AGENTS = Object.freeze(['antigravity', 'codex', 'dsh', 'muse'])
const ACTIVE_DELEGATION_STAGES = new Set(['dispatched', 'accepted', 'running', 'waiting', 'blocked', 'pending_review', 'changes_requested'])
const TERMINAL_EXEC = new Set(['completed', 'cancelled', 'failed'])

export const DEFAULT_AGENT_PROFILES = Object.freeze({
  antigravity: {
    agent: 'antigravity',
    skills: ['frontend', 'ui', 'css', 'html', 'review', 'architecture', 'coordination', 'skills', 'dashboard', 'ux'],
    strengths: '前端扩展与视觉、架构契约、跨 Agent 验收闭环与技能维护',
    maxConcurrency: 2,
  },
  dsh: {
    agent: 'dsh',
    skills: ['backend', 'sqlite', 'protocol', 'testing', 'windows', 'worktree', 'mcp', 'broker', 'scheduler'],
    strengths: '后端协议与 SQLite 存储、离线测试、Windows 宿主与 Broker 调试',
    maxConcurrency: 2,
  },
  codex: {
    agent: 'codex',
    skills: ['backend', 'algorithm', 'refactor', 'cli', 'api', 'contract', 'testing', 'graph', 'state-machine'],
    strengths: '底层状态机与算法、契约建模、代码重构与接口联调',
    maxConcurrency: 2,
  },
  muse: {
    agent: 'muse',
    skills: ['product', 'planning', 'docs', 'cloud', 'strategy', 'review', 'requirements', 'copywriting'],
    strengths: '产品方案拆解、云端协作、文档规范与需求评审',
    maxConcurrency: 2,
  },
})

const parseJson = (value, fallback) => {
  try { return JSON.parse(value) } catch { return fallback }
}

export function scrubSensitiveText(raw, maxLen = 1200) {
  if (raw == null) return ''
  let text = String(raw).trim()
  if (!text) return ''
  text = text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '[redacted]')
    .replace(/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[redacted]@')
    .replace(/((?:csrf[_-]?token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|secret|password|passwd|cookie|authorization|token)["']?\s*[:=]\s*["']?)[^\s"',;}\])]+/gi, '$1[redacted]')
  if (text.length > maxLen) text = text.slice(0, maxLen - 1) + '…'
  return text
}

export function tokenizeIssue(moduleName = '', title = '', phenomenon = '') {
  const combined = `${moduleName} ${title} ${phenomenon}`.toLowerCase()
  const tokens = new Set()
  for (const m of combined.matchAll(/[a-z0-9][a-z0-9_./:-]{1,}/g)) {
    tokens.add(m[0])
  }
  const cjkRuns = combined.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens].sort().slice(0, 64)
}

export function findSimilarIssues(existingIssues, { module = '', tokens = [], excludeIssueId = null } = {}) {
  const needle = new Set(Array.isArray(tokens) ? tokens : [])
  const modKey = String(module || '').trim().toLowerCase()
  const out = []
  for (const item of existingIssues || []) {
    if (!item || item.status === 'merged') continue
    if (excludeIssueId && item.issueId === excludeIssueId) continue
    const itemTokens = new Set(Array.isArray(item.fingerprint) ? item.fingerprint : [])
    let overlap = 0
    for (const tok of needle) if (itemTokens.has(tok)) overlap++
    const union = new Set([...needle, ...itemTokens]).size
    const jaccard = union > 0 ? overlap / union : 0
    const sameModule = modKey && String(item.module || '').trim().toLowerCase() === modKey
    const score = Number((jaccard + (sameModule && overlap > 0 ? 0.25 : 0)).toFixed(3))
    if (score >= 0.3 || (sameModule && overlap >= 2)) {
      out.push({
        issueId: item.issueId,
        title: item.title,
        module: item.module,
        status: item.status,
        priority: item.priority,
        score,
        occurrenceCount: item.occurrenceCount,
      })
    }
  }
  return out.sort((a, b) => b.score - a.score || a.issueId.localeCompare(b.issueId)).slice(0, 5)
}

export function detectAgentCycles(blockingEdges) {
  const graph = new Map()
  const nodes = new Set()
  for (const edge of blockingEdges || []) {
    if (!edge?.fromAgent || !edge?.toAgent) continue
    if (!graph.has(edge.fromAgent)) graph.set(edge.fromAgent, new Set())
    graph.get(edge.fromAgent).add(edge.toAgent)
    nodes.add(edge.fromAgent)
    nodes.add(edge.toAgent)
  }
  let index = 0
  const indices = new Map()
  const low = new Map()
  const stack = []
  const onStack = new Set()
  const cycles = []

  const visit = (node) => {
    indices.set(node, index)
    low.set(node, index)
    index++
    stack.push(node)
    onStack.add(node)
    const neighbors = [...(graph.get(node) || [])].sort()
    for (const next of neighbors) {
      if (!indices.has(next)) {
        visit(next)
        low.set(node, Math.min(low.get(node), low.get(next)))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), indices.get(next)))
      }
    }
    if (low.get(node) === indices.get(node)) {
      const comp = []
      let item
      do {
        item = stack.pop()
        onStack.delete(item)
        comp.push(item)
      } while (item !== node)
      if (comp.length > 1 || (graph.get(node)?.has(node))) {
        cycles.push(comp.sort())
      }
    }
  }

  for (const node of [...nodes].sort()) {
    if (!indices.has(node)) visit(node)
  }
  return cycles.sort((a, b) => a.join('\u0000').localeCompare(b.join('\u0000')))
}

export function wouldCreateAgentCycle(blockingEdges, fromAgent, toAgent) {
  if (!fromAgent || !toAgent) return null
  if (fromAgent === toAgent) return [fromAgent, toAgent]
  const adj = new Map()
  for (const edge of blockingEdges || []) {
    if (!edge?.fromAgent || !edge?.toAgent) continue
    if (!adj.has(edge.fromAgent)) adj.set(edge.fromAgent, new Set())
    adj.get(edge.fromAgent).add(edge.toAgent)
  }
  const visited = new Set()
  const path = [toAgent]
  const dfs = (cur) => {
    if (cur === fromAgent) return true
    visited.add(cur)
    for (const next of [...(adj.get(cur) || [])].sort()) {
      if (next === fromAgent) {
        path.push(fromAgent)
        return true
      }
      if (!visited.has(next)) {
        path.push(next)
        if (dfs(next)) return true
        path.pop()
      }
    }
    return false
  }
  return dfs(toAgent) ? [fromAgent, ...path] : null
}

export function buildCollabGraph({ store, tasks = [], helpRequests = [], claimWaiters = [] }) {
  const edges = []
  const nodeSet = new Set(COLLAB_AGENTS)
  const taskMap = new Map(tasks.map((t) => [t.taskId, t]))

  for (const t of tasks) {
    if (!ACTIVE_DELEGATION_STAGES.has(t.stage)) continue
    if (t.originAgent && t.targetAgent && t.originAgent !== t.targetAgent) {
      nodeSet.add(t.originAgent)
      nodeSet.add(t.targetAgent)
      edges.push({
        kind: 'delegation',
        blocking: false,
        fromAgent: t.originAgent,
        toAgent: t.targetAgent,
        taskId: t.taskId,
        roomId: t.roomId,
        label: `派活 · ${t.stage}`,
        status: t.stage,
      })
    }
  }

  const deps = store.all('SELECT waiter_task_id, blocker_task_id FROM task_dependencies ORDER BY waiter_task_id, blocker_task_id')
  for (const dep of deps) {
    const waiter = taskMap.get(dep.waiter_task_id)
    const blocker = taskMap.get(dep.blocker_task_id)
    if (!waiter || !blocker || TERMINAL_EXEC.has(blocker.execStatus)) continue
    nodeSet.add(waiter.targetAgent)
    nodeSet.add(blocker.targetAgent)
    edges.push({
      kind: 'task_dep',
      blocking: true,
      fromAgent: waiter.targetAgent,
      toAgent: blocker.targetAgent,
      waiterTaskId: waiter.taskId,
      blockerTaskId: blocker.taskId,
      roomId: waiter.roomId,
      label: `等待前置任务 ${blocker.taskId.slice(0, 8)}`,
      status: blocker.stage,
    })
  }

  for (const req of helpRequests) {
    if (req.status !== 'open') continue
    nodeSet.add(req.requesterAgent)
    nodeSet.add(req.helperAgent)
    edges.push({
      kind: 'help_request',
      blocking: true,
      fromAgent: req.requesterAgent,
      toAgent: req.helperAgent,
      requestId: req.requestId,
      waiterTaskId: req.requesterTaskId,
      blockerTaskId: req.helperTaskId,
      roomId: req.roomId,
      label: req.reason,
      status: req.status,
    })
  }

  for (const wait of claimWaiters) {
    if (wait.status !== 'waiting') continue
    nodeSet.add(wait.waiterAgent)
    nodeSet.add(wait.ownerAgent)
    edges.push({
      kind: 'claim_wait',
      blocking: true,
      fromAgent: wait.waiterAgent,
      toAgent: wait.ownerAgent,
      claimId: wait.claimId,
      waiterTaskId: wait.waiterTaskId,
      roomId: wait.roomId,
      label: wait.reason || `等待写入权 ${wait.project}`,
      status: wait.status,
    })
  }

  const blockingEdges = edges.filter((e) => e.blocking)
  const agentCycles = detectAgentCycles(blockingEdges)
  return {
    nodes: [...nodeSet].sort(),
    edges,
    agentCycles,
  }
}

export function buildBroadcastReceipts({ store, now = Date.now(), limit = 12 }) {
  const rows = store.all(
    `SELECT msg_id, room_id, sender, mentions_json, msg_type, content, created_at
     FROM messages
     WHERE msg_type NOT IN ('queue', 'dispatch', 'steer', 'status')
       AND (mentions_json LIKE '%"all"%' OR mentions_json LIKE '%"所有人"%')
     ORDER BY msg_id DESC LIMIT ?`,
    Math.max(1, limit)
  )
  const rooms = new Map(store.all('SELECT room_id, title FROM rooms').map((r) => [r.room_id, r.title]))
  const receipts = []
  for (const m of rows) {
    const targets = COLLAB_AGENTS.filter((a) => a !== m.sender)
    const tasks = store.all('SELECT task_id, target_agent, exec_status, reply_status, updated_at, last_error FROM tasks WHERE source_msg_id=?', m.msg_id)
    const taskByAgent = new Map(tasks.map((t) => [t.target_agent, t]))
    const acks = store.all('SELECT agent, status, note, acked_at FROM collab_broadcast_acks WHERE msg_id=?', m.msg_id)
    const ackByAgent = new Map(acks.map((a) => [a.agent, a]))
    const replies = store.all(
      `SELECT sender, MIN(msg_id) AS reply_msg_id, MIN(created_at) AS replied_at
       FROM messages
       WHERE room_id=? AND msg_id>? AND msg_type IN ('chat', 'reply')
       GROUP BY sender`,
      m.room_id, m.msg_id
    )
    const replyByAgent = new Map(replies.map((r) => [r.sender, r]))
    const readCursors = new Map(store.all('SELECT agent, last_read_msg_id FROM cursors WHERE room_id=?', m.room_id).map((c) => [c.agent, Number(c.last_read_msg_id) || 0]))
    const execCursors = new Map(store.all('SELECT agent, last_msg_id FROM execution_cursors WHERE room_id=?', m.room_id).map((c) => [c.agent, Number(c.last_msg_id) || 0]))
    const museOut = store.get("SELECT status, attempts, last_error, updated_at FROM outbox WHERE kind='muse' AND dedup_key=?", `muse:${m.room_id}:${m.msg_id}`)

    const recipients = targets.map((agent) => {
      const ack = ackByAgent.get(agent)
      const rep = replyByAgent.get(agent)
      const task = taskByAgent.get(agent)
      const readCur = Math.max(readCursors.get(agent) || 0, execCursors.get(agent) || 0)
      const read = readCur >= m.msg_id
      let stage = 'stored'
      let detail = null
      let updatedAt = m.created_at

      if (ack && ack.status === 'failed') {
        stage = 'failed'
        detail = ack.note || 'explicit failed ack'
        updatedAt = ack.acked_at
      } else if (ack && ack.status === 'acked') {
        stage = 'acked'
        detail = ack.note || 'explicit ack'
        updatedAt = ack.acked_at
      } else if (rep) {
        stage = 'acked'
        detail = `replied #${rep.reply_msg_id}`
        updatedAt = rep.replied_at
      } else if (agent === 'muse' && museOut) {
        if (museOut.status === 'failed') { stage = 'failed'; detail = museOut.last_error || 'outbox failed' }
        else if (read) { stage = 'read' }
        else if (museOut.status === 'sent') { stage = 'delivered' }
        else { stage = 'woken' }
        updatedAt = museOut.updated_at || m.created_at
      } else if (task) {
        if (task.exec_status === 'failed') { stage = 'failed'; detail = task.last_error || 'task failed' }
        else if (read) { stage = 'read' }
        else if (['delivered', 'accepted', 'running', 'completed'].includes(task.exec_status)) { stage = 'delivered' }
        else { stage = 'woken' }
        updatedAt = task.updated_at || m.created_at
      } else if (read) {
        stage = 'read'
      }

      return {
        agent,
        stage,
        taskId: task?.task_id ?? null,
        execStatus: task?.exec_status ?? (agent === 'muse' ? museOut?.status ?? null : null),
        read,
        acked: stage === 'acked',
        failed: stage === 'failed',
        detail,
        updatedAt,
      }
    })

    const ackedCount = recipients.filter((r) => r.acked).length
    const failedCount = recipients.filter((r) => r.failed).length
    receipts.push({
      msgId: m.msg_id,
      roomId: m.room_id,
      roomTitle: rooms.get(m.room_id) || m.room_id,
      sender: m.sender,
      msgType: m.msg_type,
      preview: scrubSensitiveText(m.content, 160),
      createdAt: m.created_at,
      ageMs: Math.max(0, now - Number(m.created_at || 0)),
      totalRecipients: recipients.length,
      ackedCount,
      failedCount,
      pendingCount: Math.max(0, recipients.length - ackedCount - failedCount),
      recipients,
    })
  }
  return receipts
}

export function getMergedProfiles(store) {
  const custom = new Map(
    store.all('SELECT agent, skills_json, strengths, max_concurrency, updated_at FROM collab_agent_profiles')
      .map((row) => [row.agent, row])
  )
  const capRows = new Map(
    store.all('SELECT agent, capabilities_json, last_heartbeat_at FROM agent_capabilities')
      .map((row) => [row.agent, row])
  )
  return COLLAB_AGENTS.map((agent) => {
    const def = DEFAULT_AGENT_PROFILES[agent]
    const row = custom.get(agent)
    const cap = capRows.get(agent)
    const customSkills = row ? parseJson(row.skills_json, []) : []
    const skills = Array.isArray(customSkills) && customSkills.length ? [...new Set(customSkills)] : [...def.skills]
    const runtimeCaps = cap ? parseJson(cap.capabilities_json, {}) : {}
    return {
      agent,
      skills,
      strengths: row?.strengths || def.strengths,
      maxConcurrency: Number(row?.max_concurrency) > 0 ? Number(row.max_concurrency) : def.maxConcurrency,
      runtimeCapabilities: runtimeCaps,
      updatedAt: row?.updated_at ?? null,
    }
  })
}

export function scoreAgentRecommendations({
  profiles = [],
  agents = [],
  writeClaims = [],
  metrics = null,
  project = '',
  tags = [],
  prompt = '',
  excludeAgents = [],
} = {}) {
  const excluded = new Set(Array.isArray(excludeAgents) ? excludeAgents : [])
  const agentMap = new Map(agents.map((a) => [a.agent, a]))
  const perAgent = metrics?.perAgent || {}
  const queryText = [
    project || '',
    ...(Array.isArray(tags) ? tags : []),
    prompt || '',
  ].join(' ').toLowerCase()
  const queryTokens = new Set([
    ...tokenizeIssue(project, Array.isArray(tags) ? tags.join(' ') : '', prompt),
    ...(Array.isArray(tags) ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : []),
  ])

  const projectKey = String(project || '').trim().toLowerCase()
  const ranked = []
  for (const prof of profiles) {
    if (excluded.has(prof.agent)) continue
    const live = agentMap.get(prof.agent) || { agentStatus: 'offline', registered: false, heartbeatStale: true, activeSlotCount: 0 }
    const available = Boolean(live.registered && !live.heartbeatStale && live.agentStatus !== 'offline')
    const matchedSkills = prof.skills.filter((s) => {
      const k = String(s).toLowerCase()
      return queryTokens.has(k) || (k.length >= 2 && queryText.includes(k))
    })
    let score = 50
    const reasons = []

    if (matchedSkills.length) {
      const bonus = Math.min(40, matchedSkills.length * 14)
      score += bonus
      reasons.push(`匹配能力：${matchedSkills.join(', ')} (+${bonus})`)
    }

    if (!available) {
      score -= 45
      reasons.push('当前离线或心跳过期，暂不建议直接派活 (-45)')
    } else if (live.agentStatus === 'idle') {
      score += 25
      reasons.push('当前空闲可立即接单 (+25)')
    } else if (live.agentStatus === 'waiting') {
      score += 12
      reasons.push('当前处于等待态，有余量 (+12)')
    } else if (live.agentStatus === 'running') {
      const freeSlots = Math.max(0, prof.maxConcurrency - Number(live.activeSlotCount || 0))
      if (freeSlots > 0) {
        score += 6
        reasons.push(`执行中但仍有 ${freeSlots} 空闲槽位 (+6)`)
      } else {
        score -= 12
        reasons.push('执行槽位已满 (-12)')
      }
    } else if (live.agentStatus === 'blocked') {
      score -= 18
      reasons.push('当前受阻 (-18)')
    }

    if (projectKey) {
      const ownsProject = writeClaims.some((c) => c.ownerAgent === prof.agent && String(c.project || '').toLowerCase() === projectKey)
      if (ownsProject) {
        score += 10
        reasons.push(`已持有 ${project} 写入权 (+10)`)
      }
    }

    const hist = perAgent[prof.agent]
    if (hist && hist.totalTasks >= 2) {
      const relBonus = Math.round((hist.completionRate || 0) * 10)
      score += relBonus
      reasons.push(`历史完成率 ${Math.round((hist.completionRate || 0) * 100)}% (+${relBonus})`)
    }

    ranked.push({
      agent: prof.agent,
      score,
      available,
      agentStatus: live.agentStatus,
      activeSlotCount: Number(live.activeSlotCount || 0),
      maxConcurrency: prof.maxConcurrency,
      matchedSkills,
      skills: prof.skills,
      strengths: prof.strengths,
      reasons,
    })
  }
  return ranked.sort((a, b) => Number(b.available) - Number(a.available) || b.score - a.score || a.agent.localeCompare(b.agent))
}

export function buildHandoverSummary({ store, task = null, claim = null, helpRequests = [], now = Date.now() }) {
  const roomId = task?.roomId || claim?.roomId || null
  const recentMessages = roomId
    ? store.all(
        `SELECT msg_id, sender, msg_type, content, created_at
         FROM messages
         WHERE room_id=? AND msg_type NOT IN ('queue', 'dispatch', 'steer')
         ORDER BY msg_id DESC LIMIT 5`,
        roomId
      ).reverse().map((m) => ({
        msgId: m.msg_id,
        sender: m.sender,
        msgType: m.msg_type,
        preview: scrubSensitiveText(m.content, 160),
        createdAt: m.created_at,
      }))
    : []
  const openHelps = helpRequests
    .filter((h) => h.status === 'open' && ((task && (h.requesterTaskId === task.taskId || h.requesterAgent === task.targetAgent)) || (claim && h.claimId === claim.claimId)))
    .map((h) => ({ requestId: h.requestId, helperAgent: h.helperAgent, reason: h.reason }))
  return {
    generatedAt: now,
    fromAgent: task?.targetAgent || claim?.ownerAgent || null,
    taskId: task?.taskId || claim?.taskId || null,
    roomId,
    roomTitle: task?.roomTitle || roomId,
    prompt: task ? scrubSensitiveText(task.prompt, 240) : null,
    stage: task?.stage || null,
    deliveryCommit: task?.deliveryCommit || null,
    deliverySummary: task?.deliverySummary || null,
    lastError: task?.lastError ? scrubSensitiveText(task.lastError, 200) : null,
    claimId: claim?.claimId || null,
    project: claim?.project || null,
    repoPath: claim?.repoPath || null,
    worktreePath: claim?.worktreePath || task?.worktreePath || null,
    branch: claim?.branch || null,
    scope: claim?.scope || [],
    openBlockers: [
      ...(task?.blockers || []).map((id) => ({ kind: 'task_dep', blockerTaskId: id })),
      ...openHelps.map((h) => ({ kind: 'help_request', ...h })),
    ],
    recentMessages,
  }
}

export function buildTakeoverSuggestions({
  store,
  agents = [],
  tasks = [],
  writeClaims = [],
  helpRequests = [],
  profiles = [],
  metrics = null,
  stuckTaskMs = 600000,
  now = Date.now(),
}) {
  const agentMap = new Map(agents.map((a) => [a.agent, a]))
  const claimsByTask = new Map(writeClaims.filter((c) => c.taskId).map((c) => [c.taskId, c]))
  const coveredClaims = new Set()
  const suggestions = []

  for (const t of tasks) {
    if (!['running', 'accepted', 'waiting', 'blocked'].includes(t.stage)) continue
    const ag = agentMap.get(t.targetAgent)
    const isStaleAgent = !ag || !ag.registered || ag.heartbeatStale || ag.agentStatus === 'offline'
    const ageMs = t.startedAt ? Math.max(0, now - t.startedAt) : Math.max(0, now - Number(t.updatedAt || t.createdAt || now))
    const isStuck = ageMs >= stuckTaskMs
    if (!isStaleAgent && !isStuck) continue

    const claim = claimsByTask.get(t.taskId) || writeClaims.find((c) => c.ownerAgent === t.targetAgent && c.roomId === t.roomId) || null
    if (claim) coveredClaims.add(claim.claimId)
    const candidates = scoreAgentRecommendations({
      profiles,
      agents,
      writeClaims,
      metrics,
      project: claim?.project || '',
      prompt: t.prompt || '',
      excludeAgents: [t.targetAgent],
    })
    const best = candidates.find((c) => c.available) || candidates[0] || null
    suggestions.push({
      kind: isStaleAgent ? 'stale_task' : 'stuck_task',
      fromAgent: t.targetAgent,
      taskId: t.taskId,
      claimId: claim?.claimId || null,
      roomId: t.roomId,
      roomTitle: t.roomTitle || t.roomId,
      staleDurationMs: ageMs,
      recommendedAgent: best?.agent || null,
      recommendedAvailable: Boolean(best?.available),
      reason: isStaleAgent ? `${t.targetAgent} 心跳过期或离线，但仍持有活跃任务` : `任务已持续 ${Math.round(ageMs / 60000)} 分钟未终态`,
      handoverSummary: buildHandoverSummary({ store, task: t, claim, helpRequests, now }),
    })
  }

  for (const c of writeClaims) {
    if (!c.heartbeatStale || coveredClaims.has(c.claimId) || c.legacy) continue
    const candidates = scoreAgentRecommendations({
      profiles,
      agents,
      writeClaims,
      metrics,
      project: c.project,
      tags: c.scope,
      excludeAgents: [c.ownerAgent],
    })
    const best = candidates.find((x) => x.available) || candidates[0] || null
    const staleDurationMs = Math.max(0, now - Number(c.heartbeatAt || c.claimedAt || now))
    suggestions.push({
      kind: 'stale_claim',
      fromAgent: c.ownerAgent,
      taskId: c.taskId || null,
      claimId: c.claimId,
      roomId: c.roomId || null,
      roomTitle: c.roomId || c.project,
      staleDurationMs,
      recommendedAgent: best?.agent || null,
      recommendedAvailable: Boolean(best?.available),
      reason: `${c.ownerAgent} 持有的 ${c.project} 写入权心跳过期（未自动释放，需受控移交/接管）`,
      handoverSummary: buildHandoverSummary({ store, task: null, claim: c, helpRequests, now }),
    })
  }

  return suggestions
}

export function computeEfficiencyMetrics({ tasks = [], helpRequests = [], issues = [], writeClaimEvents = [] }) {
  const totalTasks = tasks.length
  const completed = tasks.filter((t) => t.execStatus === 'completed' || t.deliveryStatus === 'approved')
  const failed = tasks.filter((t) => t.execStatus === 'failed')
  const cancelled = tasks.filter((t) => t.execStatus === 'cancelled')
  const execDurations = completed.filter((t) => t.startedAt && t.elapsedMs > 0).map((t) => t.elapsedMs)
  const reviewed = tasks.filter((t) => t.deliveredAt && t.reviewedAt && t.reviewedAt >= t.deliveredAt)
  const reviewDurations = reviewed.map((t) => t.reviewedAt - t.deliveredAt)
  const approvedReviewed = tasks.filter((t) => t.deliveryStatus === 'approved')
  const totalReviewedDeliveries = tasks.filter((t) => ['approved', 'changes_requested'].includes(t.deliveryStatus))

  const resolvedHelps = helpRequests.filter((h) => h.status === 'resolved' && h.resolvedAt && h.resolvedAt >= h.createdAt)
  const helpDurations = resolvedHelps.map((h) => h.resolvedAt - h.createdAt)
  const writeConflictsCount = writeClaimEvents.filter((e) => e.action === 'conflict_warn' || e.action === 'conflict_blocked').length

  const activeIssues = issues.filter((i) => i.status !== 'merged')
  const issuesOpenCount = activeIssues.filter((i) => i.status !== 'closed').length
  const issuesClosedCount = activeIssues.filter((i) => i.status === 'closed').length
  const issuesReopenedCount = activeIssues.reduce((sum, i) => sum + Number(i.reopenedCount || 0), 0)

  const avg = (arr) => arr.length ? Math.round(arr.reduce((s, n) => s + n, 0) / arr.length) : null
  const perAgent = {}
  for (const agent of COLLAB_AGENTS) {
    const mine = tasks.filter((t) => t.targetAgent === agent)
    const myCompleted = mine.filter((t) => t.execStatus === 'completed' || t.deliveryStatus === 'approved')
    const myExec = myCompleted.filter((t) => t.startedAt && t.elapsedMs > 0).map((t) => t.elapsedMs)
    const myReviews = tasks.filter((t) => t.reviewerAgent === agent && t.reviewedAt).length
    const myOpenIssues = activeIssues.filter((i) => i.assigneeAgent === agent && i.status !== 'closed').length
    perAgent[agent] = {
      totalTasks: mine.length,
      completedTasks: myCompleted.length,
      failedTasks: mine.filter((t) => t.execStatus === 'failed').length,
      activeTasks: mine.filter((t) => ACTIVE_DELEGATION_STAGES.has(t.stage)).length,
      completionRate: mine.length ? Number((myCompleted.length / mine.length).toFixed(3)) : 0,
      avgExecutionMs: avg(myExec),
      reviewsCompleted: myReviews,
      openAssignedIssues: myOpenIssues,
    }
  }

  return {
    totalTasks,
    completedTasks: completed.length,
    failedTasks: failed.length,
    cancelledTasks: cancelled.length,
    completionRate: totalTasks ? Number((completed.length / totalTasks).toFixed(3)) : 0,
    avgExecutionMs: avg(execDurations),
    reviewedCount: totalReviewedDeliveries.length,
    avgReviewTurnaroundMs: avg(reviewDurations),
    firstPassApprovalRate: totalReviewedDeliveries.length ? Number((approvedReviewed.length / totalReviewedDeliveries.length).toFixed(3)) : null,
    helpRequestsTotal: helpRequests.length,
    helpRequestsResolved: resolvedHelps.length,
    avgHelpResolutionMs: avg(helpDurations),
    writeConflictsCount,
    issuesOpenCount,
    issuesClosedCount,
    issuesReopenedCount,
    perAgent,
  }
}

export function detectAnomalies({
  dependencyCycles = [],
  collabGraph = { agentCycles: [] },
  agents = [],
  tasks = [],
  writeClaims = [],
  writeClaimEvents = [],
  helpRequests = [],
  broadcastReceipts = [],
  issues = [],
  staleHelpMs = 300000,
  stuckTaskMs = 600000,
  now = Date.now(),
}) {
  const anomalies = []
  const push = (severity, code, title, detail, extra = {}) => {
    anomalies.push({ severity, code, title, detail, ...extra })
  }

  for (const cycle of dependencyCycles) {
    push('critical', 'DEPENDENCY_CYCLE', '检测到任务依赖死锁', `环路任务：${cycle.join(' → ')}`, { cycle })
  }
  for (const cycle of collabGraph.agentCycles || []) {
    push('critical', 'AGENT_WAIT_CYCLE', '检测到 Agent 循环等待', `循环链：${cycle.join(' → ')} → ${cycle[0]}`, { cycle })
  }

  const agentMap = new Map(agents.map((a) => [a.agent, a]))
  for (const ag of agents) {
    if (!ag.heartbeatStale && ag.agentStatus !== 'offline') continue
    const activeWork = tasks.filter((t) => t.targetAgent === ag.agent && ['running', 'accepted'].includes(t.stage))
    const activeClaims = writeClaims.filter((c) => c.ownerAgent === ag.agent && !c.legacy)
    if (activeWork.length || activeClaims.length) {
      push(
        'critical',
        'STALE_AGENT_WITH_WORK',
        `${ag.agent} 失联且持有在途工作`,
        `活跃任务 ${activeWork.length} 项、写入权 ${activeClaims.length} 项（已保留现场，等待受控接管）`,
        { agent: ag.agent, taskId: activeWork[0]?.taskId || null, claimId: activeClaims[0]?.claimId || null }
      )
    }
  }

  for (const t of tasks) {
    if (t.stage !== 'blocked' && t.stage !== 'waiting') continue
    const ageMs = Math.max(0, now - Number(t.updatedAt || t.createdAt || now))
    if (ageMs >= stuckTaskMs) {
      push('warn', 'LONG_BLOCKED_TASK', `任务长时间${t.stage === 'blocked' ? '受阻' : '等待'}`, `${t.targetAgent} · ${scrubSensitiveText(t.prompt, 80)}`, { agent: t.targetAgent, taskId: t.taskId, roomId: t.roomId, ageMs })
    }
  }

  for (const h of helpRequests) {
    if (h.status !== 'open') continue
    const ageMs = Math.max(0, now - Number(h.createdAt || now))
    if (ageMs >= staleHelpMs) {
      push('warn', 'UNANSWERED_HELP', `求助请求超过 ${Math.round(ageMs / 60000)} 分钟未解决`, `${h.requesterAgent} → ${h.helperAgent}：${h.reason}`, { agent: h.helperAgent, requestId: h.requestId, roomId: h.roomId, ageMs })
    }
  }

  const conflictByProject = new Map()
  for (const ev of writeClaimEvents) {
    if (ev.action !== 'conflict_warn' && ev.action !== 'conflict_blocked') continue
    const proj = ev.detail?.project || ev.claimId
    conflictByProject.set(proj, (conflictByProject.get(proj) || 0) + 1)
  }
  for (const [proj, count] of conflictByProject.entries()) {
    if (count >= 2) {
      push('warn', 'REPEATED_WRITE_CONFLICT', `项目 ${proj} 多次出现写入权冲突`, `已累计 ${count} 次冲突/重叠预警，建议登记协作问题（CF）梳理写域拆分`, { project: proj, count, suggestIssueReport: true })
    }
  }

  for (const bc of broadcastReceipts) {
    if (bc.pendingCount <= 0 || bc.ageMs < staleHelpMs) continue
    const onlinePending = bc.recipients.filter((r) => !r.acked && !r.failed && agentMap.get(r.agent)?.registered && !agentMap.get(r.agent)?.heartbeatStale)
    if (onlinePending.length) {
      push('info', 'BROADCAST_UNACKED', `广播 #${bc.msgId} 仍有在线成员未确认`, `未确认：${onlinePending.map((r) => r.agent).join(', ')}`, { msgId: bc.msgId, roomId: bc.roomId, ageMs: bc.ageMs })
    }
  }

  for (const iss of issues) {
    if (iss.status === 'merged' || iss.status === 'closed') continue
    if (iss.reopenedCount > 0) {
      push('warn', 'RECURRING_ISSUE', `协作问题 ${iss.issueId} 复发重开`, `${iss.title}（已重开 ${iss.reopenedCount} 次，发生 ${iss.occurrenceCount} 次）`, { issueId: iss.issueId, agent: iss.assigneeAgent })
    } else if (iss.priority === 'P0' && !iss.assigneeAgent) {
      push('warn', 'RECURRING_ISSUE', `P0 协作问题 ${iss.issueId} 尚未指派负责人`, iss.title, { issueId: iss.issueId })
    }
  }

  const order = { critical: 0, warn: 1, info: 2 }
  return anomalies.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9) || a.code.localeCompare(b.code))
}
