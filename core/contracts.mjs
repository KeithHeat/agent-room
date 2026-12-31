import { scrubSensitiveText } from './collab_workflows.mjs'

const fail = (code, status, message, extra = {}) => Object.assign(new Error(message), { code, status, ...extra })
const isText = (value) => typeof value === 'string' && value.trim().length > 0
const AGENTS = Object.freeze(['antigravity', 'codex', 'dsh', 'muse', 'keith'])
const SHA_RE = /^[0-9a-f]{7,40}$/i
const UPDATABLE_FIELDS = Object.freeze(['owner', 'baseCommit', 'participants', 'interfaces', 'acceptanceTests', 'summary'])

function requireText(value, field) {
  if (!isText(value)) throw fail('INVALID_CONTRACT', 400, `${field} is required`)
  return value.trim()
}

function sanitizeValue(value, depth = 0) {
  if (value == null) return value
  if (depth > 8) throw fail('INVALID_CONTRACT', 400, 'contract value is too deep')
  if (typeof value === 'string') return scrubSensitiveText(value, 4000)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeValue(item, depth + 1)
    return out
  }
  return String(value)
}

function normalizeAgent(value, field) {
  if (value === undefined) return undefined
  if (value == null) return null
  if (!isText(value)) throw fail('INVALID_AGENT', 400, `${field} must be a non-empty agent name`)
  const agent = value.trim()
  if (!AGENTS.includes(agent)) throw fail('INVALID_AGENT', 400, `${field} must be keith or one of antigravity, codex, dsh, muse`)
  return agent
}

function normalizeCommit(value, field, code, status = 400) {
  if (value === undefined) return undefined
  if (value == null) return null
  if (!isText(value) || !SHA_RE.test(value.trim())) throw fail(code, status, `${field} must be a valid git commit sha`)
  return value.trim()
}

function normalizeList(value, field) {
  if (value === undefined) return undefined
  if (value == null) return []
  const list = Array.isArray(value) ? value : [value]
  return list.map((item, idx) => {
    if (item == null) throw fail('INVALID_CONTRACT', 400, `${field}[${idx}] must not be null`)
    return sanitizeValue(item, 1)
  })
}

function normalizeInterfaces(value) {
  if (value === undefined) return undefined
  if (value == null) return []
  if (typeof value === 'string') return scrubSensitiveText(value, 4000)
  if (typeof value !== 'object') throw fail('INVALID_CONTRACT', 400, 'interfaces must be a string, array or object')
  return sanitizeValue(value, 1)
}

function normalizeTests(value) {
  if (value === undefined) return undefined
  if (value == null) return []
  const list = Array.isArray(value) ? value : [value]
  const out = []
  for (let idx = 0; idx < list.length; idx++) {
    const item = list[idx]
    if (typeof item === 'string') {
      const text = scrubSensitiveText(item, 1000)
      if (!text) throw fail('INVALID_CONTRACT', 400, `acceptanceTests[${idx}] must not be empty`)
      out.push(text)
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const clean = sanitizeValue(item, 1)
      if (!Object.keys(clean).length) throw fail('INVALID_CONTRACT', 400, `acceptanceTests[${idx}] must not be empty`)
      out.push(clean)
    } else {
      throw fail('INVALID_CONTRACT', 400, `acceptanceTests[${idx}] must be a string or object`)
    }
  }
  return out
}

function normalizeSummary(value) {
  if (value === undefined) return undefined
  if (value == null) return null
  if (typeof value !== 'string') throw fail('INVALID_CONTRACT', 400, 'summary must be a string')
  return scrubSensitiveText(value, 4000)
}

function resolveVersion(store, contractId, version, { allowMissing = false } = {}) {
  if (version === undefined || version === null) {
    if (allowMissing) return null
    const latest = store.getContract(contractId)
    if (!latest) throw fail('CONTRACT_NOT_FOUND', 404, `contract ${contractId} does not exist`)
    return latest.version
  }
  if (!Number.isSafeInteger(version) || version < 1) throw fail('INVALID_CONTRACT', 400, 'version must be a positive integer')
  return version
}
const isStore = (value) => Boolean(value) && typeof value.saveContract === 'function' && typeof value.getContract === 'function'

function normalizeFields(raw) {
  const out = {}
  if (raw.version !== undefined) {
    if (raw.version === null) out.version = null
    else if (!Number.isSafeInteger(raw.version) || raw.version < 1) throw fail('INVALID_CONTRACT', 400, 'version must be a positive integer')
    else out.version = raw.version
  }
  const owner = normalizeAgent(raw.owner, 'owner')
  if (owner !== undefined) out.owner = owner
  const baseCommit = normalizeCommit(raw.baseCommit, 'baseCommit', 'INVALID_CONTRACT', 400)
  if (baseCommit !== undefined) out.baseCommit = baseCommit
  const participants = raw.participants
  if (participants !== undefined) {
    if (participants == null) out.participants = []
    else if (!Array.isArray(participants)) throw fail('INVALID_CONTRACT', 400, 'participants must be an array')
    else out.participants = participants.map((item, idx) => requireText(item, `participants[${idx}]`))
  }
  const interfaces = normalizeInterfaces(raw.interfaces)
  if (interfaces !== undefined) out.interfaces = interfaces
  const acceptanceTests = normalizeTests(raw.acceptanceTests)
  if (acceptanceTests !== undefined) out.acceptanceTests = acceptanceTests
  const summary = normalizeSummary(raw.summary)
  if (summary !== undefined) out.summary = summary
  return out
}

function affectedTasksFor(store, contractId) {
  const taskRows = store.all(
    'SELECT task_id,target_agent,room_id,title,exec_status,collab_state,contract_id,contract_version FROM tasks WHERE contract_id=? ORDER BY created_at',
    contractId,
  )
  const ctxRows = store.all('SELECT task_id,room_id,contract_id,contract_version FROM task_contexts WHERE contract_id=?', contractId)
  const map = new Map()
  for (const task of taskRows) {
    map.set(task.task_id, {
      taskId: task.task_id,
      targetAgent: task.target_agent ?? null,
      roomId: task.room_id ?? null,
      title: task.title ?? null,
      execStatus: task.exec_status ?? null,
      collabState: task.collab_state ?? null,
      contractVersion: task.contract_version ?? null,
    })
  }
  for (const ctx of ctxRows) {
    if (map.has(ctx.task_id)) continue
    const task = typeof store.getTask === 'function' ? store.getTask(ctx.task_id) : null
    map.set(ctx.task_id, {
      taskId: ctx.task_id,
      targetAgent: task?.target_agent ?? null,
      roomId: task?.room_id ?? ctx.room_id ?? null,
      title: task?.title ?? null,
      execStatus: task?.exec_status ?? null,
      collabState: task?.collab_state ?? null,
      contractVersion: ctx.contract_version ?? task?.contract_version ?? null,
    })
  }
  return [...map.values()]
}

function createWithStore(store, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('INVALID_CONTRACT', 400, 'input must be an object')
  const contractId = requireText(input.contractId, 'contractId')
  const owner = normalizeAgent(input.owner, 'owner')
  if (!isText(owner)) throw fail('INVALID_CONTRACT', 400, 'owner is required')
  let version
  if (input.version !== undefined) {
    if (!Number.isSafeInteger(input.version) || input.version < 1) throw fail('INVALID_CONTRACT', 400, 'version must be a positive integer')
    version = input.version
  } else {
    const existing = store.listContracts({ contractId })
    version = existing.reduce((max, item) => Math.max(max, Number(item.version) || 0), 0) + 1
  }
  if (store.getContract(contractId, version)) throw fail('CONTRACT_VERSION_EXISTS', 409, `contract ${contractId}@${version} already exists`)
  const fields = normalizeFields(input)
  const baseCommit = normalizeCommit(input.baseCommit, 'baseCommit', 'INVALID_CONTRACT', 400)
  const contract = store.saveContract({
    contractId,
    version,
    status: 'draft',
    owner,
    baseCommit: baseCommit ?? null,
    frozenCommit: null,
    participants: fields.participants ?? [],
    interfaces: fields.interfaces ?? [],
    acceptanceTests: fields.acceptanceTests ?? [],
    summary: fields.summary ?? null,
    diff: {},
    frozenAt: null,
  })
  return contract
}

function updateWithStore(store, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('INVALID_CONTRACT', 400, 'input must be an object')
  const contractId = requireText(input.contractId, 'contractId')
  const version = resolveVersion(store, contractId, input.version)
  const existing = store.getContract(contractId, version)
  if (!existing) throw fail('CONTRACT_NOT_FOUND', 404, `contract ${contractId}@${version} does not exist`)
  if (input.actor !== undefined) normalizeAgent(input.actor, 'actor')
  if (existing.status !== 'draft') throw fail('CONTRACT_ALREADY_FROZEN', 409, `contract ${contractId}@${version} is ${existing.status} and cannot be modified`)
  const patch = normalizeFields(input)
  const changedFields = []
  const fieldDiffs = {}
  for (const key of UPDATABLE_FIELDS) {
    if (patch[key] === undefined) continue
    const before = existing[key] ?? null
    const after = patch[key] ?? null
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changedFields.push(key)
      fieldDiffs[key] = { from: before, to: after }
    }
  }
  const now = Date.now()
  const diff = { changedFields, fields: fieldDiffs, generatedAt: now }
  const updated = store.saveContract({
    contractId,
    version,
    ...patch,
    diff: changedFields.length ? diff : (existing.diff ?? null),
  })
  const affectedTasks = affectedTasksFor(store, contractId)
  const result = {
    contract: updated,
    diff: changedFields.length ? diff : (existing.diff ?? null),
    affectedTasks,
    affectedTaskIds: affectedTasks.map((item) => item.taskId),
  }
  return result
}

function freezeWithStore(store, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('INVALID_CONTRACT_FREEZE', 400, 'input must be an object')
  const contractId = requireText(input.contractId, 'contractId')
  const version = resolveVersion(store, contractId, input.version)
  if (input.actor !== undefined) normalizeAgent(input.actor, 'actor')
  const existing = store.getContract(contractId, version)
  if (!existing) throw fail('CONTRACT_NOT_FOUND', 404, `contract ${contractId}@${version} does not exist`)
  if (existing.status !== 'draft') throw fail('CONTRACT_ALREADY_FROZEN', 409, `contract ${contractId}@${version} is already ${existing.status}`)
  const frozenCommit = normalizeCommit(input.frozenCommit, 'frozenCommit', 'INVALID_CONTRACT_FREEZE', 400)
  if (!isText(frozenCommit)) throw fail('INVALID_CONTRACT_FREEZE', 400, 'frozenCommit is required and must be a valid git commit sha')
  const testsInput = input.acceptanceTests !== undefined ? normalizeTests(input.acceptanceTests) : existing.acceptanceTests
  const acceptanceTests = Array.isArray(testsInput) ? testsInput : []
  if (!acceptanceTests.length) throw fail('INVALID_CONTRACT_FREEZE', 400, 'freezing a contract requires at least one acceptance test')
  const now = Date.now()
  return store.atomic(() => {
    const olderFrozen = store.listContracts({ contractId, status: 'frozen' })
    for (const older of olderFrozen) {
      if (older.version === version) continue
      store.saveContract({ contractId, version: older.version, status: 'superseded' }, { now })
    }
    return store.saveContract({
      contractId,
      version,
      status: 'frozen',
      frozenCommit,
      acceptanceTests,
      frozenAt: now,
    }, { now })
  })
}

function getWithStore(store, contractId, version = null) {
  if (!isText(contractId)) throw fail('INVALID_CONTRACT', 400, 'contractId is required')
  if (version != null && (!Number.isSafeInteger(version) || version < 1)) throw fail('INVALID_CONTRACT', 400, 'version must be a positive integer')
  return store.getContract(contractId.trim(), version ?? null)
}

function listWithStore(store, filter = {}) {
  if (filter == null) filter = {}
  if (typeof filter !== 'object' || Array.isArray(filter)) throw fail('INVALID_CONTRACT', 400, 'filter must be an object')
  const contractId = isText(filter.contractId) ? filter.contractId.trim() : null
  const status = isText(filter.status) ? filter.status.trim() : null
  return store.listContracts({ contractId, status })
}

export function createContractService({ store, onContractChanged = null } = {}) {
  if (!isStore(store)) throw new Error('contract service requires a store with saveContract/getContract/listContracts')
  const notify = (result) => {
    if (typeof onContractChanged === 'function') {
      try { onContractChanged(result) } catch { /* 通知回调失败不阻断契约事务 */ }
    }
  }
  const updateContract = (input = {}) => {
    const result = updateWithStore(store, input)
    if (result.diff && Array.isArray(result.diff.changedFields) && result.diff.changedFields.length && result.affectedTasks.length) notify(result)
    return result
  }
  return {
    createContract: (input = {}) => createWithStore(store, input),
    updateContract,
    freezeContract: (input = {}) => freezeWithStore(store, input),
    getContract: (contractId, version = null) => getWithStore(store, contractId, version),
    listContracts: (filter = {}) => listWithStore(store, filter),
  }
}

export function createContract(store, input = {}) {
  if (!isStore(store)) throw new Error('createContract requires a store as the first argument')
  return createWithStore(store, input)
}
export function updateContract(store, input = {}) {
  if (!isStore(store)) throw new Error('updateContract requires a store as the first argument')
  return updateWithStore(store, input)
}
export function freezeContract(store, input = {}) {
  if (!isStore(store)) throw new Error('freezeContract requires a store as the first argument')
  return freezeWithStore(store, input)
}
export function getContract(store, contractId, version = null) {
  if (!isStore(store)) throw new Error('getContract requires a store as the first argument')
  return getWithStore(store, contractId, version)
}
export function listContracts(store, filter = {}) {
  if (!isStore(store)) throw new Error('listContracts requires a store as the first argument')
  return listWithStore(store, filter)
}
