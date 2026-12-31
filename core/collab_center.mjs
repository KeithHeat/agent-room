import path from 'node:path'
import { createCampaignService } from './campaigns.mjs'
import { readSharedSkillHints } from './shared_knowledge.mjs'
import { randomUUID } from 'node:crypto'
import { canonical, overlaps } from './lease_worktree.mjs'
import {
  scrubSensitiveText,
  tokenizeIssue,
  findSimilarIssues,
  wouldCreateAgentCycle,
  buildCollabGraph,
  buildBroadcastReceipts,
  getMergedProfiles,
  scoreAgentRecommendations,
  buildHandoverSummary,
  buildTakeoverSuggestions,
  computeEfficiencyMetrics,
  detectAnomalies,
} from './collab_workflows.mjs'

export const COLLAB_AGENTS = Object.freeze(['antigravity', 'codex', 'dsh', 'muse'])
const ACTIVE = 'active'
const ISSUE_CATEGORIES = new Set(['bug', 'workflow', 'feature', 'env'])
const ISSUE_PRIORITIES = new Set(['P0', 'P1', 'P2', 'P3'])
const ISSUE_STATUSES = new Set(['open', 'in_progress', 'pending_verify', 'closed'])
const TASK_COLLAB_STATES = Object.freeze(['pending', 'ready', 'running', 'blocked', 'reviewing', 'changes_requested', 'accepted', 'integrated'])
const CLOSED_DEPENDENCY_STATES = new Set(['accepted', 'integrated'])
const DECISION_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3'])
const LEVEL_RANK = Object.freeze({ L0: 0, L1: 1, L2: 2, L3: 3 })
const RESOURCE_TIERS = Object.freeze({
  core_prod: 'L0',
  new_test: 'L0',
  preauth_legacy_test: 'L1',
  unclaimed_related: 'L1',
  claimed_by_other: 'L1',
  shared_public: 'L2',
  human_secret_prod: 'L3',
})
const STRICT_OVERLAP_TIERS = new Set(['preauth_legacy_test', 'unclaimed_related', 'claimed_by_other', 'shared_public', 'human_secret_prod'])

const fail = (code, status, message, extra = {}) => Object.assign(new Error(message), { code, status, ...extra })
const isText = (value) => typeof value === 'string' && value.trim().length > 0
const text = (value, field) => {
  if (!isText(value)) throw fail('VALIDATION_ERROR', 400, `${field} is required`)
  return value.trim()
}
const parseJson = (value, fallback) => { try { return JSON.parse(value) } catch { return fallback } }
const branchValue = (value) => {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw fail('VALIDATION_ERROR', 400, 'branch must be a string')
  return value.trim() || null
}
const branchKey = (value) => value == null ? '' : String(value).trim().toLowerCase()
const normalizeScope = (scope) => {
  if (scope == null || scope === '') return []
  const list = typeof scope === 'string' ? [scope] : scope
  if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) throw fail('VALIDATION_ERROR', 400, 'scope must be a string or string array')
  return [...new Set(list.map((item) => item.trim()).filter(Boolean))]
}
const scopeText = (value) => value.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase()
const scopeOverlap = (mine, theirs) => {
  if (!mine.length || !theirs.length || mine.some((item) => item.includes('*')) || theirs.some((item) => item.includes('*'))) return { overlap: true, scope: '*' }
  for (const a of mine) for (const b of theirs) {
    const ka = scopeText(a), kb = scopeText(b)
    if (!ka || !kb || ka === kb || ka.startsWith(kb + '/') || kb.startsWith(ka + '/')) return { overlap: true, scope: b }
  }
  return { overlap: false, scope: null }
}
const normalizePath = (value, field) => {
  if (!isText(value)) throw fail('VALIDATION_ERROR', 400, `${field} is required`)
  try { return canonical(value) } catch { throw fail('VALIDATION_ERROR', 400, `${field} is invalid`) }
}
const requireAgent = (value, field = 'ownerAgent') => {
  if (!COLLAB_AGENTS.includes(value)) throw fail('INVALID_AGENT', 400, `${field} must be one of antigravity, codex, dsh, muse`)
  return value
}
const requireMember = (value, field = 'actor') => {
  if (value !== 'keith' && !COLLAB_AGENTS.includes(value)) throw fail('INVALID_AGENT', 400, `${field} must be keith or one of antigravity, codex, dsh, muse`)
  return value
}
const requireDecisionLevel = (value, field = 'decisionLevel') => {
  if (value == null || value === '') return null
  if (!DECISION_LEVELS.includes(value)) throw fail('INVALID_DECISION_LEVEL', 400, `${field} must be one of L0, L1, L2, L3`)
  return value
}
const actorDecisionLevel = (actor) => actor === 'keith' ? 'L3' : actor === 'antigravity' ? 'L2' : COLLAB_AGENTS.includes(actor) ? 'L1' : 'L0'
const isFileLikeScope = (scope) => {
  const s = scopeText(scope)
  if (!s || s.includes('*')) return false
  const last = s.split('/').pop() || ''
  return last.includes('.')
}
const globToRegex = (pattern) => {
  const parts = pattern.split(/(\*\*|\*)/g).map((part) => {
    if (part === '**') return '.*'
    if (part === '*') return '[^/]*'
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  })
  return new RegExp('^' + parts.join('') + '(?:/.*)?$')
}
const scopeMatchesPattern = (scope, pattern) => {
  const s = scopeText(scope), p = scopeText(pattern)
  if (!s || !p) return false
  if (p === '*' || p === '**') return true
  if (!p.includes('*')) return s === p || s.startsWith(p + '/')
  return globToRegex(p).test(s)
}
const scopeIntersects = (a, b) => {
  const sa = scopeText(a), sb = scopeText(b)
  if (!sa || !sb) return false
  if (sa === sb || sa.startsWith(sb + '/') || sb.startsWith(sa + '/')) return true
  if (isFileLikeScope(a) || isFileLikeScope(b)) return (sa.split('/').pop() || '') === (sb.split('/').pop() || '')
  return false
}
const categoryFloorLevel = (category) => {
  const c = String(category || '').trim().toLowerCase()
  if (!c) return 'L0'
  if (/(security|credential|secret|prod[-_ ]?deploy|production|deploy)/.test(c)) return 'L3'
  if (/(contract|schema|interface|契约)/.test(c)) return 'L2'
  return 'L0'
}
const categoryRequiresTestGate = (category) => /(contract|schema|interface|契约)/.test(String(category || '').trim().toLowerCase())
const scrubDeep = (value, depth = 0) => {
  if (depth > 6) throw fail('VALIDATION_ERROR', 400, 'value is too deep')
  if (typeof value === 'string') return scrubSensitiveText(value, 1000)
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = scrubDeep(item, depth + 1)
    return out
  }
  return value
}
const normalizeTestGate = (value) => {
  if (value == null || value === '') return []
  const list = Array.isArray(value) ? value : [value]
  const out = []
  for (const item of list) {
    if (typeof item === 'string') {
      const text = scrubSensitiveText(item, 500)
      if (text) out.push(text)
      continue
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const clean = scrubDeep(item, 1)
      if (Object.keys(clean).length) out.push(clean)
      continue
    }
    throw fail('VALIDATION_ERROR', 400, 'testGate entries must be strings or objects')
  }
  return out
}
const assertTierAuthority = ({ tier, actor, requestedLevel, scopes, preauthorizedPatterns }) => {
  const required = RESOURCE_TIERS[tier]
  const actorLevel = actorDecisionLevel(actor)
  if (requestedLevel != null) {
    if (LEVEL_RANK[requestedLevel] < LEVEL_RANK[required]) {
      throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `cannot downgrade resource tier ${tier} (${required}) to decision level ${requestedLevel}`)
    }
    if (LEVEL_RANK[requestedLevel] > LEVEL_RANK[actorLevel]) {
      throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `actor ${actor} (${actorLevel}) cannot claim decision level ${requestedLevel}`)
    }
  }
  if (LEVEL_RANK[actorLevel] < LEVEL_RANK[required]) {
    if (required === 'L3') throw fail('L3_HUMAN_APPROVAL_REQUIRED', 403, `resource tier ${tier} requires L3 human approval by keith`)
    throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `actor ${actor} (${actorLevel}) is not authorized for resource tier ${tier} (${required})`)
  }
  if (tier === 'preauth_legacy_test') {
    if (!scopes.length || !scopes.every((scope) => preauthorizedPatterns.some((pattern) => scopeMatchesPattern(scope, pattern)))) {
      throw fail('PRIVILEGE_ESCALATION_DENIED', 403, 'resource tier preauth_legacy_test requires every scope to match preauthorizedPatterns')
    }
  }
}

export function createCollabCenter({
  store,
  leaseMgr,
  staleHeartbeatMs = 120000,
  staleHelpMs = 300000,
  stuckTaskMs = 600000,
  onWakeup = null,
  postRoomMessage = null, router = null, skillsDir, onReassign = null,
  eventBus = null,
} = {}) {
  if (!store || typeof store.all !== 'function' || typeof store.get !== 'function' || typeof store.run !== 'function' || typeof store.atomic !== 'function') throw new Error('store is required')
  const staleMs = Number.isFinite(staleHeartbeatMs) && staleHeartbeatMs >= 0 ? staleHeartbeatMs : 120000
  const helpStaleMs = Number.isFinite(staleHelpMs) && staleHelpMs >= 0 ? staleHelpMs : 300000
  const taskStuckMs = Number.isFinite(stuckTaskMs) && stuckTaskMs >= 0 ? stuckTaskMs : 600000
  const { all, get, run, atomic } = store
  function announce(task, sender, key, content) {
    if (!postRoomMessage) return null
    return atomic(() => {
      if (!run('INSERT OR IGNORE INTO collab_notices VALUES(?,?)',key,Date.now()).changes) return null
      return postRoomMessage({ roomId:task.room_id,sender,content,mentions:[],msgType:'notify',idempotencyKey:key })
    })
  }
  function progress(task,status) {
    if (!task.campaign_id) return
    const c = store.getCampaign(task.campaign_id)
    if (!c || c.status === 'archived') return
    const phase = c.phases.find(p => p.key === task.phase_key)
    const step = phase?.steps.find(s => s.key === task.step_key)
    if (!step || step.status === 'archived' || phase.status === 'archived' || step.status === status) return
    step.status = status
    phase.status = phase.steps.every(s => ['completed','archived'].includes(s.status)) ? 'completed' :
      status === 'completed' ? 'running' : status
    store.saveCampaign({ ...c,version:c.version+1,updatedAt:Date.now() })
    emitEvent('campaign.changed',{ campaignId:c.campaignId,roomId:c.roomId,version:c.version+1 },{ roomId:c.roomId })
  }

  const dispatchWakeups = (items) => {
    if (!Array.isArray(items) || !items.length || typeof onWakeup !== 'function') return items || []
    return items.map((item) => {
      try {
        const res = onWakeup(item)
        return { ...item, dispatched: res?.dispatched !== false, wakeResult: res ?? null }
      } catch (err) {
        return { ...item, dispatched: false, wakeError: err?.message || String(err) }
      }
    })
  }
  const emitEvent = (type, payload, meta = {}) => {
    if (!eventBus || typeof eventBus.emit !== 'function') return
    try { eventBus.emit(type, payload, meta) } catch {}
  }

  const scopeOf = (row) => { const value = parseJson(row.scope_json, []); return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [] }
  const stale = (row, now) => now - Number(row.heartbeat_at || 0) > staleMs
  const toClaim = (row, now) => ({
    claimId: row.claim_id, project: row.project, repoPath: row.repo_path, worktreePath: row.worktree_path,
    branch: row.branch ?? null, scope: scopeOf(row), ownerAgent: row.owner_agent, taskId: row.task_id ?? null,
    roomId: row.room_id ?? null, status: row.status, note: row.note ?? null, claimedAt: row.claimed_at,
    heartbeatAt: row.heartbeat_at, expiresAt: row.expires_at ?? null, releasedAt: row.released_at ?? null,
    heartbeatStale: stale(row, now),
    resourceTier: row.resource_tier || 'core_prod',
    decisionLevel: row.decision_level || 'L0',
    preauthorizedPatterns: parseJson(row.preauthorized_patterns_json, []),
  })
  const toHelpRequest = (row) => ({
    requestId: row.request_id, roomId: row.room_id, requesterAgent: row.requester_agent, helperAgent: row.helper_agent,
    requesterTaskId: row.requester_task_id ?? null, helperTaskId: row.helper_task_id ?? null, claimId: row.claim_id ?? null,
    reason: row.reason, autoWake: Boolean(row.auto_wake), status: row.status, resolution: row.resolution ?? null,
    resolvedBy: row.resolved_by ?? null, createdAt: row.created_at, updatedAt: row.updated_at, resolvedAt: row.resolved_at ?? null,
  })
  const toClaimWaiter = (row) => ({
    waitId: row.wait_id, claimId: row.claim_id, project: row.project, ownerAgent: row.owner_agent,
    waiterAgent: row.waiter_agent, waiterTaskId: row.waiter_task_id ?? null, roomId: row.room_id ?? null,
    scope: scopeOf(row), reason: row.reason ?? null, autoWake: Boolean(row.auto_wake), status: row.status,
    createdAt: row.created_at, resolvedAt: row.resolved_at ?? null,
  })
  const toDecision = (row) => ({
    decisionId: row.decision_id, roomId: row.room_id, proposerAgent: row.proposer_agent, taskId: row.task_id ?? null,
    issueId: row.issue_id ?? null, category: row.category, title: row.title, context: row.context ?? null,
    options: parseJson(row.options_json, []), recommendedOption: row.recommended_option ?? null,
    autoResumeAgent: row.auto_resume_agent ?? null, status: row.status, chosenOption: row.chosen_option ?? null,
    decisionNote: row.decision_note ?? null, decidedBy: row.decided_by ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at, decidedAt: row.decided_at ?? null,
    decisionLevel: row.decision_level || 'L3',
    testGate: parseJson(row.test_gate_json, []),
  })
  const toIssueReport = (row) => ({
    reportId: row.report_id, issueId: row.issue_id, originalIssueId: row.original_issue_id,
    reporterAgent: row.reporter_agent, phenomenon: row.phenomenon, reproEvidence: row.repro_evidence ?? null,
    impactScope: row.impact_scope ?? null, blockedMs: Number(row.blocked_ms) || 0,
    taskId: row.task_id ?? null, roomId: row.room_id ?? null, msgId: row.msg_id ?? null,
    commitRef: row.commit_ref ?? null, createdAt: row.created_at,
  })

  const loadIssuesWithReports = () => {
    const rawIssues = all('SELECT * FROM collab_issues ORDER BY updated_at DESC, seq_no DESC')
    const rawReports = all('SELECT * FROM collab_issue_reports ORDER BY created_at ASC, report_id ASC')
    const reportsByIssue = new Map()
    for (const r of rawReports) {
      if (!reportsByIssue.has(r.issue_id)) reportsByIssue.set(r.issue_id, [])
      reportsByIssue.get(r.issue_id).push(toIssueReport(r))
    }
    const items = rawIssues.map((row) => {
      const reports = reportsByIssue.get(row.issue_id) || []
      const reporters = [...new Set(reports.map((r) => r.reporterAgent))]
      return {
        issueId: row.issue_id, seqNo: row.seq_no, category: row.category, module: row.module,
        priority: row.priority, title: row.title, fingerprint: parseJson(row.fingerprint_json, []),
        status: row.status, assigneeAgent: row.assignee_agent ?? null, linkedTaskId: row.linked_task_id ?? null,
        linkedRoomId: row.linked_room_id ?? null, mergedInto: row.merged_into ?? null,
        occurrenceCount: Number(row.occurrence_count) || reports.length || 1,
        reporterCount: reporters.length, reporters,
        blockedDurationMs: Number(row.blocked_duration_ms) || 0,
        reopenedCount: Number(row.reopened_count) || 0,
        resolution: row.resolution ?? null, createdBy: row.created_by,
        createdAt: row.created_at, updatedAt: row.updated_at, closedAt: row.closed_at ?? null,
        reports,
      }
    })
    return items.map((item) => ({
      ...item,
      similarIssues: item.status === 'merged'
        ? []
        : findSimilarIssues(items, { module: item.module, tokens: item.fingerprint, excludeIssueId: item.issueId }),
    }))
  }

  const activeBlockingAgentEdges = () => {
    const edges = []
    for (const h of all("SELECT requester_agent, helper_agent FROM collab_help_requests WHERE status='open'")) {
      edges.push({ fromAgent: h.requester_agent, toAgent: h.helper_agent })
    }
    for (const w of all("SELECT waiter_agent, owner_agent FROM collab_claim_waiters WHERE status='waiting'")) {
      edges.push({ fromAgent: w.waiter_agent, toAgent: w.owner_agent })
    }
    const deps = all(`SELECT wt.target_agent AS waiter_agent, bt.target_agent AS blocker_agent
      FROM task_dependencies d
      JOIN tasks wt ON wt.task_id=d.waiter_task_id
      JOIN tasks bt ON bt.task_id=d.blocker_task_id
      WHERE bt.exec_status NOT IN ('completed','cancelled','failed')`)
    for (const d of deps) {
      edges.push({ fromAgent: d.waiter_agent, toAgent: d.blocker_agent })
    }
    return edges
  }

  const countProjectConflicts = (projectName) => {
    const events = all("SELECT detail_json FROM write_claim_events WHERE action IN ('conflict_warn','conflict_blocked')")
    let count = 0
    for (const ev of events) {
      const d = parseJson(ev.detail_json, {})
      if (d.project === projectName) count++
    }
    return count
  }

  const conflictError = (existing, now, projectName) => {
    const prior = countProjectConflicts(projectName || existing.project)
    return fail('WRITE_CONFLICT', 409, `write conflict with ${existing.owner_agent} (${existing.claim_id})`, {
      conflictWith: { ...existing, heartbeatStale: stale(existing, now) },
      stale: stale(existing, now),
      suggestIssueReport: prior >= 1,
      suggestions: [
        { action: 'wait', tool: 'waitForClaim', claimId: existing.claim_id, ownerAgent: existing.owner_agent },
        { action: 'handoff', tool: 'handoffWrite', claimId: existing.claim_id },
      ],
    })
  }

  const hardConflict = (candidate, row) => {
    if (row.claim_id === candidate.claimId) return false
    const rowWorktree = normalizePath(row.worktree_path, 'worktree_path'), rowRepo = normalizePath(row.repo_path, 'repo_path')
    if (overlaps(rowWorktree, candidate.worktreePath)) return true
    return rowRepo === candidate.repoPath && branchKey(row.branch) !== '' && branchKey(row.branch) === branchKey(candidate.branch)
  }
  const softWarnings = (row, activeRows) => {
    const out = [], own = scopeOf(row)
    const repo = normalizePath(row.repo_path, 'repo_path'), worktree = normalizePath(row.worktree_path, 'worktree_path')
    for (const other of activeRows) {
      if (other.claim_id === row.claim_id || other.owner_agent === row.owner_agent) continue
      if (normalizePath(other.repo_path, 'repo_path') !== repo) continue
      if (normalizePath(other.worktree_path, 'worktree_path') === worktree) continue
      if (branchKey(other.branch) === branchKey(row.branch)) continue
      const hit = scopeOverlap(own, scopeOf(other))
      if (hit.overlap) out.push({ claimId: other.claim_id, ownerAgent: other.owner_agent, branch: other.branch ?? null, worktreePath: other.worktree_path, overlappingScope: hit.scope })
    }
    return out
  }
  const addEvent = (claimId, action, actor, fromAgent, toAgent, detail, now) => run(
    'INSERT INTO write_claim_events(claim_id,action,actor,from_agent,to_agent,detail_json,created_at) VALUES(?,?,?,?,?,?,?)',
    claimId, action, actor, fromAgent ?? null, toAgent ?? null, JSON.stringify(detail || {}), now,
  )

  function claimWrite({ actor, ownerAgent, project, repoPath, worktreePath, branch, scope = [], taskId = null, roomId = null, ttlMs, note = null, resourceTier = 'core_prod', preauthorizedPatterns = [], decisionLevel = null } = {}) {
    ownerAgent = requireAgent(ownerAgent)
    const actorName = isText(actor) ? actor.trim() : ownerAgent
    const projectName = text(project, 'project')
    const repo = normalizePath(repoPath, 'repoPath'), worktree = normalizePath(worktreePath || repoPath, 'worktreePath')
    const branchName = branchValue(branch), scopes = normalizeScope(scope)
    if (taskId != null && typeof taskId !== 'string') throw fail('VALIDATION_ERROR', 400, 'taskId must be a string')
    if (roomId != null && typeof roomId !== 'string') throw fail('VALIDATION_ERROR', 400, 'roomId must be a string')
    if (note != null && typeof note !== 'string') throw fail('VALIDATION_ERROR', 400, 'note must be a string')
    if (ttlMs != null && (!Number.isFinite(ttlMs) || ttlMs <= 0)) throw fail('VALIDATION_ERROR', 400, 'ttlMs must be a positive number')
    const safeNote = note == null ? null : scrubSensitiveText(note, 500)
    const tier = resourceTier == null || resourceTier === '' ? 'core_prod' : String(resourceTier).trim()
    if (!Object.hasOwn(RESOURCE_TIERS, tier)) throw fail('VALIDATION_ERROR', 400, `resourceTier must be one of ${Object.keys(RESOURCE_TIERS).join(', ')}`)
    const preauth = normalizeScope(preauthorizedPatterns)
    const requestedLevel = requireDecisionLevel(decisionLevel)
    assertTierAuthority({ tier, actor: actorName, requestedLevel, scopes, preauthorizedPatterns: preauth })
    const effectiveLevel = RESOURCE_TIERS[tier]
    const outcome = atomic(() => {
      const now = Date.now(), expiresAt = ttlMs == null ? null : now + Math.floor(ttlMs)
      const activeRows = all("SELECT * FROM write_claims WHERE status='active' ORDER BY claimed_at ASC, claim_id ASC")
      const renewedRow = activeRows.find((row) => row.owner_agent === ownerAgent && normalizePath(row.worktree_path, 'worktree_path') === worktree && branchKey(row.branch) === branchKey(branchName))
      if (renewedRow) {
        const updated = get('UPDATE write_claims SET scope_json=?,task_id=?,room_id=?,note=?,resource_tier=?,preauthorized_patterns_json=?,decision_level=?,heartbeat_at=?,expires_at=? WHERE claim_id=? RETURNING *',
          JSON.stringify(scopes), taskId ?? null, roomId ?? null, safeNote, tier, JSON.stringify(preauth), effectiveLevel, now, expiresAt, renewedRow.claim_id)
        const peers = activeRows.map((row) => row.claim_id === updated.claim_id ? updated : row)
        addEvent(updated.claim_id, 'renewed', actorName, ownerAgent, ownerAgent, { project: projectName, scope: scopes, taskId, roomId, note: safeNote, resourceTier: tier, decisionLevel: effectiveLevel, preauthorizedPatterns: preauth }, now)
        return { ok: true, result: { claim: toClaim(updated, now), renewed: true, warnings: softWarnings(updated, peers) } }
      }
      const target = { claimId: null, repoPath: repo, worktreePath: worktree, branch: branchName }
      for (const row of activeRows) {
        if (row.owner_agent === ownerAgent) continue
        const strictOverlap = STRICT_OVERLAP_TIERS.has(tier) && scopeOverlap(scopes, scopeOf(row)).overlap
        if (!hardConflict(target, row) && !strictOverlap) continue
        const priorConflicts = countProjectConflicts(projectName || row.project)
        addEvent(`conflict:${projectName}`, 'conflict_blocked', actorName, ownerAgent, row.owner_agent, { project: projectName, targetClaimId: row.claim_id, worktreePath: worktree, branch: branchName, resourceTier: tier, scope: scopes }, now)
        return { ok: false, conflictRow: row, now, projectName, priorConflicts }
      }
      const id = randomUUID()
      const inserted = get(`INSERT INTO write_claims(claim_id,project,repo_path,worktree_path,branch,scope_json,owner_agent,task_id,room_id,status,note,claimed_at,heartbeat_at,expires_at,released_at,resource_tier,preauthorized_patterns_json,decision_level)
        VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,?,?,NULL,?,?,?) RETURNING *`, id, projectName, repo, worktree, branchName, JSON.stringify(scopes), ownerAgent, taskId ?? null, roomId ?? null, safeNote, now, now, expiresAt, tier, JSON.stringify(preauth), effectiveLevel)
      const warnings = softWarnings(inserted, [...activeRows, inserted])
      addEvent(id, 'claimed', actorName, null, ownerAgent, { project: projectName, repoPath: repo, worktreePath: worktree, branch: branchName, scope: scopes, taskId, roomId, note: safeNote, warnings, resourceTier: tier, decisionLevel: effectiveLevel, preauthorizedPatterns: preauth }, now)
      if (warnings.length) addEvent(id, 'conflict_warn', actorName, null, ownerAgent, { project: projectName, warnings }, now)
      return { ok: true, result: { claim: toClaim(inserted, now), renewed: false, warnings } }
    })
    if (!outcome.ok) {
      const err = conflictError(outcome.conflictRow, outcome.now, outcome.projectName)
      err.suggestIssueReport = outcome.priorConflicts >= 1
      throw err
    }
    const result = outcome.result
    emitEvent('claim.changed', {
      claimId: result.claim.claimId, ownerAgent: result.claim.ownerAgent, scope: result.claim.scope,
      status: result.claim.status, action: result.renewed ? 'renewed' : 'claimed', taskId: result.claim.taskId,
    }, { roomId: result.claim.roomId || roomId || null, actor: actorName })
    return result
  }

  function extendClaim({ claimId, actor, addScope, reason = '', decisionLevel = null } = {}) {
    const id = text(claimId, 'claimId')
    const actorName = text(actor, 'actor')
    const added = normalizeScope(addScope)
    if (!added.length) throw fail('VALIDATION_ERROR', 400, 'addScope must be a non-empty string or string array')
    if (reason != null && typeof reason !== 'string') throw fail('VALIDATION_ERROR', 400, 'reason must be a string')
    const safeReason = reason ? scrubSensitiveText(reason, 300) : ''
    const requestedLevel = requireDecisionLevel(decisionLevel)
    const outcome = atomic(() => {
      const now = Date.now()
      const row = get("SELECT * FROM write_claims WHERE claim_id=? AND status='active'", id)
      if (!row) throw fail('CLAIM_NOT_FOUND', 404, 'active write claim not found')
      if (actorName !== row.owner_agent && actorName !== 'antigravity' && actorName !== 'keith') throw fail('FORBIDDEN', 403, 'only the claim owner, antigravity or keith can extend a write claim')
      const tier = row.resource_tier || 'core_prod'
      const preauth = parseJson(row.preauthorized_patterns_json, [])
      const merged = [...new Set([...scopeOf(row), ...added])]
      assertTierAuthority({ tier, actor: actorName, requestedLevel, scopes: merged, preauthorizedPatterns: preauth })
      const project = row.project
      const activeRows = all("SELECT * FROM write_claims WHERE status='active' ORDER BY claimed_at ASC, claim_id ASC")
      const target = { claimId: row.claim_id, repoPath: normalizePath(row.repo_path, 'repo_path'), worktreePath: normalizePath(row.worktree_path, 'worktree_path'), branch: row.branch ?? null }
      for (const other of activeRows) {
        if (other.claim_id === row.claim_id) continue
        const locationHard = hardConflict(target, other)
        const strictHard = STRICT_OVERLAP_TIERS.has(tier) && scopeOverlap(added, scopeOf(other)).overlap
        const fileHard = !STRICT_OVERLAP_TIERS.has(tier) && added.some((a) => scopeOf(other).some((b) => scopeIntersects(a, b)))
        if (!locationHard && !strictHard && !fileHard) continue
        const priorConflicts = countProjectConflicts(project || other.project)
        addEvent(`conflict:${project}`, 'conflict_blocked', actorName, actorName, other.owner_agent, { project, targetClaimId: other.claim_id, claimId: row.claim_id, addScope: added, reason: safeReason }, now)
        return { ok: false, conflictRow: other, now, projectName: project, priorConflicts }
      }
      const updated = get('UPDATE write_claims SET scope_json=?,heartbeat_at=? WHERE claim_id=? RETURNING *', JSON.stringify(merged), now, row.claim_id)
      addEvent(row.claim_id, 'extended', actorName, row.owner_agent, row.owner_agent, { project, addedScope: added, scope: merged, resourceTier: tier, decisionLevel: row.decision_level || RESOURCE_TIERS[tier], reason: safeReason }, now)
      const peers = activeRows.map((item) => item.claim_id === updated.claim_id ? updated : item)
      return { ok: true, updated, now, added, warnings: softWarnings(updated, peers) }
    })
    if (!outcome.ok) {
      const err = conflictError(outcome.conflictRow, outcome.now, outcome.projectName)
      err.suggestIssueReport = outcome.priorConflicts >= 1
      throw err
    }
    const result = { claim: toClaim(outcome.updated, outcome.now), extended: true, addedScope: outcome.added, warnings: outcome.warnings }
    emitEvent('claim.changed', {
      claimId: result.claim.claimId, ownerAgent: result.claim.ownerAgent, scope: result.claim.scope,
      status: result.claim.status, action: 'extended', addedScope: outcome.added, taskId: result.claim.taskId,
    }, { roomId: result.claim.roomId || null, actor: actorName })
    return result
  }

  function listConflicts({ project = null, scope = [], actor = null, now = Date.now() } = {}) {
    if (project != null && !isText(project)) throw fail('VALIDATION_ERROR', 400, 'project must be a string')
    if (actor != null) requireMember(actor, 'actor')
    const mine = normalizeScope(scope)
    if (!mine.length) return []
    const at = Number.isFinite(now) ? now : Date.now()
    const activeRows = all("SELECT * FROM write_claims WHERE status='active' ORDER BY claimed_at ASC, claim_id ASC")
    const out = []
    for (const row of activeRows) {
      if (project != null && row.project !== project) continue
      if (actor != null && row.owner_agent === actor) continue
      const hit = scopeOverlap(mine, scopeOf(row))
      if (!hit.overlap) continue
      const tier = row.resource_tier || 'core_prod'
      const suggestions = [
        { action: 'wait', tool: 'waitForClaim', claimId: row.claim_id, ownerAgent: row.owner_agent, scope: mine },
        { action: 'handoff', tool: 'handoffWrite', claimId: row.claim_id, ownerAgent: row.owner_agent, scope: mine },
      ]
      out.push({
        claimId: row.claim_id, project: row.project, ownerAgent: row.owner_agent, branch: row.branch ?? null,
        worktreePath: row.worktree_path, taskId: row.task_id ?? null, resourceTier: tier,
        overlappingScope: hit.scope, scopeOverlap: true,
        severity: STRICT_OVERLAP_TIERS.has(tier) ? 'conflict' : 'warning',
        heartbeatStale: stale(row, at), suggestions, suggestion: suggestions[0],
      })
    }
    return out
  }

  function handoffWrite({ claimId, actor, toAgent, branch, worktreePath, scope, taskId, note } = {}) {
    const id = text(claimId, 'claimId'), actorName = text(actor, 'actor'), nextOwner = requireAgent(toAgent, 'toAgent')
    const noteText = scrubSensitiveText(text(note, 'note'), 500)
    const { claim, pendingWakeups } = atomic(() => {
      const now = Date.now(), row = get("SELECT * FROM write_claims WHERE claim_id=? AND status='active'", id)
      if (!row) throw fail('CLAIM_NOT_FOUND', 404, 'active write claim not found')
      if (actorName !== row.owner_agent && actorName !== 'keith') throw fail('FORBIDDEN', 403, 'only the current owner or keith can hand off a claim')
      const repoPath = normalizePath(row.repo_path, 'repo_path')
      const nextWorktree = worktreePath === undefined ? normalizePath(row.worktree_path, 'worktree_path') : normalizePath(worktreePath, 'worktreePath')
      const nextBranch = branch === undefined ? (row.branch ?? null) : branchValue(branch)
      const nextScope = scope === undefined ? scopeOf(row) : normalizeScope(scope)
      const nextTaskId = taskId === undefined ? row.task_id : taskId
      if (nextTaskId != null && typeof nextTaskId !== 'string') throw fail('VALIDATION_ERROR', 400, 'taskId must be a string')
      const candidate = { claimId: id, repoPath, worktreePath: nextWorktree, branch: nextBranch }
      const movesLocation = (worktreePath !== undefined && nextWorktree !== normalizePath(row.worktree_path, 'worktree_path')) || (branch !== undefined && branchKey(nextBranch) !== branchKey(row.branch))
      if (movesLocation) for (const other of all("SELECT * FROM write_claims WHERE status='active' AND claim_id<>?", id)) {
        if (other.owner_agent === nextOwner) continue
        if (hardConflict(candidate, other)) throw conflictError(other, now, row.project)
      }
      const updated = get('UPDATE write_claims SET owner_agent=?,branch=?,worktree_path=?,scope_json=?,task_id=?,note=?,heartbeat_at=? WHERE claim_id=? RETURNING *',
        nextOwner, nextBranch, nextWorktree, JSON.stringify(nextScope), nextTaskId ?? null, noteText, now, id)
      addEvent(id, 'handoff', actorName, row.owner_agent, nextOwner, { project: row.project, note: noteText, branch: nextBranch, worktreePath: nextWorktree, scope: nextScope, taskId: nextTaskId ?? null }, now)
      // Update owner on remaining waiters and resolve waiters targeting the new owner.
      const matchedWaiters = all("SELECT * FROM collab_claim_waiters WHERE claim_id=? AND status='waiting' AND waiter_agent=?", id, nextOwner)
      run("UPDATE collab_claim_waiters SET status='resolved', resolved_at=? WHERE claim_id=? AND status='waiting' AND waiter_agent=?", now, id, nextOwner)
      run("UPDATE collab_claim_waiters SET owner_agent=? WHERE claim_id=? AND status='waiting'", nextOwner, id)
      const wakeups = matchedWaiters.filter((w) => w.auto_wake).map((w) => ({
        kind: 'claim_handoff_wakeup',
        waitId: w.wait_id,
        claimId: id,
        roomId: w.room_id || row.room_id || 'main-group',
        sender: actorName,
        targetAgent: w.waiter_agent,
        content: `[写入权移交通知] ${row.project}（${nextBranch || nextWorktree}）写入权已移交给你（说明：${noteText}），请继续执行原任务。`,
        idempotencyKey: `collab:handoff:${id}:${w.wait_id}:${now}`,
      }))
      return { claim: toClaim(updated, now), pendingWakeups: wakeups }
    })
    const wokenWaiters = dispatchWakeups(pendingWakeups)
    emitEvent('claim.changed', {
      claimId: claim.claimId, ownerAgent: claim.ownerAgent, scope: claim.scope,
      status: claim.status, action: 'handoff', taskId: claim.taskId,
    }, { roomId: claim.roomId || null, actor: actorName })
    return { ...claim, wokenWaiters }
  }

  function releaseWrite({ claimId, taskId, actor, dirtyChecked = true, note } = {}) {
    const actorName = text(actor, 'actor')
    const { claim, pendingWakeups } = atomic(() => {
      const now = Date.now()
      let row = null
      if (isText(claimId)) row = get("SELECT * FROM write_claims WHERE claim_id=? AND status='active'", claimId.trim())
      else if (isText(taskId)) {
        row = actorName === 'keith'
          ? get("SELECT * FROM write_claims WHERE task_id=? AND status='active' ORDER BY claimed_at LIMIT 1", taskId.trim())
          : get("SELECT * FROM write_claims WHERE task_id=? AND owner_agent=? AND status='active' ORDER BY claimed_at LIMIT 1", taskId.trim(), actorName)
      } else throw fail('VALIDATION_ERROR', 400, 'claimId or taskId is required')
      if (!row) throw fail('CLAIM_NOT_FOUND', 404, 'active write claim not found')
      if (actorName !== row.owner_agent && actorName !== 'keith') throw fail('FORBIDDEN', 403, 'only the current owner or keith can release a claim')
      if (dirtyChecked === false) throw fail('UNCOMMITTED_CHANGES', 409, 'worktree has uncommitted changes; release refused')
      if (note != null && typeof note !== 'string') throw fail('VALIDATION_ERROR', 400, 'note must be a string')
      const safeNote = note == null ? null : scrubSensitiveText(note, 500)
      const updated = get("UPDATE write_claims SET status='released',released_at=?,note=coalesce(?,note) WHERE claim_id=? RETURNING *", now, safeNote, row.claim_id)
      addEvent(row.claim_id, 'released', actorName, row.owner_agent, null, { project: row.project, note: safeNote, dirtyChecked }, now)
      const waiters = all("SELECT * FROM collab_claim_waiters WHERE claim_id=? AND status='waiting' ORDER BY created_at ASC", row.claim_id)
      run("UPDATE collab_claim_waiters SET status='resolved', resolved_at=? WHERE claim_id=? AND status='waiting'", now, row.claim_id)
      const wakeups = waiters.filter((w) => w.auto_wake).map((w) => ({
        kind: 'claim_release_wakeup',
        waitId: w.wait_id,
        claimId: row.claim_id,
        roomId: w.room_id || row.room_id || 'main-group',
        sender: actorName,
        targetAgent: w.waiter_agent,
        content: `[写入权释放自动唤醒] ${row.project}（原持有者 ${row.owner_agent}）已释放写入权${safeNote ? `（${safeNote}）` : ''}，可认领并继续原任务。`,
        idempotencyKey: `collab:release:${row.claim_id}:${w.wait_id}`,
      }))
      return { claim: toClaim(updated, now), pendingWakeups: wakeups }
    })
    const wokenWaiters = dispatchWakeups(pendingWakeups)
    emitEvent('claim.changed', {
      claimId: claim.claimId, ownerAgent: claim.ownerAgent, scope: claim.scope,
      status: claim.status, action: 'released', taskId: claim.taskId,
    }, { roomId: claim.roomId || null, actor: actorName })
    return { ...claim, wokenWaiters }
  }

  function listClaims({ project, status = 'active', now = Date.now() } = {}) {
    const at = Number.isFinite(now) ? now : Date.now()
    let rows = status == null || status === '' ? all('SELECT * FROM write_claims ORDER BY claimed_at ASC, claim_id ASC') : all('SELECT * FROM write_claims WHERE status=? ORDER BY claimed_at ASC, claim_id ASC', status)
    if (project != null) rows = rows.filter((row) => row.project === project)
    const activeRows = all("SELECT * FROM write_claims WHERE status='active' ORDER BY claimed_at ASC, claim_id ASC")
    const claims = rows.map((row) => ({ ...toClaim(row, at), overlapWarnings: row.status === ACTIVE ? softWarnings(row, activeRows) : [] }))
    if ((status == null || status === '' || status === ACTIVE)) {
      const projected = all('SELECT * FROM worktrees ORDER BY task_id ASC')
      const seen = all('SELECT task_id,repo_path,worktree_path FROM write_claims')
      const already = new Set()
      for (const claim of seen) {
        if (claim.task_id) already.add('task:' + claim.task_id)
        already.add('tree:' + claim.repo_path + '|' + claim.worktree_path)
      }
      for (const row of projected) {
        const repo = normalizePath(row.repo, 'repo'), worktree = normalizePath(row.path, 'path')
        if (already.has('task:' + row.task_id) || already.has('tree:' + repo + '|' + worktree)) continue
        const task = get('SELECT target_agent,room_id,created_at FROM tasks WHERE task_id=?', row.task_id)
        const projectName = path.basename(row.repo)
        if (project != null && project !== projectName) continue
        claims.push({
          claimId: `legacy:${row.task_id}`, legacy: true, project: projectName, repoPath: row.repo, worktreePath: row.path,
          branch: null, scope: [], ownerAgent: task?.target_agent ?? null, taskId: row.task_id, roomId: task?.room_id ?? null,
          status: ACTIVE, note: null, claimedAt: task?.created_at ?? 0, heartbeatAt: 0, expiresAt: null, releasedAt: null,
          heartbeatStale: true, overlapWarnings: [],
          resourceTier: 'core_prod', decisionLevel: 'L0', preauthorizedPatterns: [],
        })
      }
    }
    return claims
  }

  const GATE_STAGES = Object.freeze(['self_test', 'independent_review', 'integration_review', 'final_approval'])
  const GATE_COMMIT_RE = /^[0-9a-f]{7,40}$/i
  const GATE_VERDICTS = Object.freeze(['passed', 'failed', 'changes_requested'])

  function submitDelivery({ taskId, actor, commit, worktreePath, branch, summary, reviewerAgent = 'antigravity' } = {}) {
    const id = text(taskId, 'taskId'), actorName = text(actor, 'actor'), summaryText = scrubSensitiveText(text(summary, 'summary'), 1000)
    const reviewer = requireAgent(reviewerAgent == null ? 'antigravity' : reviewerAgent, 'reviewerAgent')
    if (commit != null && typeof commit !== 'string') throw fail('VALIDATION_ERROR', 400, 'commit must be a string')
    if (worktreePath != null && !isText(worktreePath)) throw fail('VALIDATION_ERROR', 400, 'worktreePath must be a non-empty string')
    if (branch != null) branchValue(branch)
    const commitValue = commit?.trim() || null
    const validCommit = typeof commitValue === 'string' && GATE_COMMIT_RE.test(commitValue)
    const outcome = atomic(() => {
      const task = get('SELECT * FROM tasks WHERE task_id=?', id)
      if (!task) throw fail('TASK_NOT_FOUND', 404, 'task not found')
      if (actorName !== task.target_agent && actorName !== 'keith') throw fail('FORBIDDEN', 403, 'only the target agent or keith can submit a delivery')
      const now = Date.now()
      const updated = worktreePath != null
        ? get(`UPDATE tasks SET delivery_status='pending_review',delivery_commit=?,delivery_summary=?,reviewer_agent=?,delivered_at=?,worktree_path=?,reviewed_at=NULL,review_note=NULL WHERE task_id=? RETURNING *`, commitValue, summaryText, reviewer, now, worktreePath.trim(), id)
        : get(`UPDATE tasks SET delivery_status='pending_review',delivery_commit=?,delivery_summary=?,reviewer_agent=?,delivered_at=?,reviewed_at=NULL,review_note=NULL WHERE task_id=? RETURNING *`, commitValue, summaryText, reviewer, now, id)
      void branch
      // Phase 3: commit-scoped review gates. Only a valid sha binds gates; legacy short
      // identifiers keep their historical delivery-only behaviour.
      if (validCommit && typeof store.invalidateReviewGatesForNewCommit === 'function') {
        store.invalidateReviewGatesForNewCommit(id, commitValue)
        if (typeof store.recordReviewGate === 'function') {
          store.recordReviewGate({
            taskId: id, commitHash: commitValue, stage: 'self_test', status: 'passed', reviewerAgent: actorName,
            evidence: { summary: summaryText, worktreePath: updated.worktree_path ?? null, branch: branch ?? null },
            note: 'delivery submitted', now,
          })
        }
      }
      // ISSUE-015: delivery auto-wakes the designated reviewer (or a non-self originator)
      // so review never depends on a manual @mention callback.
      let wakeTarget = reviewer !== task.target_agent
        ? reviewer
        : (COLLAB_AGENTS.includes(task.origin_agent) && task.origin_agent !== task.target_agent ? task.origin_agent : null)
      if (wakeTarget === actorName) wakeTarget = null
      const pendingWakeups = []
      if (wakeTarget) {
        const commitPart = commitValue || 'no-commit'
        const reviewerLabel = wakeTarget
        pendingWakeups.push({
          kind: 'delivery_review_wakeup',
          taskId: id,
          commit: commitValue,
          roomId: task.room_id,
          sender: actorName,
          targetAgent: reviewerLabel,
          content: `[交付待验收] 任务 ${id.slice(0, 8)} 已提交交付${commitValue ? `（commit ${commitValue}）` : ''}：${summaryText}。请独立验收。`.slice(0, 1000),
          idempotencyKey: `collab:delivery-review:${id}:${commitPart}`,
        })
      }
      progress(updated,'reviewing')
      announce(updated,actorName,'deliver:'+id+':'+commitValue,'[交付] '+id+' '+(commitValue || '')+' → '+reviewer+' '+summaryText)
      return { updated, pendingWakeups, roomId: task.room_id }
    })
    const wakeups = dispatchWakeups(outcome.pendingWakeups)
    emitEvent('task.changed', {
      taskId: outcome.updated.task_id, roomId: outcome.roomId, actor: actorName,
      action: 'delivery_submitted', deliveryStatus: outcome.updated.delivery_status,
      deliveryCommit: outcome.updated.delivery_commit, reviewerAgent: outcome.updated.reviewer_agent,
      wokenReviewers: wakeups.map((w) => ({ targetAgent: w.targetAgent, dispatched: w.dispatched !== false })),
    }, { roomId: outcome.roomId })
    return outcome.updated
  }

  function recordGateVerdict({ taskId, commit, stage, verdict, actor, evidence = {}, note = '', reproSteps = '' } = {}, auth = null) {
    const id = text(taskId, 'taskId')
    const actorName = requireMember(text(actor, 'actor'), 'actor')
    if (!GATE_STAGES.includes(stage)) throw fail('INVALID_GATE_STAGE', 400, 'stage must be one of self_test, independent_review, integration_review, final_approval')
    const commitValue = text(commit, 'commit').toLowerCase()
    if (!GATE_COMMIT_RE.test(commitValue)) throw fail('INVALID_COMMIT_HASH', 400, 'commit must be a 7-40 char hex sha')
    if (!GATE_VERDICTS.includes(verdict)) throw fail('INVALID_GATE_STATUS', 400, 'verdict must be passed, failed or changes_requested')
    if (evidence != null && (typeof evidence !== 'object' || Array.isArray(evidence))) throw fail('VALIDATION_ERROR', 400, 'evidence must be an object')
    if (note != null && typeof note !== 'string') throw fail('VALIDATION_ERROR', 400, 'note must be a string')
    if (reproSteps != null && typeof reproSteps !== 'string') throw fail('VALIDATION_ERROR', 400, 'reproSteps must be a string')
    const safeNote = note ? scrubSensitiveText(note, 800) : ''
    const safeRepro = reproSteps ? scrubSensitiveText(reproSteps, 800) : ''
    const safeEvidence = {}
    for (const [k, v] of Object.entries(evidence || {})) {
      if (typeof v === 'string') safeEvidence[k] = scrubSensitiveText(v, 500)
      else if (typeof v === 'number' || typeof v === 'boolean' || v === null) safeEvidence[k] = v
    }
    if (safeRepro) safeEvidence.reproSteps = safeRepro
    const state = atomic(() => {
      const task = get('SELECT * FROM tasks WHERE task_id=?', id)
      if (!task) throw fail('TASK_NOT_FOUND', 404, 'task not found')
      if (task.delivery_commit && String(task.delivery_commit).trim().toLowerCase() !== commitValue) {
        throw fail('GATE_COMMIT_MISMATCH', 409, `commit ${commitValue} does not match current delivery commit ${task.delivery_commit}`)
      }
      if (stage === 'final_approval' && (auth?.legacy || (actor !== 'keith' && !(auth?.agentId === actor && auth.scopes?.includes('control:admin')))))
        throw fail('FORBIDDEN',403,'需要管理员批准')
      if (stage === 'independent_review' && actorName === task.target_agent) {
        throw fail('SELF_REVIEW_FORBIDDEN', 403, 'the delivering agent cannot independently review its own delivery')
      }
      // store 的 review_gates.status 只认 pending|passed|changes_requested|invalidated，
      // 契约 verdict 里的 failed 落地为 changes_requested（同样进入返工恢复流程）。
      const storedStatus = verdict === 'failed' ? 'changes_requested' : verdict
      const gate = store.recordReviewGate({
        taskId: id, commitHash: commitValue, stage, status: storedStatus, reviewerAgent: actorName,
        evidence: safeEvidence, note: safeNote || safeRepro || null,
      })
      const pendingWakeups = []
      if (verdict === 'changes_requested' || verdict === 'failed') {
        if (typeof store.setTaskCollabState === 'function') store.setTaskCollabState(id, 'changes_requested', { now: Date.now() })
        const details = [safeNote, safeRepro].filter(Boolean).join('；复现步骤：')
        pendingWakeups.push({
          kind: 'gate_changes_requested_wakeup',
          taskId: id,
          commit: commitValue,
          stage,
          roomId: task.room_id,
          sender: actorName,
          targetAgent: task.target_agent,
          content: `[四关验收退回] 任务 ${task.task_id.slice(0, 8)} 在 ${stage} 关口被退回（commit ${commitValue}）：${details || '请查看验收意见并修复'}。请按复现步骤修复后重新交付。`,
          idempotencyKey: `collab:gate-changes:${id}:${commitValue}:${stage}`,
        })
      } else if (stage === 'independent_review' && verdict === 'passed') {
        if (typeof store.setTaskCollabState === 'function') store.setTaskCollabState(id, 'accepted', { now: Date.now() })
      }
      if (storedStatus === 'changes_requested') {
        progress(task,'changes_requested')
        store.saveMemoryCandidate({ sourceType:'gate_rejected',sourceId:id+':'+commitValue+':'+stage,
          roomId:task.room_id,taskId:id,campaignId:task.campaign_id,kind:'坑',topicKey:'gate-'+stage.replaceAll('_','-'),
          title:'验收退回 '+stage,body:[safeNote,safeRepro].filter(Boolean).join('；') || commitValue,createdBy:actorName })
      } else if (stage === 'independent_review' && verdict === 'passed') progress(task,'completed')
      announce(task,actorName,['gate',id,commitValue,stage,storedStatus].join(':'),
        '[验收] '+id+' '+commitValue+' '+stage+' '+storedStatus+' '+safeNote)
      return { gate, pendingWakeups, roomId: task.room_id }
    })
    const wakeups = dispatchWakeups(state.pendingWakeups)
    emitEvent('task.changed', {
      taskId: id, roomId: state.roomId, actor: actorName, action: 'gate_verdict',
      stage, commit: commitValue, verdict, wakeups: wakeups.map((w) => ({ targetAgent: w.targetAgent, dispatched: w.dispatched !== false })),
    }, { roomId: state.roomId })
    if (stage === 'independent_review' && verdict === 'passed') {
      try { onTaskCompleted(id) } catch {}
    }
    return {
      ...state.gate,
      wakeups,
      ...(wakeups[0]?.targetAgent ? { wokenAgent: wakeups[0].targetAgent } : {}),
    }
  }

  function listReviewGates(taskId, { commitHash = null } = {}) {
    const id = text(taskId, 'taskId')
    if (typeof store.listReviewGates !== 'function') return []
    return store.listReviewGates(id, { commitHash })
  }

  function submitReview({ taskId, actor, verdict, note } = {}) {
    const id = text(taskId, 'taskId'), actorName = text(actor, 'actor')
    if (!['approved', 'changes_requested'].includes(verdict)) throw fail('INVALID_VERDICT', 400, 'verdict must be approved or changes_requested')
    if (note != null && typeof note !== 'string') throw fail('VALIDATION_ERROR', 400, 'note must be a string')
    const safeNote = note ? scrubSensitiveText(note, 800) : null
    return atomic(() => {
      const task = get('SELECT * FROM tasks WHERE task_id=?', id)
      if (!task) throw fail('TASK_NOT_FOUND', 404, 'task not found')
      if (actorName === task.target_agent) throw fail('SELF_APPROVAL_FORBIDDEN', 403, 'the delivering agent cannot review its own delivery')
      return get('UPDATE tasks SET delivery_status=?,reviewed_at=?,review_note=? WHERE task_id=? RETURNING *', verdict, Date.now(), safeNote, id)
    })
  }

  /* ---------------- Phase 2: Help Request, Claim Wait & Auto-Wakeup ---------------- */

  function requestHelp({
    actor,
    roomId = 'main-group',
    requesterAgent,
    helperAgent,
    requesterTaskId = null,
    helperTaskId = null,
    claimId = null,
    reason,
    autoWake = true,
    wakeHelper = false,
  } = {}) {
    const reqAgent = requireAgent(requesterAgent || actor, 'requesterAgent')
    const helpAgent = requireAgent(helperAgent, 'helperAgent')
    const actorName = isText(actor) ? requireMember(actor.trim(), 'actor') : reqAgent
    const room = text(roomId, 'roomId')
    const reasonText = scrubSensitiveText(text(reason, 'reason'), 600)
    const { helpRequest, pendingWakeups } = atomic(() => {
      const cycle = wouldCreateAgentCycle(activeBlockingAgentEdges(), reqAgent, helpAgent)
      if (cycle) throw fail('COLLAB_CYCLE_DETECTED', 409, `circular wait detected: ${cycle.join(' -> ')}`, { cycle })
      const now = Date.now(), requestId = randomUUID()
      const row = get(
        `INSERT INTO collab_help_requests(request_id,room_id,requester_agent,helper_agent,requester_task_id,helper_task_id,claim_id,reason,auto_wake,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,'open',?,?) RETURNING *`,
        requestId, room, reqAgent, helpAgent, requesterTaskId || null, helperTaskId || null, claimId || null, reasonText, autoWake === false ? 0 : 1, now, now
      )
      const wakeups = wakeHelper ? [{
        kind: 'help_request_wakeup',
        requestId,
        roomId: room,
        sender: actorName,
        targetAgent: helpAgent,
        content: `[协助请求 ${requestId.slice(0, 8)}] ${reqAgent} 等待你的协助：${reasonText}`,
        idempotencyKey: `collab:help-req:${requestId}`,
      }] : []
      return { helpRequest: toHelpRequest(row), pendingWakeups: wakeups }
    })
    const wakeups = dispatchWakeups(pendingWakeups)
    return { helpRequest, wakeups }
  }

  function resolveHelp({ requestId, actor, status = 'resolved', resolution = '' } = {}) {
    const id = text(requestId, 'requestId')
    const actorName = requireMember(text(actor, 'actor'), 'actor')
    if (!['resolved', 'cancelled'].includes(status)) throw fail('VALIDATION_ERROR', 400, 'status must be resolved or cancelled')
    const safeResolution = scrubSensitiveText(resolution || (status === 'resolved' ? '已协助处理完成' : '已取消求助'), 800)
    const { helpRequest, pendingWakeups } = atomic(() => {
      const existing = get('SELECT * FROM collab_help_requests WHERE request_id=?', id)
      if (!existing) throw fail('HELP_NOT_FOUND', 404, 'help request not found')
      if (existing.status !== 'open') throw fail('HELP_FINALIZED', 409, `help request already ${existing.status}`)
      if (actorName !== existing.helper_agent && actorName !== existing.requester_agent && actorName !== 'keith') {
        throw fail('FORBIDDEN', 403, 'only helper, requester or keith can resolve this help request')
      }
      const now = Date.now()
      const updated = get(
        'UPDATE collab_help_requests SET status=?,resolution=?,resolved_by=?,updated_at=?,resolved_at=? WHERE request_id=? RETURNING *',
        status, safeResolution, actorName, now, now, id
      )
      const wakeups = status === 'resolved' && updated.auto_wake && actorName !== updated.requester_agent ? [{
        kind: 'help_resolved_wakeup',
        requestId: id,
        roomId: updated.room_id,
        sender: actorName,
        targetAgent: updated.requester_agent,
        content: `[阻塞已解除自动唤醒 ${id.slice(0, 8)}] ${actorName} 已回应你的协助请求：${safeResolution}。请恢复原任务。`,
        idempotencyKey: `collab:help-res:${id}`,
      }] : []
      return { helpRequest: toHelpRequest(updated), pendingWakeups: wakeups }
    })
    const wakeups = dispatchWakeups(pendingWakeups)
    return { helpRequest, wakeups }
  }

  function waitForClaim({ actor, claimId, waiterAgent, waiterTaskId = null, roomId = null, scope = [], reason = '', autoWake = true } = {}) {
    const id = text(claimId, 'claimId')
    const waiter = requireAgent(waiterAgent || actor, 'waiterAgent')
    const scopes = normalizeScope(scope)
    const safeReason = reason ? scrubSensitiveText(reason, 500) : null
    return atomic(() => {
      const claim = get("SELECT * FROM write_claims WHERE claim_id=? AND status='active'", id)
      if (!claim) throw fail('CLAIM_NOT_FOUND', 404, 'active write claim not found')
      const cycle = wouldCreateAgentCycle(activeBlockingAgentEdges(), waiter, claim.owner_agent)
      if (cycle) throw fail('COLLAB_CYCLE_DETECTED', 409, `circular wait detected: ${cycle.join(' -> ')}`, { cycle })
      const dup = get("SELECT * FROM collab_claim_waiters WHERE claim_id=? AND waiter_agent=? AND status='waiting'", id, waiter)
      if (dup) return { waiter: toClaimWaiter(dup), existing: true }
      const now = Date.now(), waitId = randomUUID()
      const row = get(
        `INSERT INTO collab_claim_waiters(wait_id,claim_id,project,owner_agent,waiter_agent,waiter_task_id,room_id,scope_json,reason,auto_wake,status,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,'waiting',?) RETURNING *`,
        waitId, id, claim.project, claim.owner_agent, waiter, waiterTaskId || null, roomId || claim.room_id || 'main-group', JSON.stringify(scopes), safeReason, autoWake === false ? 0 : 1, now
      )
      return { waiter: toClaimWaiter(row), existing: false }
    })
  }

  function setTaskCollabState({ taskId, collabState, actor = null, blockedReason = null, blockedOwner = null, unblockCondition = null } = {}) {
    const id = text(taskId, 'taskId')
    if (!TASK_COLLAB_STATES.includes(collabState)) throw fail('INVALID_COLLAB_STATE', 400, `collabState must be one of ${TASK_COLLAB_STATES.join(', ')}`)
    if (actor != null) requireMember(actor, 'actor')
    if (blockedReason != null && typeof blockedReason !== 'string') throw fail('VALIDATION_ERROR', 400, 'blockedReason must be a string')
    if (blockedOwner != null && typeof blockedOwner !== 'string') throw fail('VALIDATION_ERROR', 400, 'blockedOwner must be a string')
    if (unblockCondition != null && typeof unblockCondition !== 'string') throw fail('VALIDATION_ERROR', 400, 'unblockCondition must be a string')
    return atomic(() => {
      const task = get('SELECT * FROM tasks WHERE task_id=?', id)
      if (!task) throw fail('TASK_NOT_FOUND', 404, 'task not found')
      const updated = store.setTaskCollabState(id, collabState, {
        blockedReason: blockedReason == null ? null : scrubSensitiveText(blockedReason, 300),
        blockedOwner: blockedOwner == null ? null : scrubSensitiveText(blockedOwner, 120),
        unblockCondition: unblockCondition == null ? null : scrubSensitiveText(unblockCondition, 300),
        now: Date.now(),
      })
      return {
        ...updated,
        taskId: updated.task_id,
        targetAgent: updated.target_agent,
        roomId: updated.room_id,
        execStatus: updated.exec_status,
        collabState: updated.collab_state,
        blockedReason: updated.blocked_reason ?? null,
        blockedOwner: updated.blocked_owner ?? null,
        unblockCondition: updated.unblock_condition ?? null,
      }
    })
  }

  const findDependencyPath = (fromId, toId) => {
    const stack = [[fromId]]
    const seen = new Set([fromId])
    while (stack.length) {
      const pathIds = stack.pop()
      const current = pathIds[pathIds.length - 1]
      const rows = all('SELECT blocker_task_id FROM task_dependencies WHERE waiter_task_id=? ORDER BY blocker_task_id', current)
      for (const row of rows) {
        const next = row.blocker_task_id
        if (next === toId) return [...pathIds, next]
        if (seen.has(next)) continue
        seen.add(next)
        stack.push([...pathIds, next])
      }
    }
    return null
  }

  function addTaskDependency({ waiterTaskId, blockerTaskId, actor = null } = {}) {
    const waiterId = text(waiterTaskId, 'waiterTaskId'), blockerId = text(blockerTaskId, 'blockerTaskId')
    if (actor != null) requireMember(actor, 'actor')
    return atomic(() => {
      const waiter = get('SELECT * FROM tasks WHERE task_id=?', waiterId)
      if (!waiter) throw fail('TASK_NOT_FOUND', 404, 'waiter task not found')
      const blocker = get('SELECT * FROM tasks WHERE task_id=?', blockerId)
      if (!blocker) throw fail('TASK_NOT_FOUND', 404, 'blocker task not found')
      if (waiterId === blockerId) throw fail('DEPENDENCY_CYCLE', 409, 'a task cannot depend on itself', { cycle: [waiterId] })
      const cyclePath = findDependencyPath(blockerId, waiterId)
      if (cyclePath) {
        const cycle = [waiterId, ...cyclePath]
        throw fail('DEPENDENCY_CYCLE', 409, `dependency cycle detected: ${cycle.map((x) => x.slice(0, 8)).join(' -> ')}`, { cycle })
      }
      const existing = get('SELECT 1 AS ok FROM task_dependencies WHERE waiter_task_id=? AND blocker_task_id=?', waiterId, blockerId)
      let created = false
      if (!existing) {
        run('INSERT INTO task_dependencies(waiter_task_id,blocker_task_id) VALUES(?,?)', waiterId, blockerId)
        created = true
      }
      return { waiterTaskId: waiterId, blockerTaskId: blockerId, created }
    })
  }

  function onTaskCompleted(taskId, { now = Date.now() } = {}) {
    if (!isText(taskId)) return { resolvedHelps: [], wakeups: [], unblockedTasks: [] }
    const { resolvedHelps, pendingWakeups, unblockedTasks } = atomic(() => {
      const task = get('SELECT * FROM tasks WHERE task_id=?', taskId.trim())
      if (!task) return { resolvedHelps: [], pendingWakeups: [], unblockedTasks: [] }
      const taskDone = task.exec_status === 'completed' || CLOSED_DEPENDENCY_STATES.has(task.collab_state)
      if (!taskDone) return { resolvedHelps: [], pendingWakeups: [], unblockedTasks: [] }
      const openHelps = task.exec_status === 'completed'
        ? all("SELECT * FROM collab_help_requests WHERE helper_task_id=? AND status='open'", task.task_id)
        : []
      const resolved = []
      const wakeups = []
      const unblocked = []
      const summary = scrubSensitiveText(task.result_text || `关联前置任务 ${task.task_id.slice(0, 8)} 已完成`, 300)
      for (const h of openHelps) {
        const updated = get(
          "UPDATE collab_help_requests SET status='resolved',resolution=?,resolved_by=?,updated_at=?,resolved_at=? WHERE request_id=? RETURNING *",
          summary, task.target_agent, now, now, h.request_id
        )
        resolved.push(toHelpRequest(updated))
        if (updated.auto_wake) {
          wakeups.push({
            kind: 'dependency_completed_wakeup',
            requestId: updated.request_id,
            taskId: task.task_id,
            roomId: updated.room_id,
            sender: task.target_agent,
            targetAgent: updated.requester_agent,
            content: `[前置依赖完成自动唤醒] 关联任务 ${task.task_id.slice(0, 8)} 已完成（${summary}），阻塞已解除，请继续执行。`,
            idempotencyKey: `collab:dep-done:${task.task_id}:${updated.request_id}`,
          })
        }
      }
      const waiterLinks = all('SELECT DISTINCT waiter_task_id FROM task_dependencies WHERE blocker_task_id=? ORDER BY waiter_task_id', task.task_id)
      for (const link of waiterLinks) {
        const waiter = get('SELECT * FROM tasks WHERE task_id=?', link.waiter_task_id)
        if (!waiter || !['blocked', 'pending'].includes(waiter.collab_state)) continue
        const blockers = all('SELECT t.task_id,t.exec_status,t.collab_state FROM task_dependencies d JOIN tasks t ON t.task_id=d.blocker_task_id WHERE d.waiter_task_id=?', waiter.task_id)
        if (!blockers.length) continue
        const stillBlocked = blockers.some((b) => !(b.exec_status === 'completed' || CLOSED_DEPENDENCY_STATES.has(b.collab_state)))
        if (stillBlocked) continue
        store.setTaskCollabState(waiter.task_id, 'ready', { now })
        unblocked.push({ taskId: waiter.task_id, targetAgent: waiter.target_agent ?? null, roomId: waiter.room_id, collabState: 'ready' })
        if (waiter.target_agent) {
          wakeups.push({
            kind: 'dependency_completed_wakeup',
            taskId: waiter.task_id,
            completedTaskId: task.task_id,
            blockerTaskId: task.task_id,
            roomId: waiter.room_id,
            sender: task.target_agent,
            targetAgent: waiter.target_agent,
            content: `[依赖图自动解阻] 上游任务 ${task.task_id.slice(0, 8)} 已完成，下游任务 ${waiter.task_id.slice(0, 8)} 已从 blocked 转为 ready，请开始执行。`,
            idempotencyKey: `collab:dag-unblock:${waiter.task_id}:${task.task_id}`,
          })
        }
      }
      return { resolvedHelps: resolved, pendingWakeups: wakeups, unblockedTasks: unblocked }
    })
    const wakeups = dispatchWakeups(pendingWakeups)
    return { resolvedHelps, wakeups, unblockedTasks }
  }

  /* ---------------- Phase 2: Decision Center ---------------- */

  function submitDecision({
    actor,
    proposerAgent,
    roomId = 'main-group',
    taskId = null,
    issueId = null,
    category = 'general',
    title,
    context = '',
    options = [],
    recommendedOption = null,
    autoResumeAgent = null,
    decisionLevel = null,
    testGate = null,
  } = {}) {
    const proposer = requireMember(proposerAgent || actor, 'proposerAgent')
    const room = text(roomId, 'roomId')
    const safeTitle = scrubSensitiveText(text(title, 'title'), 200)
    const safeContext = context ? scrubSensitiveText(context, 1000) : null
    const categoryText = String(category || 'general').trim()
    const floorLevel = categoryFloorLevel(categoryText)
    const requestedLevel = requireDecisionLevel(decisionLevel)
    const effectiveLevel = requestedLevel ?? 'L3'
    if (LEVEL_RANK[effectiveLevel] < LEVEL_RANK[floorLevel]) {
      throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `category ${categoryText} requires decision level ${floorLevel}; cannot downgrade to ${effectiveLevel}`)
    }
    const gate = normalizeTestGate(testGate)
    if (!Array.isArray(options) || options.length < 1) throw fail('VALIDATION_ERROR', 400, 'options must be a non-empty array')
    const normOptions = options.map((opt, idx) => {
      if (typeof opt === 'string') return { id: `opt-${idx + 1}`, label: scrubSensitiveText(opt, 120), summary: '' }
      if (!opt || typeof opt !== 'object') throw fail('VALIDATION_ERROR', 400, 'each option must be a string or object')
      const oid = isText(opt.id) ? opt.id.trim() : `opt-${idx + 1}`
      const label = scrubSensitiveText(isText(opt.label) ? opt.label.trim() : oid, 120)
      return { id: oid, label, summary: scrubSensitiveText(opt.summary || '', 300), recommended: Boolean(opt.recommended) }
    })
    const rec = isText(recommendedOption) ? recommendedOption.trim() : (normOptions.find((o) => o.recommended)?.id || normOptions[0].id)
    const resume = autoResumeAgent ? requireAgent(autoResumeAgent, 'autoResumeAgent') : (COLLAB_AGENTS.includes(proposer) ? proposer : null)
    return atomic(() => {
      const now = Date.now(), id = randomUUID()
      const row = get(
        `INSERT INTO collab_decisions(decision_id,room_id,proposer_agent,task_id,issue_id,category,title,context,options_json,recommended_option,auto_resume_agent,status,decision_level,test_gate_json,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?) RETURNING *`,
        id, room, proposer, taskId || null, issueId || null, categoryText, safeTitle, safeContext,
        JSON.stringify(normOptions), rec, resume, effectiveLevel, JSON.stringify(gate), now, now
      )
      return toDecision(row)
    })
  }

  function decideDecision({ decisionId, actor, chosenOption, note = '', wakeAgent = true, decisionLevel = null, testGate = null, enforce = null } = {}) {
    const id = text(decisionId, 'decisionId')
    const actorName = requireMember(text(actor, 'actor'), 'actor')
    const chosen = text(chosenOption, 'chosenOption')
    const requestedLevel = requireDecisionLevel(decisionLevel)
    const safeNote = note ? scrubSensitiveText(note, 600) : null
    const { decision, pendingWakeups } = atomic(() => {
      const existing = get('SELECT * FROM collab_decisions WHERE decision_id=?', id)
      if (!existing) throw fail('DECISION_NOT_FOUND', 404, 'decision not found')
      if (existing.status !== 'pending') throw fail('DECISION_FINALIZED', 409, `decision already ${existing.status}`)
      const storedLevel = DECISION_LEVELS.includes(existing.decision_level) ? existing.decision_level : 'L3'
      const floorLevel = categoryFloorLevel(existing.category)
      const requiredLevel = LEVEL_RANK[storedLevel] >= LEVEL_RANK[floorLevel] ? storedLevel : floorLevel
      const actorLevel = actorDecisionLevel(actorName)
      const effectiveLevel = requestedLevel ?? requiredLevel
      if (LEVEL_RANK[effectiveLevel] < LEVEL_RANK[requiredLevel]) {
        throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `cannot downgrade decision ${id} (${requiredLevel}) to ${effectiveLevel}`)
      }
      if (requestedLevel != null && LEVEL_RANK[requestedLevel] > LEVEL_RANK[actorLevel]) {
        throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `actor ${actorName} (${actorLevel}) cannot decide at level ${requestedLevel}`)
      }
      if (effectiveLevel === 'L3' && actorName !== 'keith') throw fail('FORBIDDEN', 403, 'only keith can decide L3 collaboration decisions')
      if (LEVEL_RANK[actorLevel] < LEVEL_RANK[effectiveLevel]) {
        throw fail('PRIVILEGE_ESCALATION_DENIED', 403, `actor ${actorName} (${actorLevel}) cannot decide decisions at level ${effectiveLevel}`)
      }
      const chosenGate = testGate !== undefined && testGate !== null
        ? normalizeTestGate(testGate)
        : normalizeTestGate(parseJson(existing.test_gate_json, []))
      const requiresGate = categoryRequiresTestGate(existing.category) || enforce === true
      if (requiresGate && !chosenGate.length) {
        throw fail('TEST_GATE_REQUIRED', 409, `decision ${id} requires an automated test gate before it can take effect`)
      }
      const nextStatus = (requiresGate || chosenGate.length > 0) ? 'enforced' : 'decided'
      const opts = parseJson(existing.options_json, [])
      const matched = opts.find((o) => o.id === chosen || o.label === chosen)
      if (!matched) throw fail('INVALID_OPTION', 400, `unknown option: ${chosen}`)
      const now = Date.now()
      const updated = get(
        'UPDATE collab_decisions SET status=?,chosen_option=?,decision_note=?,decided_by=?,decision_level=?,test_gate_json=?,updated_at=?,decided_at=? WHERE decision_id=? RETURNING *',
        nextStatus, matched.id, safeNote, actorName, effectiveLevel, JSON.stringify(chosenGate), now, now, id
      )
      const wakeups = wakeAgent !== false && updated.auto_resume_agent ? [{
        kind: 'decision_decided_wakeup',
        decisionId: id,
        roomId: updated.room_id,
        sender: 'keith',
        targetAgent: updated.auto_resume_agent,
        content: `[老大拍板决策] 「${updated.title}」已选定方案：${matched.label}（${matched.id}）${safeNote ? `，备注：${safeNote}` : ''}。请按此继续推进。`,
        idempotencyKey: `collab:decision:${id}`,
      }] : []
      if (updated.status === 'enforced' && ['L2','L3'].includes(updated.decision_level))
        store.saveMemoryCandidate({ sourceType:'decision_enforced',sourceId:id,topicKey:'decision-'+id,
          roomId:updated.room_id,taskId:updated.task_id,kind:'决定',title:updated.title,
          body:scrubSensitiveText('选择 '+matched.label+' '+(safeNote || updated.context || '')),createdBy:actorName })
      return { decision: toDecision(updated), pendingWakeups: wakeups }
    })
    const wakeups = dispatchWakeups(pendingWakeups)
    return { decision, wakeups }
  }

  /* ---------------- Phase 2: Broadcast Receipts ---------------- */

  function ackBroadcast({ actor, agent, msgId, roomId = null, status = 'acked', note = '' } = {}) {
    const target = requireAgent(agent || actor, 'agent')
    const mid = Number(msgId)
    if (!Number.isSafeInteger(mid) || mid <= 0) throw fail('VALIDATION_ERROR', 400, 'msgId must be a positive integer')
    if (!['acked', 'failed'].includes(status)) throw fail('VALIDATION_ERROR', 400, 'status must be acked or failed')
    const safeNote = note ? scrubSensitiveText(note, 400) : null
    return atomic(() => {
      const msg = get('SELECT msg_id, room_id FROM messages WHERE msg_id=?', mid)
      if (!msg) throw fail('MESSAGE_NOT_FOUND', 404, `message #${mid} not found`)
      const rid = roomId || msg.room_id
      const now = Date.now()
      run(
        `INSERT INTO collab_broadcast_acks(msg_id,room_id,agent,status,note,acked_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(msg_id,agent) DO UPDATE SET status=excluded.status,note=excluded.note,acked_at=excluded.acked_at`,
        mid, rid, target, status, safeNote, now
      )
      return { msgId: mid, roomId: rid, agent: target, status, note: safeNote, ackedAt: now }
    })
  }

  /* ---------------- Phase 2: Collaboration Issue Feedback Center (ISSUE-010) ---------------- */

  function listIssues({ status = null, module = null } = {}) {
    let items = loadIssuesWithReports()
    if (status) items = items.filter((i) => i.status === status)
    if (module) items = items.filter((i) => i.module.toLowerCase() === String(module).trim().toLowerCase())
    return items
  }

  function reportIssue({
    actor,
    reporterAgent,
    category = 'workflow',
    module,
    priority = 'P1',
    title,
    phenomenon,
    reproEvidence = '',
    impactScope = '',
    blockedMs = 0,
    taskId = null,
    roomId = null,
    msgId = null,
    commitRef = null,
    appendToIssueId = null,
  } = {}) {
    const reporter = requireMember(reporterAgent || actor, 'reporterAgent')
    const cat = String(category || 'workflow').trim()
    if (!ISSUE_CATEGORIES.has(cat)) throw fail('VALIDATION_ERROR', 400, 'category must be bug, workflow, feature or env')
    const prio = String(priority || 'P1').trim().toUpperCase()
    if (!ISSUE_PRIORITIES.has(prio)) throw fail('VALIDATION_ERROR', 400, 'priority must be P0, P1, P2 or P3')
    const mod = scrubSensitiveText(text(module, 'module'), 120)
    const safeTitle = scrubSensitiveText(text(title, 'title'), 200)
    const safePhenom = scrubSensitiveText(text(phenomenon, 'phenomenon'), 1000)
    const safeEvidence = reproEvidence ? scrubSensitiveText(reproEvidence, 1200) : null
    const safeScope = impactScope ? scrubSensitiveText(impactScope, 200) : null
    const safeBlocked = Number.isFinite(Number(blockedMs)) && Number(blockedMs) > 0 ? Math.floor(Number(blockedMs)) : 0
    const tokens = tokenizeIssue(mod, safeTitle, safePhenom)

    return atomic(() => {
      const now = Date.now()
      const existingAll = loadIssuesWithReports()
      if (isText(appendToIssueId)) {
        const targetId = appendToIssueId.trim()
        const target = get('SELECT * FROM collab_issues WHERE issue_id=?', targetId)
        if (!target) throw fail('ISSUE_NOT_FOUND', 404, `issue not found: ${targetId}`)
        if (target.status === 'merged') throw fail('ISSUE_MERGED', 409, `issue ${targetId} was merged into ${target.merged_into}`)
        const reportId = randomUUID()
        run(
          `INSERT INTO collab_issue_reports(report_id,issue_id,original_issue_id,reporter_agent,phenomenon,repro_evidence,impact_scope,blocked_ms,task_id,room_id,msg_id,commit_ref,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          reportId, targetId, targetId, reporter, safePhenom, safeEvidence, safeScope, safeBlocked, taskId || null, roomId || null, msgId ?? null, commitRef || null, now
        )
        const mergedTokens = [...new Set([...parseJson(target.fingerprint_json, []), ...tokens])].sort().slice(0, 64)
        const reopen = target.status === 'closed'
        run(
          `UPDATE collab_issues SET occurrence_count=occurrence_count+1, blocked_duration_ms=blocked_duration_ms+?, fingerprint_json=?,
           status=CASE WHEN status='closed' THEN 'open' ELSE status END,
           reopened_count=reopened_count+?, closed_at=CASE WHEN status='closed' THEN NULL ELSE closed_at END, updated_at=?
           WHERE issue_id=?`,
          safeBlocked, JSON.stringify(mergedTokens), reopen ? 1 : 0, now, targetId
        )
        run('INSERT INTO collab_issue_events(issue_id,action,actor,detail_json,created_at) VALUES(?,?,?,?,?)',
          targetId, reopen ? 'reopened_by_report' : 'report_appended', reporter, JSON.stringify({ reportId, blockedMs: safeBlocked }), now)
        const updated = loadIssuesWithReports().find((i) => i.issueId === targetId)
        return { issue: updated, appended: true, similarIssues: updated.similarIssues }
      }

      // Never blindly auto-merge on text similarity; create a distinct issue and return similarity hints.
      const similarIssues = findSimilarIssues(existingAll, { module: mod, tokens })
      const seqRow = get('SELECT COALESCE(MAX(seq_no), 0) AS m FROM collab_issues')
      const seqNo = Number(seqRow?.m || 0) + 1
      const issueId = `CF-${String(seqNo).padStart(3, '0')}`
      const reportId = randomUUID()
      run(
        `INSERT INTO collab_issues(issue_id,seq_no,category,module,priority,title,fingerprint_json,status,linked_task_id,linked_room_id,occurrence_count,blocked_duration_ms,reopened_count,created_by,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,'open',?,?,1,?,0,?,?,?)`,
        issueId, seqNo, cat, mod, prio, safeTitle, JSON.stringify(tokens), taskId || null, roomId || null, safeBlocked, reporter, now, now
      )
      run(
        `INSERT INTO collab_issue_reports(report_id,issue_id,original_issue_id,reporter_agent,phenomenon,repro_evidence,impact_scope,blocked_ms,task_id,room_id,msg_id,commit_ref,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        reportId, issueId, issueId, reporter, safePhenom, safeEvidence, safeScope, safeBlocked, taskId || null, roomId || null, msgId ?? null, commitRef || null, now
      )
      run('INSERT INTO collab_issue_events(issue_id,action,actor,detail_json,created_at) VALUES(?,?,?,?,?)',
        issueId, 'created', reporter, JSON.stringify({ reportId, similarCount: similarIssues.length }), now)
      const created = loadIssuesWithReports().find((i) => i.issueId === issueId)
      return { issue: created, appended: false, similarIssues }
    })
  }

  function manageIssue({
    actor,
    issueId,
    action = 'update',
    status,
    assigneeAgent,
    priority,
    linkedTaskId,
    linkedRoomId,
    resolution,
    targetIssueId,
    note = '',
  } = {}) {
    const id = text(issueId, 'issueId')
    const actorName = requireMember(text(actor, 'actor'), 'actor')
    const safeNote = note ? scrubSensitiveText(note, 500) : null

    if (action === 'merge') {
      const targetId = text(targetIssueId, 'targetIssueId')
      if (id === targetId) throw fail('VALIDATION_ERROR', 400, 'cannot merge an issue into itself')
      return atomic(() => {
        const src = get('SELECT * FROM collab_issues WHERE issue_id=?', id)
        const dst = get('SELECT * FROM collab_issues WHERE issue_id=?', targetId)
        if (!src || !dst) throw fail('ISSUE_NOT_FOUND', 404, 'source or target issue not found')
        if (src.status === 'merged') throw fail('ISSUE_MERGED', 409, `source issue ${id} is already merged`)
        if (dst.status === 'merged') throw fail('ISSUE_MERGED', 409, `target issue ${targetId} is merged into ${dst.merged_into}`)
        const now = Date.now()
        // Move every individual report row to targetIssueId, preserving original_issue_id & reporter evidence.
        run('UPDATE collab_issue_reports SET issue_id=? WHERE issue_id=?', targetId, id)
        const mergedTokens = [...new Set([...parseJson(dst.fingerprint_json, []), ...parseJson(src.fingerprint_json, [])])].sort().slice(0, 64)
        run(
          `UPDATE collab_issues SET occurrence_count=occurrence_count+?, blocked_duration_ms=blocked_duration_ms+?,
           fingerprint_json=?, linked_task_id=coalesce(linked_task_id, ?), updated_at=? WHERE issue_id=?`,
          Number(src.occurrence_count) || 1, Number(src.blocked_duration_ms) || 0, JSON.stringify(mergedTokens), src.linked_task_id, now, targetId
        )
        run("UPDATE collab_issues SET status='merged', merged_into=?, resolution=?, updated_at=? WHERE issue_id=?",
          targetId, safeNote || `已人工确认合并至 ${targetId}`, now, id)
        run('INSERT INTO collab_issue_events(issue_id,action,actor,detail_json,created_at) VALUES(?,?,?,?,?)',
          targetId, 'merged_from', actorName, JSON.stringify({ sourceIssueId: id, note: safeNote }), now)
        run('INSERT INTO collab_issue_events(issue_id,action,actor,detail_json,created_at) VALUES(?,?,?,?,?)',
          id, 'merged_into', actorName, JSON.stringify({ targetIssueId: targetId, note: safeNote }), now)
        const allItems = loadIssuesWithReports()
        return {
          action: 'merge',
          sourceIssue: allItems.find((i) => i.issueId === id),
          targetIssue: allItems.find((i) => i.issueId === targetId),
        }
      })
    }

    if (action !== 'update' && action !== 'reopen') throw fail('VALIDATION_ERROR', 400, 'action must be update, reopen or merge')
    const { issue, notifyReporters, pendingWakeups } = atomic(() => {
      const row = get('SELECT * FROM collab_issues WHERE issue_id=?', id)
      if (!row) throw fail('ISSUE_NOT_FOUND', 404, `issue not found: ${id}`)
      if (row.status === 'merged') throw fail('ISSUE_MERGED', 409, `issue ${id} was merged into ${row.merged_into}`)
      const now = Date.now()
      const nextStatus = action === 'reopen' ? 'open' : (status === undefined ? row.status : String(status).trim())
      if (!ISSUE_STATUSES.has(nextStatus)) throw fail('VALIDATION_ERROR', 400, 'invalid issue status')
      const nextAssignee = assigneeAgent === undefined ? row.assignee_agent : (assigneeAgent === null || assigneeAgent === '' ? null : requireAgent(assigneeAgent, 'assigneeAgent'))
      const nextPriority = priority === undefined ? row.priority : String(priority).trim().toUpperCase()
      if (!ISSUE_PRIORITIES.has(nextPriority)) throw fail('VALIDATION_ERROR', 400, 'invalid priority')
      const nextTask = linkedTaskId === undefined ? row.linked_task_id : (linkedTaskId || null)
      const nextRoom = linkedRoomId === undefined ? row.linked_room_id : (linkedRoomId || null)
      const nextResolution = resolution === undefined ? row.resolution : (resolution ? scrubSensitiveText(resolution, 800) : null)
      const isReopen = row.status === 'closed' && nextStatus !== 'closed'
      const closedAt = nextStatus === 'closed' ? (row.closed_at || now) : null

      run(
        `UPDATE collab_issues SET status=?, assignee_agent=?, priority=?, linked_task_id=?, linked_room_id=?,
         resolution=?, reopened_count=reopened_count+?, closed_at=?, updated_at=? WHERE issue_id=?`,
        nextStatus, nextAssignee, nextPriority, nextTask, nextRoom, nextResolution, isReopen ? 1 : 0, closedAt, now, id
      )
      run('INSERT INTO collab_issue_events(issue_id,action,actor,detail_json,created_at) VALUES(?,?,?,?,?)',
        id, isReopen ? 'reopened' : 'updated', actorName,
        JSON.stringify({ fromStatus: row.status, toStatus: nextStatus, assigneeAgent: nextAssignee, linkedTaskId: nextTask, note: safeNote }), now)

      const updated = loadIssuesWithReports().find((i) => i.issueId === id)
      const reportersToNotify = nextStatus === 'pending_verify'
        ? updated.reporters.filter((r) => r !== actorName && COLLAB_AGENTS.includes(r))
        : []
      const wakeups = (nextStatus === 'pending_verify' && updated.linkedRoomId)
        ? reportersToNotify.map((rep) => ({
            kind: 'issue_verify_wakeup',
            issueId: id,
            roomId: updated.linkedRoomId,
            sender: actorName,
            targetAgent: rep,
            content: `[协作问题待复验 ${id}] 「${updated.title}」已由 ${actorName} 处理完成${nextResolution ? `（${nextResolution}）` : ''}，请复验并确认关闭。`,
            idempotencyKey: `collab:issue-verify:${id}:${rep}:${now}`,
          }))
        : []
      if (nextStatus === 'closed' && row.status !== 'closed')
        store.saveMemoryCandidate({ sourceType:'issue_closed',sourceId:id,topicKey:'issue-'+id,
          roomId:nextRoom,taskId:nextTask,kind:'坑',title:updated.title,
          body:nextResolution || safeNote || updated.title,createdBy:actorName })
      return { issue: updated, notifyReporters: reportersToNotify, pendingWakeups: wakeups }
    })
    const wakeups = dispatchWakeups(pendingWakeups)
    return { action: action === 'reopen' ? 'reopen' : 'update', issue, notifyReporters, wakeups }
  }

  /* ---------------- Phase 3: Capability Profiles, Smart Recommendation & Takeover ---------------- */

  function updateAgentProfile({ actor, agent, skills, strengths, maxConcurrency } = {}) {
    const target = requireAgent(agent || actor, 'agent')
    const normSkills = normalizeScope(skills).map((s) => s.toLowerCase())
    const safeStrengths = strengths == null ? null : scrubSensitiveText(strengths, 300)
    const maxC = maxConcurrency == null ? 2 : Number(maxConcurrency)
    if (!Number.isInteger(maxC) || maxC < 1 || maxC > 8) throw fail('VALIDATION_ERROR', 400, 'maxConcurrency must be an integer between 1 and 8')
    return atomic(() => {
      const now = Date.now()
      run(
        `INSERT INTO collab_agent_profiles(agent,skills_json,strengths,max_concurrency,updated_at) VALUES(?,?,?,?,?)
         ON CONFLICT(agent) DO UPDATE SET skills_json=excluded.skills_json,strengths=coalesce(excluded.strengths,collab_agent_profiles.strengths),
         max_concurrency=excluded.max_concurrency,updated_at=excluded.updated_at`,
        target, JSON.stringify(normSkills), safeStrengths, maxC, now
      )
      return getMergedProfiles(store).find((p) => p.agent === target)
    })
  }

  function recommendAssignee({ project = '', tags = [], prompt = '', excludeAgents = [], now = Date.now() } = {}) {
    const overview = getOverview({ now })
    const recommendations = scoreAgentRecommendations({
      profiles: overview.agentProfiles,
      agents: overview.agents,
      writeClaims: overview.writeClaims,
      metrics: overview.metrics,
      project,
      tags: Array.isArray(tags) ? tags : (typeof tags === 'string' && tags ? tags.split(',').map((s) => s.trim()).filter(Boolean) : []),
      prompt,
      excludeAgents: Array.isArray(excludeAgents) ? excludeAgents : [],
    })
    return { ok: true, generatedAt: overview.generatedAt, project: project || null, recommendations }
  }

  function takeoverTask({
    actor,
    taskId = null,
    claimId = null,
    toAgent,
    roomId = null,
    worktreePath = null,
    branch = null,
    note = '',
    wakeAgent = true,
    now = Date.now(),
  } = {}) {
    const actorName = requireMember(text(actor, 'actor'), 'actor')
    const target = requireAgent(toAgent, 'toAgent')
    if (!isText(taskId) && !isText(claimId)) throw fail('VALIDATION_ERROR', 400, 'taskId or claimId is required')
    const safeNote = scrubSensitiveText(note || '超时/失联受控接管', 600)
    const { handoverSummary, claim, pendingWakeups } = atomic(() => {
      const at = Number.isFinite(now) ? now : Date.now()
      const taskRow = isText(taskId) ? get('SELECT t.*,r.title AS room_title FROM tasks t LEFT JOIN rooms r ON r.room_id=t.room_id WHERE t.task_id=?', taskId.trim()) : null
      if (isText(taskId) && !taskRow) throw fail('TASK_NOT_FOUND', 404, 'task not found')
      const claimRow = isText(claimId)
        ? get("SELECT * FROM write_claims WHERE claim_id=? AND status='active'", claimId.trim())
        : (taskRow ? get("SELECT * FROM write_claims WHERE task_id=? AND status='active' ORDER BY claimed_at LIMIT 1", taskRow.task_id) : null)
      if (isText(claimId) && !claimRow) throw fail('CLAIM_NOT_FOUND', 404, 'active write claim not found')

      const fromAgent = taskRow?.target_agent || claimRow?.owner_agent
      if (fromAgent === target) throw fail('VALIDATION_ERROR', 400, 'toAgent must differ from current owner')

      const cap = fromAgent ? get('SELECT last_heartbeat_at FROM agent_capabilities WHERE agent=?', fromAgent) : null
      const agentStale = !cap || (at - Number(cap.last_heartbeat_at || 0) > staleMs)
      const claimStale = claimRow ? stale(claimRow, at) : false
      if (actorName !== 'keith' && !agentStale && !claimStale) {
        throw fail('FORBIDDEN', 403, 'only keith can take over from an online non-stale agent')
      }

      const projectedTask = taskRow ? {
        taskId: taskRow.task_id, roomId: taskRow.room_id, roomTitle: taskRow.room_title || taskRow.room_id,
        targetAgent: taskRow.target_agent, prompt: taskRow.prompt, stage: taskRow.exec_status,
        deliveryCommit: taskRow.delivery_commit, deliverySummary: taskRow.delivery_summary,
        lastError: taskRow.last_error, worktreePath: taskRow.worktree_path, blockers: [],
      } : null
      const projectedClaim = claimRow ? toClaim(claimRow, at) : null
      const helps = all('SELECT * FROM collab_help_requests ORDER BY created_at DESC').map(toHelpRequest)
      const summary = buildHandoverSummary({ store, task: projectedTask, claim: projectedClaim, helpRequests: helps, now: at })

      let updatedClaim = null
      if (claimRow) {
        // Preserve original worktree path as read-only reference in audit trail; never destroy uncommitted work.
        const nextWorktree = isText(worktreePath) ? normalizePath(worktreePath, 'worktreePath') : claimRow.worktree_path
        const nextBranch = branch !== null && branch !== undefined ? branchValue(branch) : claimRow.branch
        const updatedRow = get(
          'UPDATE write_claims SET owner_agent=?, worktree_path=?, branch=?, note=?, heartbeat_at=? WHERE claim_id=? RETURNING *',
          target, nextWorktree, nextBranch, safeNote, at, claimRow.claim_id
        )
        addEvent(claimRow.claim_id, 'takeover', actorName, claimRow.owner_agent, target, {
          project: claimRow.project,
          previousWorktreePath: claimRow.worktree_path,
          previousBranch: claimRow.branch,
          nextWorktreePath: nextWorktree,
          nextBranch,
          note: safeNote,
        }, at)
        updatedClaim = toClaim(updatedRow, at)
      }

      const targetRoom = roomId || taskRow?.room_id || claimRow?.room_id || 'main-group'
      const wakeups = wakeAgent !== false ? [{
        kind: 'collab_takeover_wakeup',
        taskId: taskRow?.task_id || null,
        claimId: claimRow?.claim_id || null,
        roomId: targetRoom,
        sender: actorName,
        targetAgent: target,
        content: `[受控接管通知] 由 ${actorName} 移交自 ${fromAgent}（原因：${safeNote}）。原工作树只读现场：${summary.worktreePath || '无'}，分支：${summary.branch || '无'}，任务摘要：${summary.prompt || summary.project || '见交接包'}。请接手继续推进。`,
        idempotencyKey: `collab:takeover:${taskRow?.task_id || claimRow?.claim_id}:${target}:${at}`,
      }] : []
      return { handoverSummary: summary, claim: updatedClaim, pendingWakeups: wakeups }
    })
    const wakeups = dispatchWakeups(pendingWakeups)
    return { ok: true, toAgent: target, handoverSummary, claim, wakeups }
  }

  function interveneTask({ taskId, action, actor, targetAgent, note, reason, commit } = {}, auth = null) {
    const task = get('SELECT * FROM tasks WHERE task_id=?',text(taskId,'taskId'))
    if (!task) throw fail('TASK_NOT_FOUND',404,'task not found')
    const admin = !auth?.legacy && (actor === 'keith' || (auth?.agentId === actor && auth.scopes?.includes('control:admin')))
    const campaign = task.campaign_id && store.getCampaign(task.campaign_id)
    if (!admin && (action === 'approve_release' || ![task.origin_agent,task.reviewer_agent,campaign?.coordinatorAgent].includes(actor)))
      throw fail('FORBIDDEN',403,'无干预权限')
    const message = scrubSensitiveText(note || reason || '',500)
    const key = 'intervene:'+taskId+':'+action+':'+randomUUID()
    let target = task.target_agent
    const receipt = (msgId,wake) => ({ ok:true,action,taskId,commandReceipt:{ msgId,targetAgent:target,wake } })
    const send = (content, idempotencyKey = key) => {
      if (!onWakeup) throw fail('COMMAND_DISPATCH_UNAVAILABLE',503,'无可用派单服务')
      const result = onWakeup({ kind:action,roomId:task.room_id,taskId,sender:actor,targetAgent:target,
        content:'@'+target+' '+content+' '+taskId+' '+message,idempotencyKey })
      if (!result?.msgId || result.dispatched === false) throw fail('COMMAND_NOT_DISPATCHED',409,'未发送')
      return receipt(result.msgId,result.wakeups?.includes(target) ?? true)
    }
    switch (action) {
      case 'nudge': return send('请反馈任务进度')
      case 'changes_requested':
        return atomic(() => {
          store.setTaskCollabState(taskId,'changes_requested')
          run("UPDATE tasks SET delivery_status='changes_requested',review_note=? WHERE task_id=?",message,taskId)
          progress(task,'changes_requested')
          return send('退回修改')
        })
      case 'approve_release': {
        const hash = commit || task.delivery_commit
        if (!task.delivery_commit || hash?.toLowerCase() !== task.delivery_commit.toLowerCase())
          throw fail('GATE_COMMIT_MISMATCH',409,'需绑定当前交付提交')
        target = campaign?.coordinatorAgent || task.origin_agent
        if (target === 'keith') target = task.reviewer_agent || task.target_agent
        return atomic(() => {
          recordGateVerdict({ taskId,commit:hash,stage:'final_approval',verdict:'passed',actor,note:message },auth)
          return send('已批准合入上线 '+hash,'release:'+taskId+':'+hash)
        })
      }
      case 'cancel': {
        if (!router || !postRoomMessage) throw fail('COMMAND_DISPATCH_UNAVAILABLE',503,'未接入取消服务')
        if (['completed','failed','cancelled'].includes(task.exec_status)) throw fail('TERMINAL_TASK',409,'任务已结束')
        const posted = announce(task,actor,key,'[取消任务] '+taskId+' '+message)
        router.cancelTask({ taskId,sender:actor,reason:message })
        if (store.getTask(taskId).exec_status === 'queued' && !task.executor_request_json)
          store.recordEvent(taskId,'cancelled',{ pid:process.pid,timestamp:Date.now() })
        return receipt(posted.msgId,false)
      }
      case 'reassign': {
        target = requireAgent(targetAgent,'targetAgent')
        if (task.exec_status !== 'queued' || task.current_attempt_id || task.executor_request_json)
          throw fail('TASK_BUSY',409,'请先确认原执行者已停止')
        if (!postRoomMessage || !onReassign) throw fail('COMMAND_DISPATCH_UNAVAILABLE',503,'未接入调度器')
        const posted = atomic(() => {
          takeoverTask({ actor,taskId,toAgent:target,note:message,wakeAgent:false })
          run('UPDATE tasks SET target_agent=?,target_session_id=NULL,session_key=NULL,model=NULL,updated_at=? WHERE task_id=?',
            target,Date.now(),taskId)
          run("UPDATE write_claims SET owner_agent=? WHERE task_id=? AND owner_agent=? AND status='active'",target,taskId,task.target_agent)
          return announce(task,actor,key,'[任务接力] '+taskId+' → '+target+' '+message)
        })
        onReassign(target)
        emitEvent('task.changed',{ taskId,action,targetAgent:target,roomId:task.room_id })
        return receipt(posted.msgId,true)
      }
      default: throw fail('INVALID_INTERVENTION',400,'未知干预动作')
    }
  }

  function dependencyCycles() {
    const graph = new Map(), nodes = new Set()
    for (const row of all('SELECT waiter_task_id,blocker_task_id FROM task_dependencies ORDER BY waiter_task_id,blocker_task_id')) {
      if (!graph.has(row.waiter_task_id)) graph.set(row.waiter_task_id, [])
      graph.get(row.waiter_task_id).push(row.blocker_task_id)
      nodes.add(row.waiter_task_id); nodes.add(row.blocker_task_id)
    }
    let index = 0
    const indices = new Map(), low = new Map(), stack = [], onStack = new Set(), components = []
    const visit = (node) => {
      indices.set(node, index); low.set(node, index); index++; stack.push(node); onStack.add(node)
      for (const next of graph.get(node) || []) {
        if (!indices.has(next)) { visit(next); low.set(node, Math.min(low.get(node), low.get(next))) }
        else if (onStack.has(next)) low.set(node, Math.min(low.get(node), indices.get(next)))
      }
      if (low.get(node) === indices.get(node)) {
        const component = []
        let item
        do { item = stack.pop(); onStack.delete(item); component.push(item) } while (item !== node)
        if (component.length > 1 || (graph.get(node) || []).includes(node)) components.push(component.sort())
      }
    }
    for (const node of [...nodes].sort()) if (!indices.has(node)) visit(node)
    return components.sort((a, b) => a.join('\u0000').localeCompare(b.join('\u0000')))
  }

  function getOverview({ now = Date.now(), roomId = null } = {}) {
    const at = Number.isFinite(now) ? now : Date.now()
    if (roomId != null && !isText(roomId)) throw fail('VALIDATION_ERROR', 400, 'roomId must be a non-empty string')
    const roomFilter = roomId == null ? null : String(roomId).trim()
    const allRawTasks = all('SELECT t.*,r.title AS room_title FROM tasks t LEFT JOIN rooms r ON r.room_id=t.room_id ORDER BY t.created_at DESC,t.task_id DESC')
    const rawTasks = roomFilter ? allRawTasks.filter((t) => t.room_id === roomFilter) : allRawTasks
    const deps = all('SELECT waiter_task_id,blocker_task_id FROM task_dependencies ORDER BY waiter_task_id,blocker_task_id')
    const blockersByTask = new Map(), statusById = new Map()
    for (const task of rawTasks) statusById.set(task.task_id, task.exec_status)
    for (const dep of deps) {
      if (!blockersByTask.has(dep.waiter_task_id)) blockersByTask.set(dep.waiter_task_id, [])
      blockersByTask.get(dep.waiter_task_id).push(dep.blocker_task_id)
    }
    const activeSlotTaskIds = new Set(all('SELECT task_id FROM execution_slots').map((s) => s.task_id).filter(Boolean))
    const stageOf = (task, blockers) => {
      const delivery = task.delivery_status || 'none', exec = task.exec_status
      if (delivery === 'pending_review') return 'pending_review'
      if (delivery === 'changes_requested') return 'changes_requested'
      if (delivery === 'approved') return 'completed'
      if (exec === 'completed') return 'completed'
      if (['failed', 'cancelled', 'cancel_requested'].includes(exec)) return 'cancelled'
      if (exec === 'running') return 'running'
      if (exec === 'unknown') return (task.last_error_code === 'LEASE_LOST' && !activeSlotTaskIds.has(task.task_id)) ? 'cancelled' : 'waiting'
      if (exec === 'queued') return blockers.some((id) => statusById.get(id) !== 'completed') ? 'blocked' : 'dispatched'
      if (['claimed', 'delivered', 'accepted'].includes(exec)) return 'accepted'
      return 'waiting'
    }
    const contextByTask = new Map()
    if (typeof store.getTaskContext === 'function') {
      for (const t of rawTasks) {
        const ctx = store.getTaskContext(t.task_id)
        if (ctx) contextByTask.set(t.task_id, ctx)
      }
    }
    const reviewGates = typeof store.listReviewGates === 'function'
      ? all('SELECT * FROM review_gates ORDER BY updated_at DESC, gate_id ASC')
      : []
    const gatesByTask = new Map()
    for (const g of reviewGates) {
      if (!gatesByTask.has(g.task_id)) gatesByTask.set(g.task_id, [])
      gatesByTask.get(g.task_id).push(g)
    }
    const promptTitle = (prompt) => {
      const cleaned = String(prompt || '')
        .replace(/^\s*(?:【[^】]*】\s*)+/, '')
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*#{1,6}\s*/, '').trim())
        .find(Boolean) || ''
      return cleaned.slice(0, 60)
    }
    const compactContext = (ctx) => (ctx ? {
      memoryHints: ctx.memoryHints ?? [], skillHints: ctx.skillHints ?? [],
      goal: ctx.goal ?? null, baseCommit: ctx.baseCommit ?? null, branch: ctx.branch ?? null,
      worktreePath: ctx.worktreePath ?? null, writeScope: ctx.writeScope ?? [], nonGoals: ctx.nonGoals ?? [],
      verifyCommands: ctx.verifyCommands ?? [], reviewerAgent: ctx.reviewerAgent ?? null, stage: ctx.stage ?? null,
      contractId: ctx.contractId ?? null, contractVersion: ctx.contractVersion ?? null,
      decisions: ctx.decisions ?? [], upstreamCommits: ctx.upstreamCommits ?? [],
      lastTestResult: ctx.lastTestResult ?? null, blockers: ctx.blockers ?? [], reviewFeedback: ctx.reviewFeedback ?? [],
      earlyStopRules: ctx.earlyStopRules ?? [], updatedAt: ctx.updatedAt ?? null,
    } : null)
    const tasks = rawTasks.map((t) => {
      const blockers = blockersByTask.get(t.task_id) || []
      const stage = stageOf(t, blockers)
      const started = t.started_at ?? null
      const elapsedMs = stage === 'running' && t.finished_at == null
        ? Math.max(0, Number(at - (started ?? t.created_at ?? at)) || 0)
        : (started == null ? 0 : Math.max(0, Number((t.finished_at ?? at) - started) || 0))
      const ctx = contextByTask.get(t.task_id) || null
      const gates = (gatesByTask.get(t.task_id) || []).map((g) => ({
        stage: g.stage, status: g.status, commitHash: g.commit_hash,
        reviewer: g.reviewer_agent ?? null, note: g.note ?? '', evidence: parseJson(g.evidence_json, {}),
        updatedAt: g.updated_at,
      }))
      const dbTitle = isText(t.title) ? String(t.title).trim() : ''
      const title = (ctx && isText(ctx.goal) && ctx.goal.trim()) ? ctx.goal.trim().slice(0, 60)
        : (dbTitle || promptTitle(t.prompt) || '未命名任务')
      return {
        taskId: t.task_id, roomId: t.room_id, roomTitle: t.room_title ?? null, originAgent: t.origin_agent, targetAgent: t.target_agent,
        reviewerAgent: t.reviewer_agent ?? null, execStatus: t.exec_status, replyStatus: t.reply_status,
        deliveryStatus: t.delivery_status || 'none', deliveryCommit: t.delivery_commit ?? null, deliverySummary: t.delivery_summary ?? null,
        reviewNote: t.review_note ?? null, stage, prompt: t.prompt, model: t.model ?? null, worktreePath: t.worktree_path ?? null,
        blockers, lastErrorCode: t.last_error_code ?? null, lastError: t.last_error ?? null, createdAt: t.created_at,
        startedAt: started, updatedAt: t.updated_at, deliveredAt: t.delivered_at ?? null, reviewedAt: t.reviewed_at ?? null, elapsedMs,
        title, collabState: t.collab_state ?? null, blockedReason: t.blocked_reason ?? null,
        campaignId: t.campaign_id, phaseKey: t.phase_key, stepKey: t.step_key,
        blockedOwner: t.blocked_owner ?? null, unblockCondition: t.unblock_condition ?? null,
        contractId: t.contract_id ?? ctx?.contractId ?? null, contractVersion: t.contract_version ?? ctx?.contractVersion ?? null,
        taskContext: compactContext(ctx), reviewGates: gates,
      }
    })
    const writeClaims = listClaims({ status: ACTIVE, now: at })
    const claimHistory = all('SELECT * FROM write_claim_events ORDER BY created_at DESC,event_id DESC').map((event) => ({
      eventId: event.event_id, claimId: event.claim_id, action: event.action, actor: event.actor,
      fromAgent: event.from_agent ?? null, toAgent: event.to_agent ?? null, detail: parseJson(event.detail_json, {}), createdAt: event.created_at,
    }))
    const helpRequests = all('SELECT * FROM collab_help_requests ORDER BY created_at DESC LIMIT 100').map(toHelpRequest)
    const claimWaiters = all('SELECT * FROM collab_claim_waiters ORDER BY created_at DESC LIMIT 100').map(toClaimWaiter)
    const pendingDecisions = all("SELECT * FROM collab_decisions WHERE status='pending' ORDER BY created_at DESC LIMIT 50").map(toDecision)
    const broadcastReceipts = buildBroadcastReceipts({ store, now: at, limit: 12 })
    const issues = loadIssuesWithReports()
    const agentProfiles = getMergedProfiles(store)

    const caps = all('SELECT agent,last_heartbeat_at FROM agent_capabilities')
    const capByAgent = new Map(caps.map((cap) => [cap.agent, cap]))
    const slots = all('SELECT agent,expires_at FROM execution_slots')
    const activeSlots = slots.filter((slot) => slot.expires_at == null || slot.expires_at > at)
    const registeredAgents = typeof store.listAgents === 'function' ? store.listAgents({ status: 'active' }) : []
    const agentMeta = new Map(registeredAgents.map((row) => [row.agentId, row]))
    const agentIds = registeredAgents.length ? registeredAgents.map((row) => row.agentId) : [...COLLAB_AGENTS]
    const bindings = roomFilter
      ? all('SELECT agent,session_state,isolated_reason,isolated_at,binding_version FROM topic_bindings WHERE room_id=? ORDER BY agent', roomFilter)
      : all('SELECT agent,session_state,isolated_reason,isolated_at,binding_version FROM topic_bindings ORDER BY agent')
    const bindingByAgent = new Map()
    for (const b of bindings) {
      if (!bindingByAgent.has(b.agent)) bindingByAgent.set(b.agent, [])
      bindingByAgent.get(b.agent).push(b)
    }
    const agents = agentIds.map((agent) => {
      const cap = capByAgent.get(agent), registered = Boolean(cap)
      const heartbeatAt = Number(cap?.last_heartbeat_at) || 0
      const heartbeatStale = registered && at - heartbeatAt > staleMs
      const activeSlotCount = activeSlots.filter((slot) => slot.agent === agent).length
      const own = tasks.filter((task) => task.targetAgent === agent)
      const activeClaimCount = writeClaims.filter((claim) => claim.ownerAgent === agent).length
      const openHelpWaiting = helpRequests.some((h) => h.status === 'open' && h.requesterAgent === agent)
      const openClaimWaiting = claimWaiters.some((w) => w.status === 'waiting' && w.waiterAgent === agent)
      const current = own.find((task) => task.stage === 'running')
      let agentStatus = 'idle'
      if (!registered || heartbeatStale) agentStatus = 'offline'
      else if (activeSlotCount > 0 || own.some((task) => task.stage === 'running')) agentStatus = 'running'
      else if (own.some((task) => task.stage === 'blocked' || task.stage === 'changes_requested') || openHelpWaiting) agentStatus = 'blocked'
      else if (own.some((task) => task.stage === 'waiting' || task.stage === 'pending_review') || openClaimWaiting) agentStatus = 'waiting'
      const currentTask = current ? { taskId: current.taskId, roomId: current.roomId, prompt: current.prompt, elapsedMs: current.elapsedMs } : null
      const rows = bindingByAgent.get(agent) || []
      const isolatedRow = rows.find((row) => row.session_state === 'isolated')
      const busyRow = rows.find((row) => row.session_state === 'running' || row.session_state === 'cancelling')
      const sessionState = isolatedRow ? 'isolated' : (busyRow ? busyRow.session_state : (rows[0]?.session_state || 'idle'))
      const bindingVersion = rows.reduce((max, row) => Math.max(max, Number(row.binding_version) || 0), 0)
      const waitingCount = rawTasks.filter((t) => t.target_agent === agent && ['queued', 'claimed', 'recovering'].includes(t.exec_status)).length
      const meta = agentMeta.get(agent)
      return {
        agent, registered, agentStatus, heartbeatAt, heartbeatStale, activeSlotCount, activeClaimCount, currentTask,
        displayName: meta?.displayName ?? null, kind: meta?.kind ?? null, adapterType: meta?.adapterType ?? null,
        aliases: meta?.aliases ?? [],
        sessionState, isolatedReason: isolatedRow?.isolated_reason ?? null,
        isolatedAt: isolatedRow?.isolated_at ?? null, bindingVersion, waitingCount,
      }
    })

    const pendingApprovals = all("SELECT approval_id,room_id,agent,action_type,summary,summary_hash,risk_level,risk_categories_json,status,confirm_expires_at,created_at,updated_at FROM approvals WHERE status IN ('pending','awaiting_confirm','escalated') ORDER BY created_at DESC, approval_id DESC").map((a) => ({
      approvalId: a.approval_id, roomId: a.room_id, agent: a.agent, actionType: a.action_type, summary: a.summary,
      summaryHash: a.summary_hash, riskLevel: a.risk_level, riskCategories: parseJson(a.risk_categories_json, []), status: a.status,
      expiresAt: a.confirm_expires_at ?? null, createdAt: a.created_at, updatedAt: a.updated_at,
    }))

    const depCycles = dependencyCycles()
    const collabGraph = buildCollabGraph({ store, tasks, helpRequests, claimWaiters })
    const metrics = computeEfficiencyMetrics({ tasks, helpRequests, issues, writeClaimEvents: claimHistory })
    const takeoverSuggestions = buildTakeoverSuggestions({
      store, agents, tasks, writeClaims, helpRequests, profiles: agentProfiles, metrics, stuckTaskMs: taskStuckMs, now: at,
    })
    const anomalies = detectAnomalies({
      dependencyCycles: depCycles, collabGraph, agents, tasks, writeClaims, writeClaimEvents: claimHistory,
      helpRequests, broadcastReceipts, issues, staleHelpMs: helpStaleMs, stuckTaskMs: taskStuckMs, now: at,
    })
    const countStage = (stage) => tasks.filter((task) => task.stage === stage).length
    const openHelpsCount = helpRequests.filter((h) => h.status === 'open').length
    const waitingClaimsCount = claimWaiters.filter((w) => w.status === 'waiting').length
    const openIssuesCount = issues.filter((i) => i.status !== 'closed' && i.status !== 'merged').length
    const unackedBroadcasts = broadcastReceipts.filter((b) => b.pendingCount > 0).length
    const writeConflicts = []
    const conflictPairs = new Set()
    for (const claim of writeClaims) {
      for (const w of (Array.isArray(claim.overlapWarnings) ? claim.overlapWarnings : [])) {
        const key = [claim.claimId, w.claimId].sort().join('|')
        if (conflictPairs.has(key)) continue
        conflictPairs.add(key)
        writeConflicts.push({
          claimId: claim.claimId, ownerAgent: claim.ownerAgent, conflictsWithClaimId: w.claimId, conflictsWithAgent: w.ownerAgent,
          overlappingScope: w.overlappingScope ?? [], branch: w.branch ?? null, worktreePath: w.worktreePath ?? null, severity: 'warning',
        })
      }
    }
    for (let i = 0; i < writeClaims.length; i++) {
      for (let j = i + 1; j < writeClaims.length; j++) {
        const a = writeClaims[i], b = writeClaims[j]
        if (!a.claimId || !b.claimId || a.ownerAgent === b.ownerAgent || a.legacy || b.legacy) continue
        const sameTree = String(a.worktreePath || '').toLowerCase() === String(b.worktreePath || '').toLowerCase()
        const sameBranch = String(a.repoPath || '').toLowerCase() === String(b.repoPath || '').toLowerCase()
          && a.branch && b.branch && String(a.branch).toLowerCase() === String(b.branch).toLowerCase()
        if (!sameTree && !sameBranch) continue
        const key = [a.claimId, b.claimId].sort().join('|')
        if (conflictPairs.has(key)) continue
        conflictPairs.add(key)
        writeConflicts.push({
          claimId: a.claimId, ownerAgent: a.ownerAgent, conflictsWithClaimId: b.claimId, conflictsWithAgent: b.ownerAgent,
          overlappingScope: [], branch: a.branch ?? b.branch ?? null,
          worktreePath: a.worktreePath ?? b.worktreePath ?? null, severity: 'conflict',
        })
      }
    }
    const contracts = typeof store.listContracts === 'function' ? store.listContracts() : []
    const deliveries = typeof store.listMessageDeliveries === 'function'
      ? store.listMessageDeliveries({ roomId: roomFilter || undefined, limit: 50 })
      : []

    const campaigns = store.listCampaigns
      ? createCampaignService({ store }).listCampaigns({ roomId: roomFilter || undefined }) : []
    const active = tasks.filter(t => !['completed','cancelled'].includes(t.stage) &&
      !CLOSED_DEPENDENCY_STATES.has(t.collabState))
    const coordinators = new Set(campaigns.filter(c => c.status === 'active').map(c => c.coordinatorAgent))
    const edges = []
    const edge = (kind, from, to, label, taskId, roomId, key) => {
      if (!from || !to || from === to || (roomFilter && roomId !== roomFilter)) return
      edges.push({ id: [kind, key ?? taskId, from, to].join(':'), from, to, kind, label,
        taskId: taskId ?? null, roomId: roomId ?? null })
    }
    const byId = new Map(active.map(t => [t.taskId, t]))
    for (const t of active) {
      if (t.originAgent) coordinators.add(t.originAgent)
      if (t.stage === 'pending_review' || t.collabState === 'reviewing') {
        edge('review', t.targetAgent, t.reviewerAgent ?? t.taskContext?.reviewerAgent ?? t.originAgent,
          t.title, t.taskId, t.roomId)
      } else {
        edge('dispatch', t.originAgent, t.targetAgent, t.title, t.taskId, t.roomId)
      }
      for (const id of t.blockers) edge('blocked', t.targetAgent, byId.get(id)?.targetAgent,
        '等待前置任务', t.taskId, t.roomId, t.taskId + ':' + id)
      if (t.collabState === 'blocked') edge('blocked', t.targetAgent, t.blockedOwner,
        t.blockedReason || '等待解阻', t.taskId, t.roomId)
    }
    for (const h of helpRequests) if (h.status === 'open')
      edge('blocked', h.requesterAgent, h.helperAgent, '等待协助', h.requesterTaskId, h.roomId, h.requestId)
    for (const w of claimWaiters) if (w.status === 'waiting')
      edge('blocked', w.waiterAgent, w.ownerAgent, '等待写锁', w.waiterTaskId, w.roomId, w.waitId)
    const claims = new Map(writeClaims.map(c => [c.claimId, c]))
    for (const conflict of writeConflicts) {
      const a = claims.get(conflict.claimId), b = claims.get(conflict.conflictsWithClaimId)
      if (!a || !b) continue
      const [later, earlier] = a.claimedAt >= b.claimedAt ? [a,b] : [b,a]
      edge('blocked', later.ownerAgent, earlier.ownerAgent, '写入冲突', later.taskId,
        later.roomId ?? byId.get(later.taskId)?.roomId, later.claimId + ':' + earlier.claimId)
    }
    const nodes = agents.map(({ agent, displayName, agentStatus, sessionState, isolatedReason, bindingVersion, waitingCount }) => {
      const own = active.filter(t => t.targetAgent === agent)
      const reviews = edges.filter(e => e.kind === 'review' && e.to === agent)
      const blocked = edges.some(e => e.kind === 'blocked' && e.from === agent) ||
        own.some(t => t.collabState === 'blocked' || ['blocked','waiting','changes_requested'].includes(t.stage))
      const current = own.find(t => t.stage === 'running') ?? byId.get(reviews[0]?.taskId) ?? own[0]
      const isCoordinator = coordinators.has(agent)
      const status = sessionState === 'isolated' ? 'isolated' : blocked ? 'blocked' :
        reviews.length ? 'reviewing' : own.some(t => t.stage !== 'pending_review') || sessionState === 'running'
          ? 'working' : agentStatus === 'offline' ? 'offline' : 'idle'
      return { agent, displayName: displayName || agent, isCoordinator, status,
        roleLabel: isCoordinator ? '协调者' : reviews.length ? '验收人' : '执行者',
        currentTaskTitle: current?.title ?? null, elapsedMs: current?.elapsedMs ?? 0,
        activeCount: own.length, pendingReviewCount: reviews.length, sessionState, isolatedReason, bindingVersion, waitingCount }
    })
    return {
      ok: true, generatedAt: at, staleHeartbeatMs: staleMs,
      campaigns, liveTopology: { coordinators: [...coordinators], nodes, edges },
      memoryCandidates: store.listMemoryCandidates?.({ status:'candidate',roomId:roomFilter || undefined }) ?? [],
      sharedSkills: readSharedSkillHints({ skillsDir }).skills,
      summary: {
        onlineAgents: agents.filter((agent) => agent.registered && !agent.heartbeatStale).length,
        totalAgents: agents.length,
        allRoomsTasks: allRawTasks.length,
        runningTasks: countStage('running'),
        waitingTasks: countStage('waiting'),
        blockedTasks: countStage('blocked'),
        pendingReviewTasks: countStage('pending_review'),
        activeClaims: writeClaims.length,
        staleClaims: writeClaims.filter((claim) => claim.heartbeatStale).length,
        pendingApprovals: pendingApprovals.length,
        openHelpRequests: openHelpsCount,
        waitingClaimCount: waitingClaimsCount,
        pendingDecisions: pendingDecisions.length,
        openIssues: openIssuesCount,
        unackedBroadcasts,
        anomalyCount: anomalies.length,
        takeoverCount: takeoverSuggestions.length,
      },
      agents,
      writeClaims,
      claimHistory,
      tasks,
      dependencyCycles: depCycles,
      pendingApprovals,
      collabGraph,
      helpRequests,
      claimWaiters,
      pendingDecisions,
      broadcastReceipts,
      issues,
      agentProfiles,
      takeoverSuggestions,
      metrics,
      anomalies,
      contracts,
      writeConflicts,
      deliveries,
      roomFilter,
    }
  }

  return {
    claimWrite, handoffWrite, releaseWrite, listClaims, submitDelivery, submitReview, getOverview,
    extendClaim, listConflicts, setTaskCollabState, addTaskDependency,
    requestHelp, resolveHelp, waitForClaim, onTaskCompleted,
    recordGateVerdict, listReviewGates, interveneTask,
    submitDecision, decideDecision, ackBroadcast,
    listIssues, reportIssue, manageIssue,
    updateAgentProfile, recommendAssignee, takeoverTask,
  }
}
