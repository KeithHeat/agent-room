import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createPairingService } from '../gateways/pairing.mjs'
import { normalizeTenantId, assertTenantAccess, filterByTenant } from '../gateways/tenant.mjs'
import { resolveAuthActor, authorize } from '../broker/auth.mjs'

const keys = { version: 1, keys: [], allowLegacySharedKey: true }

test('配对码单次消费，过期边界与无效输入', () => {
  let time = 10
  const issued = []
  const service = createPairingService({ now: () => time, onTokenIssued: data => issued.push(data) })
  const { issuePairingCode, redeemPairingCode } = service
  const { code, expiresAt } = issuePairingCode({ agentId: 'codex' })
  assert.equal(expiresAt, 300010)
  assert.throws(() => redeemPairingCode(code.slice(0, -1) + '!'), { status: 401, code: 'INVALID_PAIRING_CODE' })
  const result = redeemPairingCode(code, { deviceLabel: 'test' })
  assert.deepEqual(result.scopes, ['room:read', 'room:post'])
  assert.equal(result.tenantId, 'default')
  assert.throws(() => redeemPairingCode(code), { status: 409, code: 'PAIRING_CODE_USED' })
  const next = issuePairingCode({ agentId: 'codex', ttlMs: 1 })
  time++
  assert.throws(() => redeemPairingCode(next.code), { status: 401, code: 'PAIRING_CODE_EXPIRED' })
  assert.equal(issued.length, 1)
  assert.equal(issued[0].deviceLabel, 'test')
  assert.ok(!('token' in issued[0]) && !('code' in issued[0]))
})

test('网关只读权限、防冒充、撤销后禁止共享密钥回退', () => {
  const service = createPairingService()
  const scopes = ['room:read']
  const { code } = service.issuePairingCode({ agentId: 'codex', tenantId: 'team', scopes })
  scopes.push('room:post')
  const { token, tokenId } = service.redeemPairingCode(code)
  const resolve = claimed => resolveAuthActor(token, claimed, keys, token, service)
  const auth = resolve('codex')
  assert.deepEqual(auth, { agentId: 'codex', keyId: tokenId, tenantId: 'team',
    scopes: ['room:read'], legacy: false, gateway: true })
  assert.ok(Object.isFrozen(auth.scopes))
  authorize(auth, 'room_read')
  assert.throws(() => authorize(auth, 'room_post'), { status: 403 })
  assert.throws(() => resolve('keith'), { status: 403, code: 'FORBIDDEN_IMPERSONATION' })
  assert.equal(service.verifyGatewayToken(token.slice(0, -1) + '!'), null)
  service.revokeGatewayToken(tokenId)
  assert.equal(service.verifyGatewayToken(token), null)
  assert.throws(() => resolve('codex'), { status: 401 })
  assert.equal(resolveAuthActor(token, 'codex', keys, token).tenantId, 'default')
})

test('网关 Keith 也受令牌权限限制', () => {
  const service = createPairingService()
  const { code } = service.issuePairingCode({ agentId: 'keith' })
  const { token } = service.redeemPairingCode(code)
  const auth = resolveAuthActor(token, null, keys, null, service)
  authorize(auth, 'room_post')
  assert.throws(() => authorize(auth, 'room_pause'), { status: 403 })
  assert.throws(() => authorize(auth, 'room_post', { override: true }), { status: 403 })
})

test('租户读写隔离与管理员例外', () => {
  for (const value of [null, undefined]) assert.equal(normalizeTenantId(value), 'default')
  for (const value of ['', '_a', 'a/b', 1, 'x'.repeat(65)])
    assert.throws(() => normalizeTenantId(value), { status: 400, code: 'INVALID_TENANT_ID' })
  const admin = { agentId: 'keith', tenantId: 'A', scopes: ['control:admin'], legacy: false }
  const rows = [{ tenant_id: 'A' }, { tenantId: 'B' }]
  for (const actor of [{ ...admin, legacy: true }, { ...admin, scopes: [] }, { ...admin, agentId: 'dsh' }]) {
    assert.deepEqual(filterByTenant(rows, actor), [rows[0]])
    assert.throws(() => assertTenantAccess(actor, rows[1].tenantId), { status: 403, code: 'TENANT_FORBIDDEN' })
  }
  assertTenantAccess(admin, 'B')
  assert.deepEqual(filterByTenant(rows, admin), rows)
})

test('网关模块无数据库依赖或原始 SQL', () => {
  for (const file of ['pairing', 'tenant']) {
    const source = readFileSync(new URL('../gateways/' + file + '.mjs', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /node:sqlite|\b(?:SELECT\b.*?\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|(?:CREATE|ALTER|DROP)\s+TABLE)\b/is)
  }
})
