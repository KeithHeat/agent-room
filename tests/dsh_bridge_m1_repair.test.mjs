import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createDesktopBridge } from '../plugins/dsh-agent-room/index.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeout = 3000, interval = 5, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = predicate();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await delay(interval);
  }
  throw new Error(`timed out waiting for ${label}; last=${last?.message || String(last)}`);
}

function makeAgent(sessionId, { replyText = 'desktop reply', autoDelayMs = 10, turnId = 'turn-' + sessionId, interruptOnCancel = false } = {}) {
  const calls = { select: [], followup: [], cancel: [] };
  const session = {
    seq: 0,
    events: [],
    snapshotEvents(from, to) { return session.events.filter((event) => event.seq >= from && event.seq < to); },
  };
  let resolveIdle = () => {};
  let interruptTurn = null;
  const agent = {
    id: sessionId, session, status: 'idle', idle: Promise.resolve(), calls,
    model: { async select(options) { calls.select.push(JSON.parse(JSON.stringify(options))); } },
    followup(message) {
      calls.followup.push(JSON.parse(JSON.stringify(message)));
      agent.status = 'running';
      agent.idle = new Promise((resolve) => { resolveIdle = resolve; });
      const now = Date.now();
      const startSeq = session.seq++;
      const replySeq = session.seq++;
      session.events.push({ type: 'turn/start', seq: startSeq, time: now, data: { turn: turnId, messageId: message.id } });
      let replied = false;
      const finish = () => {
        if (replied) return;
        replied = true;
        session.events.push({
          type: 'assistant/message', seq: replySeq, time: Date.now(),
          data: { turn: turnId, message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } },
        });
        agent.status = 'idle';
        resolveIdle();
      };
      agent.finish = finish;
      interruptTurn = () => {
        if (replied) return;
        replied = true;
        if (agent.finishTimer) clearTimeout(agent.finishTimer);
        session.events.push({
          type: 'assistant/message', seq: replySeq, time: Date.now(),
          data: { turn: turnId, interrupted: true, message: { role: 'assistant', content: [] } },
        });
        agent.status = 'idle';
        resolveIdle();
      };
      if (typeof autoDelayMs === 'number') agent.finishTimer = setTimeout(finish, autoDelayMs);
    },
    whenIdle() { return agent.idle; },
    async cancel() {
      calls.cancel.push(Date.now());
      if (interruptOnCancel && agent.status === 'running' && interruptTurn) interruptTurn();
    },
  };
  return { agent, calls, session };
}

function instrumentRetryTimers() {
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const active = new Map();
  const retryTimers = [];
  globalThis.setTimeout = function trackedSetTimeout(callback, ms, ...args) {
    const entry = { delay: ms, cleared: false, fired: false };
    const handle = nativeSetTimeout(function trackedTimeout(...callbackArgs) {
      entry.fired = true;
      active.delete(handle);
      return callback(...callbackArgs);
    }, ms, ...args);
    entry.handle = handle;
    active.set(handle, entry);
    if (ms === 250) retryTimers.push(entry);
    return handle;
  };
  globalThis.clearTimeout = function trackedClearTimeout(handle) {
    const entry = active.get(handle);
    if (entry) {
      entry.cleared = true;
      active.delete(handle);
    }
    return nativeClearTimeout(handle);
  };
  return {
    pendingRetries: () => retryTimers.filter((entry) => !entry.fired && !entry.cleared),
    clearedRetries: () => retryTimers.filter((entry) => entry.cleared),
    restore() {
      globalThis.setTimeout = nativeSetTimeout;
      globalThis.clearTimeout = nativeClearTimeout;
    },
  };
}

function seedRecord(taskId, overrides = {}) {
  const now = Date.now() - 1000;
  return {
    version: 1, taskId, fingerprint: createHash('sha256').update('seed:' + taskId).digest('hex'),
    sessionId: 'session-' + taskId, state: 'accepted', phase: 'queued',
    acceptedAt: now, startedAt: null, finishedAt: null, updatedAt: now,
    provider: 'acme', modelName: 'models', model: 'acme/models', reasoningEffort: null,
    prompt: 'recover this task', cwd: path.join(os.tmpdir(), 'bridge-m1-seed'), timeoutMs: 300000,
    messageId: randomUUID(), startSeq: null, turnId: null, cancelRequested: false, cancelRequestedAt: null,
    resultText: null, evidence: null, error: null, errorCode: null,
    ...overrides,
  };
}

function createHarness({ seedTasks, pollMs = 5 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-m1-'));
  const key = 'm1-test-' + randomUUID();
  const keyPath = path.join(tmp, 'broker.key');
  fs.writeFileSync(keyPath, key, 'utf8');
  const journalDir = path.join(tmp, 'journal');
  fs.mkdirSync(journalDir, { recursive: true });
  if (seedTasks) fs.writeFileSync(path.join(journalDir, 'tasks.json'), JSON.stringify({ version: 1, tasks: seedTasks }), 'utf8');
  const agents = new Map();
  const calls = { create: [], get: [], resolve: [] };
  let created = 0;
  let origin = null;
  const ctx = {
    agents: { get(sessionId) { calls.get.push(sessionId); return agents.get(sessionId); } },
    sessionController: {
      async create(args) {
        calls.create.push(args);
        const sessionId = 'session-' + (++created);
        ctx.onCreate?.(sessionId);
        return { sessionId };
      },
      async resolveAgent(sessionId) {
        calls.resolve.push(sessionId);
        if (ctx.resolveImpl) return ctx.resolveImpl(sessionId);
        const agent = agents.get(sessionId);
        return agent ? { agent } : { error: new Error('session not found') };
      },
    },
    on() { return () => {}; },
  };
  const bridge = createDesktopBridge(ctx, { port: 0, keyPath, journalDir, pollMs });
  async function start() {
    const address = await bridge.start();
    origin = `http://127.0.0.1:${address.port}`;
    return origin;
  }
  async function api(method, pathname, body) {
    const response = await fetch(origin + pathname, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) };
  }
  async function close() {
    await bridge.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { tmp, key, keyPath, journalDir, ctx, calls, agents, bridge, start, api, close };
}

test('M1 /submit replays compare normalized core fields and ignore timeoutMs or a blank sessionId', async () => {
  const h = createHarness();
  const taskId = 'm1-idempotent';
  const workspace = path.join(h.tmp, 'workspace');
  let fake;
  h.ctx.onCreate = (sessionId) => {
    fake = makeAgent(sessionId, { autoDelayMs: null, replyText: 'held reply' });
    h.agents.set(sessionId, fake.agent);
  };
  try {
    await h.start();
    const request = {
      taskId, model: '  acme/models  ', reasoningEffort: ' High ', prompt: 'keep exactly this prompt',
      cwd: `  ${workspace}  `, timeoutMs: 12345,
    };
    const first = await h.api('POST', '/submit', request);
    assert.equal(first.status, 202);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.taskId, taskId);
    assert.equal(first.body.sessionId, 'session-1');
    await waitFor(() => h.bridge.records.get(taskId)?.phase === 'awaiting' && fake.calls.followup.length === 1, { label: 'first dispatch' });
    const record = h.bridge.records.get(taskId);
    assert.equal(record.timeoutMs, 12345);
    assert.equal(record.cwd, workspace);
    assert.equal(record.reasoningEffort, 'high');
    assert.equal(h.calls.create.length, 1);
    assert.deepEqual(h.calls.create[0], { cwd: workspace });
    assert.deepEqual(fake.calls.select, [{ provider: 'acme', model: 'models', reasoningEffort: 'high' }]);
    assert.equal(fake.calls.followup[0].id, record.messageId);
    assert.deepEqual(fake.calls.followup[0].content, [{ type: 'text', text: 'keep exactly this prompt' }]);

    const before = JSON.stringify(record);
    const replay = await h.api('POST', '/submit', { ...request, model: 'acme/models', reasoningEffort: 'HIGH', cwd: workspace, sessionId: 'session-1', timeoutMs: 4321 });
    assert.equal(replay.status, 202);
    assert.equal(replay.body.ok, true);
    assert.equal(replay.body.sessionId, 'session-1');
    assert.equal(JSON.stringify(h.bridge.records.get(taskId)), before);
    assert.equal(record.timeoutMs, 12345);
    for (const blank of [undefined, null, '', '   ']) {
      const body = { ...request, timeoutMs: 9876 };
      if (blank !== undefined) body.sessionId = blank;
      const result = await h.api('POST', '/submit', body);
      assert.equal(result.status, 202, `blank sessionId ${JSON.stringify(blank)} must replay`);
      assert.equal(result.body.sessionId, 'session-1');
      assert.equal(JSON.stringify(h.bridge.records.get(taskId)), before);
    }
    const conflicts = [
      ['other session', { sessionId: 'session-other' }],
      ['prompt', { prompt: 'different prompt' }],
      ['model', { model: 'acme/other-model' }],
      ['reasoningEffort', { reasoningEffort: 'low' }],
      ['omitted reasoningEffort', { reasoningEffort: null }],
      ['cwd', { cwd: workspace + '/other' }],
    ];
    for (const [label, patch] of conflicts) {
      const result = await h.api('POST', '/submit', { ...request, ...patch });
      assert.equal(result.status, 409, label + ' must conflict');
      assert.equal(result.body.code, 'TASK_CONFLICT', label);
      assert.equal(JSON.stringify(h.bridge.records.get(taskId)), before, label + ' must not mutate the record');
    }
    assert.equal(h.calls.create.length, 1);
    assert.equal(fake.calls.select.length, 1);
    assert.equal(fake.calls.followup.length, 1);
    fake.agent.finish();
    await waitFor(() => record.state === 'completed', { label: 'held reply completion' });
    assert.equal(record.resultText, 'held reply');
    assert.equal(fake.calls.followup.length, 1);
  } finally {
    await h.close();
  }
});

test('M1 replay accepts a legacy fingerprint record using its persisted core fields', async () => {
  const now = Date.now();
  const taskId = 'm1-legacy';
  const cwd = path.join(os.tmpdir(), 'bridge-m1-legacy');
  const legacy = seedRecord(taskId, {
    sessionId: 'legacy-session', state: 'completed', phase: 'terminal', startedAt: now - 20, finishedAt: now - 10,
    prompt: 'legacy prompt', cwd, reasoningEffort: 'high', timeoutMs: 300000, turnId: 'legacy-turn', startSeq: 0,
    resultText: 'legacy desktop result',
    evidence: { pid: 4242, exit_code: 0, raw_event_id: 'dsh-desktop:legacy-session:9', timestamp: now - 10 },
  });
  legacy.fingerprint = createHash('sha256').update(JSON.stringify({
    sessionId: 'legacy-session', model: 'acme/models', reasoningEffort: 'high', prompt: 'legacy prompt', cwd, timeoutMs: 300000,
  })).digest('hex');
  const h = createHarness({ seedTasks: { [taskId]: legacy } });
  try {
    await h.start();
    const request = { taskId, model: 'acme/models', reasoningEffort: 'HIGH', prompt: 'legacy prompt', cwd, timeoutMs: 7777 };
    const first = await h.api('POST', '/submit', request);
    assert.equal(first.status, 202);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.sessionId, 'legacy-session');
    assert.equal(first.body.state, 'completed');
    assert.equal(first.body.resultText, 'legacy desktop result');
    assert.deepEqual(first.body.evidence, legacy.evidence);
    const same = await h.api('POST', '/submit', { ...request, sessionId: 'legacy-session', timeoutMs: 300001 });
    assert.equal(same.status, 202);
    assert.equal(same.body.sessionId, 'legacy-session');
    const before = JSON.stringify(h.bridge.records.get(taskId));
    const conflict = await h.api('POST', '/submit', { ...request, prompt: 'changed legacy prompt' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'TASK_CONFLICT');
    assert.equal(JSON.stringify(h.bridge.records.get(taskId)), before);
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.resolve.length, 0);
    assert.equal(h.calls.get.length, 0);
  } finally {
    await h.close();
  }
});

test('M1 recovery redispatches a journaled dispatching task once and observes its asynchronous completion', async () => {
  const taskId = 'm1-recover';
  const sessionId = 'session-recover';
  const messageId = 'message-recover-1';
  const fake = makeAgent(sessionId, { replyText: 'recovered reply', autoDelayMs: 20, turnId: 'turn-recovered' });
  const seeded = seedRecord(taskId, {
    sessionId, phase: 'dispatching', dispatchedAt: Date.now() - 100, messageId, prompt: 'finish after recovery',
    startSeq: 0, turnId: null, redispatchAttempted: undefined,
  });
  delete seeded.redispatchAttempted;
  const h = createHarness({ seedTasks: { [taskId]: seeded } });
  h.agents.set(sessionId, fake.agent);
  try {
    await h.start();
    await waitFor(() => h.bridge.records.get(taskId)?.state === 'completed', { label: 'recovered completion' });
    const record = h.bridge.records.get(taskId);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(fake.calls.followup[0].id, messageId);
    assert.equal(fake.calls.followup[0].content[0].text, 'finish after recovery');
    assert.equal(record.resultText, 'recovered reply');
    assert.equal(record.turnId, 'turn-recovered');
    assert.equal(record.redispatchAttempted, true);
    assert.equal(record.evidence.raw_event_id, 'dsh-desktop:' + sessionId + ':1');
    assert.equal(record.evidence.exit_code, 0);
    const status = await h.api('GET', '/status/' + taskId);
    assert.equal(status.status, 200);
    assert.equal(status.body.state, 'completed');
    assert.equal(status.body.resultText, 'recovered reply');
    assert.equal(status.body.evidence.exit_code, 0);
    await delay(80);
    assert.equal(fake.calls.followup.length, 1);
    const journal = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(journal.tasks[taskId].state, 'completed');
    assert.equal(journal.tasks[taskId].redispatchAttempted, true);
  } finally {
    await h.close();
  }
});

test('M1 recovery does not redispatch forever when the one attempt still has no native evidence', async () => {
  const taskId = 'm1-silent';
  const sessionId = 'session-silent';
  const messageId = 'message-silent-1';
  const fake = makeAgent(sessionId, { autoDelayMs: null });
  fake.agent.followup = (message) => { fake.calls.followup.push(JSON.parse(JSON.stringify(message))); };
  const seeded = seedRecord(taskId, {
    sessionId, phase: 'dispatching', dispatchedAt: Date.now() - 100, messageId, startSeq: 0, turnId: null,
  });
  const h = createHarness({ seedTasks: { [taskId]: seeded } });
  h.agents.set(sessionId, fake.agent);
  try {
    await h.start();
    await waitFor(() => h.bridge.records.get(taskId)?.state === 'unknown', { label: 'unknown terminal state' });
    const record = h.bridge.records.get(taskId);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(fake.calls.followup[0].id, messageId);
    assert.equal(record.errorCode, 'NO_TERMINAL_EVIDENCE');
    assert.equal(record.phase, 'terminal');
    assert.equal(record.redispatchAttempted, true);
    const status = await h.api('GET', '/status/' + taskId);
    assert.equal(status.status, 200);
    assert.equal(status.body.state, 'unknown');
    assert.equal(status.body.code, 'NO_TERMINAL_EVIDENCE');
    await delay(100);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(record.state, 'unknown');
  } finally {
    await h.close();
  }
});

test('M1 queued transport failures retry with backoff and persist each distinct error only once', async (t) => {
  const taskId = 'm1-transport';
  const sessionId = 'session-retry';
  const message = 'temporary desktop transport down';
  const fake = makeAgent(sessionId, { replyText: 'recovered after transport fault', autoDelayMs: 10, turnId: 'turn-retry' });
  const h = createHarness({ seedTasks: { [taskId]: seedRecord(taskId, { sessionId }) } });
  const attempts = [];
  let phase = 'first';
  h.ctx.resolveImpl = (id) => {
    assert.equal(id, sessionId);
    attempts.push({ at: Date.now(), phase });
    if (phase === 'first') throw new Error(message);
    if (phase === 'second') throw new Error('temporary desktop transport still failing');
    return { agent: fake.agent };
  };
  const realRename = fs.renameSync;
  const errorWrites = [];
  fs.renameSync = function patchedRename(from, to) {
    let payload;
    try { payload = fs.readFileSync(from, 'utf8'); } catch {}
    const result = realRename.call(fs, from, to);
    if (path.resolve(String(to)) === path.resolve(h.bridge.journalPath) && payload) {
      try {
        for (const record of Object.values(JSON.parse(payload).tasks || {})) if (record.lastObservationError) errorWrites.push(record.lastObservationError);
      } catch {}
    }
    return result;
  };
  try {
    await h.start();
    await waitFor(() => attempts.filter((item) => item.phase === 'first').length >= 3, { timeout: 2500, label: 'three identical transport failures' });
    const firstGaps = [attempts[1].at - attempts[0].at, attempts[2].at - attempts[1].at];
    for (const gap of firstGaps) assert.ok(gap >= 230, `queued retry gap ${gap}ms is below the backoff floor`);
    assert.deepEqual(errorWrites, [message]);
    const during = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(during.tasks[taskId].lastObservationError, message);
    assert.equal(during.tasks[taskId].phase, 'queued');
    assert.equal(during.tasks[taskId].state, 'accepted');
    assert.equal(fake.calls.followup.length, 0);

    phase = 'second';
    await waitFor(() => attempts.filter((item) => item.phase === 'second').length >= 2, { timeout: 2500, label: 'two changed transport failures' });
    const changed = attempts.filter((item) => item.phase === 'second');
    const changedGaps = [changed[0].at - attempts.filter((item) => item.phase === 'first').at(-1).at, changed[1].at - changed[0].at];
    for (const gap of changedGaps) assert.ok(gap >= 230, `changed-error retry gap ${gap}ms is below the backoff floor`);
    assert.deepEqual(errorWrites, [message, 'temporary desktop transport still failing']);
    const changedJournal = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(changedJournal.tasks[taskId].lastObservationError, 'temporary desktop transport still failing');

    phase = 'recovered';
    await waitFor(() => h.bridge.records.get(taskId)?.state === 'completed', { timeout: 3000, label: 'completion after transport recovery' });
    const record = h.bridge.records.get(taskId);
    assert.equal(record.resultText, 'recovered after transport fault');
    assert.equal(record.errorCode, null);
    assert.equal(fake.calls.select.length, 1);
    assert.equal(fake.calls.followup.length, 1);
    const finalJournal = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(finalJournal.tasks[taskId].state, 'completed');
    assert.equal(Object.hasOwn(finalJournal.tasks[taskId], 'lastObservationError'), false);
    t.diagnostic(`queued retry gaps ms: ${[...firstGaps, ...changedGaps].join(', ')}; error-bearing journal writes: ${errorWrites.length}`);
  } finally {
    fs.renameSync = realRename;
    await h.close();
  }
});

test('M1 awaiting observation failures back off instead of hot-looping on a tiny poll interval', async (t) => {
  const taskId = 'm1-observe';
  const sessionId = 'session-1';
  const fault = 'temporary session snapshot socket closed';
  const fake = makeAgent(sessionId, { replyText: 'reply after observation recovery', autoDelayMs: 900, turnId: 'turn-inner' });
  const realSnapshot = fake.session.snapshotEvents.bind(fake.session);
  let snapshotCalls = 0;
  const failureTimes = [];
  fake.session.snapshotEvents = (from, to) => {
    snapshotCalls += 1;
    if (snapshotCalls >= 2 && snapshotCalls <= 4) {
      failureTimes.push(Date.now());
      throw new Error(fault);
    }
    return realSnapshot(from, to);
  };
  const h = createHarness({ pollMs: 5 });
  h.ctx.onCreate = (id) => {
    assert.equal(id, sessionId);
    h.agents.set(id, fake.agent);
  };
  const realRename = fs.renameSync;
  const errorWrites = [];
  fs.renameSync = function patchedRename(from, to) {
    let payload;
    try { payload = fs.readFileSync(from, 'utf8'); } catch {}
    const result = realRename.call(fs, from, to);
    if (path.resolve(String(to)) === path.resolve(h.bridge.journalPath) && payload) {
      try {
        for (const record of Object.values(JSON.parse(payload).tasks || {})) if (record.lastObservationError) errorWrites.push(record.lastObservationError);
      } catch {}
    }
    return result;
  };
  try {
    await h.start();
    const submitted = await h.api('POST', '/submit', {
      taskId, model: 'acme/models', prompt: 'keep observing until idle', cwd: h.tmp, timeoutMs: 5000,
    });
    assert.equal(submitted.status, 202);
    await waitFor(() => h.bridge.records.get(taskId)?.state === 'completed', { timeout: 4000, label: 'completion after observation recovery' });
    const record = h.bridge.records.get(taskId);
    assert.equal(record.resultText, 'reply after observation recovery');
    assert.equal(record.error, null);
    assert.equal(Object.hasOwn(record, 'lastObservationError'), false);
    assert.equal(failureTimes.length, 3);
    const gaps = [failureTimes[1] - failureTimes[0], failureTimes[2] - failureTimes[1]];
    for (const gap of gaps) assert.ok(gap >= 230, `awaiting observation retry gap ${gap}ms is below the backoff floor`);
    assert.deepEqual(errorWrites, [fault]);
    assert.equal(fake.calls.followup.length, 1);
    const journal = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(journal.tasks[taskId].state, 'completed');
    assert.equal(Object.hasOwn(journal.tasks[taskId], 'lastObservationError'), false);
    t.diagnostic(`awaiting observation gaps ms: ${gaps.join(', ')}; error-bearing journal writes: ${errorWrites.length}`);
  } finally {
    fs.renameSync = realRename;
    await h.close();
  }
});

test('M1 race: a synchronous second snapshot failure after redispatch backs off, then the same task observes asynchronous completion', async (t) => {
  const taskId = 'm1-race-redispatch-observe';
  const sessionId = 'session-race-a';
  const messageId = 'message-race-a';
  const fault = 'synchronous snapshot failure after redispatch';
  const fake = makeAgent(sessionId, { replyText: 'reply after synchronous retry fault', autoDelayMs: 450, turnId: 'turn-race-a' });
  const realSnapshot = fake.session.snapshotEvents.bind(fake.session);
  let snapshotCalls = 0;
  let faultAt = 0;
  let retryObservedAt = 0;
  fake.session.snapshotEvents = (from, to) => {
    snapshotCalls += 1;
    if (snapshotCalls === 2) {
      faultAt = Date.now();
      assert.equal(fake.calls.followup.length, 1, 'the fault must land after recovery redispatched');
      throw new Error(fault);
    }
    if (faultAt && snapshotCalls === 3) retryObservedAt = Date.now();
    return realSnapshot(from, to);
  };
  const seeded = seedRecord(taskId, {
    sessionId, phase: 'dispatching', dispatchedAt: Date.now() - 100, messageId,
    prompt: 'recover, survive one synchronous snapshot fault, and finish', startSeq: 0, turnId: null,
  });
  delete seeded.redispatchAttempted;
  const h = createHarness({ seedTasks: { [taskId]: seeded }, pollMs: 5 });
  h.agents.set(sessionId, fake.agent);
  try {
    await h.start();
    await waitFor(() => h.bridge.records.get(taskId)?.state === 'completed', { timeout: 3500, label: 'completion after synchronous observation fault' });
    const record = h.bridge.records.get(taskId);
    assert.ok(faultAt > 0, 'second synchronous snapshot must actually throw once');
    assert.ok(snapshotCalls >= 4, 'a retry job must continue polling the native log');
    assert.ok(retryObservedAt - faultAt >= 230, `retry observation gap ${retryObservedAt - faultAt}ms is below the backoff floor`);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(fake.calls.followup[0].id, messageId);
    assert.equal(record.resultText, 'reply after synchronous retry fault');
    assert.equal(record.error, null);
    assert.equal(record.errorCode, null);
    assert.equal(record.redispatchAttempted, true);
    assert.equal(Object.hasOwn(record, 'lastObservationError'), false);
    assert.equal(fake.session.events.filter((event) => event.type === 'assistant/message').length, 1);
    assert.equal(record.evidence.raw_event_id, 'dsh-desktop:' + sessionId + ':1');
    const status = await h.api('GET', '/status/' + taskId);
    assert.equal(status.status, 200);
    assert.equal(status.body.state, 'completed');
    assert.equal(status.body.resultText, 'reply after synchronous retry fault');
    const settledSnapshotCount = snapshotCalls;
    await delay(80);
    assert.equal(snapshotCalls, settledSnapshotCount, 'observation polls must stop after terminal settlement');
    const journal = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(journal.tasks[taskId].state, 'completed');
    assert.equal(journal.tasks[taskId].redispatchAttempted, true);
    assert.equal(Object.hasOwn(journal.tasks[taskId], 'lastObservationError'), false);
    t.diagnostic(`post-redispatch sync fault to next successful observation: ${retryObservedAt - faultAt}ms; snapshots: ${snapshotCalls}; followups: ${fake.calls.followup.length}`);
  } finally {
    await h.close();
  }
});

test('M1 race: a synchronous model selection failure before the first await recovers, and close clears pending retry timers', async (t) => {
  const taskId = 'm1-race-sync-model';
  const fault = 'synchronous model selection fault';
  const h = createHarness({ pollMs: 5 });
  const attempts = [];
  let fake;
  h.ctx.onCreate = (sessionId) => {
    fake = makeAgent(sessionId, { replyText: 'reply after synchronous model fault', autoDelayMs: 15, turnId: 'turn-sync-model' });
    fake.agent.model.select = function selectOrThrow(options) {
      fake.calls.select.push(JSON.parse(JSON.stringify(options)));
      attempts.push(Date.now());
      if (attempts.length === 1) throw new Error(fault);
      return Promise.resolve();
    };
    h.agents.set(sessionId, fake.agent);
  };
  const timers = instrumentRetryTimers();
  try {
    await h.start();
    const submitted = await h.api('POST', '/submit', {
      taskId, model: 'acme/models', prompt: 'recover from a pre-await synchronous model fault', cwd: h.tmp, timeoutMs: 5000,
    });
    assert.equal(submitted.status, 202);
    assert.equal(submitted.body.sessionId, 'session-1');
    await waitFor(() => h.bridge.records.get(taskId)?.state === 'completed', { timeout: 3000, label: 'completion after synchronous model fault' });
    const record = h.bridge.records.get(taskId);
    assert.ok(fake, 'agent must have been created');
    assert.equal(attempts.length, 2);
    const retryGap = attempts[1] - attempts[0];
    assert.ok(retryGap >= 230, `model retry gap ${retryGap}ms is below the backoff floor`);
    assert.equal(fake.calls.select.length, 2);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(record.resultText, 'reply after synchronous model fault');
    assert.equal(record.error, null);
    assert.equal(record.phase, 'terminal');
    assert.equal(Object.hasOwn(record, 'lastObservationError'), false);
    assert.equal(timers.pendingRetries().length, 0, 'fired retry timer must not remain pending');

    // A second task fails synchronously on every model selection. Close while its retry timer is pending.
    const stuckId = 'm1-race-close-timer';
    const stuckSession = 'session-race-stuck';
    const stuck = makeAgent(stuckSession, { autoDelayMs: null });
    let stuckAttempts = 0;
    stuck.agent.model.select = function alwaysThrow() {
      stuckAttempts += 1;
      throw new Error('sync model fault persists');
    };
    h.agents.set(stuckSession, stuck.agent);
    const queued = await h.api('POST', '/submit', {
      taskId: stuckId, sessionId: stuckSession, model: 'acme/models', prompt: 'wait in backoff until close', cwd: h.tmp, timeoutMs: 5000,
    });
    assert.equal(queued.status, 202);
    assert.equal(queued.body.sessionId, stuckSession);
    await waitFor(() => stuckAttempts === 1 && h.bridge.records.get(stuckId)?.lastObservationError === 'sync model fault persists' && timers.pendingRetries().length === 1, {
      timeout: 1500, label: 'synchronously failed job with one installed retry timer',
    });
    const stuckRecord = h.bridge.records.get(stuckId);
    assert.equal(stuckRecord.phase, 'queued');
    assert.equal(stuckRecord.state, 'accepted');
    assert.equal(stuck.calls.followup.length, 0);
    await h.bridge.close();
    assert.equal(timers.pendingRetries().length, 0, 'close must clear the pending retry timer');
    assert.ok(timers.clearedRetries().length >= 1, 'the installed retry handle must be explicitly cleared');
    await delay(340);
    assert.equal(stuckAttempts, 1, 'a closed bridge must not start another retry');
    assert.equal(stuck.calls.followup.length, 0);
    assert.equal(stuckRecord.state, 'accepted');
    t.diagnostic(`sync model fault retry gap: ${retryGap}ms; close cleared ${timers.clearedRetries().length} pending retry timer; attempts after close wait: ${stuckAttempts}`);
  } finally {
    try {
      await h.close();
    } finally {
      timers.restore();
    }
  }
});

test('M1 race: cancel during backoff after a synchronous observation fault reaches native cancellation and settles cancelled', async (t) => {
  const taskId = 'm1-race-cancel-backoff';
  const sessionId = 'session-race-c';
  const messageId = 'message-race-c';
  const fault = 'synchronous observation fault before cancel';
  const fake = makeAgent(sessionId, {
    replyText: 'normal completion must not win this race', autoDelayMs: 1500, turnId: 'turn-race-c', interruptOnCancel: true,
  });
  const realSnapshot = fake.session.snapshotEvents.bind(fake.session);
  const snapshotTimes = [];
  fake.session.snapshotEvents = (from, to) => {
    snapshotTimes.push(Date.now());
    if (snapshotTimes.length === 2) {
      assert.equal(fake.calls.followup.length, 1, 'cancel scenario must have redispatched exactly once');
      throw new Error(fault);
    }
    return realSnapshot(from, to);
  };
  const seeded = seedRecord(taskId, {
    sessionId, phase: 'dispatching', dispatchedAt: Date.now() - 100, messageId,
    prompt: 'cancel during observation backoff', startSeq: 0, turnId: null,
  });
  delete seeded.redispatchAttempted;
  const h = createHarness({ seedTasks: { [taskId]: seeded }, pollMs: 500 });
  h.agents.set(sessionId, fake.agent);
  try {
    await h.start();
    await waitFor(() => snapshotTimes.length >= 2 && h.bridge.records.get(taskId)?.lastObservationError === fault, { timeout: 1500, label: 'sync snapshot fault and installed backoff' });
    const record = h.bridge.records.get(taskId);
    assert.equal(record.state, 'accepted');
    assert.equal(record.phase, 'awaiting');
    assert.equal(record.cancelRequested, false);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(fake.calls.cancel.length, 0);
    assert.equal(snapshotTimes.length, 2);

    const cancelResponse = await h.api('POST', '/cancel', { taskId });
    assert.equal(cancelResponse.status, 200);
    assert.equal(cancelResponse.body.ok, true);
    assert.equal(cancelResponse.body.state, 'cancel_requested');
    assert.equal(cancelResponse.body.cancelled, true);
    assert.equal(record.cancelRequested, true);
    assert.equal(fake.calls.cancel.length, 0, 'cancel was accepted while the bridge was still in backoff');
    assert.equal(record.state, 'accepted', 'backoff must expire before the native cancel can be delivered');

    await waitFor(() => record.state === 'cancelled', { timeout: 3500, label: 'native cancellation and terminal settlement' });
    assert.ok(snapshotTimes.length >= 3, 'the retry job must actually poll the native log again');
    const retryGap = snapshotTimes[2] - snapshotTimes[1];
    assert.ok(retryGap >= 440, `retry after sync fault waited only ${retryGap}ms with pollMs=500`);
    assert.equal(fake.calls.cancel.length, 1, 'exactly one native cancel must be delivered');
    assert.equal(fake.calls.followup.length, 1, 'cancel retry must never redispatch the followup');
    assert.equal(record.phase, 'terminal');
    assert.equal(record.cancelRequested, true);
    assert.equal(record.errorCode, 'CANCELLED');
    assert.equal(record.error, 'DSH desktop task was cancelled');
    assert.equal(record.resultText, null);
    assert.equal(Object.hasOwn(record, 'lastObservationError'), false);
    const assistantEvents = fake.session.events.filter((event) => event.type === 'assistant/message');
    assert.equal(assistantEvents.length, 1);
    assert.equal(assistantEvents[0].data.interrupted, true);
    const status = await h.api('GET', '/status/' + taskId);
    assert.equal(status.status, 200);
    assert.equal(status.body.state, 'cancelled');
    assert.equal(status.body.code, 'CANCELLED');
    assert.equal(status.body.error, 'DSH desktop task was cancelled');
    assert.equal(status.body.cancelRequested, true);
    const journal = JSON.parse(fs.readFileSync(h.bridge.journalPath, 'utf8'));
    assert.equal(journal.tasks[taskId].state, 'cancelled');
    assert.equal(journal.tasks[taskId].errorCode, 'CANCELLED');
    assert.equal(Object.hasOwn(journal.tasks[taskId], 'lastObservationError'), false);
    const settledSnapshotCount = snapshotTimes.length;
    await delay(250);
    assert.equal(fake.calls.followup.length, 1);
    assert.equal(fake.calls.cancel.length, 1);
    assert.equal(snapshotTimes.length, settledSnapshotCount, 'observation polls must stop after cancellation settles');
    t.diagnostic(`cancel during backoff: retry observation after ${retryGap}ms; native cancels: ${fake.calls.cancel.length}; followups: ${fake.calls.followup.length}; terminal: ${record.state}`);
  } finally {
    await h.close();
  }
});
