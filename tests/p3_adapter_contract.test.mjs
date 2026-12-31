import test from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../core/store.mjs'
import { createRouter, resolveMentions } from '../core/router.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { ADAPTER_CONTRACT_VERSION, validateAdapter, runAdapterContractSuite } from '../adapters/contract.mjs'
import { ANTIGRAVITY_ADAPTER } from '../adapters/antigravity/adapter.mjs'
import { CODEX_ADAPTER } from '../adapters/codex/adapter.mjs'
import { DSH_ADAPTER } from '../adapters/dsh/adapter.mjs'

const external = {
  name: 'ext-bot', adapterType: 'remote-mcp', capabilities: { steer: false },
  executeTask: async task => ({ resultText: task.prompt, evidence: { taskId: task.taskId } }),
  probeSessionState: async probe => ({ verified: true, authenticated: true, state: 'idle', nativeSessionId: probe.sessionId }),
}
const invalid = { status: 400, code: 'INVALID_ADAPTER_CONTRACT' }
const roomId = 'test'
function setup(t, limits = {}, bus = null) {
  const store = createStore(':memory:')
  t.after(() => store.close())
  const router = createRouter(store, null, limits, null, bus)
  store.registerAgent({ agentId: external.name, kind: 'external', adapterType: external.adapterType,
    declaredCapabilities: external.capabilities, aliases: ['外援', 'bot+[1]'] })
  return { store, router }
}

test('three built-ins expose v1 descriptors without starting real sessions', () => {
  assert.equal(ADAPTER_CONTRACT_VERSION, '1.0')
  for (const a of [ANTIGRAVITY_ADAPTER, CODEX_ADAPTER, DSH_ADAPTER]) {
    assert.equal(validateAdapter(a), a)
    for (const field of ['name','adapterType','capabilities','executeTask','probeSessionState'])
      assert.throws(() => validateAdapter({ ...a, [field]: null }), { ...invalid, fields: [field] })
  }
})

test('contract suite rejects malformed execution and probe results', async () => {
  await assert.rejects(runAdapterContractSuite({ ...external, executeTask: () => ({ resultText: 'x' }) }),
    { ...invalid, fields: ['executeTask.evidence'] })
  await assert.rejects(runAdapterContractSuite({ ...external, probeSessionState: () => ({ state: 'bad' }) },
    { sampleTask: { prompt: 'x' } }), { ...invalid, fields: ['probeSessionState.verified','probeSessionState.authenticated','probeSessionState.state'] })
})

test('post-registration routing, delivery, execution and review work without a router restart', async t => {
  const { store, router } = setup(t)
  const sender = 'keith', agent = external.name
  for (const content of ['@ext-bot run', '@外援帮忙', '@bot+[1] run', '@EXT-BOT @外援']) {
    assert.deepEqual(router.resolveMentions({ sender, content }), [agent])
    assert.deepEqual(resolveMentions({ sender, content }, store), [agent])
  }
  assert.deepEqual(router.resolveMentions({ sender, content: '"@外援" a@ext-bot @ext-bot-other' }), [])
  const post = router.postMessage({ sender, roomId, content: '@外援 test' })
  assert.deepEqual(post.wakeups, [agent])
  const [delivery] = store.listMessageDeliveries({ msgId: post.msgId, agent })
  assert.equal(delivery.wakeupStatus, 'pending')
  assert.equal(delivery.deliveryStatus, 'queued')
  const [message] = router.readIncrementalMessages({ roomId, agent })
  assert.equal(message.msg_id, post.msgId)
  const task = router.dispatchTask({ roomId, sender, targetAgent: agent, prompt: message.content }, post.msgId)
  assert.equal(task.target_agent, agent)
  const { result, probe } = await runAdapterContractSuite(external, { sampleTask: task, sampleProbe: { sessionId: 's' } })
  assert.equal(probe.nativeSessionId, 's')
  assert.equal(result.evidence.taskId, task.taskId)
  assert.equal(result.resultText, message.content)
  router.postMessage({ roomId, sender: agent, content: 'done' })
  for (const stage of ['self_test','independent_review','integration_review','final_approval']) {
    store.recordReviewGate({ taskId: task.taskId, commitHash: '5b5675a', stage, status: 'passed',
      reviewerAgent: stage === 'self_test' ? agent : stage === 'final_approval' ? 'keith' : 'codex', evidence: result.evidence })
  }
  assert.equal(store.listReviewGates(task.taskId).length, 4)
  const outbound = router.dispatchTask({ roomId, sender: agent, targetAgent: 'codex', prompt: 'check' })
  const input = { sender: agent, taskId: outbound.taskId, content: 'extra' }
  assert.equal(router.injectTask(input).taskId, outbound.taskId)
  assert.equal(router.cancelTask(input).taskId, outbound.taskId)
  assert.ok(router.postMessage({ roomId, sender, content: '@all' }).wakeups.includes(agent))
})

test('disabled and unknown identities cannot participate', t => {
  const { store, router } = setup(t)
  const { taskId } = router.dispatchTask({ roomId, sender: external.name, targetAgent: 'codex', prompt: 'work' })
  store.registerAgent({ agentId: external.name, status: 'disabled' })
  for (const sender of [external.name, 'unregistered']) {
    assert.throws(() => router.postMessage({ roomId, sender, content: 'hello' }), /invalid member/)
    assert.throws(() => router.dispatchTask({ roomId, sender: 'keith', targetAgent: sender, prompt: 'run' }), /invalid dispatch/)
    assert.throws(() => router.readIncrementalMessages({ roomId, agent: sender }), /invalid member/)
    assert.throws(() => router.injectTask({ taskId, sender, content: 'extra' }), /invalid member/)
    assert.throws(() => router.cancelTask({ taskId, sender }), /invalid member/)
  }
  assert.deepEqual(router.resolveMentions({ sender: 'keith', content: '@外援 @ext-bot' }), [])
  store.registerAgent({ agentId: 'dsh', aliases: ['dev-bot'] })
  store.registerAgent({ agentId: 'codex', aliases: ['code-bot'] })
  assert.deepEqual(resolveMentions({ sender: 'keith', content: '@dev-bot @code-bot', store }), ['dsh','codex'])
})

test('router publishes scoped events and tolerates a broken bus', t => {
  const bus = createEventBus()
  const { router, store } = setup(t, { AGENT_DIRECT_WAKEUP_LIMIT: 0 }, bus)
  store.ensureRoom(roomId)
  store.run('UPDATE rooms SET tenant_id=? WHERE room_id=?', 'studio', roomId)
  const input = { roomId, sender: 'codex', content: '@外援 hello' }
  const r = router.postMessage(input)
  router.pauseRoom({ roomId, actor: 'keith' })
  const events = bus.since(0, { roomId, tenantId: 'studio' })
  assert.deepEqual(events.map(e => e.type).sort(), ['message.created','quota.throttled','room.status_changed'])
  assert.equal(events.find(e => e.type === 'message.created').payload.msgId, r.msgId)
  bus.emit = () => { throw Error('offline') }
  assert.ok(router.postMessage({ ...input, roomId: 'other' }).msgId)
})
