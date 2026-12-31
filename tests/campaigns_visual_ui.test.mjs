import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createStore } from '../core/store.mjs';
import { createEventBus } from '../core/event_bus.mjs';
import { createLeaseWorktree } from '../core/lease_worktree.mjs';
import { createRouter } from '../core/router.mjs';
import { createTaskService } from '../broker/task_service.mjs';
import { startBoardHttpServer } from '../broker/board_http.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const appSource = fs.readFileSync(path.join(ROOT, 'broker/board-ui/app.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(ROOT, 'broker/board-ui/styles.css'), 'utf8');
const boardHttpSource = fs.readFileSync(path.join(ROOT, 'broker/board_http.mjs'), 'utf8');

/* ----------------------------- clipboard HTTP ----------------------------- */

test('Clipboard fallback HTTP: auth, injected reader, empty text and failure', async (t) => {
  const store = createStore(':memory:');
  const eventBus = createEventBus();
  const leaseMgr = createLeaseWorktree(store);
  const router = createRouter(store, leaseMgr);
  const dispatcher = { scheduler: { requestDrain() {} } };
  const taskService = createTaskService({ store, router, dispatcher, leaseMgr, autoDispatch: true, outbox: { requestFlush() {} } });
  const token = 'keith-clip-token';
  let readerText = '来自宿主机剪贴板\n第二行 ✔';
  let fail = false;
  let readerCalls = 0;
  const board = await startBoardHttpServer({
    store, router, dispatcher, taskService, eventBus, port: 0,
    authenticate: (value) => value === token
      ? { agentId: 'keith', scopes: ['control:admin'] }
      : { agentId: 'dsh', scopes: ['collab:write'] },
    readClipboard: async () => {
      readerCalls += 1;
      if (fail) throw Object.assign(new Error('Clipboard read failed'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' });
      return readerText;
    }
  });
  t.after(async () => { await board.close(); store.close(); });
  const url = new URL('/api/clipboard/read', board.url);
  const call = (headers, method = 'POST') => fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

  const anon = await call({});
  assert.equal(anon.status, 401);
  const limited = await call({ authorization: 'Bearer limited-token' });
  assert.equal(limited.status, 403);
  assert.equal(readerCalls, 0, 'unauthorized requests must not touch the host clipboard');

  const ok = await call({ authorization: 'Bearer ' + token });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.deepEqual(okBody, { ok: true, text: '来自宿主机剪贴板\n第二行 ✔' });
  assert.equal(readerCalls, 1);

  readerText = '';
  const empty = await call({ authorization: 'Bearer ' + token });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { ok: true, text: '' });

  fail = true;
  const failed = await call({ authorization: 'Bearer ' + token });
  assert.equal(failed.status, 503);
  const failedBody = await failed.json();
  assert.equal(failedBody.ok, false);
  assert.equal(failedBody.code, 'CLIPBOARD_UNAVAILABLE');
});

test('Clipboard write fallback HTTP: auth, injected writer, validation and failure', async (t) => {
  const store = createStore(':memory:');
  const eventBus = createEventBus();
  const leaseMgr = createLeaseWorktree(store);
  const router = createRouter(store, leaseMgr);
  const dispatcher = { scheduler: { requestDrain() {} } };
  const taskService = createTaskService({ store, router, dispatcher, leaseMgr, autoDispatch: true, outbox: { requestFlush() {} } });
  const token = 'keith-clip-token';
  const written = [];
  let fail = false;
  const board = await startBoardHttpServer({
    store, router, dispatcher, taskService, eventBus, port: 0,
    authenticate: (value) => value === token
      ? { agentId: 'keith', scopes: ['control:admin'] }
      : { agentId: 'dsh', scopes: ['collab:write'] },
    writeClipboard: async (text) => {
      if (fail) throw Object.assign(new Error('Clipboard write failed'), { status: 503, code: 'CLIPBOARD_UNAVAILABLE' });
      written.push(text);
      return { ok: true };
    }
  });
  t.after(async () => { await board.close(); store.close(); });
  const url = new URL('/api/clipboard/write', board.url);
  const call = (headers, body) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  const anon = await call({}, { text: 'x' });
  assert.equal(anon.status, 401);
  const limited = await call({ authorization: 'Bearer limited-token' }, { text: 'x' });
  assert.equal(limited.status, 403);
  assert.equal(written.length, 0, 'unauthorized requests must not touch the host clipboard');

  const ok = await call({ authorization: 'Bearer ' + token }, { text: '复制的会话文本\n第二行 ✔' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.deepEqual(written, ['复制的会话文本\n第二行 ✔']);

  const missing = await call({ authorization: 'Bearer ' + token }, {});
  assert.equal(missing.status, 400);
  const missingBody = await missing.json();
  assert.equal(missingBody.code, 'INVALID_TEXT');
  assert.equal(written.length, 1, 'invalid requests must not call the clipboard writer');

  fail = true;
  const failed = await call({ authorization: 'Bearer ' + token }, { text: '会失败' });
  assert.equal(failed.status, 503);
  const failedBody = await failed.json();
  assert.equal(failedBody.ok, false);
  assert.equal(failedBody.code, 'CLIPBOARD_UNAVAILABLE');
});

/* --------------------------------- UI vm --------------------------------- */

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
    this.title = '';
    this.hidden = false;
    this.open = false;
    this.children = [];
    this.options = [];
    this.style = { setProperty: (k, v) => { this.style[k] = v; } };
    this.attrs = new Map();
    this.classList = new FakeClassList();
    this._innerHTML = '';
    this._listeners = new Map();
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.clientHeight = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.focused = false;
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
    this.scrollTop = 0;
    if (this.tagName === 'SELECT') { this.options = []; this.value = ''; }
  }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  closest(selector) {
    if (selector === '[data-collab-action]' && this.getAttribute('data-collab-action') != null) return this;
    return null;
  }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  remove() {}
  focus() { this.focused = true; }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  addEventListener(ev, fn) {
    if (!this._listeners.has(ev)) this._listeners.set(ev, []);
    this._listeners.get(ev).push(fn);
  }
  removeEventListener(ev, fn) {
    const arr = this._listeners.get(ev);
    if (arr) this._listeners.set(ev, arr.filter((x) => x !== fn));
  }
  dispatch(ev, payload = {}) {
    for (const fn of [...(this._listeners.get(ev) || [])]) fn(payload);
  }
}

function createUiHarness(overviewPayload, options = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('DIV', id));
    return elements.get(id);
  };
  for (const id of ['agyModel', 'agyEffort', 'codexModel', 'codexEffort', 'dshModel', 'dshEffort']) element(id).tagName = 'SELECT';
  element('msgInput').tagName = 'TEXTAREA';
  element('extPanelHost').hidden = true;
  const calls = [];
  let createResponse = options.createResponse || {
    ok: true,
    campaign: { campaignId: 'camp-stub', currentPhaseKey: 'phase-1' },
    commandReceipt: { targetAgent: 'antigravity', wakeupFeedback: [] },
  };
  let editResponse = options.editResponse || { ok: true, campaign: { campaignId: 'camp-1', currentPhaseKey: 'phase-1' }, diff: [{ field: 'title' }] };
  const document = {
    documentElement: new FakeElement('HTML', 'html'),
    body: new FakeElement('BODY', 'body'),
    getElementById: (id) => element(id),
    createElement: (tag) => new FakeElement(tag),
  };
  const fetchStub = async (url, opts = {}) => {
    const raw = String(url);
    const method = String(opts.method || 'GET').toUpperCase();
    let body = null;
    if (opts.body && typeof opts.body === 'string') { try { body = JSON.parse(opts.body); } catch { body = opts.body; } }
    calls.push({ url: raw, method, body });
    if (raw.startsWith('/api/collab/overview')) return Response.json(overviewPayload);
    if (raw === '/api/campaigns' && method === 'POST') return Response.json(createResponse);
    if (raw.startsWith('/api/campaigns/') && method === 'PATCH') return Response.json(editResponse);
    if (raw === '/api/clipboard/read' && method === 'POST') {
      if (options.clipboardError) return Response.json({ ok: false, error: 'Clipboard read failed', code: 'CLIPBOARD_UNAVAILABLE' }, { status: 503 });
      return Response.json({ ok: true, text: options.clipboardText !== undefined ? options.clipboardText : '来自宿主机剪贴板' });
    }
    if (raw === '/api/state' || raw.startsWith('/api/state?')) {
      return Response.json({
        ok: true, pid: 1, roomId: 'room-a',
        rooms: [{ room_id: 'room-a', title: '房间 A', status: 'active', msg_count: 0, active_task_count: 0 }],
        messages: [], tasks: [],
      });
    }
    if (raw === '/api/post') return Response.json({ ok: true });
    if (raw.startsWith('/api/collab/')) return Response.json({ ok: true });
    if (raw.endsWith('-models')) return Response.json({ ok: true, models: [] });
    return new Response('not found', { status: 404 });
  };
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };
  const location = { href: 'http://127.0.0.1:18866/board', origin: 'http://127.0.0.1:18866', search: '' };
  const history = { replaceState(_, __, nextUrl) { const r = new URL(nextUrl, location.origin); location.href = r.href; location.search = r.search; } };
  const winListeners = new Map();
  const windowObject = {
    innerWidth: 1280, innerHeight: 720, location, localStorage, navigator: options.navigator || {},
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      if (winListeners.has(ev)) winListeners.set(ev, winListeners.get(ev).filter((x) => x !== fn));
    },
    dispatch(ev, payload = {}) { for (const fn of [...(winListeners.get(ev) || [])]) fn(payload); },
  };
  windowObject.window = windowObject;
  const context = vm.createContext({
    window: windowObject, navigator: options.navigator || {}, document, localStorage, location, history,
    fetch: fetchStub, URL, URLSearchParams, Response, Headers, Date, Promise, console,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
  });
  vm.runInContext(appSource, context, { filename: 'board-ui/app.js' });
  const ready = vm.runInContext('Promise.all([refresh(), loadAgyModels(), loadDshModels(), loadCodexModels()])', context);
  return { context, element, document, calls, run: (code) => vm.runInContext(code, context), ready, setCreate: (r) => { createResponse = r; }, setEdit: (r) => { editResponse = r; } };
}

function overviewPayload() {
  const now = Date.now();
  return {
    ok: true,
    generatedAt: now,
    summary: { onlineAgents: 3, totalAgents: 4, runningTasks: 1, waitingTasks: 0, blockedTasks: 0, pendingReviewTasks: 1, activeClaims: 0, staleClaims: 0 },
    roomFilter: 'room-a',
    roomTitle: '房间 A',
    agents: [
      { agent: 'antigravity', agentStatus: 'idle', heartbeatAt: now - 1000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 0, currentTask: null, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
      { agent: 'dsh', agentStatus: 'running', heartbeatAt: now - 1000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 1, currentTask: { taskId: 't-run', prompt: '实现活动长任务 UI', elapsedMs: 65000 }, sessionState: 'isolated', isolatedReason: 'LEASE_LOST', waitingCount: 2, bindingVersion: 3 },
      { agent: 'codex', agentStatus: 'offline', heartbeatAt: now - 900000, heartbeatStale: true, activeSlotCount: 0, activeClaimCount: 0, currentTask: null, sessionState: 'offline', waitingCount: 0, bindingVersion: 1 },
      { agent: 'muse', agentStatus: 'idle', heartbeatAt: now - 3000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 0, currentTask: null, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
    ],
    writeClaims: [], claimHistory: [],
    tasks: [
      { taskId: 't-run', title: '实现活动长任务 UI', roomId: 'room-a', originAgent: 'antigravity', targetAgent: 'dsh', reviewerAgent: 'antigravity', stage: 'running', deliveryStatus: 'none', collabState: 'running', prompt: '实现活动长任务 UI', elapsedMs: 65000, campaignId: 'camp-1', phaseKey: 'phase-1', stepKey: 'step-1', reviewGates: [], blockers: [] },
      { taskId: 't-rev', title: '验收核心底座', roomId: 'room-a', originAgent: 'antigravity', targetAgent: 'codex', reviewerAgent: 'dsh', stage: 'pending_review', deliveryStatus: 'pending_review', collabState: 'reviewing', deliveryCommit: '8fd54f6', prompt: '验收核心底座', elapsedMs: 12000, campaignId: 'camp-1', phaseKey: 'phase-1', stepKey: 'step-2', reviewGates: [], blockers: [] },
      { taskId: 't-done', title: '已完成任务', roomId: 'room-a', originAgent: 'antigravity', targetAgent: 'dsh', reviewerAgent: 'antigravity', stage: 'completed', deliveryStatus: 'accepted', collabState: 'integrated', deliveryCommit: 'abc1234', prompt: '已完成任务', elapsedMs: 5000, reviewGates: [], blockers: [] },
    ],
    dependencyCycles: [], pendingApprovals: [], pendingDecisions: [], openHelpRequests: [], helpRequests: [],
    contract: [], contracts: [], writeConflicts: [], deliveries: [], broadcasts: [], broadcastReceipts: [],
    issues: [], agentProfiles: [], takeoverSuggestions: [], anomalies: [],
    collabGraph: { nodes: [], edges: [], agentCycles: [] },
    campaigns: [
      {
        campaignId: 'camp-1', roomId: 'room-a', title: 'Phase 2 核心重构', goal: '完成底座、隔离与投递改造',
        coordinatorAgent: 'antigravity', status: 'active', version: 3, currentPhaseKey: 'phase-1', progressPct: 33, updatedAt: now - 1000,
        phases: [
          {
            key: 'phase-1', title: '核心底座', status: 'running', steps: [
              { key: 'step-1', title: '实现活动长任务 UI', goal: '新增编排与进度可视化', ownerAgent: 'dsh', reviewerAgent: 'antigravity', status: 'running', taskId: 't-run' },
              { key: 'step-2', title: '验收核心底座', goal: '独立验收', ownerAgent: 'codex', reviewerAgent: 'dsh', status: 'reviewing', taskId: 't-rev' },
            ],
          },
          {
            key: 'phase-2', title: '集成上线', status: 'pending', steps: [
              { key: 'step-2-1', title: '全量回归', goal: '回归零失败', ownerAgent: 'dsh', reviewerAgent: 'antigravity', status: 'pending' },
            ],
          },
        ],
      },
      {
        campaignId: 'camp-2', roomId: 'room-a', title: '消息投递改造', goal: '投递账本', coordinatorAgent: 'codex',
        status: 'paused', version: 1, currentPhaseKey: null, progressPct: 0, updatedAt: now - 2000, phases: [],
      },
    ],
    liveTopology: {
      coordinators: ['antigravity'],
      nodes: [
        { agent: 'antigravity', displayName: '哈基米', isCoordinator: true, status: 'idle', roleLabel: '协调者', currentTaskTitle: null, elapsedMs: 0, activeCount: 0, pendingReviewCount: 1, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
        { agent: 'dsh', displayName: '大肥鱼', isCoordinator: false, status: 'isolated', roleLabel: '执行者', currentTaskTitle: '实现活动长任务 UI', elapsedMs: 65000, activeCount: 1, pendingReviewCount: 0, sessionState: 'isolated', isolatedReason: 'LEASE_LOST', waitingCount: 2, bindingVersion: 3 },
        { agent: 'codex', displayName: 'Codex 娘', isCoordinator: false, status: 'offline', roleLabel: '执行者', currentTaskTitle: null, elapsedMs: 0, activeCount: 0, pendingReviewCount: 0, sessionState: 'offline', waitingCount: 0, bindingVersion: 1 },
        { agent: 'muse', displayName: '缪大斯', isCoordinator: false, status: 'idle', roleLabel: '验收人', currentTaskTitle: '验收核心底座', elapsedMs: 12000, activeCount: 0, pendingReviewCount: 0, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
      ],
      edges: [
        { id: 'e1', from: 'antigravity', to: 'dsh', kind: 'dispatch', label: '实现活动长任务 UI', taskId: 't-run', roomId: 'room-a' },
        { id: 'e2', from: 'codex', to: 'antigravity', kind: 'review', label: '验收核心底座', taskId: 't-rev', roomId: 'room-a' },
        { id: 'e3', from: 'dsh', to: 'codex', kind: 'blocked', label: '等待写锁', taskId: 't-run', roomId: 'room-a' },
      ],
    },
  };
}

function overviewSlice(html) {
  const start = html.indexOf('data-collab-pane="overview"');
  const end = html.indexOf('data-collab-pane="tasks"');
  assert.ok(start >= 0 && end > start, 'overview and tasks panes must exist');
  return html.slice(start, end);
}

async function renderOverview(h) {
  await h.ready;
  const payload = overviewPayload();
  h.context.__overview = payload;
  await h.run('lastCollabOverview = __overview; collabViewTab = "overview"; collabSelectedCampaignId = null; collabSelectedPhaseKey = null; renderCollabView(document.getElementById("extPanelHost"), __overview)');
  return { host: h.element('extPanelHost'), payload };
}

test('Campaign visual UI: campaign section, phase stepper, step cards and coordinator marker', async () => {
  const h = createUiHarness(overviewPayload());
  const { host } = await renderOverview(h);
  const html = host.innerHTML;

  assert.ok(html.includes('id="collabCampaignSection"'), 'campaign section must be present');
  assert.ok(html.includes('id="collabCampaignSelect"'), 'campaign dropdown must be present');
  assert.ok(html.includes('<option value="camp-1" selected>Phase 2 核心重构 · v3</option>'));
  assert.ok(html.includes('<option value="camp-2">消息投递改造 · v1</option>'));
  assert.ok(html.includes('data-collab-action="campaign-create"'));
  assert.ok(html.includes('data-collab-action="campaign-edit" data-campaign-id="camp-1"'));
  assert.ok(html.includes('Phase 2 核心重构'));
  assert.ok(html.includes('完成底座、隔离与投递改造'));
  // coordinator avatar + label + 总控 tag
  assert.ok(html.includes('协调者：<strong>Antigravity</strong>'));
  assert.ok(html.includes('总控 · 自动派活'));
  assert.ok(html.includes('./assets/antigravity.jpg'));
  // phase stepper
  assert.ok(html.includes('data-collab-action="select-phase" data-phase-key="phase-1"'));
  assert.ok(html.includes('data-collab-action="select-phase" data-phase-key="phase-2"'));
  assert.ok(html.includes('阶段：核心底座'));
  assert.ok(html.includes('核心底座'));
  assert.ok(html.includes('集成上线'));
  // step cards: actor avatars + goal + status + view task action
  const step1 = html.slice(html.indexOf('data-step-key="step-1"') - 80, html.indexOf('data-step-key="step-2"'));
  assert.ok(step1.includes('实现活动长任务 UI'));
  assert.ok(step1.includes('新增编排与进度可视化'));
  assert.ok(step1.includes('camp-actor-role">派活<'));
  assert.ok(step1.includes('camp-actor-role">执行<'));
  assert.ok(step1.includes('camp-actor-role">验收<'));
  assert.ok(step1.includes('./assets/dsh.jpg'));
  assert.ok(step1.includes('./assets/antigravity.jpg'));
  assert.ok(step1.includes('data-collab-action="select-task" data-task-id="t-run"'));
  assert.ok(step1.includes('collab-prog-seg'));

  // switching phase via action highlights phase-2 step
  h.context.__phaseEl = { getAttribute: (k) => (k === 'data-phase-key' ? 'phase-2' : null) };
  h.run('handleCollabAction("select-phase", __phaseEl, document.getElementById("extPanelHost"))');
  const phase2Html = host.innerHTML;
  assert.ok(phase2Html.includes('阶段：集成上线'));
  assert.ok(phase2Html.includes('全量回归'));

  // switching campaign via select change event
  host.dispatch('change', { target: { id: 'collabCampaignSelect', value: 'camp-2', getAttribute: () => null } });
  const camp2Html = host.innerHTML;
  assert.ok(camp2Html.includes('data-campaign-id="camp-2"'));
  assert.ok(camp2Html.includes('消息投递改造'));
  assert.ok(camp2Html.includes('尚未编排阶段，点击「编辑活动」添加'));
});

test('Campaign visual UI: empty campaigns, active task progress rows and topology SVG', async () => {
  const h = createUiHarness(overviewPayload());
  const { host } = await renderOverview(h);
  const html = host.innerHTML;
  const overview = overviewSlice(html);

  // progress rows replace old active-task list in overview only
  assert.ok(overview.includes('collab-task-prog-list'));
  assert.ok(overview.includes('class="collab-task-prog'));
  const progList = overview.slice(overview.indexOf('collab-task-prog-list'));
  const runStart = progList.indexOf('data-task-id="t-run"');
  const runRow = progList.slice(runStart, runStart + 900);
  assert.ok(runRow.includes('data-prog="dispatch"') && runRow.includes('data-prog="execute"') && runRow.includes('data-prog="review"') && runRow.includes('data-prog="merge"'));
  assert.ok(runRow.includes('collab-prog-seg st-current'), 'running task must show current segment');
  assert.ok(runRow.includes('collab-prog-timer') && runRow.includes('⏱ 1m 5s'));
  assert.ok(runRow.includes('collab-prog-arrow">›<'));
  assert.equal(overview.includes('class="collab-row"'), false, 'overview must not keep the old row list');
  // pending_review -> review current; completed+integrated -> merge done
  const segs = JSON.parse(h.run('JSON.stringify(__overview.tasks.map(collabTaskSegments))'));
  assert.deepEqual(segs[0], ['done', 'current', 'pending', 'pending']);
  assert.deepEqual(segs[1], ['done', 'done', 'current', 'pending']);
  assert.deepEqual(segs[2], ['done', 'done', 'done', 'done']);

  // old tasks tab keeps its own single-line rows
  const tasksStart = html.indexOf('data-collab-pane="tasks"');
  const tasksPane = html.slice(tasksStart, html.indexOf('data-collab-pane="reviews"'));
  assert.ok(tasksPane.includes('class="collab-row"'));
  assert.ok(tasksPane.includes('collab-row-title'));

  // topology svg: 4 nodes, coordinator halo/crown, isolated marker, task/duration, 3 edge kinds
  assert.ok(overview.includes('id="collabTopologySection"'));
  assert.ok(overview.includes('class="collab-topo-svg"'));
  for (const ag of ['antigravity', 'dsh', 'codex', 'muse']) assert.ok(overview.includes('data-agent="' + ag + '"'));
  assert.ok(overview.includes('is-coordinator'));
  assert.ok(overview.includes('topo-crown') && overview.includes('topo-halo'));
  assert.ok(overview.includes('is-isolated'));
  assert.ok(overview.includes('topo-iso') && overview.includes('隔离 · LEASE_LOST'));
  assert.ok(overview.includes('1m 5s'));
  assert.ok(overview.includes('topo-edge-dispatch') && overview.includes('topo-edge-review') && overview.includes('topo-edge-blocked'));
  assert.ok(overview.includes('topoArrow-dispatch') && overview.includes('topoArrow-review') && overview.includes('topoArrow-blocked'));
  assert.ok(overview.includes('./assets/dsh.jpg'));

  // empty active tasks -> progress list hidden; campaigns/liveTopology absent degrade gracefully
  h.context.__empty = { ...overviewPayload(), tasks: [], campaigns: [], liveTopology: null };
  h.run('renderCollabView(document.getElementById("extPanelHost"), __empty)');
  const emptyHtml = host.innerHTML;
  const emptyOverview = overviewSlice(emptyHtml);
  assert.equal(emptyOverview.includes('collab-task-prog-list'), false, 'empty active tasks must hide the progress list');
  assert.ok(emptyOverview.includes('暂无活动长任务'));
  assert.equal(emptyOverview.includes('collabTopologySection'), false, 'missing topology must not render the section');
});

test('Campaign visual UI: modal open/add/remove and create/edit submit with command receipt toast', async () => {
  const h = createUiHarness(overviewPayload());
  const { host } = await renderOverview(h);

  // open create modal
  h.run('handleCollabAction("campaign-create", { getAttribute: () => null }, document.getElementById("extPanelHost"))');
  assert.equal(h.run('campaignModalEl.hidden'), false);
  let modalHtml = h.run('campaignModalEl.innerHTML');
  assert.ok(modalHtml.includes('创建活动长任务'));
  assert.ok(modalHtml.includes('data-camp-field="title"'));
  assert.ok(modalHtml.includes('data-camp-field="coordinatorAgent"'));
  assert.ok(modalHtml.includes('data-collab-action="campaign-submit"'));
  assert.ok(modalHtml.includes('data-collab-action="campaign-add-phase"'));
  assert.ok(modalHtml.includes('data-collab-action="campaign-add-step"'));

  // add phase / add step / remove step / remove phase
  h.run('handleCollabAction("campaign-add-phase", { getAttribute: () => null }, document.getElementById("extPanelHost"))');
  let draft = JSON.parse(h.run('JSON.stringify(collabModalDraft)'));
  assert.equal(draft.phases.length, 2);
  h.context.__stepEl = { getAttribute: (k) => (k === 'data-phase-idx' ? '0' : null) };
  h.run('handleCollabAction("campaign-add-step", __stepEl, document.getElementById("extPanelHost"))');
  draft = JSON.parse(h.run('JSON.stringify(collabModalDraft)'));
  assert.equal(draft.phases[0].steps.length, 2);
  h.context.__rmStepEl = { getAttribute: (k) => (k === 'data-phase-idx' ? '0' : (k === 'data-step-idx' ? '1' : null)) };
  h.run('handleCollabAction("campaign-remove-step", __rmStepEl, document.getElementById("extPanelHost"))');
  draft = JSON.parse(h.run('JSON.stringify(collabModalDraft)'));
  assert.equal(draft.phases[0].steps.length, 1);
  h.context.__rmPhaseEl = { getAttribute: (k) => (k === 'data-phase-idx' ? '1' : null) };
  h.run('handleCollabAction("campaign-remove-phase", __rmPhaseEl, document.getElementById("extPanelHost"))');
  draft = JSON.parse(h.run('JSON.stringify(collabModalDraft)'));
  assert.equal(draft.phases.length, 1);

  // empty title validation blocks submit
  const callsBefore = h.calls.length;
  await h.run('submitCampaignModal()');
  assert.equal(h.calls.length, callsBefore, 'empty title must not call the API');
  assert.ok(h.run('campaignModalEl.innerHTML').includes('请填写活动标题'));
  assert.equal(h.run('campaignModalEl.hidden'), false);

  // fill draft and submit create
  h.run('collabModalDraft.title = "Phase 2 核心重构"; collabModalDraft.goal = "完成底座与投递改造"; collabModalDraft.phases[0].title = "核心底座"; collabModalDraft.phases[0].steps[0].title = "实现活动长任务 UI"; collabModalDraft.phases[0].steps[0].goal = "新增编排"; collabModalDraft.phases[0].steps[0].taskId = "t-run"');
  h.setCreate({ ok: true, campaign: { campaignId: 'camp-1', currentPhaseKey: 'phase-1' }, commandReceipt: { targetAgent: 'antigravity', wakeupFeedback: [] } });
  await h.run('submitCampaignModal()');
  const postCall = h.calls.find((c) => c.url === '/api/campaigns' && c.method === 'POST');
  assert.ok(postCall, 'POST /api/campaigns must be called');
  assert.equal(postCall.body.title, 'Phase 2 核心重构');
  assert.equal(postCall.body.goal, '完成底座与投递改造');
  assert.equal(postCall.body.roomId, 'room-a');
  assert.equal(postCall.body.coordinatorAgent, 'antigravity');
  assert.equal(postCall.body.dispatchCommand, true);
  assert.equal(postCall.body.phases[0].key, 'phase-1');
  assert.equal(postCall.body.phases[0].title, '核心底座');
  assert.equal(postCall.body.phases[0].steps[0].title, '实现活动长任务 UI');
  assert.equal(postCall.body.phases[0].steps[0].taskId, 't-run');
  assert.equal(h.run('campaignModalEl.hidden'), true, 'modal must close after save');
  assert.equal(h.run('collabSelectedCampaignId'), 'camp-1');
  const toastTexts = () => h.element('toastStack').children.map((c) => c.textContent);
  assert.ok(toastTexts().some((t) => t.includes('已向 Antigravity 发出新命令')), 'commandReceipt must surface target toast');
  assert.equal(h.context.__overview && true, true);

  // edit modal prefilled + PATCH without roomId
  h.run('openCampaignModal("edit", "camp-1")');
  assert.equal(h.run('campaignModalEl.hidden'), false);
  modalHtml = h.run('campaignModalEl.innerHTML');
  assert.ok(modalHtml.includes('编辑活动长任务'));
  assert.ok(modalHtml.includes('value="Phase 2 核心重构"'));
  assert.ok(modalHtml.includes('data-camp-field="changeNote"'));
  draft = JSON.parse(h.run('JSON.stringify(collabModalDraft)'));
  assert.equal(draft.phases.length, 2);
  assert.equal(draft.phases[0].steps[0].taskId, 't-run');
  h.run('collabModalDraft.title = "Phase 2 核心重构（修订）"; collabModalDraft.changeNote = "调整阶段"');
  h.setEdit({ ok: true, campaign: { campaignId: 'camp-1', currentPhaseKey: 'phase-1' }, diff: [{ field: 'title' }] });
  await h.run('submitCampaignModal()');
  const patchCall = h.calls.find((c) => c.url === '/api/campaigns/camp-1' && c.method === 'PATCH');
  assert.ok(patchCall, 'PATCH /api/campaigns/:id must be called');
  assert.equal(patchCall.body.title, 'Phase 2 核心重构（修订）');
  assert.equal(patchCall.body.changeNote, '调整阶段');
  assert.equal('roomId' in patchCall.body, false, 'edit must not send roomId');
  assert.equal(patchCall.body.dispatchCommand, true);
  assert.equal(h.run('campaignModalEl.hidden'), true);
  assert.ok(toastTexts().some((t) => t.includes('活动已保存')));
});

test('Clipboard UI fallback: browser clipboard unavailable or failing falls back to host clipboard', async () => {
  // 1) no navigator.clipboard -> POST /api/clipboard/read -> inserted into input
  const h1 = createUiHarness(overviewPayload(), { clipboardText: '宿主机文本一' });
  await h1.ready;
  const val1 = await h1.run('pasteIntoInputContext().then(() => document.getElementById("msgInput").value)');
  assert.equal(val1, '宿主机文本一');
  assert.ok(h1.calls.some((c) => c.url === '/api/clipboard/read' && c.method === 'POST'));
  assert.ok(h1.element('toastStack').children.some((c) => c.textContent.includes('已粘贴')));

  // 2) navigator.clipboard.readText throws -> still falls back
  const failingClip = { readText: async () => { throw new Error('denied'); } };
  const h2 = createUiHarness(overviewPayload(), { clipboardText: '宿主机文本二', navigator: { clipboard: failingClip } });
  await h2.ready;
  const val2 = await h2.run('pasteIntoInputContext().then(() => document.getElementById("msgInput").value)');
  assert.equal(val2, '宿主机文本二');
  assert.ok(h2.calls.some((c) => c.url === '/api/clipboard/read'));

  // 3) host clipboard empty -> explicit empty toast
  const h3 = createUiHarness(overviewPayload(), { clipboardText: '' });
  await h3.ready;
  await h3.run('pasteIntoInputContext()');
  assert.ok(h3.element('toastStack').children.some((c) => c.textContent.includes('剪贴板为空')));

  // 4) host clipboard backend failure -> guidance toast, no crash
  const h4 = createUiHarness(overviewPayload(), { clipboardError: true });
  await h4.ready;
  await h4.run('pasteIntoInputContext()');
  assert.ok(h4.element('toastStack').children.some((c) => c.textContent.includes('无法直接读取剪贴板')));
});

test('Campaign visual UI: source/CSS markers and SSE campaign.changed wiring', async () => {
  for (const marker of [
    'readHostClipboardFallback', "'/api/clipboard/read'", "eventType === 'campaign.changed'",
    'collabCampaignsHtml', 'collabTopologyHtml', 'collabTaskProgressRowHtml', 'campaignModalHtml',
    'openCampaignModal', 'submitCampaignModal', 'data-collab-action="campaign-edit"', 'data-collab-action="campaign-submit"',
    'collabCampaignSelect', 'liveTopology',
  ]) assert.ok(appSource.includes(marker), 'app.js missing ' + marker);
  assert.ok(appSource.includes("const REALTIME_EVENT_TYPES = ['message.created', 'task.changed', 'session.state_changed', 'room.status_changed'];"));
  assert.ok(appSource.includes("const REALTIME_EXTRA_EVENT_TYPES = ['campaign.changed'];"));
  assert.ok(appSource.includes("REALTIME_EVENT_TYPES.concat(REALTIME_EXTRA_EVENT_TYPES).join(','"));

  for (const marker of [
    '#newSessionMenuBtn', '.camp-card', '.camp-phases', '.camp-phase-node', '.camp-step-card', '.camp-step-actors',
    '.camp-actor', '.collab-task-prog', '.collab-prog-seg', '.collab-prog-timer', '.collab-topo-svg',
    '.topo-edge-dispatch', '.topo-crown', '.camp-modal-backdrop', '.camp-modal',
  ]) assert.ok(cssSource.includes(marker), 'styles.css missing ' + marker);

  for (const marker of ['/api/clipboard/read', 'readWindowsClipboard', 'readClipboard: providedReadClipboard']) {
    assert.ok(boardHttpSource.includes(marker), 'board_http.mjs missing ' + marker);
  }

  const h = createUiHarness(overviewPayload());
  await h.ready;
  assert.equal(h.run("REALTIME_EXTRA_EVENT_TYPES.includes('campaign.changed')"), true);
});

test('Collab polish: overview keeps only campaign + topology; decisions/blocked move to more tab', async () => {
  const h = createUiHarness(overviewPayload());
  const { host } = await renderOverview(h);
  const base = overviewPayload();
  const withPending = {
    ...base,
    pendingDecisions: [{ decisionId: 'd1', title: '是否切换独立凭据', proposerAgent: 'dsh', options: [{ id: 'a', label: '同意' }, { id: 'b', label: '拒绝' }], recommendedOption: 'a', createdAt: Date.now() }],
    anomalies: [{ severity: 'warn', code: 'ISO', title: '隔离会话', detail: 'dsh 处于隔离态' }],
  };
  h.context.__pending = withPending;
  await h.run('renderCollabView(document.getElementById("extPanelHost"), __pending)');
  const html = host.innerHTML;
  const overview = overviewSlice(html);

  // 下方主区只保留活动长任务与拓扑图两个板块
  assert.ok(overview.includes('id="collabCampaignSection"'));
  assert.ok(overview.includes('id="collabTopologySection"'));
  assert.equal(overview.includes('异常预警引擎'), false, 'blocked section must leave overview');
  assert.equal(overview.includes('阻塞与异常（'), false, 'blocked section must leave overview');
  assert.equal(overview.includes('需要老大拍板'), false, 'decision center must leave overview');
  const moreHtml = html.slice(html.indexOf('data-collab-pane="more"'));
  assert.ok(moreHtml.includes('需要老大拍板'), 'decision center preserved in more tab');
  assert.ok(moreHtml.includes('异常预警引擎'), 'blocked anomalies preserved in more tab');

  // Agent 状态与活跃任务：默认折叠但内容仍在 DOM；并入顶部胶囊按钮
  assert.ok(overview.includes('data-overview-fold="overviewAgents" hidden'));
  assert.ok(overview.includes('data-overview-fold="overviewTasks" hidden'));
  assert.ok(overview.includes('data-collab-action="toggle-overview-fold" data-fold-key="overviewAgents"'));
  assert.ok(overview.includes('data-collab-action="toggle-overview-fold" data-fold-key="overviewTasks"'));
  assert.ok(overview.includes('隔离原因：LEASE_LOST'), 'agent cards still rendered inside fold');
  assert.ok(overview.includes('collab-task-prog-list'), 'active task rows still rendered inside fold');
  assert.ok(overview.includes('Agent 状态（4）'));
  assert.ok(overview.includes('活跃任务（2）'));

  // 点击「在线」胶囊展开/收起 Agent 状态
  const agentsBtn = new FakeElement('BUTTON');
  agentsBtn.setAttribute('data-collab-action', 'toggle-overview-fold');
  agentsBtn.setAttribute('data-fold-key', 'overviewAgents');
  host.dispatch('click', { target: agentsBtn });
  let out = overviewSlice(host.innerHTML);
  assert.equal(out.includes('data-overview-fold="overviewAgents" hidden'), false, 'online pill must expand agent cards');
  assert.ok(out.includes('data-overview-fold="overviewAgents">'));
  host.dispatch('click', { target: agentsBtn });
  out = overviewSlice(host.innerHTML);
  assert.ok(out.includes('data-overview-fold="overviewAgents" hidden'));

  // 点击任一度量胶囊（执行中/等待/受阻/待验收）展开/收起活跃任务
  const tasksBtn = new FakeElement('BUTTON');
  tasksBtn.setAttribute('data-collab-action', 'toggle-overview-fold');
  tasksBtn.setAttribute('data-fold-key', 'overviewTasks');
  host.dispatch('click', { target: tasksBtn });
  out = overviewSlice(host.innerHTML);
  assert.equal(out.includes('data-overview-fold="overviewTasks" hidden'), false, 'task pill must expand active tasks');
  assert.ok(out.includes('data-overview-fold="overviewTasks">'));
  host.dispatch('click', { target: tasksBtn });
  out = overviewSlice(host.innerHTML);
  assert.ok(out.includes('data-overview-fold="overviewTasks" hidden'));

  // 源码标记
  for (const marker of ['toggle-overview-fold', 'collabOverviewSignature', 'collabPatchUpdatedAt', 'data-collab-updated']) {
    assert.ok(appSource.includes(marker), 'app.js missing ' + marker);
  }
  for (const marker of ['.collab-overview-fold', '.collab-kpi-toggle', '.collab-panel.collab-v2']) {
    assert.ok(cssSource.includes(marker), 'styles.css missing ' + marker);
  }
});

test('Collab polish: unchanged refresh skips innerHTML rebuild; scrollTop survives re-render and rAF restore', async () => {
  const h = createUiHarness(overviewPayload());
  const { host } = await renderOverview(h);
  h.run('activePanelId = "collab"');

  // 直接重渲染：保留 host.scrollTop
  host.scrollTop = 320;
  h.run('renderCollabView(document.getElementById("extPanelHost"), __overview)');
  assert.equal(host.scrollTop, 320, 'direct re-render must preserve scrollTop');

  // 数据签名剔除波动字段
  assert.equal(
    h.run("JSON.stringify(collabOverviewSignature({ ok: true, generatedAt: 1, x: { elapsedMs: 5, n: 1 } })) === JSON.stringify(collabOverviewSignature({ ok: true, generatedAt: 2, x: { elapsedMs: 99, n: 1 } }))"),
    true, 'signature must ignore generatedAt/elapsedMs'
  );
  assert.equal(
    h.run("collabOverviewSignature({ ok: true, x: 1 }) === collabOverviewSignature({ ok: true, x: 2 })"),
    false, 'signature must detect real data changes'
  );

  // 数据未变的后台刷新必须跳过 innerHTML 重建（不丢失滚动位置与 DOM）
  host.scrollTop = 320;
  const countBefore = h.run('collabRenderCount');
  await h.run('refreshCollabOverview()');
  assert.equal(h.run('collabRenderCount'), countBefore, 'unchanged refresh must not rebuild innerHTML');
  assert.equal(host.scrollTop, 320, 'unchanged refresh must keep scrollTop');

  // 数据有变时重建并在 rAF 后再次恢复滚动（模拟布局阶段把 scrollTop 归零）
  const rafQueue = [];
  h.context.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
  h.context.cancelAnimationFrame = () => {};
  host.scrollTop = 260;
  const changed = { ...overviewPayload(), summary: { ...overviewPayload().summary, runningTasks: 2 } };
  h.context.__changed = changed;
  h.run('renderCollabView(document.getElementById("extPanelHost"), __changed)');
  assert.equal(h.run('collabRenderCount'), countBefore + 1, 'changed data must rebuild');
  assert.equal(host.scrollTop, 260, 'changed re-render restores scrollTop synchronously');
  host.scrollTop = 0; // 模拟浏览器布局/滚动锚定把位置归零
  while (rafQueue.length) { const fn = rafQueue.shift(); fn(); }
  assert.equal(host.scrollTop, 260, 'rAF must re-apply saved scrollTop after layout');

  // 切 Tab 时显式归零仍生效
  h.run('collabResetScroll = true; renderCollabView(document.getElementById("extPanelHost"), __changed)');
  while (rafQueue.length) { const fn = rafQueue.shift(); fn(); }
  assert.equal(host.scrollTop, 0, 'collabResetScroll must reset scrollTop to 0');
});
