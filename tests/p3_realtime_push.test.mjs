import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startBrokerServer, boardFetch } from './identity_fixture.mjs'
import { callBroker } from '../broker/client.mjs'
import { createOutboundClient } from '../cloud/outbound_client.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const BASELINE = '9d29a87'
const SHA1 = 'a'.repeat(40)
const SHA2 = 'b'.repeat(40)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(15)
  }
}

function makeSseReader(response, controller) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let closed = false
  const parseFrame = (raw) => {
    let id = null, event = null
    const dataLines = []
    for (const line of raw.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const c = line.indexOf(':')
      if (c < 0) continue
      const field = line.slice(0, c)
      const value = line.slice(c + 1).replace(/^ /, '')
      if (field === 'id') id = value
      else if (field === 'event') event = value
      else if (field === 'data') dataLines.push(value)
    }
    if (id == null) return null
    return {
      id: Number(id),
      rawId: id,
      event,
      data: dataLines.length ? JSON.parse(dataLines.join('\n')) : null,
    }
  }
  return {
    async nextFrame() {
      for (;;) {
        const idx = buffer.indexOf('\n\n')
        if (idx >= 0) {
          const raw = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const frame = parseFrame(raw)
          if (frame) return frame
          continue
        }
        const timer = setTimeout(() => controller.abort(), 5000)
        let chunk
        try {
          chunk = await reader.read()
        } catch (err) {
          throw new Error(`SSE read failed: ${err?.name || err}`)
        } finally {
          clearTimeout(timer)
        }
        if (chunk.done) throw new Error('SSE stream closed unexpectedly')
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n')
      }
    },
    close() {
      if (closed) return
      closed = true
      try { reader.cancel().catch(() => {}) } catch {}
      try { controller.abort() } catch {}
    },
  }
}

function fakeWsFactory() {
  const state = { instances: [], attempts: 0, fail: false }
  class FakeWs {
    constructor(url, options) {
      state.attempts += 1
      if (state.fail) throw new Error('ws unavailable')
      this.url = url
      this.options = options
      this.listeners = {}
      this.closed = false
      state.instances.push(this)
    }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn) }
    emit(name, ev) { for (const fn of [...(this.listeners[name] || [])]) fn(ev) }
    close() {
      if (this.closed) return
      this.closed = true
      this.emit('close', {})
    }
  }
  return { state, FakeWs }
}

test('P3-3 local SSE: auth, live events, room/type filters and Last-Event-ID replay', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-sse-'))
  const pipePath = process.platform === 'win32'
    ? String.raw`\\.\pipe\LOCAL\p3-sse-` + crypto.randomUUID()
    : path.join(dir, 'broker.sock')
  const srv = await startBrokerServer({ baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false })
  const streams = []
  t.after(async () => {
    for (const s of streams) { try { s.close() } catch {} }
    await sleep(40)
    try { await srv.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const url = (route) => new URL(route, srv.board.url)
  const reqHttp = async (method, route, body) => {
    const res = await boardFetch(url(route), {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const openSse = async (route, headers = {}) => {
    const controller = new AbortController()
    const res = await boardFetch(url(route), { headers: { Accept: 'text/event-stream', ...headers }, signal: controller.signal })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /^text\/event-stream/)
    const stream = makeSseReader(res, controller)
    streams.push(stream)
    return stream
  }
  const post = async (content, roomId = 'p3-room') => {
    const r = await reqHttp('POST', '/api/post', { roomId, content, mentions: [] })
    assert.equal(r.status, 200, `POST /api/post failed: ${JSON.stringify(r.body)}`)
    assert.equal(r.body.ok, true)
    assert.ok(Array.isArray(r.body.wakeupFeedback), 'POST /api/post must pass through wakeupFeedback')
    return r.body.posted.msgId
  }
  srv.store.ensureRoom('p3-room', 'P3 Room')
  srv.store.ensureRoom('p3-other', 'P3 Other Room')

  // 1) unauthenticated SSE rejected
  const unauth = await fetch(url('/api/events'), { headers: { Accept: 'text/event-stream' } })
  assert.equal(unauth.status, 401)

  // 2) invalid cursors rejected as JSON 400
  for (const cursor of ['abc', '999999']) {
    const bad = await reqHttp('GET', `/api/events?lastEventId=${cursor}`)
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'INVALID_LAST_EVENT_ID')
  }

  // 3) live delivery filtered by room + type
  const stream1 = await openSse('/api/events?types=message.created&roomId=p3-room')
  const msg1 = await post('p3 realtime message 1')
  const f1 = await stream1.nextFrame()
  assert.equal(f1.event, 'message.created')
  assert.equal(f1.data.type, 'message.created')
  assert.equal(f1.data.roomId, 'p3-room')
  assert.equal(f1.data.payload.msgId, msg1)
  assert.equal(f1.data.payload.sender, 'keith')
  assert.equal(f1.id, f1.data.eventId)

  const otherMsg = await post('p3 other room message', 'p3-other')
  const msg3 = await post('p3 realtime message 3')
  const f3 = await stream1.nextFrame()
  assert.equal(f3.data.payload.msgId, msg3, 'events from other rooms must be filtered out')
  assert.notEqual(f3.data.payload.msgId, otherMsg)
  assert.ok(f3.id > f1.id)

  // 4) reconnect with Last-Event-ID replays missed frames then continues live
  stream1.close()
  await sleep(60)
  const msg4 = await post('p3 realtime message 4')
  const stream2 = await openSse('/api/events?types=message.created&roomId=p3-room', { 'Last-Event-ID': String(f1.id) })
  const r1 = await stream2.nextFrame()
  assert.equal(r1.id, f3.id, 'replay must start right after the supplied cursor')
  assert.equal(r1.data.payload.msgId, msg3)
  const r2 = await stream2.nextFrame()
  assert.equal(r2.data.payload.msgId, msg4)
  assert.ok(r2.id > r1.id)

  const msg5 = await post('p3 realtime message 5')
  const live = await stream2.nextFrame()
  assert.equal(live.data.payload.msgId, msg5)
  assert.ok(live.id > r2.id)
})

test('P3-3 review-gates and agents APIs: HTTP + pipe auth, identity binding and gate query', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-gates-'))
  const pipePath = process.platform === 'win32'
    ? String.raw`\\.\pipe\LOCAL\p3-gates-` + crypto.randomUUID()
    : path.join(dir, 'broker.sock')
  const srv = await startBrokerServer({ baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false })
  t.after(async () => {
    try { await srv.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const url = (route) => new URL(route, srv.board.url)
  const reqHttp = async (method, route, body) => {
    const res = await boardFetch(url(route), {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const pipeCodex = (action, payload) => callBroker({ pipePath, keyPath: srv.keyPath, agent: 'codex', action, payload })
  const insertTask = ({ taskId, roomId, targetAgent = 'dsh', originAgent = 'antigravity', execStatus = 'queued' }) => {
    const at = Date.now()
    srv.store.run(
      'INSERT INTO tasks(task_id,root_task_id,room_id,origin_agent,target_agent,prompt,exec_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      taskId, taskId, roomId, originAgent, targetAgent, 'p3 gate test task', execStatus, at, at,
    )
  }
  srv.store.ensureRoom('p3-gate-room', 'P3 Gate Room')
  insertTask({ taskId: 'p3-gate-task', roomId: 'p3-gate-room', targetAgent: 'dsh' })
  insertTask({ taskId: 'p3-self-task', roomId: 'p3-gate-room', targetAgent: 'codex' })

  // HTTP auth gates
  const unauthGet = await fetch(url('/api/review-gates?taskId=p3-gate-task'))
  assert.equal(unauthGet.status, 401)
  const spoof = await reqHttp('POST', '/api/review-gates', { taskId: 'p3-gate-task', commit: SHA1, stage: 'self_test', verdict: 'passed', actor: 'antigravity' })
  assert.equal(spoof.status, 403)
  assert.equal(spoof.body.code, 'FORBIDDEN_IMPERSONATION')
  const badCommit = await reqHttp('POST', '/api/review-gates', { taskId: 'p3-gate-task', commit: 'not-a-sha', stage: 'self_test', verdict: 'passed' })
  assert.equal(badCommit.status, 400)
  assert.equal(badCommit.body.code, 'INVALID_COMMIT_HASH')
  const noTaskId = await reqHttp('GET', '/api/review-gates')
  assert.equal(noTaskId.status, 400)

  // HTTP record + list + commit/commitHash filter
  const recorded = await reqHttp('POST', '/api/review-gates', {
    taskId: 'p3-gate-task', commit: SHA1, stage: 'self_test', verdict: 'passed',
    evidence: { command: 'node --test tests/p3_realtime_push.test.mjs', note: null }, note: 'selftest ok',
  })
  assert.equal(recorded.status, 200)
  assert.equal(recorded.body.ok, true)
  assert.equal(recorded.body.gate.taskId, 'p3-gate-task')
  assert.equal(recorded.body.gate.commitHash, SHA1)
  assert.equal(recorded.body.gate.stage, 'self_test')
  assert.equal(recorded.body.gate.status, 'passed')
  assert.equal(recorded.body.gate.reviewerAgent, 'keith')
  assert.equal(recorded.body.gate.note, 'selftest ok')
  assert.ok(recorded.body.gate.gateId)
  const listed = await reqHttp('GET', `/api/review-gates?taskId=p3-gate-task&commitHash=${SHA1}`)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.gates.length, 1)
  assert.equal(listed.body.gates[0].gateId, recorded.body.gate.gateId)
  const listedOther = await reqHttp('GET', `/api/review-gates?taskId=p3-gate-task&commitHash=${SHA2}`)
  assert.equal(listedOther.status, 200)
  assert.equal(listedOther.body.gates.length, 0)
  const listedByCommitAlias = await reqHttp('GET', `/api/review-gates?taskId=p3-gate-task&commit=${SHA1}`)
  assert.equal(listedByCommitAlias.body.gates.length, 1)

  // Pipe: review_gate_record/list with identity derived from auth, not payload
  const pipeRec = await pipeCodex('review_gate_record', { taskId: 'p3-gate-task', commit: SHA1, stage: 'integration_review', verdict: 'passed', evidence: {}, actor: 'keith' })
  // actor spoof via payload must be rejected as impersonation (keith != codex); use clean payload below
  assert.equal(pipeRec.ok, false)
  assert.equal(pipeRec.error.code, 'FORBIDDEN_IMPERSONATION')
  const pipeRecOk = await pipeCodex('review_gate_record', { taskId: 'p3-gate-task', commit: SHA1, stage: 'integration_review', verdict: 'passed', evidence: {} })
  assert.equal(pipeRecOk.ok, true)
  assert.equal(pipeRecOk.data.stage, 'integration_review')
  assert.equal(pipeRecOk.data.status, 'passed')
  assert.equal(pipeRecOk.data.reviewerAgent, 'codex')
  const pipeList = await pipeCodex('review_gate_list', { taskId: 'p3-gate-task', commitHash: SHA1 })
  assert.equal(pipeList.ok, true)
  assert.deepEqual(pipeList.data.gates.map((g) => g.stage).sort(), ['integration_review', 'self_test'])
  const pipeMiss = await pipeCodex('review_gate_list', { taskId: 'p3-gate-task', commitHash: SHA2 })
  assert.equal(pipeMiss.ok, true)
  assert.equal(pipeMiss.data.gates.length, 0)

  // Pipe: self-review forbidden, commit mismatch rejected
  const selfReview = await pipeCodex('review_gate_record', { taskId: 'p3-self-task', commit: SHA1, stage: 'independent_review', verdict: 'passed', evidence: {} })
  assert.equal(selfReview.ok, false)
  assert.equal(selfReview.error.status, 403)
  assert.equal(selfReview.error.code, 'SELF_REVIEW_FORBIDDEN')
  srv.store.run("UPDATE tasks SET delivery_commit=? WHERE task_id='p3-gate-task'", SHA2)
  const mismatch = await pipeCodex('review_gate_record', { taskId: 'p3-gate-task', commit: SHA1, stage: 'final_approval', verdict: 'passed', evidence: {} })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.error.status, 409)
  assert.equal(mismatch.error.code, 'GATE_COMMIT_MISMATCH')

  // Pipe: agent_register binds identity to auth actor and blocks impersonation
  const regSpoof = await pipeCodex('agent_register', { agentId: 'antigravity', displayName: 'Hijack' })
  assert.equal(regSpoof.ok, false)
  assert.equal(regSpoof.error.status, 403)
  assert.equal(regSpoof.error.code, 'FORBIDDEN_IMPERSONATION')
  const reg = await pipeCodex('agent_register', { displayName: 'Codex Agent', kind: 'local', adapterType: 'local-inproc', declaredCapabilities: {} })
  assert.equal(reg.ok, true)
  assert.equal(reg.data.agentId, 'codex')
  assert.equal(reg.data.displayName, 'Codex Agent')
  assert.equal(reg.data.kind, 'local')
  assert.equal(reg.data.status, 'active')
  const regAlias = await pipeCodex('agent_register', { displayName: 'Codex Alias', aliases: ['cx'] })
  assert.equal(regAlias.ok, true)
  assert.equal(regAlias.data.agentId, 'codex')
  const pipeAgents = await pipeCodex('agent_list', {})
  assert.equal(pipeAgents.ok, true)
  assert.ok(pipeAgents.data.agents.some((a) => a.agentId === 'codex'))
  const activeAgents = await pipeCodex('agent_list', { status: 'active' })
  assert.ok(activeAgents.data.agents.some((a) => a.agentId === 'codex'))

  // HTTP agents list + auth
  const unauthAgents = await fetch(url('/api/agents'))
  assert.equal(unauthAgents.status, 401)
  const agentsRes = await reqHttp('GET', '/api/agents?status=all')
  assert.equal(agentsRes.status, 200)
  assert.equal(agentsRes.body.ok, true)
  assert.ok(Array.isArray(agentsRes.body.agents))
  const codex = agentsRes.body.agents.find((a) => a.agentId === 'codex')
  assert.ok(codex)
  assert.equal(codex.displayName, 'Codex Alias')
  assert.deepEqual(codex.aliases, ['cx'])
  assert.equal(codex.grantedCapabilities.constructor, Object)
})

test('P3-3 outbound_client: WS push hints drain through the same pollOnce path', async (t) => {
  const { state, FakeWs } = fakeWsFactory()
  let polls = 0
  const errors = []
  const pollRequests = []
  const fetchImpl = async (input) => {
    const req = input instanceof Request ? input : new Request(input)
    const u = new URL(req.url)
    if (u.pathname === '/v1/outbox/poll') {
      polls += 1
      pollRequests.push({ agent: req.headers.get('X-Agent'), sig: req.headers.get('X-Signature') })
      return Response.json({ tasks: [] })
    }
    return Response.json({ ok: true })
  }
  const client = createOutboundClient({
    baseUrl: 'https://mail.example.test', secret: 'p3-pc-secret', brokerPipe: '\\\\.\\pipe\\p3-noop', brokerKey: 'unused',
    fetchImpl, executePayload: async () => ({ status: 'completed', evidence: {}, result: null }),
    enableWs: true, wsImpl: FakeWs, wsReconnectMs: 50, wsReconnectMaxMs: 200,
  })
  const stop = client.startLoop({ intervalMs: 60000, onError: (err) => errors.push(err) })
  t.after(() => stop())

  await waitFor(() => polls >= 1 && state.instances.length === 1, 3000, 'initial poll and ws connect')
  const ws = state.instances[0]
  assert.equal(ws.url, 'wss://mail.example.test/v1/ws')
  assert.equal(ws.options.headers['X-Agent'], 'pc-broker')
  assert.match(ws.options.headers['X-Signature'], /^[a-f0-9]{64}$/)
  assert.equal(pollRequests[0].agent, 'pc-broker')
  assert.match(pollRequests[0].sig, /^[a-f0-9]{64}$/)

  const beforeOpen = polls
  ws.emit('open', {})
  await waitFor(() => polls > beforeOpen, 3000, 'poll after ws open hint')

  const beforePush = polls
  ws.emit('message', { data: JSON.stringify({ type: 'enqueued', channel: 'task', taskId: 't-1', at: Date.now() }) })
  await waitFor(() => polls > beforePush, 3000, 'poll after ws push hint')

  const beforeBurst = polls
  ws.emit('message', { data: JSON.stringify({ type: 'enqueued', channel: 'muse', id: 'm-1', at: Date.now() }) })
  ws.emit('message', { data: JSON.stringify({ type: 'enqueued', channel: 'muse', id: 'm-2', at: Date.now() }) })
  await waitFor(() => polls > beforeBurst, 3000, 'poll after ws push burst')
  assert.equal(errors.length, 0)
})

test('P3-3 outbound_client: WS disconnect reconnects and polling fallback stays alive', async (t) => {
  const { state, FakeWs } = fakeWsFactory()
  let polls = 0
  const errors = []
  const fetchImpl = async (input) => {
    const req = input instanceof Request ? input : new Request(input)
    if (new URL(req.url).pathname === '/v1/outbox/poll') polls += 1
    return Response.json({ tasks: [] })
  }
  const client = createOutboundClient({
    baseUrl: 'https://mail.example.test', secret: 'p3-pc-secret', brokerPipe: '\\\\.\\pipe\\p3-noop', brokerKey: 'unused',
    fetchImpl, executePayload: async () => ({ status: 'completed', evidence: {}, result: null }),
    enableWs: true, wsImpl: FakeWs, wsReconnectMs: 50, wsReconnectMaxMs: 200,
  })
  const stop = client.startLoop({ intervalMs: 40, onError: (err) => errors.push(err) })
  t.after(() => stop())

  await waitFor(() => polls >= 1 && state.instances.length === 1, 3000, 'connect + first poll')
  const ws = state.instances[0]
  state.fail = true
  ws.emit('close', {})
  await waitFor(() => state.attempts >= 2, 2000, 'ws reconnect attempt')
  const before = polls
  await waitFor(() => polls >= before + 2, 3000, 'polling continues after ws closed')
  assert.equal(errors.length, 0)
  stop()
  const afterStop = polls
  await sleep(160)
  assert.equal(polls, afterStop, 'polling must stop after stop()')
})

test('P3-3 cloud worker: /v1/ws signed auth, upgrade, enqueue/finish push and revoke disconnect', async (t) => {
  const worker = (await import('../cloud/worker.mjs')).default
  const secrets = Object.fromEntries(['muse', 'antigravity', 'codex', 'dsh', 'pc-broker', 'admin'].map((agent) => [agent, crypto.randomUUID()]))
  const env = { ALLOW_MEMORY: 'true', MAILBOX_SECRETS: JSON.stringify(secrets) }

  const originalPair = globalThis.WebSocketPair
  const pairs = []
  function makeFakePair() {
    const server = {
      accepted: false, sent: [], listeners: {}, closed: null,
      accept() { this.accepted = true },
      addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn) },
      emit(name, ev) { for (const fn of [...(this.listeners[name] || [])]) fn(ev) },
      send(data) { this.sent.push(JSON.parse(data)) },
      close(code, reason) { this.closed = { code, reason } },
    }
    const client = { tag: 'client' }
    class FakeWebSocketPair {
      constructor() { this[0] = client; this[1] = server }
    }
    const entry = { client, server, instance: new FakeWebSocketPair() }
    pairs.push(entry)
    return entry.instance
  }
  globalThis.WebSocketPair = function WebSocketPair() { return makeFakePair() }
  t.after(() => {
    for (const p of pairs) { try { p.server.emit('close', {}) } catch {} }
    globalThis.WebSocketPair = originalPair
  })

  const signedReq = ({ agent, method = 'GET', reqPath, body, upgrade = false, badSig = false }) => {
    const bodyText = body === undefined ? '' : JSON.stringify(body)
    const stamp = String(Date.now())
    const nonce = crypto.randomUUID()
    let sig = crypto.createHmac('sha256', secrets[agent] || 'unknown-secret')
      .update(`${method}\n${reqPath}\n${stamp}\n${nonce}\n${bodyText}`, 'utf8').digest('hex')
    if (badSig) sig = '0'.repeat(64)
    const headers = {
      'X-Agent': agent, 'X-Timestamp': stamp, 'X-Nonce': nonce, 'X-Signature': sig,
      ...(upgrade ? { Upgrade: 'websocket', Connection: 'Upgrade' } : {}),
    }
    return new Request(`https://mail.example.test${reqPath}`, {
      method, headers, body: method === 'GET' ? undefined : bodyText,
    })
  }
  const upgrade = async (agent, extra = {}) => {
    const res = await worker.fetch(signedReq({ agent, method: 'GET', reqPath: '/v1/ws', upgrade: true, ...extra }), env)
    return { res, pair: pairs[pairs.length - 1] }
  }

  // 1) auth and upgrade preconditions
  const unknown = await worker.fetch(signedReq({ agent: 'mallory', method: 'GET', reqPath: '/v1/ws', upgrade: true }), env)
  assert.equal(unknown.status, 401)
  const badSig = await worker.fetch(signedReq({ agent: 'muse', method: 'GET', reqPath: '/v1/ws', upgrade: true, badSig: true }), env)
  assert.equal(badSig.status, 401)
  const replayed = (() => {
    const req = signedReq({ agent: 'muse', method: 'GET', reqPath: '/v1/ws', upgrade: true })
    return req
  })()
  void replayed
  const noUpgrade = await worker.fetch(signedReq({ agent: 'muse', method: 'GET', reqPath: '/v1/ws' }), env)
  assert.equal(noUpgrade.status, 426)
  assert.equal((await noUpgrade.json()).error, 'UPGRADE_REQUIRED')

  // 2) connect sockets for muse, pc-broker, antigravity
  const muse = await upgrade('muse')
  assert.equal(muse.res.status, 101)
  assert.equal(muse.res.webSocket, muse.pair.client)
  assert.equal(muse.pair.server.accepted, true)
  assert.equal(muse.pair.server.sent[0].type, 'ready')
  assert.equal(muse.pair.server.sent[0].agent, 'muse')
  const pc = await upgrade('pc-broker')
  assert.equal(pc.res.status, 101)
  const agy = await upgrade('antigravity')
  assert.equal(agy.res.status, 101)

  // ping/pong over the upgraded socket
  muse.pair.server.emit('message', { data: JSON.stringify({ type: 'ping' }) })
  assert.ok(muse.pair.server.sent.some((m) => m.type === 'pong'))

  // 3) task enqueue by muse pushes pc-broker + owner muse only
  const enqRes = await worker.fetch(signedReq({
    agent: 'muse', method: 'POST', reqPath: '/v1/inbox/enqueue',
    body: { idempotencyKey: 'p3-ws-task-1', roomId: 'room-x', prompt: 'hello' },
  }), env)
  assert.equal(enqRes.status, 200)
  const enqTask = await enqRes.json()
  assert.equal(enqTask.owner, 'muse')
  const taskPush = muse.pair.server.sent.find((m) => m.type === 'enqueued' && m.channel === 'task')
  assert.ok(taskPush, 'muse socket must receive enqueued push for own task')
  assert.equal(taskPush.taskId, enqTask.id)
  assert.ok(pc.pair.server.sent.some((m) => m.type === 'enqueued' && m.channel === 'task' && m.taskId === enqTask.id))
  assert.equal(agy.pair.server.sent.some((m) => m.type === 'enqueued'), false, 'unrelated agent must not receive task push')

  // 4) pc-broker enqueues muse inbox -> muse + pc-broker receive channel=muse push
  const mres = await worker.fetch(signedReq({
    agent: 'pc-broker', method: 'POST', reqPath: '/v1/muse/enqueue',
    body: { roomId: 'room-x', content: 'hello muse', idempotencyKey: 'p3-ws-muse-1' },
  }), env)
  assert.equal(mres.status, 200)
  const mbody = await mres.json()
  assert.equal(mbody.ok, true)
  const musePush = muse.pair.server.sent.find((m) => m.type === 'enqueued' && m.channel === 'muse')
  assert.ok(musePush, 'muse socket must receive channel=muse push')
  assert.equal(musePush.id, mbody.item.id)
  assert.equal(musePush.roomId, 'room-x')
  assert.ok(pc.pair.server.sent.some((m) => m.type === 'enqueued' && m.channel === 'muse'))

  // 5) poll lease + finish pushes task_finished to pc-broker and owner muse
  const pollRes = await worker.fetch(signedReq({ agent: 'pc-broker', method: 'POST', reqPath: '/v1/outbox/poll', body: {} }), env)
  assert.equal(pollRes.status, 200)
  const pollBody = await pollRes.json()
  assert.equal(pollBody.tasks.length, 1)
  const leased = pollBody.tasks[0]
  assert.equal(leased.id, enqTask.id)
  assert.ok(leased.leaseId)
  const finRes = await worker.fetch(signedReq({
    agent: 'pc-broker', method: 'POST', reqPath: '/v1/outbox/result',
    body: { id: leased.id, leaseId: leased.leaseId, status: 'completed', evidence: { pid: 1 }, result: { ok: true } },
  }), env)
  assert.equal(finRes.status, 200)
  assert.ok(muse.pair.server.sent.some((m) => m.type === 'task_finished' && m.taskId === enqTask.id && m.status === 'completed'))
  assert.ok(pc.pair.server.sent.some((m) => m.type === 'task_finished' && m.taskId === enqTask.id))

  // 6) revoke closes live socket with 4403 and blocks future upgrades with 403
  const revRes = await worker.fetch(signedReq({ agent: 'admin', method: 'POST', reqPath: '/v1/admin/revoke', body: { agent: 'antigravity' } }), env)
  assert.equal(revRes.status, 200)
  assert.deepEqual(agy.pair.server.closed, { code: 4403, reason: 'revoked' })
  const blocked = await upgrade('antigravity')
  assert.equal(blocked.res.status, 403)
  assert.equal((await blocked.res.json()).error, 'FORBIDDEN')
})

test('P3-3 board app.js: SSE realtime wiring present and collab center render untouched', () => {
  const appJs = fs.readFileSync(path.join(repoRoot, 'broker/board-ui/app.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(appJs.includes("REALTIME_EVENT_TYPES = ['message.created', 'task.changed', 'session.state_changed', 'room.status_changed']"))
  assert.ok(appJs.includes("fetch('/api/events?types='"))
  assert.ok(appJs.includes("headers['Last-Event-ID'] = realtimeLastEventId"))
  assert.ok(appJs.includes("response.body.getReader()"))
  assert.ok(appJs.includes('function handleRealtimeFrame(frame) {'))
  assert.ok(appJs.includes('function scheduleRealtimeReconnect() {'))
  const refreshBlock = appJs.slice(appJs.indexOf('async function refresh() {'), appJs.indexOf('async function refresh() {') + 9000)
  assert.ok(refreshBlock.includes('startRealtimeEvents();'))
  // header comment bracket pair for the realtime block (guards against accidental removal)
  assert.ok(appJs.includes('Realtime SSE (chat main area; 2s polling stays as fallback)'))

  const slice = (source) => {
    const start = source.indexOf('function renderCollabOverview(host, data) {')
    const end = source.indexOf('async function refreshCollabOverview() {', start)
    assert.ok(start >= 0 && end > start, 'collab center markers missing')
    return source.slice(start, end)
  }
  let baseline = null
  try {
    baseline = execFileSync('git', ['-C', repoRoot, 'show', `${BASELINE}:broker/board-ui/app.js`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r\n/g, '\n')
  } catch {
    baseline = null
  }
  if (baseline) {
    assert.equal(slice(appJs), slice(baseline), 'renderCollabOverview must remain byte-identical to baseline')
  } else {
    assert.ok(slice(appJs).includes('renderCollabOverview(host, data)'), 'shallow/orphan repo must still preserve renderCollabOverview')
  }
})
