import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  groupAntigravityModels,
  getAntigravityModelFamily,
  DEFAULT_ANTIGRAVITY_MODELS,
} from '../adapters/antigravity/adapter.mjs'
import { executeCodexTask, parseCodexModelSpec } from '../adapters/codex/adapter.mjs'
import { executeDshTask, resolveDshModelSpec, buildDshModelPatchYaml, readDshConfiguredDefaultModel, fetchDshDesktopModels } from '../adapters/dsh/adapter.mjs'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'

function mockChild() {
  return Object.assign(new EventEmitter(), {
    pid: 123,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() { this.killed = true },
  })
}

test('T1 Antigravity groups same-model thinking levels into a single model entry', () => {
  const grouped = groupAntigravityModels(DEFAULT_ANTIGRAVITY_MODELS)
  const neon = grouped.find((g) => g.id === 'gemini-4-neon')
  assert.ok(neon)
  assert.equal(neon.label, 'Gemini Neon')
  assert.deepEqual(neon.efforts.map((e) => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(neon.efforts.find((e) => e.id === 'high').modelId, 'gemini-4-neon-high')
  const lite = grouped.find((g) => g.id === 'gemini-3.5-flash-lite')
  assert.ok(lite)
  assert.deepEqual(lite.efforts, [])
  assert.equal(getAntigravityModelFamily('gemini-4-neon-low'), 'gemini-4-neon')
  assert.equal(getAntigravityModelFamily('gemini-4-neon-xhigh'), 'gemini-4-neon')
})

test('T2 Antigravity reuses session across thinking levels of same model, only splits on model change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-effort-'))
  const store = createStore(join(dir, 'broker.db'))
  try {
    store.ensureRoom('r1', 'R1')
    const router = createRouter(store)
    const calls = []
    let seq = 0
    const dispatcher = createLocalDispatcher({
      store, router, probeAntigravitySidecar: async () => ({ online: false, modelSwitchOnFollowup: false }),
      adapters: {
        antigravity: async ({ sessionId, model, onSessionCreated }) => {
          const cid = sessionId || `cid-${++seq}`
          calls.push({ receivedSessionId: sessionId ?? null, cid, model })
          if (!sessionId) onSessionCreated?.(cid)
          return { conversationId: cid, model, resultText: 'ok', evidence: { pid: 1, exit_code: 0, timestamp: Date.now() } }
        },
      },
    })
    const ts = createTaskService({ store, router, dispatcher, outbox: { requestFlush() {} } })
    dispatcher.scheduler.start()
    try {
      const run = async (model, text) => {
        const res = ts.submit('room_post', { roomId: 'r1', sender: 'keith', content: `@antigravity ${text}`, models: { antigravity: model } }, { actor: 'keith', override: true })
        const taskId = res.dispatched.find((d) => d.agent === 'antigravity')?.taskId
        assert.ok(taskId)
        await dispatcher.runTaskAsync(taskId)
      }

      await run('gemini-4-neon-medium', 'turn 1')
      await run('gemini-4-neon-high', 'turn 2')
      await run('gemini-4-neon-low', 'turn 3')
      await run('claude-opus-5-5-high', 'turn 4')
      await run('claude-opus-5-5-low', 'turn 5')

      assert.equal(calls[0].cid, 'cid-1')
      assert.equal(calls[1].receivedSessionId, 'cid-1', 'same model different effort must reuse session')
      assert.equal(calls[2].receivedSessionId, 'cid-1', 'same model different effort must reuse session')
      assert.equal(calls[3].receivedSessionId, null, 'switching base model creates new session')
      assert.equal(calls[3].cid, 'cid-2')
      assert.equal(calls[4].receivedSessionId, 'cid-2', 'same new model different effort reuses new session')
    } finally {
      await dispatcher.scheduler.stop()
    }
  } finally {
    store.close()
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('T3 Codex passes reasoningEffort on create (app-server) and resume (exec) without new session', async () => {
  assert.deepEqual(parseCodexModelSpec('gpt-6.3-astra@high'), { model: 'gpt-6.3-astra', reasoningEffort: 'high' })
  assert.deepEqual(parseCodexModelSpec('gpt-6.3-astra'), { model: 'gpt-6.3-astra', reasoningEffort: null })

  const p1 = mockChild()
  const sent1 = []
  p1.stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      const msg = JSON.parse(line)
      sent1.push(msg)
      if (msg.id === 1) p1.stdout.write('{"id":1,"result":{}}\n')
      if (msg.id === 2) p1.stdout.write('{"id":2,"result":{"thread":{"id":"codex-tid-1"}}}\n')
      if (msg.id === 3) {
        p1.stdout.write('{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"r1"}}}\n')
        p1.stdout.write('{"method":"turn/completed","params":{"turn":{"status":"completed"}}}\n')
        setImmediate(() => p1.emit('close', 0))
      }
    }
  })
  const r1 = await executeCodexTask({ taskId: 'c1', model: 'gpt-6.3-astra@high', prompt: 'hi', spawnImpl: () => p1 })
  assert.equal(r1.sessionId, 'codex-tid-1')
  assert.equal(sent1.find((m) => m.id === 2).params.reasoningEffort, 'high')

  const p2 = mockChild()
  let resumeArgs = null
  const r2Promise = executeCodexTask({
    taskId: 'c2', sessionId: r1.sessionId, model: 'gpt-6.3-astra@xhigh', prompt: 'hi2',
    spawnImpl: (_, args) => { resumeArgs = args; return p2 },
  })
  p2.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"r2"}}\n{"type":"turn.completed"}\n')
  p2.emit('close', 0)
  const r2 = await r2Promise
  assert.equal(r2.sessionId, 'codex-tid-1')
  assert.ok(resumeArgs.includes('resume'))
  assert.ok(resumeArgs.includes('codex-tid-1'))
  assert.ok(resumeArgs.includes('sandbox_mode="danger-full-access"'))
  assert.ok(resumeArgs.includes('model_reasoning_effort="xhigh"'))
})

test('T4 DSH parses @effort, passes reasoningEffort to desktop/patch, and keeps sessionId', async (t) => {
  const spec = resolveDshModelSpec('nth/deepseek-v4.1-flash@high')
  assert.deepEqual(spec, { provider: 'nth', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' })
  assert.match(buildDshModelPatchYaml(spec), /reasoningEffort: "high"/)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keyPath = join(dir, 'broker.key')
  writeFileSync(keyPath, 'k'.repeat(32))
  const bodies = []
  const res = await executeDshTask({
    taskId: 'd1', sessionId: 'dsh-sid-1', model: 'nth/deepseek-v4.1-flash@high', prompt: 'hello',
    brokerKeyPath: keyPath,
    desktopFetch: async (_, opts) => {
      bodies.push(JSON.parse(opts.body))
      return Response.json({ ok: true, sessionId: 'dsh-sid-1', model: 'nth/deepseek-v4.1-flash', resultText: 'done', evidence: { pid: 1, exit_code: 0, timestamp: Date.now() } })
    },
  })
  assert.equal(res.sessionId, 'dsh-sid-1')
  assert.equal(bodies[0].sessionId, 'dsh-sid-1')
  assert.equal(bodies[0].model, 'nth/deepseek-v4.1-flash')
  assert.equal(bodies[0].reasoningEffort, 'high')
})

test('T5 Board HTTP exposes effort selects and grouped model catalogs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-effort-'))
  const store = createStore(join(dir, 'broker.db'))
  const router = createRouter(store)
  const dispatcher = { scheduler: { drainAll() {} } }
  const taskService = createTaskService({ store, router, dispatcher, outbox: { requestFlush() {} } })
  const srv = await startBoardHttpServer({ store, router, dispatcher, taskService, port: 0 })
  try {
    const base = `http://127.0.0.1:${srv.port}`
    const opts = { headers: { Connection: 'close' } }
    const html = await (await fetch(`${base}/board`, opts)).text()
    assert.ok(html.includes('<select id="agyEffort"'))
    assert.ok(html.includes('<select id="codexEffort"'))
    assert.ok(html.includes('<select id="dshEffort"'))

    const agy = await (await fetch(`${base}/api/antigravity-models`, opts)).json()
    assert.equal(agy.ok, true)
    assert.ok(agy.models.some((m) => m.id === 'gemini-4-neon' && m.efforts.length === 4))

    const codex = await (await fetch(`${base}/api/codex-models`, opts)).json()
    assert.equal(codex.ok, true)
    assert.ok(codex.models.length > 0 && Array.isArray(codex.models[0].efforts))
  } finally {
    await srv.close()
    store.close()
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('T6 DSH reads configured agent-default-model and pins it first in model catalog', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-def-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const patchPath = join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: qwenwork\n    model: deepseek-flash\n- id: other\n')
  assert.equal(readDshConfiguredDefaultModel(patchPath), 'qwenwork/deepseek-flash')

  const keyPath = join(dir, 'broker.key')
  writeFileSync(keyPath, 'k'.repeat(32))
  const list = await fetchDshDesktopModels({
    brokerKeyPath: keyPath,
    defaultModelId: 'qwenwork/deepseek-flash',
    fetchImpl: async () => Response.json({
      ok: true,
      models: [
        { id: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash', label: 'Official' },
        { id: 'qwenwork/deepseek-flash', provider: 'qwenwork', model: 'deepseek-flash', label: 'QwenWork Flash' },
      ],
    }),
  })
  assert.equal(list[0].id, 'qwenwork/deepseek-flash')
  assert.equal(list[0].isDefault, true)
})
