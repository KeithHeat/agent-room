import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createMailboxApp, memoryStorage } from '../cloud/mailbox_core.mjs';
import { d1Storage } from '../cloud/worker.mjs';
import { signedFetch } from '../cloud/outbound_client.mjs';

const SECRETS = {
  admin: 'a'.repeat(64),
  muse: 'b'.repeat(64),
  'pc-broker': 'c'.repeat(64),
};

function mockD1() {
  const db = new DatabaseSync(':memory:');
  const wrap = (sql) => {
    let args = [];
    const st = {
      bind(...a) { args = a; return st; },
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
      async run() {
        const info = db.prepare(sql).run(...args);
        return { results: [], meta: { changes: Number(info.changes || 0) } };
      },
      async _execBatch() {
        if (/^\s*SELECT/i.test(sql)) return st.all();
        return st.run();
      },
    };
    return st;
  };
  return {
    prepare: wrap,
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(await s._execBatch());
        return out;
      },
  };
}

for (const [label, makeStore] of [
  ['memory', async () => memoryStorage()],
  ['d1', async () => d1Storage(mockD1())],
]) {
  test(`Reverse @muse inbox & Cloud /board mirror (${label})`, async () => {
    const storage = await makeStore();
    const app = createMailboxApp(storage, { secrets: SECRETS });
    const baseUrl = 'https://mailbox.inferclaw.cloud';

    // 1. pc-broker enqueues @muse message (idempotent)
    const e1 = await signedFetch({
      baseUrl, method: 'POST', path: '/v1/muse/enqueue',
      body: { idempotencyKey: 'm-1', roomId: 'main-group', msgId: 57, sender: 'antigravity', content: '@muse 请看空间接入' },
      agent: 'pc-broker', secret: SECRETS['pc-broker'], fetchImpl: app.fetch,
    });
    assert.equal(e1.status, 200);
    const item1 = (await e1.json()).item;

    // 2. muse polls /v1/muse/inbox -> sees 1 pending item
    const p1 = await signedFetch({
      baseUrl, method: 'GET', path: '/v1/muse/inbox',
      agent: 'muse', secret: SECRETS.muse, fetchImpl: app.fetch,
    });
    assert.equal(p1.status, 200);
    const inbox1 = await p1.json();
    assert.equal(inbox1.count, 1);
    assert.equal(inbox1.items[0].id, item1.id);

    // 3. muse acks -> inbox becomes 0
    const ack = await signedFetch({
      baseUrl, method: 'POST', path: '/v1/muse/ack',
      body: { ids: [item1.id] },
      agent: 'muse', secret: SECRETS.muse, fetchImpl: app.fetch,
    });
    assert.equal(ack.status, 200);
    assert.equal((await ack.json()).acked, 1);

    const p2 = await signedFetch({
      baseUrl, method: 'GET', path: '/v1/muse/inbox',
      agent: 'muse', secret: SECRETS.muse, fetchImpl: app.fetch,
    });
    assert.equal((await p2.json()).count, 0);

    // 4. Cloud /board: unauth state 401 -> login -> cookie grants state 200
    const unauthState = await app.fetch(new Request(`${baseUrl}/board/state`));
    assert.equal(unauthState.status, 401);

    const syncRes = await signedFetch({
      baseUrl, method: 'POST', path: '/v1/board/sync',
      body: { rooms: [{ room_id: 'main-group', title: '主群' }], messages: [{ msg_id: 57, sender: 'antigravity', content: 'hi' }], tasks: [] },
      agent: 'pc-broker', secret: SECRETS['pc-broker'], fetchImpl: app.fetch,
    });
    assert.equal(syncRes.status, 200);

    const badLogin = await app.fetch(new Request(`${baseUrl}/board/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }),
    }));
    assert.equal(badLogin.status, 401);

    const goodLogin = await app.fetch(new Request(`${baseUrl}/board/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: SECRETS.admin }),
    }));
    assert.equal(goodLogin.status, 200);
    const cookie = goodLogin.headers.get('Set-Cookie').split(';')[0];

    let authedState = await app.fetch(new Request(`${baseUrl}/board/state`, { headers: { Cookie: cookie } }));
    assert.equal(authedState.status, 200);
    let snap = await authedState.json();
    assert.equal(snap.messages.length, 1);

    // Multi-room sync: the cloud mirror keeps every synced room, its recent messages and tasks.
    const multiSync = await signedFetch({
      baseUrl, method: 'POST', path: '/v1/board/sync',
      body: {
        rooms: [
          { room_id: 'main-group', title: '四家工作群（主群）', status: 'active', msg_count: 2, active_task_count: 1 },
          { room_id: 'room-b', title: '二号研发群', status: 'active', msg_count: 1, active_task_count: 1 },
        ],
        messages: [
          { msg_id: 57, room_id: 'main-group', sender: 'antigravity', content: 'hi main', created_at: 1000 },
          { msg_id: 59, room_id: 'main-group', sender: 'dsh', msg_type: 'dispatch', content: 'internal dispatch', created_at: 1002 },
          { msg_id: 58, room_id: 'room-b', sender: 'codex', content: 'hi beta', created_at: 1001 },
        ],
        tasks: [
          { task_id: 't-main', room_id: 'main-group', target_agent: 'codex', exec_status: 'queued' },
          { task_id: 't-beta', room_id: 'room-b', target_agent: 'dsh', exec_status: 'running' },
        ],
      },
      agent: 'pc-broker', secret: SECRETS['pc-broker'], fetchImpl: app.fetch,
    });
    assert.equal(multiSync.status, 200);
    authedState = await app.fetch(new Request(`${baseUrl}/board/state`, { headers: { Cookie: cookie } }));
    assert.equal(authedState.status, 200);
    snap = await authedState.json();
    assert.deepEqual(snap.rooms.map((room) => room.room_id), ['main-group', 'room-b']);
    assert.equal(snap.rooms.find((room) => room.room_id === 'room-b').msg_count, 1);
    assert.equal(snap.rooms.find((room) => room.room_id === 'main-group').active_task_count, 1);
    assert.equal(snap.messages.length, 3);
    assert.deepEqual(snap.messages.filter((m) => m.room_id === 'room-b').map((m) => m.content), ['hi beta']);
    assert.deepEqual(snap.tasks.map((t) => [t.task_id, t.room_id]), [['t-main', 'main-group'], ['t-beta', 'room-b']]);

    // Cloud board UI exposes a room selector and sends to the currently selected room.
    const pageRes = await app.fetch(new Request(baseUrl + '/board', { headers: { Cookie: cookie } }));
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('id="roomSel"'));
    assert.ok(pageHtml.includes('onchange="switchRoom(this.value)"'));
    assert.ok(pageHtml.includes("let selectedRoomId='';"));
    assert.ok(pageHtml.includes('function switchRoom(id)'));
    assert.ok(pageHtml.includes('const roomId=selectedRoomId;'));
    assert.ok(pageHtml.includes("body:JSON.stringify({roomId,content:c})"));
    assert.ok(pageHtml.includes('renderFeed(rooms)'));
    assert.equal(pageHtml.includes('main-group'), false, 'cloud board script must not hardcode main-group');

    async function boardPost(body, withCookie = true) {
      const headers = { 'Content-Type': 'application/json' };
      if (withCookie) headers.Cookie = cookie;
      const response = await app.fetch(new Request(baseUrl + '/board/post', { method: 'POST', headers, body: JSON.stringify(body) }));
      return { status: response.status, data: await response.json() };
    }
    assert.equal((await boardPost({ roomId: 'room-b', content: 'unauthorized' }, false)).status, 401);
    assert.equal((await boardPost({ content: 'no room' })).status, 400);
    assert.equal((await boardPost({ roomId: '   ', content: 'blank room' })).status, 400);
    assert.equal((await boardPost({ roomId: 'room-b', content: '' })).status, 400);
    assert.equal((await boardPost({ roomId: 'room-not-synced', content: 'unknown room' })).status, 404);

    const postBeta = await boardPost({ roomId: 'room-b', content: '@muse 来自二号群' });
    assert.equal(postBeta.status, 200);
    assert.equal(postBeta.data.ok, true);
    const betaTask = await storage.get(postBeta.data.taskId);
    assert.equal(betaTask.owner, 'muse');
    assert.equal(betaTask.status, 'queued');
    assert.equal(betaTask.payload.roomId, 'room-b');
    assert.equal(betaTask.payload.prompt, '@muse 来自二号群');

    const postMain = await boardPost({ roomId: 'main-group', content: '@muse 来自主群' });
    assert.equal(postMain.status, 200);
    const mainTask = await storage.get(postMain.data.taskId);
    assert.equal(mainTask.payload.roomId, 'main-group');
    assert.equal(mainTask.payload.prompt, '@muse 来自主群');
    assert.notEqual(mainTask.id, betaTask.id);
  });
}
