import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  fetchAntigravityModels,
  getAntigravityModelFamily,
  inspectAntigravitySidecar as defaultInspectAntigravitySidecar,
} from '../adapters/antigravity/adapter.mjs'
import { parseCodexModelSpec } from '../adapters/codex/adapter.mjs'
import { fetchDshDesktopModels, resolveDshModelSpec } from '../adapters/dsh/adapter.mjs'
import { readLocalCodexModels } from './board_http.mjs'
import { defaultDiagnosticLogger, redactDiagText } from '../core/diagnostic_log.mjs'

const CONTROL_AGENTS = ['antigravity', 'codex', 'dsh']
const ACTIVE_STATUSES = ['claimed', 'delivered', 'accepted', 'running', 'cancel_requested', 'unknown']
const CONFIRM_TTL_MS = 120000
const KEITH_CONFIRM_MAX_AGE_MS = 600000

const RISK_PATTERNS = [
  {
    category: 'delete_file',
    re: /\b(rm|rmdir|del|erase|unlink|remove-item|clear-content|truncate|shred)\b|删除文件|删文件|删除目录|清空目录/i,
  },
  {
    category: 'system_settings',
    re: /\b(reg\s+add|reg\s+delete|regedit|setx|schtasks|netsh|sc\s+config|set-executionpolicy|bcdedit|sysctl|systemctl|firewall|registry)\b|系统设置|注册表|环境变量|计划任务|防火墙|开机启动/i,
  },
  {
    category: 'debug_port',
    re: /--remote-debugging-port|remote-debugging|0\.0\.0\.0:\d+|portproxy|ngrok|cloudflared|frpc|ssh\s+-[RLD]|\b(9222|9223|9224)\b|调试端口|开放端口|端口转发|公网端口/i,
  },
]

const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex')

const stableFingerprint = (obj) => sha256(JSON.stringify(obj, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
    : v
))

const safeEqualHex = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

/** Redact secrets, tokens, and sensitive absolute paths from approval summaries. */
export function redactSummary(raw) {
  let s = String(raw ?? '').trim()
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
  s = s.replace(/\b(sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{10,})\b/g, '[redacted]')
  s = s.replace(/(token|secret|password|apikey|api_key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
  s = s.replace(/[A-Za-z]:\\(?:[^\\\s"']+\\){2,}([^\\\s"']+)/g, '<path>/$1')
  return s.slice(0, 300)
}

/** Server-side authoritative risk classification; never trusts caller-supplied riskLevel. */
export function classifyApprovalRisk({ actionType = '', summary = '', detail = '' } = {}) {
  const combined = `${actionType}\n${summary}\n${detail}`
  const categories = []
  for (const rule of RISK_PATTERNS) {
    if (rule.re.test(combined)) categories.push(rule.category)
  }
  return {
    riskLevel: categories.length ? 'high' : 'normal',
    riskCategories: categories,
  }
}

function controlError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, extra })
}

export function createControlService({
  store,
  fetchAgyModels = fetchAntigravityModels,
  fetchCodexModels = readLocalCodexModels,
  fetchDshModels = fetchDshDesktopModels,
  allowHighRiskApprove = false,
  nowFn = () => Date.now(),
  probeAntigravitySidecar,
  probeAgySidecar,
  probeSidecar,
  verifyAutoRecovery = null,
  diagLog = defaultDiagnosticLogger,
} = {}) {
  const probeAgy = probeSidecar || probeAgySidecar || probeAntigravitySidecar || defaultInspectAntigravitySidecar
  function activeTaskFor(roomId, agent) {
    return store.get(
      `SELECT task_id, exec_status FROM tasks WHERE room_id=? AND target_agent=? AND exec_status IN (${ACTIVE_STATUSES.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`,
      roomId, agent, ...ACTIVE_STATUSES
    ) || null
  }

  function validateRoom(roomId, { allowArchived = false } = {}) {
    if (typeof roomId !== 'string' || !roomId.trim()) {
      throw controlError(400, 'INVALID_ROOM', 'roomId is required')
    }
    const id = roomId.trim()
    const room = store.get('SELECT room_id, status FROM rooms WHERE room_id=?', id)
    if (!room) {
      const allowedValues = store.all("SELECT room_id FROM rooms WHERE status='active' ORDER BY created_at DESC LIMIT 50").map((r) => r.room_id)
      throw controlError(400, 'UNKNOWN_ROOM', `Unknown roomId: ${id}`, { allowedValues })
    }
    if (!allowArchived && room.status === 'archived') {
      throw controlError(409, 'ROOM_ARCHIVED', `Room is archived: ${id}`)
    }
    return id
  }

  function validateAgent(agent) {
    if (typeof agent !== 'string' || !CONTROL_AGENTS.includes(agent)) {
      throw controlError(400, 'INVALID_AGENT', `Invalid agent: ${agent}`, { allowedValues: CONTROL_AGENTS })
    }
    return agent
  }

  async function loadCatalog() {
    const [antigravity, codex, dsh] = await Promise.all([
      Promise.resolve(fetchAgyModels()),
      Promise.resolve(fetchCodexModels()),
      Promise.resolve(fetchDshModels()),
    ])
    return {
      updatedAt: nowFn(),
      models: { antigravity, codex, dsh },
    }
  }

  function resolveAndValidateModel(agent, rawModel, rawEffort, catalogModels) {
    if (typeof rawModel !== 'string' || !rawModel.trim()) {
      throw controlError(400, 'INVALID_MODEL', 'model is required')
    }
    const inputModel = rawModel.trim()
    const inputEffort = rawEffort !== undefined && rawEffort !== null ? String(rawEffort).trim().toLowerCase() : ''

    if (agent === 'antigravity') {
      const entries = catalogModels.antigravity || []
      const allowedModels = []
      const directMatch = entries.find((m) => m.id === inputModel)
      if (directMatch) {
        if (Array.isArray(directMatch.efforts) && directMatch.efforts.length) {
          const allowedEfforts = directMatch.efforts.map((e) => e.id)
          const chosenEffort = inputEffort || directMatch.defaultEffort || allowedEfforts[0]
          const ef = directMatch.efforts.find((e) => e.id === chosenEffort)
          if (!ef) throw controlError(400, 'INVALID_REASONING_EFFORT', `Unsupported reasoningEffort "${chosenEffort}" for ${directMatch.id}`, { allowedValues: allowedEfforts })
          return { canonicalModel: ef.modelId, baseModel: directMatch.id, reasoningEffort: ef.id }
        }
        if (inputEffort) {
          throw controlError(400, 'INVALID_REASONING_EFFORT', `Model ${directMatch.id} does not support reasoningEffort`, { allowedValues: [] })
        }
        return { canonicalModel: directMatch.id, baseModel: directMatch.id, reasoningEffort: null }
      }
      for (const m of entries) {
        allowedModels.push(m.id)
        for (const e of (m.efforts || [])) {
          if (e.modelId === inputModel) {
            if (inputEffort && inputEffort !== e.id) {
              const target = m.efforts.find((x) => x.id === inputEffort)
              if (!target) throw controlError(400, 'INVALID_REASONING_EFFORT', `Unsupported reasoningEffort "${inputEffort}" for ${m.id}`, { allowedValues: m.efforts.map((x) => x.id) })
              return { canonicalModel: target.modelId, baseModel: m.id, reasoningEffort: target.id }
            }
            return { canonicalModel: e.modelId, baseModel: m.id, reasoningEffort: e.id }
          }
          allowedModels.push(e.modelId)
        }
      }
      throw controlError(400, 'INVALID_MODEL', `Unknown Antigravity model: ${inputModel}`, { allowedValues: allowedModels })
    }

    if (agent === 'codex') {
      const entries = catalogModels.codex || []
      const spec = parseCodexModelSpec(inputModel)
      const entry = entries.find((m) => m.id === spec.model)
      if (!entry) {
        throw controlError(400, 'INVALID_MODEL', `Unknown Codex model: ${spec.model}`, { allowedValues: entries.map((m) => m.id) })
      }
      const effort = inputEffort || spec.reasoningEffort || ''
      const allowedEfforts = (entry.efforts || []).map((e) => e.id).filter(Boolean)
      if (effort) {
        if (!allowedEfforts.includes(effort)) {
          throw controlError(400, 'INVALID_REASONING_EFFORT', `Unsupported reasoningEffort "${effort}" for ${entry.id}`, { allowedValues: allowedEfforts })
        }
        return { canonicalModel: `${entry.id}@${effort}`, baseModel: entry.id, reasoningEffort: effort }
      }
      return { canonicalModel: entry.id, baseModel: entry.id, reasoningEffort: null }
    }

    if (agent === 'dsh') {
      const entries = catalogModels.dsh || []
      let spec
      try { spec = resolveDshModelSpec(inputModel) } catch (err) {
        throw controlError(400, 'INVALID_MODEL', err.message, { allowedValues: entries.map((m) => m.id) })
      }
      const baseId = spec?.provider ? `${spec.provider}/${spec.model}` : spec?.model
      const entry = entries.find((m) => m.id === baseId)
      if (!entry) {
        throw controlError(400, 'INVALID_MODEL', `Unknown DSH model: ${baseId}`, { allowedValues: entries.map((m) => m.id) })
      }
      const effort = inputEffort || spec?.reasoningEffort || ''
      const allowedEfforts = (entry.efforts || []).map((e) => e.id).filter(Boolean)
      if (effort) {
        if (!allowedEfforts.includes(effort)) {
          throw controlError(400, 'INVALID_REASONING_EFFORT', `Model ${entry.id} does not support reasoningEffort "${effort}"`, { allowedValues: allowedEfforts })
        }
        return { canonicalModel: `${entry.id}@${effort}`, baseModel: entry.id, reasoningEffort: effort }
      }
      return { canonicalModel: entry.id, baseModel: entry.id, reasoningEffort: null }
    }

    throw controlError(400, 'INVALID_AGENT', `Unsupported agent: ${agent}`, { allowedValues: CONTROL_AGENTS })
  }

  function extractBindingInfo(roomId, agent) {
    const row = store.get('SELECT native_session_id, model, workspace_cwd, updated_at FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent)
    const active = activeTaskFor(roomId, agent)
    const rawModel = row?.model || null
    let model = rawModel, reasoningEffort = null
    if (rawModel) {
      if (agent === 'antigravity') {
        const m = rawModel.match(/-(low|medium|high|xhigh)$/i)
        if (m) reasoningEffort = m[1].toLowerCase()
      } else {
        const at = rawModel.lastIndexOf('@')
        if (at > 0 && at < rawModel.length - 1) {
          model = rawModel.slice(0, at)
          reasoningEffort = rawModel.slice(at + 1).toLowerCase()
        }
      }
    }
    return {
      sessionId: row?.native_session_id || null,
      model,
      rawModel,
      reasoningEffort,
      busy: Boolean(active),
      activeTaskId: active?.task_id || null,
      updatedAt: row?.updated_at || null,
    }
  }

  function formatApprovalPublic(row) {
    return {
      approvalId: row.approval_id,
      roomId: row.room_id,
      agent: row.agent,
      actionType: row.action_type,
      summary: row.summary,
      summaryHash: row.summary_hash,
      riskLevel: row.risk_level,
      riskCategories: JSON.parse(row.risk_categories_json || '[]'),
      status: row.status,
      expiresAt: row.confirm_expires_at || null,
      decidedBy: row.decided_by || null,
      decidedAt: row.decided_at || null,
      decisionReason: row.decision_reason || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function createApproval({ roomId, agent, actionType, summary, detail = '' }) {
    const validRoom = validateRoom(roomId)
    const validAgent = validateAgent(agent)
    const safeSummary = redactSummary(summary || actionType || 'action')
    const { riskLevel, riskCategories } = classifyApprovalRisk({ actionType, summary: safeSummary, detail })
    const summaryHash = sha256(`${validRoom}:${validAgent}:${actionType}:${safeSummary}:${riskCategories.join(',')}`)
    const approvalId = randomUUID()
    const now = nowFn()
    store.run(
      `INSERT INTO approvals(approval_id,room_id,agent,action_type,summary,summary_hash,risk_level,risk_categories_json,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      approvalId, validRoom, validAgent, String(actionType || 'generic'), safeSummary, summaryHash, riskLevel, JSON.stringify(riskCategories), 'pending', now, now
    )
    return formatApprovalPublic(store.get('SELECT * FROM approvals WHERE approval_id=?', approvalId))
  }

  function listApprovals({ roomId, status } = {}) {
    const clauses = [], params = []
    if (roomId) { clauses.push('room_id=?'); params.push(validateRoom(roomId, { allowArchived: true })) }
    if (status) {
      const allowed = ['pending', 'awaiting_confirm', 'escalated', 'approved', 'rejected']
      if (!allowed.includes(status)) throw controlError(400, 'INVALID_STATUS', `Invalid approval status: ${status}`, { allowedValues: allowed })
      clauses.push('status=?'); params.push(status)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return store.all(`SELECT * FROM approvals ${where} ORDER BY created_at DESC LIMIT 50`, ...params).map(formatApprovalPublic)
  }

  function validateKeithConfirmation(actor, kc, now) {
    if (actor === 'keith' && (kc === undefined || kc === null)) {
      return { channel: 'direct', messageId: 'direct-keith', confirmedAt: now, quote: 'direct keith confirmation' }
    }
    if (!kc || typeof kc !== 'object' || Array.isArray(kc)) {
      throw controlError(403, 'KEITH_CONFIRMATION_REQUIRED', 'High-risk approval requires structured keithConfirmation ({ channel, messageId, confirmedAt, quote })')
    }
    const channel = typeof kc.channel === 'string' ? kc.channel.trim() : ''
    const messageId = (typeof kc.messageId === 'string' || typeof kc.messageId === 'number') ? String(kc.messageId).trim() : ''
    const quote = redactSummary(kc.quote || '')
    const confirmedAt = Number(kc.confirmedAt)
    if (!channel || !messageId || !quote || !Number.isFinite(confirmedAt)) {
      throw controlError(400, 'INVALID_KEITH_CONFIRMATION', 'keithConfirmation must include non-empty channel, messageId, quote and numeric confirmedAt')
    }
    if (now - confirmedAt > KEITH_CONFIRM_MAX_AGE_MS || confirmedAt > now + 60000) {
      throw controlError(400, 'KEITH_CONFIRMATION_EXPIRED', 'keithConfirmation.confirmedAt is outside the valid confirmation window (10 min)')
    }
    return { channel, messageId, confirmedAt, quote }
  }

  function decideApproval(actor, payload) {
    const { approvalId, decision, reason, confirmToken, confirmAck, keithConfirmation } = payload
    if (typeof approvalId !== 'string' || !approvalId.trim()) {
      throw controlError(400, 'INVALID_APPROVAL_ID', 'approvalId is required')
    }
    const allowedDecisions = ['approve', 'approve_step1', 'approve_confirm', 'reject', 'escalate']
    if (!allowedDecisions.includes(decision)) {
      throw controlError(400, 'INVALID_DECISION', `Invalid decision: ${decision}`, { allowedValues: allowedDecisions })
    }
    const now = nowFn()
    return store.atomic(() => {
      const row = store.get('SELECT * FROM approvals WHERE approval_id=?', approvalId.trim())
      if (!row) throw controlError(404, 'APPROVAL_NOT_FOUND', `Approval not found: ${approvalId}`)
      if (['approved', 'rejected'].includes(row.status)) {
        throw controlError(409, 'APPROVAL_FINALIZED', `Approval already ${row.status}`)
      }
      const isHigh = row.risk_level === 'high'

      if (decision === 'reject') {
        store.run(
          "UPDATE approvals SET status='rejected',confirm_token_hash=NULL,confirm_actor=NULL,confirm_expires_at=NULL,decided_by=?,decided_at=?,decision_reason=?,updated_at=? WHERE approval_id=?",
          actor, now, redactSummary(reason || ''), now, row.approval_id
        )
        return { ok: true, approval: formatApprovalPublic(store.get('SELECT * FROM approvals WHERE approval_id=?', row.approval_id)) }
      }

      if (decision === 'escalate') {
        store.run(
          "UPDATE approvals SET status='escalated',confirm_token_hash=NULL,confirm_actor=NULL,confirm_expires_at=NULL,decided_by=?,decided_at=?,decision_reason=?,updated_at=? WHERE approval_id=?",
          actor, now, redactSummary(reason || 'escalated to keith'), now, row.approval_id
        )
        return { ok: true, approval: formatApprovalPublic(store.get('SELECT * FROM approvals WHERE approval_id=?', row.approval_id)) }
      }

      if (isHigh) {
        if (!allowHighRiskApprove) {
          throw controlError(403, 'HIGH_RISK_APPROVE_DISABLED', 'High-risk approval is disabled until Keith enables it; only reject or escalate is permitted')
        }
        const verifiedKc = validateKeithConfirmation(actor, keithConfirmation, now)
        if (decision === 'approve') {
          throw controlError(400, 'DOUBLE_CONFIRM_REQUIRED', 'High-risk approval cannot be approved in one step; use approve_step1 then approve_confirm')
        }
        if (decision === 'approve_step1') {
          const token = randomBytes(24).toString('hex')
          const tokenHash = sha256(`${actor}:${row.approval_id}:${row.summary_hash}:${verifiedKc.messageId}:${token}`)
          const expiresAt = now + CONFIRM_TTL_MS
          store.run(
            "UPDATE approvals SET status='awaiting_confirm',confirm_token_hash=?,confirm_actor=?,confirm_expires_at=?,updated_at=? WHERE approval_id=?",
            tokenHash, actor, expiresAt, now, row.approval_id
          )
          return {
            ok: true,
            approval: formatApprovalPublic(store.get('SELECT * FROM approvals WHERE approval_id=?', row.approval_id)),
            confirmToken: token,
            expiresAt,
            keithConfirmation: verifiedKc,
          }
        }
        if (decision === 'approve_confirm') {
          if (row.status !== 'awaiting_confirm' || !row.confirm_token_hash || !row.confirm_expires_at) {
            throw controlError(409, 'STEP1_REQUIRED', 'Must call approve_step1 before approve_confirm')
          }
          if (confirmAck !== true || typeof confirmToken !== 'string' || !confirmToken) {
            throw controlError(400, 'INVALID_CONFIRMATION', 'confirmToken and confirmAck=true are required')
          }
          if (now > row.confirm_expires_at) {
            store.run("UPDATE approvals SET status='pending',confirm_token_hash=NULL,confirm_actor=NULL,confirm_expires_at=NULL,updated_at=? WHERE approval_id=?", now, row.approval_id)
            throw controlError(410, 'CONFIRM_TOKEN_EXPIRED', 'Confirmation token has expired; restart approve_step1')
          }
          if (row.confirm_actor !== actor) {
            throw controlError(403, 'CONFIRM_ACTOR_MISMATCH', 'Confirmation actor mismatch')
          }
          const suppliedHash = sha256(`${actor}:${row.approval_id}:${row.summary_hash}:${verifiedKc.messageId}:${confirmToken}`)
          if (!safeEqualHex(suppliedHash, row.confirm_token_hash)) {
            throw controlError(403, 'INVALID_CONFIRM_TOKEN', 'Invalid confirmation token or mismatched keithConfirmation')
          }
          const auditReason = redactSummary(`keith:${verifiedKc.channel}#${verifiedKc.messageId} (${verifiedKc.quote})${reason ? ' | ' + reason : ''}`)
          store.run(
            "UPDATE approvals SET status='approved',confirm_token_hash=NULL,confirm_actor=NULL,confirm_expires_at=NULL,decided_by=?,decided_at=?,decision_reason=?,updated_at=? WHERE approval_id=?",
            actor, now, auditReason, now, row.approval_id
          )
          return {
            ok: true,
            approval: formatApprovalPublic(store.get('SELECT * FROM approvals WHERE approval_id=?', row.approval_id)),
            keithConfirmation: verifiedKc,
          }
        }
      }

      // Normal-risk one-step approval
      if (decision !== 'approve') {
        throw controlError(400, 'INVALID_DECISION', 'Use approve or reject for normal-risk approval', { allowedValues: ['approve', 'reject'] })
      }
      store.run(
        "UPDATE approvals SET status='approved',decided_by=?,decided_at=?,decision_reason=?,updated_at=? WHERE approval_id=?",
        actor, now, redactSummary(reason || ''), now, row.approval_id
      )
      return { ok: true, approval: formatApprovalPublic(store.get('SELECT * FROM approvals WHERE approval_id=?', row.approval_id)) }
    })
  }

  async function executeControl(item) {
    const p = item?.payload ?? {}
    const actor = String(item?.owner || p.actor || 'muse')
    const action = p.action
    const requestId = typeof p.requestId === 'string' && p.requestId.trim() ? p.requestId.trim() : (item?.id || randomUUID())
    const idempotencyKey = typeof p.idempotencyKey === 'string' && p.idempotencyKey.trim()
      ? p.idempotencyKey.trim()
      : (item?.id ? `control:${item.id}` : null)

    const buildEvidence = (outcome, extra = {}) => ({
      pid: process.pid,
      actor,
      action: action || 'unknown',
      requestId,
      idempotencyKey,
      roomId: typeof p.roomId === 'string' ? p.roomId.trim() : null,
      targetAgent: typeof p.agent === 'string' ? p.agent : null,
      outcome,
      ...(extra.keithConfirmation ? { keithConfirmation: extra.keithConfirmation } : {}),
      raw_event_id: `control:${requestId}:${outcome}`,
      timestamp: nowFn(),
    })

    if (p.expiresAt !== undefined && p.expiresAt !== null) {
      const exp = Number(p.expiresAt)
      if (!Number.isFinite(exp)) {
        const err = controlError(400, 'INVALID_EXPIRES_AT', 'expiresAt must be a finite timestamp')
        return { status: 'failed', result: { ok: false, status: err.status, code: err.code, error: err.message }, evidence: buildEvidence('rejected') }
      }
      if (nowFn() > exp) {
        return { status: 'failed', result: { ok: false, status: 400, code: 'REQUEST_EXPIRED', error: 'Control request expired' }, evidence: buildEvidence('expired') }
      }
    }

    const dedupKey = idempotencyKey ? `ctrl:${idempotencyKey}` : null
    const fpPayload = { actor, action, roomId: p.roomId, agent: p.agent, model: p.model, reasoningEffort: p.reasoningEffort, confirmNewSession: p.confirmNewSession, approvalId: p.approvalId, decision: p.decision, confirmAck: p.confirmAck, keithConfirmation: p.keithConfirmation, mode: p.mode, expectedVersion: p.expectedVersion }
    const fp = stableFingerprint(fpPayload)
    if (dedupKey) {
      const existing = store.get('SELECT fingerprint, result_json FROM request_dedup WHERE dedup_key=?', dedupKey)
      if (existing) {
        if (existing.fingerprint !== fp) {
          return { status: 'failed', result: { ok: false, status: 409, code: 'KEY_CONFLICT', error: 'idempotencyKey conflict with different payload' }, evidence: buildEvidence('conflict') }
        }
        const cached = JSON.parse(existing.result_json)
        return { status: cached.ok ? 'completed' : 'failed', result: { ...cached, deduplicated: true }, evidence: buildEvidence('deduplicated') }
      }
    }

    const persistResult = (result) => {
      if (dedupKey) {
        store.run('INSERT OR IGNORE INTO request_dedup(dedup_key,fingerprint,result_json,created_at) VALUES(?,?,?,?)', dedupKey, fp, JSON.stringify(result), nowFn())
      }
      return { status: result.ok ? 'completed' : 'failed', result, evidence: buildEvidence(result.ok ? 'ok' : (result.code || 'error'), { keithConfirmation: result.keithConfirmation }) }
    }

    try {
      if (action === 'get_capabilities') {
        const roomId = validateRoom(p.roomId, { allowArchived: true })
        const catalog = await loadCatalog()
        const bindings = Object.fromEntries(CONTROL_AGENTS.map((a) => [a, extractBindingInfo(roomId, a)]))
        return persistResult({ ok: true, roomId, catalogUpdatedAt: catalog.updatedAt, models: catalog.models, bindings })
      }

      if (action === 'approval_list') {
        const approvals = listApprovals({ roomId: p.roomId, status: p.status })
        return persistResult({ ok: true, approvals })
      }

      if (action === 'switch_model') {
        const roomId = validateRoom(p.roomId)
        const agent = validateAgent(p.agent)
        const active = activeTaskFor(roomId, agent)
        if (active) {
          throw controlError(409, 'SESSION_BUSY', `Agent ${agent} has an active task (${active.exec_status}) in room ${roomId}`, { activeTaskId: active.task_id })
        }
        const catalog = await loadCatalog()
        const resolved = resolveAndValidateModel(agent, p.model, p.reasoningEffort, catalog.models)
        const current = store.get('SELECT native_session_id, model, workspace_cwd FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent)
        const prevSid = current?.native_session_id || null
        const prevModel = current?.model || null
        const agyCrossFamily = agent === 'antigravity' && Boolean(prevSid) && !process.env.ANTIGRAVITY_IS_SIDECAR &&
          Boolean(prevModel) && getAntigravityModelFamily(resolved.canonicalModel) !== getAntigravityModelFamily(prevModel)

        let sidecarInPlaceSwitch = false, sidecarInfo = null, sidecarDurationMs = 0
        const sidecarProbed = agyCrossFamily
        if (agyCrossFamily) {
          const probeStarted = Date.now()
          try { sidecarInfo = await probeAgy({}) } catch (err) { sidecarInfo = { online: false, errorCode: err?.code || 'PROBE_FAILED' } }
          sidecarInPlaceSwitch = sidecarInfo?.modelSwitchOnFollowup === true && sidecarInfo?.online !== false
          sidecarDurationMs = Math.max(0, Date.now() - probeStarted)
        }
        const agyNeedsNewSession = agyCrossFamily && !sidecarInPlaceSwitch
        const sidecarReason = !agyCrossFamily ? 'no_cross_family_switch'
          : sidecarInPlaceSwitch ? 'sidecar_in_place_switch'
            : sidecarInfo?.online === false ? 'sidecar_unavailable'
              : sidecarInfo?.modelSwitchOnFollowup !== true ? 'sidecar_switch_unsupported' : 'sidecar_not_online'
        const diagDecision = {
          roomId, agent, previousModel: prevModel, requestedModel: resolved.canonicalModel,
          previousSessionId: prevSid, probed: sidecarProbed,
          online: sidecarInfo?.online === true,
          hasRuntime: sidecarProbed && typeof sidecarInfo?.hasRuntime === 'boolean' ? sidecarInfo.hasRuntime : null,
          modelSwitchOnFollowup: sidecarInfo?.modelSwitchOnFollowup === true,
          durationMs: sidecarDurationMs, reason: sidecarReason,
        }

        if (agyNeedsNewSession && p.confirmNewSession !== true) {
          try { diagLog?.info?.('control_service', 'switch_model', { ...diagDecision, decision: 'new_session', state: 'confirmation_required', applied: false, ok: true }) } catch {}
          return persistResult({
            ok: true,
            applied: false,
            roomId,
            agent,
            previousModel: prevModel,
            requestedModel: resolved.canonicalModel,
            sessionId: prevSid,
            willStartNewSession: true,
            requiresConfirmNewSession: true,
          })
        }

        const nextSid = agyNeedsNewSession ? '' : (prevSid || '')
        store.run(
          `INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)
           ON CONFLICT(room_id,agent) DO UPDATE SET native_session_id=excluded.native_session_id,model=excluded.model,updated_at=excluded.updated_at`,
          roomId, agent, nextSid, resolved.canonicalModel, current?.workspace_cwd || null, nowFn()
        )
        try {
          diagLog?.info?.('control_service', 'switch_model', {
            ...diagDecision, decision: agyNeedsNewSession ? 'new_session' : 'reuse_session',
            applied: true, ok: true, model: resolved.canonicalModel, sessionId: nextSid || null,
          })
        } catch {}
        return persistResult({
          ok: true,
          applied: true,
          roomId,
          agent,
          previousModel: prevModel,
          model: resolved.canonicalModel,
          baseModel: resolved.baseModel,
          reasoningEffort: resolved.reasoningEffort,
          previousSessionId: prevSid,
          sessionId: nextSid || null,
          willStartNewSession: agyNeedsNewSession,
        })
      }

      if (action === 'new_session') {
        const roomId = validateRoom(p.roomId)
        const agent = validateAgent(p.agent)
        const active = activeTaskFor(roomId, agent)
        if (active) {
          throw controlError(409, 'SESSION_BUSY', `Agent ${agent} has an active task (${active.exec_status}) in room ${roomId}`, { activeTaskId: active.task_id })
        }
        const current = store.get('SELECT native_session_id, model, workspace_cwd FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent)
        let nextModel = current?.model || null
        if (p.model !== undefined && p.model !== null && String(p.model).trim()) {
          const catalog = await loadCatalog()
          nextModel = resolveAndValidateModel(agent, p.model, p.reasoningEffort, catalog.models).canonicalModel
        }
        const reset = store.resetSessionBinding(roomId, agent, { model: nextModel, now: nowFn() })
        const prevSid = reset.previousSessionId
        try {
          diagLog?.info?.('control_service', 'new_session', {
            roomId, agent, decision: 'new_session', reason: 'explicit_new_session', applied: true, ok: true,
            previousModel: current?.model || null, model: nextModel, previousSessionId: prevSid, sessionId: null,
          })
        } catch {}
        return persistResult({
          ok: true,
          roomId,
          agent,
          previousSessionId: prevSid,
          sessionId: null,
          model: nextModel,
          sessionState: reset.sessionState,
          bindingVersion: reset.bindingVersion,
          readyForNewSession: true,
        })
      }

      if (action === 'recover_session') {
        const roomId = validateRoom(p.roomId)
        const agent = validateAgent(p.agent)
        const rawMode = p.mode === undefined || p.mode === null ? 'manual' : p.mode
        if (rawMode !== 'manual' && rawMode !== 'auto') {
          throw controlError(400, 'INVALID_RECOVERY_MODE', `Invalid recovery mode: ${rawMode}`, { allowedValues: ['manual', 'auto'] })
        }
        if (!Number.isSafeInteger(p.expectedVersion) || p.expectedVersion < 1) {
          throw controlError(400, 'MISSING_EXPECTED_VERSION', 'expectedVersion must be a positive integer')
        }
        const current = store.getBinding(roomId, agent)
        if (!current) {
          throw controlError(404, 'BINDING_NOT_FOUND', `No session binding for ${agent} in ${roomId}`)
        }
        if (Number(current.binding_version) !== p.expectedVersion) {
          throw controlError(409, 'BINDING_VERSION_CONFLICT', `Binding version conflict for ${agent} in ${roomId}`, {
            currentVersion: current.binding_version,
          })
        }
        let trustedEvidence = {}
        if (rawMode === 'auto') {
          if (typeof verifyAutoRecovery !== 'function') {
            throw controlError(409, 'SESSION_RECOVERY_DENIED', `Auto recovery for ${agent} in ${roomId} requires trusted adapter verification`, {
              currentVersion: current.binding_version,
            })
          }
          const verified = await verifyAutoRecovery({
            roomId,
            agent,
            expectedVersion: p.expectedVersion,
            binding: current,
            requestedEvidence: p.evidence && typeof p.evidence === 'object' ? p.evidence : null,
          })
          if (!verified || typeof verified !== 'object') {
            throw controlError(409, 'SESSION_RECOVERY_DENIED', `Trusted adapter did not confirm auto recovery for ${agent} in ${roomId}`, {
              currentVersion: current.binding_version,
            })
          }
          trustedEvidence = verified
        }
        const rec = store.atomic(() => {
          const now = nowFn()
          const lost = store.all(`SELECT task_id FROM tasks t WHERE room_id=? AND target_agent=?
            AND exec_status='unknown' AND last_error_code='LEASE_LOST'
            AND NOT EXISTS (SELECT 1 FROM execution_slots s WHERE s.task_id=t.task_id AND s.expires_at>?)`, roomId, agent, now)
          for (const { task_id: id } of lost) {
            store.run('DELETE FROM execution_slots WHERE task_id=?', id)
            store.run(`UPDATE tasks SET exec_status='failed',last_error_code='LEASE_LOST_RECOVERED',
              current_attempt_id=NULL,recovery_needed=0,unknown_since=NULL,finished_at=?,updated_at=? WHERE task_id=?`, now, now, id)
            store.run('INSERT INTO task_events(task_id,event_type,evidence_json,created_at) VALUES(?,?,?,?)',
              id, 'failed', JSON.stringify({ timestamp: now, code: 'LEASE_LOST_RECOVERED' }), now)
          }
          const active = activeTaskFor(roomId, agent)
          if (active) throw controlError(409, 'SESSION_BUSY', 'Session is busy', { activeTaskId: active.task_id })
          const result = store.recoverSessionBinding(roomId, agent, {
            expectedVersion: p.expectedVersion, actor, mode: rawMode, evidence: trustedEvidence, now,
          })
          if (!result.recovered) throw controlError(result.status || 409, result.code || 'SESSION_RECOVERY_DENIED',
            'Cannot recover session: ' + result.reason, { currentVersion: result.currentVersion ?? null })
          return result
        })
        try {
          diagLog?.info?.('control_service', 'session.state_changed', {
            roomId, agent, state: rec.sessionState, reason: rawMode === 'auto' ? 'auto_recovered' : 'manual_recovered',
            sessionId: rec.binding?.native_session_id || null,
          })
        } catch {}
        return persistResult({
          ok: true,
          roomId,
          agent,
          previousState: rec.previousState,
          sessionState: rec.sessionState,
          bindingVersion: rec.bindingVersion,
          sessionId: rec.binding?.native_session_id || null,
          recovered: true,
          alreadyHealthy: Boolean(rec.alreadyHealthy),
        })
      }

      if (action === 'approval_decide') {
        const res = decideApproval(actor, p)
        return persistResult(res)
      }

      throw controlError(400, 'UNKNOWN_CONTROL_ACTION', `Unknown control action: ${action}`, {
        allowedValues: ['get_capabilities', 'switch_model', 'new_session', 'recover_session', 'approval_list', 'approval_decide'],
      })
    } catch (err) {
      const status = err?.status || 400
      const code = err?.code || 'CONTROL_ERROR'
      const result = { ok: false, status, code, error: err?.message || 'Control error', ...(err?.extra || {}) }
      try {
        diagLog?.[status >= 500 ? 'error' : 'warn']?.('control_service', 'control_failed', {
          action: typeof action === 'string' ? action : 'unknown', roomId: typeof p.roomId === 'string' ? p.roomId : null,
          agent: typeof p.agent === 'string' ? p.agent : null, status, code, error: redactDiagText(result.error),
        })
      } catch {}
      return persistResult(result)
    }
  }

  return { executeControl, createApproval, listApprovals, decideApproval }
}
