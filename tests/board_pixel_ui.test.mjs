import {adminToken} from './identity_fixture.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createStore } from '../core/store.mjs';
import { createRouter } from '../core/router.mjs';
import { createTaskService } from '../broker/task_service.mjs';
import { startBoardHttpServer } from './identity_fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_DIR = path.join(ROOT, 'broker', 'board-ui');
const ASSET_DIR = path.join(ROOT, 'broker', 'assets');
const APP_SOURCE = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8');

function rawRequest(port, requestPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withPixelBoard(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-ui-http-'));
  const store = createStore(path.join(dir, 'broker.db'));
  const router = createRouter(store);
  const dispatcher = { scheduler: { drainAll() {} } };
  const taskService = createTaskService({ store, router, dispatcher, outbox: { requestFlush() {} } });
  const srv = await startBoardHttpServer({ store, router, dispatcher, taskService, port: 0 });
  try {
    await run(srv.port);
  } finally {
    await srv.close();
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

test('Pixel UI static routes: same-origin MIME, exact files, ETag/304 and cwd independence', async () => {
  const entries = [
    { url: '/', rel: 'broker/board-ui/index.html', type: 'text/html; charset=utf-8' },
    { url: '/styles.css', rel: 'broker/board-ui/styles.css', type: 'text/css; charset=utf-8' },
    { url: '/app.js', rel: 'broker/board-ui/app.js', type: 'text/javascript; charset=utf-8' },
    { url: '/dual-mascot-rig.js', rel: 'broker/board-ui/dual-mascot-rig.js', type: 'text/javascript; charset=utf-8' },
    { url: '/assets/muse.jpg', rel: 'broker/assets/muse.jpg', type: 'image/jpeg' },
    { url: '/assets/antigravity.jpg', rel: 'broker/assets/antigravity.jpg', type: 'image/jpeg' },
    { url: '/assets/codex.jpg', rel: 'broker/assets/codex.jpg', type: 'image/jpeg' },
    { url: '/assets/dsh.jpg', rel: 'broker/assets/dsh.jpg', type: 'image/jpeg' },
  ];
  const expectedHashes = {
    'broker/assets/muse.jpg': '3aa3b63160db465d53027c85ff97c186804ffccc525c0c33220b7d795f3bbcd7',
    'broker/assets/antigravity.jpg': '8506a51be2408c80b8955dfbacf3f0e5256bb9e9cf050c99cb84b730834c1d2a',
    'broker/assets/codex.jpg': '62511ef8af8453af3d7bfc2d64d997298c09f70baf1eac8ba4bcd40786899a14',
    'broker/assets/dsh.jpg': '4b5abb505309a3ceba6f25ea0fc05952d51b4c1b116ea69d9f13622df4e756d6',
  };
  for (const entry of entries) entry.bytes = fs.readFileSync(path.join(ROOT, entry.rel));
  for (const [rel, digest] of Object.entries(expectedHashes)) {
    const bytes = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), digest, rel);
    assert.deepEqual(bytes, fs.readFileSync(path.join(ASSET_DIR, path.basename(rel))));
  }
  await withPixelBoard(async (port) => {
    const oldCwd = process.cwd();
    process.chdir(os.tmpdir());
    try {
      for (const entry of entries) {
        const res = await rawRequest(port, entry.url);
        assert.equal(res.status, 200, entry.url);
        assert.equal(res.headers['content-type'], entry.type, entry.url);
        assert.equal(res.headers['x-content-type-options'], 'nosniff', entry.url);
        assert.equal(res.headers['cache-control'], entry.url.startsWith('/assets/') ? 'public, max-age=3600' : 'no-cache', entry.url);
        assert.deepEqual(res.body, entry.bytes, `${entry.url} must serve the on-disk file byte-for-byte`);
        assert.match(String(res.headers.etag), /^"[0-9a-f]{64}"$/, entry.url);
        entry.etag = res.headers.etag;

        const hit = await rawRequest(port, entry.url, { headers: { 'If-None-Match': entry.etag } });
        assert.equal(hit.status, 304, `${entry.url} If-None-Match`);
        assert.equal(hit.headers.etag, entry.etag);
        assert.equal(hit.body.length, 0);
        const miss = await rawRequest(port, entry.url, { headers: { 'If-None-Match': '"not-the-etag"' } });
        assert.equal(miss.status, 200, `${entry.url} mismatched If-None-Match`);
        assert.deepEqual(miss.body, entry.bytes);
      }
    } finally {
      process.chdir(oldCwd);
    }
    const index = entries[0];
    for (const alias of ['/board', '/board?room=main-group', '/?room=main-group']) {
      const res = await rawRequest(port, alias);
      assert.equal(res.status, 200, alias);
      assert.equal(res.headers['content-type'], 'text/html; charset=utf-8', alias);
      assert.equal(res.headers.etag, index.etag, alias);
      assert.deepEqual(res.body, index.bytes, alias);
      const cached = await rawRequest(port, alias, { headers: { 'If-None-Match': index.etag } });
      assert.equal(cached.status, 304, alias);
    }
    const listMatch = await rawRequest(port, '/app.js', { headers: { 'If-None-Match': `"other", ${entries.find((e) => e.rel.endsWith('app.js')).etag}` } });
    assert.equal(listMatch.status, 304);
    const weakMatch = await rawRequest(port, '/styles.css', { headers: { 'If-None-Match': `W/${entries.find((e) => e.rel.endsWith('styles.css')).etag}` } });
    assert.equal(weakMatch.status, 304);
    const head = await rawRequest(port, '/dual-mascot-rig.js', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(head.body.length, 0);
    const post = await rawRequest(port, '/app.js', { method: 'POST', headers: { Authorization: 'Bearer '+adminToken, 'Content-Type': 'text/plain' } });
    assert.equal(post.status, 404);
  });
});

test('Pixel UI static boundary: missing files, directories and traversal never return bytes', async () => {
  await withPixelBoard(async (port) => {
    const missing = [
      '/missing.css', '/favicon.ico', '/index.htm', '/board/extra', '/assets/', '/assets/missing.jpg', '/assets/muse.jpg/extra',
      '/broker/board_http.mjs', '/package.json', '/data/broker.db',
      '/assets/./identity_fixture.mjs', '/assets/../../package.json', '/styles.css/./identity_fixture.mjs',
      '/assets/%2e%2e%2fbroker%2fboard_http.mjs', '/assets/..%2f..%2fpackage.json', '/assets/..%5c..%5cpackage.json',
      '/assets/%252e%252e%252fpackage.json', '/assets/%2e%2e/muse.jpg', '/assets/..%2fmuse.jpg',
      '/assets/muse.jpg%00.js', '/assets/muse.jpg%00', '/app.js%00.css', '/styles.css%2f..%2fbroker%2fboard_http.mjs',
      '/assets/%2e%2e%2f..%2fdata%2fbroker.db', '/assets/..\\..\\broker\\board_http.mjs',
    ];
    for (const requestPath of missing) {
      const res = await rawRequest(port, requestPath);
      assert.equal(res.status, 404, requestPath);
      const text = res.body.toString('latin1');
      assert.equal(text.includes('startBoardHttpServer'), false, requestPath);
      assert.equal(text.includes('"name": "agent-broker"'), false, requestPath);
      assert.equal(text.startsWith('SQLite format 3'), false, requestPath);
      assert.equal(res.headers['content-type'], 'application/json; charset=utf-8', requestPath);
    }
    // A literal same-directory dot segment is normalized to the existing asset, not treated as another path.
    const canonical = await rawRequest(port, '/assets/./muse.jpg');
    assert.equal(canonical.status, 200);
    assert.deepEqual(canonical.body, fs.readFileSync(path.join(ASSET_DIR, 'muse.jpg')));
  });
});

test('Pixel UI assets and key controls ship in the adapted production files', () => {
  const html = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(UI_DIR, 'styles.css'), 'utf8');
  const rig = fs.readFileSync(path.join(UI_DIR, 'dual-mascot-rig.js'), 'utf8');
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css"\/>/);
  assert.match(html, /<script src="\.\/dual-mascot-rig\.js"><\/script>\s*<script src="\.\/app\.js"><\/script>/);
  assert.equal((html.match(/<script\b/g) || []).length, 2);
  for (const id of ['newTopicBtn', 'newTopicInput', 'toggleArchBtn', 'roomTitleWrap', 'btnRenameRoom', 'petStage', 'atMenu', 'mentionBar', 'msgInput', 'sendBtn', 'toastStack', 'taskList', 'roomList', 'msgList']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /id="(btnRight|stopBtn|stopLabel|taskBtnCnt)"/);
  for (const id of ['agyModel', 'agyEffort', 'codexModel', 'codexEffort', 'dshModel', 'dshEffort']) {
    assert.match(html, new RegExp(`<select id="${id}"[\\s>]`), id);
  }
  for (const copy of ['隐藏归档', 'HOLD RESUME 600MS', 'Ctrl+&#8629;', 'sendBtn']) assert.ok(html.includes(copy), copy);
  for (const asset of ['muse.jpg', 'antigravity.jpg', 'codex.jpg', 'dsh.jpg']) {
    assert.ok(APP_SOURCE.includes(`./assets/${asset}`), asset);
  }
  assert.equal((APP_SOURCE.match(/\.\/assets\/[a-z]+\.jpg/g) || []).length, 4);
  assert.match(css, /\.mbar\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.mbar\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.arch-toggle/);
  assert.match(css, /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)\s*!important/);
  assert.ok(rig.includes('function mountDualMascotStage(hostEl, options = {})'));
  for (const method of ['setState(next = {})', 'notify: handleNotify', 'onUserType(text = \'\')', 'dispose() {', 'destroy() { this.dispose(); }']) assert.ok(rig.includes(method), method);
  assert.equal(rig.includes('setCustomRenderer'), false);
  assert.equal(APP_SOURCE.includes('setCustomRenderer'), false);
  assert.equal(html.includes('BOARD_HTML'), false);
  assert.equal(html.includes('<style'), false);
});

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...items) { for (const item of items) this.values.add(item); }
  remove(...items) { for (const item of items) this.values.delete(item); }
  contains(item) { return this.values.has(item); }
  toggle(item, force) {
    const next = force === undefined ? !this.values.has(item) : !!force;
    if (next) this.values.add(item); else this.values.delete(item);
    return next;
  }
}

class FakeElement {
  constructor(tagName = 'DIV', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.children = [];
    this.options = [];
    this.style = {};
    this.classList = new FakeClassList();
    this._innerHTML = '';
    this.innerHTMLWrites = 0;
    this._listeners = {};
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.clientHeight = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this.innerHTMLWrites += 1;
    this._innerHTML = String(value);
    this.children = [];
    if (this.tagName === 'SELECT') { this.options = []; this.value = ''; }
  }
  appendChild(child) {
    this.children.push(child);
    if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
      this.options.push(child);
      if (this.options.length === 1) this.value = child.value;
    }
    return child;
  }
  remove() {}
  focus() {}
  select() {}
  addEventListener(name, fn) { (this._listeners[name] ||= []).push(fn); }
  dispatchEvent(name, event = {}) { for (const fn of [...(this._listeners[name] || [])]) fn(event); }
}

function createPixelHarness({ search = '', storage = new Map(), models = {}, postHandler, stateHandler } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('DIV', id));
    return elements.get(id);
  };
  for (const id of ['agyModel', 'agyEffort', 'codexModel', 'codexEffort', 'dshModel', 'dshEffort', 'msgInput', 'petStage']) element(id).tagName = id.includes('Model') || id.includes('Effort') ? 'SELECT' : id === 'msgInput' ? 'TEXTAREA' : 'DIV';
  const document = {
    body: new FakeElement('BODY', 'body'),
    getElementById: (id) => element(id),
    createElement: (tag) => new FakeElement(tag),
  };
  const fetchCalls = [];
  const rigEvents = [];
  const fakeRig = {
    setState(next) { rigEvents.push(['setState', next]); },
    notify(event) { rigEvents.push(['notify', event]); },
    onUserType(text) { rigEvents.push(['onUserType', text]); },
    dispose() { rigEvents.push(['dispose']); },
  };
  const rigApi = {
    mountDualMascotStage(host, options) { rigEvents.push(['mount', host.id, options]); return fakeRig; },
  };
  const timers = [];
  const fetchStub = async (url, options = {}) => {
    const raw = String(url);
    fetchCalls.push({ url: raw, method: options.method || 'GET', body: options.body, headers: options.headers || {} });
    if (raw === '/api/post') {
      if (postHandler) return await postHandler(options);
      return Response.json({ ok: true });
    }
    if (raw === '/api/antigravity-models') return Response.json({ ok: true, models: models.agy || [] });
    if (raw === '/api/codex-models') return Response.json({ ok: true, models: models.codex || [] });
    if (raw === '/api/dsh-models') return Response.json({ ok: true, models: models.dsh || [] });
    if (raw === '/api/state' || raw.startsWith('/api/state?')) {
      if (stateHandler) return await stateHandler(raw, options, fetchCalls.length);
      return Response.json({ ok: false });
    }
    return new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  };
  const localStorage = {
    getItem: (key) => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };
  const location = { href: 'http://127.0.0.1:18866/board' + search, origin: 'http://127.0.0.1:18866', search };
  const history = {
    replaceState(_state, _title, url) {
      const next = new URL(url, location.href);
      location.href = next.href;
      location.search = next.search;
    }
  };
  const windowObject = { innerWidth: 1280, location, localStorage, __agDualMascotRig: rigApi };
  windowObject.window = windowObject;
  const context = vm.createContext({
    window: windowObject, document, localStorage, location, history, fetch: fetchStub, URL, URLSearchParams, Response, Date, Promise, console,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
  });
  vm.runInContext(APP_SOURCE, context, { filename: 'board-ui/app.js' });
  const ready = vm.runInContext('Promise.all([refresh(), loadAgyModels(), loadDshModels(), loadCodexModels()])', context);
  const run = (code) => vm.runInContext(code, context);
  return { context, element, storage, fetchCalls, rigEvents, run, ready, window: windowObject, timers };
}

test('Pixel UI model memory: explicit defaults, per-selector persistence and restore after catalog reload', async () => {
  const firstModels = {
    agy: [{ id: 'first-agy', label: 'First AGY' }, { id: 'default-agy', label: 'Default AGY', isDefault: true }],
    codex: [{ id: 'first-codex', label: 'First Codex' }, { id: 'default-codex', label: 'Default Codex', isDefault: true }],
    dsh: [{ id: 'first-dsh', label: 'First DSH' }, { id: 'default-dsh', label: 'Default DSH', isDefault: true }],
  };
  const fresh = createPixelHarness({ models: firstModels });
  await fresh.ready;
  assert.equal(fresh.element('agyModel').value, 'default-agy');
  assert.equal(fresh.element('codexModel').value, 'default-codex');
  assert.equal(fresh.element('dshModel').value, 'default-dsh');

  const storage = new Map();
  const catalog = {
    agy: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }, { id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true }],
    codex: [{ id: 'gpt-6-sol', label: 'gpt-6-sol' }, { id: 'gpt-6.3-astra', label: 'gpt-6.3-astra', isDefault: true }],
    dsh: [{ id: 'nth/deepseek-v4-pro', label: 'DeepSeek V4 Pro' }, { id: 'vendor/default', label: 'Vendor Default', isDefault: true }],
  };
  const first = createPixelHarness({ storage, models: catalog });
  await first.ready;
  assert.equal(first.element('agyModel').value, 'gemini-4-neon');
  assert.equal(first.element('codexModel').value, 'gpt-6.3-astra');
  assert.equal(first.element('dshModel').value, 'vendor/default');
  assert.equal(storage.size, 0, 'assigning defaults must not pretend the user explicitly chose them');
  const choices = { agyModel: 'claude-opus-5-5', codexModel: 'gpt-6-sol', dshModel: 'nth/deepseek-v4-pro' };
  for (const [id, choice] of Object.entries(choices)) {
    const select = first.element(id);
    select.value = choice;
    select.onchange();
    assert.equal(storage.get('ab_model_' + id), choice, id);
  }
  assert.deepEqual([...storage.keys()].sort(), ['ab_model_agyModel', 'ab_model_codexModel', 'ab_model_dshModel']);

  // A new page instance over the same storage: built-in catalogs, then server catalogs, must keep each choice.
  const reloaded = createPixelHarness({ storage: new Map(storage), models: catalog });
  assert.equal(storage.get('ab_model_dshModel'), 'nth/deepseek-v4-pro');
  await reloaded.ready;
  for (const [id, choice] of Object.entries(choices)) {
    assert.equal(reloaded.element(id).value, choice, id + ' after reload and catalog load');
    assert.ok(reloaded.element(id).options.some((o) => o.value === choice), id + ' option exists');
  }
  const staleStorage = new Map([['ab_model_dshModel', 'removed/model']]);
  const stale = createPixelHarness({ storage: staleStorage, models: catalog });
  await stale.ready;
  assert.equal(stale.element('dshModel').value, 'vendor/default', 'invalid saved value falls back to server isDefault');
  const neither = createPixelHarness({ models: { dsh: [{ id: 'plain-a', label: 'A' }, { id: 'plain-b', label: 'B' }] } });
  await neither.ready;
  assert.equal(neither.element('dshModel').value, 'plain-a', 'first entry is last-resort fallback');
});

test('Pixel UI mock backend only activates for explicit ?mock=1', async () => {
  const normal = createPixelHarness({ search: '?room=preview-room' });
  await normal.ready;
  assert.equal(normal.run('MOCK_MODE'), false);
  assert.ok(normal.fetchCalls.some((c) => c.url.startsWith('/api/state?')));
  const falseValue = createPixelHarness({ search: '?mock=true' });
  await falseValue.ready;
  assert.equal(falseValue.run('MOCK_MODE'), false);
  assert.ok(falseValue.fetchCalls.length > 0);
  const mock = createPixelHarness({ search: '?room=preview-room&mock=1' });
  await mock.ready;
  assert.equal(mock.run('MOCK_MODE'), true);
  assert.equal(mock.fetchCalls.length, 0);
});

test('Pixel UI default room: omitted query adopts server roomId, renders its data and resets ETag cache', async () => {
  const stateCalls = [];
  const statePayload = {
    ok: true,
    roomId: 'room-recent',
    rooms: [
      { room_id: 'archived-newest', title: '已归档置顶', status: 'archived', msg_count: 1, active_task_count: 0 },
      { room_id: 'main-group', title: '四家工作群（主群）', status: 'active', msg_count: 1, active_task_count: 0 },
      { room_id: 'room-recent', title: '最近任务验收', status: 'active', msg_count: 1, active_task_count: 0 },
    ],
    messages: [{ sender: 'keith', msg_type: 'chat', created_at: Date.now(), content: 'recent room message' }],
    tasks: [],
  };
  const h = createPixelHarness({
    stateHandler: async (url, options) => {
      stateCalls.push({ url, headers: options.headers || {} });
      if (options.headers?.['If-None-Match'] === '"recent-v1"') return new Response(null, { status: 304, headers: { ETag: '"recent-v1"' } });
      return Response.json(statePayload, { headers: { ETag: '"recent-v1"' } });
    },
  });
  await h.ready;
  // The VM auto-starts refresh() at bootstrap, then the harness awaits one explicit refresh().
  assert.equal(stateCalls.length, 2);
  for (const call of stateCalls) {
    assert.equal(call.url, '/api/state', 'bootstrap requests omit roomId instead of hardcoding main-group');
    assert.equal(call.headers['If-None-Match'], undefined);
  }
  assert.equal(h.run('currentRoom'), 'room-recent', 'adopts server roomId even when an archived room sorts first');
  assert.equal(h.run('lastEtag'), '', 'room adoption invalidates the ETag learned from the omitted request');
  assert.equal(new URL(h.window.location.href).searchParams.get('room'), 'room-recent');
  assert.ok(h.element('roomTitleWrap').innerHTML.includes('最近任务验收'));
  assert.ok(h.element('msgList').innerHTML.includes('recent room message'));
  assert.equal(h.element('msgList').innerHTML.includes('stale main message'), false);

  await h.run('refresh()');
  assert.equal(stateCalls.length, 3);
  assert.equal(stateCalls[2].url, '/api/state?roomId=room-recent');
  assert.equal(stateCalls[2].headers['If-None-Match'], undefined, 'the reset forces a fresh explicit-room response');
  assert.equal(h.run('lastEtag'), '"recent-v1"');

  await h.run('refresh()');
  assert.equal(stateCalls.length, 4);
  assert.equal(stateCalls[3].url, '/api/state?roomId=room-recent');
  assert.equal(stateCalls[3].headers['If-None-Match'], '"recent-v1"');
  assert.equal(h.run('lastEtag'), '"recent-v1"');
  assert.equal(h.run('currentRoom'), 'room-recent');
  assert.equal(new URL(h.window.location.href).searchParams.get('room'), 'room-recent');
  assert.equal(stateCalls.some((call) => call.url.includes('roomId=main-group')), false);
});

test('Pixel UI explicit room: requested room stays ahead of newer rooms and keeps its ETag', async () => {
  const stateCalls = [];
  const h = createPixelHarness({
    search: '?room=room-older',
    stateHandler: async (url, options) => {
      stateCalls.push({ url, headers: options.headers || {} });
      return Response.json({
        ok: true,
        roomId: 'room-older',
        rooms: [
          { room_id: 'room-recent', title: '更新的房间', status: 'active', msg_count: 1, active_task_count: 0 },
          { room_id: 'room-older', title: '指定旧房间', status: 'active', msg_count: 1, active_task_count: 0 },
        ],
        messages: [{ sender: 'keith', msg_type: 'chat', created_at: Date.now(), content: 'explicit older message' }],
        tasks: [],
      }, { headers: { ETag: '"older-v1"' } });
    },
  });
  await h.ready;
  assert.equal(stateCalls.length, 2);
  for (const call of stateCalls) assert.equal(call.url, '/api/state?roomId=room-older');
  assert.equal(h.run('currentRoom'), 'room-older');
  assert.equal(h.run('lastEtag'), '"older-v1"', 'an already explicit room does not reset its ETag');
  assert.equal(new URL(h.window.location.href).searchParams.get('room'), 'room-older');
  assert.ok(h.element('roomTitleWrap').innerHTML.includes('指定旧房间'));
  assert.ok(h.element('msgList').innerHTML.includes('explicit older message'));
  assert.equal(stateCalls.some((call) => call.url.includes('roomId=main-group')), false);
});

test('Pixel UI mock default: recent non-archived room, archived fallback and explicit room', async () => {
  const mock = createPixelHarness({ search: '?mock=1' });
  await mock.ready;
  assert.equal(mock.run('MOCK_MODE'), true);
  assert.equal(mock.fetchCalls.length, 0);
  assert.equal(mock.run('currentRoom'), 'room-ui-pixel');
  assert.equal(new URL(mock.window.location.href).searchParams.get('room'), 'room-ui-pixel');
  assert.equal(new URL(mock.window.location.href).searchParams.get('mock'), '1');
  assert.ok(mock.element('roomTitleWrap').innerHTML.includes('像素前端重构验收'));
  assert.ok(mock.element('msgList').innerHTML.includes('#petStage'));
  assert.equal(mock.run('lastEtag'), '');

  const snapshot = await mock.run("mockApi('/api/state')");
  assert.equal(snapshot.roomId, 'room-ui-pixel');
  assert.equal(snapshot.rooms[0].room_id, 'room-ui-pixel');
  assert.ok(snapshot.rooms[0].last_activity_at > snapshot.rooms[1].last_activity_at);
  assert.equal(snapshot.rooms[0].last_msg_at, Math.max(...snapshot.messages.map((message) => message.created_at)));

  const archived = await mock.run("mockApi('/api/rooms/room-ui-pixel', { method: 'PATCH', body: JSON.stringify({ status: 'archived' }) })");
  assert.equal(archived.ok, true);
  const afterArchive = await mock.run("mockApi('/api/state')");
  assert.equal(afterArchive.rooms[0].room_id, 'room-ui-pixel');
  assert.equal(afterArchive.rooms[0].status, 'archived', 'the archived room is still newest by raw activity');
  assert.equal(afterArchive.roomId, 'main-group', 'mock default skips the newer archived room');
  await mock.run("(async () => { currentRoom = ''; await refresh(); })()");
  assert.equal(mock.run('currentRoom'), 'main-group');
  assert.equal(new URL(mock.window.location.href).searchParams.get('room'), 'main-group');
  assert.ok(mock.element('msgList').innerHTML.includes('新版像素复古前端'));

  const explicit = createPixelHarness({ search: '?mock=1&room=main-group' });
  await explicit.ready;
  assert.equal(explicit.run('currentRoom'), 'main-group', 'explicit mock room is not replaced by the newer room');
  assert.ok(explicit.element('roomTitleWrap').innerHTML.includes('四家工作群（主群）'));
});

test('Pixel UI mock session: bound rooms, archived preference, explicit room and unknown-session fallback', async () => {
  const cases = [
    ['mock-session-main', 'main-group', '新版像素复古前端'],
    ['mock-session-pixel', 'room-ui-pixel', '#petStage'],
    ['mock-session-shared', 'room-ui-pixel', '#petStage'],
    ['mock-session-archived', 'room-archive-01', '本话题已归档'],
    ['mock-session-revive', 'main-group', '新版像素复古前端'],
    ['mock-session-unknown', 'room-ui-pixel', '#petStage'],
    ['mock-unknown-with-explicit', 'main-group', '新版像素复古前端']
  ];
  for (const [sid, expectedRoom, expectedText] of cases) {
    const search = sid === 'mock-unknown-with-explicit'
      ? '?mock=1&room=main-group&sessionId=mock-session-pixel'
      : '?mock=1&sessionId=' + encodeURIComponent(sid);
    const h = createPixelHarness({ search });
    await h.ready;
    assert.equal(h.fetchCalls.length, 0, sid + ' stays offline');
    assert.equal(h.run('currentRoom'), expectedRoom, sid);
    const url = new URL(h.window.location.href);
    assert.equal(url.searchParams.get('room'), expectedRoom, sid + ' URL room');
    assert.equal(url.searchParams.get('mock'), '1', sid + ' keeps mock');
    assert.ok(h.element('msgList').innerHTML.includes(expectedText), sid + ' renders its room');
  }
});

test('Pixel UI session: carries sessionId, adopts server room and isolates ETag polling', async () => {
  const stateCalls = [];
  const sessionId = 'desk/session 1';
  const initialUrl = '/api/state?sessionId=' + encodeURIComponent(sessionId);
  const boundUrl = '/api/state?roomId=room-bound&sessionId=' + encodeURIComponent(sessionId);
  const etag = '"bound-v1"';
  const statePayload = {
    ok: true,
    roomId: 'room-bound',
    rooms: [
      { room_id: 'room-newer', title: '更新的房间', status: 'active', msg_count: 1, active_task_count: 0 },
      { room_id: 'room-bound', title: '当前桌面会话的群聊', status: 'active', msg_count: 1, active_task_count: 0 }
    ],
    messages: [{ sender: 'dsh', msg_type: 'chat', created_at: Date.now(), content: 'bound session room message' }],
    tasks: []
  };
  const h = createPixelHarness({
    search: '?sessionId=' + encodeURIComponent(sessionId),
    stateHandler: async (url, options) => {
      stateCalls.push({ url, headers: options.headers || {} });
      if (url === boundUrl && options.headers?.['If-None-Match'] === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return Response.json(statePayload, { headers: { ETag: etag } });
    }
  });
  await h.ready;
  assert.equal(stateCalls.length, 2);
  for (const call of stateCalls) {
    assert.equal(call.url, initialUrl, 'bootstrap sends sessionId without hardcoding a room');
    assert.equal(call.headers['If-None-Match'], undefined);
  }
  assert.equal(h.run('currentRoom'), 'room-bound');
  assert.ok(h.element('roomTitleWrap').innerHTML.includes('当前桌面会话的群聊'));
  assert.ok(h.element('msgList').innerHTML.includes('bound session room message'));
  const adopted = new URL(h.window.location.href);
  assert.equal(adopted.searchParams.get('room'), 'room-bound');
  assert.equal(adopted.searchParams.get('sessionId'), sessionId, 'the desktop session id survives room adoption');

  await h.run('refresh()');
  assert.equal(stateCalls.length, 3);
  assert.equal(stateCalls[2].url, boundUrl, 'follow-up polling keeps both the adopted room and the session');
  assert.equal(h.run('lastEtag'), etag);
  await h.run('refresh()');
  assert.equal(stateCalls.length, 4);
  assert.equal(stateCalls[3].url, boundUrl);
  assert.equal(stateCalls[3].headers['If-None-Match'], etag);
  assert.ok(h.element('msgList').innerHTML.includes('bound session room message'), '304 keeps the last rendered room');
});

test('Pixel UI send: network, non-JSON and API refusal restore input and show an error toast', async (t) => {
  const cases = [
    { name: 'network', postHandler: async () => { throw new TypeError('fetch failed'); }, expect: ['发送失败', '网络请求失败：fetch failed', '输入已恢复'] },
    { name: 'non-json 502', postHandler: async () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }), expect: ['发送失败', '非 JSON 响应（HTTP 502）', '输入已恢复'] },
    { name: 'json refusal', postHandler: async () => Response.json({ ok: false, error: '房间不存在' }, { status: 404 }), expect: ['发送失败', '房间不存在', '输入已恢复'] },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const h = createPixelHarness({ postHandler: item.postHandler });
      await h.ready;
      const input = h.element('msgInput');
      input.value = '  需要恢复的消息  ';
      await h.run('sendMsg()');
      assert.equal(input.value, '需要恢复的消息');
      const toasts = h.element('toastStack').children;
      assert.equal(toasts.length, 1);
      assert.equal(toasts[0].className, 'toast err');
      for (const fragment of item.expect) assert.ok(toasts[0].textContent.includes(fragment), `${item.name}: ${toasts[0].textContent}`);
      assert.equal(h.rigEvents.some((e) => e[0] === 'notify' && e[1] === 'send'), false, 'failed send must not notify the mascot');
    });
  }
});

test('Pixel UI wired mascot and send path: mount, setState, typing, notify, re-mount dispose and payload', async () => {
  let postOptions;
  const h = createPixelHarness({
    models: { dsh: [{ id: 'vendor/model', label: 'Model', efforts: [] }] },
    postHandler: async (options) => { postOptions = options; return Response.json({ ok: true }); },
  });
  await h.ready;
  h.run("renderPets(['dsh', 'codex'])");
  const mount = h.rigEvents.find((e) => e[0] === 'mount');
  assert.ok(mount);
  assert.equal(mount[1], 'petStage');
  assert.deepEqual({ ...mount[2] }, { mascot: 'quad', camp: 'gemini', streaming: false, reducedMotion: false });
  assert.deepEqual({ ...h.rigEvents.filter((e) => e[0] === 'setState').at(-1)[1] }, { streaming: true, camp: 'deepseek' });
  assert.equal(h.run('window.AGENT_ROOM_PETS.containerId'), 'petStage');
  assert.equal(h.run('window.AGENT_ROOM_PETS.getRig() === mascotRig'), true);
  h.run("renderPets([])");
  assert.deepEqual({ ...h.rigEvents.filter((e) => e[0] === 'setState').at(-1)[1] }, { streaming: false, camp: 'gemini' });

  const input = h.element('msgInput');
  input.value = '测试输入不报错？';
  input.oninput({ target: input });
  assert.deepEqual(h.rigEvents.filter((e) => e[0] === 'onUserType').at(-1), ['onUserType', '测试输入不报错？']);
  input.value = '真实发送路径';
  await h.run('sendMsg()');
  assert.equal(input.value, '');
  assert.ok(postOptions.body.includes('真实发送路径'));
  const payload = JSON.parse(postOptions.body);
  assert.equal(payload.content, '真实发送路径');
  assert.equal(payload.rooms, undefined);
  assert.equal(payload.models.dsh, 'vendor/model');
  assert.ok(h.rigEvents.some((e) => e[0] === 'notify' && e[1] === 'send'));
  assert.equal(h.element('toastStack').children.length, 0);
  h.run('initMascotRig()');
  assert.equal(h.rigEvents.filter((e) => e[0] === 'dispose').length, 1);
  assert.equal(h.rigEvents.filter((e) => e[0] === 'mount').length, 2);
});

async function settleState(h, predicate) {
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (predicate()) return;
  }
  throw new Error('harness state did not settle');
}

test('Pixel UI scroll: switching rooms forces bottom even when the old room was scrolled up', async () => {
  const rooms = [
    { room_id: 'room-a', title: '房间A', status: 'active', msg_count: 1, active_task_count: 0 },
    { room_id: 'room-b', title: '房间B', status: 'active', msg_count: 1, active_task_count: 0 },
  ];
  const h = createPixelHarness({
    search: '?room=room-a',
    stateHandler: async (url) => {
      const roomId = new URL(url, 'http://127.0.0.1').searchParams.get('roomId') || 'room-a';
      const content = roomId === 'room-b' ? 'room-b message' : 'room-a message';
      return Response.json({
        ok: true,
        roomId,
        rooms,
        messages: [{ msg_id: roomId + '-m1', sender: 'keith', msg_type: 'chat', created_at: Date.now(), content }],
        tasks: [],
      });
    },
  });
  await h.ready;
  const feed = h.element('msgList');
  feed.scrollHeight = 600;
  feed.clientHeight = 200;
  feed.scrollTop = 80;
  assert.equal(feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60, false, 'old room is scrolled up');
  h.run("switchRoom('room-b')");
  await settleState(h, () => h.run('currentRoom') === 'room-b' && feed.innerHTML.includes('room-b message'));
  assert.equal(h.run('currentRoom'), 'room-b');
  assert.ok(feed.innerHTML.includes('room-b message'));
  assert.equal(feed.scrollTop, feed.scrollHeight, 'new room first render must force-scroll to bottom');
  assert.equal(h.run('forceScrollBottom'), false, 'force flag is consumed once');
});

test('Pixel UI scroll: hover pauses auto-follow, unchanged refresh skips innerHTML, leaving restores follow', async () => {
  const rooms = [{ room_id: 'room-a', title: '房间A', status: 'active', msg_count: 1, active_task_count: 0 }];
  let messages = [{ msg_id: 'm1', sender: 'keith', msg_type: 'chat', created_at: 1000, content: 'first message' }];
  const h = createPixelHarness({
    search: '?room=room-a',
    stateHandler: async () => Response.json({ ok: true, roomId: 'room-a', rooms, messages, tasks: [] }),
  });
  await h.ready;
  const feed = h.element('msgList');
  feed.scrollHeight = 600;
  feed.clientHeight = 200;
  feed.scrollTop = 400;
  assert.ok(feed.innerHTML.includes('first message'));

  // Hover inside the message feed: a new message arrives.
  feed.dispatchEvent('mouseenter');
  assert.equal(h.run('feedHovered'), true);
  messages = [...messages, { msg_id: 'm2', sender: 'dsh', msg_type: 'chat', created_at: 2000, content: 'second message' }];
  await h.run('refresh()');
  assert.ok(feed.innerHTML.includes('second message'));
  assert.equal(feed.scrollTop, 400, 'hovered feed must stay at its previous scroll position');

  // Polling/SSE refresh with no message change must not rewrite innerHTML or scroll.
  feed.scrollHeight = 900;
  const writesBefore = feed.innerHTMLWrites;
  await h.run('refresh()');
  assert.equal(feed.innerHTMLWrites, writesBefore, 'unchanged refresh must skip innerHTML rebuild');
  assert.equal(feed.scrollTop, 400, 'unchanged refresh must not scroll while hovered');

  // Leave the feed while sitting at the bottom: auto-follow resumes for new messages.
  feed.scrollHeight = 600;
  feed.scrollTop = 400;
  feed.dispatchEvent('mouseleave');
  assert.equal(h.run('feedHovered'), false);
  messages = [...messages, { msg_id: 'm3', sender: 'codex', msg_type: 'chat', created_at: 3000, content: 'third message' }];
  await h.run('refresh()');
  assert.ok(feed.innerHTML.includes('third message'));
  assert.equal(feed.scrollTop, feed.scrollHeight, 'at-bottom feed follows new messages after mouseleave');

  // Not at bottom after leaving: scroll position preserved instead of jumping.
  feed.scrollHeight = 800;
  feed.scrollTop = 100;
  messages = [...messages, { msg_id: 'm4', sender: 'keith', msg_type: 'chat', created_at: 4000, content: 'fourth message' }];
  await h.run('refresh()');
  assert.ok(feed.innerHTML.includes('fourth message'));
  assert.equal(feed.scrollTop, 100, 'scrolled-up feed must keep its position');
});
