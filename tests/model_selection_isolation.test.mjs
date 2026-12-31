import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { executeDshTask } from '../adapters/dsh/adapter.mjs'
import {
  CURRENT_MODEL_AGENTS, CURRENT_MODEL_ENV, CURRENT_MODEL_FALLBACKS, LIVE_E2E_ENV,
  isLiveE2EEnabled, isUsableCurrentModel, resolveCurrentModelSelection,
} from '../broker/model_selection.mjs'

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

test('current selections: persisted valid model wins, obsolete nth bindings are skipped, and live mode has no implicit fallback', (t) => {
  const dir = tmp('broker-model-selection-')
  const store = createStore(path.join(dir, 'broker.db'))
  t.after(() => { store.close(); try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })

  assert.equal(CURRENT_MODEL_FALLBACKS.dsh, 'qwenwork/deepseek-flash@high')
  for (const agent of CURRENT_MODEL_AGENTS) {
    assert.ok(isUsableCurrentModel(agent, CURRENT_MODEL_FALLBACKS[agent]))
    assert.equal(resolveCurrentModelSelection({ agent, store, env: {} }), CURRENT_MODEL_FALLBACKS[agent], 'brand-new store uses the explicit current fallback')
    assert.throws(
      () => resolveCurrentModelSelection({ agent, store, env: {}, allowFallback: false }),
      (err) => err.code === 'MODEL_SELECTION_REQUIRED',
      `${agent}: explicit live mode must fail when no selection exists`,
    )
  }
  for (const removed of ['nth/deepseek-v4.1-flash', 'nth/deepseek-v4-pro', 'deepseek-v4.1-flash', 'deepseek-v4-pro']) {
    assert.equal(isUsableCurrentModel('dsh', removed), false, `${removed} must not be selected for a new request`)
  }

  // The newest usable persisted selection is inherited. A newer nth row is legacy noise and
  // must neither win nor make the resolver fall back to another built-in model.
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'r-old', 'dsh', 's-old', 'qwenwork/deepseek-flash@medium', null, 100)
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'r-current', 'dsh', 's-current', 'qwenwork/deepseek-flash@high', null, 400)
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'r-stale', 'dsh', 's-stale', 'nth/deepseek-v4.1-flash', null, 500)
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'r-alias', 'dsh', 's-alias', 'deepseek-v4.1-flash', null, 600)
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'r-agy', 'antigravity', 's-agy', 'gemini-4-neon-high', null, 300)
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'r-codex', 'codex', 's-codex', 'gpt-6.3-astra@low', null, 300)
  assert.equal(resolveCurrentModelSelection({ agent: 'dsh', store, env: {}, allowFallback: false }), 'qwenwork/deepseek-flash@high')
  assert.equal(resolveCurrentModelSelection({ agent: 'antigravity', store, env: {}, allowFallback: false }), 'gemini-4-neon-high')
  assert.equal(resolveCurrentModelSelection({ agent: 'codex', store, env: {}, allowFallback: false }), 'gpt-6.3-astra@low')

  // An explicit override is honored after validation; an override naming nth is an error, not a fallback.
  assert.equal(resolveCurrentModelSelection({ agent: 'dsh', store, env: { [CURRENT_MODEL_ENV.dsh]: ' qwenwork/deepseek-v4-pro@medium ' } }), 'qwenwork/deepseek-v4-pro@medium')
  assert.throws(() => resolveCurrentModelSelection({ agent: 'dsh', store, env: { [CURRENT_MODEL_ENV.dsh]: 'nth/deepseek-v4-pro' } }), (err) => err.code === 'MODEL_SELECTION_INVALID')
  assert.throws(() => resolveCurrentModelSelection({ agent: 'dsh', store, env: { [CURRENT_MODEL_ENV.dsh]: 'qwenwork/x\ninjected' } }), (err) => err.code === 'MODEL_SELECTION_INVALID')
})

test('dispatcher: a new DSH room with no task model or binding inherits the current selection and never passes nth', async (t) => {
  const dir = tmp('broker-model-dispatch-')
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
        seen.push({ taskId: args.taskId, sessionId: args.sessionId, model: args.model })
        return { sessionId: args.sessionId || `dsh-new-${seen.length}`, model: args.model, resultText: 'ok', evidence: { pid: process.pid, timestamp: Date.now() } }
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

  const first = svc.submit('task_dispatch', { roomId: 'fresh-dsh-room', sender: 'keith', targetAgent: 'dsh', prompt: 'hello current model', mode: 'queue' }, { actor: 'keith' })
  const firstId = first.taskId
  assert.equal(store.getTask(firstId).model, null, 'the request deliberately carries no model')
  await waitUntil(() => store.getTask(firstId).exec_status === 'completed')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].taskId, firstId)
  assert.equal(seen[0].model, 'qwenwork/deepseek-flash@high')
  assert.equal(seen[0].model.includes('nth'), false)
  assert.equal(store.get('SELECT model FROM topic_bindings WHERE room_id=? AND agent=?', 'fresh-dsh-room', 'dsh').model, 'qwenwork/deepseek-flash@high')

  // Hardening: an existing room bound to the removed provider keeps its native session id so the
  // bridge can switch models, but the new followup is not sent with nth.
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)", 'legacy-nth-room', 'dsh', 'dsh-old-session', 'nth/deepseek-v4.1-flash', null, 10)
  const second = svc.submit('task_dispatch', { roomId: 'legacy-nth-room', sender: 'keith', targetAgent: 'dsh', prompt: 'switch to current model', mode: 'queue' }, { actor: 'keith' })
  const secondId = second.taskId
  await waitUntil(() => store.getTask(secondId).exec_status === 'completed')
  assert.equal(seen.length, 2)
  assert.equal(seen[1].sessionId, 'dsh-old-session')
  assert.equal(seen[1].model, 'qwenwork/deepseek-flash@high')
  assert.equal(store.get('SELECT model FROM topic_bindings WHERE room_id=? AND agent=?', 'legacy-nth-room', 'dsh').model, 'qwenwork/deepseek-flash@high')
})

test('executeDshTask: a missing model fails explicitly before any desktop or headless call', async () => {
  let desktopCalls = 0, spawnCalls = 0
  await assert.rejects(
    executeDshTask({
      taskId: 'missing-model-task', prompt: 'hello', brokerKeyPath: path.join(os.tmpdir(), 'does-not-exist-broker-key'),
      desktopFetch: async () => { desktopCalls += 1; throw new Error('must not contact desktop bridge') },
      spawnImpl: () => { spawnCalls += 1; throw new Error('must not spawn headless') },
    }),
    (err) => err.code === 'DSH_MODEL_REQUIRED',
  )
  assert.equal(desktopCalls, 0)
  assert.equal(spawnCalls, 0)
})

test('default full-suite mode skips the live E2E before creating any real session or touching the bridge', () => {
  assert.equal(isLiveE2EEnabled({}), false)
  assert.equal(isLiveE2EEnabled({ [LIVE_E2E_ENV]: 'true' }), false)
  assert.equal(isLiveE2EEnabled({ [LIVE_E2E_ENV]: '0' }), false)
  assert.equal(isLiveE2EEnabled({ [LIVE_E2E_ENV]: '1' }), true)

  const env = { ...process.env }
  delete env[LIVE_E2E_ENV]
  delete env.NODE_TEST_CONTEXT
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'tests/e2e_local_group.test.mjs'], { cwd: repoRoot, env, encoding: 'utf8', timeout: 30000 })
  const output = `${child.stdout || ''}\n${child.stderr || ''}`
  assert.equal(child.status, 0, output)
  assert.match(output, /# skipped 1\b/, output)
  assert.match(output, /Live E2E is opt-in/, output)
  assert.equal(/GATE1_E2E_SUMMARY/.test(output), false, 'no real Agent executed')
})
