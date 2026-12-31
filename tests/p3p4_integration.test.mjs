import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'

function makeTmpDir(t, prefix = 'p3p4-int-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

test('P3P4-INT HTTP end-to-end: agent card, OpenAPI, pairing -> scoped token -> Remote MCP & A2A & Webhooks', async (t) => {
  const dir = makeTmpDir(t)
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => store.close())
  const leaseMgr = createLeaseWorktree(store)
  const eventBus = createEventBus()
  const router = createRouter(store, leaseMgr, {}, null, eventBus)
  const outbox = { requestFlush() {} }
  const taskService = createTaskService({ store, router, leaseMgr, dispatcher: { scheduler: null, dispatchWakeups: () => {} }, outbox, autoDispatch: false, eventBus })
  store.ensureRoom('r-int', 'P3P4 Integration Room')

  const adminToken = 'keith-admin-test-token'
  const authenticate = (tok) => {
    if (tok === adminToken) return Object.freeze({ agentId: 'keith', keyId: 'k-keith', scopes: ['control:admin', 'room:read', 'room:post', 'task:dispatch', 'task:control', 'collab:write'], legacy: false, tenantId: 'default' })
    throw Object.assign(new Error('UNAUTHORIZED'), { status: 401, code: 'UNAUTHORIZED' })
  }

  const board = await startBoardHttpServer({ authenticate, store, router, dispatcher: {}, taskService, port: 0, eventBus })
  t.after(() => board.close())
  const base = `http://127.0.0.1:${board.port}`

  // 1. Public Agent Card & OpenAPI 3.1
  const cardRes = await fetch(`${base}/.well-known/agent.json`)
  assert.equal(cardRes.status, 200)
  const card = await cardRes.json()
  assert.ok(card.name && Array.isArray(card.skills) && card.skills.length >= 4)

  const oasRes = await fetch(`${base}/gateways/openapi.json`)
  assert.equal(oasRes.status, 200)
  const oas = await oasRes.json()
  assert.equal(oas.openapi, '3.1.0')
  assert.ok(oas.paths['/gateways/a2a'] && oas.paths['/api/events'])

  // 2. Admin issues pairing code -> external client redeems scoped token
  const issueRes = await fetch(`${base}/gateways/pairing/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ agentId: 'codex', tenantId: 'default', scopes: ['room:read', 'room:post', 'task:dispatch', 'task:control', 'collab:write'] }),
  })
  assert.equal(issueRes.status, 200)
  const issued = await issueRes.json()
  assert.ok(issued.ok && issued.code)

  const redeemRes = await fetch(`${base}/gateways/pairing/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.code, deviceLabel: 'ext-client' }),
  })
  assert.equal(redeemRes.status, 200)
  const redeemed = await redeemRes.json()
  assert.ok(redeemed.ok && redeemed.token)

  // 3. Call Remote MCP via HTTP with scoped gateway token
  const mcpRes = await fetch(`${base}/gateways/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${redeemed.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'room_post', arguments: { roomId: 'r-int', content: 'hello via remote mcp' } } }),
  })
  assert.equal(mcpRes.status, 200)
  const mcpOut = await mcpRes.json()
  assert.ok(mcpOut.result)

  // 4. Call A2A tasks/send and tasks/get via HTTP with scoped gateway token
  const a2aSend = await fetch(`${base}/gateways/a2a`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${redeemed.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/send', params: { roomId: 'r-int', targetAgent: 'dsh', prompt: 'run a2a task' } }),
  })
  assert.equal(a2aSend.status, 200)
  const sent = await a2aSend.json()
  assert.ok(sent.result?.id)
  assert.equal(sent.result.status.state, 'submitted')

  const a2aGet = await fetch(`${base}/gateways/a2a`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${redeemed.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: sent.result.id } }),
  })
  assert.equal(a2aGet.status, 200)
  const got = await a2aGet.json()
  assert.equal(got.result.id, sent.result.id)
  assert.equal(got.result.status.state, 'submitted')
})

test('P3P4-INT Production DB copy upgrades cleanly to P3+P4 schema (agents, review_gates, tenant_id) and stays rollback-safe', (t) => {
  const prodDb = process.env.AGENT_ROOM_PROD_DB || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'broker.db')
  const dir = makeTmpDir(t, 'p3p4-prod-')
  const workDb = path.join(dir, 'broker.db')
  const backupDb = path.join(dir, 'broker.backup.db')

  if (fs.existsSync(prodDb)) {
    fs.copyFileSync(prodDb, workDb)
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(prodDb + suffix)) fs.copyFileSync(prodDb + suffix, workDb + suffix)
    }
  } else {
    const seedStore = createStore(workDb)
    seedStore.ensureRoom('main-group', 'Main Group')
    seedStore.run(
      'INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,task_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
      'main-group', 'user', '[]', 'chat', 'p3p4 seed message', 0, null, Date.now(),
    )
    seedStore.close()
  }
  fs.copyFileSync(workDb, backupDb)
  const backupSha = createHash('sha256').update(fs.readFileSync(backupDb)).digest('hex')

  const s1 = createStore(workDb)
  const counts1 = {
    rooms: s1.get('SELECT COUNT(*) AS c FROM rooms').c,
    messages: s1.get('SELECT COUNT(*) AS c FROM messages').c,
    tasks: s1.get('SELECT COUNT(*) AS c FROM tasks').c,
  }
  assert.ok(s1.listAgents().length >= 4)
  s1.registerAgent({ agentId: 'ext-smoke', displayName: 'Ext Smoke', kind: 'external', adapterType: 'a2a', aliases: ['外援测试'] })
  assert.equal(s1.resolveAgentAlias('外援测试'), 'ext-smoke')
  s1.close()

  const s2 = createStore(workDb)
  const counts2 = {
    rooms: s2.get('SELECT COUNT(*) AS c FROM rooms').c,
    messages: s2.get('SELECT COUNT(*) AS c FROM messages').c,
    tasks: s2.get('SELECT COUNT(*) AS c FROM tasks').c,
  }
  assert.deepEqual(counts2, counts1)
  assert.equal(s2.getAgent('ext-smoke').displayName, 'Ext Smoke')
  s2.close()

  assert.equal(createHash('sha256').update(fs.readFileSync(backupDb)).digest('hex'), backupSha)
})
