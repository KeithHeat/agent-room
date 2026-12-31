import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { authorize } from '../broker/auth.mjs'
import { createGatewaysRuntime } from '../gateways/index.mjs'
import { createA2AGateway } from '../gateways/a2a.mjs'

const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 0, method, params })

function setup(t) {
  const store = createStore(':memory:')
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const eventBus = createEventBus()
  const taskService = createTaskService({ store, router, leaseMgr, autoDispatch: false,
    dispatcher: { scheduler: { requestDrain() {} } }, outbox: { requestFlush() {} } })
  const admin = randomUUID()
  const deliveries = []
  const runtime = createGatewaysRuntime({ store, router, taskService, eventBus, authorize,
    authenticate: token => ({ agentId: 'keith', scopes: token === admin ? ['control:admin'] : [] }),
    tools: [{ name: 'room_read', inputSchema: { type: 'object' } }],
    callAction: (name, actor) => ({ name, agent: actor.agentId }),
    fetchImpl: async url => { deliveries.push(url); return { ok: true } } })
  t.after(async () => { await runtime.close(); store.close() })
  async function http(method, pathname, token, body, expected = 200) {
    let response
    const handled = await runtime.handleGatewayHttp({ method, pathname,
      headers: token ? { authorization: 'Bearer ' + token } : {}, readBody: async () => body,
      json(status, data) { assert.equal(status, expected); response = data } })
    assert.equal(handled, expected !== 0)
    if (handled) assert.ok(response)
    return response
  }
  async function pair(options = {}) {
    const { code } = await http('POST', '/gateways/pairing/issue', admin, { agentId: 'codex', ...options })
    const { token } = await http('POST', '/gateways/pairing/redeem', null, { code })
    assert.ok(token)
    return token
  }
  return { http, pair, store, router, runtime, eventBus, deliveries }
}

test('公开描述、非网关路由交还、管理权限与配对兑换', async t => {
  const { http, pair } = setup(t)
  await http('GET', '/api/state', null, null, 0)
  const card = await http('GET', '/.well-known/agent.json')
  assert.ok(card.skills.some(skill => skill.id === 'dsh'))
  assert.equal(card.url, 'http://127.0.0.1:18866/gateways/a2a')
  assert.deepEqual(card.authentication.schemes, ['bearer'])
  assert.equal((await http('GET', '/gateways/openapi.json')).openapi, '3.1.0')
  await http('POST', '/gateways/pairing/issue', null, {}, 401)
  await http('POST', '/gateways/pairing/issue', randomUUID(), {}, 403)
  await http('POST', '/gateways/pairing/redeem', null, { code: 'invalid' }, 401)
  const token = await pair()
  const mcp = await http('POST', '/gateways/mcp', token, rpc('tools/call', { name: 'room_read' }))
  assert.deepEqual(mcp.result.structuredContent, { name: 'room_read', agent: 'codex' })
  await http('POST', '/gateways/mcp', randomUUID(), rpc('initialize'), 401)
})

test('真实离线派单、查询、取消信号与跨租户拒绝', async t => {
  const { http, pair, store, router } = setup(t)
  const scopes = ['room:read', 'task:dispatch', 'task:control']
  const token = await pair({ scopes })
  const other = await pair({ scopes, tenantId: 'other' })
  const read = await pair({ scopes: ['room:read'] })
  const call = (key, body, status) => http('POST', '/gateways/a2a', key, body, status)
  const send = rpc('tasks/send', { roomId: 'r', targetAgent: 'dsh',
    message: { parts: [{ type: 'text', text: 'offline' }] } })
  await call(null, send, 401)
  await call(read, send, 403)
  assert.equal((await call(token, rpc('missing'))).error.code, -32601)
  const { result } = await call(token, send)
  const { id } = result
  assert.equal(result.status.state, 'submitted')
  assert.equal(result.roomId, 'r')
  assert.equal(store.getTask(id).origin_agent, 'codex')
  const get = rpc('tasks/get', { id })
  const cancel = rpc('tasks/cancel', { id })
  assert.deepEqual((await call(read, get)).result, result)
  await call(read, cancel, 403)
  for (const request of [send, get, cancel])
    assert.equal((await call(other, request, 403)).code, 'TENANT_FORBIDDEN')
  store.ensureRoom('secondary')
  store.run("UPDATE rooms SET tenant_id='other' WHERE room_id='secondary'")
  await call(other, rpc('tasks/send', { ...send.params, roomId: 'secondary' }), 403)
  assert.equal(store.get("SELECT count(*) AS n FROM tasks WHERE room_id='secondary'").n, 0)
  let signal
  router.signals.once('cancel_task', value => { signal = value })
  await call(token, cancel)
  assert.equal(signal.taskId, id)
})

test('任务状态映射与已完成取消', async () => {
  let state
  const gateway = createA2AGateway({ verifyToken: () => ({ agentId: 'codex', scopes: ['room:read', 'task:control'] }),
    authorize, store: { getTask: () => ({ exec_status: state, room_id: 'r' }) },
    router: { cancelTask() { state = 'cancelled' } } })
  const call = method => gateway.handleRpcRequest(rpc(method, { id: 't' }), { token: randomUUID() })
  for (const [source, target] of Object.entries({ claimed: 'working', delivered: 'working', accepted: 'working',
    running: 'working', completed: 'completed', failed: 'failed' })) {
    state = source
    assert.equal((await call('tasks/get')).result.status.state, target)
  }
  state = 'running'
  assert.equal((await call('tasks/cancel')).result.status.state, 'canceled')
})

test('Webhook 注册、列举、删除、死信与关闭订阅', async t => {
  const { http, pair, runtime, eventBus, deliveries } = setup(t)
  const path = '/gateways/webhooks'
  const scopes = ['room:read', 'collab:write']
  const token = await pair({ scopes })
  const other = await pair({ scopes, tenantId: 'other' })
  const config = { url: 'https://example.org/hook', secret: randomUUID() }
  await http('GET', path, null, null, 401)
  await http('POST', path, await pair(), config, 403)
  await http('POST', path, other, { ...config, tenantId: 'default' }, 403)
  const { webhook } = await http('POST', path, token, config)
  assert.ok(!('secret' in webhook))
  assert.deepEqual((await http('GET', path, token)).webhooks, [webhook])
  assert.deepEqual((await http('GET', path, other)).webhooks, [])
  assert.deepEqual((await http('GET', path + '/dead-letters', token)).deadLetters, [])
  await http('DELETE', path + '/' + webhook.id, other, null, 403)
  assert.ok((await http('DELETE', path + '/' + webhook.id, token)).removed)
  await http('POST', path, token, config)
  eventBus.emit('task.changed')
  await runtime.close()
  eventBus.emit('task.changed')
  assert.deepEqual(deliveries, [config.url])
})

test('网关无数据库依赖与原始 SQL', () => {
  const dir = new URL('../gateways/', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.mjs'))) {
    assert.doesNotMatch(readFileSync(new URL(file, dir), 'utf8'),
      /node:sqlite|\b(?:SELECT\b.*?\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|(?:CREATE|ALTER|DROP)\s+TABLE)\b/is)
  }
})
