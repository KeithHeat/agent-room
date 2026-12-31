import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { getPipeName } from '../core/config.mjs'

export const DEFAULT_PIPE_PATH = getPipeName()
export const MAX_FRAME_BYTES = 4 * 1024 * 1024

export function ensureBrokerKey(secretsDir) {
  fs.mkdirSync(secretsDir, { recursive: true })
  const keyPath = path.join(secretsDir, 'broker.key')
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath, 'utf8').trim()
    if (/^[0-9a-f]{64}$/i.test(existing)) return { keyPath, key: existing }
  }
  const key = crypto.randomBytes(32).toString('hex')
  const tmpPath = `${keyPath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, key + '\n', { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, keyPath)
  if (process.platform === 'win32' && process.env.USERNAME) {
    try { execFileSync('icacls', [keyPath, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(R,W)`], { stdio: 'ignore', windowsHide: true }) } catch {}
  }
  return { keyPath, key }
}

export function verifyAuthToken(provided, expectedHex) {
  if (typeof provided !== 'string' || typeof expectedHex !== 'string' || !provided || provided.length !== expectedHex.length) return false
  const a = Buffer.from(provided, 'utf8'), b = Buffer.from(expectedHex, 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export function deny(code='UNAUTHORIZED') {
  throw Object.assign(new Error(code), {code,status:code==='UNAUTHORIZED'?401:403})
}
export function ensureAgentKeys(dir) {
  const file = path.join(dir,'agent-keys.json')
  fs.mkdirSync(dir,{recursive:true})
  if (!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify({version:1,allowLegacySharedKey:true,keys:[]}),{flag:'wx',mode:0o600})
  const data = JSON.parse(fs.readFileSync(file,'utf8'))
  if (data.version!==1 || !Array.isArray(data.keys)) deny()
  return data
}
const basic = ['room:read','room:post','task:dispatch','task:control','collab:write']
export function resolveAuthActor(token,claimed,store,shared,{verifyGatewayToken=null}={}) {
  if (!token || typeof token!=='string' || store?.version!==1) deny()
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  const hits = store.keys.filter(k=>verifyAuthToken(hash,k.tokenHash))
  if (hits.length) {
    const k = hits[0]
    if (hits.length!==1 || k.revokedAt!==null || !k.keyId || !['keith','codex','muse','dsh','antigravity'].includes(k.agent) || !Array.isArray(k.scopes) ||
        (k.expiresAt!=null && !(k.expiresAt>Date.now()))) deny()
    if (claimed!=null && claimed!==k.agent) deny('FORBIDDEN_IMPERSONATION')
    return Object.freeze({agentId:k.agent,keyId:k.keyId,scopes:Object.freeze([...k.scopes]),legacy:false,tenantId:k.tenantId ?? 'default'})
  }
  // A gateway entry point never falls back to the shared key.
  if (verifyGatewayToken != null) {
    const actor = verifyGatewayToken(token)
    if (!actor?.agentId || !actor.keyId || actor.legacy || !Array.isArray(actor.scopes)) deny()
    if (claimed!=null && claimed!==actor.agentId) deny('FORBIDDEN_IMPERSONATION')
    return Object.freeze({agentId:actor.agentId,keyId:actor.keyId,tenantId:actor.tenantId ?? 'default',
      scopes:Object.freeze([...actor.scopes]),legacy:false,gateway:true})
  }
  if (store.allowLegacySharedKey!==true || !verifyAuthToken(token,shared)) deny()
  if (claimed==='keith') deny('LEGACY_PRIVILEGE_DENIED')
  if (!['codex','dsh','antigravity','muse'].includes(claimed) || store.keys.some(k=>k.agent===claimed)) deny()
  return Object.freeze({agentId:claimed,keyId:'legacy-shared',scopes:Object.freeze([...basic]),legacy:true,tenantId:'default'})
}
export function authorize(auth,action,p={}) {
  const {agentId:a,legacy,scopes}=auth
  const admin=['room_pause','recover_session','board_admin'].includes(action)
  if (legacy && (admin || p.override || p.scopes?.includes?.('control:admin'))) deny('LEGACY_PRIVILEGE_DENIED')
  const fields=['sender','actor','requesterAgent','waiterAgent','reporterAgent','proposerAgent','delegatedBy']
  if (!admin && action!=='cloud_control') fields.push('agent')
  for (const k of fields) if (p[k]!=null && p[k]!==a) deny('FORBIDDEN_IMPERSONATION')
  if (p.override && a!=='keith') deny('FORBIDDEN_IMPERSONATION')
  // ISSUE-011: an independent L2 coordinator key may carry collab:coordinate without room:post.
  const allowed=[]
  if (admin) allowed.push('control:admin')
  else if (['health','room_read','task_status','collab_recommend'].includes(action)) allowed.push('room:read')
  else if (action==='room_post') allowed.push('room:post','collab:coordinate')
  else if (action==='task_dispatch') allowed.push('task:dispatch')
  else if (/^(cloud_control|task_cancel|task_inject|register_adapter|record_event|add_dependency|acquire_lease|failover_host|reserve_worktree|release_worktree|bind_session|approval_decide)$/.test(action)) allowed.push('task:control')
  else allowed.push('collab:write')
  if (auth.gateway && p.override && !scopes.includes('control:admin')) deny('FORBIDDEN')
  if ((auth.gateway || a!=='keith') && !allowed.some(s=>scopes.includes(s))) deny('FORBIDDEN')
  return {actor:a,authActor:auth,override:a==='keith' && !legacy && Boolean(p.override)}
}

// The mailbox sets owner from the HMAC-verified enqueue identity.
export function mailboxActor(mailboxUrl, owner, audit) {
  let endpoint
  try { endpoint = new URL(mailboxUrl) } catch {}
  const trusted = endpoint?.protocol === 'https:' ||
    (endpoint?.protocol === 'http:' && ['localhost','127.0.0.1'].includes(endpoint.hostname))
  if (!trusted || !['muse','antigravity','codex','dsh'].includes(owner)) {
    audit('warn','cloud_outbound','auth.impersonation_blocked',{status:403,code:'INVALID_MAILBOX_IDENTITY'})
    deny('FORBIDDEN')
  }
  return Object.freeze({agentId:owner,keyId:'mailbox',legacy:false,
    scopes:Object.freeze(['task:control','room:post','task:dispatch'])})
}
