import { authorize, deny } from './auth.mjs'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { URL, fileURLToPath } from 'node:url'
import { fetchDshDesktopModels } from '../adapters/dsh/adapter.mjs'
import { fetchAntigravityModels } from '../adapters/antigravity/adapter.mjs'
import { defaultDiagnosticLogger, redactDiagText } from '../core/diagnostic_log.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createTaskContextService } from '../core/task_context.mjs'
import { createCampaignService } from '../core/campaigns.mjs'
import { createContractService } from '../core/contracts.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { createGatewaysRuntime } from '../gateways/index.mjs'
import { createControlService } from './control_service.mjs'
import { getDefaultRoomTitle } from '../core/config.mjs'

const BROKER_DIR = path.dirname(fileURLToPath(import.meta.url))
const ASSETS_DIR = path.join(BROKER_DIR, 'assets')
const BOARD_UI_DIR = path.join(BROKER_DIR, 'board-ui')
const DEFAULT_CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, label: id }))
const DEFAULT_CODEX_MODELS = [
  'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
  'gpt-6', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.6', 'gpt-5.5', 'gpt-5.4', 'gpt-reserve',
]
let codexCache = { at: 0, models: null }
export function readLocalCodexModels() {
  const now = Date.now()
  if (codexCache.models && now - codexCache.at < 15000) return codexCache.models
  try {
    const p = path.join(os.homedir(), '.codex', 'models_cache.json')
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'))
      const raw = Array.isArray(data) ? data : (Array.isArray(data?.models) ? data.models : [])
      const seen = new Set(), out = []
      for (const m of raw) {
        const id = typeof m === 'string' ? m : (m?.slug || m?.id || m?.name)
        if (!id || seen.has(id)) continue
        seen.add(id)
        const levels = Array.isArray(m?.supported_reasoning_levels) ? m.supported_reasoning_levels : []
        const efforts = levels.map((lv) => {
          const eid = typeof lv === 'string' ? lv : (lv?.effort || lv?.id)
          return eid ? { id: String(eid), label: String(eid) } : null
        }).filter(Boolean)
        const defaultEffort = typeof m?.default_reasoning_level === 'string' ? m.default_reasoning_level : (efforts[0]?.id || 'low')
        out.push({ id, label: id, defaultEffort, efforts: efforts.length ? efforts : DEFAULT_CODEX_EFFORTS.map((x) => ({ ...x })) })
      }
      if (out.length) { codexCache = { at: now, models: out }; return codexCache.models }
    }
  } catch {}
  codexCache = { at: now, models: DEFAULT_CODEX_MODELS.map((id) => ({ id, label: id, defaultEffort: 'low', efforts: DEFAULT_CODEX_EFFORTS.map((x) => ({ ...x })) })) }
  return codexCache.models
}

const BOARD_UI_FILES = new Map([
  ['/', 'index.html'],
  ['/board', 'index.html'],
  ['/styles.css', 'styles.css'],
  ['/app.js', 'app.js'],
  ['/dual-mascot-rig.js', 'dual-mascot-rig.js'],
])
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}
// Fixed whitelist entries only. Keys are server-side directory + validated basename, never raw request paths.
const STATIC_CACHE = new Map()
function readStaticEntry(dir, name) {
  const mime = STATIC_MIME[path.extname(name).toLowerCase()]
  if (!mime) return null
  const cacheKey = path.join(dir, name)
  if (STATIC_CACHE.has(cacheKey)) return STATIC_CACHE.get(cacheKey)
  const fp = path.join(dir, name)
  let entry = null
  try {
    if (path.dirname(fp) === dir && fs.statSync(fp).isFile()) {
      const buf = fs.readFileSync(fp)
      entry = { buf, mime, etag: '"' + createHash('sha256').update(buf).digest('hex') + '"' }
    }
  } catch {}
  if (entry) STATIC_CACHE.set(cacheKey, entry)
  return entry
}
function etagMatches(header, etag) {
  if (typeof header !== 'string') return false
  return header.split(',').some((raw) => {
    const token = raw.trim()
    return token === '*' || (token.startsWith('W/') ? token.slice(2) : token) === etag
  })
}
function sendStatic(req, res, entry, cacheControl) {
  const headers = { 'Content-Type': entry.mime, ETag: entry.etag, 'X-Content-Type-Options': 'nosniff' }
  if (cacheControl) headers['Cache-Control'] = cacheControl
  if (etagMatches(req.headers['if-none-match'], entry.etag)) {
    res.writeHead(304, headers)
    return res.end()
  }
  headers['Content-Length'] = entry.buf.length
  res.writeHead(200, headers)
  return res.end(req.method === 'HEAD' ? undefined : entry.buf)
}
const ASSET_CACHE = new Map()
const MIME = { '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp' }
const ASSET_ROUTE = /^\/assets\/([a-z0-9_-]+\.(?:jpg|jpeg|png|webp|svg))$/i
const readJson = (req, limit = 1048576) => new Promise((resolve, reject) => {
  let d = ''
  let tooLarge = false
  req.on('data', (c) => {
    if (tooLarge) return
    d += c
    if (d.length > limit) {
      tooLarge = true
      reject(Object.assign(new Error('Body too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }))
    }
  })
  req.on('end', () => { if (tooLarge) return; try { resolve(JSON.parse(d || '{}')) } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })) } })
  req.on('error', reject)
})

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const UPLOAD_NAME_RE = /^[A-Za-z0-9._-]+$/
const IMAGE_EXT_RE = /\.(?:jpg|jpeg|png|gif|webp|bmp|svg|ico|avif|heic)$/i
const UPLOAD_MIME = {
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif', '.heic': 'image/heic',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.csv': 'text/csv; charset=utf-8',
}
function sanitizeUploadName(raw) {
  let s = String(raw ?? '').trim().replace(/\\/g, '/')
  s = s.split('/').pop() || ''
  s = s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120)
  return s || 'upload.bin'
}
function decodeBase64Payload(raw) {
  let s = String(raw ?? '').trim()
  if (s.startsWith('data:')) {
    const comma = s.indexOf(',')
    if (comma === -1) s = ''
    else s = s.slice(comma + 1)
  }
  s = s.replace(/\s+/g, '')
  if (!s) throw Object.assign(new Error('Empty upload data'), { status: 400, code: 'INVALID_UPLOAD' })
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 === 1) throw Object.assign(new Error('Invalid base64 data'), { status: 400, code: 'INVALID_UPLOAD' })
  const buf = Buffer.from(s, 'base64')
  if (!buf.length) throw Object.assign(new Error('Empty upload data'), { status: 400, code: 'INVALID_UPLOAD' })
  if (buf.length > MAX_UPLOAD_BYTES) throw Object.assign(new Error('Upload too large (max 10MB)'), { status: 413, code: 'PAYLOAD_TOO_LARGE' })
  return buf
}

// 宿主机剪贴板兜底：浏览器/WebView 剪贴板 API 不可用（如 Antigravity WebView）时由 Broker 读取本机系统剪贴板（支持图片与文本，严格兼容 Windows PowerShell 5.1）。
function readWindowsClipboard(uploadsDir, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(Object.assign(new Error('System clipboard read is only available on Windows host'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' }))
      return
    }
    const id = `${Date.now()}-${randomBytes(4).toString('hex')}`
    const storedName = `${id}-clipboard.png`
    const filePath = path.join(uploadsDir, storedName)
    fs.mkdirSync(uploadsDir, { recursive: true })
    const escapedPath = filePath.replace(/'/g, "''")
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'if ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
      '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
      `  if ($null -ne $img) { $img.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); [Console]::Out.Write('IMAGE'); exit 0 }`,
      '}',
      'if ([System.Windows.Forms.Clipboard]::ContainsText()) {',
      '  $txt = [System.Windows.Forms.Clipboard]::GetText()',
      "  if ($null -eq $txt) { $txt = '' }",
      "  [Console]::Out.Write('TEXT:' + $txt)",
      '  exit 0',
      '}',
      "[Console]::Out.Write('EMPTY')"
    ].join('; ')
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(Object.assign(new Error('Clipboard read failed'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' }))
        return
      }
      const out = String(stdout ?? '')
      if (out === 'IMAGE' && fs.existsSync(filePath)) {
        const size = fs.statSync(filePath).size
        resolve({
          kind: 'image',
          text: '',
          attachment: {
            id,
            filename: 'clipboard.png',
            storedName,
            url: '/uploads/' + storedName,
            filePath,
            mimeType: 'image/png',
            size,
            isImage: true,
          },
        })
        return
      }
      if (out.startsWith('TEXT:')) {
        const text = out.slice(5)
        resolve({ kind: text ? 'text' : 'empty', text })
        return
      }
      resolve({ kind: 'empty', text: '' })
    })
  })
}

// 宿主机剪贴板写入兜底：浏览器/WebView 剪贴板写入被拒时由 Broker 以 PowerShell 5.1 STA 写入本机文本剪贴板。
export function writeWindowsClipboard(text, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(Object.assign(new Error('System clipboard write is only available on Windows host'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' }))
      return
    }
    const tmpFile = path.join(os.tmpdir(), `agent-room-clipboard-${Date.now()}-${randomBytes(4).toString('hex')}.txt`)
    try {
      fs.writeFileSync(tmpFile, String(text ?? ''), 'utf8')
    } catch {
      reject(Object.assign(new Error('Clipboard write failed'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' }))
      return
    }
    const escapedTmp = tmpFile.replace(/'/g, "''")
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$txt = [System.IO.File]::ReadAllText('${escapedTmp}', [System.Text.Encoding]::UTF8)`,
      "for ($i = 0; $i -lt 3; $i++) { try { [System.Windows.Forms.Clipboard]::SetDataObject($txt, $true); [Console]::Out.Write('OK'); exit 0 } catch { Start-Sleep -Milliseconds 80 } }",
      "[Console]::Error.Write('CLIPBOARD_WRITE_FAILED'); exit 1"
    ].join('; ')
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      try { fs.unlinkSync(tmpFile) } catch {}
      if (err || String(stdout ?? '').trim() !== 'OK') {
        reject(Object.assign(new Error('Clipboard write failed'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' }))
        return
      }
      resolve({ ok: true })
    })
  })
}

import { readSharedMemoryHints, readSharedSkillHints, exportMemoryCandidate } from '../core/shared_knowledge.mjs'
import { scrubSensitiveText } from '../core/collab_workflows.mjs'
export function startBoardHttpServer({ mnemonDir, skillsDir, authenticate, store, router, dispatcher, taskService, controlService: providedControlService = null, port = 18866, host = '127.0.0.1', fetchDshModels = fetchDshDesktopModels, fetchAgyModels = fetchAntigravityModels, diagLog = defaultDiagnosticLogger, collabCenter: providedCollabCenter = null, taskContextService: providedTaskContextService = null, contractService: providedContractService = null, campaignService: providedCampaignService = null, eventBus: providedEventBus = null, readClipboard: providedReadClipboard = null, writeClipboard: providedWriteClipboard = null }) {
  let collabCenter = providedCollabCenter
  let controlService = providedControlService
  let taskContextService = providedTaskContextService
  let contractService = providedContractService
  const eventBus = providedEventBus || createEventBus()
  const campaignService = providedCampaignService ?? createCampaignService({ store, taskService, eventBus })
  const clipboardReader = providedReadClipboard ?? readWindowsClipboard
  const clipboardWriter = providedWriteClipboard ?? writeWindowsClipboard
  const getTaskContextService = () => taskContextService || (taskContextService = createTaskContextService({ store }))
  const getContractService = () => contractService || (contractService = createContractService({ store }))
  const getControlService = () => controlService || (controlService = createControlService({ store, diagLog, allowHighRiskApprove: process.env.AGENT_BROKER_ALLOW_HIGH_RISK_APPROVE !== '0' }))
  const getCollabCenter = () => collabCenter || (collabCenter = createCollabCenter({
    store, router, skillsDir,
    onReassign: agent => dispatcher?.scheduler?.requestDrain(agent),
    postRoomMessage: taskService ? payload => taskService.submit('room_post',payload,{ actor:payload.sender }) : null,
    eventBus,
    onWakeup: taskService ? (w) => {
      try { dispatcher?.scheduler?.drainAll?.() } catch {}
      if (!w?.roomId || !w?.targetAgent) return { dispatched: false }
      const sender = w.sender || 'keith'
      const posted = taskService.submit('room_post', {
        roomId: w.roomId, sender, content: w.content, mentions: [w.targetAgent], idempotencyKey: w.idempotencyKey,
      }, { actor: sender, override: sender === 'keith' })
      return { dispatched: true, msgId: posted.msgId, wakeups: posted.wakeups }
    } : null,
  }))
  store.ensureRoom('main-group', getDefaultRoomTitle())
  const resolveUploadsDir = () => {
    try {
      const rows = store.all('PRAGMA database_list')
      const main = Array.isArray(rows) ? (rows.find((r) => r.name === 'main') || rows[0]) : null
      if (main && main.file) return path.join(path.dirname(String(main.file)), 'uploads')
    } catch {}
    return path.join(BROKER_DIR, '..', 'data', 'uploads')
  }
  const stateCache = new Map()
  let gatewaysRuntime = null
  let currentBoundPort = port
  const getGatewaysRuntime = () => gatewaysRuntime || (gatewaysRuntime = createGatewaysRuntime({
    store,
    router,
    taskService,
    eventBus,
    authenticate,
    authorize,
    baseUrl: `http://${host}:${currentBoundPort}`,
    tools: [
      { name: 'room_read', description: 'Read room messages', inputSchema: { type: 'object', properties: { roomId: { type: 'string' } }, required: ['roomId'] } },
      { name: 'room_post', description: 'Post room message', inputSchema: { type: 'object', properties: { roomId: { type: 'string' }, content: { type: 'string' } }, required: ['roomId', 'content'] } },
    ],
    callAction: (name, authActor, args = {}) => {
      if (name === 'room_read') return { messages: router.readIncrementalMessages({ ...args, agent: authActor.agentId }) }
      if (name === 'room_post') return taskService.submit('room_post', { ...args, sender: authActor.agentId }, authorize(authActor, 'room_post', args))
      throw Object.assign(new Error(`Unknown gateway tool: ${name}`), { status: 404, code: 'UNKNOWN_TOOL' })
    },
  }))

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now()
    const u = new URL(req.url, `http://${host}:${port}`), p = u.pathname, m = req.method
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
    const diagHttpError = (level, event, data = {}) => { try { diagLog?.[level]?.('board_http', event, { method: m, route: p, durationMs: Math.max(0, Date.now() - startedAt), ...data }) } catch {} }
    try {
      if (p === '/.well-known/agent.json' || p.startsWith('/gateways/')) {
        const handled = await getGatewaysRuntime().handleGatewayHttp({ method: m, pathname: p, headers: req.headers, readBody: () => readJson(req), json })
        if (handled) return
      }
      if (m === 'GET' && p.startsWith('/uploads/')) {
        const name = p.slice('/uploads/'.length)
        if (!name || !UPLOAD_NAME_RE.test(name) || name.includes('..')) return json(404, { ok: false, error: 'Not found' })
        let buf
        try { buf = fs.readFileSync(path.join(resolveUploadsDir(), name)) } catch { return json(404, { ok: false, error: 'Not found' }) }
        const mime = UPLOAD_MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'
        res.writeHead(200, {
          'Content-Type': mime,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=3600',
          'Content-Length': buf.length,
        })
        return res.end(buf)
      }
      let auth
      const pause = p.match(/^[/]api[/]rooms[/]([^/]+)[/]pause$/)
      const recovery = p === '/api/sessions/recover'
      const newSession = p === '/api/sessions/new'
      const taskContextRoute = p.match(/^\/api\/tasks\/([^/]+)\/context$/)
      const contractFreezeRoute = p.match(/^\/api\/contracts\/([^/]+)\/freeze$/)
      const contractItemRoute = p.match(/^\/api\/contracts\/([^/]+)$/)
      const campaignItem = p.match(/^[/]api[/]campaigns[/]([^/]+)$/)
      const intervene = p.match(/^[/]api[/]tasks[/]([^/]+)[/]intervene$/)
      const candidateAction = p.match(/^[/]api[/]memory-candidates[/]([^/]+)[/](export|discard)$/)
      let action = pause ? 'room_pause' : recovery ? 'recover_session'
        : intervene ? 'task_intervene'
        : candidateAction || p === '/api/memory-candidates' ? 'memory_candidate_write'
        : p === '/api/campaigns' ? 'campaign_create' : campaignItem ? 'campaign_update'
        : (p === '/api/clipboard/read' || p === '/api/clipboard/write') ? 'room_post'
        : p === '/api/post' ? 'room_post'
        : p === '/api/uploads' ? 'room_post'
        : p === '/api/review-gates' ? 'review_gate_record'
        : taskContextRoute ? 'task_context_set'
        : contractFreezeRoute ? 'contract_freeze'
        : contractItemRoute ? 'contract_update'
        : p === '/api/contracts' ? 'contract_create'
        : (p === '/api/collab/write-extend' || p === '/api/collab/claims/extend') ? 'write_extend'
        : 'board_admin'
      if (m === 'POST' || m === 'PATCH' || m === 'PUT') {
        const header=req.headers.authorization
        if (!authenticate || !header?.startsWith('Bearer ')) deny()
        auth=authenticate(header.slice(7))
        if (intervene && auth.scopes?.includes('control:admin')) action = 'board_admin'
        authorize(auth,action)
      }
      const readBody = async (limit) => {
        const body = await readJson(req, limit)
        authorize(auth,action,body)
        if (p.endsWith('/broadcasts/ack') && body.agent && body.agent!==auth.agentId) deny('FORBIDDEN_IMPERSONATION')
        return body
      }
      const requireRouteAuth = (routeAction) => {
        const header = req.headers.authorization
        if (!authenticate || !header?.startsWith('Bearer ')) deny()
        const routeAuth = authenticate(header.slice(7))
        authorize(routeAuth, routeAction)
        return routeAuth
      }
      if (m === 'GET' && ['/api/knowledge/skills','/api/knowledge/memories','/api/memory-candidates'].includes(p)) {
        const reader = requireRouteAuth('memory_candidate_list')
        const query = key => u.searchParams.get(key) || undefined
        if (p.endsWith('/skills')) return json(200,{ ok:true, skills:readSharedSkillHints({skillsDir,targetAgent:reader.agentId}).skills })
        if (p.endsWith('/memories')) return json(200,{ ok:true, memories:readSharedMemoryHints({
          mnemonDir, projectSlug:query('project'), keywords:(query('q') || '').split(/\s+/), maxItems:query('limit')
        }) })
        return json(200,{ ok:true,candidates:store.listMemoryCandidates({status:query('status'),roomId:query('roomId'),limit:query('limit')}) })
      }
      if (m === 'POST' && intervene) {
        const body = await readBody()
        return json(200,getCollabCenter().interveneTask({...body,taskId:decodeURIComponent(intervene[1]),actor:auth.agentId},auth))
      }
      if (m === 'POST' && p === '/api/memory-candidates') {
        const {roomId,sourceType,sourceId,campaignId,taskId,kind,scope,topicKey,credibility,title,body} = await readBody()
        const candidate = store.saveMemoryCandidate({roomId,sourceType,sourceId,campaignId,taskId,kind,scope,topicKey,credibility,
          title:scrubSensitiveText(title,200),body:scrubSensitiveText(body,2000),createdBy:auth.agentId})
        return json(200,{ok:true,candidate})
      }
      if (m === 'POST' && candidateAction) {
        await readBody()
        const id = decodeURIComponent(candidateAction[1])
        if (candidateAction[2] === 'export') return json(200,exportMemoryCandidate(store,id,auth,{mnemonDir}))
        const row = store.getMemoryCandidate(id)
        if (!row) return json(404,{ok:false,error:'CANDIDATE_NOT_FOUND'})
        if (row.status !== 'candidate') return json(409,{ok:false,error:'CANDIDATE_ALREADY_HANDLED'})
        return json(200,{ok:true,candidate:store.updateMemoryCandidateStatus(id,{status:'discarded'})})
      }
      if (m === 'GET' && p === '/api/campaigns') {
        requireRouteAuth('campaign_list')
        const campaigns = campaignService.listCampaigns({ roomId: u.searchParams.get('roomId'), status: u.searchParams.get('status') })
        return json(200, { ok: true, campaigns })
      }
      if ((m === 'POST' && p === '/api/campaigns') || (m === 'PATCH' && campaignItem)) {
        const body = await readBody()
        const actor = auth.agentId
        if (body.dispatchCommand === true) authorize(auth, 'room_post', { sender: actor })
        return json(200, campaignItem
          ? campaignService.updateCampaign({ ...body, campaignId: decodeURIComponent(campaignItem[1]), actor })
          : campaignService.createCampaign({ ...body, actor }))
      }
      if (m==='POST' && pause) {
        const body = await readBody()
        return json(200,{ok:true,...router.pauseRoom({roomId:decodeURIComponent(pause[1]),reason:body.reason,...authorize(auth,action,body)})})
      }
      if (m==='POST' && recovery) {
        const {roomId,agent,expectedVersion,mode='manual'} = await readBody()
        if (mode!=='manual' || !Number.isSafeInteger(expectedVersion) || expectedVersion<1) return json(409,{ok:false,code:'SESSION_RECOVERY_DENIED'})
        const result = await getControlService().executeControl({owner:auth.agentId,authActor:auth,
          payload:{kind:'control',action,roomId,agent,expectedVersion,mode,actor:auth.agentId}})
        const data=result.result ?? result; return json(data.ok===false?data.status||409:200,data)
      }
      if (m==='POST' && newSession) {
        const {roomId,agent,model,reasoningEffort} = await readBody()
        const result = await getControlService().executeControl({owner:auth.agentId,authActor:auth,
          payload:{kind:'control',action:'new_session',roomId,agent,model,reasoningEffort,actor:auth.agentId}})
        const data=result.result ?? result; return json(data.ok===false?data.status||400:200,data)
      }
      if (m === 'GET' && p === '/api/events') {
        const header = req.headers.authorization
        if (!authenticate || !header?.startsWith('Bearer ')) deny()
        const routeAuth = authenticate(header.slice(7))
        if (!routeAuth?.agentId) deny()
        const roomId = u.searchParams.get('roomId') || null
        const types = (u.searchParams.get('types') || '').split(',').map((s) => s.trim()).filter(Boolean)
        const filterOpts = { roomId, types: types.length ? types : null }
        const headerLast = req.headers['last-event-id']
        const lastRaw = (headerLast != null && String(headerLast).trim() !== '') ? String(headerLast).trim() : ((u.searchParams.get('lastEventId') || '').trim() || '0')
        const cursor = Number(lastRaw)
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > eventBus.latestEventId()) return json(400, { ok: false, code: 'INVALID_LAST_EVENT_ID', error: 'Invalid Last-Event-ID cursor' })
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
        })
        res.flushHeaders?.()
        if (!res.writableEnded) res.write(': connected\n\n')
        const frame = (ev) => {
          if (res.writableEnded) return
          res.write(`id: ${ev.eventId}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
        }
        // Replay first, then switch to live: subscribe up front and buffer so no event falls between replay and live.
        let replayDone = false
        const buffered = []
        const unsubscribe = eventBus.subscribe((ev) => {
          if (!replayDone) { buffered.push(ev); return }
          frame(ev)
        }, filterOpts)
        const replay = eventBus.since(cursor, { limit: 500, ...filterOpts })
        let lastSent = cursor
        for (const ev of replay) { frame(ev); lastSent = Math.max(lastSent, ev.eventId) }
        replayDone = true
        for (const ev of buffered) { if (ev.eventId > lastSent) { frame(ev); lastSent = ev.eventId } }
        let closed = false
        const heartbeat = setInterval(() => { if (!closed && !res.writableEnded) { try { res.write(': keepalive\n\n') } catch {} } }, 15000)
        heartbeat.unref?.()
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
        }
        req.on('aborted', cleanup)
        res.on('close', cleanup)
        res.on('error', cleanup)
        return
      }
      if ((m === 'GET' || m === 'HEAD') && BOARD_UI_FILES.has(p)) {
        const entry = readStaticEntry(BOARD_UI_DIR, BOARD_UI_FILES.get(p))
        if (!entry) return json(404, { ok: false, error: 'Not found' })
        return sendStatic(req, res, entry, 'no-cache')
      }
      if ((m === 'GET' || m === 'HEAD') && p.startsWith('/assets/')) {
        // Only one plain basename is accepted; encoded slashes, dot-segments and nested paths never reach the filesystem.
        const match = ASSET_ROUTE.exec(p)
        if (!match) return json(404, { ok: false, error: 'Not found' })
        const name = match[1].toLowerCase()
        let entry = ASSET_CACHE.get(name)
        if (!entry) {
          const bufEntry = readStaticEntry(ASSETS_DIR, name)
          if (!bufEntry) return json(404, { ok: false, error: 'Asset not found' })
          entry = { buf: bufEntry.buf, mime: MIME[path.extname(name).toLowerCase()] || 'image/jpeg', etag: bufEntry.etag }
          ASSET_CACHE.set(name, entry)
        }
        return sendStatic(req, res, entry, 'public, max-age=3600')
      }
      if (m === 'GET' && p === '/api/antigravity-models') {
        try {
          const models = await fetchAgyModels()
          if (!Array.isArray(models)) throw new TypeError('Invalid Antigravity model catalog')
          return json(200, { ok: true, models })
        } catch (err) {
          diagHttpError('error', 'http_error', { status: 502, code: err?.code || 'ANTIGRAVITY_MODELS_FAILED', error: redactDiagText(err?.message || err) })
          return json(502, { ok: false, error: err?.message || 'Failed to load Antigravity models' })
        }
      }
      if (m === 'GET' && p === '/api/dsh-models') {
        try {
          const models = await fetchDshModels()
          if (!Array.isArray(models)) throw new TypeError('Invalid DSH model catalog')
          return json(200, { ok: true, models })
        } catch (err) {
          diagHttpError('error', 'http_error', { status: 502, code: err?.code || 'DSH_MODELS_FAILED', error: redactDiagText(err?.message || err) })
          return json(502, { ok: false, error: err?.message || 'Failed to load DSH models' })
        }
      }
      if (m === 'GET' && p === '/api/codex-models') return json(200, { ok: true, models: readLocalCodexModels() })
      if (m === 'GET' && p === '/api/state') {
        const requestedRoomId = u.searchParams.get('roomId') || '', rev = store.revision()
        // Resolve the default room before consulting stateCache so omitted and explicit requests share the resolved key.
        const rooms = store.all(`SELECT r.*,COALESCE(mc.cnt,0) AS msg_count,COALESCE(tc.cnt,0) AS active_task_count,
            COALESCE(mm.last_msg_at,0) AS last_msg_at,COALESCE(mm.last_msg_id,0) AS last_msg_id,
            COALESCE(km.last_keith_mention_id,0) AS last_keith_mention_id,
            COALESCE(bc.last_broadcast_id,0) AS last_broadcast_id,
            COALESCE(tm.last_task_at,0) AS last_task_at,
            MAX(COALESCE(mm.last_msg_at,0),COALESCE(tm.last_task_at,0),r.created_at) AS last_activity_at
          FROM rooms r
          LEFT JOIN (SELECT room_id,COUNT(*) AS cnt FROM messages WHERE msg_type NOT IN ('queue','dispatch','steer') GROUP BY room_id) mc ON mc.room_id=r.room_id
          LEFT JOIN (SELECT room_id,COUNT(*) AS cnt FROM tasks WHERE exec_status IN ('queued','claimed','delivered','accepted','running','cancel_requested','recovering','unknown') GROUP BY room_id) tc ON tc.room_id=r.room_id
          LEFT JOIN (SELECT room_id,MAX(created_at) AS last_msg_at,MAX(msg_id) AS last_msg_id FROM messages WHERE msg_type NOT IN ('queue','dispatch','steer') GROUP BY room_id) mm ON mm.room_id=r.room_id
          LEFT JOIN (SELECT room_id,MAX(msg_id) AS last_keith_mention_id FROM messages WHERE msg_type NOT IN ('queue','dispatch','steer') AND sender<>'keith' AND (mentions_json LIKE '%"keith"%' OR mentions_json LIKE '%"all"%' OR content LIKE '%@keith%' OR content LIKE '%@所有人%') GROUP BY room_id) km ON km.room_id=r.room_id
          LEFT JOIN (SELECT room_id,MAX(msg_id) AS last_broadcast_id FROM messages WHERE msg_type NOT IN ('queue','dispatch','steer') AND mentions_json LIKE '%"all"%' GROUP BY room_id) bc ON bc.room_id=r.room_id
          LEFT JOIN (SELECT room_id,MAX(created_at) AS last_task_at FROM tasks GROUP BY room_id) tm ON tm.room_id=r.room_id
          ORDER BY last_activity_at DESC, r.created_at DESC`)
        const fallbackRoom = rooms.find((room) => room.status !== 'archived') || rooms[0]
        const requestedSessionId = (u.searchParams.get('sessionId') || '').trim()
        let resolvedRoomId = requestedRoomId
        if (!resolvedRoomId && requestedSessionId) {
          const boundRoomIds = new Set(store.all("SELECT room_id FROM topic_bindings WHERE agent='dsh' AND native_session_id=?", requestedSessionId).map((row) => row.room_id))
          // rooms is already ordered by recent activity; prefer a visible room when bindings tie.
          const boundRooms = rooms.filter((room) => boundRoomIds.has(room.room_id))
          resolvedRoomId = (boundRooms.find((room) => room.status !== 'archived') || boundRooms[0] || fallbackRoom)?.room_id || ''
        }
        if (!resolvedRoomId) resolvedRoomId = fallbackRoom ? fallbackRoom.room_id : 'main-group'
        let c = stateCache.get(resolvedRoomId)
        if (!c || c.rev !== rev) {
          const messages = store.all("SELECT * FROM (SELECT * FROM messages WHERE room_id=? AND msg_type NOT IN ('queue','dispatch','steer') ORDER BY msg_id DESC LIMIT 200) ORDER BY msg_id", resolvedRoomId)
          const tasks = store.all('SELECT * FROM tasks WHERE room_id=? ORDER BY created_at DESC LIMIT 50', resolvedRoomId)
          const agents = store.all('SELECT agent,last_heartbeat_at FROM agent_capabilities')
          const museOutbox = typeof store.listMuseOutbox === 'function' ? store.listMuseOutbox(resolvedRoomId, 20) : []
          const bindings = store.all('SELECT agent,session_state,isolated_reason,isolated_at,binding_version FROM topic_bindings WHERE room_id=? ORDER BY agent', resolvedRoomId)
          const roomBindings = bindings.map((b) => {
            let waitingCount = 0
            try {
              waitingCount = Number(store.get("SELECT COUNT(*) AS c FROM tasks WHERE room_id=? AND target_agent=? AND exec_status IN ('queued','claimed','recovering')", resolvedRoomId, b.agent)?.c || 0)
            } catch {}
            return { agent: b.agent, session_state: b.session_state || 'idle', isolated_reason: b.isolated_reason ?? null, isolated_at: b.isolated_at ?? null, binding_version: b.binding_version, waitingCount }
          })
          const buf = Buffer.from(JSON.stringify({ ok: true, pid: process.pid, roomId: resolvedRoomId, metrics: store.healthMetrics(), rooms, messages, tasks, agents, museOutbox, bindings: roomBindings, roomBindings }), 'utf8')
          c = { rev, buf, etag: `"r${rev}-${createHash('sha256').update(resolvedRoomId).digest('hex').slice(0, 16)}"` }
          if (stateCache.size > 64) stateCache.clear()
          stateCache.set(resolvedRoomId, c)
        }
        if (req.headers['if-none-match'] === c.etag) { res.writeHead(304, { ETag: c.etag, 'Cache-Control': 'no-cache, no-store, must-revalidate' }); return res.end() }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: c.etag, 'Cache-Control': 'no-cache, no-store, must-revalidate' }); return res.end(c.buf)
      }
      if (m === 'POST' && p === '/api/rooms') {
        const body = await readBody()
        if (!body || typeof body.roomId !== 'string' || !body.roomId.trim()) return json(400, { ok: false, error: 'roomId is required' })
        const roomId = body.roomId.trim(), title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : roomId
        return json(200, { ok: true, room: store.ensureRoom(roomId, title) })
      }
      if (m === 'PATCH' && p.startsWith('/api/rooms/')) {
        const rawId = p.slice(11)
        if (!rawId || rawId.includes('/')) return json(404, { ok: false, error: 'Room not found' })
        let roomId; try { roomId = decodeURIComponent(rawId) } catch { return json(400, { ok: false, error: 'Invalid roomId' }) }
        const body = await readBody()
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { ok: false, error: 'Invalid request body' })
        const sets = [], params = []
        if ('title' in body) {
          if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200) return json(400, { ok: false, error: 'title must be 1-200 characters' })
          sets.push('title=?'); params.push(body.title.trim())
        }
        if ('status' in body) {
          if (body.status !== 'archived' && body.status !== 'active') return json(400, { ok: false, error: "status must be 'archived' or 'active'" })
          sets.push('status=?'); params.push(body.status)
        }
        if (!sets.length) return json(400, { ok: false, error: 'Provide title or status' })
        if (!store.get('SELECT room_id FROM rooms WHERE room_id=?', roomId)) return json(404, { ok: false, error: 'Room not found' })
        store.run(`UPDATE rooms SET ${sets.join(',')} WHERE room_id=?`, ...params, roomId)
        return json(200, { ok: true, room: store.get('SELECT * FROM rooms WHERE room_id=?', roomId) })
      }
      if (m === 'POST' && p.startsWith('/api/rooms/') && p.endsWith('/resume')) {
        const roomId = decodeURIComponent(p.slice(11, -7))
        store.run("UPDATE rooms SET status='active',round_count=0,wakeup_count=0 WHERE room_id=?", roomId)
        dispatcher.scheduler?.drainAll()
        return json(200, { ok: true, roomId, status: 'active' })
      }
    if (m === 'GET' && p === '/api/collab/overview') {
      const raw = u.searchParams.get('roomId') || req.headers['x-collab-room'] || ''
      const overviewRoomId = typeof raw === 'string' && raw.trim() ? raw.trim() : null
      const reader = req.headers.authorization ? requireRouteAuth('memory_candidate_list') : null
      const overview = getCollabCenter().getOverview({ roomId: overviewRoomId })
      if (!reader) {
        delete overview.memoryCandidates
        delete overview.sharedSkills
        for (const task of overview.tasks ?? []) {
          if (task.taskContext) {
            delete task.taskContext.memoryHints
            delete task.taskContext.skillHints
          }
        }
      }
      return json(200, overview)
    }
      if (m === 'GET' && p === '/api/collab/claims') {
        const project = u.searchParams.get('project') || undefined
        const status = u.searchParams.get('status') || 'active'
        return json(200, { ok: true, claims: getCollabCenter().listClaims({ project, status }) })
      }
      if (m === 'POST' && p === '/api/collab/claims') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().claimWrite({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/claims/handoff') {
        const body = await readBody()
        return json(200, { ok: true, claim: getCollabCenter().handoffWrite({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/claims/release') {
        const body = await readBody()
        return json(200, { ok: true, claim: getCollabCenter().releaseWrite({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/deliver') {
        const body = await readBody()
        return json(200, { ok: true, task: getCollabCenter().submitDelivery({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/review') {
        const body = await readBody()
        return json(200, { ok: true, task: getCollabCenter().submitReview({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/help') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().requestHelp({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/help/resolve') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().resolveHelp({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/claims/wait') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().waitForClaim({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/decisions') {
        const body = await readBody()
        return json(200, { ok: true, decision: getCollabCenter().submitDecision({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/decisions/decide') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().decideDecision({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/approvals/decide') {
        const body = await readBody()
        const res = await getControlService().executeControl({
          owner: auth.agentId,
          payload: { ...body, action: 'approval_decide', actor: auth.agentId },
        })
        const out = res?.result || { ok: false, status: 400, error: 'Approval decision failed' }
        return json(out.ok ? 200 : (Number(out.status) || 400), out)
      }
      if (m === 'POST' && p === '/api/collab/broadcasts/ack') {
        const body = await readBody()
        return json(200, { ok: true, ack: getCollabCenter().ackBroadcast({ ...body, actor: auth.agentId }) })
      }
      if (m === 'GET' && p === '/api/collab/issues') {
        const status = u.searchParams.get('status') || null
        const mod = u.searchParams.get('module') || null
        return json(200, { ok: true, issues: getCollabCenter().listIssues({ status, module: mod }) })
      }
      if (m === 'POST' && p === '/api/collab/issues') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().reportIssue({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/issues/manage') {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().manageIssue({ ...body, actor: auth.agentId }) })
      }
      if (m === 'GET' && p === '/api/collab/recommend') {
        const project = u.searchParams.get('project') || ''
        const tags = u.searchParams.get('tags') || ''
        const prompt = u.searchParams.get('prompt') || ''
        const exclude = (u.searchParams.get('exclude') || '').split(',').map((s) => s.trim()).filter(Boolean)
        return json(200, getCollabCenter().recommendAssignee({ project, tags, prompt, excludeAgents: exclude }))
      }
      if (m === 'POST' && p === '/api/collab/profiles') {
        const body = await readBody()
        return json(200, { ok: true, profile: getCollabCenter().updateAgentProfile({ ...body, actor: auth.agentId }) })
      }
      if (m === 'POST' && p === '/api/collab/takeover') {
        const body = await readBody()
        return json(200, getCollabCenter().takeoverTask({ ...body, actor: auth.agentId }))
      }
      if (m === 'GET' && p === '/api/deliveries') {
        requireRouteAuth('message_deliveries')
        const msgId = u.searchParams.get('msgId') || null
        const roomId = u.searchParams.get('roomId') || null
        const agent = u.searchParams.get('agent') || null
        const limitRaw = Number(u.searchParams.get('limit'))
        const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 50
        const deliveries = typeof store.listMessageDeliveries === 'function' ? store.listMessageDeliveries({ msgId, roomId, agent, limit }) : []
        return json(200, { ok: true, deliveries })
      }
      if (m === 'GET' && p === '/api/review-gates') {
        requireRouteAuth('review_gate_list')
        const taskId = u.searchParams.get('taskId') || ''
        const commitHash = u.searchParams.get('commitHash') || u.searchParams.get('commit') || null
        return json(200, { ok: true, taskId, gates: getCollabCenter().listReviewGates(taskId, { commitHash }) })
      }
      if (m === 'POST' && p === '/api/review-gates') {
        const body = await readBody()
        const result = getCollabCenter().recordGateVerdict({ ...body, actor: auth.agentId },auth)
        return json(200, { ok: true, ...result, gate: result })
      }
      if (m === 'GET' && p === '/api/agents') {
        requireRouteAuth('agent_list')
        const statusRaw = u.searchParams.get('status')
        const status = statusRaw === 'all' ? null : (statusRaw || 'active')
        const kind = u.searchParams.get('kind') || null
        const tenantId = u.searchParams.get('tenantId') || null
        return json(200, { ok: true, agents: typeof store.listAgents === 'function' ? store.listAgents({ status, kind, tenantId }) : [] })
      }
      if (m === 'GET' && p === '/api/contracts') {
        requireRouteAuth('contract_list')
        const contractId = u.searchParams.get('contractId') || null
        const status = u.searchParams.get('status') || null
        return json(200, { ok: true, contracts: getContractService().listContracts({ contractId, status }) })
      }
      if (m === 'GET' && contractItemRoute) {
        requireRouteAuth('contract_get')
        let contractId
        try { contractId = decodeURIComponent(contractItemRoute[1]) } catch { return json(400, { ok: false, error: 'Invalid contractId' }) }
        const versionRaw = u.searchParams.get('version')
        const version = versionRaw == null || versionRaw === '' ? null : Number(versionRaw)
        return json(200, { ok: true, contract: getContractService().getContract(contractId, version) })
      }
      if (m === 'POST' && p === '/api/contracts') {
        const body = await readBody()
        return json(200, { ok: true, contract: getContractService().createContract({ ...body, owner: auth.agentId, actor: auth.agentId }) })
      }
      if (m === 'PATCH' && contractItemRoute) {
        const body = await readBody()
        let contractId
        try { contractId = decodeURIComponent(contractItemRoute[1]) } catch { return json(400, { ok: false, error: 'Invalid contractId' }) }
        return json(200, { ok: true, ...getContractService().updateContract({ ...body, contractId, actor: auth.agentId }) })
      }
      if (m === 'POST' && contractFreezeRoute) {
        const body = await readBody()
        let contractId
        try { contractId = decodeURIComponent(contractFreezeRoute[1]) } catch { return json(400, { ok: false, error: 'Invalid contractId' }) }
        return json(200, { ok: true, contract: getContractService().freezeContract({ ...body, contractId, actor: auth.agentId }) })
      }
      if (m === 'GET' && taskContextRoute) {
        requireRouteAuth('task_context_get')
        let taskId
        try { taskId = decodeURIComponent(taskContextRoute[1]) } catch { return json(400, { ok: false, error: 'Invalid taskId' }) }
        const context = getTaskContextService().getTaskContext(taskId)
        const injection = getTaskContextService().buildContextInjection(taskId)
        const includeInjection = ['1', 'true'].includes(String(u.searchParams.get('includeInjection') || '').toLowerCase())
        return json(200, { ok: true, context, injection, ...(includeInjection ? { injectionText: injection } : {}) })
      }
      if ((m === 'PUT' || m === 'POST') && taskContextRoute) {
        const body = await readBody()
        let taskId
        try { taskId = decodeURIComponent(taskContextRoute[1]) } catch { return json(400, { ok: false, error: 'Invalid taskId' }) }
        return json(200, { ok: true, context: getTaskContextService().upsertTaskContext({ ...body, taskId, actor: auth.agentId }) })
      }
      if (m === 'POST' && (p === '/api/collab/claims/extend' || p === '/api/collab/write-extend')) {
        const body = await readBody()
        return json(200, { ok: true, ...getCollabCenter().extendClaim({ ...body, actor: auth.agentId }) })
      }
      if (m === 'GET' && (p === '/api/collab/conflicts' || p === '/api/collab/write-conflicts')) {
        const routeAuth = requireRouteAuth('write_conflicts')
        const project = u.searchParams.get('project') || null
        const scope = (u.searchParams.get('scope') || '').split(',').map((s) => s.trim()).filter(Boolean)
        return json(200, { ok: true, conflicts: getCollabCenter().listConflicts({ project, scope, actor: routeAuth.agentId }) })
      }
      if (m === 'POST' && p === '/api/uploads') {
        const body = await readBody(16 * 1024 * 1024)
        const buf = decodeBase64Payload(body.dataBase64 ?? body.data)
        const declaredName = String(body.filename || 'upload.bin').trim().replace(/\\/g, '/').split('/').pop() || 'upload.bin'
        const safeName = sanitizeUploadName(declaredName)
        const storedName = `${Date.now()}-${randomBytes(4).toString('hex')}-${safeName}`
        const uploadsDir = resolveUploadsDir()
        fs.mkdirSync(uploadsDir, { recursive: true })
        const filePath = path.join(uploadsDir, storedName)
        fs.writeFileSync(filePath, buf)
        const mimeType = String(body.mimeType || UPLOAD_MIME[path.extname(safeName).toLowerCase()] || 'application/octet-stream')
        return json(200, {
          ok: true,
          id: randomUUID(),
          filename: declaredName.slice(0, 200),
          storedName,
          url: '/uploads/' + storedName,
          filePath,
          mimeType,
          size: buf.length,
          isImage: mimeType.startsWith('image/') || IMAGE_EXT_RE.test(safeName),
        })
      }
      if (m === 'POST' && p === '/api/clipboard/read') {
        await readBody()
        const raw = await clipboardReader(resolveUploadsDir())
        if (raw && typeof raw === 'object') {
          if (raw.kind === 'image' && raw.attachment) return json(200, { ok: true, kind: 'image', attachment: raw.attachment, text: '' })
          const txt = String(raw.text ?? '')
          return json(200, { ok: true, kind: txt ? 'text' : 'empty', text: txt })
        }
        const text = String(raw ?? '')
        return json(200, { ok: true, text })
      }
      if (m === 'POST' && p === '/api/clipboard/write') {
        const body = await readBody()
        if (typeof body.text !== 'string' || !body.text) return json(400, { ok: false, error: 'text is required', code: 'INVALID_TEXT' })
        await clipboardWriter(body.text)
        return json(200, { ok: true })
      }
      if (m === 'POST' && p === '/api/post') {
        const body = await readBody(), roomId = body.roomId || 'main-group'
        if (store.get('SELECT status FROM rooms WHERE room_id=?', roomId)?.status === 'archived') return json(409, { ok: false, error: 'Room is archived' })
        const posted = taskService.submit('room_post', { roomId, sender: auth.agentId, content: body.content, mentions: body.mentions, models: body.models, broadcast: body.broadcast, idempotencyKey: body.idempotencyKey, ...(body.deliverNotice === true ? { deliverNotice: true } : {}) }, authorize(auth,'room_post',body))
        return json(200, { ok: true, posted, dispatched: posted.dispatched, wakeupFeedback: posted.wakeupFeedback || [] })
      }
      json(404, { ok: false, error: 'Not found' })
    } catch (err) {
      const status = Number(err?.status) || 400
      diagHttpError(status >= 500 ? 'error' : 'warn', status===403?'auth.impersonation_blocked':'http_request_failed', { status, code: err?.code || 'REQUEST_FAILED', error: redactDiagText(err?.message || err) })
      const payload = { ok: false, error: err.message }
      if (err?.code) payload.code = err.code
      if (err?.conflictWith !== undefined) payload.conflictWith = err.conflictWith
      if (err?.stale !== undefined) payload.stale = err.stale
      if (err?.cycle !== undefined) payload.cycle = err.cycle
      if (err?.suggestIssueReport !== undefined) payload.suggestIssueReport = err.suggestIssueReport
      json(status, payload)
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const addr = server.address()
      const boundPort = addr && typeof addr === 'object' ? addr.port : port
      currentBoundPort = boundPort
      resolve({
        url: `http://${host}:${boundPort}/board`,
        port: boundPort,
        close: () => new Promise((r) => { try { gatewaysRuntime?.close?.() } catch {}; server.close(r) }),
      })
    })
  })
}
