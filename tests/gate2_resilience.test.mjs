import {adminToken} from './identity_fixture.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createMailboxApp, memoryStorage } from '../cloud/mailbox_core.mjs';
import { signedFetch, createOutboundClient } from '../cloud/outbound_client.mjs';
import { startBrokerServer } from './identity_fixture.mjs';
import { callBroker } from '../broker/client.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { executeDshTask, fetchDshDesktopModels, DEFAULT_DSH_MODELS } from '../adapters/dsh/adapter.mjs';
import { createDesktopBridge } from '../plugins/dsh-agent-room/index.js';

const SECRETS = {
  admin: 'sec-admin-' + 'a'.repeat(32),
  muse: 'sec-muse-' + 'b'.repeat(32),
  dsh: 'sec-dsh-' + 'c'.repeat(32),
  'pc-broker': 'sec-pc-' + 'd'.repeat(32),
};

test('Gate 2 Resilience (T2-01/02/03): outbound pull, independent revocation, offline dedup, crash reconcile', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-gate2-'));
  const pipePath = `\\\\.\\pipe\\LOCAL\\keith-gate2-${crypto.randomBytes(6).toString('hex')}`;
  const dbPath = path.join(tmpDir, 'data', 'broker.db');
  const mailbox = createMailboxApp(memoryStorage(), { secrets: SECRETS });
  const baseUrl = 'https://mailbox.local';

  // T2-01: Revoke dsh only -> dsh gets 403, muse & pc-broker still work
  const rev = await signedFetch({
    baseUrl,
    method: 'POST',
    path: '/v1/admin/revoke',
    body: { agent: 'dsh' },
    agent: 'admin',
    secret: SECRETS.admin,
    fetchImpl: mailbox.fetch,
  });
  assert.equal(rev.status, 200);

  const dshBlocked = await signedFetch({
    baseUrl,
    method: 'POST',
    path: '/v1/inbox/enqueue',
    body: { idempotencyKey: 'k-dsh', prompt: 'should fail' },
    agent: 'dsh',
    secret: SECRETS.dsh,
    fetchImpl: mailbox.fetch,
  });
  assert.equal(dshBlocked.status, 403);

  // T2-02: Muse enqueues while PC Broker is offline; PC Broker later boots, pulls once, local Broker dispatches once
  const enq1 = await signedFetch({
    baseUrl,
    method: 'POST',
    path: '/v1/inbox/enqueue',
    body: { idempotencyKey: 'muse-offline-1', roomId: 'cloud-room', targetAgent: 'antigravity', prompt: '离线派活测试' },
    agent: 'muse',
    secret: SECRETS.muse,
    fetchImpl: mailbox.fetch,
  });
  assert.equal(enq1.status, 200);
  const queuedTask = await enq1.json();

  // Duplicate enqueue while offline returns exact same task ID
  const enq2 = await signedFetch({
    baseUrl,
    method: 'POST',
    path: '/v1/inbox/enqueue',
    body: { idempotencyKey: 'muse-offline-1', roomId: 'cloud-room', targetAgent: 'antigravity', prompt: '离线派活测试' },
    agent: 'muse',
    secret: SECRETS.muse,
    fetchImpl: mailbox.fetch,
  });
  assert.equal((await enq2.json()).id, queuedTask.id);

  // Boot local Broker & outbound client
  let srv = await startBrokerServer({ autoDispatch: false, baseDir: tmpDir, pipePath, dbPath });
  try {
    const outbound = createOutboundClient({
      baseUrl,
      secret: SECRETS['pc-broker'],
      brokerPipe: pipePath,
      brokerKey: srv.key,
      fetchImpl: mailbox.fetch,
    });
    const processed = await outbound.pollOnce();
    assert.equal(processed.length, 1);
    assert.equal(processed[0].ackStatus, 200);

    // Muse reads completed task from mailbox
    const check = await signedFetch({
      baseUrl,
      method: 'GET',
      path: `/v1/tasks/${queuedTask.id}`,
      agent: 'muse',
      secret: SECRETS.muse,
      fetchImpl: mailbox.fetch,
    });
    assert.equal(check.status, 200);
    const doneTask = await check.json();
    assert.equal(doneTask.status, 'completed');
    const localTaskId = doneTask.result.taskId;

    // T2-03: Simulate mid-flight running task then Broker crash & restart -> reconciled to unknown, not re-dispatched
    await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'record_event',
      payload: { taskId: localTaskId, eventType: 'running', evidence: { pid: process.pid, timestamp: Date.now() } },
    });
    await srv.close();

    srv = await startBrokerServer({ autoDispatch: false, baseDir: tmpDir, pipePath, dbPath });
    const st = await callBroker({
      pipePath,
      auth: adminToken,
      agent: 'keith',
      action: 'task_status',
      payload: { taskId: localTaskId },
    });
    assert.equal(st.data.task.exec_status, 'unknown');
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('DSH desktop bridge: missing or wrong credentials get 401, valid credentials list registered models', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-dsh-bridge-auth-'));
  const keyPath = path.join(tmpDir, 'broker.key');
  const secret = 'test-only-' + crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(keyPath, secret + '\r\n', 'utf8');
  const llm = {
    listProviders: async () => [
      { id: 'deepseek-official', name: 'DSH' },
      { id: 'qwenwork', name: 'QwenWork' },
      { id: 'workbuddy-global', name: 'WorkBuddy' },
    ],
    listModels: async (provider) => ({
      'deepseek-official': [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }],
      qwenwork: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash · x0.10' }, { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro · x0.20' }],
      'workbuddy-global': [{ id: 'hy4flash-free', name: 'Hy4 flash' }],
    }[provider] || []),
  };
  const bridge = createDesktopBridge({ llm }, { port: 0, keyPath });
  const address = await bridge.start();
  try {
    assert.equal(address.address, '127.0.0.1');
    const base = 'http://127.0.0.1:' + address.port;
    const rejected = [
      ['/health', {}],
      ['/models', {}],
      ['/health', { headers: { Authorization: 'Bearer wrong-' + secret } }],
      ['/models', { headers: { Authorization: 'Basic ' + secret } }],
      ['/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
      ['/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
    ];
    for (const [route, init] of rejected) {
      const res = await fetch(base + route, init);
      assert.equal(res.status, 401, route + ' must reject missing or wrong credentials');
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { ok: false, error: 'unauthorized' });
      assert.equal(text.includes(secret), false);
    }

    const auth = { headers: { Authorization: 'Bearer ' + secret } };
    const health = await fetch(base + '/health', auth);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, mode: 'dsh-desktop', pid: process.pid });

    const catalog = await fetch(base + '/models', auth);
    assert.equal(catalog.status, 200);
    assert.deepEqual(await catalog.json(), {
      ok: true,
      models: [
        { id: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', efforts: [] },
        { id: 'qwenwork/deepseek-flash', provider: 'qwenwork', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash · x0.10', efforts: [] },
        { id: 'qwenwork/deepseek-v4-pro', provider: 'qwenwork', model: 'deepseek-v4-pro', label: 'Deepseek-V4-Pro · x0.20', efforts: [] },
        { id: 'workbuddy-global/hy4flash-free', provider: 'workbuddy-global', model: 'hy4flash-free', label: 'Hy4 flash', efforts: [] },
      ],
    });
  } finally {
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('executeDshTask prefers the desktop bridge; unreachable desktop falls back to headless', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-dsh-adapter-'));
  const keyPath = path.join(tmpDir, 'broker.key');
  const secret = 'test-only-' + crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(keyPath, secret, 'utf8');
  try {
    const desktopRequests = [];
    let statusPolls = 0;
    let spawnCalls = 0;
    const desktopFetch = async (url, init = {}) => {
      const pathname = new URL(String(url)).pathname;
      desktopRequests.push({ pathname, url: String(url), method: init.method, auth: init.headers.Authorization, body: init.body === undefined ? undefined : JSON.parse(init.body) });
      const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (pathname === '/submit') {
        return new Response(JSON.stringify({ ok: true, taskId: 'desktop-task-1', sessionId: 'session-desktop-1', state: 'accepted', acceptedAt: 1798227588000 }), { status: 202, headers: { 'Content-Type': 'application/json' } });
      }
      if (pathname === '/status/desktop-task-1') {
        statusPolls += 1;
        if (statusPolls === 1) return json({ ok: true, taskId: 'desktop-task-1', sessionId: 'session-desktop-1', state: 'accepted', acceptedAt: 1798227588000 });
        if (statusPolls === 2) return json({ ok: true, taskId: 'desktop-task-1', sessionId: 'session-desktop-1', state: 'running', acceptedAt: 1798227588000, startedAt: 1798227588100 });
        return json({
          ok: true, taskId: 'desktop-task-1', sessionId: 'session-desktop-1', state: 'completed', model: 'qwenwork/deepseek-flash',
          acceptedAt: 1798227588000, startedAt: 1798227588100, finishedAt: 1798227588399, resultText: '桥接成功',
          evidence: { pid: 38192, exit_code: 0, raw_event_id: 'dsh-desktop:session-desktop-1:23', timestamp: 1798227588399 },
        });
      }
      if (pathname === '/cancel') throw new Error('a successful desktop task must not be cancelled');
      return json({ ok: false, code: 'TASK_NOT_FOUND' });
    };
    const desktop = await executeDshTask({
      taskId: 'desktop-task-1', sessionId: 'session-desktop-1', model: 'qwenwork/deepseek-flash',
      prompt: '只回复桥接成功', cwd: tmpDir, timeoutMs: 60000, signal: new AbortController().signal,
      desktopFetch, desktopBaseUrl: 'http://127.0.0.1:18867', brokerKeyPath: keyPath, pollMs: 5,
      spawnImpl: () => { spawnCalls += 1; throw new Error('headless must not start when desktop succeeds'); },
    });
    assert.deepEqual(desktop, {
      sessionId: 'session-desktop-1',
      model: 'qwenwork/deepseek-flash',
      resultText: '桥接成功',
      evidence: { pid: 38192, exit_code: 0, raw_event_id: 'dsh-desktop:session-desktop-1:23', timestamp: 1798227588399 },
    });
    assert.equal(spawnCalls, 0);
    assert.equal(desktopRequests[0].url, 'http://127.0.0.1:18867/submit');
    assert.equal(desktopRequests[0].method, 'POST');
    assert.equal(desktopRequests[0].auth, 'Bearer ' + secret);
    assert.deepEqual(desktopRequests[0].body, {
      taskId: 'desktop-task-1', sessionId: 'session-desktop-1', model: 'qwenwork/deepseek-flash',
      prompt: '只回复桥接成功', cwd: tmpDir, timeoutMs: 60000,
    });
    assert.equal(desktopRequests.filter((request) => request.pathname === '/submit').length, 1, 'submit is sent once');
    assert.equal(statusPolls, 3, 'adapter observes accepted -> running -> completed through /status');
    assert.deepEqual(desktopRequests.filter((request) => request.pathname.startsWith('/status/')).map((request) => request.auth), ['Bearer ' + secret, 'Bearer ' + secret, 'Bearer ' + secret]);
    assert.ok(!desktopRequests.some((request) => request.pathname === '/cancel' || request.pathname === '/run'));

    const offlineRequests = [];
    let spawned = null;
    let patchExistedWhileRunning = false;
    let patchText = '';
    const offlineFetch = async (url, init = {}) => {
      offlineRequests.push({ url: String(url), method: init.method });
      throw new TypeError('fetch failed',{cause:{code:'ECONNREFUSED'}});
    };
    const fakeSpawn = (command, args, options) => {
      spawnCalls += 1;
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => { child.killed = true; };
      spawned = { command, args: [...args], options, child };
      const patchAt = args.indexOf('--patch');
      if (patchAt >= 0) {
        patchExistedWhileRunning = fs.existsSync(args[patchAt + 1]);
        if (patchExistedWhileRunning) patchText = fs.readFileSync(args[patchAt + 1], 'utf8');
      }
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ type: 'session', sessionId: 'session-headless-1' }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'final', sessionId: 'session-headless-1', text: '无头兜底成功' }) + '\n');
        child.emit('close', 0, null);
      });
      return child;
    };
    const fallback = await executeDshTask({
      taskId: 'desktop-offline-1', model: 'qwenwork/deepseek-flash', prompt: '只回复无头兜底成功',
      cwd: tmpDir, timeoutMs: 60000, signal: new AbortController().signal,
      desktopFetch: offlineFetch, desktopBaseUrl: 'http://127.0.0.1:18867', brokerKeyPath: keyPath, spawnImpl: fakeSpawn,
    });
    assert.equal(offlineRequests.length, 1);
    assert.equal(offlineRequests[0].url, 'http://127.0.0.1:18867/submit');
    assert.equal(offlineRequests[0].method, 'POST');
    assert.equal(spawnCalls, 1);
    assert.equal(spawned.command, 'cmd.exe');
    assert.deepEqual(spawned.args.slice(0, 4), ['/c', 'dsh', '--profile', 'headless']);
    assert.equal(spawned.args[4], '--patch');
    assert.equal(patchExistedWhileRunning, true, 'headless model patch existed while the child was running');
    assert.match(patchText, /qwenwork/);
    assert.match(patchText, /deepseek-flash/);
    assert.equal(fs.existsSync(spawned.args[5]), false, 'headless model patch is cleaned after exit');
    assert.ok(spawned.args.slice(5).includes('--json'));
    assert.equal(spawned.args.at(-1), '-');
    assert.equal(spawned.options.cwd, tmpDir);
    assert.equal(spawned.options.windowsHide, true);
    assert.equal(fallback.sessionId, 'session-headless-1');
    assert.equal(fallback.model, 'qwenwork/deepseek-flash');
    assert.equal(fallback.resultText, '无头兜底成功');
    assert.equal(fallback.evidence.pid, 4242);
    assert.equal(fallback.evidence.exit_code, 0);
    assert.equal(fallback.evidence.raw_event_id, 'dsh:session-headless-1:final');
    assert.equal(typeof fallback.evidence.timestamp, 'number');

    const defaults = await fetchDshDesktopModels({ fetchImpl: offlineFetch, brokerKeyPath: keyPath, baseUrl: 'http://127.0.0.1:18867' });
    assert.deepEqual(defaults, DEFAULT_DSH_MODELS.map((e) => ({ ...e, efforts: [] })));
    assert.notEqual(defaults, DEFAULT_DSH_MODELS, 'offline defaults must be a copy');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('executeDshTask links AbortSignal to desktop /cancel, confirms cancelled through /status, and never falls back', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-dsh-cancel-'));
  const keyPath = path.join(tmpDir, 'broker.key');
  const secret = 'test-only-' + crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(keyPath, secret, 'utf8');
  let runningSeen;
  let cancelSeen;
  const running = new Promise((resolve) => { runningSeen = resolve; });
  const cancelRequested = new Promise((resolve) => { cancelSeen = resolve; });
  const requests = [];
  let spawnCalls = 0;
  let cancelAccepted = false;
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const fakeFetch = (url, init = {}) => {
    const pathname = new URL(url).pathname;
    requests.push({ pathname, method: init.method, auth: init.headers?.Authorization, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    if (pathname === '/submit') {
      assert.equal(cancelAccepted, false);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, taskId: 'desktop-cancel-1', sessionId: 'session-cancel-1', state: 'accepted', acceptedAt: 100 }), { status: 202, headers: { 'Content-Type': 'application/json' } }));
    }
    if (pathname === '/status/desktop-cancel-1') {
      if (cancelAccepted) return Promise.resolve(json({ ok: true, taskId: 'desktop-cancel-1', sessionId: 'session-cancel-1', state: 'cancelled', acceptedAt: 100, startedAt: 110, finishedAt: 200, cancelRequested: true }));
      runningSeen();
      return Promise.resolve(json({ ok: true, taskId: 'desktop-cancel-1', sessionId: 'session-cancel-1', state: 'running', acceptedAt: 100, startedAt: 110 }));
    }
    if (pathname === '/cancel') {
      cancelAccepted = true;
      cancelSeen();
      return Promise.resolve(json({ ok: true, taskId: 'desktop-cancel-1', state: 'cancel_requested', cancelled: true }));
    }
    return Promise.reject(new Error('unexpected desktop route ' + pathname));
  };
  try {
    const controller = new AbortController();
    const pending = executeDshTask({
      taskId: 'desktop-cancel-1', model: 'qwenwork/deepseek-flash', prompt: '等待取消', cwd: tmpDir, timeoutMs: 60000,
      signal: controller.signal, desktopFetch: fakeFetch, desktopBaseUrl: 'http://127.0.0.1:18867', brokerKeyPath: keyPath,
      pollMs: 5, pollIntervalMs: 5,
      spawnImpl: () => { spawnCalls += 1; throw new Error('cancelled desktop tasks must not fall back'); },
    });
    await running;
    assert.equal(cancelAccepted, false, 'no cancel is sent before the abort signal');
    controller.abort();
    await assert.rejects(pending, /DSH task desktop-cancel-1 cancelled/);
    await cancelRequested;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(spawnCalls, 0);
    assert.equal(requests.filter((request) => request.pathname === '/submit').length, 1);
    const cancel = requests.filter((request) => request.pathname === '/cancel');
    assert.equal(cancel.length, 1, 'adapter must call POST /cancel exactly once on abort');
    assert.equal(cancel[0].method, 'POST');
    assert.equal(cancel[0].auth, 'Bearer ' + secret);
    assert.deepEqual(cancel[0].body, { taskId: 'desktop-cancel-1' });
    assert.ok(requests.some((request) => request.pathname.startsWith('/status/') && request.method !== 'POST'), 'final cancelled state is confirmed by polling /status');
    assert.ok(!requests.some((request) => request.pathname === '/run'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DSH desktop bridge creates and continues one real agent, switches its model, and cancels a running task', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-dsh-bridge-run-'));
  const keyPath = path.join(tmpDir, 'broker.key');
  const secret = 'test-only-' + crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(keyPath, secret, 'utf8');
  const events = [];
  const live = new Map();
  const selections = [];
  const cancels = [];
  const created = [];
  let resolveCalls = 0;
  const sessionId = 'session-native-continue';
  const session = {
    seq: 0,
    snapshotEvents(fromSeq, toSeqExclusive) { return events.filter((event) => event.seq >= fromSeq && event.seq < toSeqExclusive); },
  };
  const agent = {
    id: sessionId, status: 'idle', session, followups: [], release: null,
    model: { async select(selection) { selections.push(selection); agent.selected = selection; } },
    followup(message) {
      agent.status = 'running';
      const prompt = message.content[0].text;
      agent.followups.push({ prompt, source: message.source, role: message.role });
      agent.idle = new Promise((resolve) => { agent.release = resolve; });
      const turn = agent.followups.length;
      if (prompt === '等待取消') {
        // Native running is observed from turn/start; this turn never produces a reply until cancel.
        events.push({ type: 'turn/start', seq: events.length, data: { turn } });
        session.seq = events.length;
        return;
      }
      setTimeout(() => {
        events.push({ type: 'turn/start', seq: events.length, data: { turn } });
        events.push({ type: 'assistant/message', seq: events.length, time: Date.now(), data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: '答复:' + prompt }] } } });
        session.seq = events.length;
        agent.status = 'idle';
        agent.release();
      }, 0);
    },
    async whenIdle() { await agent.idle; },
    async cancel(cause) { cancels.push(cause); agent.status = 'idle'; agent.release(); },
  };
  live.set(sessionId, agent);
  const ctx = {
    agents: { get(id) { return live.get(id); } },
    sessionController: {
      async create({ cwd }) { created.push(cwd); return { sessionId }; },
      async resolveAgent(id) {
        resolveCalls += 1;
        return live.has(id) ? { agent: live.get(id) } : { error: { code: 'session/not-found', message: 'DSH desktop session was not found' } };
      },
    },
    on() { return () => {}; },
  };
  const bridge = createDesktopBridge(ctx, { port: 0, keyPath });
  const address = await bridge.start();
  const base = 'http://127.0.0.1:' + address.port;
  const post = async (route, payload) => {
    const res = await fetch(base + route, { method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return { status: res.status, body: await res.json() };
  };
  const statusOf = async (taskId) => {
    const res = await fetch(base + '/status/' + encodeURIComponent(taskId), { headers: { Authorization: 'Bearer ' + secret } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const waitTerminalState = async (taskId) => {
    let last;
    for (let i = 0; i < 400; i += 1) {
      last = await statusOf(taskId);
      if (['completed', 'failed', 'cancelled', 'unknown'].includes(last.state)) return last;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('task ' + taskId + ' did not reach a terminal state: ' + JSON.stringify(last));
  };
  const submit = async (payload) => {
    const accepted = await post('/submit', payload);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(accepted.body.ok, true);
    assert.equal(accepted.body.taskId, payload.taskId);
    assert.equal(accepted.body.state, 'accepted');
    assert.equal(typeof accepted.body.acceptedAt, 'number');
    assert.equal(accepted.body.startedAt, undefined, 'accepted is recorded before native running');
    return accepted.body;
  };
  try {
    const firstAccepted = await submit({ taskId: 'cont-1', model: 'qwenwork/deepseek-flash', prompt: '第一问', cwd: tmpDir, timeoutMs: 5000 });
    assert.equal(firstAccepted.sessionId, sessionId);
    const first = await waitTerminalState('cont-1');
    assert.equal(first.state, 'completed');
    assert.ok(first.startedAt >= first.acceptedAt, 'native running is recorded separately from acceptance');
    assert.equal(first.sessionId, sessionId);
    assert.equal(first.model, 'qwenwork/deepseek-flash');
    assert.equal(first.resultText, '答复:第一问');
    assert.equal(first.evidence.raw_event_id, 'dsh-desktop:' + sessionId + ':1');
    assert.equal(first.evidence.exit_code, 0);
    assert.equal(first.evidence.pid, process.pid);
    assert.equal(created.length, 1);
    assert.equal(created[0], tmpDir);
    assert.equal(resolveCalls, 0, 'a newly created live agent is read directly from the registry');

    // Legacy /run is compatibility only: replaying a completed task returns its stored native evidence, without re-running or cancelling.
    const legacyReplay = await post('/run', { taskId: 'cont-1', model: 'qwenwork/deepseek-flash', prompt: '第一问', cwd: tmpDir, timeoutMs: 5000 });
    assert.equal(legacyReplay.status, 200, JSON.stringify(legacyReplay.body));
    assert.deepEqual(legacyReplay.body, { ok: true, sessionId, model: 'qwenwork/deepseek-flash', resultText: '答复:第一问', evidence: first.evidence });
    assert.equal(agent.followups.length, 1);
    assert.deepEqual(cancels, []);

    const secondAccepted = await submit({ taskId: 'cont-2', sessionId, model: 'qwenwork/deepseek-v4-pro', prompt: '第二问', cwd: tmpDir, timeoutMs: 5000 });
    assert.equal(secondAccepted.sessionId, sessionId);
    const second = await waitTerminalState('cont-2');
    assert.equal(second.state, 'completed');
    assert.equal(second.sessionId, sessionId);
    assert.equal(second.model, 'qwenwork/deepseek-v4-pro');
    assert.equal(second.resultText, '答复:第二问');
    assert.equal(second.evidence.raw_event_id, 'dsh-desktop:' + sessionId + ':3');
    assert.equal(created.length, 1, 'continuation must not create a second session');
    assert.equal(resolveCalls, 1);
    assert.deepEqual(selections, [
      { provider: 'qwenwork', model: 'deepseek-flash' },
      { provider: 'qwenwork', model: 'deepseek-v4-pro' },
    ]);
    assert.deepEqual(agent.followups.map((entry) => [entry.role, entry.source.kind, entry.prompt]), [
      ['user', 'user', '第一问'],
      ['user', 'user', '第二问'],
    ]);

    const pendingAccepted = await submit({ taskId: 'cont-cancel', sessionId, model: 'qwenwork/deepseek-flash', prompt: '等待取消', cwd: tmpDir, timeoutMs: 5000 });
    assert.equal(pendingAccepted.sessionId, sessionId);
    for (let i = 0; i < 100 && agent.followups.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(agent.followups.length, 3);
    assert.equal(agent.status, 'running');
    let running;
    for (let i = 0; i < 100; i += 1) {
      running = await statusOf('cont-cancel');
      if (running.state === 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(running.state, 'running');
    assert.equal(typeof running.startedAt, 'number');
    const cancel = await post('/cancel', { taskId: 'cont-cancel' });
    assert.equal(cancel.status, 200);
    assert.deepEqual(cancel.body, { ok: true, taskId: 'cont-cancel', state: 'cancel_requested', cancelled: true });
    const cancelled = await waitTerminalState('cont-cancel');
    assert.equal(cancelled.state, 'cancelled', 'only the native status observation settles the cancellation');
    assert.equal(cancelled.cancelRequested, true);
    assert.deepEqual(cancels, [{ kind: 'user' }]);
    assert.equal(agent.status, 'idle');
    for (let i = 0; i < 100 && bridge.active.size > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(bridge.active.size, 0);
  } finally {
    await bridge.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
