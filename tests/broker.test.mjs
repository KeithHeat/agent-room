import {adminToken} from './identity_fixture.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startBrokerServer } from './identity_fixture.mjs';
import { callBroker } from '../broker/client.mjs';

test('Named Pipe Broker: auth rejection, room_post, dispatch, 4-state evidence, cursor', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-broker-pipe-'));
  const pipePath = `\\\\.\\pipe\\LOCAL\\keith-broker-test-${crypto.randomBytes(6).toString('hex')}`;
  const srv = await startBrokerServer({ autoDispatch: false, baseDir: tmpDir, pipePath });

  try {
    // 1. Unauthorized must fail
    const bad = await callBroker({ pipePath, auth: '0'.repeat(64), agent: 'dsh', action: 'health' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'UNAUTHORIZED');

    // 2. Authorized health + register adapter
    const reg = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'register_adapter',
      payload: { capabilities: { steer: true, tray_execute: true } },
    });
    assert.equal(reg.ok, true);

    const health = await callBroker({ pipePath, auth: adminToken, agent: 'keith', action: 'health' });
    assert.equal(health.ok, true);
    assert.equal(health.data.agents.length, 3);
    const agy = health.data.agents.find((a) => a.agent === 'antigravity');
    assert.equal(agy.capabilities.steer, true);

    // 3. Room post + incremental cursor
    const p1 = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'dsh',
      action: 'room_post',
      payload: { roomId: 'room-1', content: '进度汇报，不唤醒任何家', msgType: 'notify' },
    });
    assert.equal(p1.ok, true);
    assert.deepEqual(p1.data.wakeups, []);

    const p2 = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'dsh',
      action: 'room_post',
      payload: { roomId: 'room-1', content: '@antigravity 请检查协议' },
    });
    assert.equal(p2.ok, true);
    assert.deepEqual(p2.data.wakeups, ['antigravity']);

    const r1 = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'room_read',
      payload: { roomId: 'room-1' },
    });
    assert.equal(r1.data.messages.length, 2);

    const r2 = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'room_read',
      payload: { roomId: 'room-1' },
    });
    assert.equal(r2.data.messages.length, 0);

    // 4. Task dispatch + 4-state real evidence
    const disp = await callBroker({
      pipePath,
      auth: adminToken,
      agent: 'keith',
      action: 'task_dispatch',
      payload: { roomId: 'room-1', targetAgent: 'antigravity', prompt: '跑一次冒烟', idempotencyKey: 'idem-1' },
    });
    assert.equal(disp.ok, true);
    const taskId = disp.data.taskId;

    const badEv = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'record_event',
      payload: { taskId, eventType: 'completed', evidence: {} },
    });
    assert.equal(badEv.ok, false);

    const goodEv = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'record_event',
      payload: {
        taskId,
        eventType: 'delivered',
        evidence: { pid: process.pid, timestamp: Date.now() },
      },
    });
    assert.equal(goodEv.ok, true);
    assert.equal(goodEv.data.exec_status, 'delivered');
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Named Pipe Broker autoDispatch: room_post and task_dispatch trigger dispatcher', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-broker-autodisp-'));
  const pipePath = `\\\\.\\pipe\\LOCAL\\keith-broker-autodisp-${crypto.randomBytes(6).toString('hex')}`;
  const wakeupCalls = [];
  const runTaskCalls = [];

  const srv = await startBrokerServer({
    baseDir: tmpDir,
    pipePath,
    autoDispatch: true,
    createDispatcher: () => ({
      dispatchWakeups(args) {
        wakeupCalls.push(args);
        return {
          dispatched: args.wakeups.map((agent) => ({ agent, taskId: `mock-${agent}`, wake: true })),
          waitAll: async () => [],
        };
      },
      async runTaskAsync(taskId) {
        runTaskCalls.push(taskId);
      },
    }),
  });

  try {
    // 1. room_post with @codex triggers dispatchWakeups
    const post = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'room_post',
      payload: { roomId: 'auto-room', content: '@codex 请确认自动调度' },
    });
    assert.equal(post.ok, true);
    assert.deepEqual(post.data.wakeups, ['codex']);
    assert.equal(post.data.dispatched.length, 1);
    assert.equal(post.data.dispatched[0].agent, 'codex');
    assert.equal(wakeupCalls.length, 1);
    assert.equal(wakeupCalls[0].roomId, 'auto-room');
    assert.deepEqual(wakeupCalls[0].wakeups, ['codex']);

    // 2. notify message does not trigger dispatchWakeups
    const notify = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'room_post',
      payload: { roomId: 'auto-room', content: '@codex 仅通知', msgType: 'notify' },
    });
    assert.equal(notify.ok, true);
    assert.equal(wakeupCalls.length, 1);

    // 3. task_dispatch triggers runTaskAsync via setImmediate
    const disp = await callBroker({
      pipePath,
      auth: srv.key,
      agent: 'antigravity',
      action: 'task_dispatch',
      payload: { roomId: 'auto-room', targetAgent: 'dsh', prompt: '测试自动派发', idempotencyKey: 'auto-dsh-1' },
    });
    assert.equal(disp.ok, true);
    assert.equal(disp.data.wake, true);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(runTaskCalls, [disp.data.taskId]);
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
