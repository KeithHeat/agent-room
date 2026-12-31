import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createControlService } from '../broker/control_service.mjs'
import { executeCodexTask } from '../adapters/codex/adapter.mjs'
import { executeDshTask } from '../adapters/dsh/adapter.mjs'
import { DEFAULT_WORKSPACE_CWD } from '../core/workspace_defaults.mjs'

import { getWorkspaceRoot } from '../core/config.mjs'
const DEFAULT_WORKSPACE = getWorkspaceRoot()
const AGENTS = ['antigravity', 'codex', 'dsh']

function child() {
  return Object.assign(new EventEmitter(), {
    pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.killed = true },
  })
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await delay(stepMs)
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

function temporaryStore(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const store = createStore(join(dir, 'broker.db'))
  t.after(() => { store.close(); try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  store.ensureRoom('main-group', '主群')
  return store
}

test('workspace defaults: new_session clears an existing workspace_cwd to NULL while preserving model, messages, and other bindings', async (t) => {
  const store = temporaryStore(t, 'workspace-reset-')
  const ctrl = createControlService({ store, fetchDshModels: async () => [] })
  store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)', 'main-group', 'codex', 'codex-old', 'gpt-6.3-astra@high', 'E:\\chosen-workspace', 1000)
  store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)', 'main-group', 'dsh', 'dsh-old', 'qwenwork/deepseek-flash@high', 'F:\\other-chosen-workspace', 2000)
  store.run("INSERT INTO messages(room_id,sender,msg_type,content,created_at) VALUES('main-group','keith','chat','history before reset',1000)")
  store.run("INSERT INTO messages(room_id,sender,msg_type,content,created_at) VALUES('main-group','dsh','chat','second history message',1001)")
  const historyBefore = store.all("SELECT msg_id,sender,content FROM messages WHERE room_id='main-group' ORDER BY msg_id").map((row) => ({ ...row }))

  const reset = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'new_session', roomId: 'main-group', agent: 'codex' } })
  assert.equal(reset.result.ok, true)
  assert.equal(reset.result.previousSessionId, 'codex-old')
  assert.equal(reset.result.sessionId, null)
  assert.equal(reset.result.model, 'gpt-6.3-astra@high')
  assert.equal(reset.result.readyForNewSession, true)
  assert.deepEqual({ ...store.get("SELECT native_session_id,model,workspace_cwd FROM topic_bindings WHERE room_id='main-group' AND agent='codex'") },
    { native_session_id: '', model: 'gpt-6.3-astra@high', workspace_cwd: null })
  assert.deepEqual({ ...store.get("SELECT native_session_id,model,workspace_cwd,updated_at FROM topic_bindings WHERE room_id='main-group' AND agent='dsh'") },
    { native_session_id: 'dsh-old', model: 'qwenwork/deepseek-flash@high', workspace_cwd: 'F:\\other-chosen-workspace', updated_at: 2000 })
  assert.equal(store.get("SELECT COUNT(*) AS n FROM topic_bindings WHERE agent='antigravity'").n, 0)
  assert.deepEqual(store.all("SELECT msg_id,sender,content FROM messages WHERE room_id='main-group' ORDER BY msg_id").map((row) => ({ ...row })), historyBefore)
})

test('workspace defaults: new_session uses the shared target for fresh and blank bindings and always stores NULL', async (t) => {
  assert.equal(DEFAULT_WORKSPACE_CWD, DEFAULT_WORKSPACE)
  const store = temporaryStore(t, 'workspace-new-session-')
  const ctrl = createControlService({ store, fetchDshModels: async () => [] })
  for (const agent of AGENTS) {
    const fresh = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'new_session', roomId: 'main-group', agent } })
    assert.equal(fresh.result.ok, true, agent + ': fresh new_session succeeds')
    assert.deepEqual({ ...store.get('SELECT native_session_id,model,workspace_cwd FROM topic_bindings WHERE room_id=? AND agent=?', 'main-group', agent) },
      { native_session_id: '', model: null, workspace_cwd: null }, agent + ': fresh reset stores NULL workspace')
  }

  store.run("UPDATE topic_bindings SET native_session_id='codex-live',model='gpt-6.3-astra@high',workspace_cwd='' WHERE room_id='main-group' AND agent='codex'")
  const blank = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'new_session', roomId: 'main-group', agent: 'codex' } })
  assert.equal(blank.result.ok, true)
  assert.equal(blank.result.model, 'gpt-6.3-astra@high')
  assert.equal(blank.result.sessionId, null)
  assert.deepEqual({ ...store.get("SELECT native_session_id,model,workspace_cwd FROM topic_bindings WHERE room_id='main-group' AND agent='codex'") },
    { native_session_id: '', model: 'gpt-6.3-astra@high', workspace_cwd: null })
})

test('workspace defaults: dispatcher starts unbound tasks in configured workspace root; resetting an old binding resumes as a new session in the default directory', async (t) => {
  const store = temporaryStore(t, 'workspace-dispatch-')
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router, scanMs: 30 })
  const ctrl = createControlService({ store, fetchDshModels: async () => [] })
  const calls = []
  const adapters = Object.fromEntries(AGENTS.map((agent) => [agent, async (args) => {
    calls.push({ agent, sessionId: args.sessionId, cwd: args.cwd })
    return { sessionId: args.sessionId || agent + '-new-session', model: args.model, resultText: 'ok', evidence: { pid: process.pid, timestamp: Date.now() } }
  }]))
  const dispatcher = createLocalDispatcher({ store, router, outbox, adapters, schedulerOptions: { scanMs: 20 } })
  const svc = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  outbox.start()
  dispatcher.scheduler.start()
  t.after(async () => {
    await dispatcher.scheduler.stop()
    await outbox.stop()
  })

  for (const agent of AGENTS) {
    const roomId = 'fresh-' + agent
    const submitted = svc.submit('task_dispatch', { roomId, sender: 'keith', targetAgent: agent, prompt: 'hello', mode: 'queue' }, { actor: 'keith' })
    await waitUntil(() => store.getTask(submitted.taskId).exec_status === 'completed')
    const call = calls.find((entry) => entry.agent === agent)
    // Antigravity has no cwd argument: its native projectId is owned by the client. Its new binding records the migrated default.
    if (agent !== 'antigravity') assert.equal(call.cwd, DEFAULT_WORKSPACE, agent + ': unbound task starts in migrated default')
    assert.equal(call.sessionId, null)
    assert.deepEqual({ ...store.get('SELECT native_session_id,workspace_cwd FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent) },
      { native_session_id: agent + '-new-session', workspace_cwd: DEFAULT_WORKSPACE })
  }

  const oldWorkspace = 'C:\\Users\\Legacy\\Documents'
  store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)', 'legacy-room', 'codex', 'codex-old-session', 'gpt-6.3-astra@high', oldWorkspace, 1000)
  const legacy = svc.submit('task_dispatch', { roomId: 'legacy-room', sender: 'keith', targetAgent: 'codex', prompt: 'continue', mode: 'queue' }, { actor: 'keith' })
  await waitUntil(() => store.getTask(legacy.taskId).exec_status === 'completed')
  const legacyCall = calls.filter((entry) => entry.agent === 'codex').at(-1)
  assert.equal(legacyCall.sessionId, 'codex-old-session')
  assert.equal(legacyCall.cwd, oldWorkspace)
  assert.deepEqual({ ...store.get("SELECT native_session_id,model,workspace_cwd FROM topic_bindings WHERE room_id='legacy-room' AND agent='codex'") },
    { native_session_id: 'codex-old-session', model: 'gpt-6.3-astra@high', workspace_cwd: oldWorkspace })

  const reset = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'new_session', roomId: 'legacy-room', agent: 'codex' } })
  assert.equal(reset.result.ok, true)
  assert.equal(reset.result.model, 'gpt-6.3-astra@high')
  assert.deepEqual({ ...store.get("SELECT native_session_id,model,workspace_cwd FROM topic_bindings WHERE room_id='legacy-room' AND agent='codex'") },
    { native_session_id: '', model: 'gpt-6.3-astra@high', workspace_cwd: null })

  const restarted = svc.submit('task_dispatch', { roomId: 'legacy-room', sender: 'keith', targetAgent: 'codex', prompt: 'start new session', mode: 'queue' }, { actor: 'keith' })
  await waitUntil(() => store.getTask(restarted.taskId).exec_status === 'completed')
  const restartedCall = calls.filter((entry) => entry.agent === 'codex').at(-1)
  assert.equal(restartedCall.sessionId, null)
  assert.equal(restartedCall.cwd, DEFAULT_WORKSPACE)
  assert.deepEqual({ ...store.get("SELECT native_session_id,model,workspace_cwd FROM topic_bindings WHERE room_id='legacy-room' AND agent='codex'") },
    { native_session_id: 'codex-new-session', model: 'gpt-6.3-astra@high', workspace_cwd: DEFAULT_WORKSPACE })
})

test('workspace defaults: Codex and DSH adapters use configured workspace root when cwd is omitted and still honor explicit overrides', async () => {
  const codexCalls = []
  for (let i = 0; i < 2; i++) {
    const p = child(), sent = []
    let spawnCwd = null
    p.stdin.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        const msg = JSON.parse(line)
        sent.push(msg)
        if (msg.id === 1) p.stdout.write('{"id":1,"result":{}}\n')
        if (msg.id === 2) p.stdout.write('{"id":2,"result":{"thread":{"id":"codex-default-cwd"}}}\n')
        if (msg.id === 3) {
          p.stdout.write('{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"ok"}}}\n')
          p.stdout.write('{"method":"turn/completed","params":{"turn":{"status":"completed"}}}\n')
          setImmediate(() => p.emit('close', 0))
        }
      }
    })
    const args = { taskId: `codex-default-${i}`, model: 'gpt-6.3-astra', prompt: 'hi', spawnImpl: (_cmd, _args, options) => { spawnCwd = options.cwd; return p } }
    if (i === 1) args.cwd = 'G:\\codex-explicit'
    const res = await executeCodexTask(args)
    assert.equal(res.resultText, 'ok')
    codexCalls.push({ spawnCwd, rpcCwd: sent.find((msg) => msg.id === 2).params.cwd })
  }
  assert.deepEqual(codexCalls, [
    { spawnCwd: DEFAULT_WORKSPACE, rpcCwd: DEFAULT_WORKSPACE },
    { spawnCwd: 'G:\\codex-explicit', rpcCwd: 'G:\\codex-explicit' },
  ])

  const dshCalls = []
  for (let i = 0; i < 2; i++) {
    const p = child()
    let spawnCwd = null
    const args = { taskId: `dsh-default-${i}`, model: 'flash', prompt: 'hi', timeoutMs: 2000, spawnImpl: (_cmd, _args, options) => { spawnCwd = options.cwd; return p } }
    if (i === 1) args.cwd = 'H:\\dsh-explicit'
    const pending = executeDshTask(args)
    p.stdout.write('{"type":"final","sessionId":"dsh-default-cwd","text":"ok"}\n')
    p.emit('close', 0)
    const res = await pending
    assert.equal(res.resultText, 'ok')
    dshCalls.push(spawnCwd)
  }
  assert.deepEqual(dshCalls, [DEFAULT_WORKSPACE, 'H:\\dsh-explicit'])
})
