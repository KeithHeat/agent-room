import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { dshDesktopFingerprint, resolveDshModelSpec } from '../adapters/dsh/adapter.mjs'
import { createDesktopBridge } from '../plugins/dsh-agent-room/index.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

async function waitUntil(pred, timeoutMs = 4000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred()) return
    await delay(stepMs)
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

function makeAgent(sessionId, { replyText = 'desktop reply', autoDelayMs = 10, turnId = 'turn-' + sessionId } = {}) {
  const calls = { select: [], followup: [], cancel: [] }
  const session = {
    seq: 0,
    events: [],
    snapshotEvents(from, to) { return session.events.filter((event) => event.seq >= from && event.seq < to) },
  }
  let resolveIdle = () => {}
  const agent = {
    id: sessionId, session, status: 'idle', idle: Promise.resolve(), calls,
    model: { async select(options) { calls.select.push(JSON.parse(JSON.stringify(options))) } },
    followup(message) {
      calls.followup.push(JSON.parse(JSON.stringify(message)))
      agent.status = 'running'
      agent.idle = new Promise((resolve) => { resolveIdle = resolve })
      const now = Date.now()
      const startSeq = session.seq++
      const replySeq = session.seq++
      session.events.push({ type: 'turn/start', seq: startSeq, time: now, data: { turn: turnId, messageId: message.id } })
      let replied = false
      const finish = () => {
        if (replied) return
        replied = true
        session.events.push({ type: 'assistant/message', seq: replySeq, time: Date.now(), data: { turn: turnId, message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } } })
        agent.status = 'idle'
        resolveIdle()
      }
      agent.finish = finish
      if (typeof autoDelayMs === 'number') agent.finishTimer = setTimeout(finish, autoDelayMs)
    },
    whenIdle() { return agent.idle },
    async cancel() { calls.cancel.push(Date.now()) },
  }
  return { agent, calls, session }
}

function createBridgeHarness({ pollMs = 5 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-model-preserve-'))
  const key = 'model-preserve-' + randomUUID()
  const keyPath = path.join(tmpDir, 'broker.key')
  fs.writeFileSync(keyPath, key, 'utf8')
  const journalDir = path.join(tmpDir, 'journal')
  fs.mkdirSync(journalDir, { recursive: true })
  const agents = new Map()
  const calls = { create: [], resolve: [] }
  let created = 0
  const ctx = {
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessionController: {
      async create(args) {
        calls.create.push(args)
        const sessionId = 'session-' + (++created)
        ctx.onCreate?.(sessionId)
        return { sessionId }
      },
      async resolveAgent(sessionId) {
        calls.resolve.push(sessionId)
        if (ctx.resolveImpl) return ctx.resolveImpl(sessionId)
        const agent = agents.get(sessionId)
        return agent ? { agent } : { error: new Error('session not found') }
      },
    },
    on() { return () => {} },
  }
  const bridge = createDesktopBridge(ctx, { port: 0, keyPath, journalDir, pollMs })
  async function close() {
    await bridge.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  return { tmpDir, key, keyPath, journalDir, ctx, calls, agents, bridge, close }
}

test('dispatcher: 复用 DSH 会话时 preserveSessionModel 判定与显式 model 覆盖', async (t) => {
  const dir = tmp('broker-model-preserve-')
  const store = createStore(path.join(dir, 'broker.db'))
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router, scanMs: 30 })
  const seen = []
  const dispatcher = createLocalDispatcher({
    store, router, outbox,
    schedulerOptions: { scanMs: 20 },
    adapters: {
      dsh: async (args) => {
        seen.push({ taskId: args.taskId, sessionId: args.sessionId, model: args.model, preserveSessionModel: args.preserveSessionModel })
        return { sessionId: args.sessionId || 'dsh-new-' + seen.length, model: args.model, resultText: 'ok', evidence: { pid: process.pid, timestamp: Date.now() } }
      },
    },
  })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  outbox.start()
  dispatcher.scheduler.start()
  t.after(async () => {
    await dispatcher.scheduler.stop()
    await outbox.stop()
    store.close()
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })

  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'nth-room', 'dsh', 's-nth', 'nth/deepseek-v4.1-flash', null, 200)
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'reuse-room', 'dsh', 's-live', 'qwenwork/deepseek-flash@high', null, 100)

  // S4: 旧 nth 绑定复用会话 → 不 preserve（binding 不可用），切当前模型且不传 nth
  const s4 = svc.submit('task_dispatch', { roomId: 'nth-room', sender: 'keith', targetAgent: 'dsh', prompt: 'legacy nth binding', mode: 'queue' }, { actor: 'keith' })
  await waitUntil(() => store.getTask(s4.taskId).exec_status === 'completed')
  const d4 = seen.find((x) => x.taskId === s4.taskId)
  assert.equal(d4.sessionId, 's-nth')
  assert.equal(d4.preserveSessionModel, false)
  assert.equal(d4.model, 'qwenwork/deepseek-flash@high')
  assert.equal(d4.model.includes('nth'), false)

  // S1: 复用会话 + 无显式 model + 可用 binding → preserveSessionModel:true，model 用 binding
  const s1 = svc.submit('task_dispatch', { roomId: 'reuse-room', sender: 'keith', targetAgent: 'dsh', prompt: 'preserve live model', mode: 'queue' }, { actor: 'keith' })
  await waitUntil(() => store.getTask(s1.taskId).exec_status === 'completed')
  const d1 = seen.find((x) => x.taskId === s1.taskId)
  assert.equal(d1.sessionId, 's-live')
  assert.equal(d1.preserveSessionModel, true)
  assert.equal(d1.model, 'qwenwork/deepseek-flash@high')

  // S2: 复用会话 + 显式 model → preserveSessionModel:false，显式 model 优先
  const s2 = svc.submit('task_dispatch', { roomId: 'reuse-room', sender: 'keith', targetAgent: 'dsh', model: 'qwenwork/deepseek-v4-pro@high', prompt: 'explicit model', mode: 'queue' }, { actor: 'keith' })
  await waitUntil(() => store.getTask(s2.taskId).exec_status === 'completed')
  const d2 = seen.find((x) => x.taskId === s2.taskId)
  assert.equal(d2.sessionId, 's-live')
  assert.equal(d2.preserveSessionModel, false)
  assert.equal(d2.model, 'qwenwork/deepseek-v4-pro@high')
})

test('dshDesktopFingerprint: preserveSessionModel 缺省或 false 时哈希不变，true 时改变', () => {
  const base = { taskId: 't1', sessionId: 's1', model: 'qwenwork/deepseek-flash@high', prompt: 'hi', cwd: 'D:\\Workspace' }
  const absent = dshDesktopFingerprint(base)
  const explicitFalse = dshDesktopFingerprint({ ...base, preserveSessionModel: false })
  const explicitTrue = dshDesktopFingerprint({ ...base, preserveSessionModel: true })
  assert.equal(absent, explicitFalse, '缺省与 false 必须产生相同指纹')
  assert.notEqual(absent, explicitTrue, 'true 必须改变指纹')
  assert.deepEqual(resolveDshModelSpec('qwenwork/deepseek-v4-pro@high'), { provider: 'qwenwork', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
})

test('bridge: preserveSessionModel 复用会话时跳过 model.select 并镜像实时模型', async () => {
  const h = createBridgeHarness({ pollMs: 5 })
  try {
    const live = makeAgent('s-live', { autoDelayMs: null, replyText: 'preserved live model reply' })
    live.session.events.push({ type: 'model/selection', seq: 0, time: Date.now() - 1000, data: { provider: 'qwenwork', model: 'deepseek-v4-pro', reasoningEffort: 'HIGH' } })
    live.session.seq = 1
    h.agents.set('s-live', live.agent)
    h.ctx.resolveImpl = (sid) => (sid === 's-live' ? { agent: live.agent } : { error: new Error('session not found') })

    const taskId = 'preserve-live'
    const record = await h.bridge.submitTask({ taskId, sessionId: 's-live', model: 'qwenwork/deepseek-flash', reasoningEffort: 'medium', prompt: 'reuse live session', cwd: path.join(h.tmpDir, 'ws'), preserveSessionModel: true })
    await waitUntil(() => h.bridge.records.get(taskId)?.phase === 'awaiting' && live.calls.followup.length === 1)
    assert.equal(live.calls.select.length, 0, 'preserveSessionModel 不得调用 model.select')
    assert.equal(record.provider, 'qwenwork')
    assert.equal(record.modelName, 'deepseek-v4-pro')
    assert.equal(record.model, 'qwenwork/deepseek-v4-pro', '镜像实时模型的 provider/model')
    assert.equal(record.reasoningEffort, 'high', '镜像实时模型的 effort（归一化小写）')
    live.agent.finish()
    await waitUntil(() => record.state === 'completed')
    assert.equal(record.resultText, 'preserved live model reply')
  } finally {
    await h.close()
  }
})

test('bridge: 复用会话显式 model 或新会话仍调用 model.select', async () => {
  const h = createBridgeHarness({ pollMs: 5 })
  try {
    const reuse = makeAgent('s-reuse', { autoDelayMs: null, replyText: 'explicit reuse' })
    h.agents.set('s-reuse', reuse.agent)
    h.ctx.resolveImpl = (sid) => (sid === 's-reuse' ? { agent: reuse.agent } : { error: new Error('session not found') })
    const t1 = 'explicit-reuse'
    await h.bridge.submitTask({ taskId: t1, sessionId: 's-reuse', model: 'qwenwork/deepseek-v4-pro', reasoningEffort: 'high', prompt: 'explicit', cwd: path.join(h.tmpDir, 'ws') })
    await waitUntil(() => reuse.calls.followup.length === 1)
    assert.equal(reuse.calls.select.length, 1)
    assert.deepEqual(reuse.calls.select[0], { provider: 'qwenwork', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
    reuse.agent.finish()
    await waitUntil(() => h.bridge.records.get(t1)?.state === 'completed')

    const fresh = makeAgent('session-1', { autoDelayMs: null, replyText: 'fresh' })
    h.ctx.onCreate = (sid) => { h.agents.set(sid, fresh.agent) }
    h.ctx.resolveImpl = (sid) => (sid === 's-reuse' ? { agent: reuse.agent } : (sid === 'session-1' ? { agent: fresh.agent } : { error: new Error('session not found') }))
    const t2 = 'fresh-session'
    await h.bridge.submitTask({ taskId: t2, model: 'qwenwork/deepseek-flash', reasoningEffort: 'medium', prompt: 'fresh', cwd: path.join(h.tmpDir, 'ws') })
    await waitUntil(() => fresh.calls.followup.length === 1)
    assert.equal(fresh.calls.select.length, 1)
    assert.deepEqual(fresh.calls.select[0], { provider: 'qwenwork', model: 'deepseek-flash', reasoningEffort: 'medium' })
    fresh.agent.finish()
    await waitUntil(() => h.bridge.records.get(t2)?.state === 'completed')
  } finally {
    await h.close()
  }
})

test('board-ui: syncEffortSelect 读 ab_effort 且启动路径零写 localStorage', () => {
  const appPath = path.join(repoRoot, 'broker', 'board-ui', 'app.js')
  const app = fs.readFileSync(appPath, 'utf8')
  assert.ok(app.includes("localStorage.getItem('ab_effort_' + selectId)"), 'syncEffortSelect 必须读 ab_effort_<selectId>')
  assert.ok(app.includes("localStorage.setItem('ab_effort_' + sid, effEl.value)"), 'onchange 必须写 ab_effort_<sid>')
  const fnMatch = app.match(/function syncEffortSelect\(selectId\) \{[\s\S]*?\n\}/)
  assert.ok(fnMatch, '必须存在 syncEffortSelect 函数')
  assert.equal(fnMatch[0].includes('setItem'), false, 'syncEffortSelect 启动路径不得写 localStorage')
})
