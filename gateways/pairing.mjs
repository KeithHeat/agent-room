import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { normalizeTenantId } from './tenant.mjs'

const digest = value => createHash('sha256').update(value).digest()
const secret = id => id + '.' + randomBytes(32).toString('base64url')
function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

function lookup(records, value) {
  if (typeof value !== 'string' || value.length !== 80) return null
  const record = records.get(value.slice(0, 36))
  return record && timingSafeEqual(record.hash, digest(value)) ? record : null
}

export function createPairingService({ now = Date.now, defaultTtlMs = 300000, onTokenIssued = null } = {}) {
  const codes = new Map()
  const tokens = new Map()

  function issuePairingCode({ agentId, tenantId = 'default', scopes = ['room:read', 'room:post'],
    ttlMs = defaultTtlMs, issuedBy = 'keith' }) {
    tenantId = normalizeTenantId(tenantId)
    if (typeof agentId !== 'string' || !agentId.trim() || !Array.isArray(scopes) ||
        !scopes.every(s => typeof s === 'string' && s.trim()) ||
        !Number.isSafeInteger(ttlMs) || ttlMs < 0) fail(400, 'INVALID_PAIRING_REQUEST')
    const codeId = randomUUID()
    const code = secret(codeId)
    const expiresAt = now() + ttlMs
    const identity = { agentId, tenantId, scopes: Object.freeze([...scopes]) }
    codes.set(codeId, { identity, issuedBy, expiresAt, hash: digest(code), used: false })
    return { code, codeId, ...identity, expiresAt }
  }

  function redeemPairingCode(code, { deviceLabel = '' } = {}) {
    const entry = lookup(codes, code)
    if (!entry) fail(401, 'INVALID_PAIRING_CODE')
    const issuedAt = now()
    if (entry.used) fail(409, 'PAIRING_CODE_USED')
    if (issuedAt >= entry.expiresAt) fail(401, 'PAIRING_CODE_EXPIRED')
    const tokenId = randomUUID()
    const token = secret(tokenId)
    const metadata = { tokenId, ...entry.identity, issuedAt }
    entry.used = true
    tokens.set(tokenId, { ...entry.identity, keyId: tokenId, hash: digest(token) })
    try {
      onTokenIssued?.({ ...metadata, issuedBy: entry.issuedBy, deviceLabel })
    } catch (err) {
      tokens.delete(tokenId)
      throw err
    }
    return { token, ...metadata }
  }

  function verifyGatewayToken(token) {
    const entry = lookup(tokens, token)
    if (!entry) return null
    const { agentId, keyId, scopes, tenantId } = entry
    return { agentId, keyId, scopes, tenantId, legacy: false, gateway: true }
  }

  return { issuePairingCode, redeemPairingCode, verifyGatewayToken,
    revokeGatewayToken: tokenId => tokens.delete(tokenId) }
}
