import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { startBrokerServer } from '../broker/server.mjs'
import { callBroker } from '../broker/client.mjs'
import { createOutboundClient } from '../cloud/outbound_client.mjs'
import {
  DEFAULT_AGENT_HEARTBEAT_MS, DEFAULT_PIPE_HEARTBEAT_MS, DEFAULT_CLOUD_HEARTBEAT_MS,
  isAgentTransportFailure,
} from '../broker/scheduler.mjs'

const proof = { pid: process.pid, timestamp: 1 }
const result = { resultText: 'ok', evidence: proof }
const quietDiag = { error() {}, warn() {}, info() {} }
const localAgents = ['antigravity', 'codex', 'dsh']

async function until(predicate, label = 'condition') {
  for (let i = 0; i < 400; i++) {
    if (await predicate()) return
    await delay(5)
  }
  assert.fail(`timed out waiting for ${label}`)
}

const heartbeatsOf = (store) => store.all("SELECT agent,last_heartbeat_at FROM agent_capabilities WHERE adapter_pipe='local-inproc'")
const modelOf = (center, name, now) => center.getOverview({ now }).agents.find((a) => a.agent === name)
const taskInput = (roomId, targetAgent = 'codex') => ({ roomId, sender: 'keith', targetAgent, prompt: 'heartbeat probe', mode: 'parallel' })

test('heartbeat defaults are below the 120s stale window and transport errors exclude business failures', () => {
  assert.equal(DEFAULT_AGENT_HEARTBEAT_MS, 45000)
  assert.equal(DEFAULT_PIPE_HEARTBEAT_MS, 15000)
  assert.equal(DEFAULT_CLOUD_HEARTBEAT_MS, 45000)
  assert.ok(DEFAULT_AGENT_HEARTBEAT_MS * 2 < 120000)
  assert.ok(DEFAULT_CLOUD_HEARTBEAT_MS * 2 < 120000)
  for (const error of [
    Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('desktop retry'), { code: 'DSH_DESKTOP_RETRYABLE' }),
    Object.assign(new Error('desktop offline'), { code: 'DSH_DESKTOP_UNAVAILABLE' }),
    new Error('socket hang up'),
    new Error('request failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
    { code: 'WRAPPER', error: new Error('agent unreachable') },
    'adapter offline',
  ]) assert.equal(isAgentTransportFailure(error), true, String(error?.message || error?.code || error))
  for (const error of [
    new Error('adapter failed'),
    Object.assign(new Error('validation rejected'), { code: 'VALIDATION_ERROR' }),
    Object.assign(new Error('desktop rejected'), { code: 'DSH_DESKTOP_REJECTED' }),
    Object.assign(new Error('job timeout'), { code: 'TIMEOUT' }),
    null, undefined,
  ]) assert.equal(isAgentTransportFailure(error), false)
})

test('local dispatcher renews all three inproc heartbeats periodically without a revision bump on every scan', async (t) => {
  let now = Date.now() + 250000
  const store = createStore(':memory:')
  const router = createRouter(store)
  const dispatcher = createLocalDispatcher({
    store, router, adapters: {},
    schedulerOptions: { now: () => now, heartbeatIntervalMs: 20, scanMs: 5, leaseMs: 60000 },
  })
  const center = createCollabCenter({ store })
  t.after(async () => { await dispatcher.scheduler.stop(); store.close() })
  dispatcher.scheduler.start()
  await until(() => heartbeatsOf(store).length === 3 && heartbeatsOf(store).every((row) => row.last_heartbeat_at === now), 'initial local renewal')
  for (const name of localAgents) {
    const agent = modelOf(center, name, now)
    assert.equal(agent.registered, true)
    assert.equal(agent.heartbeatStale, false)
    assert.equal(agent.agentStatus, 'idle')
    assert.equal(agent.heartbeatAt, now)
  }

  const renewedRevision = store.revision()
  // With no new wall-clock second, many scans and timer ticks perform no store writes.
  await delay(90)
  assert.equal(store.revision(), renewedRevision)
  assert.ok(heartbeatsOf(store).every((row) => row.last_heartbeat_at === now))

  // A fresh clock value is written once by renewal, still far below the stale threshold.
  now += 30000
  await until(() => heartbeatsOf(store).every((row) => row.last_heartbeat_at === now), 'second local renewal')
  assert.ok(store.revision() > renewedRevision)
  for (const name of localAgents) assert.equal(modelOf(center, name, now).agentStatus, 'idle')
  await dispatcher.scheduler.stop()
})

test('successful task completion refreshes immediately; business failure does not degrade renewal', async (t) => {
  let now = Date.now() + 100000, failBusiness = false
  const store = createStore(':memory:')
  const router = createRouter(store)
  const dispatcher = createLocalDispatcher({
    store, router,
    adapters: { codex: async () => { if (failBusiness) throw new Error('invalid task payload'); return result } },
    schedulerOptions: { now: () => now, heartbeatIntervalMs: 0, scanMs: 60000, leaseMs: 60000 },
  })
  const center = createCollabCenter({ store })
  t.after(async () => { await dispatcher.scheduler.stop(); store.close() })
  dispatcher.scheduler.start()
  const initial = store.get("SELECT last_heartbeat_at FROM agent_capabilities WHERE agent='codex'").last_heartbeat_at
  now += 15000
  const doneId = router.dispatchTask(taskInput('hb-complete')).taskId
  await until(() => store.getTask(doneId).exec_status === 'completed', 'completed task')
  assert.equal(store.get("SELECT last_heartbeat_at FROM agent_capabilities WHERE agent='codex'").last_heartbeat_at, now)
  assert.ok(now > initial)
  assert.equal(modelOf(center, 'codex', now).agentStatus, 'idle')
  assert.equal(modelOf(center, 'codex', now).heartbeatStale, false)

  failBusiness = true
  now += 5000
  const failedId = router.dispatchTask(taskInput('hb-business-error')).taskId
  await until(() => store.getTask(failedId).exec_status === 'failed', 'failed business task')
  assert.equal(dispatcher.scheduler.heartbeats.isDegraded('codex'), false)
})

test('transport failure pauses only that agent auto-renewal until a successful task resumes it', async (t) => {
  let now = Date.now() + 100000, transportDown = true
  const store = createStore(':memory:')
  const router = createRouter(store)
  const dispatcher = createLocalDispatcher({
    store, router,
    adapters: { codex: async () => {
      if (transportDown) throw Object.assign(new Error('sidecar unavailable'), { code: 'DSH_DESKTOP_UNAVAILABLE' })
      return result
    } },
    schedulerOptions: { now: () => now, heartbeatIntervalMs: 15, scanMs: 5, leaseMs: 60000 },
  })
  const center = createCollabCenter({ store })
  t.after(async () => { await dispatcher.scheduler.stop(); store.close() })
  dispatcher.scheduler.start()
  await until(() => heartbeatsOf(store).every((row) => row.last_heartbeat_at === now), 'initial renewal')
  const failedId = router.dispatchTask(taskInput('hb-transport')).taskId
  await until(() => store.getTask(failedId).exec_status === 'failed' && dispatcher.scheduler.heartbeats.isDegraded('codex'), 'degraded codex')
  const pausedAt = store.get("SELECT last_heartbeat_at FROM agent_capabilities WHERE agent='codex'").last_heartbeat_at

  now += 130000
  await until(() => store.get("SELECT last_heartbeat_at FROM agent_capabilities WHERE agent='antigravity'").last_heartbeat_at === now, 'healthy agent renewal')
  await delay(80)
  assert.equal(store.get("SELECT last_heartbeat_at FROM agent_capabilities WHERE agent='codex'").last_heartbeat_at, pausedAt)
  assert.equal(modelOf(center, 'codex', now).agentStatus, 'offline')
  assert.equal(modelOf(center, 'codex', now).heartbeatStale, true)
  assert.equal(modelOf(center, 'antigravity', now).agentStatus, 'idle')

  transportDown = false
  now += 5000
  const recoveredId = router.dispatchTask(taskInput('hb-recovered')).taskId
  await until(() => store.getTask(recoveredId).exec_status === 'completed', 'recovered task')
  assert.equal(dispatcher.scheduler.heartbeats.isDegraded('codex'), false)
  assert.equal(store.get("SELECT last_heartbeat_at FROM agent_capabilities WHERE agent='codex'").last_heartbeat_at, now)
  assert.equal(modelOf(center, 'codex', now).agentStatus, 'idle')
  assert.equal(modelOf(center, 'codex', now).heartbeatStale, false)
})

test('authenticated member Pipe calls refresh only that heartbeat with a 15s throttle and clear degraded state', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-pipe-'))
  const pipePath = process.platform === 'win32' ? String.raw`\\.\pipe\LOCAL\hb-${randomUUID()}` : path.join(baseDir, 'hb.sock')
  let now = Date.now() + 20000
  const srv = await startBrokerServer({
    baseDir, pipePath, enableBoard: false, autoDispatch: false, diagLog: quietDiag,
    heartbeatNow: () => now, pipeHeartbeatMs: 15000,
  })
  t.after(async () => { try { await srv.close() } catch {}; try { fs.rmSync(baseDir, { recursive: true, force: true }) } catch {} })
  const row = () => srv.store.get("SELECT adapter_pipe,last_heartbeat_at FROM agent_capabilities WHERE agent='dsh'")
  const initial = row().last_heartbeat_at
  const bad = await callBroker({ pipePath, auth: 'not-the-key', agent: 'dsh', action: 'health' })
  assert.equal(bad.ok, false)
  assert.equal(row().last_heartbeat_at, initial)

  const first = await callBroker({ pipePath, keyPath: srv.keyPath, agent: 'dsh', action: 'health' })
  assert.equal(first.ok, true)
  assert.equal(row().last_heartbeat_at, now)
  assert.equal(row().adapter_pipe, 'local-inproc')

  assert.equal(srv.dispatcher.scheduler.heartbeats.recordFailure('dsh', Object.assign(new Error('offline'), { code: 'ECONNRESET' })), true)
  assert.equal(srv.dispatcher.scheduler.heartbeats.isDegraded('dsh'), true)
  now += 10000
  const throttled = await callBroker({ pipePath, keyPath: srv.keyPath, agent: 'dsh', action: 'health' })
  assert.equal(throttled.ok, true)
  assert.equal(row().last_heartbeat_at, now - 10000, '10s Pipe must not rewrite heartbeat')
  assert.equal(srv.dispatcher.scheduler.heartbeats.isDegraded('dsh'), false, 'valid Pipe resumes automatic renewal')

  now += 5000
  const refreshed = await callBroker({ pipePath, keyPath: srv.keyPath, agent: 'dsh', action: 'health' })
  assert.equal(refreshed.ok, true)
  assert.equal(row().last_heartbeat_at, now, '15s elapsed allows another Pipe refresh')

  await callBroker({ pipePath, keyPath: srv.keyPath, agent: 'not-a-member', action: 'health' })
  assert.equal(srv.store.get("SELECT 1 FROM agent_capabilities WHERE agent='not-a-member'"), undefined)
})

test('outbound startLoop invokes onPollSuccess only after successful polls and survives callback errors', async () => {
  let calls = 0
  const client = createOutboundClient({
    baseUrl: 'https://mailbox.invalid', secret: 'offline-test',
    fetchImpl: async () => {
      calls++
      if (calls === 1) return new Response('mailbox down', { status: 503 })
      return Response.json({ tasks: [] })
    },
  })
  const errors = [], successes = []
  let stop
  await new Promise((resolve) => {
    stop = client.startLoop({
      intervalMs: 8,
      onError: (err) => errors.push(err),
      onPollSuccess: (processed) => {
        successes.push(processed)
        if (successes.length === 1) { stop(); resolve() }
      },
    })
  })
  assert.equal(successes.length, 1)
  assert.deepEqual(successes[0], [])
  assert.ok(errors.some((err) => /Mailbox poll HTTP 503/.test(err.message)))

  let pollCount = 0, afterError = 0
  const client2 = createOutboundClient({
    baseUrl: 'https://mailbox.invalid', secret: 'offline-test',
    fetchImpl: async () => { pollCount++; return Response.json({ tasks: [] }) },
  })
  let stop2
  await new Promise((resolve) => {
    stop2 = client2.startLoop({
      intervalMs: 5,
      onError: (err) => { if (/presence callback failed/.test(err.message)) afterError++; else throw err },
      onPollSuccess: async () => { if (afterError === 0) throw new Error('presence callback failed'); stop2(); resolve() },
    })
  })
  assert.ok(pollCount >= 2)
  assert.ok(afterError >= 1)
})

test('fake cloud mailbox: successful poll and submit register Muse; failed polls retain stale heartbeat and Muse ages offline', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-cloud-'))
  fs.mkdirSync(path.join(baseDir, 'cloud'), { recursive: true })
  fs.mkdirSync(path.join(baseDir, 'secrets'), { recursive: true })
  fs.writeFileSync(path.join(baseDir, 'cloud', 'config.json'), JSON.stringify({ mailboxUrl: 'https://mailbox.invalid', pollIntervalMs: 10 }))
  fs.writeFileSync(path.join(baseDir, 'secrets', 'cloud-secrets.json'), JSON.stringify({ secrets: { 'pc-broker': 'offline-fake-secret' } }))
  const pipePath = process.platform === 'win32' ? String.raw`\\.\pipe\LOCAL\hb-cloud-${randomUUID()}` : path.join(baseDir, 'cloud.sock')
  let now = Date.now(), failing = false, failures = 0
  const queued = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url
    if (url === 'https://mailbox.invalid/v1/outbox/poll') {
      if (failing) { failures++; return new Response('mailbox unavailable', { status: 503 }) }
      return Response.json({ tasks: queued.splice(0) })
    }
    if (url === 'https://mailbox.invalid/v1/outbox/result') return Response.json({ ok: true, status: 'accepted' })
    throw new Error(`unexpected fake mailbox request ${url}`)
  }
  let srv
  try {
    srv = await startBrokerServer({
      baseDir, pipePath, enableBoard: false, autoDispatch: false, diagLog: quietDiag,
      heartbeatNow: () => now, cloudHeartbeatMs: 45000,
    })
    const store = srv.store, center = createCollabCenter({ store })
    const muse = () => store.get("SELECT adapter_pipe,capabilities_json,last_heartbeat_at FROM agent_capabilities WHERE agent='muse'")
    await until(() => Boolean(muse()), 'Muse heartbeat from poll success')
    assert.equal(muse().adapter_pipe, 'cloud-mailbox')
    assert.deepEqual(JSON.parse(muse().capabilities_json), { cloud: true })
    assert.equal(muse().last_heartbeat_at, now)
    let status = modelOf(center, 'muse', now)
    assert.equal(status.registered, true)
    assert.equal(status.heartbeatStale, false)
    assert.equal(status.agentStatus, 'idle')

    // Force the next successful poll to be throttled: only the successful submitCloud hook can recreate this fresh row.
    store.run("DELETE FROM agent_capabilities WHERE agent='muse'")
    const submitAt = now + 1000
    now = submitAt
    queued.push({ id: 'cloud-hb-submit', owner: 'muse', payload: { roomId: 'cloud-hb-room', prompt: 'heartbeat probe', msgType: 'notify' } })
    await until(() => Boolean(muse()), 'Muse heartbeat from submitCloud')
    assert.equal(muse().last_heartbeat_at, submitAt)
    assert.equal(muse().adapter_pipe, 'cloud-mailbox')

    now += 50000
    await until(() => muse().last_heartbeat_at === now, 'Muse heartbeat from a later successful poll')
    assert.equal(modelOf(center, 'muse', now).heartbeatStale, false)

    failing = true
    const failedFrom = failures
    now += 60000
    await until(() => failures >= failedFrom + 2, 'failed mailbox polls')
    const frozenAt = muse().last_heartbeat_at
    assert.equal(frozenAt, now - 60000, 'failed polls must not refresh the heartbeat')
    assert.equal(modelOf(center, 'muse', now).heartbeatStale, false, 'still inside 120s window')
    now += 61000
    await until(() => failures >= failedFrom + 4, 'more failed mailbox polls')
    assert.equal(muse().last_heartbeat_at, frozenAt, 'heartbeat remains frozen under continued failure')
    status = modelOf(center, 'muse', now)
    assert.equal(status.registered, true)
    assert.equal(status.heartbeatStale, true)
    assert.equal(status.agentStatus, 'offline')

    failing = false
    now += 5000
    await until(() => muse().last_heartbeat_at === now, 'Muse recovery after successful poll')
    status = modelOf(center, 'muse', now)
    assert.equal(status.agentStatus, 'idle')
    assert.equal(status.heartbeatStale, false)
  } finally {
    try { if (srv) await srv.close() } finally {
      globalThis.fetch = realFetch
      try { fs.rmSync(baseDir, { recursive: true, force: true }) } catch {}
    }
  }
})

test('cloudPushMuse refreshes Muse only after HTTP 2xx and an ok acknowledgement', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-push-'))
  const pipePath = process.platform === 'win32' ? String.raw`\\.\pipe\LOCAL\hb-push-${randomUUID()}` : path.join(baseDir, 'push.sock')
  let now = Date.now() + 100000, acknowledge = false
  const pushes = []
  const srv = await startBrokerServer({
    baseDir, pipePath, enableBoard: false, autoDispatch: false, diagLog: quietDiag,
    heartbeatNow: () => now,
    pushMuse: async (body) => { pushes.push(body); return Response.json(acknowledge ? { ok: true } : { ok: false, error: 'rejected' }) },
  })
  t.after(async () => { try { await srv.close() } catch {}; try { fs.rmSync(baseDir, { recursive: true, force: true }) } catch {} })
  const store = srv.store
  const muse = () => store.get("SELECT adapter_pipe,last_heartbeat_at FROM agent_capabilities WHERE agent='muse'")
  srv.taskService.submit('room_post', { roomId: 'hb-push-room', sender: 'keith', content: '@muse first', mentions: ['muse'] }, { actor: 'keith', override: true })
  await until(() => pushes.length >= 1, 'first Muse push')
  await delay(25)
  assert.equal(muse(), undefined, 'rejected ack must not register Muse')
  assert.equal(store.get("SELECT attempts FROM outbox WHERE kind='muse'").attempts, 1)
  store.run("UPDATE outbox SET next_attempt_at=? WHERE status='pending'", Date.now() + 600000)

  acknowledge = true
  now += 100000
  srv.taskService.submit('room_post', { roomId: 'hb-push-room', sender: 'keith', content: '@muse second', mentions: ['muse'] }, { actor: 'keith', override: true })
  await until(() => pushes.length >= 2 && Boolean(muse()), 'successful Muse push')
  assert.equal(muse().adapter_pipe, 'cloud-mailbox')
  assert.equal(muse().last_heartbeat_at, now)
  await until(() => store.get("SELECT count(*) AS n FROM outbox WHERE kind='muse' AND status='sent'").n === 1, 'outbox ack sent')
})
