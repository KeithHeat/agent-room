import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { randomUUID, createHmac } from 'node:crypto'
import { authorize } from '../broker/auth.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { createPairingService } from '../gateways/pairing.mjs'
import { createRemoteMcpGateway } from '../gateways/remote_mcp.mjs'
import { buildOpenApiSpec } from '../gateways/openapi.mjs'
import { createWebhookGateway, signWebhookPayload, verifyWebhookSignature } from '../gateways/webhook.mjs'

const authActor = { agentId: 'codex', tenantId: 'alpha' }
const other = { agentId: 'dsh', tenantId: 'beta' }
const forbidden = { status: 403, code: 'TENANT_FORBIDDEN' }

test('Remote MCP 仅列出已授权工具并拦截越权调用', async () => {
  const service = createPairingService()
  const { code } = service.issuePairingCode({ ...authActor, scopes: ['room:read'] })
  const { token } = service.redeemPairingCode(code)
  const calls = []
  const tools = ['room_read', 'room_post'].map(name => ({ name, inputSchema: { type: 'object' } }))
  const gateway = createRemoteMcpGateway({ verifyToken: service.verifyGatewayToken, tools, authorize,
    callAction(name, actor, args) { calls.push([name, actor.agentId, args]); return { ok: true } } })
  const rpc = (method, params, options = { token }) =>
    gateway.handleRpcRequest({ jsonrpc: '2.0', id: 0, method, params }, options)
  await assert.rejects(rpc('initialize', {}, {}), { status: 401, code: 'UNAUTHORIZED' })
  assert.ok((await rpc('initialize')).result.capabilities.tools)
  assert.deepEqual((await rpc('tools/list')).result.tools, [tools[0]])
  assert.equal((await rpc('unknown')).error.code, -32601)
  assert.equal((await rpc('tools/call', { name: 'unknown' })).error.code, -32602)
  await assert.rejects(rpc('tools/call', { name: 'room_post' }), { status: 403 })
  const read = { name: 'room_read', arguments: { roomId: 'room' } }
  await assert.rejects(rpc('tools/call', read, { token, tenantId: 'beta' }), forbidden)
  await assert.rejects(rpc('tools/call', { ...read, arguments: { tenantId: 'beta' } }), forbidden)
  const response = await rpc('tools/call', read)
  assert.equal(response.id, 0)
  assert.deepEqual(JSON.parse(response.result.content[0].text), { ok: true })
  assert.deepEqual(calls, [['room_read', 'codex', read.arguments]])
})

test('OpenAPI 3.1 路径、认证与响应结构', () => {
  const spec = buildOpenApiSpec({ serverUrl: 'https://example.org', version: '4.1.0' })
  assert.equal(spec.openapi, '3.1.0')
  assert.equal(spec.info.version, '4.1.0')
  assert.equal(spec.servers[0].url, 'https://example.org')
  assert.equal(spec.components.securitySchemes.bearerAuth.scheme, 'bearer')
  assert.deepEqual(spec.security, [{ bearerAuth: [] }])
  for (const path of ['/api/state', '/api/post', '/api/deliveries', '/api/contracts', '/api/events',
    '/gateways/pairing/issue', '/gateways/pairing/redeem', '/gateways/mcp', '/gateways/webhooks',
    '/gateways/a2a', '/.well-known/agent.json']) {
    for (const operation of Object.values(spec.paths[path])) assert.ok(operation.responses[200].description)
  }
  assert.ok(spec.paths['/api/events'].get.responses[200].content['text/event-stream'])
})

test('Webhook 原始字节签名与防篡改', () => {
  const secret = randomUUID()
  const body = Buffer.from('消息\n')
  const signature = signWebhookPayload(body, secret)
  assert.ok(signature === 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'))
  assert.ok(verifyWebhookSignature(body, secret, signature))
  assert.equal(verifyWebhookSignature('消息', secret, signature), false)
  assert.equal(verifyWebhookSignature(body, secret, 'sha256=bad'), false)
})

test('Webhook 分租户投递、重试、死信、删除和关闭', async () => {
  const secret = randomUUID()
  const eventBus = createEventBus()
  const calls = [], delays = []
  const gateway = createWebhookGateway({ eventBus, sleepImpl: ms => delays.push(ms),
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options })
      if (url.endsWith('/fail')) throw new Error(secret)
      return { ok: true }
    } })
  const config = { url: 'https://example.org/pass', secret, tenantId: 'alpha', actor: authActor }
  assert.throws(() => gateway.registerWebhook({ ...config, url: 'http://example.org/' }), { status: 400 })
  assert.throws(() => gateway.registerWebhook({ ...config, actor: other }), forbidden)
  assert.throws(() => gateway.registerWebhook({ ...config, actor: undefined }), forbidden)
  assert.throws(() => gateway.registerWebhook({ ...config, actor: 'keith' }), forbidden)
  const hook = gateway.registerWebhook({ ...config, events: ['task.changed'] })
  gateway.registerWebhook({ ...config, tenantId: 'beta', actor: other, url: 'http://localhost/fail' })
  assert.deepEqual(gateway.listWebhooks({ authActor }), [hook])
  assert.ok(!JSON.stringify(hook).includes(secret))
  eventBus.emit('message.created', {}, { tenantId: 'alpha' })
  eventBus.emit('task.changed', {}, { tenantId: 'alpha' })
  eventBus.emit('message.created', {}, { tenantId: 'beta' })
  await gateway.flush()
  assert.equal(calls.length, 4)
  assert.deepEqual(delays, [50, 100])
  for (const { url, headers, body, redirect } of calls) {
    const event = JSON.parse(body)
    assert.equal(redirect, 'error')
    assert.equal(event.tenantId, url.endsWith('/pass') ? 'alpha' : 'beta')
    assert.equal(headers['X-AgentRoom-Event-Id'], String(event.eventId))
    assert.equal(headers['X-AgentRoom-Event-Type'], event.type)
    assert.ok(verifyWebhookSignature(body, secret, headers['X-AgentRoom-Signature']))
    assert.ok(!JSON.stringify(headers).includes(secret))
  }
  assert.deepEqual(gateway.listDeadLetters({ authActor }), [])
  const dead = gateway.listDeadLetters({ authActor: other })
  assert.equal(dead.length, 1)
  assert.equal(dead[0].attempts, 3)
  assert.ok(!JSON.stringify(dead).includes(secret))
  assert.throws(() => gateway.removeWebhook(hook.id, { authActor: other }), forbidden)
  assert.ok(gateway.removeWebhook(hook.id, { authActor }))
  await gateway.close()
  eventBus.emit('task.changed', {}, { tenantId: 'beta' })
  assert.equal(calls.length, 4)
})

test('网关无数据库依赖与原始 SQL', () => {
  const dir = new URL('../gateways/', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.mjs'))) {
    assert.doesNotMatch(readFileSync(new URL(file, dir), 'utf8'),
      /node:sqlite|\b(?:SELECT\b.*?\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|(?:CREATE|ALTER|DROP)\s+TABLE)\b/is)
  }
})
