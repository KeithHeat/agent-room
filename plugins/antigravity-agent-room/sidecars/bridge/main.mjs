import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { formatAgentApiError } from '../../../../adapters/antigravity/adapter.mjs'
import { defaultDiagnosticLogger, redactDiagText } from '../../../../core/diagnostic_log.mjs'

const execFileAsync = promisify(execFile)
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 18868
const MAX_BODY_BYTES = 1024 * 1024
const MAX_ERROR_CHARS = 500
const ERROR_REDACT_MIN = 16
const DEFAULT_BROKER_KEY = fileURLToPath(new URL('../../../../secrets/broker.key', import.meta.url))
const THIS_FILE = fileURLToPath(import.meta.url)

function jsonResponse(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function equalToken(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !actual || !expected) return false
  const a = createHash('sha256').update(actual, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let settled = false
    let size = 0
    const chunks = []
    const fail = (status, message) => {
      if (settled) return
      settled = true
      reject(Object.assign(new Error(message), { status }))
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(413, 'payload too large')
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }))
      }
    })
    req.on('error', () => fail(400, 'invalid request'))
  })
}

function redactDetail(raw, { prompt = '', csrfToken = '', key = '' } = {}) {
  let text = String(raw ?? '')
  for (const secret of [csrfToken, key]) {
    if (secret) text = text.split(String(secret)).join('[redacted]')
  }
  text = text
    .replace(/(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"',;}]+/gi, '$1[redacted]')
    .replace(/((?:x-antigravity-csrf-token|csrf[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[redacted]')
  const exact = String(prompt || '')
  const variants = new Set([exact, exact.replace(/\s+/g, ' ').trim()])
  if (exact) {
    try { variants.add(JSON.stringify(exact).slice(1, -1)) } catch {}
  }
  for (const variant of variants) {
    if (variant.length >= ERROR_REDACT_MIN) text = text.split(variant).join('[prompt omitted]')
  }
  return text.replace(/\s+/g, ' ').trim()
}

function cappedError(prefix, detail) {
  const room = MAX_ERROR_CHARS - prefix.length
  const clean = detail.length > room ? detail.slice(0, Math.max(0, room - 1)) + '…' : detail
  return prefix + clean
}

function normalizeTimeout(value) {
  if (value === undefined || value === null) return 30000
  const n = Number(value)
  if (!Number.isFinite(n)) return 30000
  return Math.max(0, Math.min(30000, Math.floor(n)))
}

export function createAntigravitySidecarBridge(options = {}) {
  const envSource = options.env ?? process.env
  const readEnv = () => (typeof envSource === 'function' ? envSource() : envSource) || {}
  const configuredEnv = () => {
    const live = readEnv()
    return { ...process.env, ...live }
  }
  const readRuntime = () => {
    const live = readEnv()
    return {
      lsAddress: String(live.ANTIGRAVITY_LS_ADDRESS || '').trim(),
      csrfToken: String(live.ANTIGRAVITY_CSRF_TOKEN || ''),
      agentApiExe: String(live.ANTIGRAVITY_AGENTAPI_EXE || '').trim(),
      projectId: String(live.ANTIGRAVITY_PROJECT_ID || '').trim(),
      childEnv: configuredEnv(),
    }
  }
  const keyFile = options.brokerKeyPath || options.keyPath || process.env.KEITH_BROKER_KEY || DEFAULT_BROKER_KEY
  const readKey = () => {
    try { return String(fs.readFileSync(keyFile, 'utf8')).trim() } catch { return '' }
  }
  const host = options.host ?? process.env.KEITH_AGY_SIDECAR_HOST ?? DEFAULT_HOST
  const envPort = process.env.KEITH_AGY_SIDECAR_PORT
  const port = options.port ?? (envPort !== undefined && envPort !== '' ? Number(envPort) : DEFAULT_PORT)
  const runFile = options.runFile || options.execFileImpl || execFileAsync
  const fetchImpl = options.fetchImpl || options.fetch || fetch
  const upstreamTimeoutMs = normalizeTimeout(options.upstreamTimeoutMs)
  const diagLog = options.diagLog ?? defaultDiagnosticLogger
  const diag = (level, event, data = {}) => { try { diagLog?.[level]?.('antigravity_sidecar_bridge', event, data) } catch {} }

  async function callConversation(method, payload, rt) {
    if (!rt.lsAddress || !rt.csrfToken) throw new Error('runtime unavailable')
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), upstreamTimeoutMs)
    timer.unref?.()
    try {
      const res = await fetchImpl(`http://${rt.lsAddress}/product.v1.ConversationService/${method}`, {
        method: 'POST', signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': rt.csrfToken,
        },
        body: JSON.stringify(payload),
      })
      const text = await res.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch {}
      if (!res.ok) {
        const detail = data?.message || data?.error?.message || (typeof data?.error === 'string' ? data.error : '') || text.slice(0, 1000)
        throw Object.assign(new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`), { httpStatus: res.status, code: 'UPSTREAM_HTTP_ERROR' })
      }
      if (data === null || typeof data !== 'object') throw new Error('invalid upstream response')
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  const server = http.createServer(async (req, res) => {
    let key = ''
    try {
      key = readKey()
      const authorization = String(req.headers?.authorization || '')
      const match = authorization.match(/^Bearer\s+(.+)$/i)
      if (!key || !match || !equalToken(match[1].trim(), key)) {
        return jsonResponse(res, 401, { ok: false, error: 'unauthorized' })
      }
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname

      if (req.method === 'GET' && pathname === '/health') {
        const rt = readRuntime()
        const hasRuntime = Boolean(rt.lsAddress && rt.csrfToken && rt.agentApiExe)
        return jsonResponse(res, 200, {
          ok: true, mode: 'antigravity-sidecar', pid: process.pid,
          modelSwitchOnFollowup: hasRuntime, hasRuntime,
        })
      }

      if (req.method !== 'POST' || !['/send-message', '/create-conversation', '/get-conversation'].includes(pathname)) {
        return jsonResponse(res, 404, { ok: false, error: 'not found' })
      }

      let body
      try { body = await readBody(req) } catch (err) {
        return jsonResponse(res, err.status || 400, { ok: false, error: err.message })
      }
      const rt = readRuntime()

      if (pathname === '/send-message') {
        const sendStartedAt = Date.now()
        const cid = typeof body.conversationId === 'string' ? body.conversationId.trim() : ''
        const prompt = typeof body.prompt === 'string' ? body.prompt : ''
        if (!cid || !prompt.trim()) return jsonResponse(res, 400, { ok: false, error: 'conversationId and prompt are required' })
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null
        if (!rt.lsAddress || !rt.csrfToken || !rt.agentApiExe) {
          const detail = redactDetail('runtime unavailable', { prompt, csrfToken: rt.csrfToken, key })
          const safeMessage = cappedError('agentapi send-message failed (code=runtime-unavailable): ', detail || 'no error output')
          diag('error', 'external_call_failed', { operation: 'agentapi send-message', method: 'agentapi', route: '/send-message', status: 502, code: 'RUNTIME_UNAVAILABLE', durationMs: Math.max(0, Date.now() - sendStartedAt), error: safeMessage })
          return jsonResponse(res, 502, {
            ok: false, code: 'ANTIGRAVITY_SEND_FAILED', error: safeMessage,
          })
        }
        const args = ['agentapi', 'send-message', '--as-user', ...(model ? [`--model=${model}`] : []), cid, prompt]
        try {
          await runFile(rt.agentApiExe, args, { timeout: normalizeTimeout(body.timeoutMs), windowsHide: true, env: rt.childEnv })
        } catch (err) {
          const scrub = (v) => (v == null ? v : String(v).split(key).join('[redacted]'))
          const safeErr = { code: err?.code, killed: err?.killed, stdout: scrub(err?.stdout), stderr: scrub(err?.stderr) }
          let message = formatAgentApiError(safeErr, { prompt, csrfToken: rt.csrfToken })
          message = redactDetail(message, { prompt, csrfToken: rt.csrfToken, key }).slice(0, MAX_ERROR_CHARS)
          diag('error', 'external_call_failed', { operation: 'agentapi send-message', method: 'agentapi', route: '/send-message', status: 502, code: err?.killed ? 'TIMEOUT' : (typeof err?.code === 'string' || typeof err?.code === 'number' ? String(err.code) : 'ANTIGRAVITY_SEND_FAILED'), durationMs: Math.max(0, Date.now() - sendStartedAt), error: message })
          return jsonResponse(res, 502, { ok: false, code: 'ANTIGRAVITY_SEND_FAILED', error: message })
        }
        return jsonResponse(res, 200, { ok: true, conversationId: cid, model, pid: process.pid })
      }

      if (pathname === '/create-conversation') {
        const createStartedAt = Date.now()
        try {
          const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : rt.projectId
          const payload = {}
          if (projectId) payload.projectId = projectId
          if (typeof body.title === 'string' && body.title) payload.title = body.title
          if (typeof body.model === 'string' && body.model.trim()) payload.model = body.model.trim()
          payload.tags = Array.isArray(body.tags) ? body.tags : ['agent-broker']
          const prompt = typeof body.prompt === 'string' ? body.prompt : ''
          payload.prompt = [{ text: prompt }]
          const created = await callConversation('CreateConversation', payload, rt)
          const conversationId = created?.conversation?.id || created?.conversationId || created?.id || null
          if (!conversationId) throw new Error('CreateConversation returned no conversation.id')
          return jsonResponse(res, 200, { ok: true, conversationId, conversation: created?.conversation ?? created ?? null })
        } catch (err) {
          const detail = redactDetail(err?.message || 'CreateConversation failed', { prompt: body.prompt, csrfToken: rt.csrfToken, key }) || 'request failed'
          const message = cappedError('ConversationService/CreateConversation failed: ', detail)
          diag('error', 'external_call_failed', { operation: 'ConversationService/CreateConversation', method: 'POST', route: '/create-conversation', status: 502, code: typeof err?.httpStatus === 'number' ? 'UPSTREAM_HTTP_ERROR' : String(err?.code || 'ANTIGRAVITY_CREATE_FAILED'), durationMs: Math.max(0, Date.now() - createStartedAt), error: message })
          return jsonResponse(res, 502, { ok: false, code: 'ANTIGRAVITY_CREATE_FAILED', error: message })
        }
      }

      const getStartedAt = Date.now()
      try {
        const cid = typeof body.conversationId === 'string' ? body.conversationId.trim() : ''
        if (!cid) return jsonResponse(res, 400, { ok: false, error: 'conversationId is required' })
        const data = await callConversation('GetConversation', { conversationId: cid }, rt)
        const runState = data.runState ?? data.state?.runState ?? data.conversation?.state?.runState ?? null
        return jsonResponse(res, 200, { ok: true, runState, state: data.state ?? null, conversation: data.conversation ?? null })
      } catch (err) {
        const detail = redactDetail(err?.message || 'GetConversation failed', { csrfToken: rt.csrfToken, key }) || 'request failed'
        const message = cappedError('ConversationService/GetConversation failed: ', detail)
        diag('error', 'external_call_failed', { operation: 'ConversationService/GetConversation', method: 'POST', route: '/get-conversation', status: 502, code: typeof err?.httpStatus === 'number' ? 'UPSTREAM_HTTP_ERROR' : String(err?.code || 'ANTIGRAVITY_GET_FAILED'), durationMs: Math.max(0, Date.now() - getStartedAt), error: message })
        return jsonResponse(res, 502, { ok: false, code: 'ANTIGRAVITY_GET_FAILED', error: message })
      }
    } catch (err) {
      diag('error', 'internal_error', { operation: 'sidecar_http', method: req.method || null, route: String(req.url || '').split('?')[0], status: 500, code: String(err?.code || 'INTERNAL_ERROR'), error: redactDiagText(err?.message || err, { secrets: [key] }) })
      if (!res.headersSent) jsonResponse(res, 500, { ok: false, error: 'internal error' })
      else res.end()
    }
  })

  const start = () => new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolve(server.address())
    })
  })
  const close = async () => {
    if (!server.listening) return
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
  }
  return { server, start, close }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try { return fs.realpathSync(path.resolve(process.argv[1])).toLowerCase() === fs.realpathSync(THIS_FILE).toLowerCase() } catch { return path.resolve(process.argv[1]) === path.resolve(THIS_FILE) }
}

if (isDirectRun()) {
  const bridge = createAntigravitySidecarBridge()
  bridge.start().then((address) => {
    console.log(`[antigravity-agent-room] bridge listening on http://${address.address}:${address.port}`)
  }).catch((err) => {
    console.error('[antigravity-agent-room] bridge failed to start: ' + (err?.code || 'listen error'))
    process.exitCode = 1
  })
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { void bridge.close().finally(() => process.exit(0)) })
}
