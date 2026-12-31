import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStore } from '../core/store.mjs';
import { createCollabCenter } from '../core/collab_center.mjs';
import { createTaskContextService } from '../core/task_context.mjs';
import { createContractService } from '../core/contracts.mjs';
import { startBrokerServer, boardFetch } from './identity_fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_DIR = path.join(ROOT, 'broker', 'board-ui');
const APP_SOURCE = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8');
const HTML_SOURCE = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(UI_DIR, 'styles.css'), 'utf8');
const BASELINE_COMMIT = '197bb1c';

function overviewFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-v2-overview-'));
  const store = createStore(path.join(dir, 'broker.db'));
  const center = createCollabCenter({ store, staleHeartbeatMs: 60000 });
  t.after(() => { try { store.close(); } catch {}; fs.rmSync(dir, { recursive: true, force: true }); });
  const repo = path.join(dir, 'repo');
  const wt = (name) => path.join(dir, 'worktrees', name);
  store.ensureRoom('room-a', '房间 A');
  store.ensureRoom('room-b', '房间 B');
  const taskA = store.createTask({ roomId: 'room-a', originAgent: 'antigravity', targetAgent: 'dsh', prompt: '【P2-4】实现协作中心 V2' });
  const taskB = store.createTask({ roomId: 'room-b', originAgent: 'antigravity', targetAgent: 'codex', prompt: '另一房间的隔离任务' });

  const contexts = createTaskContextService({ store });
  contexts.upsertTaskContext({
    taskId: taskA.task_id,
    roomId: 'room-a',
    packet: {
      goal: '实现协作中心 V2 实时指挥台',
      baseCommit: '197bb1c',
      branch: 'feat/collab-center-v2',
      worktreePath: wt('agent-room-collab-v2'),
      writeScope: ['broker/board-ui/app.js', 'broker/board-ui/styles.css'],
      nonGoals: ['不改聊天气泡主区 CSS'],
      verifyCommands: ['node --test tests/p2_collab_center_ui.test.mjs'],
      reviewerAgent: 'antigravity',
      contractId: 'CT-UI',
      contractVersion: 1,
      decisions: ['采用右侧详情抽屉'],
      upstreamCommits: ['8fd54f6'],
      lastTestResult: { passed: 4, failed: 0 },
      reviewFeedback: ['请补齐窄屏适配'],
      earlyStopRules: ['不得修改旧协作中心面板渲染函数'],
    },
  });
  store.recordReviewGate({
    taskId: taskA.task_id, commitHash: 'abc1234', stage: 'self_test',
    status: 'passed', reviewerAgent: 'dsh', evidence: { tests: 4, passed: 4 }, note: '自测通过',
  });
  store.setTaskCollabState(taskA.task_id, 'blocked', { blockedReason: '等待上游', blockedOwner: 'codex', unblockCondition: '上游提交' });

  const contracts = createContractService({ store });
  contracts.createContract({
    contractId: 'CT-UI', owner: 'antigravity', baseCommit: '197bb1c',
    participants: ['dsh', 'antigravity'], summary: '协作中心 V2 契约',
    acceptanceTests: ['node --test tests/p2_collab_center_ui.test.mjs'],
  });
  contracts.freezeContract({ contractId: 'CT-UI', version: 1, actor: 'antigravity', frozenCommit: '197bb1c' });

  store.upsertMessageDelivery({ msgId: 501, roomId: 'room-a', agent: 'dsh', deliveryStatus: 'delivered', wakeupStatus: 'sent', taskId: taskA.task_id, reason: 'direct mention' });

  store.saveBinding('room-a', 'dsh', 'sess-a', {});
  store.isolateSessionBinding('room-a', 'dsh', 'sess-a', { reason: 'LEASE_LOST', now: Date.now() });
  center.claimWrite({ ownerAgent: 'dsh', project: 'agent-room', repoPath: repo, worktreePath: wt('a'), branch: 'feat/a', scope: ['broker/'] });
  center.claimWrite({ ownerAgent: 'codex', project: 'agent-room', repoPath: repo, worktreePath: wt('b'), branch: 'feat/b', scope: ['broker/board_http.mjs'] });

  return { dir, store, center, repo, wt, taskA, taskB };
}

test('P3-2 overview: new fields, roomId isolation, binding/waitingCount and legacy fallback', (t) => {
  const { store, center, taskA, taskB } = overviewFixture(t);
  const revBefore = store.revision();
  const scoped = center.getOverview({ roomId: 'room-a' });
  assert.equal(store.revision(), revBefore, 'getOverview must stay read-only');
  assert.equal(scoped.roomFilter, 'room-a');
  assert.equal(scoped.summary.allRoomsTasks, 2);
  assert.equal(scoped.summary.totalAgents, scoped.agents.length);
  assert.deepEqual(scoped.tasks.map((x) => x.taskId), [taskA.task_id]);
  const tA = scoped.tasks[0];
  assert.equal(tA.title, '实现协作中心 V2 实时指挥台');
  assert.equal(tA.collabState, 'blocked');
  assert.equal(tA.blockedReason, '等待上游');
  assert.equal(tA.blockedOwner, 'codex');
  assert.equal(tA.unblockCondition, '上游提交');
  assert.equal(tA.contractId, 'CT-UI');
  assert.equal(tA.contractVersion, 1);
  assert.equal(tA.taskContext.goal, '实现协作中心 V2 实时指挥台');
  assert.deepEqual(tA.taskContext.writeScope, ['broker/board-ui/app.js', 'broker/board-ui/styles.css']);
  assert.deepEqual(tA.taskContext.verifyCommands, ['node --test tests/p2_collab_center_ui.test.mjs']);
  assert.equal(tA.taskContext.reviewerAgent, 'antigravity');
  assert.deepEqual(tA.taskContext.reviewFeedback, ['请补齐窄屏适配']);
  const gate = tA.reviewGates.find((g) => g.stage === 'self_test');
  assert.ok(gate, 'reviewGate must be embedded');
  assert.equal(gate.status, 'passed');
  assert.equal(gate.commitHash, 'abc1234');
  assert.equal(gate.note, '自测通过');
  assert.equal(gate.evidence.tests, 4);
  const dshAgent = scoped.agents.find((a) => a.agent === 'dsh');
  assert.equal(dshAgent.sessionState, 'isolated');
  assert.equal(dshAgent.isolatedReason, 'LEASE_LOST');
  assert.equal(dshAgent.bindingVersion, 2);
  assert.ok(dshAgent.waitingCount >= 1);
  assert.ok(scoped.contracts.some((c) => c.contractId === 'CT-UI' && c.status === 'frozen' && c.frozenCommit === '197bb1c'));
  assert.ok(scoped.writeConflicts.some((w) => [w.ownerAgent, w.conflictsWithAgent].sort().join(',') === 'codex,dsh' && w.overlappingScope.includes('broker/')));
  assert.ok(scoped.deliveries.some((d) => d.msgId === 501 && d.agent === 'dsh' && d.deliveryStatus === 'delivered' && d.wakeupStatus === 'sent'));

  const all = center.getOverview();
  assert.equal(all.roomFilter, null);
  assert.equal(all.tasks.length, 2);
  assert.ok(all.tasks.some((x) => x.taskId === taskB.task_id));

  const roomB = center.getOverview({ roomId: 'room-b' });
  assert.deepEqual(roomB.tasks.map((x) => x.taskId), [taskB.task_id]);
  assert.equal(roomB.deliveries.length, 0, 'deliveries must respect room filtering');
  assert.throws(() => center.getOverview({ roomId: 123 }), (err) => err.code === 'VALIDATION_ERROR' && err.status === 400);
});

test('P3-2 HTTP: GET /api/collab/overview passes roomId or X-Collab-Room header', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-v2-http-'));
  const pipePath = process.platform === 'win32' ? String.raw`\\.\pipe\LOCAL\collab-v2-http-` + crypto.randomUUID() : path.join(dir, 'broker.sock');
  const srv = await startBrokerServer({ baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false });
  t.after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  srv.store.ensureRoom('http-a', 'HTTP A');
  srv.store.ensureRoom('http-b', 'HTTP B');
  const a = srv.store.createTask({ roomId: 'http-a', originAgent: 'keith', targetAgent: 'dsh', prompt: 'A 房间任务' });
  const b = srv.store.createTask({ roomId: 'http-b', originAgent: 'keith', targetAgent: 'codex', prompt: 'B 房间任务' });
  const get = async (route, headers = {}) => {
    const res = await boardFetch(new URL(route, srv.board.url), { headers });
    return { status: res.status, body: await res.json() };
  };
  const byQuery = await get('/api/collab/overview?roomId=http-a');
  assert.equal(byQuery.status, 200);
  assert.equal(byQuery.body.roomFilter, 'http-a');
  assert.deepEqual(byQuery.body.tasks.map((x) => x.taskId), [a.task_id]);
  const byHeader = await get('/api/collab/overview', { 'X-Collab-Room': 'http-b' });
  assert.equal(byHeader.status, 200);
  assert.equal(byHeader.body.roomFilter, 'http-b');
  assert.deepEqual(byHeader.body.tasks.map((x) => x.taskId), [b.task_id]);
  const unfiltered = await get('/api/collab/overview');
  assert.equal(unfiltered.status, 200);
  assert.equal(unfiltered.body.tasks.length, 2);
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
    this.scrollTop = 0; // 模拟真实 DOM：重写 innerHTML 后滚动位置回到顶部（渲染器需自行恢复）
    if (this.tagName === 'SELECT') { this.options = []; this.value = ''; }
  }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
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

function createUiHarness(overviewPayload) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('DIV', id));
    return elements.get(id);
  };
  for (const id of ['agyModel', 'agyEffort', 'codexModel', 'codexEffort', 'dshModel', 'dshEffort']) element(id).tagName = 'SELECT';
  element('msgInput').tagName = 'TEXTAREA';
  element('extPanelHost').hidden = true;
  const document = {
    documentElement: new FakeElement('HTML', 'html'),
    body: new FakeElement('BODY', 'body'),
    getElementById: (id) => element(id),
    createElement: (tag) => new FakeElement(tag),
  };
  const fetchStub = async (url, options = {}) => {
    const raw = String(url);
    if (raw.startsWith('/api/collab/overview')) return Response.json(overviewPayload);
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
    innerWidth: 1280, innerHeight: 720, location, localStorage, navigator: {},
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
    window: windowObject, navigator: {}, document, localStorage, location, history, fetch: fetchStub,
    URL, URLSearchParams, Response, Date, Promise, console,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
  });
  vm.runInContext(APP_SOURCE, context, { filename: 'board-ui/app.js' });
  const ready = vm.runInContext('Promise.all([refresh(), loadAgyModels(), loadDshModels(), loadCodexModels()])', context);
  return { context, element, document, run: (code) => vm.runInContext(code, context), ready };
}

function uiPayload() {
  const now = Date.now();
  return {
    ok: true,
    generatedAt: now,
    summary: { onlineAgents: 3, totalAgents: 4, runningTasks: 1, waitingTasks: 0, blockedTasks: 1, pendingReviewTasks: 1, activeClaims: 1, staleClaims: 0, allRoomsTasks: 7 },
    roomFilter: 'room-a',
    roomTitle: '房间 A',
    agents: [
      { agent: 'antigravity', agentStatus: 'idle', heartbeatAt: now - 2000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 0, currentTask: null, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
      { agent: 'dsh', agentStatus: 'running', heartbeatAt: now - 1000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 1, currentTask: { taskId: 't-ui', prompt: '前端开发', elapsedMs: 12000 }, sessionState: 'isolated', isolatedReason: 'LEASE_LOST', isolatedAt: now - 5000, waitingCount: 2, bindingVersion: 3 },
      { agent: 'codex', agentStatus: 'offline', heartbeatAt: now - 900000, heartbeatStale: true, activeSlotCount: 0, activeClaimCount: 0, currentTask: null, sessionState: 'idle', waitingCount: 0 },
      { agent: 'muse', agentStatus: 'idle', heartbeatAt: now - 3000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 0, currentTask: null }
    ],
    writeClaims: [
      { claimId: 'c1', project: 'agent-room', repoPath: 'D:\\Workspace\\projects\\agent-room', worktreePath: 'D:\\Workspace\\worktrees\\wt-a', branch: 'feat/collab-center-v2', scope: ['broker/'], ownerAgent: 'dsh', status: 'active', heartbeatAt: now - 3000, heartbeatStale: false, resourceTier: 'core_prod', decisionLevel: 'L0', overlapWarnings: [] }
    ],
    claimHistory: [{ action: 'claimed', actor: 'dsh', createdAt: now - 1000 }],
    tasks: [
      {
        taskId: 't-ui', title: '协作中心 V2 重构', roomId: 'room-a', roomTitle: '房间 A', originAgent: 'antigravity', targetAgent: 'dsh',
        reviewerAgent: 'antigravity', stage: 'pending_review', deliveryStatus: 'pending_review', deliveryCommit: 'abc1234', deliverySummary: '完成初版',
        collabState: 'blocked', blockedReason: '等待上游', blockedOwner: 'codex', unblockCondition: '上游提交',
        contractId: 'CT-UI', contractVersion: 1,
        prompt: '【P3-2】协作中心 V2\nLINE_TWO_SECRET_FULL_PROMPT\n第三行完整提示词',
        taskContext: {
          goal: '协作中心 V2 重构', baseCommit: '197bb1c', branch: 'feat/collab-center-v2', worktreePath: 'D:\\Workspace\\worktrees\\agent-room-collab-v2',
          writeScope: ['broker/board-ui/app.js', 'broker/board-ui/styles.css'], nonGoals: ['不改聊天气泡'],
          verifyCommands: ['node --test tests/p2_collab_center_ui.test.mjs'], reviewerAgent: 'antigravity',
          decisions: ['采用右侧详情抽屉'], upstreamCommits: ['8fd54f6'], lastTestResult: { passed: 4, failed: 0 },
          reviewFeedback: ['请补齐窄屏适配'], earlyStopRules: ['不得改旧 renderCollabOverview'],
        },
        reviewGates: [
          { stage: 'self_test', status: 'passed', commitHash: 'abc12345', reviewer: 'dsh', note: '自测通过', evidence: { tests: 4, passed: 4 } },
          { stage: 'independent_review', status: 'pending', commitHash: 'abc12345', reviewer: 'antigravity', note: null, evidence: {} }
        ],
        blockers: [], elapsedMs: 12000
      }
    ],
    dependencyCycles: [],
    pendingApprovals: [],
    pendingDecisions: [{ decisionId: 'dec-1', title: '是否保留旧操作入口', context: '保持向后兼容', options: [{ id: 'a', label: '保留只读入口' }, { id: 'b', label: '移除入口' }], recommendedOption: 'a', proposerAgent: 'antigravity', createdAt: now - 1000 }],
    openHelpRequests: [],
    helpRequests: [],
    contract: [{ contractId: 'CT-UI', version: 1, status: 'frozen', owner: 'antigravity', summary: '协作中心 V2 契约', frozenCommit: '197bb1c', acceptanceTests: ['node --test tests/p2_collab_center_ui.test.mjs'], updatedAt: now }],
    contracts: [{ contractId: 'CT-UI', version: 1, status: 'frozen', owner: 'antigravity', summary: '协作中心 V2 契约', frozenCommit: '197bb1c', acceptanceTests: ['node --test tests/p2_collab_center_ui.test.mjs'], updatedAt: now }],
    writeConflicts: [],
    deliveries: [{ msgId: 501, roomId: 'room-a', agent: 'dsh', deliveryStatus: 'delivered', wakeupStatus: 'sent', acked: false, reason: 'direct mention', updatedAt: now }],
    broadcasts: [], broadcastReceipts: [], issues: [], agentProfiles: [], takeoverSuggestions: [],
    anomalies: [{ severity: 'warn', code: 'ISO_AGENT', title: '隔离会话', detail: 'dsh 处于隔离态' }],
    collabGraph: { nodes: [], edges: [{ kind: 'task_dependency', from: 't-ui', to: 't-old' }], agentCycles: [] }
  };
}

test('P3-2 UI: 5 tabs default overview, single-line task rows, drawer details, isolation recovery buttons', async () => {
  const h = createUiHarness(uiPayload());
  await h.ready;
  const host = h.element('extPanelHost');
  h.context.__overview = uiPayload();
  h.run('lastCollabOverview = __overview; renderCollabView(document.getElementById("extPanelHost"), __overview)');
  const html = host.innerHTML;
  for (const tab of ['overview', 'tasks', 'reviews', 'resources', 'more']) {
    assert.ok(html.includes('data-collab-action="set-tab" data-tab="' + tab + '"'), 'must render tab ' + tab);
  }
  assert.ok(html.includes('class="collab-pane" data-collab-pane="overview"'), 'overview pane visible by default');
  assert.ok(html.includes('class="collab-pane" data-collab-pane="tasks" hidden'), 'non-active panes hidden');
  assert.equal(html.includes('SECRET_FULL_PROMPT_LINE_TWO'), false, '列表行不得渲染完整长提示词');
  const rowMatch = html.match(/<button class="collab-row"[^>]*>.*?<\/button>/);
  assert.ok(rowMatch, 'must render single-line task row');
  assert.equal(rowMatch[0].includes('\n'), false, 'row must be a single line');
  assert.equal(rowMatch[0].includes('LINE_TWO_SECRET_FULL_PROMPT'), false, 'row must not contain prompt body');
  assert.ok(html.includes('协作中心 · 多 Agent 实时指挥台'));
  assert.ok(html.includes('● 实时同步'));
  assert.ok(html.includes('全部群聊'));
  assert.ok(html.includes('异常预警 1 条'), 'top alert strip must show anomaly count');
  assert.ok(html.includes('隔离原因：LEASE_LOST'), 'isolated agent reason visible');
  assert.ok(html.includes('等待任务：2'), 'isolated agent waiting count visible');
  assert.ok(html.includes('恢复原会话') && html.includes('新建会话'));
  assert.ok(html.includes('data-collab-action="recover-agent" data-agent="dsh"'));
  assert.ok(html.includes('data-collab-action="new-session-agent" data-agent="dsh"'));
  assert.ok(html.includes('需要老大拍板'));
  assert.ok(html.includes('collab-conflict-row') === false, 'no conflict rows in fixture');

  // 所有 onclick 只能是静态方法名，不得夹带用户/任务文本
  const onclickAttrs = [...html.matchAll(/onclick="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(onclickAttrs.length >= 1);
  for (const attr of onclickAttrs) assert.equal(attr, 'window.AGENT_ROOM_EXT.closePanel()');

  // 刷新保留 scrollTop 与展开态
  host.scrollTop = 140;
  h.run('renderCollabView(document.getElementById("extPanelHost"), __overview)');
  assert.equal(host.scrollTop, 140, 're-render must preserve host scrollTop');
  const details = new FakeElement('DETAILS');
  details.setAttribute('data-collab-fold', 'broadcasts');
  details.open = true;
  host.dispatch('toggle', { target: details });
  h.run('renderCollabView(document.getElementById("extPanelHost"), __overview)');
  assert.ok(host.innerHTML.includes('data-collab-fold="broadcasts" open'), '展开态需跨刷新保留');

  // 点击单行任务 → 打开右侧抽屉，显示四关验收/执行信息/完整任务上下文
  const rowBtn = new FakeElement('BUTTON');
  rowBtn.setAttribute('data-collab-action', 'select-task');
  rowBtn.setAttribute('data-task-id', 't-ui');
  host.dispatch('click', { target: rowBtn });
  const withDrawer = host.innerHTML;
  assert.ok(withDrawer.includes('id="collabTaskDrawer"'));
  assert.ok(withDrawer.includes('四关验收'));
  assert.ok(withDrawer.includes('自测 · 通过'));
  assert.ok(withDrawer.includes('独立验收 · 待执行'));
  assert.ok(withDrawer.includes('执行信息'));
  assert.ok(withDrawer.includes('feat/collab-center-v2'));
  assert.ok(withDrawer.includes('LINE_TWO_SECRET_FULL_PROMPT'), 'drawer must show full prompt');
  assert.ok(withDrawer.includes('请补齐窄屏适配'), 'drawer must show review feedback');
  assert.ok(withDrawer.includes('data-collab-drawer-fold="t-ui:evidence"'));

  // 关闭抽屉
  const closeBtn = new FakeElement('BUTTON');
  closeBtn.setAttribute('data-collab-action', 'close-drawer');
  host.dispatch('click', { target: closeBtn });
  assert.equal(host.innerHTML.includes('id="collabTaskDrawer"'), false);
});

test('P3-2 UI: old renderCollabOverview is byte-identical to baseline and not wired to live refresh', () => {
  const startMarker = 'function renderCollabOverview(host, data) {';
  const endMarker = 'async function refreshCollabOverview() {';
  const curStart = APP_SOURCE.indexOf(startMarker);
  const curEnd = APP_SOURCE.indexOf(endMarker, curStart);
  assert.ok(curStart > 0 && curEnd > curStart);
  const currentSlice = APP_SOURCE.slice(curStart, curEnd).replace(/\r\n/g, '\n');
  let baseline = null;
  try {
    baseline = execFileSync('git', ['show', BASELINE_COMMIT + ':broker/board-ui/app.js'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    baseline = null;
  }
  if (baseline) {
    const baseStart = baseline.indexOf(startMarker);
    const baseEnd = baseline.indexOf(endMarker, baseStart);
    assert.ok(baseStart > 0 && baseEnd > baseStart, 'baseline must contain renderCollabOverview');
    assert.equal(currentSlice, baseline.slice(baseStart, baseEnd).replace(/\r\n/g, '\n'), '旧 renderCollabOverview 必须逐字节未改动');
  } else {
    assert.ok(currentSlice.includes('renderCollabOverview(host, data)'), 'shallow/orphan repo must still preserve renderCollabOverview');
  }

  // 新刷新逻辑不调用旧 renderCollabOverview
  const afterRefresh = APP_SOURCE.slice(APP_SOURCE.indexOf('async function refreshCollabOverview() {'));
  assert.equal(/renderCollabOverview\s*\(\s*host/.test(afterRefresh), false, 'refresh/renderCollabView must not call legacy render');
  // 新渲染器用到 5 个 Tab 与抽屉/单行样式，且 CSS 含 V2 样式
  assert.ok(CSS_SOURCE.includes('.collab-v2 .collab-row'));
  assert.ok(CSS_SOURCE.includes('.collab-v2 .collab-drawer'));
  assert.ok(CSS_SOURCE.includes('.collab-v2 .collab-pane[hidden]'));
  // 页面仍然只有 2 个 script 标签，无内联 style
  assert.equal((HTML_SOURCE.match(/<script\b/g) || []).length, 2);
  assert.equal(HTML_SOURCE.includes('<style'), false);
});
