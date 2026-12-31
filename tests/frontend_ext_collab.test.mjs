import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_DIR = path.join(ROOT, 'broker', 'board-ui');
const APP_SOURCE = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8');
const HTML_SOURCE = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(UI_DIR, 'styles.css'), 'utf8');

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
    this.children = [];
    this.options = [];
    this.style = {
      setProperty: (k, v) => { this.style[k] = v; }
    };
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
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k); }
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
    if (!arr) return;
    this._listeners.set(ev, arr.filter((x) => x !== fn));
  }
  dispatch(ev, payload = {}) {
    for (const fn of [...(this._listeners.get(ev) || [])]) fn(payload);
  }
}

function createHarness({ search = '', storage = new Map(), clipboard = null, overviewHandler = null, innerHeight = 720, stateHandler = null, onHostWrite = null, selectionText = '' } = {}) {
  let currentSelection = selectionText;
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('DIV', id));
    return elements.get(id);
  };
  for (const id of ['agyModel', 'agyEffort', 'codexModel', 'codexEffort', 'dshModel', 'dshEffort']) element(id).tagName = 'SELECT';
  element('msgInput').tagName = 'TEXTAREA';
  element('extPanelHost').hidden = true;

  const docElement = new FakeElement('HTML', 'html');
  const document = {
    documentElement: docElement,
    body: new FakeElement('BODY', 'body'),
    getElementById: (id) => element(id),
    createElement: (tag) => new FakeElement(tag),
    getSelection: () => ({ toString: () => currentSelection }),
  };

  const fetchCalls = [];
  const fetchStub = async (url, options = {}) => {
    const raw = String(url);
    fetchCalls.push({ url: raw, method: options.method || 'GET', body: options.body });
    if (raw.startsWith('/api/collab/overview')) {
      if (overviewHandler) return await overviewHandler(raw);
      return Response.json({ ok: true, generatedAt: Date.now(), summary: { onlineAgents: 3, totalAgents: 4, runningTasks: 1, waitingTasks: 0, blockedTasks: 0, pendingReviewTasks: 1, activeClaims: 1, staleClaims: 0, pendingApprovals: 0 }, agents: [], writeClaims: [], claimHistory: [], tasks: [], dependencyCycles: [], pendingApprovals: [] });
    }
    if (raw === '/api/state' || raw.startsWith('/api/state?')) {
      if (stateHandler) return await stateHandler(raw);
      return Response.json({
        ok: true, pid: 9001, roomId: 'room-latest',
        rooms: [{ room_id: 'room-latest', title: '最新房间', status: 'active', msg_count: 1, active_task_count: 0 }, { room_id: 'main-group', title: '主群', status: 'active', msg_count: 1, active_task_count: 0 }],
        messages: [], tasks: []
      });
    }
    if (raw === '/api/post') return Response.json({ ok: true });
    if (raw === '/api/clipboard/write') {
      if (onHostWrite) {
        let body = null;
        try { body = options.body ? JSON.parse(String(options.body)) : null; } catch {}
        onHostWrite(body);
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    }
    if (raw.startsWith('/api/collab/recommend')) {
      return Response.json({ ok: true, recommendations: [{ agent: 'antigravity', score: 92, available: true, matchedSkills: ['frontend'], reasons: ['匹配能力：frontend (+14)'] }] });
    }
    if (raw.startsWith('/api/collab/')) return Response.json({ ok: true });
    if (raw.endsWith('-models')) return Response.json({ ok: true, models: [] });
    return new Response('not found', { status: 404 });
  };

  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };
  const location = { href: 'http://127.0.0.1:18866/board' + search, origin: 'http://127.0.0.1:18866', search };
  const history = {
    replaceState(_, __, nextUrl) {
      const resolved = new URL(nextUrl, location.origin);
      location.href = resolved.href;
      location.search = resolved.search;
    }
  };
  const winListeners = new Map();
  const windowObject = {
    innerWidth: 1280,
    innerHeight,
    location,
    localStorage,
    navigator: clipboard ? { clipboard } : {},
    getSelection: () => ({ toString: () => currentSelection }),
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      if (!winListeners.has(ev)) return;
      winListeners.set(ev, winListeners.get(ev).filter((x) => x !== fn));
    },
    dispatch(ev, payload = {}) {
      for (const fn of [...(winListeners.get(ev) || [])]) fn(payload);
    },
  };
  windowObject.window = windowObject;

  const context = vm.createContext({
    window: windowObject,
    navigator: windowObject.navigator,
    document,
    localStorage,
    location,
    history,
    fetch: fetchStub,
    URL,
    URLSearchParams,
    Response,
    Date,
    Promise,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
  });
  vm.runInContext(APP_SOURCE, context, { filename: 'board-ui/app.js' });
  const ready = vm.runInContext('Promise.all([refresh(), loadAgyModels(), loadDshModels(), loadCodexModels()])', context);
  const run = (code) => vm.runInContext(code, context);
  return { context, element, docElement, document, storage, fetchCalls, run, ready, window: windowObject, setSelection: (t) => { currentSelection = String(t); } };
}

test('HTML and CSS preserve Pixel UI contract while adding extension slots and drag handle', () => {
  assert.equal((HTML_SOURCE.match(/<script\b/g) || []).length, 2, 'must keep exact 2 script tags');
  assert.equal(HTML_SOURCE.includes('<style'), false, 'must keep zero inline style blocks');
  for (const id of ['extPanelBtns', 'extPanelHost', 'composerActions', 'composerResizeHandle']) {
    assert.match(HTML_SOURCE, new RegExp(`id="${id}"`), id);
  }
  assert.ok(CSS_SOURCE.includes('var(--b-dot, #E3DACB)'));
  assert.ok(CSS_SOURCE.includes('.cbox-grip'));
  assert.ok(CSS_SOURCE.includes('.collab-panel'));
});

test('ISSUE-006: AGENT_ROOM_EXT registers themes, composer actions, panels and event hooks without writing storage on boot', async () => {
  const storage = new Map();
  const h = createHarness({ storage });
  await h.ready;
  assert.equal(storage.size, 0, 'boot must never write localStorage');
  assert.equal(h.run('window.AGENT_ROOM_EXT.version'), '1.0.0');
  assert.ok(h.run('window.AGENT_ROOM_EXT.getSlot("composerActions") === document.getElementById("composerActions")'));

  const seenEvents = [];
  h.context.__seen = seenEvents;
  h.run('const off = window.AGENT_ROOM_EXT.on("themeChange", (e) => __seen.push(e.id)); window.AGENT_ROOM_EXT.registerTheme("midnight", { label: "暗夜", tokens: { "--b0": "#111" } }); window.AGENT_ROOM_EXT.applyTheme("midnight", { persist: true }); off(); window.AGENT_ROOM_EXT.applyTheme("retro-warm");');
  assert.deepEqual(seenEvents, ['midnight']);
  assert.equal(h.docElement.getAttribute('data-theme'), 'retro-warm');
  assert.equal(h.docElement.style['--b0'], '#111');
  assert.equal(storage.get('ab_theme'), 'midnight');

  let clicked = 0;
  h.context.__click = () => { clicked++; };
  h.run('window.AGENT_ROOM_EXT.registerComposerAction({ id: "custom-x", label: "自定义", order: 99, onClick: () => __click() })');
  const btns = h.element('composerActions').children;
  assert.ok(btns.some((b) => b.id === 'cact-custom-x'));
  btns.find((b) => b.id === 'cact-custom-x').onclick();
  assert.equal(clicked, 1);
  assert.equal(h.run('window.AGENT_ROOM_EXT.unregisterComposerAction("custom-x")'), true);
  assert.equal(h.element('composerActions').children.some((b) => b.id === 'cact-custom-x'), false);
});

test('ISSUE-005: composer copy, cut and paste handle selections, fallbacks and preserve text on clipboard denial', async () => {
  let clipMem = '';
  let denyWrite = false;
  let denyRead = false;
  const clipboard = {
    async writeText(t) { if (denyWrite) throw new Error('NotAllowedError'); clipMem = t; },
    async readText() { if (denyRead) throw new Error('NotAllowedError'); return clipMem; }
  };
  const h = createHarness({ clipboard });
  await h.ready;
  const input = h.element('msgInput');
  const clickMenu = async (label) => {
    input.dispatch('contextmenu', { clientX: 80, clientY: 120, preventDefault() {} });
    const btn = h.element('boardContextMenu').children.find((b) => b.textContent === label);
    assert.ok(btn, 'context menu item missing: ' + label);
    await btn.onclick();
  };

  // Empty copy shows error toast
  await clickMenu('复制');
  assert.ok(h.element('toastStack').children.at(-1).textContent.includes('无可复制内容'));

  // Copy selected substring
  input.value = 'hello world';
  input.selectionStart = 6;
  input.selectionEnd = 11;
  await clickMenu('复制');
  assert.equal(clipMem, 'world');

  // Cut selected substring removes only selection
  input.selectionStart = 0;
  input.selectionEnd = 6;
  await clickMenu('剪切');
  assert.equal(clipMem, 'hello ');
  assert.equal(input.value, 'world');

  // Paste inserts at caret
  input.selectionStart = 5;
  input.selectionEnd = 5;
  await clickMenu('粘贴');
  assert.equal(input.value, 'worldhello ');

  // Denied write during cut MUST NOT delete user text
  denyWrite = true;
  input.value = 'important draft';
  input.selectionStart = 0;
  input.selectionEnd = 9;
  await clickMenu('剪切');
  assert.equal(input.value, 'important draft', 'failed clipboard write must preserve input value');
  assert.ok(h.element('toastStack').children.at(-1).textContent.includes('Ctrl+X'));

  // Denied read during paste shows actionable Ctrl+V hint and focuses input
  denyRead = true;
  input.focused = false;
  await clickMenu('粘贴');
  assert.equal(input.focused, true);
  assert.ok(h.element('toastStack').children.at(-1).textContent.includes('Ctrl+V'));
});

test('ISSUE-005: feed context menu copies selected text via host clipboard fallback when WebView denies clipboard write', async () => {
  const hostWrites = [];
  let clipWrites = 0;
  const h = createHarness({
    clipboard: {
      async writeText() { clipWrites += 1; throw new Error('NotAllowedError'); },
      async readText() { return ''; }
    },
    onHostWrite: (body) => { hostWrites.push(body && body.text); },
  });
  await h.ready;
  h.setSelection('待复制的选中文字');
  const msgList = h.element('msgList');
  // 模拟右键 mousedown 先快照选区，随后 WebView 在 contextmenu 前折叠选区
  msgList.dispatch('mousedown', { button: 2 });
  h.setSelection('');
  const msgEl = { dataset: { msgIdx: '0' }, querySelector: () => ({ textContent: '整条消息正文' }) };
  const target = { closest: (sel) => sel === '.msg' ? msgEl : null };
  msgList.dispatch('contextmenu', { clientX: 100, clientY: 120, preventDefault() {}, target });
  const menu = h.element('boardContextMenu');
  assert.equal(menu.hidden, false, 'feed context menu must open');
  const copySel = menu.children.find((b) => b.textContent === '复制选中文本');
  assert.ok(copySel, 'menu must keep 复制选中文本 from mousedown selection snapshot');
  await copySel.onclick();
  assert.equal(clipWrites, 1, 'browser clipboard write must be tried first');
  assert.deepEqual(hostWrites, ['待复制的选中文字']);
  assert.ok(h.element('toastStack').children.at(-1).textContent.includes('已复制'));

  msgList.dispatch('contextmenu', { clientX: 100, clientY: 120, preventDefault() {}, target });
  const copyAll = menu.children.find((b) => b.textContent === '复制整条消息');
  assert.ok(copyAll, 'menu must keep 复制整条消息');
  await copyAll.onclick();
  assert.deepEqual(hostWrites, ['待复制的选中文字', '整条消息正文']);
  assert.ok(h.element('toastStack').children.at(-1).textContent.includes('已复制整条消息'));
});

test('ISSUE-007: composer top grip drag clamps height, persists only on drag, restores on reload and resets on dblclick', async () => {
  const storage = new Map();
  const h = createHarness({ storage, innerHeight: 700 });
  await h.ready;
  assert.equal(storage.has('ab_composer_height'), false, 'boot must not write height');

  const grip = h.element('composerResizeHandle');
  const input = h.element('msgInput');
  // Drag upward by 120px from default 64 -> 184px (clamped within [48, 315])
  grip.dispatch('pointerdown', { button: 0, clientY: 500 });
  h.window.dispatch('pointermove', { clientY: 380 });
  h.window.dispatch('pointerup', {});
  assert.equal(input.style.height, '184px');
  assert.equal(storage.get('ab_composer_height'), '184');

  // Extreme upward drag clamps to maxComposerHeight (floor(700*0.45)=315)
  grip.dispatch('pointerdown', { button: 0, clientY: 500 });
  h.window.dispatch('pointermove', { clientY: -200 });
  h.window.dispatch('pointerup', {});
  assert.equal(input.style.height, '315px');
  assert.equal(storage.get('ab_composer_height'), '315');

  // Reload restores saved height without rewriting storage
  const h2 = createHarness({ storage: new Map(storage), innerHeight: 700 });
  await h2.ready;
  assert.equal(h2.element('msgInput').style.height, '315px');

  // Double-click resets to default and clears storage key
  h2.element('composerResizeHandle').dispatch('dblclick', {});
  assert.equal(h2.element('msgInput').style.height, '');
  assert.equal(h2.storage.has('ab_composer_height'), false);
});

test('ISSUE-008 Phase 1 UI: zero collab fetch on chat boot, live fetch on open, renders claims/agents/tasks and jumps to room', async () => {
  const overviewPayload = {
    ok: true,
    generatedAt: Date.now(),
    staleHeartbeatMs: 120000,
    summary: { onlineAgents: 3, totalAgents: 4, runningTasks: 1, waitingTasks: 0, blockedTasks: 1, pendingReviewTasks: 1, activeClaims: 1, staleClaims: 1, pendingApprovals: 1 },
    agents: [
      { agent: 'antigravity', registered: true, agentStatus: 'idle', heartbeatAt: Date.now() - 2000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 1, currentTask: null },
      { agent: 'dsh', registered: true, agentStatus: 'running', heartbeatAt: Date.now() - 300000, heartbeatStale: true, activeSlotCount: 1, activeClaimCount: 0, currentTask: { taskId: 't1', roomId: 'main-group', prompt: '实现后端接口', elapsedMs: 12000 } }
    ],
    writeClaims: [
      { claimId: 'c1', project: 'agent-room', repoPath: 'D:\\Workspace\\projects\\agent-room', worktreePath: 'D:\\Workspace\\worktrees\\collab-backend', branch: 'feat/collab-backend', scope: ['core/'], ownerAgent: 'dsh', status: 'active', heartbeatAt: Date.now() - 300000, heartbeatStale: true, overlapWarnings: [{ claimId: 'c2' }] }
    ],
    claimHistory: [{ action: 'claimed', actor: 'dsh' }],
    tasks: [
      { taskId: 't-review', roomId: 'main-group', roomTitle: '主群', originAgent: 'antigravity', targetAgent: 'dsh', reviewerAgent: 'antigravity', execStatus: 'completed', deliveryStatus: 'pending_review', deliveryCommit: 'abc1234', deliverySummary: '后端完成', stage: 'pending_review', prompt: '实现协作中心后端', blockers: [] }
    ],
    dependencyCycles: [['t-a', 't-b']],
    pendingApprovals: [{ approvalId: 'ap1', agent: 'codex', actionType: 'deploy', summary: '需要老大审批', riskLevel: 'high' }]
  };

  const h = createHarness({ overviewHandler: async () => Response.json(overviewPayload) });
  await h.ready;
  assert.equal(h.fetchCalls.some((c) => c.url.startsWith('/api/collab/overview')), false, 'chat boot must not fetch collab overview');

  // Open collab panel
  h.run('window.AGENT_ROOM_EXT.openPanel("collab")');
  await h.run('refreshCollabOverview()');
  assert.equal(h.fetchCalls.some((c) => c.url === '/api/collab/overview'), true);
  assert.equal(h.element('extPanelHost').hidden, false);
  assert.equal(h.document.body.classList.contains('ext-panel-open'), true);
  assert.equal(new URL(h.window.location.href).searchParams.get('view'), 'collab');

  const html = h.element('extPanelHost').innerHTML;
  assert.ok(html.includes('协作中心'));
  assert.ok(html.includes('状态可能过期'));
  assert.ok(html.includes('待确认（心跳过期）'));
  assert.ok(html.includes('写域重叠预警(1)'));
  assert.ok(html.includes('检测到任务依赖循环'));
  assert.ok(html.includes('需要老大拍板'));
  assert.ok(html.includes('abc1234'));

  // Jumping to room closes collab panel and updates URL
  h.run('switchRoom("main-group")');
  assert.equal(h.run('window.AGENT_ROOM_EXT.getActivePanel()'), null);
  assert.equal(h.element('extPanelHost').hidden, true);
  assert.equal(new URL(h.window.location.href).searchParams.get('view'), null);
  assert.equal(new URL(h.window.location.href).searchParams.get('room'), 'main-group');

  // Direct ?view=collab&mock=1 opens collab panel with zero network fetches
  const mockH = createHarness({ search: '?mock=1&view=collab' });
  await mockH.ready;
  await mockH.run('refreshCollabOverview()');
  assert.equal(mockH.fetchCalls.length, 0);
  assert.equal(mockH.run('window.AGENT_ROOM_EXT.getActivePanel()'), 'collab');
  assert.ok(mockH.element('extPanelHost').innerHTML.includes('feat/frontend-ext-collab'));
});

test('ISSUE-008 Phase 2 UI: cross-room unread and @mention badges stay read-only on boot and clear on room switch', async () => {
  const storage = new Map();
  let poll = 0;
  const h = createHarness({
    storage,
    stateHandler: async () => {
      poll++;
      if (poll <= 2) {
        return Response.json({
          ok: true, pid: 9001, roomId: 'room-latest',
          rooms: [
            { room_id: 'room-latest', title: '最新房间', status: 'active', msg_count: 1, active_task_count: 0, last_msg_id: 10, last_keith_mention_id: 0, last_broadcast_id: 0 },
            { room_id: 'main-group', title: '主群', status: 'active', msg_count: 2, active_task_count: 0, last_msg_id: 20, last_keith_mention_id: 0, last_broadcast_id: 0 }
          ],
          messages: [], tasks: []
        });
      }
      return Response.json({
        ok: true, pid: 9001, roomId: 'room-latest',
        rooms: [
          { room_id: 'room-latest', title: '最新房间', status: 'active', msg_count: 1, active_task_count: 0, last_msg_id: 10, last_keith_mention_id: 0, last_broadcast_id: 0 },
          { room_id: 'main-group', title: '主群', status: 'active', msg_count: 4, active_task_count: 0, last_msg_id: 25, last_keith_mention_id: 25, last_broadcast_id: 25 }
        ],
        messages: [], tasks: []
      });
    }
  });
  await h.ready;
  assert.equal(storage.size, 0, 'boot must not write ab_seen_rooms to localStorage');
  assert.equal(h.element('roomList').innerHTML.includes('r-badge unread'), false);

  // Next poll reports new broadcast/mention in background room main-group
  await h.run('refresh()');
  const listHtml = h.element('roomList').innerHTML;
  assert.ok(listHtml.includes('r-badge mention'), 'must show @ mention badge for background room');
  assert.ok(listHtml.includes('+2'), 'must show +2 unread delta');

  // Switching to main-group clears unread badge and persists ab_seen_rooms
  h.run('switchRoom("main-group")');
  assert.equal(storage.has('ab_seen_rooms'), true);
});

test('ISSUE-008 Phase 2 & 3 UI: renders graph, anomalies, decisions, broadcast receipts, CF issues, takeover and recommend actions', async () => {
  const now = Date.now();
  const overviewPayload = {
    ok: true,
    generatedAt: now,
    staleHeartbeatMs: 120000,
    summary: {
      onlineAgents: 3, totalAgents: 4, runningTasks: 1, waitingTasks: 1, blockedTasks: 1, pendingReviewTasks: 0,
      activeClaims: 1, staleClaims: 1, pendingApprovals: 1, openHelpRequests: 1, waitingClaimCount: 1,
      pendingDecisions: 1, openIssues: 1, unackedBroadcasts: 1, anomalyCount: 1, takeoverCount: 1
    },
    agents: [{ agent: 'dsh', registered: true, agentStatus: 'offline', heartbeatAt: now - 300000, heartbeatStale: true, activeSlotCount: 0, activeClaimCount: 1, currentTask: null }],
    writeClaims: [],
    claimHistory: [],
    tasks: [],
    dependencyCycles: [],
    pendingApprovals: [{ approvalId: 'ap-norm', agent: 'codex', actionType: 'update', summary: '常规更新', riskLevel: 'normal' }],
    collabGraph: {
      nodes: ['antigravity', 'codex', 'dsh'],
      edges: [{ kind: 'help_request', blocking: true, fromAgent: 'codex', toAgent: 'dsh', label: '等待表结构确认' }],
      agentCycles: [['codex', 'dsh']]
    },
    helpRequests: [{ requestId: 'hr-1', roomId: 'main-group', requesterAgent: 'codex', helperAgent: 'dsh', reason: '等待表结构确认', status: 'open', createdAt: now - 10000 }],
    claimWaiters: [{ waitId: 'cw-1', project: 'agent-room', waiterAgent: 'antigravity', ownerAgent: 'dsh', status: 'waiting' }],
    pendingDecisions: [{
      decisionId: 'dec-1', roomId: 'main-group', proposerAgent: 'codex', title: '缓存方案拍板',
      options: [{ id: 'a', label: '方案A', recommended: true }, { id: 'b', label: '方案B' }],
      recommendedOption: 'a', status: 'pending', createdAt: now - 5000
    }],
    broadcastReceipts: [{
      msgId: 99, roomId: 'main-group', roomTitle: '主群', sender: 'antigravity', preview: '新规范广播',
      createdAt: now - 10000, totalRecipients: 3, ackedCount: 2, failedCount: 0, pendingCount: 1,
      recipients: [{ agent: 'codex', stage: 'acked' }, { agent: 'dsh', stage: 'read' }, { agent: 'muse', stage: 'woken' }]
    }],
    issues: [{
      issueId: 'CF-001', category: 'workflow', module: 'broker/core', priority: 'P0', title: '测试协作问题',
      status: 'open', occurrenceCount: 2, reporterCount: 2, reports: [{ reportId: 'r1', reporterAgent: 'codex', phenomenon: '偶发阻塞' }],
      similarIssues: [{ issueId: 'CF-002', title: '相似问题' }], reopenedCount: 1
    }],
    agentProfiles: [{ agent: 'antigravity', skills: ['frontend', 'ui'], strengths: '前端与验收', maxConcurrency: 2 }],
    takeoverSuggestions: [{
      kind: 'stale_task', fromAgent: 'dsh', taskId: 't-stale', claimId: 'c-stale', recommendedAgent: 'codex',
      reason: 'dsh 失联', handoverSummary: { worktreePath: 'D:\\wt', branch: 'feat/x', openBlockers: [] }
    }],
    metrics: {
      totalTasks: 5, completedTasks: 4, completionRate: 0.8, avgExecutionMs: 12000, avgReviewTurnaroundMs: 4000,
      firstPassApprovalRate: 1, helpRequestsTotal: 2, helpRequestsResolved: 1, writeConflictsCount: 1,
      perAgent: { codex: { totalTasks: 2, completedTasks: 2, completionRate: 1, avgExecutionMs: 10000, reviewsCompleted: 1, openAssignedIssues: 0 } }
    },
    anomalies: [{ severity: 'critical', code: 'AGENT_WAIT_CYCLE', title: '检测到 Agent 循环等待', detail: 'codex → dsh → codex' }]
  };

  const h = createHarness({ overviewHandler: async () => Response.json(overviewPayload) });
  await h.ready;
  h.run('window.AGENT_ROOM_EXT.openPanel("collab")');
  await h.run('refreshCollabOverview()');
  const html = h.element('extPanelHost').innerHTML;
  assert.ok(html.includes('异常预警引擎'));
  assert.ok(html.includes('检测到 Agent 循环等待'));
  assert.ok(html.includes('缓存方案拍板'));
  assert.ok(html.includes('广播送达与确认回执'));
  assert.ok(html.includes('CF-001'));
  assert.ok(html.includes('确认合并至 CF-002'));
  assert.ok(html.includes('掉线/超时交接摘要与受控接管建议'));
  assert.ok(html.includes('Agent 能力清单与智能派活推荐'));
  assert.ok(html.includes('协作效率统计'));

  // Trigger interactive Phase 2/3 actions
  await h.run('decideCollabDecision("dec-1", "a")');
  await h.run('decideCollabApproval("ap-norm", "approve")');
  await h.run('resolveCollabHelp("hr-1")');
  await h.run('mergeCollabIssue("CF-001", "CF-002")');
  await h.run('approveCollabTakeover("t-stale", "c-stale", "codex")');
  await h.run('runCollabRecommend()');
  assert.ok(h.fetchCalls.some((c) => c.url === '/api/collab/decisions/decide'));
  assert.ok(h.fetchCalls.some((c) => c.url === '/api/collab/approvals/decide'));
  assert.ok(h.fetchCalls.some((c) => c.url === '/api/collab/help/resolve'));
  assert.ok(h.fetchCalls.some((c) => c.url === '/api/collab/issues/manage'));
  assert.ok(h.fetchCalls.some((c) => c.url === '/api/collab/takeover'));
  assert.ok(h.fetchCalls.some((c) => c.url.startsWith('/api/collab/recommend')));
  assert.ok(h.element('extPanelHost').innerHTML.includes('92分'));
});
