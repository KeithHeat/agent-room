import {boardFetch} from './identity_fixture.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../core/store.mjs';
import { createRouter } from '../core/router.mjs';
import { startBoardHttpServer } from './identity_fixture.mjs';

test('Board HTTP session default room: DSH binding lookup, precedence, fallback and cache isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-session-room-test-'));
  const store = createStore(path.join(tmpDir, 'broker.db'));
  const router = createRouter(store);
  const dispatcher = { scheduler: { drainAll() {} } };
  const BASE = 1800000000000;
  const srv = await startBoardHttpServer({ store, router, dispatcher, port: 0 });
  const base = 'http://127.0.0.1:' + srv.port;
  const setRoomTime = (roomId, createdAt) => store.run('UPDATE rooms SET created_at=? WHERE room_id=?', createdAt, roomId);
  const addMessage = (roomId, createdAt, content) => store.run('INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,created_at) VALUES(?,?,?,?,?,?,?)', roomId, 'keith', '[]', 'chat', content, 0, createdAt);
  const bind = (roomId, agent, sessionId) => store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)', roomId, agent, sessionId, 'model-test', 'D:\\Workspace', BASE);
  const getState = async (query = '', headers = {}) => {
    const res = await boardFetch(base + '/api/state' + query, { headers });
    return { status: res.status, etag: res.headers.get('etag'), body: res.status === 304 ? null : await res.json() };
  };
  try {
    for (const roomId of ['room-explicit', 'room-bound-a', 'room-bound-b', 'room-bound-special', 'room-other-agent', 'room-shared-old', 'room-shared-archived', 'room-bound-archived']) store.ensureRoom(roomId, '话题 ' + roomId);
    setRoomTime('main-group', BASE - 10000);
    setRoomTime('room-explicit', BASE + 100);
    setRoomTime('room-bound-a', BASE + 200);
    setRoomTime('room-bound-b', BASE + 300);
    setRoomTime('room-bound-special', BASE + 350);
    setRoomTime('room-other-agent', BASE + 400);
    setRoomTime('room-shared-old', BASE + 150);
    setRoomTime('room-shared-archived', BASE + 250);
    setRoomTime('room-bound-archived', BASE + 500);
    addMessage('main-group', BASE - 5000, 'main message');
    addMessage('room-explicit', BASE + 9000, 'newest visible message');
    addMessage('room-bound-a', BASE + 3000, 'bound a message');
    addMessage('room-bound-b', BASE + 5000, 'bound b message');
    addMessage('room-bound-special', BASE + 2000, 'bound special message');
    addMessage('room-other-agent', BASE + 7000, 'other agent bound message');
    addMessage('room-shared-old', BASE + 1000, 'shared older message');
    addMessage('room-shared-archived', BASE + 8500, 'shared archived message');
    addMessage('room-bound-archived', BASE + 8000, 'archived bound message');
    store.run("UPDATE rooms SET status='archived' WHERE room_id IN ('room-shared-archived','room-bound-archived')");

    bind('room-bound-a', 'dsh', 'sess-a');
    bind('room-bound-special', 'dsh', 'desk/session 1');
    bind('room-other-agent', 'codex', 'sess-a');
    bind('room-bound-b', 'codex', 'codex-only-session');
    for (const roomId of ['room-bound-b', 'room-shared-old', 'room-shared-archived']) bind(roomId, 'dsh', 'sess-shared');
    bind('room-bound-archived', 'dsh', 'sess-arch-only');

    const recent = await getState();
    assert.equal(recent.status, 200);
    assert.equal(recent.body.roomId, 'room-explicit', 'without a sessionId the most recently active room still wins');
    assert.match(String(recent.etag), /^"r\d+-[0-9a-f]{16}"$/);

    const boundA = await getState('?sessionId=sess-a');
    assert.equal(boundA.status, 200);
    assert.equal(boundA.body.roomId, 'room-bound-a', 'a DSH session opens its bound room even when newer rooms exist');
    assert.deepEqual(boundA.body.messages.map((message) => message.content), ['bound a message']);
    assert.notEqual(boundA.etag, recent.etag, 'the cache and ETag are scoped to the resolved room');
    assert.equal((await getState('?sessionId=sess-a')).etag, boundA.etag);
    assert.equal((await getState('?sessionId=' + encodeURIComponent('desk/session 1'))).body.roomId, 'room-bound-special', 'session ids with slash and space survive URL decoding');
    assert.equal((await getState('?sessionId=' + encodeURIComponent('  sess-a  '))).body.roomId, 'room-bound-a', 'surrounding whitespace is ignored');

    const shared = await getState('?sessionId=sess-shared');
    assert.equal(shared.body.roomId, 'room-bound-b', 'multiple bindings choose the most recently active non-archived room');
    assert.deepEqual(shared.body.messages.map((message) => message.content), ['bound b message']);
    assert.notEqual(shared.etag, boundA.etag);
    assert.equal((await getState('?sessionId=sess-shared', { 'If-None-Match': shared.etag })).status, 304);
    assert.equal((await getState('?sessionId=sess-a', { 'If-None-Match': shared.etag })).status, 200, 'another session room ETag cannot satisfy this request');
    assert.equal((await getState('?sessionId=sess-a', { 'If-None-Match': boundA.etag })).status, 304);

    const explicit = await getState('?roomId=room-explicit&sessionId=sess-shared');
    assert.equal(explicit.body.roomId, 'room-explicit', 'an explicit room wins over a bound session');
    assert.deepEqual(explicit.body.messages.map((message) => message.content), ['newest visible message']);
    assert.equal((await getState('?roomId=room-bound-archived&sessionId=sess-a')).body.roomId, 'room-bound-archived', 'an explicit archived room is still honored');

    const archivedOnly = await getState('?sessionId=sess-arch-only');
    assert.equal(archivedOnly.body.roomId, 'room-bound-archived', 'a session bound only to archived rooms opens its archive');
    assert.notEqual(archivedOnly.etag, shared.etag);

    for (const query of ['?sessionId=unknown-session', '?sessionId=codex-only-session', '?sessionId=%20%20', '?sessionId=']) {
      const fallback = await getState(query);
      assert.equal(fallback.status, 200, query);
      assert.equal(fallback.body.roomId, 'room-explicit', query + ' falls back to the recently active non-archived room');
      assert.equal(fallback.etag, recent.etag, query + ' shares the resolved fallback cache entry');
    }

    // Rebinding changes resolution and invalidates the cached state through the store revision.
    store.run("UPDATE topic_bindings SET native_session_id='sess-moved' WHERE room_id='room-bound-b' AND agent='dsh'");
    const moved = await getState('?sessionId=sess-moved');
    assert.equal(moved.body.roomId, 'room-bound-b');
    assert.notEqual(moved.etag, shared.etag);
    const afterMove = await getState('?sessionId=sess-shared');
    assert.equal(afterMove.body.roomId, 'room-shared-old', 'after rebinding, the remaining active binding is selected');
    assert.notEqual(afterMove.etag, boundA.etag);
  } finally {
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
