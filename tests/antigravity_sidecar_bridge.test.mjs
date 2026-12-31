import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { createControlService } from '../broker/control_service.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createAntigravitySidecarBridge } from '../plugins/antigravity-agent-room/sidecars/bridge/main.mjs'
import { probeAntigravitySidecar, executeAntigravityTask } from '../adapters/antigravity/adapter.mjs'

const KEY = 'test-broker-key-agy-sidecar-0123456789'
const CSRF = 'csrf-test-secret-0123456789'
const PROMPT = 'SECRET_PROMPT_9f3c2a_do_not_echo_this_text'
const EXE = 'C:\\mock\\language_server.exe'
const RT_ENV = {
  ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: CSRF,
  ANTIGRAVITY_AGENTAPI_EXE: EXE, ANTIGRAVITY_PROJECT_ID: 'proj-host-default',
}
const RT = { lsAddress: RT_ENV.ANTIGRAVITY_LS_ADDRESS, csrfToken: CSRF, agentApiExe: EXE, projectId: 'proj-host-default' }

function keyFileFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-test-'))
  const file = join(dir, 'broker.key')
  writeFileSync(file, KEY + '\n', 'utf8')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return file
}

async function startBridge(t, options = {}) {
  const brokerKeyPath = keyFileFor(t)
  const bridge = createAntigravitySidecarBridge({ host: '127.0.0.1', port: 0, brokerKeyPath, ...options })
  const address = await bridge.start()
  t.after(() => bridge.close())
  return { ...bridge, url: `http://${address.address}:${address.port}`, brokerKeyPath }
}

async function call(url, route, { method = 'GET', token = KEY, body, raw } = {}) {
  const headers = {}
  if (token !== null) headers.Authorization = `Bearer ${token}`
  let payload = raw
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body) }
  return fetch(`${url}${route}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) })
}

test('S01 bridge requires Bearer auth and health reflects live runtime without leaking secrets', async (t) => {
  const env = {}
  const { url } = await startBridge(t, { env })
  for (const token of [null, 'wrong-key']) {
    const denied = await call(url, '/health', { token })
    assert.equal(denied.status, 401)
    assert.deepEqual(await denied.json(), { ok: false, error: 'unauthorized' })
    const deniedPost = await call(url, '/send-message', { method: 'POST', token, body: { conversationId: 'c', prompt: 'x' } })
    assert.equal(deniedPost.status, 401)
  }
  let res = await call(url, '/health')
  assert.equal(res.status, 200)
  let data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.mode, 'antigravity-sidecar')
  assert.equal(data.pid, process.pid)
  assert.equal(data.modelSwitchOnFollowup, false)
  assert.equal(data.hasRuntime, false)
  Object.assign(env, RT_ENV)
  res = await call(url, '/health')
  data = await res.json()
  assert.equal(data.modelSwitchOnFollowup, true)
  assert.equal(data.hasRuntime, true)
  const serialized = JSON.stringify(data)
  assert.ok(!serialized.includes(CSRF))
  assert.ok(!serialized.includes(KEY))
  assert.ok(!serialized.includes(EXE))
})

test('S02 send-message forwards --as-user and optional model with realtime runtime and timeout clamp', async (t) => {
  const calls = []
  const { url } = await startBridge(t, { env: RT_ENV, runFile: async (exe, args, options) => { calls.push({ exe, args, options }); return { stdout: 'ok', stderr: '' } } })
  let res = await call(url, '/send-message', { method: 'POST', body: { conversationId: ' cid-1 ', prompt: PROMPT, model: ' claude-opus-5-5-high ', timeoutMs: 999999 } })
  assert.equal(res.status, 200)
  let data = await res.json()
  assert.deepEqual(data, { ok: true, conversationId: 'cid-1', model: 'claude-opus-5-5-high', pid: process.pid })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].exe, EXE)
  assert.deepEqual(calls[0].args, ['agentapi', 'send-message', '--as-user', '--model=claude-opus-5-5-high', 'cid-1', PROMPT])
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(calls[0].options.timeout, 30000)
  assert.equal(calls[0].options.env.ANTIGRAVITY_LS_ADDRESS, RT_ENV.ANTIGRAVITY_LS_ADDRESS)
  assert.equal(calls[0].options.env.ANTIGRAVITY_CSRF_TOKEN, CSRF)
  assert.equal(calls[0].options.env.ANTIGRAVITY_AGENTAPI_EXE, EXE)
  assert.equal(calls[0].options.env.ANTIGRAVITY_PROJECT_ID, RT_ENV.ANTIGRAVITY_PROJECT_ID)

  res = await call(url, '/send-message', { method: 'POST', body: { conversationId: 'cid-1', prompt: 'second', timeoutMs: 50 } })
  assert.equal(res.status, 200)
  data = await res.json()
  assert.equal(data.model, null)
  assert.deepEqual(calls[1].args, ['agentapi', 'send-message', '--as-user', 'cid-1', 'second'])
  assert.equal(calls[1].options.timeout, 50)

  for (const body of [{ prompt: 'x' }, { conversationId: 'cid-1' }, { conversationId: 'cid-1', prompt: '   ' }]) {
    res = await call(url, '/send-message', { method: 'POST', body })
    assert.equal(res.status, 400)
  }
  assert.equal(calls.length, 2)
})

test('S03 send-message failures are 502 and redact prompt, CSRF and broker key', async (t) => {
  const { url } = await startBridge(t, {
    env: RT_ENV,
    runFile: async () => { throw Object.assign(new Error(`cmd ${PROMPT} ${CSRF} ${KEY}`), { code: 1, stdout: `fatal upstream csrf=${CSRF} key=${KEY} prompt=${PROMPT} ${'z'.repeat(900)}`, stderr: '' }) },
  })
  const res = await call(url, '/send-message', { method: 'POST', body: { conversationId: 'cid-1', prompt: PROMPT } })
  assert.equal(res.status, 502)
  const data = await res.json()
  assert.equal(data.ok, false)
  assert.equal(data.code, 'ANTIGRAVITY_SEND_FAILED')
  assert.ok(data.error.length <= 500)
  assert.match(data.error, /fatal upstream/)
  for (const secret of [PROMPT, CSRF, KEY]) assert.ok(!data.error.includes(secret))
  assert.ok(!JSON.stringify(data).includes(CSRF))
})

test('S04 bridge validates malformed, oversized and missing-runtime requests without invoking agentapi', async (t) => {
  let runs = 0
  const { url } = await startBridge(t, { env: {}, runFile: async () => { runs++; return {} } })
  let res = await call(url, '/send-message', { method: 'POST', raw: '{not-json', token: KEY })
  assert.equal(res.status, 400)
  res = await call(url, '/send-message', { method: 'POST', body: ['array'] })
  assert.equal(res.status, 400)
  res = await call(url, '/send-message', { method: 'POST', raw: JSON.stringify({ conversationId: 'c', prompt: 'x'.repeat(1024 * 1024) }) })
  assert.equal(res.status, 413)
  res = await call(url, '/send-message', { method: 'POST', body: { conversationId: 'c', prompt: 'hello' } })
  assert.equal(res.status, 502)
  const data = await res.json()
  assert.equal(data.code, 'ANTIGRAVITY_SEND_FAILED')
  assert.equal(runs, 0)
})

test('S05 create-conversation/get-conversation forward Connect protocol and map responses', async (t) => {
  const upstream = []
  let mode = 'ok'
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body)
    upstream.push({ url, options, body })
    if (options.headers['x-antigravity-csrf-token'] !== CSRF) throw new Error('missing csrf')
    if (url.endsWith('CreateConversation')) {
      if (mode === 'fail') return new Response(`upstream says csrf=${CSRF} key=${KEY} prompt=${PROMPT}`, { status: 500 })
      return Response.json({ conversation: { id: 'cid-created', title: body.title || '' }, extra: 1 })
    }
    if (url.endsWith('GetConversation')) {
      if (mode === 'fail') return new Response(`get failed csrf=${CSRF} key=${KEY}`, { status: 400 })
      if (body.conversationId === 'cid-nested') return Response.json({ conversation: { id: 'cid-nested', state: { runState: 'RUN_STATE_BUSY' } } })
      return Response.json({ runState: 'RUN_STATE_IDLE', state: { runState: 'RUN_STATE_IDLE', detail: { ok: true } }, conversation: { id: body.conversationId } })
    }
    throw new Error('unexpected upstream route')
  }
  const { url } = await startBridge(t, { env: RT_ENV, fetchImpl })

  let res = await call(url, '/create-conversation', { method: 'POST', body: { title: 'Group-r1', model: 'claude-opus-5-5-high', prompt: PROMPT } })
  assert.equal(res.status, 200)
  let data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.conversationId, 'cid-created')
  assert.equal(data.conversation.id, 'cid-created')
  assert.equal(upstream[0].url, `http://${RT_ENV.ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/CreateConversation`)
  assert.equal(upstream[0].options.method, 'POST')
  assert.equal(upstream[0].options.headers['Connect-Protocol-Version'], '1')
  assert.equal(upstream[0].options.headers['x-antigravity-csrf-token'], CSRF)
  assert.deepEqual(upstream[0].body, { projectId: 'proj-host-default', title: 'Group-r1', model: 'claude-opus-5-5-high', tags: ['agent-broker'], prompt: [{ text: PROMPT }] })

  res = await call(url, '/create-conversation', { method: 'POST', body: { projectId: 'proj-explicit', tags: ['custom'], prompt: 'p2' } })
  assert.equal(res.status, 200)
  assert.deepEqual(upstream[1].body, { projectId: 'proj-explicit', tags: ['custom'], prompt: [{ text: 'p2' }] })

  res = await call(url, '/get-conversation', { method: 'POST', body: { conversationId: 'cid-created' } })
  assert.equal(res.status, 200)
  data = await res.json()
  assert.deepEqual(data, { ok: true, runState: 'RUN_STATE_IDLE', state: { runState: 'RUN_STATE_IDLE', detail: { ok: true } }, conversation: { id: 'cid-created' } })
  assert.equal(upstream[2].url, `http://${RT_ENV.ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/GetConversation`)
  assert.deepEqual(upstream[2].body, { conversationId: 'cid-created' })

  res = await call(url, '/get-conversation', { method: 'POST', body: { conversationId: 'cid-nested' } })
  data = await res.json()
  assert.equal(data.runState, 'RUN_STATE_BUSY')
  assert.equal(data.state, null)
  res = await call(url, '/get-conversation', { method: 'POST', body: {} })
  assert.equal(res.status, 400)

  mode = 'fail'
  res = await call(url, '/create-conversation', { method: 'POST', body: { prompt: PROMPT } })
  assert.equal(res.status, 502)
  data = await res.json()
  assert.equal(data.code, 'ANTIGRAVITY_CREATE_FAILED')
  assert.match(data.error, /HTTP 500/)
  for (const secret of [PROMPT, CSRF, KEY]) assert.ok(!data.error.includes(secret), `create error leaked ${secret}`)

  res = await call(url, '/get-conversation', { method: 'POST', body: { conversationId: 'cid-created' } })
  assert.equal(res.status, 502)
  data = await res.json()
  assert.equal(data.code, 'ANTIGRAVITY_GET_FAILED')
  assert.match(data.error, /HTTP 400/)
  for (const secret of [CSRF, KEY]) assert.ok(!data.error.includes(secret), `get error leaked ${secret}`)
})

test('S06 bridge returns 404 for unknown authenticated routes', async (t) => {
  const { url } = await startBridge(t, { env: RT_ENV })
  const res = await call(url, '/unknown', { method: 'POST', body: {} })
  assert.equal(res.status, 404)
  assert.deepEqual(await res.json(), { ok: false, error: 'not found' })
})

test('A01 probe silently degrades on offline, 401, wrong mode, thrown and hung fetch', async (t) => {
  const brokerKeyPath = keyFileFor(t)
  const offline = { online: false, modelSwitchOnFollowup: false }
  assert.deepEqual(await probeAntigravitySidecar({ baseUrl: 'http://sidecar.invalid', brokerKeyPath, fetchImpl: async () => { throw new Error('ECONNREFUSED') } }), offline)
  assert.deepEqual(await probeAntigravitySidecar({ baseUrl: 'http://sidecar.invalid', brokerKeyPath, fetchImpl: async () => Response.json({ ok: false, error: 'unauthorized' }, { status: 401 }) }), offline)
  assert.deepEqual(await probeAntigravitySidecar({ baseUrl: 'http://sidecar.invalid', brokerKeyPath, fetchImpl: async () => Response.json({ ok: true, mode: 'other-service', modelSwitchOnFollowup: true }) }), offline)
  assert.deepEqual(await probeAntigravitySidecar({ baseUrl: 'http://sidecar.invalid', brokerKeyPath, fetchImpl: () => { throw new Error('sync throw') } }), offline)
  let hungSignal
  const started = Date.now()
  const hung = await probeAntigravitySidecar({ baseUrl: 'http://sidecar.invalid', brokerKeyPath, timeoutMs: 25, fetchImpl: (_, options) => { hungSignal = options.signal; return new Promise(() => {}) } })
  assert.deepEqual(hung, offline)
  assert.ok(Date.now() - started < 1000)
  assert.equal(hungSignal.aborted, true)
  const online = await probeAntigravitySidecar({ baseUrl: 'http://sidecar.invalid', brokerKeyPath, fetchImpl: async (url, options) => {
    assert.equal(url, 'http://sidecar.invalid/health')
    assert.equal(options.headers.Authorization, `Bearer ${KEY}`)
    return Response.json({ ok: true, mode: 'antigravity-sidecar', pid: 4321, modelSwitchOnFollowup: true, hasRuntime: true })
  } })
  assert.deepEqual(online, { online: true, modelSwitchOnFollowup: true, pid: 4321 })
})

test('A02 executeAntigravityTask sends with model through online bridge and polls the same conversation', async (t) => {
  const brokerKeyPath = keyFileFor(t)
  const seen = { sidecar: [], direct: 0, runs: 0 }
  const sidecarFetch = async (url, options) => {
    const route = new URL(url).pathname
    seen.sidecar.push({ route, method: options.method, auth: options.headers.Authorization })
    if (route === '/health') return Response.json({ ok: true, mode: 'antigravity-sidecar', pid: 77, modelSwitchOnFollowup: true, hasRuntime: true })
    if (route === '/send-message') return Response.json({ ok: true, conversationId: 'cid-existing', model: JSON.parse(options.body).model, pid: 77 })
    if (route === '/get-conversation') return Response.json({ ok: true, runState: 'RUN_STATE_IDLE', state: { runState: 'RUN_STATE_IDLE' }, conversation: { id: 'cid-existing' } })
    throw new Error(`unexpected sidecar route ${route}`)
  }
  const res = await executeAntigravityTask({
    taskId: 'task-a02', sessionId: 'cid-existing', prompt: 'continue the work', model: 'claude-opus-5-5-high', runtime: RT,
    timeoutMs: 600, pollMs: 5, readReply: () => ({ stepIndex: 9, content: 'finished through bridge', model: 'claude-opus-5-5-high' }),
    runFile: async () => { seen.runs++ }, fetchImpl: async () => { seen.direct++; throw new Error('direct transport must not be used') },
    sidecarBaseUrl: 'http://sidecar.test', sidecarFetch, brokerKeyPath,
  })
  assert.equal(res.conversationId, 'cid-existing')
  assert.equal(res.resultText, 'finished through bridge')
  assert.equal(res.model, 'claude-opus-5-5-high')
  assert.equal(seen.direct, 0)
  assert.equal(seen.runs, 0)
  assert.deepEqual(seen.sidecar.map((x) => x.route), ['/health', '/send-message', '/get-conversation'])
  assert.ok(seen.sidecar.slice(0, 2).every((x) => x.auth === `Bearer ${KEY}`))
  assert.equal(seen.sidecar[2].method, 'POST')
})

test('A03 executeAntigravityTask surfaces sidecar 502 business errors without falling back', async (t) => {
  const brokerKeyPath = keyFileFor(t)
  let direct = 0, runs = 0
  const sidecarFetch = async (url, options) => {
    const route = new URL(url).pathname
    if (route === '/health') return Response.json({ ok: true, mode: 'antigravity-sidecar', modelSwitchOnFollowup: true, hasRuntime: true, pid: 1 })
    if (route === '/send-message') {
      assert.equal(JSON.parse(options.body).model, 'claude-opus-5-5-high')
      return Response.json({ ok: false, code: 'ANTIGRAVITY_SEND_FAILED', error: 'LS refused model switch: model unavailable' }, { status: 502 })
    }
    throw new Error('no poll expected')
  }
  await assert.rejects(executeAntigravityTask({
    taskId: 'task-a03', sessionId: 'cid-existing', prompt: 'switch model', model: 'claude-opus-5-5-high', runtime: RT, timeoutMs: 600, pollMs: 5,
    readReply: () => ({ stepIndex: 1, content: 'old' }), runFile: async () => { runs++ },
    fetchImpl: async () => { direct++; throw new Error('direct fallback must not happen on business error') },
    sidecarBaseUrl: 'http://sidecar.test', sidecarFetch, brokerKeyPath,
  }), (err) => err.code === 'ANTIGRAVITY_SEND_FAILED' && /LS refused model switch/.test(err.message))
  assert.equal(direct, 0)
  assert.equal(runs, 0)
})

test('A04 executeAntigravityTask falls back to direct send when bridge is unreachable or unauthorized', async (t) => {
  for (const bridgeReply of ['unauthorized', 'network']) {
    const brokerKeyPath = keyFileFor(t)
    let directGets = 0, runs = 0, directPrompt = ''
    const sidecarFetch = bridgeReply === 'unauthorized'
      ? async () => Response.json({ ok: false, error: 'unauthorized' }, { status: 401 })
      : async () => { throw new Error('ECONNREFUSED') }
    const res = await executeAntigravityTask({
      taskId: `task-a04-${bridgeReply}`, sessionId: 'cid-old', prompt: 'fallback prompt', model: 'claude-opus-5-5-high', runtime: RT, timeoutMs: 800, pollMs: 5,
      readReply: () => ({ stepIndex: 4, content: 'finished directly', model: 'gemini-4-neon-medium' }),
      runFile: async (exe, args) => { runs++; assert.equal(exe, EXE); directPrompt = args.at(-1); return { stdout: 'sent' } },
      fetchImpl: async (url) => { assert.ok(url.endsWith('GetConversation')); directGets++; return Response.json({ id: 'cid-old', state: { runState: 'RUN_STATE_IDLE' } }) },
      sidecarBaseUrl: 'http://sidecar.test', sidecarFetch, brokerKeyPath,
    })
    assert.equal(res.resultText, 'finished directly')
    assert.equal(directGets, 1)
    assert.equal(runs, 1)
    assert.equal(directPrompt, 'fallback prompt')
  }
})

test('A05 executeAntigravityTask creates and polls new conversations through online bridge', async (t) => {
  const brokerKeyPath = keyFileFor(t)
  const routes = []
  let createBody = null
  const created = []
  const sidecarFetch = async (url, options) => {
    const route = new URL(url).pathname
    routes.push(route)
    if (route === '/health') return Response.json({ ok: true, mode: 'antigravity-sidecar', modelSwitchOnFollowup: true, hasRuntime: true, pid: 88 })
    if (route === '/create-conversation') { createBody = JSON.parse(options.body); return Response.json({ ok: true, conversationId: 'cid-created', conversation: { id: 'cid-created' } }) }
    if (route === '/get-conversation') return Response.json({ ok: true, runState: 'RUN_STATE_IDLE', conversation: { id: 'cid-created' } })
    throw new Error(`unexpected route ${route}`)
  }
  const res = await executeAntigravityTask({
    taskId: 'task-a05', title: 'Group-r1', prompt: 'new task via bridge', model: 'claude-opus-5-5-high', runtime: RT, timeoutMs: 700, pollMs: 5,
    readReply: () => ({ stepIndex: 2, content: 'created reply', model: 'claude-opus-5-5-high' }),
    runFile: async () => { throw new Error('new bridge conversation must not invoke direct agentapi') },
    fetchImpl: async () => { throw new Error('direct LS must not be called') }, onSessionCreated: (cid) => created.push(cid),
    sidecarBaseUrl: 'http://sidecar.test', sidecarFetch, brokerKeyPath,
  })
  assert.equal(res.conversationId, 'cid-created')
  assert.equal(res.resultText, 'created reply')
  assert.deepEqual(created, ['cid-created'])
  assert.deepEqual(routes, ['/health', '/create-conversation', '/get-conversation'])
  assert.deepEqual(createBody, { projectId: 'proj-host-default', title: 'Group-r1', model: 'claude-opus-5-5-high', tags: ['agent-broker'], prompt: 'new task via bridge' })
})

test('A06 executeAntigravityTask falls back to direct CreateConversation when bridge is offline', async (t) => {
  const brokerKeyPath = keyFileFor(t)
  const directRoutes = []
  const created = []
  const res = await executeAntigravityTask({
    taskId: 'task-a06', title: 'Group-r2', prompt: 'new task direct', model: 'gemini-4-neon-medium', runtime: RT, timeoutMs: 700, pollMs: 5,
    readReply: () => ({ stepIndex: 3, content: 'created directly', model: 'gemini-4-neon-medium' }),
    runFile: async () => { throw new Error('send-message not expected for new conversation') },
    fetchImpl: async (url, options) => {
      if (url.endsWith('CreateConversation')) { directRoutes.push('create'); assert.equal(JSON.parse(options.body).model, 'gemini-4-neon-medium'); return Response.json({ conversation: { id: 'cid-direct' } }) }
      if (url.endsWith('GetConversation')) { directRoutes.push('get'); return Response.json({ id: 'cid-direct', state: { runState: 'RUN_STATE_IDLE' } }) }
      throw new Error(`unexpected direct route ${url}`)
    },
    sidecarFetch: async () => { throw new Error('ECONNREFUSED') }, onSessionCreated: (cid) => created.push(cid),
    sidecarBaseUrl: 'http://sidecar.test', brokerKeyPath,
  })
  assert.equal(res.conversationId, 'cid-direct')
  assert.equal(res.resultText, 'created directly')
  assert.deepEqual(directRoutes, ['create', 'get'])
  assert.deepEqual(created, ['cid-direct'])
})

async function makeControlHarness(t, probe) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-control-'))
  const store = createStore(join(dir, 'broker.db'))
  store.ensureRoom('main-group', '主群')
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','antigravity','agy-original','gemini-4-neon-medium','D:\\\\Workspace',1000)")
  const ctrl = createControlService({ store, fetchDshModels: () => [], probeAntigravitySidecar: probe })
  const switchModel = (payload) => ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'antigravity', ...payload } })
  return { store, ctrl, switchModel }
}

test('C01 online sidecar makes cross-family switch apply without confirmation and keeps session', async (t) => {
  let probes = 0
  const { store, switchModel } = await makeControlHarness(t, async () => { probes++; return { online: true, modelSwitchOnFollowup: true, pid: 123 } })
  const live = await switchModel({ model: 'claude-opus-5-5', reasoningEffort: 'high' })
  assert.equal(live.result.ok, true)
  assert.equal(live.result.applied, true)
  assert.equal(live.result.model, 'claude-opus-5-5-high')
  assert.equal(live.result.previousSessionId, 'agy-original')
  assert.equal(live.result.sessionId, 'agy-original')
  assert.equal(live.result.willStartNewSession, false)
  assert.notEqual(live.result.requiresConfirmNewSession, true)
  assert.equal(probes, 1)
  let row = store.get("SELECT native_session_id, model FROM topic_bindings WHERE room_id='main-group' AND agent='antigravity'")
  assert.equal(row.native_session_id, 'agy-original')
  assert.equal(row.model, 'claude-opus-5-5-high')

  const sameFamily = await switchModel({ model: 'claude-opus-5-5', reasoningEffort: 'low' })
  assert.equal(sameFamily.result.applied, true)
  assert.equal(sameFamily.result.model, 'claude-opus-5-5-low')
  assert.equal(sameFamily.result.sessionId, 'agy-original')
  assert.equal(probes, 1, 'same-family switch must not probe the bridge')
})

test('C02 offline sidecar keeps cross-family confirmation and reset semantics', async (t) => {
  let probes = 0
  const { store, switchModel } = await makeControlHarness(t, async () => { probes++; return { online: false, modelSwitchOnFollowup: false } })
  const dry = await switchModel({ model: 'claude-opus-5-5', reasoningEffort: 'high' })
  assert.equal(dry.result.ok, true)
  assert.equal(dry.result.applied, false)
  assert.equal(dry.result.willStartNewSession, true)
  assert.equal(dry.result.requiresConfirmNewSession, true)
  assert.equal(dry.result.sessionId, 'agy-original')
  let row = store.get("SELECT native_session_id, model FROM topic_bindings WHERE room_id='main-group' AND agent='antigravity'")
  assert.equal(row.native_session_id, 'agy-original')
  assert.equal(row.model, 'gemini-4-neon-medium')

  const confirmed = await switchModel({ model: 'claude-opus-5-5', reasoningEffort: 'high', confirmNewSession: true })
  assert.equal(confirmed.result.applied, true)
  assert.equal(confirmed.result.model, 'claude-opus-5-5-high')
  assert.equal(confirmed.result.previousSessionId, 'agy-original')
  assert.equal(confirmed.result.sessionId, null)
  assert.equal(confirmed.result.willStartNewSession, true)
  row = store.get("SELECT native_session_id, model FROM topic_bindings WHERE room_id='main-group' AND agent='antigravity'")
  assert.equal(row.native_session_id, '')
  assert.equal(row.model, 'claude-opus-5-5-high')
  assert.ok(probes >= 1)
})

test('C03 bridge reporting model switch unsupported is treated like offline', async (t) => {
  let probes = 0
  const { store, switchModel } = await makeControlHarness(t, async () => { probes++; return { online: true, modelSwitchOnFollowup: false, pid: 5 } })
  const dry = await switchModel({ model: 'claude-opus-5-5', reasoningEffort: 'high' })
  assert.equal(dry.result.applied, false)
  assert.equal(dry.result.requiresConfirmNewSession, true)
  assert.equal(probes, 1)
  assert.equal(store.get("SELECT native_session_id FROM topic_bindings WHERE room_id='main-group' AND agent='antigravity'").native_session_id, 'agy-original')
})

async function makeDispatchHarness(t, probe) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-dispatch-'))
  const store = createStore(join(dir, 'broker.db'))
  store.ensureRoom('r1', 'R1')
  store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('r1','antigravity','agy-original','gemini-4-neon-medium','D:\\\\Workspace',1000)")
  const router = createRouter(store)
  const calls = []
  let seq = 0
  const dispatcher = createLocalDispatcher({
    store, router, probeAntigravitySidecar: probe, schedulerOptions: { scanMs: 25 },
    adapters: {
      antigravity: async ({ sessionId, model, onSessionCreated }) => {
        const cid = sessionId || `agy-new-${++seq}`
        calls.push({ receivedSessionId: sessionId ?? null, cid, model })
        if (!sessionId) onSessionCreated?.(cid)
        return { conversationId: cid, model, resultText: 'ok', evidence: { pid: 1, exit_code: 0, timestamp: Date.now() } }
      },
    },
  })
  const ts = createTaskService({ store, router, dispatcher, outbox: { requestFlush() {} } })
  dispatcher.scheduler.start()
  t.after(async () => {
    await dispatcher.scheduler.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const run = async (model, text) => {
    const out = ts.submit('room_post', { roomId: 'r1', sender: 'keith', content: `@antigravity ${text}`, models: { antigravity: model } }, { actor: 'keith', override: true })
    const taskId = out.dispatched.find((d) => d.agent === 'antigravity')?.taskId
    assert.ok(taskId)
    return dispatcher.runTaskAsync(taskId)
  }
  return { store, calls, run }
}

test('D01 dispatcher keeps original session on online cross-family followup and updates bound model', async (t) => {
  let probes = 0
  const probe = async () => { probes++; return { online: true, modelSwitchOnFollowup: true, pid: 321 } }
  const { store, calls, run } = await makeDispatchHarness(t, probe)
  let task = await run('gemini-4-neon-high', 'same family effort turn')
  assert.equal(task.exec_status, 'completed')
  assert.equal(calls[0].receivedSessionId, 'agy-original')
  assert.equal(calls[0].model, 'gemini-4-neon-high')
  assert.equal(probes, 0, 'same-family followup must not probe')

  task = await run('claude-opus-5-5-high', 'cross family turn')
  assert.equal(task.exec_status, 'completed')
  assert.equal(probes, 1)
  assert.equal(calls[1].receivedSessionId, 'agy-original')
  assert.equal(calls[1].cid, 'agy-original')
  assert.equal(calls[1].model, 'claude-opus-5-5-high')
  const row = store.get("SELECT native_session_id, model FROM topic_bindings WHERE room_id='r1' AND agent='antigravity'")
  assert.equal(row.native_session_id, 'agy-original')
  assert.equal(row.model, 'claude-opus-5-5-high')
})

test('D02 dispatcher drops the session on offline cross-family followup as before', async (t) => {
  let probes = 0
  const probe = async () => { probes++; return { online: false, modelSwitchOnFollowup: false } }
  const { store, calls, run } = await makeDispatchHarness(t, probe)
  const task = await run('claude-opus-5-5-high', 'offline cross family turn')
  assert.equal(task.exec_status, 'completed')
  assert.equal(probes, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].receivedSessionId, null)
  assert.equal(calls[0].cid, 'agy-new-1')
  assert.equal(calls[0].model, 'claude-opus-5-5-high')
  const row = store.get("SELECT native_session_id, model FROM topic_bindings WHERE room_id='r1' AND agent='antigravity'")
  assert.equal(row.native_session_id, 'agy-new-1')
  assert.equal(row.model, 'claude-opus-5-5-high')
})
