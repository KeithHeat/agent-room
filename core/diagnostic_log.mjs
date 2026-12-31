import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_DIAG_LOG = path.join(REPO_ROOT, 'logs', 'broker-diag.jsonl')
export const DEFAULT_DIAG_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_DIAG_MAX_ARCHIVES = 2
const MAX_TEXT = 300
const MAX_SHORT = 160
const LEVELS = new Set(['debug', 'info', 'warn', 'error'])
const ALLOWED_FIELDS = new Set([
  'eventId', 'tenantId', 'gateStage', 'commitHash', 'adapterType',
  'bindingVersion', 'liveState', 'deliveryStatus', 'wakeupStatus', 'contractId', 'contractVersion', 'decisionLevel', 'resourceTier', 'collabState', 'msgId',
  'taskId', 'attemptId', 'roomId', 'agent', 'action', 'decision', 'reason', 'applied', 'ok',
  'previousModel', 'model', 'requestedModel', 'previousSessionId', 'sessionId',
  'probed', 'online', 'hasRuntime', 'modelSwitchOnFollowup', 'durationMs', 'timeoutMs',
  'status', 'code', 'error', 'operation', 'method', 'route', 'provider', 'kind', 'outboxId', 'attempts',
  'state', 'execStatus', 'pid', 'origin', 'level',
])
const SHORT_FIELDS = new Set(['agent', 'action', 'decision', 'reason', 'code', 'method', 'route', 'provider', 'kind', 'state', 'execStatus', 'operation'])
const SESSION_FIELDS = new Set(['sessionId', 'previousSessionId'])

const envPositiveInt = (name, fallback) => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** Redact credentials and optional prompt/secret text, then collapse whitespace and cap length. */
export function redactDiagText(raw, { secrets = [], omit = [], max = MAX_TEXT } = {}) {
  let s = String(raw ?? '')
  for (const secret of secrets) {
    const v = String(secret ?? '')
    if (v) s = s.split(v).join('[redacted]')
  }
  for (const prompt of omit) {
    const v = String(prompt ?? '')
    if (!v) continue
    s = s.split(v).join('[prompt omitted]')
    const escaped = JSON.stringify(v).slice(1, -1)
    if (escaped && escaped !== v) s = s.split(escaped).join('[prompt omitted]')
  }
  s = s
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/((?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',;}\]]+/gi, '$1[redacted]')
    .replace(/((?:x-antigravity-csrf-token|csrf[_-]?token|broker[._-]?key|api[_-]?key|apikey|password|passwd|secret|token|cookie)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, '$1[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{10,})\b/g, '[redacted]')
    .replace(/\s+/g, ' ').trim()
  if (s.length > max) s = s.slice(0, Math.max(0, max - 1)) + '…'
  return s
}

/** Keep only a short prefix of a native session id. */
export function maskDiagSessionId(value) {
  if (typeof value !== 'string' || !value) return null
  const s = value.trim()
  if (!s) return null
  return s.length > 8 ? s.slice(0, 8) + '…' : s.slice(0, 4) + '…'
}

/** Convert an unexpected process error to a type/code only; never expose its raw message. */
/** Summarize an unexpected adapter error by type and safe code only; raw messages may contain prompts or credentials. */
export function summarizeDiagFailure(error, fallbackCode = 'ADAPTER_FAILED') {
  const name = error && typeof error === 'object' && typeof error.name === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.name) ? error.name : 'Error'
  const rawCode = error && typeof error === 'object' ? error.code : null
  const code = (typeof rawCode === 'string' || typeof rawCode === 'number') && /^[A-Za-z0-9_.-]{1,80}$/.test(String(rawCode)) ? String(rawCode) : fallbackCode
  return `${name} (code=${code})`
}

export function formatProcessFailure(error, origin = 'uncaughtException') {
  const name = error && typeof error === 'object' && typeof error.name === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.name) ? error.name : 'NonError'
  const code = error && typeof error === 'object' && (typeof error.code === 'string' || typeof error.code === 'number') && /^[A-Za-z0-9_.-]{1,40}$/.test(String(error.code)) ? ` code=${error.code}` : ''
  return `${name}${code} (${origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException'})`
}

export function createDiagnosticLogger({
  file = process.env.KEITH_BROKER_DIAG_LOG || DEFAULT_DIAG_LOG,
  maxBytes = envPositiveInt('KEITH_BROKER_DIAG_MAX_BYTES', DEFAULT_DIAG_MAX_BYTES),
  maxArchives = envPositiveInt('KEITH_BROKER_DIAG_MAX_ARCHIVES', DEFAULT_DIAG_MAX_ARCHIVES),
  fsImpl = fs,
  now = () => Date.now(),
} = {}) {
  const target = path.resolve(String(file))
  const limit = Math.max(1, Number(maxBytes) || DEFAULT_DIAG_MAX_BYTES)
  const archives = Math.max(0, Math.floor(Number.isFinite(Number(maxArchives)) ? Number(maxArchives) : DEFAULT_DIAG_MAX_ARCHIVES))

  function rotate(incomingBytes) {
    let stat
    try { stat = fsImpl.statSync(target) } catch (err) {
      if (err?.code === 'ENOENT') return
      throw err
    }
    if (stat.size <= 0 || stat.size + incomingBytes <= limit) return
    if (archives === 0) { fsImpl.rmSync(target, { force: true }); return }
    const oldest = `${target}.${archives}`
    try { fsImpl.rmSync(oldest, { force: true }) } catch {}
    for (let i = archives - 1; i >= 1; i--) {
      const src = `${target}.${i}`, dst = `${target}.${i + 1}`
      if (!fsImpl.existsSync(src)) continue
      try { fsImpl.rmSync(dst, { force: true }) } catch {}
      try { fsImpl.renameSync(src, dst) } catch {}
    }
    try { fsImpl.rmSync(`${target}.1`, { force: true }) } catch {}
    fsImpl.renameSync(target, `${target}.1`)
  }

  function log(level, component, event, data = {}) {
    try {
      if (!LEVELS.has(level)) return false
      const entry = {
        ts: new Date(now()).toISOString(),
        level,
        component: String(component).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48),
        event: String(event).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64),
      }
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [key, value] of Object.entries(data)) {
          if (!ALLOWED_FIELDS.has(key) || key === 'level') continue
          if (value === undefined) continue
          if (value === null) { entry[key] = null; continue }
          if (typeof value === 'number') { if (Number.isFinite(value)) entry[key] = value; continue }
          if (typeof value === 'boolean') { entry[key] = value; continue }
          if (typeof value !== 'string') continue
          if (SESSION_FIELDS.has(key)) { entry[key] = maskDiagSessionId(value); continue }
          entry[key] = redactDiagText(value, { max: SHORT_FIELDS.has(key) ? MAX_SHORT : MAX_TEXT })
        }
      }
      const line = JSON.stringify(entry) + '\n'
      const buf = Buffer.from(line, 'utf8')
      try { fsImpl.mkdirSync(path.dirname(target), { recursive: true }) } catch {}
      try { rotate(buf.length) } catch {}
      fsImpl.appendFileSync(target, buf)
      return true
    } catch { return false }
  }

  return {
    file: target,
    maxBytes: limit,
    maxArchives: archives,
    log,
    debug: (component, event, data) => log('debug', component, event, data),
    info: (component, event, data) => log('info', component, event, data),
    warn: (component, event, data) => log('warn', component, event, data),
    error: (component, event, data) => log('error', component, event, data),
  }
}

/** Broker process-wide default JSONL logger (5 MiB, two archives). Write failures are swallowed. */
// Keep the node:test runner from writing fixture noise into the live Broker log; an explicit path still overrides this guard.
const silentDiagnosticLogger = Object.freeze({ file: null, maxBytes: DEFAULT_DIAG_MAX_BYTES, maxArchives: DEFAULT_DIAG_MAX_ARCHIVES, log: () => false, debug: () => false, info: () => false, warn: () => false, error: () => false })
export const defaultDiagnosticLogger = process.env.NODE_TEST_CONTEXT && !process.env.KEITH_BROKER_DIAG_LOG ? silentDiagnosticLogger : createDiagnosticLogger()

/** Log uncaught exceptions and unhandled rejections without changing Node's fatal-exit semantics. */
export function installProcessDiagnostics(diagLog = defaultDiagnosticLogger, proc = process) {
  const onMonitor = (error, origin) => {
    try {
      diagLog?.error('process', origin === 'unhandledRejection' ? 'unhandled_rejection' : 'uncaught_exception', {
        origin: origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException',
        error: formatProcessFailure(error, origin),
      })
    } catch {}
  }
  proc.on('uncaughtExceptionMonitor', onMonitor)
  return () => proc.removeListener?.('uncaughtExceptionMonitor', onMonitor)
}
