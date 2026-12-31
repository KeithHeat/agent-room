import {boardFetch} from './identity_fixture.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { startBrokerServer, BOARD_SYNC_LIMITS, collectBoardSyncSnapshot } from './identity_fixture.mjs';
import { createStore } from '../core/store.mjs';
import { createRouter } from '../core/router.mjs';
import { createTaskService } from '../broker/task_service.mjs';
import { startBoardHttpServer } from './identity_fixture.mjs';
import { resolveDshModelSpec, buildDshModelPatchYaml } from '../adapters/dsh/adapter.mjs';

test('Board HTTP UI (/board): serves HTML, state API, create room, emergency stop & resume', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-test-'));
  const pipePath = `\\\\.\\pipe\\LOCAL\\agent-room-test-${crypto.randomBytes(6).toString('hex')}`;
  const boardPort = 18900 + Math.floor(Math.random() * 900);
  const srv = await startBrokerServer({ baseDir: tmpDir, pipePath, enableBoard: true, boardPort });

  try {
    const base = `http://127.0.0.1:${boardPort}`;
    const html = await (await boardFetch(`${base}/board`)).text();
    // Pixel UI splits the former inline template into same-origin static files.
    const uiJs = await (await boardFetch(`${base}/app.js`)).text();
    const uiCss = await (await boardFetch(`${base}/styles.css`)).text();
    const uiBundle = `${html}\n${uiJs}\n${uiCss}`;
    assert.ok(html.includes('多 Agent 协作工作群'));
    for (const id of ['dshModel', 'agyModel', 'codexModel', 'agyEffort', 'codexEffort', 'dshEffort']) {
      assert.match(html, new RegExp(`<select id="${id}"(?:\\s|>)`), id);
    }
    assert.ok(html.includes('id="petStage"'));
    // Embedded iframe safe: no native prompt/alert; inline controls, toast, room routing and pop-out links.
    assert.equal(uiBundle.includes('prompt('), false);
    assert.equal(uiBundle.includes('alert('), false);
    assert.ok(html.includes('<title>AGENT ROOM'));
    for (const marker of ['id="newTopicInput"', 'id="toastStack"', 'id="btnRenameRoom"', 'id="roomTitleWrap"']) {
      assert.ok(html.includes(marker), marker);
    }
    assert.ok(uiJs.includes('target="_blank"'));
    assert.ok(uiJs.includes('/board?room='));
    assert.ok(uiJs.includes('URLSearchParams(window.location.search)'));
    assert.ok(uiJs.includes('PATCH'));
    assert.ok(uiJs.includes('msg_count') && uiJs.includes('active_task_count'));

    const spec1 = resolveDshModelSpec('deepseek-v4.1-flash-eco');
    assert.deepEqual(spec1, { provider: 'cscxigua', model: 'deepseek-v4.1-flash-eco' });
    const spec2 = resolveDshModelSpec('nth/deepseek-v4-pro');
    assert.deepEqual(spec2, { provider: 'nth', model: 'deepseek-v4-pro' });
    assert.ok(buildDshModelPatchYaml(spec2).includes('model: "deepseek-v4-pro"'));
    assert.throws(() => resolveDshModelSpec('bad\nmodel'));

    const st = await (await boardFetch(`${base}/api/state?roomId=main-group`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.agents.length, 3);

    const stopRes = await (
      await boardFetch(`${base}/api/rooms/main-group/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'main-group', content: '紧急停止' }),
      })
    ).json();
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.paused, true);

    const resRes = await (await boardFetch(`${base}/api/rooms/main-group/resume`, { method: 'POST' })).json();
    assert.equal(resRes.ok, true);
    assert.equal(resRes.status, 'active');
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('GET /api/dsh-models returns the live provider catalog and the board loads it', async () => {
  let catalog = [
    { id: 'qwenwork/deepseek-flash', provider: 'qwenwork', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
    { id: 'workbuddy-global/hy4flash-free', provider: 'workbuddy-global', model: 'hy4flash-free', label: 'Hy4 flash' },
  ];
  let calls = 0;
  const srv = await startBoardHttpServer({
    store: { ensureRoom() {}, all() { return []; } },
    router: {},
    dispatcher: {},
    port: 0,
    host: '127.0.0.1',
    fetchDshModels: async () => { calls += 1; return catalog; },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const first = await (await boardFetch(`${base}/api/dsh-models`)).json();
    assert.equal(first.ok, true);
    assert.deepEqual(first.models, catalog);
    assert.equal(calls, 1);

    catalog = [{ id: 'qwenwork/deepseek-v4-pro', provider: 'qwenwork', model: 'deepseek-v4-pro', label: 'Deepseek-V4-Pro' }];
    const second = await (await boardFetch(`${base}/api/dsh-models`)).json();
    assert.equal(second.ok, true);
    assert.deepEqual(second.models, catalog);
    assert.equal(calls, 2);

    // The model catalog loader lives in the linked same-origin app.js, not in the HTML document.
    const uiJs = await (await boardFetch(`${base}/app.js`)).text();
    assert.ok(uiJs.includes("const data = await api('/api/dsh-models');"));
    assert.ok(uiJs.includes("populateModelSelect('dshModel', entries);"));
    assert.ok(uiJs.includes('option.value = entry.id;'));
  } finally {
    await srv.close();
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await sleep(30);
  }
}

test('Board HTTP multi-room: create, rename, archive, counts and room isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-multiroom-test-'));
  const pipePath = '\\\\.\\pipe\\LOCAL\\agent-room-multiroom-test-' + crypto.randomBytes(6).toString('hex');
  const boardPort = 18900 + Math.floor(Math.random() * 900);
  const srv = await startBrokerServer({ baseDir: tmpDir, pipePath, enableBoard: true, boardPort });
  const base = 'http://127.0.0.1:' + boardPort;
  async function call(pathname, method = 'GET', body) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await boardFetch(base + pathname, init);
    return { status: res.status, data: await res.json() };
  }

  try {
    // Create rooms through the HTTP API.
    let res = await call('/api/rooms', 'POST', { roomId: 'room-alpha', title: '  Alpha 话题  ' });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.room.room_id, 'room-alpha');
    assert.equal(res.data.room.title, 'Alpha 话题');
    assert.equal(res.data.room.status, 'active');

    res = await call('/api/rooms', 'POST', { roomId: 'room-beta', title: 'Beta 话题' });
    assert.equal(res.status, 200);
    assert.equal(res.data.room.title, 'Beta 话题');

    // PATCH rename trims the title and persists it.
    res = await call('/api/rooms/room-alpha', 'PATCH', { title: '  Alpha 重命名  ' });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.room.title, 'Alpha 重命名');
    assert.equal(res.data.room.status, 'active');
    res = await call('/api/rooms/room-alpha', 'PATCH', { title: 'Alpha 二次改名' });
    assert.equal(res.status, 200);
    assert.equal(res.data.room.title, 'Alpha 二次改名');

    // Invalid PATCH payloads are rejected; unknown rooms return 404.
    for (const body of [{}, { title: '' }, { title: '   ' }, { title: 'x'.repeat(201) }, { title: 42 }, { status: 'paused' }, { status: 'deleted' }]) {
      res = await call('/api/rooms/room-alpha', 'PATCH', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.ok, false);
    }
    res = await call('/api/rooms/no-such-room', 'PATCH', { title: 'x' });
    assert.equal(res.status, 404);
    assert.equal(res.data.ok, false);

    // Archive and reactivate via PATCH; archived rooms reject posts.
    res = await call('/api/rooms/room-beta', 'PATCH', { status: 'archived' });
    assert.equal(res.status, 200);
    assert.equal(res.data.room.status, 'archived');
    let state = (await call('/api/state?roomId=room-beta')).data;
    assert.equal(state.rooms.length, 3);
    assert.equal(state.rooms.find((x) => x.room_id === 'room-beta').status, 'archived');
    assert.equal(state.rooms.find((x) => x.room_id === 'room-alpha').title, 'Alpha 二次改名');
    res = await call('/api/post', 'POST', { roomId: 'room-beta', sender: 'keith', content: 'should reject' });
    assert.equal(res.status, 409);
    assert.equal(res.data.ok, false);
    assert.throws(() => srv.router.postMessage({ roomId: 'room-beta', sender: 'keith', content: 'still rejected' }), /archived/);
    res = await call('/api/rooms/room-beta', 'PATCH', { status: 'active' });
    assert.equal(res.status, 200);
    assert.equal(res.data.room.status, 'active');

    // Post to each room; messages must stay in their own room.
    for (const [roomId, content] of [['room-alpha', 'alpha only message'], ['room-beta', 'beta only message'], ['main-group', 'main only message']]) {
      res = await call('/api/post', 'POST', { roomId, sender: 'keith', content });
      assert.equal(res.status, 200, content);
      assert.equal(res.data.ok, true, content);
    }

    // Tasks in each room; the cancelled alpha task must not count as active.
    const evidence = () => ({ timestamp: Date.now(), pid: process.pid });
    const tAlpha = srv.store.createTask({ roomId: 'room-alpha', originAgent: 'keith', targetAgent: 'codex', prompt: 'alpha task only' });
    const tAlphaDone = srv.store.createTask({ roomId: 'room-alpha', originAgent: 'keith', targetAgent: 'dsh', prompt: 'alpha finished task' });
    srv.store.recordEvent({ taskId: tAlphaDone.task_id, eventType: 'delivered', evidence: evidence() });
    srv.store.recordEvent({ taskId: tAlphaDone.task_id, eventType: 'cancelled', evidence: evidence() });
    const tBeta = srv.store.createTask({ roomId: 'room-beta', originAgent: 'keith', targetAgent: 'dsh', prompt: 'beta task only' });
    const tMain = srv.store.createTask({ roomId: 'main-group', originAgent: 'keith', targetAgent: 'codex', prompt: 'main task only' });

    state = (await call('/api/state?roomId=room-alpha')).data;
    assert.equal(state.ok, true);
    assert.equal(state.rooms.length, 3);
    const byId = Object.fromEntries(state.rooms.map((room) => [room.room_id, room]));
    assert.equal(byId['main-group'].msg_count, 1);
    assert.equal(byId['main-group'].active_task_count, 1);
    assert.equal(byId['room-alpha'].msg_count, 1);
    assert.equal(byId['room-alpha'].active_task_count, 1);
    assert.equal(byId['room-beta'].msg_count, 1);
    assert.equal(byId['room-beta'].active_task_count, 1);
    assert.deepEqual(state.messages.map((m) => m.content), ['alpha only message']);
    assert.equal(state.messages.every((m) => m.room_id === 'room-alpha'), true);
    assert.deepEqual(new Set(state.tasks.map((t) => t.task_id)), new Set([tAlpha.task_id, tAlphaDone.task_id]));
    assert.equal(state.tasks.every((t) => t.room_id === 'room-alpha'), true);

    state = (await call('/api/state?roomId=room-beta')).data;
    assert.deepEqual(state.messages.map((m) => m.content), ['beta only message']);
    assert.equal(state.messages.every((m) => m.room_id === 'room-beta'), true);
    assert.deepEqual(state.tasks.map((t) => t.task_id), [tBeta.task_id]);
    assert.equal(state.tasks.every((t) => t.room_id === 'room-beta'), true);

    state = (await call('/api/state?roomId=main-group')).data;
    assert.equal(state.messages.some((m) => m.room_id !== 'main-group'), false);
    assert.equal(state.tasks.every((t) => t.room_id === 'main-group'), true);
    assert.deepEqual(new Set(state.tasks.map((t) => t.task_id)), new Set([tMain.task_id]));

    // Archiving preserves history; reactivating allows posting again.
    res = await call('/api/rooms/room-alpha', 'PATCH', { status: 'archived' });
    assert.equal(res.status, 200);
    res = await call('/api/post', 'POST', { roomId: 'room-alpha', sender: 'keith', content: 'blocked while archived' });
    assert.equal(res.status, 409);
    state = (await call('/api/state?roomId=room-alpha')).data;
    assert.equal(state.rooms.find((room) => room.room_id === 'room-alpha').status, 'archived');
    assert.equal(state.messages.length, 1);
    res = await call('/api/rooms/room-alpha', 'PATCH', { status: 'active' });
    assert.equal(res.status, 200);
    assert.equal(res.data.room.status, 'active');
    res = await call('/api/post', 'POST', { roomId: 'room-alpha', sender: 'keith', content: 'alpha after reactivation' });
    assert.equal(res.status, 200);
    state = (await call('/api/state?roomId=room-alpha')).data;
    assert.equal(state.messages.length, 2);
    assert.equal(state.rooms.find((room) => room.room_id === 'room-alpha').status, 'active');
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Board HTTP default room: skips newer archived, ranks visible messages and tasks, and isolates cache by resolved room', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-recent-room-test-'));
  const store = createStore(path.join(tmpDir, 'broker.db'));
  const router = createRouter(store);
  const dispatcher = { scheduler: { drainAll() {} } };
  const taskService = createTaskService({ store, router, dispatcher, outbox: { requestFlush() {} } });
  const srv = await startBoardHttpServer({ store, router, dispatcher, taskService, port: 0 });
  const base = 'http://127.0.0.1:' + srv.port;
  const BASE = 1800000000000;
  const addMessage = (roomId, msgType, createdAt, content) => {
    store.run('INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,created_at) VALUES(?,?,?,?,?,?,?)', roomId, 'keith', '[]', msgType, content, 0, createdAt);
  };
  const getState = async (query = '') => (await boardFetch(base + '/api/state' + query)).json();
  try {
    for (const roomId of ['room-msg01', 'room-task1', 'archived01']) store.ensureRoom(roomId, '话题 ' + roomId);
    store.run('UPDATE rooms SET created_at=? WHERE room_id=?', BASE + 100, 'main-group');
    store.run('UPDATE rooms SET created_at=? WHERE room_id=?', BASE, 'room-msg01');
    store.run('UPDATE rooms SET created_at=? WHERE room_id=?', BASE + 200, 'room-task1');
    store.run('UPDATE rooms SET created_at=? WHERE room_id=?', BASE + 9000, 'archived01');
    addMessage('main-group', 'chat', BASE + 1000, 'main visible only');
    addMessage('room-msg01', 'chat', BASE + 2000, 'recent visible only');
    addMessage('archived01', 'chat', BASE + 9000, 'newest but archived');
    for (const hidden of ['queue', 'dispatch', 'steer']) addMessage('room-task1', hidden, BASE + 8000, 'hidden ' + hidden);
    const archived = await boardFetch(base + '/api/rooms/archived01', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'archived' }) });
    assert.equal(archived.status, 200);

    const firstRes = await boardFetch(base + '/api/state');
    assert.equal(firstRes.status, 200);
    const defaultEtag = firstRes.headers.get('etag');
    assert.match(String(defaultEtag), /^"r\d+-[0-9a-f]{16}"$/);
    let state = await firstRes.json();
    assert.equal(state.roomId, 'room-msg01', 'omitted roomId skips the newer archived room');
    assert.deepEqual(state.rooms.map((room) => room.room_id), ['archived01', 'room-msg01', 'main-group', 'room-task1']);
    assert.deepEqual(state.messages.map((message) => message.content), ['recent visible only']);
    let byId = Object.fromEntries(state.rooms.map((room) => [room.room_id, room]));
    assert.equal(byId.archived01.last_msg_at, BASE + 9000);
    assert.equal(byId.archived01.last_activity_at, BASE + 9000);
    assert.equal(byId['room-msg01'].last_msg_at, BASE + 2000);
    assert.equal(byId['room-msg01'].last_task_at, 0);
    assert.equal(byId['room-msg01'].last_activity_at, BASE + 2000);
    assert.equal(byId['main-group'].last_activity_at, BASE + 1000);
    assert.equal(byId['room-task1'].msg_count, 0, 'queue, dispatch and steer are not visible messages');
    assert.equal(byId['room-task1'].last_msg_at, 0);
    assert.equal(byId['room-task1'].last_activity_at, BASE + 200, 'no activity falls back to room createdAt');

    let res = await boardFetch(base + '/api/state?roomId=main-group', { headers: { 'If-None-Match': defaultEtag } });
    const mainEtag = res.headers.get('etag');
    assert.equal(res.status, 200, 'an ETag for a same-length resolved room must not satisfy an explicit main-group request');
    assert.notEqual(mainEtag, defaultEtag);
    state = await res.json();
    assert.equal(state.roomId, 'main-group');
    assert.deepEqual(state.messages.map((message) => message.content), ['main visible only']);
    assert.equal(state.tasks.length, 0);

    res = await boardFetch(base + '/api/state?roomId=room-msg01', { headers: { 'If-None-Match': defaultEtag } });
    assert.equal(res.status, 304, 'explicit and omitted requests share the cache only after resolving to the same room');
    res = await boardFetch(base + '/api/state?roomId=');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).roomId, 'room-msg01', 'empty roomId also resolves by recent activity');

    const task = store.createTask({ roomId: 'room-task1', originAgent: 'keith', targetAgent: 'codex', prompt: 'new task without any visible message' });
    store.run('UPDATE tasks SET created_at=? WHERE task_id=?', BASE + 5000, task.task_id);
    state = await getState();
    assert.equal(state.roomId, 'room-task1', 'a new task with no new message makes its room the default');
    assert.equal(state.messages.length, 0);
    assert.deepEqual(state.tasks.map((item) => item.task_id), [task.task_id]);
    byId = Object.fromEntries(state.rooms.map((room) => [room.room_id, room]));
    assert.equal(byId['room-task1'].last_task_at, BASE + 5000);
    assert.equal(byId['room-task1'].last_msg_at, 0);
    assert.equal(byId['room-task1'].last_activity_at, BASE + 5000);
    assert.deepEqual(state.rooms.slice(0, 2).map((room) => room.room_id), ['archived01', 'room-task1']);

    for (const roomId of ['main-group', 'room-msg01', 'room-task1']) {
      const response = await boardFetch(base + '/api/rooms/' + roomId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'archived' }) });
      assert.equal(response.status, 200, roomId);
    }
    state = await getState();
    assert.equal(state.roomId, 'archived01', 'with no non-archived room, the most active archived room is the fallback');
    state = await getState('?roomId=main-group');
    assert.equal(state.roomId, 'main-group', 'explicit archived roomId remains honored');
    assert.deepEqual(state.messages.map((message) => message.content), ['main visible only']);
  } finally {
    await srv.close();
    store.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Broker cloud board sync mirrors every active room to /v1/board/sync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-cloud-sync-test-'));
  const pipePath = '\\\\.\\pipe\\LOCAL\\agent-room-cloud-sync-test-' + crypto.randomBytes(6).toString('hex');
  const captured = [];
  const fakeCloud = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      if (req.method === 'POST' && req.url === '/v1/board/sync' && body) captured.push({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tasks: [], updatedAt: Date.now() }));
    });
  });
  await new Promise((resolve, reject) => { fakeCloud.once('error', reject); fakeCloud.listen(0, '127.0.0.1', resolve); });
  let srv = null;
  try {
    const cloudPort = fakeCloud.address().port;
    fs.mkdirSync(path.join(tmpDir, 'cloud'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'cloud', 'config.json'), JSON.stringify({ mailboxUrl: 'http://127.0.0.1:' + cloudPort }));
    fs.writeFileSync(path.join(tmpDir, 'secrets', 'cloud-secrets.json'), JSON.stringify({ secrets: { 'pc-broker': 'c'.repeat(64) } }));
    const boardPort = 18900 + Math.floor(Math.random() * 900);
    srv = await startBrokerServer({ baseDir: tmpDir, pipePath, enableBoard: true, autoDispatch: false, boardPort, boardSyncIntervalMs: 50 });
    const store = srv.store;
    store.ensureRoom('main-group', '四家工作群（主群）');
    store.ensureRoom('room-alpha', 'Alpha 话题');
    store.ensureRoom('room-beta', 'Beta 话题');
    store.ensureRoom('room-archived', '归档话题');
    store.run("UPDATE rooms SET status='archived' WHERE room_id='room-archived'");

    srv.router.postMessage({ roomId: 'main-group', sender: 'keith', content: 'main cloud hello' });
    srv.router.postMessage({ roomId: 'room-alpha', sender: 'keith', content: 'alpha cloud hello' });
    srv.router.postMessage({ roomId: 'room-beta', sender: 'keith', content: 'beta cloud hello' });
    const now = Date.now();
    store.run('INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,created_at) VALUES(?,?,?,?,?,?,?)', 'room-archived', 'keith', '[]', 'chat', 'archived secret', 0, now);
    const tMain = store.createTask({ roomId: 'main-group', originAgent: 'keith', targetAgent: 'codex', prompt: 'main cloud task' });
    const tAlpha = store.createTask({ roomId: 'room-alpha', originAgent: 'keith', targetAgent: 'codex', prompt: 'alpha cloud task' });
    const tBeta = store.createTask({ roomId: 'room-beta', originAgent: 'keith', targetAgent: 'dsh', prompt: 'beta cloud task' });
    const tArchived = store.createTask({ roomId: 'room-archived', originAgent: 'keith', targetAgent: 'codex', prompt: 'archived secret task' });

    const match = await waitFor(() => captured.find(({ body }) => {
      const ids = new Set(body.rooms.map((room) => room.room_id));
      const contents = new Set(body.messages.map((m) => m.content));
      const taskIds = new Set(body.tasks.map((t) => t.task_id));
      return ids.has('main-group') && ids.has('room-alpha') && ids.has('room-beta') && !ids.has('room-archived') &&
        contents.has('main cloud hello') && contents.has('alpha cloud hello') && contents.has('beta cloud hello') &&
        taskIds.has(tMain.task_id) && taskIds.has(tAlpha.task_id) && taskIds.has(tBeta.task_id);
    }));
    const snap = match.body;
    assert.equal(match.headers['x-agent'], 'pc-broker');
    assert.deepEqual(snap.rooms.map((room) => room.room_id).sort(), ['main-group', 'room-alpha', 'room-beta']);
    assert.equal(snap.rooms.every((room) => room.status === 'active'), true);
    assert.deepEqual(new Set(snap.messages.filter((m) => m.room_id !== 'dispatch').map((m) => m.room_id)), new Set(['main-group', 'room-alpha', 'room-beta']));
    assert.equal(snap.messages.some((m) => m.content === 'archived secret'), false);
    assert.deepEqual(new Set(snap.tasks.map((task) => task.task_id)), new Set([tMain.task_id, tAlpha.task_id, tBeta.task_id]));
    assert.equal(snap.tasks.some((task) => task.task_id === tArchived.task_id || task.room_id === 'room-archived'), false);
    assert.ok(snap.messages.length <= BOARD_SYNC_LIMITS.messages);
    assert.ok(snap.tasks.length <= BOARD_SYNC_LIMITS.tasks);
  } finally {
    if (srv) await srv.close();
    await new Promise((resolve) => fakeCloud.close(resolve));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('collectBoardSyncSnapshot bounds rooms, recent messages and tasks per room and globally', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-sync-bounds-test-'));
  const limits = BOARD_SYNC_LIMITS;
  const store = createStore(path.join(tmpDir, 'bounds.db'));
  try {
    const ids = [];
    const base = Date.now();
    for (let i = 0; i < limits.rooms + 3; i++) {
      const roomId = 'room-' + String(i).padStart(2, '0');
      ids.push(roomId);
      store.ensureRoom(roomId, '话题 ' + roomId);
      for (let j = 0; j < limits.messagesPerRoom + 10; j++) {
        store.run('INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,created_at) VALUES(?,?,?,?,?,?,?)', roomId, 'keith', '[]', 'chat', roomId + '-message-' + j, 0, base + i * 1000 + j);
      }
      for (let j = 0; j < limits.tasksPerRoom + 5; j++) {
        store.createTask({ roomId, originAgent: 'keith', targetAgent: 'codex', prompt: roomId + '-task-' + j });
      }
    }
    const snap = collectBoardSyncSnapshot(store);
    assert.equal(snap.rooms.length, limits.rooms);
    assert.equal(snap.rooms.every((room) => ids.includes(room.room_id) && room.status === 'active'), true);
    assert.equal(snap.messages.length, limits.messages);
    assert.equal(snap.tasks.length, limits.tasks);
    const roomIds = new Set(snap.rooms.map((room) => room.room_id));
    assert.equal(snap.messages.every((m) => roomIds.has(m.room_id)), true);
    assert.equal(snap.tasks.every((t) => roomIds.has(t.room_id)), true);
    const messageCounts = {};
    for (const m of snap.messages) messageCounts[m.room_id] = (messageCounts[m.room_id] || 0) + 1;
    assert.equal(Object.values(messageCounts).every((count) => count <= limits.messagesPerRoom), true);
    const taskCounts = {};
    for (const t of snap.tasks) taskCounts[t.room_id] = (taskCounts[t.room_id] || 0) + 1;
    assert.equal(Object.values(taskCounts).every((count) => count <= limits.tasksPerRoom), true);
    const keptMsgIds = new Set(snap.messages.map((m) => m.msg_id));
    for (const roomId of Object.keys(messageCounts)) {
      const newest = store.get('SELECT MAX(msg_id) AS mx FROM messages WHERE room_id=?', roomId).mx;
      assert.ok(keptMsgIds.has(newest), 'keeps newest message for ' + roomId);
    }
    assert.equal(snap.messages.some((m) => /-message-(0|1|2|3|4|5|6|7|8|9)$/.test(m.content)), false, 'drops older messages beyond per-room cap');
  } finally {
    try { store.db.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
