import { scrubSensitiveText } from './collab_workflows.mjs'

const fail = (code, status, message, extra = {}) => Object.assign(new Error(message), { code, status, ...extra })
const isText = (value) => typeof value === 'string' && value.trim().length > 0
const REVIEWERS = Object.freeze(['keith', 'antigravity', 'codex', 'dsh', 'muse'])
const MAX_DEPTH = 8

export function sanitizeContextValue(value, depth = 0) {
  if (value == null) return value
  if (depth > MAX_DEPTH) throw fail('VALIDATION_ERROR', 400, 'task context nested value is too deep')
  if (typeof value === 'string') return scrubSensitiveText(value, 4000)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => sanitizeContextValue(item, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeContextValue(item, depth + 1)
    return out
  }
  return String(value)
}

const pick = (source, ...keys) => {
  for (const key of keys) if (source[key] !== undefined) return source[key]
  return undefined
}
const stringField = (value, field, maxLen = 4000) => {
  if (value == null) return null
  if (typeof value !== 'string') throw fail('VALIDATION_ERROR', 400, `${field} must be a string`)
  return scrubSensitiveText(value, maxLen)
}
const listField = (value, field, maxLen = 1000) => {
  if (value == null) return null
  const list = Array.isArray(value) ? value : [value]
  return list.map((item, idx) => {
    if (item == null) throw fail('VALIDATION_ERROR', 400, `${field}[${idx}] must not be null`)
    if (typeof item === 'string') return scrubSensitiveText(item, maxLen)
    if (typeof item === 'number' || typeof item === 'boolean') return item
    if (typeof item === 'object') return sanitizeContextValue(item, 1)
    throw fail('VALIDATION_ERROR', 400, `${field}[${idx}] is invalid`)
  })
}

function normalizePacket(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('VALIDATION_ERROR', 400, 'packet must be an object')
  const out = {}
  const goal = pick(raw, 'goal', 'objective')
  if (goal !== undefined) out.goal = stringField(goal, 'goal', 4000)
  const baseCommit = pick(raw, 'baseCommit', 'base', 'baselineCommit')
  if (baseCommit !== undefined) out.baseCommit = stringField(baseCommit, 'baseCommit', 200)
  const branch = raw.branch
  if (branch !== undefined) out.branch = stringField(branch, 'branch', 200)
  const worktreePath = pick(raw, 'worktreePath', 'worktree')
  if (worktreePath !== undefined) out.worktreePath = stringField(worktreePath, 'worktreePath', 500)
  const writeScope = pick(raw, 'writeScope', 'exactWriteScope', 'scope')
  if (writeScope !== undefined) out.writeScope = listField(writeScope, 'writeScope', 300)
  const nonGoals = pick(raw, 'nonGoals', 'doNot', 'notDoing')
  if (nonGoals !== undefined) out.nonGoals = listField(nonGoals, 'nonGoals', 500)
  const earlyStopRules = pick(raw, 'earlyStopRules', 'earlyStop', 'stopConditions')
  if (earlyStopRules !== undefined) out.earlyStopRules = listField(earlyStopRules, 'earlyStopRules', 500)
  const verifyCommands = pick(raw, 'verifyCommands', 'verify', 'acceptanceCommands')
  if (verifyCommands !== undefined) out.verifyCommands = listField(verifyCommands, 'verifyCommands', 500)
  const reviewerAgent = pick(raw, 'reviewerAgent', 'reviewer')
  if (reviewerAgent !== undefined) {
    if (reviewerAgent != null && (!isText(reviewerAgent) || !REVIEWERS.includes(reviewerAgent.trim()))) {
      throw fail('INVALID_AGENT', 400, 'reviewerAgent must be keith or one of antigravity, codex, dsh, muse')
    }
    out.reviewerAgent = reviewerAgent == null ? null : reviewerAgent.trim()
  }
  if (raw.stage !== undefined) {
    if (raw.stage != null && !isText(raw.stage)) throw fail('VALIDATION_ERROR', 400, 'stage must be a non-empty string')
    out.stage = raw.stage == null ? null : raw.stage.trim()
  }
  const contractId = pick(raw, 'contractId', 'contract_id')
  if (contractId !== undefined) out.contractId = stringField(contractId, 'contractId', 200)
  const contractVersion = pick(raw, 'contractVersion', 'contract_version')
  if (contractVersion !== undefined) {
    if (contractVersion != null && (!Number.isSafeInteger(contractVersion) || contractVersion < 1)) {
      throw fail('VALIDATION_ERROR', 400, 'contractVersion must be a positive integer')
    }
    out.contractVersion = contractVersion == null ? null : contractVersion
  }
  if (raw.decisions !== undefined) out.decisions = listField(raw.decisions, 'decisions', 1000)
  const upstreamCommits = pick(raw, 'upstreamCommits', 'upstream_commits')
  if (upstreamCommits !== undefined) out.upstreamCommits = listField(upstreamCommits, 'upstreamCommits', 200)
  const lastTestResult = pick(raw, 'lastTestResult', 'last_test_result')
  if (lastTestResult !== undefined) {
    if (lastTestResult != null && typeof lastTestResult !== 'string' && typeof lastTestResult !== 'number' && typeof lastTestResult !== 'boolean' && typeof lastTestResult !== 'object') {
      throw fail('VALIDATION_ERROR', 400, 'lastTestResult is invalid')
    }
    out.lastTestResult = lastTestResult == null ? null : (typeof lastTestResult === 'string'
      ? scrubSensitiveText(lastTestResult, 2000)
      : sanitizeContextValue(lastTestResult))
  }
  if (raw.blockers !== undefined) out.blockers = listField(raw.blockers, 'blockers', 1000)
  const reviewFeedback = pick(raw, 'reviewFeedback', 'review_feedback')
  if (reviewFeedback !== undefined) out.reviewFeedback = listField(reviewFeedback, 'reviewFeedback', 1000)
  return out
}

function upsertWithStore(store, input = {}, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('VALIDATION_ERROR', 400, 'input must be an object')
  if (!isText(input.taskId)) throw fail('VALIDATION_ERROR', 400, 'taskId is required')
  const taskId = input.taskId.trim()
  if (input.roomId !== undefined && input.roomId !== null && !isText(input.roomId)) throw fail('VALIDATION_ERROR', 400, 'roomId must be a non-empty string')
  let packetSource = {}
  if (input.packet !== undefined) {
    if (!input.packet || typeof input.packet !== 'object' || Array.isArray(input.packet)) throw fail('VALIDATION_ERROR', 400, 'packet must be an object')
    packetSource = { ...input.packet }
  }
  const rest = { ...input }
  delete rest.taskId; delete rest.roomId; delete rest.packet
  packetSource = { ...packetSource, ...rest }
  const fields = normalizePacket(packetSource)
  const existingCtx = store.getTaskContext(taskId)
  const task = typeof store.getTask === 'function' ? store.getTask(taskId) : null
  const roomId = isText(input.roomId) ? input.roomId.trim() : (task?.room_id || existingCtx?.roomId || null)
  if (!isText(roomId)) throw fail('VALIDATION_ERROR', 400, 'roomId is required')
  const data = { roomId }
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'stage' && value == null) continue
    if (value !== undefined) data[key] = value
  }
  if (!isText(data.goal) && !isText(existingCtx?.goal)) throw fail('VALIDATION_ERROR', 400, 'packet.goal is required')
  return store.saveTaskContext(taskId, data, options)
}

function getWithStore(store, taskId) {
  if (!isText(taskId)) throw fail('VALIDATION_ERROR', 400, 'taskId is required')
  return store.getTaskContext(taskId.trim()) || null
}

function formatList(items) {
  if (!Array.isArray(items) || !items.length) return '（无）'
  return items.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join('；')
}

function buildInjectionWithStore(store, taskId) {
  const context = getWithStore(store, taskId)
  if (!context) return ''
  const task = typeof store.getTask === 'function' ? store.getTask(context.taskId) : null
  const lines = []
  lines.push(`【任务上下文注入 · ${context.taskId}】`)
  if (task?.title) lines.push(`- 任务标题：${task.title}`)
  lines.push(`- 阶段：${context.stage || 'pending'}`)
  lines.push(`- 目标与基线：${context.goal}`)
  if (context.baseCommit) lines.push(`- 基线提交：${context.baseCommit}`)
  if (context.branch) lines.push(`- 分支：${context.branch}`)
  if (context.worktreePath) lines.push(`- 工作树：${context.worktreePath}`)
  lines.push(`- 精确写域：${formatList(context.writeScope)}`)
  lines.push(`- 不做清单：${formatList(context.nonGoals)}`)
  lines.push(`- 早停约束：${formatList(context.earlyStopRules)}`)
  lines.push(`- 验收命令：${formatList(context.verifyCommands)}`)
  lines.push(`- 独立验收人：${context.reviewerAgent || '（未指定）'}`)
  if (context.contractId) lines.push(`- 关联契约：${context.contractId}${context.contractVersion != null ? `@v${context.contractVersion}` : ''}`)
  if (Array.isArray(context.decisions) && context.decisions.length) lines.push(`- 已确认决策：${formatList(context.decisions)}`)
  if (Array.isArray(context.upstreamCommits) && context.upstreamCommits.length) lines.push(`- 上游提交：${formatList(context.upstreamCommits)}`)
  if (context.lastTestResult != null) lines.push(`- 最近测试结果：${typeof context.lastTestResult === 'string' ? context.lastTestResult : JSON.stringify(context.lastTestResult)}`)
  if (Array.isArray(context.blockers) && context.blockers.length) lines.push(`- 阻塞项：${formatList(context.blockers)}`)
  if (Array.isArray(context.reviewFeedback) && context.reviewFeedback.length) lines.push(`- 评审与退回意见：${formatList(context.reviewFeedback)}`)
  return scrubSensitiveText(lines.join('\n'), 12000)
}

export function createTaskContextService({ store } = {}) {
  if (!store || typeof store.saveTaskContext !== 'function' || typeof store.getTaskContext !== 'function') {
    throw new Error('task_context service requires a store with saveTaskContext/getTaskContext')
  }
  return {
    upsertTaskContext: (input = {}, options) => upsertWithStore(store, input, options),
    getTaskContext: (taskId) => getWithStore(store, taskId),
    buildContextInjection: (taskId) => buildInjectionWithStore(store, taskId),
  }
}

const isStore = (value) => Boolean(value) && typeof value.saveTaskContext === 'function' && typeof value.getTaskContext === 'function'

export function upsertTaskContext(storeOrInput, input, options) {
  if (isStore(storeOrInput)) return upsertWithStore(storeOrInput, input, options)
  throw new Error('upsertTaskContext requires a store: createTaskContextService({ store }) or pass store as the first argument')
}
export function getTaskContext(storeOrTaskId, taskId) {
  if (isStore(storeOrTaskId)) return getWithStore(storeOrTaskId, taskId)
  throw new Error('getTaskContext requires a store: createTaskContextService({ store }) or pass store as the first argument')
}
export function buildContextInjection(storeOrTaskId, taskId) {
  if (isStore(storeOrTaskId)) return buildInjectionWithStore(storeOrTaskId, taskId)
  throw new Error('buildContextInjection requires a store: createTaskContextService({ store }) or pass store as the first argument')
}
