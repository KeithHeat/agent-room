import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createStore } from '../core/store.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { createCampaignService } from '../core/campaigns.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createRouter } from '../core/router.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'

const plan = { roomId: 'r', title: '交付', coordinatorAgent: 'codex', actor: 'keith',
  phases: [{ key: 'p', title: '开发', steps: [{ key: 's', title: '实现', ownerAgent: 'dsh' }] }] }
const step = { key: 'test', title: '补测', ownerAgent: 'codex', reviewerAgent: 'dsh', mergedFrom: 'issue-1' }
const task = (store, targetAgent = 'dsh', originAgent = 'codex') =>
  store.createTask({ roomId: 'r', originAgent, targetAgent, prompt: '测试任务' }).task_id
function setup(t) {
  const store = createStore(':memory:')
  const eventBus = createEventBus()
  t.after(() => store.close())
  return { store, eventBus, service: createCampaignService({ store, eventBus }) }
}

test('旧库升级保留原任务，重复开启保留计划和链接', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'campaign-')), 'test.db')
  const old = createStore(path)
  const id = task(old)
  old.db.exec('DROP TABLE campaigns; ALTER TABLE tasks DROP COLUMN campaign_id; ALTER TABLE tasks DROP COLUMN phase_key; ALTER TABLE tasks DROP COLUMN step_key')
  old.close()
  const store = createStore(path)
  assert.equal(store.getTask(id).campaign_id, null)
  const { campaign } = createCampaignService({ store }).createCampaign(plan)
  store.linkTaskToCampaign(id, { campaignId: campaign.campaignId, phaseKey: 'p', stepKey: 's' })
  store.close()
  const next = createStore(path)
  try {
    assert.equal(next.getTask(id).campaign_id, campaign.campaignId)
    assert.equal(next.getCampaign(campaign.campaignId).phases[0].steps[0].title, '实现')
  } finally { next.close() }
})

test('动态协调者、步骤合并、四关进度和归档保护', t => {
  const { store, service } = setup(t)
  store.registerAgent({ agentId: 'external', kind: 'external' })
  assert.throws(() => service.createCampaign({ ...plan, coordinatorAgent: 'missing' }), { status: 400 })
  const { campaignId } = service.createCampaign({ ...plan, coordinatorAgent: 'external' }).campaign
  const input = { campaignId, actor: 'keith' }
  const merged = service.updateCampaign({ ...input, coordinatorAgent: 'dsh', mergeStep: { phaseKey: 'p', step } })
  assert.equal(merged.campaign.version, 2)
  assert.ok(merged.diff.some(d => d.field === 'coordinatorAgent' && d.from === 'external'))
  assert.ok(merged.diff.some(d => d.field === 'mergeStep'))
  const id = task(store)
  store.linkTaskToCampaign(id, { campaignId, phaseKey: 'p', stepKey: 's' })
  const read = () => service.getCampaign(campaignId)
  store.run("UPDATE tasks SET exec_status='running',delivery_commit='abc1234' WHERE task_id=?", id)
  assert.equal(read().phases[0].status, 'running')
  const gate = (stage, status = 'passed') => store.recordReviewGate({ taskId: id, commitHash: 'abc1234', stage, status })
  gate('self_test')
  assert.equal(read().phases[0].status, 'reviewing')
  gate('independent_review', 'changes_requested')
  assert.equal(read().phases[0].status, 'changes_requested')
  for (const stage of ['independent_review','integration_review','final_approval']) gate(stage)
  assert.equal(read().progressPct, 50)
  const next = task(store)
  store.linkTaskToCampaign(next, { campaignId, phaseKey: 'p', stepKey: 's' })
  for (const stage of ['self_test','independent_review','integration_review'])
    store.recordReviewGate({ taskId: next, stage, status: 'passed', commitHash: 'aaaaaaa', now: 1 })
  store.recordReviewGate({ taskId: next, stage: 'final_approval', status: 'passed', commitHash: 'bbbbbbb', now: 2 })
  assert.equal(read().progressPct, 0)
  assert.equal(read().phases[0].steps[0].tasks.length, 2)
  assert.equal(read().phases[0].steps[0].status, 'reviewing')
  service.updateCampaign({ ...input, status: 'archived' })
  assert.equal(service.listCampaigns({ roomId: 'r', status: 'archived' })[0].status, 'archived')
  assert.deepEqual(service.listCampaigns({ roomId: 'other' }), [])
})

test('缺少派单服务或派单失败时，版本、消息、事件一并回滚', t => {
  const { store, eventBus, service } = setup(t)
  const { campaignId } = service.createCampaign(plan).campaign
  const edit = { campaignId, actor: 'keith', title: '未写入', dispatchCommand: true }
  assert.throws(() => service.updateCampaign(edit), { status: 503, code: 'COMMAND_DISPATCH_UNAVAILABLE' })
  const broken = createCampaignService({ store, eventBus, taskService: { submit() {
    store.ensureRoom('rollback')
    throw Error('dispatch failed')
  } } })
  assert.throws(() => broken.updateCampaign(edit), /dispatch failed/)
  assert.equal(store.getCampaign(campaignId).version, 1)
  assert.equal(store.getCampaign(campaignId).title, plan.title)
  assert.equal(store.get("SELECT * FROM rooms WHERE room_id='rollback'"), undefined)
  assert.equal(eventBus.latestEventId(), 1)
  assert.equal(store.get("SELECT count(*) AS n FROM messages").n, 0)
})

test('HTTP 下令、真实入队和调度、SSE 及分房拓扑', async t => {
  const store = createStore(':memory:')
  const eventBus = createEventBus()
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const drains = []
  const dispatcher = { scheduler: { requestDrain(agent) { drains.push(agent) } } }
  const taskService = createTaskService({ store, router, dispatcher, leaseMgr, autoDispatch: true, outbox: { requestFlush() {} } })
  const token = randomUUID()
  const board = await startBoardHttpServer({ store, router, dispatcher, taskService, eventBus, port: 0,
    authenticate: value => ({ agentId: value === token ? 'keith' : 'dsh', scopes: ['collab:write'] }) })
  const abort = new AbortController()
  t.after(async () => { abort.abort(); await board.close(); store.close() })
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const path = '/api/campaigns'
  const url = p => new URL(p, board.url)
  const request = async (p, method = 'GET', data, expected = 200, auth = headers) => {
    const res = await fetch(url(p), { method, headers: auth, body: JSON.stringify(data) })
    const body = await res.json()
    assert.equal(res.status, expected, body.error)
    return body
  }
  await request(path, 'GET', undefined, 401, {})
  await request(path, 'POST', { ...plan, actor: 'dsh', dispatchCommand: true }, 403, { authorization: 'Bearer limited' })
  const created = await request(path, 'POST', { ...plan, dispatchCommand: true })
  const { campaignId } = created.campaign
  assert.ok(created.commandReceipt.taskId)
  const response = await fetch(url('/api/events?roomId=r&types=campaign.changed&lastEventId=' + eventBus.latestEventId()),
    { headers, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]) })
  const updated = await request(path + '/' + campaignId, 'PATCH', {
    mergeStep: { phaseKey: 'p', step }, coordinatorAgent: 'dsh', changeNote: '立即补测', dispatchCommand: true })
  const reader = response.body.getReader()
  let frame = ''
  while (!frame.includes('event: campaign.changed')) {
    const chunk = await reader.read()
    assert.ok(!chunk.done)
    frame += new TextDecoder().decode(chunk.value)
  }
  assert.ok(frame.includes(campaignId))
  abort.abort()
  const { msgId, taskId, targetAgent } = updated.commandReceipt
  assert.equal(targetAgent, 'dsh')
  assert.equal(store.getTask(taskId).source_msg_id, msgId)
  const msg = store.get('SELECT * FROM messages WHERE msg_id=?', msgId)
  assert.match(msg.content, /^@dsh .*交付/s)
  assert.match(msg.content, /mergeStep.*立即补测/s)
  assert.deepEqual(drains, ['codex','dsh'])
  assert.equal((await request(path + '?roomId=r&status=active')).campaigns[0].version, 2)
  const review = task(store)
  store.run("UPDATE tasks SET delivery_status='pending_review',reviewer_agent='codex' WHERE task_id=?", review)
  store.run("UPDATE tasks SET collab_state='blocked',blocked_owner='codex' WHERE task_id=?", taskId)
  const overview = await request('/api/collab/overview?roomId=r')
  assert.equal(overview.campaigns[0].campaignId, campaignId)
  const { nodes, edges, coordinators } = overview.liveTopology
  assert.ok(coordinators.includes('dsh'))
  assert.equal(nodes.find(n => n.agent === 'dsh').status, 'blocked')
  for (const kind of ['dispatch','review','blocked']) assert.ok(edges.some(e => e.kind === kind))
  const other = await request('/api/collab/overview?roomId=other')
  assert.deepEqual(other.campaigns, [])
  assert.deepEqual(other.liveTopology.edges, [])
})
