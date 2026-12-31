import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runJsonlChild } from '../proc.mjs'
import { DEFAULT_WORKSPACE_CWD } from '../../core/workspace_defaults.mjs'
import { defaultDiagnosticLogger, redactDiagText, summarizeDiagFailure } from '../../core/diagnostic_log.mjs'

export const DSH_DESKTOP_BASE_URL = 'http://127.0.0.1:18867'
const BROKER_KEY_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'secrets', 'broker.key')
const DSH_DESKTOP_PATCH_PATH = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')

/** Read configured agent-default-model (provider/model) from DSH Desktop cordis.patch.yml. */
export function readDshConfiguredDefaultModel(patchPath = DSH_DESKTOP_PATCH_PATH) {
  try {
    if (!fs.existsSync(patchPath)) return null
    const text = fs.readFileSync(patchPath, 'utf8')
    const m = text.match(/-\s+id:\s*agent-default-model[\s\S]*?(?=\n-\s+id:|\s*$)/)
    if (!m) return null
    const block = m[0]
    const prov = block.match(/^\s*provider:\s*["']?([a-zA-Z0-9._-]+)["']?/m)?.[1]
    const mod = block.match(/^\s*model:\s*["']?([a-zA-Z0-9._:-]+)["']?/m)?.[1]
    if (!mod) return null
    return prov ? `${prov}/${mod}` : mod
  } catch { return null }
}

export const DEFAULT_DSH_MODELS = Object.freeze([
  Object.freeze({ id: 'nth/deepseek-v4.1-flash', provider: 'nth', model: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }),
  Object.freeze({ id: 'nth/deepseek-v4-pro', provider: 'nth', model: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }),
  Object.freeze({ id: 'cscxigua/deepseek-v4.1-flash-eco', provider: 'cscxigua', model: 'deepseek-v4.1-flash-eco', label: 'DeepSeek V4.1 Flash Eco' }),
])
const KNOWN_PROVIDERS = { 'deepseek-v4.1-flash': 'nth', 'deepseek-v4-pro': 'nth', 'deepseek-v4.1-flash-eco': 'cscxigua' }

export const DSH_CAPABILITIES = {
  tray_receive: true, tray_execute: true, lockscreen_execute: true, background_new_session: true,
  no_focus_steal: true, resume_session: true, steer: false, parallel: true, real_completion_event: true,
  auto_return: true, native_desktop_visible: false, model_switch_on_create: true, model_switch_on_followup: true, cancel_task: true,
}

export const DEFAULT_DSH_EFFORTS = Object.freeze([
  Object.freeze({ id: '', label: '默认' }),
  Object.freeze({ id: 'low', label: 'Low' }),
  Object.freeze({ id: 'medium', label: 'Medium' }),
  Object.freeze({ id: 'high', label: 'High' }),
])

export function resolveDshModelSpec(rawModel) {
  const trimmed = String(rawModel || '').trim()
  if (!trimmed) return null
  let base = trimmed, reasoningEffort = null
  const at = trimmed.lastIndexOf('@')
  if (at > 0 && at < trimmed.length - 1) {
    const candidate = trimmed.slice(at + 1).trim().toLowerCase()
    if (/^[a-z0-9_-]+$/.test(candidate)) { base = trimmed.slice(0, at).trim(); reasoningEffort = candidate }
  }
  let provider = null, model = base
  const slash = base.indexOf('/')
  if (slash > 0 && slash < base.length - 1) { provider = base.slice(0, slash).trim(); model = base.slice(slash + 1).trim() }
  else if (Object.prototype.hasOwnProperty.call(KNOWN_PROVIDERS, model)) provider = KNOWN_PROVIDERS[model]
  if (!/^[a-zA-Z0-9._:-]+$/.test(model)) throw new Error(`Invalid DSH model name: ${trimmed}`)
  if (provider && !/^[a-zA-Z0-9._-]+$/.test(provider)) throw new Error(`Invalid DSH provider name: ${provider}`)
  return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
}

export const buildDshModelPatchYaml = (spec) =>
  [
    '- id: agent-default-model',
    '  config:',
    ...(spec.provider ? [`    provider: ${JSON.stringify(spec.provider)}`] : []),
    `    model: ${JSON.stringify(spec.model)}`,
    ...(spec.reasoningEffort ? [`    reasoningEffort: ${JSON.stringify(spec.reasoningEffort)}`] : []),
  ].join('\n') + '\n'

const readKey = (p) => { try { return fs.readFileSync(p, 'utf8').trim() || null } catch { return null } }
const authHeaders = (key, json = false) => (json ? { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } : { Authorization: `Bearer ${key}` })
const defaultModels = () => DEFAULT_DSH_MODELS.map((e) => ({ ...e, efforts: [] }))

export async function fetchDshDesktopModels({ fetchImpl = globalThis.fetch, baseUrl = DSH_DESKTOP_BASE_URL, brokerKeyPath = BROKER_KEY_PATH, timeoutMs = 12000, defaultModelId = readDshConfiguredDefaultModel() } = {}) {
  const key = readKey(brokerKeyPath)
  if (!key || typeof fetchImpl !== 'function') return defaultModels()
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetchImpl(String(baseUrl).replace(/\/+$/, '') + '/models', { method: 'GET', headers: authHeaders(key), signal: ctrl.signal })
    if (!res.ok) return defaultModels()
    const data = await res.json()
    if (!data || data.ok !== true || !Array.isArray(data.models)) return defaultModels()
    const seen = new Set(), out = []
    for (const e of data.models) {
      if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id || seen.has(e.id)) continue
      const sl = e.id.indexOf('/')
      seen.add(e.id)
      const efforts = Array.isArray(e.efforts) ? e.efforts : []
      const item = { id: e.id, provider: e.provider || (sl > 0 ? e.id.slice(0, sl) : ''), model: e.model || (sl > 0 ? e.id.slice(sl + 1) : e.id), label: String(e.label || e.name || e.id), efforts, ...(typeof e.defaultEffort === 'string' ? { defaultEffort: e.defaultEffort } : {}) }
      if (defaultModelId && item.id === defaultModelId) item.isDefault = true
      out.push(item)
    }
    const defIdx = out.findIndex((x) => x.isDefault)
    if (defIdx > 0) out.unshift(...out.splice(defIdx, 1))
    return out
  } catch { return defaultModels() }
  finally { clearTimeout(timer) }
}

const desktopUnavailable = (reason) => Object.assign(new Error(`DSH desktop unavailable: ${reason}`), { code: 'DSH_DESKTOP_UNAVAILABLE' })
const desktopRetryable = (message, cause) => Object.assign(new Error(message), { code: 'DSH_DESKTOP_RETRYABLE', retryable: true, ...(cause ? { cause } : {}) })
const detachedError = (taskId, reason) => Object.assign(new Error(`DSH task ${taskId} detached from this Broker (${String(reason)}); native task is unchanged`), { code: 'DSH_EXECUTION_DETACHED', retryable: true })
const desktopCancelled = (taskId) => Object.assign(new Error(`DSH task ${taskId} cancelled`), { code: 'DSH_TASK_CANCELLED' })
const DETACH_REASONS = new Set(['shutdown', 'lease_lost', 'detached'])
const isDetachReason = (reason) => DETACH_REASONS.has(typeof reason === 'string' ? reason : reason?.message)

// Same canonical core and hash as the desktop bridge (timeoutMs and sessionId are not part of the fingerprint).
export function dshDesktopCore(body) {
  const raw = typeof body?.model === 'string' ? body.model.trim() : ''
  const slash = raw.indexOf('/')
  const model = slash > 0 && slash < raw.length - 1 ? raw.slice(0, slash).trim() + '/' + raw.slice(slash + 1).trim() : raw
  return {
    model,
    reasoningEffort: typeof body?.reasoningEffort === 'string' && body.reasoningEffort.trim() ? body.reasoningEffort.trim().toLowerCase() : null,
    prompt: body?.prompt,
    cwd: typeof body?.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : process.cwd(),
    ...(body?.preserveSessionModel === true ? { preserveSessionModel: true } : {}),
  }
}
export function dshDesktopFingerprint(body) {
  return crypto.createHash('sha256').update(JSON.stringify(dshDesktopCore(body))).digest('hex')
}

function resolveDesktopReturnedModel(baseModel, status, reasoningEffort, preserveSessionModel) {
  const eff = (typeof status?.reasoningEffort === 'string' && status.reasoningEffort.trim())
    ? status.reasoningEffort.trim().toLowerCase()
    : (preserveSessionModel ? null : reasoningEffort)
  return (eff && baseModel && !String(baseModel).includes('@')) ? `${baseModel}@${eff}` : baseModel
}

async function runDshDesktopTask({ taskId, sessionId, model, reasoningEffort, prompt, cwd, timeoutMs, signal, fetchImpl, baseUrl, brokerKeyPath, pollMs = 75, requestTimeoutMs = 5000, maxTransientFailures = 3, onSessionCreated, onExecutor, desktopResume = null, cancelRequested = false, preserveSessionModel = false, diagLog = defaultDiagnosticLogger }) {
  const detached = () => Boolean(signal?.aborted && isDetachReason(signal.reason))
  if (detached()) throw detachedError(taskId, signal.reason)
  if (signal?.aborted && !desktopResume && !cancelRequested) throw desktopCancelled(taskId)
  const key = readKey(brokerKeyPath)
  if (!key) throw desktopUnavailable('broker key unavailable')
  if (typeof fetchImpl !== 'function') throw desktopUnavailable('fetch unavailable')
  const base = String(baseUrl).replace(/\/+$/, '')
  const maxFailures = Math.max(1, Number(maxTransientFailures) || 3)
  const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.() })
  const transportError = (err) => {
    const code = err?.cause?.code ?? err?.code ?? ''
    return Object.assign(new Error('DSH desktop transport failed' + (code ? ': ' + code : '')), { transportCode: code, cause: err, retryable: true })
  }
  const once = async (route, { method = 'GET', body } = {}) => {
    const callStartedAt = Date.now()
    const diagCall = (level, data) => { try { diagLog?.[level]?.('dsh_adapter', 'external_call_failed', { taskId, operation: route, method, ...data, durationMs: Math.max(0, Date.now() - callStartedAt), error: redactDiagText(data.error, { secrets: [key], omit: [prompt] }) }) } catch {} }
    const abort = new AbortController()
    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(transportError(Object.assign(new Error('request deadline'), { code: 'REQUEST_TIMEOUT' }))) }, Math.max(1, requestTimeoutMs))
      timer.unref?.()
    })
    const call = (async () => {
      let res
      try {
        res = await fetchImpl(base + route, { method, headers: authHeaders(key, method === 'POST'), ...(body ? { body: JSON.stringify(body) } : {}), signal: abort.signal })
      } catch (err) {
        const wrapped = transportError(err)
        diagCall(signal?.aborted ? 'warn' : 'error', { status: null, code: wrapped.transportCode || 'TRANSPORT_ERROR', error: err?.message || err })
        throw wrapped
      }
      let data = null
      try { data = await res.json() } catch {}
      if (!res.ok) diagCall(res.status >= 500 ? 'error' : 'warn', { status: res.status, code: String(data?.code || 'HTTP_ERROR').slice(0, 80), error: data?.error || data?.message || `HTTP ${res.status}` })
      return { status: res.status, ok: Boolean(res.ok), data }
    })()
    try { return await Promise.race([call, deadline]) } finally { clearTimeout(timer); call.catch(() => {}) }
  }

  let desktopBody
  if (desktopResume) {
    // Recovery replays the exact persisted request. Never rebuild the prompt from a newer cursor.
    desktopBody = { ...desktopResume.request }
    if (desktopBody.taskId !== taskId) throw Object.assign(new Error('DSH desktop recovery request belongs to another task'), { code: 'DSH_DESKTOP_REJECTED' })
    const hash = dshDesktopFingerprint(desktopBody)
    if (desktopResume.fingerprint && hash !== desktopResume.fingerprint)
      throw Object.assign(new Error('DSH desktop recovery fingerprint mismatch'), { code: 'DSH_DESKTOP_REJECTED' })
  } else {
    const spec = resolveDshModelSpec(model)
    const desktopModel = spec ? (spec.provider ? `${spec.provider}/${spec.model}` : spec.model) : model
    const effort = reasoningEffort || spec?.reasoningEffort
    const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd()
    desktopBody = { taskId, model: desktopModel, ...(effort ? { reasoningEffort: effort } : {}), ...(preserveSessionModel === true ? { preserveSessionModel: true } : {}), prompt, cwd: effectiveCwd, timeoutMs }
    if (sessionId) desktopBody.sessionId = sessionId
    // Durable intent is written BEFORE the first bridge call. From here on this task is an explicit desktop task.
    try {
      onExecutor?.({ kind: 'dsh-desktop', fingerprint: dshDesktopFingerprint(desktopBody), request: desktopBody })
    } catch (err) {
      throw Object.assign(new Error(`DSH desktop executor intent was not persisted: ${err?.message || err}`), { code: 'DSH_EXECUTION_DETACHED', retryable: true, cause: err })
    }
  }

  // Phase 1: obtain a durable acceptance. Retrying /submit with the same body and taskId is idempotent.
  // Only a connection that never reached the bridge may fall back to headless.
  let accepted = null
  let transient = 0
  let firstAttempt = true
  while (!accepted) {
    if (detached()) throw detachedError(taskId, signal.reason)
    try {
      const r = await once('/submit', { method: 'POST', body: desktopBody })
      if (r.ok && r.data?.ok === true && ['accepted', 'running', 'completed', 'failed', 'cancelled', 'unknown'].includes(r.data.state)) {
        accepted = r.data
        break
      }
      // Compatibility with the old synchronous response shape, if a host still returns it.
      if (r.ok && r.data?.ok === true && typeof r.data.resultText === 'string' && !r.data.state) {
        if (r.data.sessionId) { try { onSessionCreated?.(r.data.sessionId) } catch {} }
        return { sessionId: r.data.sessionId ?? sessionId ?? null, model: resolveDesktopReturnedModel(r.data.model || model, r.data, reasoningEffort, preserveSessionModel), resultText: r.data.resultText, evidence: r.data.evidence }
      }
      firstAttempt = false
      const code = r.data?.code || ''
      if ([400, 401, 403, 404, 409].includes(r.status)) {
        transient += 1
        if (transient >= maxFailures) throw Object.assign(new Error('DSH desktop rejected task: ' + (r.data?.error || code || 'HTTP ' + r.status)), { code: 'DSH_DESKTOP_REJECTED', httpStatus: r.status, bridgeCode: code })
      } else transient += 1
      if (transient >= maxFailures) throw desktopRetryable('DSH desktop submission was not confirmed; it stays pending for idempotent retry')
    } catch (err) {
      if (err?.code === 'DSH_DESKTOP_UNAVAILABLE' || err?.code === 'DSH_DESKTOP_REJECTED' || err?.code === 'DSH_DESKTOP_RETRYABLE' || err?.code === 'DSH_EXECUTION_DETACHED') throw err
      if (detached()) throw detachedError(taskId, signal.reason)
      // Only a connection refused before the bridge ever saw a request may use headless.
      if (err?.transportCode === 'ECONNREFUSED' && firstAttempt && !desktopResume) {
        if (signal?.aborted) throw desktopCancelled(taskId)
        try { onExecutor?.({ kind: 'dsh-headless' }) } catch (hookErr) {
          throw Object.assign(new Error(`DSH headless fallback was not persisted: ${hookErr?.message || hookErr}`), { code: 'DSH_EXECUTION_DETACHED', retryable: true, cause: hookErr })
        }
        throw desktopUnavailable('ECONNREFUSED')
      }
      firstAttempt = false
      transient += 1
      if (transient >= maxFailures) throw desktopRetryable('DSH desktop submission was not confirmed; it stays pending for idempotent retry', err)
    }
    if (!accepted) await sleep(pollMs)
  }

  // Acceptance binds the task to the real desktop session before the model starts. Never select another model or spawn headless after this point.
  try { onSessionCreated?.(accepted.sessionId ?? sessionId ?? null) } catch {}
  // A recovered cancel intent is just as durable as one recorded in this process.
  let cancelWanted = Boolean(cancelRequested || accepted.cancelRequested)
  let cancelPush = null
  const pushCancel = async () => {
    try {
      const r = await once('/cancel', { method: 'POST', body: { taskId } })
      if (r.ok && r.data?.ok === true) { cancelPush = r.data; return }
    } catch {}
  }

  // Phase 2: native terminal evidence only. A lost status response is retryable, never failure/cancel/fallback/headless.
  let statusFailures = 0
  let status = accepted
  while (true) {
    if (detached()) throw detachedError(taskId, signal.reason)
    if (signal?.aborted && !isDetachReason(signal.reason)) cancelWanted = true
    const s = status
    if (s?.ok === true && s.state === 'completed') {
      return { sessionId: s.sessionId ?? accepted.sessionId ?? sessionId ?? null, model: resolveDesktopReturnedModel(s.model || model, s, reasoningEffort, preserveSessionModel), resultText: typeof s.resultText === 'string' ? s.resultText : '', evidence: s.evidence }
    }
    if (s?.ok === true && s.state === 'cancelled') throw desktopCancelled(taskId)
    if (s?.ok === true && s.state === 'failed') throw Object.assign(new Error(s.error || 'DSH desktop task failed'), { code: 'DSH_DESKTOP_FAILED', bridgeCode: s.code })
    if (s?.ok === true && s.state === 'unknown') throw Object.assign(new Error(s.error || 'DSH desktop outcome unknown'), { code: 'DSH_DESKTOP_UNKNOWN', bridgeCode: s.code })
    if (cancelWanted && !cancelPush) {
      await pushCancel()
      if (detached()) throw detachedError(taskId, signal.reason)
      if (cancelPush?.state === 'completed') continue
    }
    try {
      const r = await once('/status/' + encodeURIComponent(taskId))
      if (r.ok && r.data?.ok === true && typeof r.data.state === 'string') {
        statusFailures = 0
        status = r.data
        if (status.state === 'completed' || status.state === 'cancelled' || status.state === 'failed' || status.state === 'unknown') continue
      } else statusFailures += 1
    } catch { statusFailures += 1 }
    if (statusFailures >= maxFailures) throw desktopRetryable('DSH desktop status unavailable; native outcome is still pending, retry the same task')
    await sleep(pollMs)
  }
}

export const DSH_ADAPTER = {
  name: 'dsh', adapterType: 'local-inproc', capabilities: DSH_CAPABILITIES,
  executeTask: executeDshTask, probeSessionState,
}

export async function probeSessionState({ taskId, fetchImpl = globalThis.fetch, baseUrl = DSH_DESKTOP_BASE_URL, brokerKeyPath = BROKER_KEY_PATH }) {
  const key = readKey(brokerKeyPath)
  const unknown = { verified: false, state: 'unknown', authenticated: false, nativeSessionId: null,
    hasResult: false, hasUnconfirmedWrites: true, activeRuns: 0 }
  if (!key || !taskId) return unknown
  const res = await fetchImpl(baseUrl + '/status/' + encodeURIComponent(taskId), {
    headers: authHeaders(key, false), signal: AbortSignal.timeout(2000), redirect: 'error',
  })
  if (!res.ok) return unknown
  const s = await res.json()
  if (s.ok !== true || !s.sessionId || (s.taskId && s.taskId !== taskId)) return unknown
  const idle = ['completed', 'failed', 'cancelled', 'idle'].includes(s.state)
  if (!idle && !['running', 'accepted'].includes(s.state)) return unknown
  return { verified: true, authenticated: true, nativeSessionId: s.sessionId, state: idle ? 'idle' : 'running',
    hasResult: s.state === 'completed' && !!s.resultText, resultText: s.resultText, hasProgress: s.hasProgress === true,
    activeRuns: s.activeRuns ?? Number(!idle), hasUnconfirmedWrites: s.hasUnconfirmedWrites ?? false }
}

function runDshHeadless({ taskId, sessionId, model, prompt, cwd, timeoutMs, signal, spawnImpl, onSessionCreated }) {
  const args = ['--profile', 'headless'], spec = resolveDshModelSpec(model)
  let patchFile = null
  if (spec) {
    patchFile = path.join(os.tmpdir(), `keith-dsh-model-${crypto.randomBytes(6).toString('hex')}.yml`)
    fs.writeFileSync(patchFile, buildDshModelPatchYaml(spec), 'utf8')
    args.push('--patch', patchFile)
  }
  args.push('--json')
  if (sessionId) args.push('--session-id', sessionId)
  args.push('-')

  let sid = sessionId || null, finalEvent = null, notified = Boolean(sessionId)
  const cleanup = () => { if (patchFile) { try { fs.unlinkSync(patchFile) } catch {} patchFile = null } }
  return runJsonlChild({
    cmd: 'cmd.exe', args: ['/c', 'dsh', ...args], cwd, prompt, timeoutMs, signal, spawnImpl,
    label: `DSH task ${taskId}`, onCleanup: cleanup,
    onEvent(ev) {
      if (ev.type === 'session' && ev.sessionId) {
        sid = ev.sessionId
        if (!notified) { notified = true; try { onSessionCreated?.(sid) } catch {} }
      }
      if (ev.type === 'final') { finalEvent = ev; if (ev.sessionId) sid = ev.sessionId }
    },
    onResult({ code, pid, stderr }) {
      if (code !== 0 || !finalEvent || finalEvent.reason?.kind === 'error')
        throw new Error(`DSH failed: ${finalEvent?.reason?.error?.message || stderr.slice(-300) || `exit=${code}`}`)
      return {
        sessionId: sid, model: spec ? (spec.provider ? `${spec.provider}/${spec.model}` : spec.model) : null,
        resultText: finalEvent.text || '',
        evidence: { pid, exit_code: code, raw_event_id: `dsh:${sid || taskId}:final`, timestamp: Date.now() },
      }
    },
  })
}

async function executeDshTaskImpl({
  taskId, sessionId, model, prompt,
  cwd = DEFAULT_WORKSPACE_CWD,
  timeoutMs = 300000, signal, desktopFetch, desktopBaseUrl = DSH_DESKTOP_BASE_URL, brokerKeyPath = BROKER_KEY_PATH, spawnImpl = spawn, onSessionCreated,
  pollMs, requestTimeoutMs, maxTransientFailures, onExecutor, desktopResume, cancelRequested, preserveSessionModel = false, diagLog = defaultDiagnosticLogger,
}) {
  const spec = resolveDshModelSpec(model)
  if (!spec && !desktopResume) {
    throw Object.assign(new Error('DSH model selection is required; refusing to fall back to a profile default'), { code: 'DSH_MODEL_REQUIRED' })
  }
  if (desktopResume || spec?.provider) {
    try {
      return await runDshDesktopTask({
        taskId, sessionId, model: spec ? (spec.provider ? `${spec.provider}/${spec.model}` : spec.model) : model, reasoningEffort: spec?.reasoningEffort, prompt, cwd, timeoutMs, signal,
        fetchImpl: desktopFetch ?? globalThis.fetch, baseUrl: desktopBaseUrl, brokerKeyPath, onSessionCreated, pollMs, requestTimeoutMs, maxTransientFailures,
        onExecutor, desktopResume, cancelRequested, preserveSessionModel, diagLog,
      })
    } catch (err) {
      if (err?.code !== 'DSH_DESKTOP_UNAVAILABLE') throw err
      if (signal?.aborted) throw desktopCancelled(taskId)
    }
  }
  if (!desktopResume) {
    try { onExecutor?.({ kind: 'dsh-headless' }) } catch (err) {
      throw Object.assign(new Error(`DSH headless executor intent was not persisted: ${err?.message || err}`), { code: 'DSH_EXECUTION_DETACHED', retryable: true, cause: err })
    }
  }
  return runDshHeadless({ taskId, sessionId, model, prompt, cwd, timeoutMs, signal, spawnImpl, onSessionCreated })
}

/** Execute DSH and record a redacted failure summary without changing error semantics. */
export async function executeDshTask(options = {}) {
  const startedAt = Date.now()
  try { return await executeDshTaskImpl(options) }
  catch (err) {
    try {
      options.diagLog?.error?.('dsh_adapter', 'adapter_call_failed', {
        taskId: options.taskId, provider: 'dsh', operation: 'dsh_task', method: err?.code === 'DSH_DESKTOP_UNAVAILABLE' ? 'headless' : 'desktop/headless',
        status: typeof err?.httpStatus === 'number' ? err.httpStatus : null, code: String(err?.code || (err?.killed ? 'TIMEOUT' : 'DSH_FAILED')).slice(0, 80), durationMs: Math.max(0, Date.now() - startedAt),
        error: summarizeDiagFailure(err, 'DSH_FAILED'),
      })
    } catch {}
    throw err
  }
}
