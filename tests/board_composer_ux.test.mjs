import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startBrokerServer, boardFetch, adminToken } from './identity_fixture.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const appSource = fs.readFileSync(path.join(repoRoot, 'broker/board-ui/app.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(repoRoot, 'broker/board-ui/index.html'), 'utf8');
const cssSource = fs.readFileSync(path.join(repoRoot, 'broker/board-ui/styles.css'), 'utf8');

function sliceBetween(source, start, end) {
  const s = source.indexOf(start);
  const e = end ? source.indexOf(end, s) : source.length;
  assert.ok(s >= 0, `missing marker: ${start}`);
  assert.ok(e > s, `missing end marker: ${end}`);
  return source.slice(s, e);
}

function rawRequest(baseUrl, method, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: rawPath, method,
      headers: { ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeElement() {
  const el = {
    children: [], style: {}, attrs: {}, hidden: false, className: '', textContent: '', innerHTML: '',
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener() {},
    querySelector() { return null; },
  };
  return el;
}

test('Board composer UX: upload API, static serving, validation, traversal and attachment message', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-ux-'));
  const pipePath = process.platform === 'win32'
    ? String.raw`\\.\pipe\LOCAL\composer-ux-` + crypto.randomUUID()
    : path.join(dir, 'broker.sock');
  const srv = await startBrokerServer({ baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false });
  t.after(async () => {
    try { await srv.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = srv.board.url;
  const url = (route) => new URL(route, base);

  // 1) Unauthenticated upload is rejected
  const anon = await fetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'a.txt', dataBase64: Buffer.from('x').toString('base64') }),
  });
  assert.equal(anon.status, 401);

  // 2) Upload text file -> reads back raw bytes with safe headers
  const textBytes = Buffer.from('hello 上传 ✔\n', 'utf8');
  const upText = await boardFetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      filename: 'note 2026.txt', mimeType: 'text/plain',
      dataBase64: 'data:text/plain;base64,' + textBytes.toString('base64'),
    }),
  });
  assert.equal(upText.status, 200);
  const textRes = await upText.json();
  assert.equal(textRes.ok, true);
  assert.equal(textRes.filename, 'note 2026.txt');
  assert.equal(textRes.size, textBytes.length);
  assert.equal(textRes.isImage, false);
  assert.equal(textRes.mimeType, 'text/plain');
  assert.match(textRes.storedName, /^[A-Za-z0-9._-]+$/);
  assert.ok(textRes.url.startsWith('/uploads/'));
  assert.equal(fs.existsSync(textRes.filePath), true);
  assert.equal(fs.readFileSync(textRes.filePath).equals(textBytes), true);
  const gotText = await fetch(url(textRes.url));
  assert.equal(gotText.status, 200);
  assert.equal(gotText.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(gotText.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(gotText.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal(Buffer.from(await gotText.arrayBuffer()).equals(textBytes), true);

  // 3) Upload image -> isImage true + image content-type served
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const upImg = await boardFetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'shot.png', dataBase64: pngBytes.toString('base64') }),
  });
  assert.equal(upImg.status, 200);
  const imgRes = await upImg.json();
  assert.equal(imgRes.isImage, true);
  assert.equal(imgRes.mimeType, 'image/png');
  const gotImg = await fetch(url(imgRes.url));
  assert.equal(gotImg.status, 200);
  assert.equal(gotImg.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await gotImg.arrayBuffer()).equals(pngBytes), true);

  // 4) Filename sanitization: traversal components stripped / replaced
  const upEvil = await boardFetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: '../../evil/..\\secret.png', dataBase64: pngBytes.toString('base64') }),
  });
  assert.equal(upEvil.status, 200);
  const evilRes = await upEvil.json();
  assert.equal(evilRes.filename.includes('..'), false);
  assert.equal(evilRes.filename.includes('/'), false);
  assert.equal(evilRes.filename.includes('\\'), false);
  assert.equal(evilRes.storedName.includes('..'), false);
  assert.match(evilRes.storedName, /^[A-Za-z0-9._-]+$/);
  const evilPath = evilRes.filePath.replace(/\\/g, '/');
  assert.ok(evilPath.includes('/uploads/'));

  // 5) GET /uploads rejects traversal / invalid names
  for (const bad of ['/uploads/..%2fagent-keys.json', '/uploads/%2e%2e%2f..%2fagent-keys.json', '/uploads/sub%2Ffile.png', '/uploads/a%5Cb.png', '/uploads/']) {
    const r = await rawRequest(base, 'GET', bad);
    assert.equal(r.status, 404, bad);
  }

  // 6) Invalid / empty / oversized payloads
  const emptyRes = await boardFetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'a.txt', dataBase64: '' }),
  });
  assert.equal(emptyRes.status, 400);
  assert.equal((await emptyRes.json()).code, 'INVALID_UPLOAD');
  const badB64 = await boardFetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'a.txt', dataBase64: '%%%not-base64%%%' }),
  });
  assert.equal(badB64.status, 400);
  assert.equal((await badB64.json()).code, 'INVALID_UPLOAD');
  const bigBytes = Buffer.alloc(10 * 1024 * 1024 + 1);
  const bigRes = await boardFetch(url('/api/uploads'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: 'big.bin', dataBase64: bigBytes.toString('base64') }),
  });
  assert.equal(bigRes.status, 413);
  assert.equal((await bigRes.json()).code, 'PAYLOAD_TOO_LARGE');

  // 7) Message posted with attachment markdown persists verbatim
  const attachmentText = `![shot.png](${imgRes.url}) (${imgRes.filePath})`;
  const postRes = await boardFetch(url('/api/post'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'main-group', content: '看图\n' + attachmentText }),
  });
  assert.equal(postRes.status, 200);
  const postBody = await postRes.json();
  assert.equal(postBody.ok, true);
  const rows = srv.store.all('SELECT content FROM messages WHERE room_id=? ORDER BY rowid DESC LIMIT 1', 'main-group');
  assert.ok(rows.length === 1);
  assert.ok(rows[0].content.includes('看图'));
  assert.ok(rows[0].content.includes(attachmentText));

  // 8) Write routes still require authorization after upload wiring
  assert.ok(adminToken);
  const noAuthPost = await fetch(url('/api/post'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'main-group', content: 'should be rejected' }),
  });
  assert.equal(noAuthPost.status, 401);
});

test('Board composer UX: UI markers and integration points are wired without regressions', () => {
  // index.html structural markers
  for (const marker of [
    'id="uploadFileBtn"', 'id="uploadFileInput"', 'multiple hidden', 'id="attachmentBar"',
    'id="boardContextMenu"', 'id="msgInput"', 'id="composerActions"', 'id="sendBtn"', 'id="mentionBar"',
  ]) {
    assert.ok(htmlSource.includes(marker), `index.html missing ${marker}`);
  }
  assert.equal(htmlSource.includes('<span class="mbar-tag">@</span>'), false, 'old @ tag span should be replaced by upload button');
  const inputTag = htmlSource.slice(htmlSource.indexOf('id="uploadFileInput"') - 40, htmlSource.indexOf('id="uploadFileInput"') + 80);
  assert.ok(/<input[^>]*id="uploadFileInput"[^>]*multiple/.test(htmlSource) || /<input[^>]*multiple[^>]*id="uploadFileInput"/.test(htmlSource), 'file input must allow multiple');

  // app.js wiring markers
  for (const marker of [
    "'/api/uploads'", 'serializeAttachments', 'renderAttachmentBar', 'uploadAttachment',
    'data-msg-idx', 'onFeedContextMenu', 'onInputContextMenu', 'pasteIntoInputContext',
    'boardContextMenu', 'newSessionMenuBtn', 'NEW_SESSION_SPECS', '全部开启新会话',
    '新建会话', 'requestNewSessionForAgent', 'requestNewSessionForAll',
    'initComposerContextMenu();', 'initComposerUpload();', 'initNewSessionMenu();',
  ]) {
    assert.ok(appSource.includes(marker), `app.js missing ${marker}`);
  }
  // Native prompt/alert and old per-model inline new-session registration must be gone
  assert.equal(appSource.includes('prompt('), false);
  assert.equal(appSource.includes('alert('), false);
  assert.equal(appSource.includes("registerComposerAction('copy'"), false);
  assert.equal(appSource.includes("registerComposerAction('cut'"), false);
  assert.equal(appSource.includes("registerComposerAction('paste'"), false);
  // Image rendering must be whitelisted to /uploads and reject ..
  assert.ok(appSource.includes('msg-img-link'));
  assert.ok(appSource.includes('\\/uploads\\/'));

  // styles.css markers
  for (const marker of ['.upload-btn', '.attach-bar', '.attach-chip', '.msg-img', '.ctx-menu', '.new-session-pop', '.ctx-item']) {
    assert.ok(cssSource.includes(marker), `styles.css missing ${marker}`);
  }
});

test('Board composer UX: fmtBody renders safe /uploads images and escapes XSS', () => {
  const escDef = appSource.slice(appSource.indexOf('const esc ='), appSource.indexOf('const role ='));
  const fmtBodyDef = sliceBetween(appSource, 'const fmtBody = (raw) => {', 'const toast =');
  const ctx = vm.createContext({});
  vm.runInContext(escDef + '\n' + fmtBodyDef + '\nthis.fmtBody = fmtBody;', ctx);
  const out = ctx.fmtBody('看 ![图](/uploads/123-abc.png)');
  assert.ok(out.includes('<img class="msg-img" src="/uploads/123-abc.png" alt="图"/>'));
  assert.ok(out.includes('target="_blank" rel="noopener"'));
  // external URLs must never be rendered as <img>
  const ext = ctx.fmtBody('![x](https://evil.example/a.png)');
  assert.equal(ext.includes('<img'), false);
  // traversal / slash paths do not render
  const trav = ctx.fmtBody('![x](/uploads/../agent-keys.json)');
  assert.equal(trav.includes('<img'), false);
  // HTML injection in alt/text is escaped
  const xss = ctx.fmtBody('<script>alert(1)</script> ![a"b](/uploads/ok.png)');
  assert.equal(xss.includes('<script>'), false);
  assert.ok(xss.includes('&lt;script&gt;'));
  assert.ok(xss.includes('alt="a&quot;b"'));
});

test('Board composer UX: serializeAttachments formats images/text and skips uploading entries', () => {
  const def = sliceBetween(appSource, 'function serializeAttachments(list) {', 'function renderAttachmentBar() {');
  const ctx = vm.createContext({});
  vm.runInContext(def + '\nthis.serializeAttachments = serializeAttachments;', ctx);
  const s = ctx.serializeAttachments([
    { uploading: false, isImage: true, filename: 'a.png', url: '/uploads/a.png', filePath: '/data/uploads/a.png' },
    { uploading: false, isImage: false, filename: 'b.txt', url: '/uploads/b.txt', filePath: '/data/uploads/b.txt' },
    { uploading: true, isImage: false, filename: 'c.txt', url: '' },
  ]);
  assert.equal(s, '![a.png](/uploads/a.png) (/data/uploads/a.png)\n[附件: b.txt] (/data/uploads/b.txt)');
  assert.equal(ctx.serializeAttachments([]), '');
  assert.equal(ctx.serializeAttachments(null), '');
});

test('Board composer UX: uploadAttachment posts base64 payload and populates pending attachment', async () => {
  const block = sliceBetween(appSource, 'function fileToDataUrl(file) {', 'function renderAttachmentBar() {');
  const renderDef = sliceBetween(appSource, 'function renderAttachmentBar() {', 'async function uploadAttachment(file) {');
  const uploadBlock = sliceBetween(appSource, 'async function uploadAttachment(file) {', 'function extractClipboardImageFiles(clipboardData) {');
  const apiCalls = [];
  const bar = makeElement();
  const ctx = vm.createContext({
    pendingAttachments: [],
    attachmentSeq: 0,
    document: { createElement: makeElement },
    $: (id) => (id === 'attachmentBar' ? bar : null),
    FileReader: class { readAsDataURL(file) { this.result = 'data:image/png;base64,' + file.b64; this.onload && this.onload(); } },
    api: async (route, init) => {
      apiCalls.push({ route, init });
      return { ok: true, id: 'up-1', url: '/uploads/123-a.png', filePath: '/tmp/uploads/123-a.png', isImage: true, size: 3, filename: 'pixel.png' };
    },
    toast: () => {},
  });
  vm.runInContext(block + '\n' + renderDef + '\n' + uploadBlock + '\nthis.uploadAttachment = uploadAttachment; this.getPending = () => pendingAttachments;', ctx);
  const res = await ctx.uploadAttachment({ name: 'pixel.png', type: 'image/png', b64: 'iVBORw==' });
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].route, '/api/uploads');
  assert.equal(apiCalls[0].init.method, 'POST');
  const sent = JSON.parse(apiCalls[0].init.body);
  assert.equal(sent.filename, 'pixel.png');
  assert.equal(sent.mimeType, 'image/png');
  assert.ok(sent.dataBase64.startsWith('data:image/png;base64,'));
  assert.equal(res.uploading, false);
  assert.equal(res.url, '/uploads/123-a.png');
  assert.equal(res.isImage, true);
  const pending = ctx.getPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].uploading, false);
  assert.equal(pending[0].url, '/uploads/123-a.png');
  // Failed row must be removed on upload failure
  const ctx2 = vm.createContext({
    pendingAttachments: [], attachmentSeq: 0,
    document: { createElement: makeElement },
    $: (id) => (id === 'attachmentBar' ? makeElement() : null),
    FileReader: class { readAsDataURL() { this.result = 'data:text/plain;base64,eA=='; this.onload && this.onload(); } },
    api: async () => { throw new Error('network down'); },
    toast: () => {},
  });
  vm.runInContext(block + '\n' + renderDef + '\n' + uploadBlock + '\nthis.uploadAttachment = uploadAttachment; this.getPending = () => pendingAttachments;', ctx2);
  const failed = await ctx2.uploadAttachment({ name: 'a.txt', type: 'text/plain' });
  assert.equal(failed, null);
  assert.equal(ctx2.getPending().length, 0);
});

test('Board composer UX: unified new-session menu requests selected model for each agent and all', async () => {
  const block = sliceBetween(appSource, '/* ---------------- Unified New Session Menu (keeps selected model) ---------------- */', '/* ---------------- Composer Drag-Resize Height (ISSUE-007) ---------------- */');
  const calls = [];
  const toasts = [];
  const ctx = vm.createContext({
    currentRoom: 'main-group',
    lastEtag: '',
    window: { innerWidth: 1280, innerHeight: 720 },
    document: { createElement: makeElement, body: makeElement() },
    $: () => null,
    resolveSelectedModel: (id) => ({ agyModel: 'm-agy', codexModel: 'm-codex', dshModel: 'm-dsh' }[id] || ''),
    api: async (route, init) => {
      const body = JSON.parse(init.body);
      calls.push({ route, body });
      return { ok: true, model: body.model };
    },
    toast: (msg) => toasts.push(msg),
    refresh: () => {},
    closeContextMenu: () => {},
    closeNewSessionMenu: () => {},
    getActorLabel: (agent) => ({ antigravity: '哈基米', codex: 'Codex 娘', dsh: '大肥鱼' }[agent] || agent),
  });
  vm.runInContext(block + '\nthis.requestNewSessionForAgent = requestNewSessionForAgent; this.requestNewSessionForAll = requestNewSessionForAll;', ctx);
  await ctx.requestNewSessionForAgent('codex');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, '/api/sessions/new');
  assert.equal(calls[0].body.agent, 'codex');
  assert.equal(calls[0].body.model, 'm-codex');
  assert.equal(calls[0].body.roomId, 'main-group');
  assert.ok(toasts[0].includes('Codex 娘'));
  calls.length = 0;
  await ctx.requestNewSessionForAll();
  assert.deepEqual(calls.map((c) => c.body.agent), ['antigravity', 'codex', 'dsh']);
  assert.deepEqual(calls.map((c) => c.body.model), ['m-agy', 'm-codex', 'm-dsh']);
  // Menu items expose data-new-session keys for all + each agent
  assert.ok(appSource.includes("mk('all', '全部开启新会话'"));
  assert.ok(appSource.includes("setAttribute('data-new-session', key)"));
});
