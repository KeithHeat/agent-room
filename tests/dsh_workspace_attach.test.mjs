import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDesktopBridge, normalizeWorkspaceCwd, inject as pluginInject } from '../plugins/dsh-agent-room/index.js';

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

function makeAgent(sessionId, { replyText = 'desktop reply', replyDelayMs = 5 } = {}) {
  const session = {
    seq: 0,
    events: [],
    snapshotEvents(from, to) { return session.events.filter((event) => event.seq >= from && event.seq < to); },
  };
  let resolveIdle = () => {};
  const agent = {
    id: sessionId, session, status: 'idle', idle: Promise.resolve(),
    model: { async select() {} },
    followup(message) {
      agent.status = 'running';
      agent.idle = new Promise((resolve) => { resolveIdle = resolve; });
      const now = Date.now();
      const turn = `turn-${sessionId}-${session.seq}`;
      const startSeq = session.seq++;
      const replySeq = session.seq++;
      session.events.push({ type: 'turn/start', seq: startSeq, time: now, data: { turn, messageId: message.id } });
      setTimeout(() => {
        session.events.push({
          type: 'assistant/message', seq: replySeq, time: Date.now(),
          data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } },
        });
        agent.status = 'idle';
        resolveIdle();
      }, replyDelayMs);
    },
    whenIdle() { return agent.idle; },
    async cancel() {},
  };
  return agent;
}

function makeRegistry(specs, { attachErrors = {} } = {}) {
  const calls = [];
  const workspaces = specs.map(({ id, mainDirectory, sessionIds = [] }) => ({
    id, defaultEnvironmentId: `${id}-env`, sessionIds: [...sessionIds],
  }));
  const mainDirectories = new Map(specs.map((spec) => [`${spec.id}-env`, spec.mainDirectory]));
  const registry = {
    workspaces, calls,
    environments: {
      mainDirectory(environmentId) {
        if (!mainDirectories.has(environmentId)) throw new Error('unknown environment');
        return mainDirectories.get(environmentId);
      },
    },
    list() { return workspaces; },
    resolveBySession(sessionId) { return workspaces.find((workspace) => workspace.sessionIds.includes(sessionId)); },
  };
  for (const workspace of workspaces) {
    workspace.attachSession = async (sessionId) => {
      calls.push({ workspaceId: workspace.id, sessionId });
      if (attachErrors[workspace.id]) throw attachErrors[workspace.id];
      if (workspace.sessionIds.includes(sessionId)) return;
      const owner = registry.resolveBySession(sessionId);
      if (owner && owner !== workspace) throw new Error('WorkspaceSessionOwnedError');
      workspace.sessionIds.unshift(sessionId);
    };
  }
  return registry;
}

// Minimal Cordis-shaped fiber host: the main ctx cannot see workspaceRegistry; only an injected sub scope can.
function installIsolatedWorkspaceFiber(ctx, initialRegistry) {
  let current = initialRegistry;
  const consumers = new Set();
  const stop = (consumer) => {
    if (!consumer.running) return;
    consumer.running = false;
    consumer.token = null;
    const disposers = consumer.disposers.splice(0).reverse();
    for (const dispose of disposers) dispose();
  };
  const start = (consumer, registry) => {
    consumer.running = true;
    consumer.token = Symbol('fiber');
    consumer.disposers = [];
    const token = consumer.token;
    const active = () => consumer.running && consumer.token === token;
    const sub = {
      get workspaceRegistry() { return active() ? registry : undefined; },
      get(name) { return name === 'workspaceRegistry' && active() ? registry : undefined; },
      effect(execute) {
        const dispose = execute();
        if (typeof dispose === 'function') consumer.disposers.push(dispose);
        return () => {};
      },
    };
    consumer.callback(sub);
  };
  ctx.get = () => undefined;
  ctx.inject = (deps, callback) => {
    assert.deepEqual([...deps], ['workspaceRegistry']);
    const consumer = { callback, running: false, disposers: [], token: null };
    consumers.add(consumer);
    if (current) start(consumer, current);
    return { dispose() { stop(consumer); consumers.delete(consumer); } };
  };
  return {
    setRegistry(next) {
      if (current) for (const consumer of consumers) stop(consumer);
      current = next;
      if (current) for (const consumer of consumers) start(consumer, current);
    },
    disposeAll() { for (const consumer of consumers) stop(consumer); },
  };
}

function createHarness({ workspaceRegistry, isolatedWorkspaceRegistry, presetAgents } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-attach-'));
  const key = 'workspace-test-' + randomUUID();
  const keyPath = path.join(tmp, 'broker.key');
  fs.writeFileSync(keyPath, key, 'utf8');
  const journalDir = path.join(tmp, 'journal');
  fs.mkdirSync(journalDir, { recursive: true });
  const agents = new Map(presetAgents ?? []);
  const calls = { create: [] };
  let created = 0;
  let origin = null;
  const ctx = {
    agents: { get(sessionId) { return agents.get(sessionId); } },
    sessionController: {
      async create(args) {
        calls.create.push(args);
        const sessionId = 'session-' + (++created);
        agents.set(sessionId, makeAgent(sessionId));
        return { sessionId };
      },
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId);
        return agent ? { agent } : { error: new Error('session not found') };
      },
    },
    on() { return () => {}; },
  };
  let workspaceFiber;
  if (isolatedWorkspaceRegistry !== undefined) workspaceFiber = installIsolatedWorkspaceFiber(ctx, isolatedWorkspaceRegistry);
  else if (workspaceRegistry !== undefined) ctx.workspaceRegistry = workspaceRegistry;
  const bridge = createDesktopBridge(ctx, { port: 0, keyPath, journalDir, pollMs: 5 });
  async function start() {
    const address = await bridge.start();
    origin = `http://127.0.0.1:${address.port}`;
    return origin;
  }
  async function submit(taskId, overrides = {}) {
    const response = await fetch(origin + '/submit', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId, model: 'acme/models', prompt: 'workspace attach test', cwd: 'D:\\Workspace', ...overrides }),
    });
    return { status: response.status, body: await response.json() };
  }
  async function settle(taskId) {
    await waitFor(() => ['completed', 'failed'].includes(bridge.records.get(taskId)?.state), { label: `${taskId} terminal` });
    return bridge.records.get(taskId);
  }
  async function close() {
    await bridge.close();
    workspaceFiber?.disposeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { bridge, calls, submit, settle, start, close, workspaceFiber };
}

test('new /submit session attaches the created id to the workspace matching cwd', async () => {
  const registry = makeRegistry([
    { id: 'workspace', mainDirectory: 'D:\\Workspace' },
    { id: 'elsewhere', mainDirectory: 'D:\\Elsewhere' },
  ]);
  const h = createHarness({ workspaceRegistry: registry });
  try {
    await h.start();
    const response = await h.submit('ws-new');
    assert.equal(response.status, 202);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.sessionId, 'session-1');
    assert.deepEqual(h.calls.create, [{ cwd: 'D:\\Workspace' }]);
    assert.deepEqual(registry.calls, [{ workspaceId: 'workspace', sessionId: 'session-1' }]);
    assert.deepEqual(registry.workspaces[0].sessionIds, ['session-1']);
    assert.deepEqual(registry.workspaces[1].sessionIds, []);
    assert.equal((await h.settle('ws-new')).state, 'completed');
  } finally {
    await h.close();
  }
});

test('workspace cwd matching ignores Windows case and trailing separators', async () => {
  assert.equal(normalizeWorkspaceCwd('d:/WORKSPACE///'), normalizeWorkspaceCwd('D:\\Workspace'));
  assert.equal(normalizeWorkspaceCwd('D:\\Workspace\\'), normalizeWorkspaceCwd('D:\\Workspace'));
  assert.equal(normalizeWorkspaceCwd('d:\\'), normalizeWorkspaceCwd('D:/'));
  assert.notEqual(normalizeWorkspaceCwd('D:\\Workspace'), normalizeWorkspaceCwd('D:\\Workspace-old'));
  const cases = [
    { stored: 'D:\\Workspace', incoming: 'd:/workspace///' },
    { stored: 'D:\\Workspace\\', incoming: 'd:\\workspace' },
  ];
  for (const [index, item] of cases.entries()) {
    const registry = makeRegistry([{ id: 'workspace', mainDirectory: item.stored }]);
    const h = createHarness({ workspaceRegistry: registry });
    try {
      await h.start();
      const taskId = 'ws-case-' + index;
      const response = await h.submit(taskId, { cwd: item.incoming });
      assert.equal(response.status, 202);
      assert.equal(response.body.sessionId, 'session-1');
      assert.deepEqual(registry.calls, [{ workspaceId: 'workspace', sessionId: 'session-1' }]);
      assert.deepEqual(registry.workspaces[0].sessionIds, ['session-1']);
      assert.equal((await h.settle(taskId)).state, 'completed');
    } finally {
      await h.close();
    }
  }
});

test('reused unowned session is backfilled once and later reuse stays idempotent', async () => {
  const registry = makeRegistry([{ id: 'workspace', mainDirectory: 'D:\\Workspace' }]);
  const h = createHarness({
    workspaceRegistry: registry,
    presetAgents: [['session-orphan', makeAgent('session-orphan')]],
  });
  try {
    await h.start();
    const first = await h.submit('ws-orphan-1', { sessionId: 'session-orphan', cwd: 'd:\\workspace\\' });
    assert.equal(first.status, 202);
    assert.equal(first.body.sessionId, 'session-orphan');
    assert.equal(h.calls.create.length, 0);
    assert.deepEqual(registry.calls, [{ workspaceId: 'workspace', sessionId: 'session-orphan' }]);
    assert.deepEqual(registry.workspaces[0].sessionIds, ['session-orphan']);
    assert.equal((await h.settle('ws-orphan-1')).state, 'completed');
    const second = await h.submit('ws-orphan-2', { sessionId: 'session-orphan' });
    assert.equal(second.status, 202);
    assert.equal(h.calls.create.length, 0);
    assert.equal(registry.calls.length, 1);
    assert.deepEqual(registry.workspaces[0].sessionIds, ['session-orphan']);
    assert.equal((await h.settle('ws-orphan-2')).state, 'completed');
  } finally {
    await h.close();
  }
});

test('reused session owned by another workspace is never attached or stolen', async () => {
  const registry = makeRegistry([
    { id: 'workspace', mainDirectory: 'D:\\Workspace' },
    { id: 'elsewhere', mainDirectory: 'D:\\Elsewhere', sessionIds: ['session-owned'] },
  ]);
  const h = createHarness({
    workspaceRegistry: registry,
    presetAgents: [['session-owned', makeAgent('session-owned')]],
  });
  try {
    await h.start();
    const response = await h.submit('ws-owned', { sessionId: 'session-owned' });
    assert.equal(response.status, 202);
    assert.equal(response.body.sessionId, 'session-owned');
    assert.deepEqual(registry.calls, []);
    assert.deepEqual(registry.workspaces[0].sessionIds, []);
    assert.deepEqual(registry.workspaces[1].sessionIds, ['session-owned']);
    assert.equal((await h.settle('ws-owned')).state, 'completed');
  } finally {
    await h.close();
  }
});

test('submit proceeds when the host has no workspace service', async () => {
  const h = createHarness();
  try {
    await h.start();
    const response = await h.submit('ws-no-service');
    assert.equal(response.status, 202);
    assert.equal(response.body.sessionId, 'session-1');
    assert.equal((await h.settle('ws-no-service')).state, 'completed');
  } finally {
    await h.close();
  }
});

test('submit proceeds when no workspace matches cwd', async () => {
  const registry = makeRegistry([{ id: 'elsewhere', mainDirectory: 'D:\\Elsewhere' }]);
  const h = createHarness({ workspaceRegistry: registry });
  try {
    await h.start();
    const response = await h.submit('ws-no-match', { cwd: 'D:\\Workspace' });
    assert.equal(response.status, 202);
    assert.equal(response.body.sessionId, 'session-1');
    assert.deepEqual(registry.calls, []);
    assert.deepEqual(registry.workspaces[0].sessionIds, []);
    assert.equal((await h.settle('ws-no-match')).state, 'completed');
  } finally {
    await h.close();
  }
});

test('workspace attach rejection degrades without blocking submit or dispatch', async () => {
  const registry = makeRegistry(
    [{ id: 'workspace', mainDirectory: 'D:\\Workspace' }],
    { attachErrors: { workspace: new Error('workspace storage unavailable') } },
  );
  const h = createHarness({ workspaceRegistry: registry });
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await h.start();
    const response = await h.submit('ws-attach-fails', { prompt: 'sensitive prompt marker ABC123' });
    assert.equal(response.status, 202);
    assert.equal(response.body.sessionId, 'session-1');
    assert.equal(registry.calls.length, 1);
    assert.deepEqual(registry.workspaces[0].sessionIds, []);
    assert.equal((await h.settle('ws-attach-fails')).state, 'completed');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /workspace attach failed: Error: workspace storage unavailable/);
    assert.doesNotMatch(warnings[0], /sensitive prompt marker|ABC123/);
  } finally {
    console.warn = warn;
    await h.close();
  }
});

test('isolated Cordis fiber captures optional workspaceRegistry for new and backfilled sessions', async () => {
  assert.deepEqual([...pluginInject], ['llm', 'agents', 'sessionController']);
  const registry = makeRegistry([{ id: 'workspace', mainDirectory: 'D:\\Workspace' }]);
  const h = createHarness({
    isolatedWorkspaceRegistry: registry,
    presetAgents: [['session-isolated-orphan', makeAgent('session-isolated-orphan')]],
  });
  try {
    await h.start();
    const created = await h.submit('ws-isolated-new');
    assert.equal(created.status, 202);
    assert.equal(created.body.sessionId, 'session-1');
    assert.deepEqual(registry.calls, [{ workspaceId: 'workspace', sessionId: 'session-1' }]);
    assert.equal((await h.settle('ws-isolated-new')).state, 'completed');

    const reused = await h.submit('ws-isolated-orphan', { sessionId: 'session-isolated-orphan', cwd: 'd:\\workspace\\' });
    assert.equal(reused.status, 202);
    assert.equal(reused.body.sessionId, 'session-isolated-orphan');
    assert.deepEqual(registry.calls, [
      { workspaceId: 'workspace', sessionId: 'session-1' },
      { workspaceId: 'workspace', sessionId: 'session-isolated-orphan' },
    ]);
    assert.deepEqual(registry.workspaces[0].sessionIds, ['session-isolated-orphan', 'session-1']);
    assert.equal(h.calls.create.length, 1);
    assert.equal((await h.settle('ws-isolated-orphan')).state, 'completed');
  } finally {
    await h.close();
  }
});

test('disposing the injected registry drops its reference and re-injection uses only the new instance', async () => {
  const firstRegistry = makeRegistry([{ id: 'workspace-a', mainDirectory: 'D:\\Workspace' }]);
  const h = createHarness({ isolatedWorkspaceRegistry: firstRegistry });
  try {
    await h.start();
    const first = await h.submit('ws-fiber-1');
    assert.equal(first.status, 202);
    assert.equal((await h.settle('ws-fiber-1')).state, 'completed');
    assert.deepEqual(firstRegistry.calls, [{ workspaceId: 'workspace-a', sessionId: 'session-1' }]);

    h.workspaceFiber.setRegistry(undefined);
    const second = await h.submit('ws-fiber-2');
    assert.equal(second.status, 202);
    assert.equal(second.body.sessionId, 'session-2');
    assert.equal((await h.settle('ws-fiber-2')).state, 'completed');
    assert.deepEqual(firstRegistry.calls, [{ workspaceId: 'workspace-a', sessionId: 'session-1' }]);
    assert.deepEqual(firstRegistry.workspaces[0].sessionIds, ['session-1']);

    const secondRegistry = makeRegistry([{ id: 'workspace-b', mainDirectory: 'D:\\Workspace' }]);
    h.workspaceFiber.setRegistry(secondRegistry);
    const third = await h.submit('ws-fiber-3');
    assert.equal(third.status, 202);
    assert.equal(third.body.sessionId, 'session-3');
    assert.equal((await h.settle('ws-fiber-3')).state, 'completed');
    assert.deepEqual(firstRegistry.calls, [{ workspaceId: 'workspace-a', sessionId: 'session-1' }]);
    assert.deepEqual(secondRegistry.calls, [{ workspaceId: 'workspace-b', sessionId: 'session-3' }]);
    assert.deepEqual(secondRegistry.workspaces[0].sessionIds, ['session-3']);
    assert.equal(h.calls.create.length, 3);
  } finally {
    await h.close();
  }
});
