import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startBrokerServer } from '../broker/server.mjs';
import { callBroker } from '../broker/client.mjs';
import { CURRENT_MODEL_AGENTS, LIVE_E2E_ENV, isLiveE2EEnabled, resolveCurrentModelSelection } from '../broker/model_selection.mjs';
import { executeAntigravityTask, ANTIGRAVITY_CAPABILITIES } from '../adapters/antigravity/adapter.mjs';
import { executeCodexTask, CODEX_CAPABILITIES } from '../adapters/codex/adapter.mjs';
import { executeDshTask, DSH_CAPABILITIES } from '../adapters/dsh/adapter.mjs';

// Opt-in only: unset this by default. The test below is skipped (and touches no native Agent,
// bridge, key or database) unless AGENT_BROKER_LIVE_E2E=1 is set explicitly by the operator.
const LIVE_E2E = isLiveE2EEnabled();

// A live run inherits the real, persisted model selections. It never substitutes an adapter
// default: a missing/obsolete selection aborts before any real task is started.
function readLiveModelSelections() {
  const dbPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'broker.db');
  let db;
  try { db = new DatabaseSync(dbPath, { readOnly: true }); }
  catch (err) { throw Object.assign(new Error(`Live E2E cannot read current model selections from ${dbPath}: ${err.message}`), { code: 'MODEL_SELECTION_REQUIRED', cause: err }); }
  try {
    const store = { all: (sql, ...args) => db.prepare(sql).all(...args) };
    const models = {};
    for (const agent of CURRENT_MODEL_AGENTS) models[agent] = resolveCurrentModelSelection({ agent, store, allowFallback: false });
    return models;
  } finally { db.close(); }
}

test('Gate 1 Live E2E: 3 real agents parallel dispatch via Broker + 4-state evidence + group room return', { skip: LIVE_E2E ? false : `Live E2E is opt-in; set ${LIVE_E2E_ENV}=1 to run real Agents` }, async () => {
  const models = readLiveModelSelections();
  assert.notEqual(models.dsh.split('@')[0], 'nth', 'removed nth provider must never be selected for live DSH');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-gate1-e2e-'));
  const pipePath = `\\\\.\\pipe\\LOCAL\\keith-gate1-e2e-${crypto.randomBytes(6).toString('hex')}`;
  const srv = await startBrokerServer({ baseDir: tmpDir, pipePath });

  try {
    // 1. Register all 3 adapters with real capabilities
    for (const [agent, capabilities] of [
      ['antigravity', ANTIGRAVITY_CAPABILITIES],
      ['codex', CODEX_CAPABILITIES],
      ['dsh', DSH_CAPABILITIES],
    ]) {
      const r = await callBroker({ pipePath, auth: srv.key, agent, action: 'register_adapter', payload: { capabilities } });
      assert.equal(r.ok, true);
    }

    // 2. Keith posts a group broadcast @all in room-gate1
    const roomId = 'room-gate1';
    const post = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'keith',
      action: 'room_post',
      payload: { roomId, content: '@所有人 Gate 1 端到端冒烟，三家并行回报暗号' },
    });
    assert.equal(post.ok, true);
    assert.equal(post.data.wakeups.length, 4);

    // 3. Dispatch 3 real parallel tasks through Broker
    const specs = [
      {
        agent: 'antigravity',
        prompt: '只回复 GATE1_AGY_OK，不要调用任何工具。',
        run: (taskId) => executeAntigravityTask({ taskId, model: models.antigravity, prompt: '只回复 GATE1_AGY_OK，不要调用任何工具。' }),
        expect: 'GATE1_AGY_OK',
      },
      {
        agent: 'codex',
        prompt: '只回复 GATE1_CODEX_OK',
        run: (taskId) => executeCodexTask({ taskId, model: models.codex, prompt: '只回复 GATE1_CODEX_OK', cwd: 'C:\\Users\\Example User\\Documents' }),
        expect: 'GATE1_CODEX_OK',
      },
      {
        agent: 'dsh',
        prompt: '只回复 GATE1_DSH_OK',
        run: (taskId) => executeDshTask({ taskId, model: models.dsh, prompt: '只回复 GATE1_DSH_OK' }),
        expect: 'GATE1_DSH_OK',
      },
    ];

    const results = await Promise.all(
      specs.map(async (s) => {
        const disp = await callBroker({
          pipePath,
          auth: srv.key,
          agent: 'keith',
          action: 'task_dispatch',
          payload: { roomId, targetAgent: s.agent, prompt: s.prompt, mode: 'parallel', idempotencyKey: `g1-${s.agent}` },
        });
        assert.equal(disp.ok, true);
        const taskId = disp.data.taskId;

        await callBroker({
          pipePath,
          auth: srv.key,
          agent: s.agent,
          action: 'record_event',
          payload: { taskId, eventType: 'delivered', evidence: { pid: process.pid, timestamp: Date.now() } },
        });
        await callBroker({
          pipePath,
          auth: srv.key,
          agent: s.agent,
          action: 'record_event',
          payload: { taskId, eventType: 'accepted', evidence: { pid: process.pid, timestamp: Date.now() } },
        });
        await callBroker({
          pipePath,
          auth: srv.key,
          agent: s.agent,
          action: 'record_event',
          payload: { taskId, eventType: 'running', evidence: { pid: process.pid, timestamp: Date.now() } },
        });

        const execRes = await s.run(taskId);
        assert.ok(execRes.resultText.includes(s.expect), `${s.agent} expected ${s.expect}, got: ${execRes.resultText}`);

        await callBroker({
          pipePath,
          auth: srv.key,
          agent: s.agent,
          action: 'record_event',
          payload: { taskId, eventType: 'completed', evidence: execRes.evidence, resultText: execRes.resultText },
        });
        await callBroker({
          pipePath,
          auth: srv.key,
          agent: s.agent,
          action: 'record_event',
          payload: { taskId, eventType: 'returned', evidence: execRes.evidence },
        });
        await callBroker({
          pipePath,
          auth: srv.key,
          agent: s.agent,
          action: 'room_post',
          payload: { roomId, content: `[完成回传] ${execRes.resultText}`, msgType: 'reply', expectReply: false },
        });

        const status = await callBroker({ pipePath, auth: srv.key, agent: 'keith', action: 'task_status', payload: { taskId } });
        assert.equal(status.data.task.exec_status, 'completed');
        assert.equal(status.data.task.reply_status, 'returned');
        // dispatched + delivered + accepted + running + completed + returned
        // (duplicate lifecycle reports from the caller are rejected by the state machine).
        assert.equal(status.data.events.length, 6);
        return { agent: s.agent, taskId, text: execRes.resultText, events: status.data.events.length };
      })
    );

    // 4. Verify Keith reads all 3 returned replies incrementally without triggering loops
    const feed = await callBroker({ pipePath, auth: srv.key, agent: 'keith', action: 'room_read', payload: { roomId } });
    assert.ok(feed.data.messages.length >= 4);
    console.log('GATE1_LIVE_MODELS:', JSON.stringify(models));
    console.log('GATE1_E2E_SUMMARY:', JSON.stringify(results));
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
