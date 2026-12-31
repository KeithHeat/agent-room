import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { defaultDiagnosticLogger, redactDiagText } from '../../core/diagnostic_log.mjs'

const execFileAsync = promisify(execFile)
const AGY_RUNTIME_FILE = process.env.KEITH_BROKER_AGY_RUNTIME_FILE || fileURLToPath(new URL('../../secrets/agy-runtime.json', import.meta.url))

function resolveAgyRuntime() {
  let cfg = {}
  try { if (fs.existsSync(AGY_RUNTIME_FILE)) cfg = JSON.parse(fs.readFileSync(AGY_RUNTIME_FILE, 'utf8')) } catch {}
  return {
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || cfg.ANTIGRAVITY_LS_ADDRESS || '',
    csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || cfg.ANTIGRAVITY_CSRF_TOKEN || '',
    agentApiExe: process.env.ANTIGRAVITY_AGENTAPI_EXE || cfg.ANTIGRAVITY_AGENTAPI_EXE || '',
    projectId: cfg.ANTIGRAVITY_PROJECT_ID || process.env.ANTIGRAVITY_PROJECT_ID || '',
  }
}

export const ANTIGRAVITY_CAPABILITIES = {
  tray_receive: true, tray_execute: true, lockscreen_execute: true, background_new_session: true,
  no_focus_steal: true, resume_session: true, steer: true, parallel: true, real_completion_event: true,
  auto_return: true, native_desktop_visible: true, model_switch_on_create: true,
  model_switch_on_followup: Boolean(process.env.ANTIGRAVITY_IS_SIDECAR), cancel_task: false,
}

export const DEFAULT_ANTIGRAVITY_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }),
  Object.freeze({ id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (Extra)' }),
  Object.freeze({ id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' }),
  Object.freeze({ id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' }),
  Object.freeze({ id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' }),
  Object.freeze({ id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' }),
  Object.freeze({ id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' }),
  Object.freeze({ id: 'gemini-helium-high', label: 'Gemini Helium (High)' }),
  Object.freeze({ id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' }),
  Object.freeze({ id: 'gemini-helium-low', label: 'Gemini Helium (Low)' }),
  Object.freeze({ id: 'gemini-helium-tiered-high', label: 'Gemini Helium Tiered (High)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (Extra)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-tiered-high', label: 'Gemini Hydrogen Tiered (High)' }),
  Object.freeze({ id: 'gemini-4-hydrogen-tiered-xhigh', label: 'Gemini Hydrogen Tiered (Extra)' }),
  Object.freeze({ id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' }),
  Object.freeze({ id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' }),
  Object.freeze({ id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' }),
  Object.freeze({ id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' }),
  Object.freeze({ id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' }),
  Object.freeze({ id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' }),
  Object.freeze({ id: 'gemini-3.8-flash-tiered', label: 'Gemini 3.8 Flash Tiered' }),
  Object.freeze({ id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' }),
])

const AGY_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh']
const AGY_EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra' }
const AGY_EFFORT_RE = /-(low|medium|high|xhigh)$/i

export function getAntigravityModelFamily(modelId) {
  const s = String(modelId || '').trim().toLowerCase()
  return s ? s.replace(AGY_EFFORT_RE, '') : ''
}

export function groupAntigravityModels(flatModels = DEFAULT_ANTIGRAVITY_MODELS) {
  const byFamily = new Map()
  for (const m of flatModels) {
    if (!m || typeof m.id !== 'string' || !m.id) continue
    const match = m.id.match(AGY_EFFORT_RE)
    const familyId = match ? m.id.slice(0, -match[0].length) : m.id
    const effortId = match ? match[1].toLowerCase() : null
    const baseLabel = String(m.label || m.id).replace(/\s*\((Low|Medium|High|Extra|XHigh)\)\s*$/i, '').trim()
    let group = byFamily.get(familyId)
    if (!group) {
      group = { id: familyId, label: baseLabel || familyId, defaultEffort: null, efforts: [] }
      byFamily.set(familyId, group)
    }
    if (effortId) {
      if (!group.efforts.some((e) => e.id === effortId)) {
        group.efforts.push({ id: effortId, label: AGY_EFFORT_LABELS[effortId] || effortId, modelId: m.id })
      }
      if (!group.defaultEffort) group.defaultEffort = effortId
    }
  }
  for (const g of byFamily.values()) {
    g.efforts.sort((a, b) => AGY_EFFORT_ORDER.indexOf(a.id) - AGY_EFFORT_ORDER.indexOf(b.id))
  }
  return [...byFamily.values()]
}

export async function fetchAntigravityModels() {
  return groupAntigravityModels(DEFAULT_ANTIGRAVITY_MODELS)
}

export const getTranscriptPath = (cid) =>
  path.join(os.homedir(), '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl')

export function readLatestPlannerResponse(conversationId, minStepIndex = -1) {
  const filePath = getTranscriptPath(conversationId)
  if (!fs.existsSync(filePath)) return null
  let latest = null
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const e = JSON.parse(line)
      if (e.type === 'PLANNER_RESPONSE' && e.status === 'DONE' && typeof e.step_index === 'number' &&
          e.step_index > minStepIndex && typeof e.content === 'string' && e.content.trim()) {
        latest = { stepIndex: e.step_index, model: e.model || null, content: e.content.trim(), createdAt: e.created_at || new Date().toISOString() }
      }
    } catch {}
  }
  return latest
}

export async function callConversationService(method, body = {}, { signal, runtime: rt = resolveAgyRuntime(), fetchImpl = fetch } = {}) {
  if (!rt.lsAddress || !rt.csrfToken) throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN')
  const res = await fetchImpl(`http://${rt.lsAddress}/product.v1.ConversationService/${method}`, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': rt.csrfToken },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw Object.assign(new Error(`ConversationService/${method} HTTP ${res.status}`), { httpStatus: Number.isFinite(Number(res.status)) ? Number(res.status) : null, code: 'CONVERSATION_HTTP_ERROR' })
  return res.json()
}


const AGENTAPI_ERROR_MAX = 500
const PROMPT_REDACT_MIN = 16
const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim()

// 失败详情只取 LS 的真实输出。execFile 的 err.message 含完整命令行与 prompt，绝不复用。
export function formatAgentApiError(err, { prompt = '', csrfToken = '' } = {}) {
  const streams = [err?.stdout, err?.stderr].map((v) => (v == null ? '' : String(v))).filter((t) => t.trim())
  let detail = ''
  for (const stream of streams) {
    const text = stream.trim()
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && parsed.error) {
        detail = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error)
        break
      }
    } catch {}
  }
  if (!detail) detail = oneLine(streams[0] ?? '')
  detail = oneLine(detail)
  if (csrfToken) detail = detail.split(String(csrfToken)).join('[redacted]')
  detail = detail.replace(/(csrf[_-]?token["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[redacted]')
  const exactPrompt = String(prompt || '')
  for (const variant of [exactPrompt, oneLine(exactPrompt)]) {
    if (variant.length >= PROMPT_REDACT_MIN) detail = detail.split(variant).join('[prompt omitted]')
  }
  if (!detail) detail = 'no error output'
  const code = err?.code ?? (err?.killed ? 'timeout' : 'unknown')
  const prefix = `agentapi send-message failed (code=${code}): `
  const room = AGENTAPI_ERROR_MAX - prefix.length
  if (detail.length > room) detail = detail.slice(0, room - 1) + '…'
  return prefix + detail
}

export const AGY_SIDECAR_BASE_URL = process.env.KEITH_AGY_SIDECAR_URL || 'http://127.0.0.1:18868'
const DEFAULT_BROKER_KEY_FILE = fileURLToPath(new URL('../../secrets/broker.key', import.meta.url))
const AGY_SIDECAR_PROBE_TIMEOUT_MS = 400
const sidecarOffline = (hasRuntime = false) => ({ online: false, modelSwitchOnFollowup: false, hasRuntime })

function readSidecarBrokerKey(brokerKeyPath) {
  try { return fs.readFileSync(brokerKeyPath || process.env.KEITH_BROKER_KEY || DEFAULT_BROKER_KEY_FILE, 'utf8').trim() } catch { return '' }
}

const SIDECAR_TIMED_OUT = Symbol('sidecar-timeout')
function raceSidecarAbort(promise, signal) {
  if (!signal) return Promise.resolve(promise)
  if (signal.aborted) return Promise.reject(signal.reason || new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(signal.reason || new Error('aborted')) }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then((value) => { cleanup(); resolve(value) }, (err) => { cleanup(); reject(err) })
  })
}

export async function inspectAntigravitySidecar({
  baseUrl = AGY_SIDECAR_BASE_URL, brokerKeyPath, fetchImpl = fetch, timeoutMs = AGY_SIDECAR_PROBE_TIMEOUT_MS, signal,
  diagLog = defaultDiagnosticLogger,
} = {}) {
  const startedAt = Date.now()
  const key = readSidecarBrokerKey(brokerKeyPath)
  const diag = (level, data) => {
    try { diagLog?.[level]?.('antigravity_adapter', 'sidecar_health_failed', { operation: '/health', method: 'GET', route: '/health', ...data, durationMs: Math.max(0, Date.now() - startedAt), error: redactDiagText(data.error, { secrets: [key] }) }) } catch {}
  }
  if (!key) { diag('warn', { status: null, code: 'BROKER_KEY_UNAVAILABLE', error: 'broker key unavailable' }); return sidecarOffline() }
  const waitMs = Math.max(1, Number(timeoutMs) || AGY_SIDECAR_PROBE_TIMEOUT_MS)
  const ctrl = new AbortController()
  let timer
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => { ctrl.abort(new Error('timeout')); resolve(SIDECAR_TIMED_OUT) }, waitMs)
  })
  const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  try {
    const work = (async () => {
      const res = await fetchImpl(`${String(baseUrl || AGY_SIDECAR_BASE_URL).replace(/\/+$/, '')}/health`, {
        method: 'GET', headers: { Authorization: `Bearer ${key}` }, signal: combined,
      })
      const ok = res?.ok === true || (res?.ok === undefined && Number(res?.status) >= 200 && Number(res?.status) < 300)
      const status = Number.isFinite(Number(res?.status)) ? Number(res.status) : null
      if (!ok) { diag(status >= 500 ? 'error' : 'warn', { status, code: 'HEALTH_HTTP_ERROR', error: `HTTP ${status ?? 'unknown'}` }); return sidecarOffline() }
      const data = await res.json()
      if (data?.mode !== 'antigravity-sidecar' || data?.ok === false) { diag('warn', { status, code: 'INVALID_HEALTH_RESPONSE', error: 'sidecar health did not confirm expected mode' }); return sidecarOffline() }
      return { online: true, modelSwitchOnFollowup: Boolean(data.modelSwitchOnFollowup), pid: data.pid, hasRuntime: data.hasRuntime === true }
    })()
    const result = await Promise.race([work, timedOut])
    if (result === SIDECAR_TIMED_OUT) { diag('error', { status: null, code: 'TIMEOUT', error: `health probe timed out after ${waitMs}ms` }); return sidecarOffline() }
    return result
  } catch (err) {
    diag('error', { status: null, code: signal?.aborted ? 'ABORTED' : 'REQUEST_FAILED', error: err?.message || String(err) })
    return sidecarOffline()
  } finally { clearTimeout(timer) }
}
export async function probeAntigravitySidecar({
  baseUrl = AGY_SIDECAR_BASE_URL, brokerKeyPath, fetchImpl = fetch, timeoutMs = AGY_SIDECAR_PROBE_TIMEOUT_MS, diagLog = defaultDiagnosticLogger,
} = {}) {
  const info = await inspectAntigravitySidecar({ baseUrl, brokerKeyPath, fetchImpl, timeoutMs, diagLog })
  if (!info.online) return { online: false, modelSwitchOnFollowup: false }
  return { online: true, modelSwitchOnFollowup: info.modelSwitchOnFollowup, pid: info.pid }
}

async function callAntigravitySidecar({
  baseUrl = AGY_SIDECAR_BASE_URL, path: route, body, brokerKeyPath, fetchImpl = fetch, signal,
  diagLog = defaultDiagnosticLogger,
} = {}) {
  const startedAt = Date.now()
  const key = readSidecarBrokerKey(brokerKeyPath)
  const diag = (level, data) => {
    try { diagLog?.[level]?.('antigravity_adapter', 'sidecar_call_failed', { method: 'POST', route, ...data, durationMs: Math.max(0, Date.now() - startedAt), error: redactDiagText(data.error, { secrets: [key] }) }) } catch {}
  }
  if (!key) { diag('warn', { status: null, code: 'BROKER_KEY_UNAVAILABLE', error: 'broker key unavailable' }); return { unavailable: true } }
  try {
    const result = await raceSidecarAbort((async () => {
      const res = await fetchImpl(`${String(baseUrl || AGY_SIDECAR_BASE_URL).replace(/\/+$/, '')}${route}`, {
        method: 'POST', signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      if (!res) return null
      const status = Number(res.status) || 200
      const ok = res.ok === true || (res.ok === undefined && status >= 200 && status < 300)
      let data = null
      try { data = await res.json() } catch {}
      return { res, status, ok, data }
    })(), signal)
    if (!result) { diag('warn', { status: null, code: 'NO_RESPONSE', error: 'sidecar returned no response' }); return { unavailable: true } }
    const { status, ok, data } = result
    if (!ok || data?.ok !== true) {
      const code = typeof data?.code === 'string' && data.code ? data.code : !ok ? 'HTTP_ERROR' : 'UNSUCCESSFUL_RESPONSE'
      const error = typeof data?.error === 'string' && data.error ? data.error : typeof data?.message === 'string' && data.message ? data.message : !ok ? `HTTP ${status}` : 'sidecar response was not ok'
      diag(status >= 500 || ok ? 'error' : 'warn', { status, code, error })
      if (!ok && [401, 403, 404, 503].includes(status)) return { unavailable: true, status, data }
      return { ok: false, status, data }
    }
    return { ok: true, status, data }
  } catch (err) {
    diag(signal?.aborted ? 'warn' : 'error', { status: null, code: signal?.aborted ? 'ABORTED' : 'REQUEST_FAILED', error: err?.message || String(err) })
    if (signal?.aborted) throw err
    return { unavailable: true }
  }
}
function sidecarFailure(data, fallback) {
  const message = typeof data?.error === 'string' && data.error ? data.error.slice(0, 500) : fallback
  return new Error(message)
}

export const ANTIGRAVITY_ADAPTER = {
  name: 'antigravity', adapterType: 'local-inproc', capabilities: ANTIGRAVITY_CAPABILITIES,
  executeTask: executeAntigravityTask, probeSessionState,
}

const observations = new Map()
export async function probeSessionState({ sessionId, taskId, diagLog, readReply = readLatestPlannerResponse,
  getConversation = async id => {
    const signal = AbortSignal.timeout(2000)
    const out = await callAntigravitySidecar({ path: '/get-conversation', body: { conversationId: id }, signal, diagLog })
    return out.ok ? out.data : callConversationService('GetConversation', { conversationId: id }, { signal })
  } }) {
  const data = await getConversation(sessionId)
  const nativeSessionId = data.conversation?.id ?? data.conversationId ?? data.id ?? sessionId
  const run = data.runState ?? data.state?.runState ?? data.conversation?.state?.runState
  const state = run === 'RUN_STATE_IDLE' ? 'idle' : run === 'RUN_STATE_RUNNING' ? 'running' : 'unknown'
  const prev = observations.get(taskId)
  const reply = prev?.id === nativeSessionId ? readReply(nativeSessionId, prev.baseline) : null
  const step = Math.max(data.stepIndex ?? -1, reply?.stepIndex ?? -1)
  const size = reply?.content?.length ?? 0
  const hasProgress = !!prev && (step > prev.step || size > prev.size)
  if (prev && hasProgress) Object.assign(prev, { step, size })
  return { nativeSessionId, verified: state !== 'unknown', authenticated: true, state, hasProgress,
    hasResult: !!reply?.content, resultText: reply?.content, activeRuns: data.activeRuns ?? Number(state === 'running'),
    hasUnconfirmedWrites: data.hasUnconfirmedWrites ?? data.state?.hasUnconfirmedWrites ?? false }
}

export async function executeAntigravityTask({
  taskId, sessionId, title, prompt, model = 'flash_lite', projectId, timeoutMs = 300000, pollMs = 1000,
  signal, runtime, fetchImpl = fetch, runFile = execFileAsync, readReply = readLatestPlannerResponse, onSessionCreated,
  sidecarBaseUrl = AGY_SIDECAR_BASE_URL, sidecarFetch = fetch, brokerKeyPath, diagLog = defaultDiagnosticLogger,
}) {
  const rt = runtime || resolveAgyRuntime()
  const pid = projectId || rt.projectId || undefined
  let deadline = Date.now() + timeoutMs
  const hardDeadline = deadline + 3 * timeoutMs
  const tCtrl = new AbortController()
  const expire = () => tCtrl.abort(new Error('timeout'))
  let timer = setTimeout(expire, timeoutMs)
  timer.unref?.()
  const combined = signal ? AbortSignal.any([signal, tCtrl.signal]) : tCtrl.signal
  const remaining = () => Math.max(1, deadline - Date.now())
  const check = () => { if (signal?.aborted) throw new Error('cancelled'); if (tCtrl.signal.aborted || Date.now() >= deadline) throw new Error('timeout') }
  const rpc = async (m, b) => {
    check()
    const startedAt = Date.now()
    try { return await callConversationService(m, b, { signal: combined, runtime: rt, fetchImpl }) }
    catch (err) {
      try {
        diagLog?.error?.('antigravity_adapter', 'rpc_call_failed', {
          taskId, operation: `ConversationService/${m}`, method: 'POST', route: `/product.v1.ConversationService/${m}`,
          status: typeof err?.httpStatus === 'number' ? err.httpStatus : null,
          code: err?.code || 'RPC_FAILED', durationMs: Math.max(0, Date.now() - startedAt), error: redactDiagText(err?.message || err, { secrets: [rt.csrfToken] }),
        })
      } catch {}
      throw err
    }
  }
  const sidecarCall = (route, body) => callAntigravitySidecar({
    baseUrl: sidecarBaseUrl, path: route, body, brokerKeyPath, fetchImpl: sidecarFetch, signal: combined, diagLog,
  })
  const inspectSidecar = async () => {
    check()
    const health = await inspectAntigravitySidecar({
      baseUrl: sidecarBaseUrl, brokerKeyPath, fetchImpl: sidecarFetch, signal: combined, diagLog,
      timeoutMs: Math.min(AGY_SIDECAR_PROBE_TIMEOUT_MS, remaining()),
    })
    check()
    return health
  }

  let lastReply = null
  try {
    let cid = sessionId, baselineStep = -1, usingSidecarPoll = false
    if (cid) {
      baselineStep = readReply(cid, -1)?.stepIndex ?? -1
      let sentViaSidecar = false
      const bridge = await inspectSidecar()
      if (bridge.online && bridge.hasRuntime) {
        const sent = await sidecarCall('/send-message', { conversationId: cid, prompt, model, timeoutMs: Math.min(30000, remaining()) })
        if (sent.ok) {
          sentViaSidecar = true
          usingSidecarPoll = true
        } else if (!sent.unavailable) {
          if (sent.status === 502 && sent.data?.code === 'ANTIGRAVITY_SEND_FAILED') {
            throw Object.assign(sidecarFailure(sent.data, 'agentapi send-message failed'), { code: 'ANTIGRAVITY_SEND_FAILED' })
          }
          check()
          throw Object.assign(sidecarFailure(sent.data, `Antigravity sidecar send failed (HTTP ${sent.status})`), { code: 'ANTIGRAVITY_SEND_FAILED' })
        }
      }
      if (!sentViaSidecar) {
        if (!rt.agentApiExe) throw new Error('Missing ANTIGRAVITY_AGENTAPI_EXE')
        const args = ['agentapi', 'send-message', ...(process.env.ANTIGRAVITY_IS_SIDECAR ? ['--as-user', ...(model ? [`--model=${model}`] : [])] : []), cid, prompt]
        check()
        const agentApiStartedAt = Date.now()
        try {
          await runFile(rt.agentApiExe, args, {
            signal: combined, timeout: Math.min(30000, remaining()), windowsHide: true,
            env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: rt.lsAddress, ANTIGRAVITY_CSRF_TOKEN: rt.csrfToken, ANTIGRAVITY_AGENTAPI_EXE: rt.agentApiExe, ANTIGRAVITY_PROJECT_ID: pid },
          })
        } catch (err) {
          const safeMessage = formatAgentApiError(err, { prompt, csrfToken: rt.csrfToken })
          try {
            diagLog?.error?.('antigravity_adapter', 'agentapi_call_failed', {
              taskId, operation: 'agentapi send-message', method: 'agentapi', route: 'agentapi:send-message',
              status: null, code: err?.code ?? (err?.killed ? 'TIMEOUT' : 'AGENTAPI_FAILED'), durationMs: Math.max(0, Date.now() - agentApiStartedAt), error: safeMessage,
            })
          } catch {}
          throw Object.assign(new Error(safeMessage, { cause: err }), { code: 'ANTIGRAVITY_SEND_FAILED' })
        }
      }
    } else {
      let created = null
      const bridge = await inspectSidecar()
      if (bridge.online && bridge.hasRuntime) {
        const requested = { projectId: pid, title: title || `GroupTask-${taskId.slice(0, 8)}`, model, tags: ['agent-broker'], prompt }
        const out = await sidecarCall('/create-conversation', requested)
        if (out.ok && out.data?.conversationId) created = out.data
        else if (!out.unavailable) {
          if (out.status === 502 && out.data?.code === 'ANTIGRAVITY_CREATE_FAILED') {
            throw Object.assign(sidecarFailure(out.data, 'ConversationService/CreateConversation failed'), { code: 'ANTIGRAVITY_CREATE_FAILED' })
          }
          check()
          throw Object.assign(sidecarFailure(out.data, `Antigravity sidecar create failed (HTTP ${out.status})`), { code: 'ANTIGRAVITY_CREATE_FAILED' })
        }
      }
      if (created) {
        cid = created.conversationId
        usingSidecarPoll = true
      } else {
        const direct = await rpc('CreateConversation', { projectId: pid, title: title || `GroupTask-${taskId.slice(0, 8)}`, model, tags: ['agent-broker'], prompt: [{ text: prompt }] })
        cid = direct?.conversation?.id || direct?.id
        if (!cid) throw new Error('CreateConversation returned no conversation.id')
      }
      try { onSessionCreated?.(cid) } catch {}
    }

    const getConversationState = async () => {
      if (usingSidecarPoll) {
        const out = await sidecarCall('/get-conversation', { conversationId: cid })
        if (out.ok) return out.data
        if (!out.unavailable) {
          if (out.status === 502 && out.data?.code === 'ANTIGRAVITY_GET_FAILED') throw sidecarFailure(out.data, 'ConversationService/GetConversation failed')
          throw sidecarFailure(out.data, `Antigravity sidecar get failed (HTTP ${out.status})`)
        }
        check()
        usingSidecarPoll = false
      }
      return rpc('GetConversation', { conversationId: cid })
    }

    const progress = { id: cid, baseline: baselineStep, step: baselineStep, size: 0 }
    observations.set(taskId, progress)
    if (observations.size > 256) observations.delete(observations.keys().next().value)
    let failures = 0
    while (true) {
      check()
      lastReply = readReply(cid, baselineStep) || lastReply
      let state
      try { state = await getConversationState(); failures = 0 }
      catch (err) {
        check()
        if (++failures >= 3) throw Object.assign(new Error('GetConversation failed 3 times: ' + err.message, { cause: err }), { code: 'STOP_UNCONFIRMED', partialText: lastReply?.content })
      }
      check()
      const runState = state?.runState || state?.state?.runState || state?.conversation?.state?.runState
      const step = Math.max(state?.stepIndex ?? -1, lastReply?.stepIndex ?? -1)
      const size = lastReply?.content?.length ?? 0
      if (step > progress.step || size > progress.size) {
        Object.assign(progress, { step: Math.max(step, progress.step), size: Math.max(size, progress.size) })
        deadline = Math.min(hardDeadline, Date.now() + timeoutMs)
        clearTimeout(timer)
        timer = setTimeout(expire, remaining())
        timer.unref?.()
      }
      if (lastReply && runState === 'RUN_STATE_IDLE') {
        observations.delete(taskId)
        return {
          conversationId: cid, resultText: lastReply.content, model: lastReply.model,
          evidence: { raw_event_id: `${cid}:step:${lastReply.stepIndex}`, timestamp: Date.now(), exit_code: 0, pid: process.pid },
        }
      }
      await delay(Math.min(pollMs, remaining()), undefined, { signal: combined })
    }
  } catch (err) {
    if (signal?.aborted || tCtrl.signal.aborted || Date.now() >= deadline) {
      throw Object.assign(new Error(`Antigravity task ${taskId} ${signal?.aborted ? 'cancelled' : 'timed out'}`, { cause: err }), { code: 'STOP_UNCONFIRMED', partialText: lastReply?.content })
    }
    throw err
  } finally { clearTimeout(timer) }
}
