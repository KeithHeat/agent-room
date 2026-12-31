import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const appSource = fs.readFileSync(path.join(ROOT, 'broker/board-ui/app.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(ROOT, 'broker/board-ui/styles.css'), 'utf8');

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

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

function fakeEl(attrs = {}) {
  const el = new FakeElement('BUTTON');
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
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
  const responses = {
    post: options.postResponse || { ok: true, msgId: 501 },
    intervene: options.interveneResponse || { ok: true, commandReceipt: { msgId: 901, targetAgent: 'antigravity', wakeupFeedback: [] } },
    memoryCreate: options.memoryCreateResponse || { ok: true, candidate: { candidateId: 'c-new', status: 'candidate' } },
    memoryExport: options.memoryExportResponse || { ok: true, exported: { filePath: 'private/dsh/c1.md', bytes: 120 } },
    memoryDiscard: options.memoryDiscardResponse || { ok: true, discarded: true },
    skills: options.skillsResponse || { ok: true, skills: options.skills || [] },
    candidates: options.candidatesResponse || { ok: true, candidates: options.candidates || [] }
  };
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
    if (opts.body && typeof opts.body === 'string') {
      try { body = JSON.parse(opts.body); } catch { body = opts.body; }
    }
    calls.push({ url: raw, method, body });
    if (raw.startsWith('/api/collab/overview')) return Response.json(overviewPayload);
    if (raw === '/api/post' && method === 'POST') return Response.json(responses.post, responses.post.ok === false ? { status: 400 } : undefined);
    if (/^\/api\/tasks\/[^/]+\/intervene$/.test(raw) && method === 'POST') {
      return Response.json(responses.intervene, responses.intervene.ok === false ? { status: 403 } : undefined);
    }
    if (raw === '/api/memory-candidates' && method === 'POST') return Response.json(responses.memoryCreate);
    if (raw.startsWith('/api/memory-candidates?')) {
      if (options.candidatesFail) return new Response('not found', { status: 404 });
      return Response.json(responses.candidates);
    }
    if (/^\/api\/memory-candidates\/[^/]+\/export$/.test(raw) && method === 'POST') return Response.json(responses.memoryExport);
    if (/^\/api\/memory-candidates\/[^/]+\/discard$/.test(raw) && method === 'POST') return Response.json(responses.memoryDiscard);
    if (raw === '/api/knowledge/skills') {
      if (options.skillsFail) return new Response('not found', { status: 404 });
      return Response.json(responses.skills);
    }
    if (raw === '/api/state' || raw.startsWith('/api/state?')) {
      return Response.json({
        ok: true, pid: 1, roomId: 'room-a',
        rooms: [{ room_id: 'room-a', title: '房间 A', status: 'active', msg_count: 0, active_task_count: 0 }],
        messages: [], tasks: []
      });
    }
    if (raw.startsWith('/api/collab/')) return Response.json({ ok: true });
    if (raw.endsWith('-models')) return Response.json({ ok: true, models: [] });
    return new Response('not found', { status: 404 });
  };
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); }
  };
  const location = { href: 'http://127.0.0.1:18866/board', origin: 'http://127.0.0.1:18866', search: '' };
  const history = { replaceState(_, __, nextUrl) { const r = new URL(nextUrl, location.origin); location.href = r.href; location.search = r.search; } };
  const windowObject = {
    innerWidth: 1280, innerHeight: 720, location, localStorage, navigator: {},
    addEventListener() {}, removeEventListener() {}, dispatch() {}
  };
  windowObject.window = windowObject;
  const context = vm.createContext({
    window: windowObject, navigator: {}, document, localStorage, location, history,
    fetch: fetchStub, URL, URLSearchParams, Response, Headers, Date, Promise, console,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}
  });
  vm.runInContext(appSource, context, { filename: 'board-ui/app.js' });
  const ready = vm.runInContext('Promise.all([refresh(), loadAgyModels(), loadDshModels(), loadCodexModels()])', context);
  return {
    context, element, calls, responses, run: (code) => vm.runInContext(code, context), ready,
    lastToast: () => {
      const stack = element('toastStack');
      return stack.children.length ? stack.children[stack.children.length - 1].textContent : '';
    }
  };
}

function overviewPayload(extra = {}) {
  const now = Date.now();
  return {
    ok: true,
    generatedAt: now,
    summary: { onlineAgents: 3, totalAgents: 4, runningTasks: 1, waitingTasks: 0, blockedTasks: 0, pendingReviewTasks: 1, activeClaims: 0, staleClaims: 0 },
    roomFilter: 'room-a',
    roomTitle: '房间 A',
    agents: [
      { agent: 'antigravity', agentStatus: 'idle', heartbeatAt: now - 1000, heartbeatStale: false, currentTask: null, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
      { agent: 'dsh', agentStatus: 'running', heartbeatAt: now - 1000, currentTask: { taskId: 't-run', prompt: '实现协作中心盘活', elapsedMs: 65000 }, sessionState: 'running', waitingCount: 0, bindingVersion: 1 },
      { agent: 'codex', agentStatus: 'offline', heartbeatAt: now - 900000, heartbeatStale: true, currentTask: null, sessionState: 'offline', waitingCount: 0, bindingVersion: 1 },
      { agent: 'muse', agentStatus: 'idle', heartbeatAt: now - 3000, heartbeatStale: false, currentTask: null, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 }
    ],
    writeClaims: [], claimHistory: [],
    tasks: [
      {
        taskId: 't-run', title: '实现协作中心盘活', roomId: 'room-a', originAgent: 'antigravity', targetAgent: 'dsh', reviewerAgent: 'antigravity',
        stage: 'running', deliveryStatus: 'none', collabState: 'running', prompt: '实现协作中心盘活', elapsedMs: 65000,
        campaignId: 'camp-1', phaseKey: 'phase-1', stepKey: 'step-1', reviewGates: [], blockers: [],
        taskContext: {
          goal: '实现协作中心盘活全部前端能力',
          memoryHints: [
            { title: '历史坑A', summary: '右键菜单点击会失焦' },
            '字符串记忆B'
          ],
          skillHints: [
            { name: 'agent-room-shared-memory', description: '共享记忆索引只读技能' }
          ]
        }
      },
      {
        taskId: 't-rev', title: '验收核心底座', roomId: 'room-a', originAgent: 'antigravity', targetAgent: 'codex', reviewerAgent: 'dsh',
        stage: 'pending_review', deliveryStatus: 'pending_review', collabState: 'reviewing', deliveryCommit: '8fd54f6',
        prompt: '验收核心底座', elapsedMs: 12000, reviewGates: [], blockers: []
      }
    ],
    dependencyCycles: [], pendingApprovals: [], pendingDecisions: [], accepts: [], openHelpRequests: [], helpRequests: [],
    contracts: [], writeConflicts: [], deliveries: [], broadcasts: [], broadcastReceipts: [],
    issues: [], agentProfiles: [], takeoverSuggestions: [], anomalies: [],
    collabGraph: { nodes: [], edges: [], agentCycles: [] },
    campaigns: [],
    liveTopology: {
      coordinators: ['antigravity'],
      nodes: [
        { agent: 'antigravity', displayName: '哈基米', isCoordinator: true, status: 'idle', roleLabel: '协调者', currentTaskTitle: null, elapsedMs: 0, pendingReviewCount: 1, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 },
        { agent: 'dsh', displayName: '大肥鱼', isCoordinator: false, status: 'working', roleLabel: '执行者', currentTaskTitle: '实现协作中心盘活', elapsedMs: 65000, sessionState: 'running', waitingCount: 0, bindingVersion: 1 },
        { agent: 'codex', displayName: 'Codex 娘', isCoordinator: false, status: 'offline', roleLabel: '执行者', currentTaskTitle: null, elapsedMs: 0, sessionState: 'offline', waitingCount: 0, bindingVersion: 1 },
        { agent: 'muse', displayName: '缪大斯', isCoordinator: false, status: 'idle', roleLabel: '验收人', currentTaskTitle: null, elapsedMs: 0, sessionState: 'idle', waitingCount: 0, bindingVersion: 1 }
      ],
      edges: [
        { id: 'e1', from: 'antigravity', to: 'dsh', kind: 'dispatch', label: '实现协作中心盘活', taskId: 't-run', roomId: 'room-a' }
      ]
    },
    ...extra
  };
}

async function openCollab(h) {
  await h.ready;
  h.run("EXT.openPanel('collab')");
  await flush();
  return h.element('extPanelHost').innerHTML;
}

function slicePane(html, tab, nextTab) {
  const start = html.indexOf('data-collab-pane="' + tab + '"');
  assert.ok(start >= 0, 'missing pane ' + tab);
  const end = nextTab ? html.indexOf('data-collab-pane="' + nextTab + '"', start + 1) : html.length;
  return html.slice(start, end > start ? end : html.length);
}

test('Collab activation: topology quick dispatch posts @agent via /api/post and shows toast', async () => {
  const h = createUiHarness(overviewPayload());
  const html = await openCollab(h);
  const topoSec = html.slice(html.indexOf('id="collabTopologySection"'), html.indexOf('id="collabTopologySection"') > 0 ? html.indexOf('</svg>', html.indexOf('id="collabTopologySection"')) : html.length);
  assert.ok(topoSec.includes('data-collab-action="topo-dispatch"'), 'non-offline topology nodes must be clickable dispatch targets');
  assert.ok(topoSec.includes('topo-dispatch-btn'), 'non-offline nodes show + dispatch affordance');
  assert.ok(topoSec.includes('class="topo-node st-offline'), 'offline node remains rendered');
  const offlineIdx = topoSec.indexOf('class="topo-node st-offline');
  const offlineBlock = topoSec.slice(offlineIdx, topoSec.indexOf('</g>', offlineIdx) + 4);
  assert.ok(!offlineBlock.includes('data-collab-action="topo-dispatch"'), 'offline node must not be a dispatch action');

  const h0 = createUiHarness(overviewPayload());
  await h0.ready;
  h0.run("EXT.openPanel('collab')");
  await flush();
  const label = h0.run("role('dsh').label");
  const bind = h.context || h0.context;
  h0.context.__el = fakeEl({ 'data-collab-action': 'topo-dispatch', 'data-agent': 'dsh' });
  h0.run("handleCollabAction('topo-dispatch', __el, document.getElementById('extPanelHost'))");
  let panelHtml = h0.element('extPanelHost').innerHTML;
  assert.ok(panelHtml.includes('id="collabQuickDispatchPanel"'), 'quick dispatch panel opens');
  assert.ok(panelHtml.includes('快捷派活 → ' + label), 'panel names target agent');
  h0.element('collabQuickDispatchInput').value = '修复隔离判定并补测试';
  h0.context.__el2 = fakeEl({ 'data-collab-action': 'quick-dispatch-send', 'data-agent': 'dsh' });
  h0.run("handleCollabAction('quick-dispatch-send', __el2, document.getElementById('extPanelHost'))");
  await flush();
  const post = h0.calls.find((c) => c.url === '/api/post' && c.method === 'POST');
  assert.ok(post, 'quick dispatch posts message');
  assert.equal(post.body.content, '@dsh 修复隔离判定并补测试');
  assert.equal(post.body.roomId, 'room-a');
  assert.equal(h0.run('collabQuickDispatchAgent'), null);
  assert.ok(h0.lastToast().includes('已向 ' + label + ' 发出派活指令'), 'toast confirms dispatch: ' + h0.lastToast());

  // cancel closes the panel without posting
  h0.context.__el = fakeEl({ 'data-collab-action': 'topo-dispatch', 'data-agent': 'dsh' });
  h0.run("handleCollabAction('topo-dispatch', __el, document.getElementById('extPanelHost'))");
  assert.ok(h0.element('extPanelHost').innerHTML.includes('id="collabQuickDispatchPanel"'));
  const postCount = h0.calls.filter((c) => c.url === '/api/post').length;
  h0.context.__el2 = fakeEl({ 'data-collab-action': 'quick-dispatch-cancel' });
  h0.run("handleCollabAction('quick-dispatch-cancel', __el2, document.getElementById('extPanelHost'))");
  assert.ok(!h0.element('extPanelHost').innerHTML.includes('id="collabQuickDispatchPanel"'));
  assert.equal(h0.calls.filter((c) => c.url === '/api/post').length, postCount);
});

test('Collab activation: task drawer command bar, hints folds and intervene actions', async () => {
  const h = createUiHarness(overviewPayload());
  await openCollab(h);

  h.run("collabSelectedTaskId = 't-run'; renderCollabView(document.getElementById('extPanelHost'), lastCollabOverview)");
  let html = h.element('extPanelHost').innerHTML;
  const drawer = html.slice(html.indexOf('id="collabTaskDrawer"'));
  for (const marker of [
    'data-collab-action="task-intervene"',
    'data-intervene-action="nudge"',
    'data-intervene-action="cancel"',
    'data-intervene-action="reassign"',
    'data-intervene-action="changes_requested"',
    'data-collab-action="memory-candidate-open"',
    'id="collabReassignTarget"',
    'id="collabReviewNote"',
    'data-hint-kind="memory"',
    'data-hint-kind="skill"'
  ]) assert.ok(drawer.includes(marker), 'drawer missing ' + marker);
  assert.ok(drawer.includes('历史坑A'), 'memoryHints object rendered');
  assert.ok(drawer.includes('右键菜单点击会失焦'), 'memoryHint summary rendered');
  assert.ok(drawer.includes('字符串记忆B'), 'memoryHints string rendered');
  assert.ok(drawer.includes('agent-room-shared-memory'), 'skillHints rendered');
  assert.ok(drawer.includes('已注入记忆（2）'));
  assert.ok(drawer.includes('已注入共享技能（1）'));
  assert.ok(!drawer.includes('collabReassignTarget" class="collab-input" aria-label="改派目标"><option value="dsh"'), 'reassign should not offer current owner');

  // reviews tab cards carry approve/release + changes_requested buttons bound to task + commit
  const reviewsPane = slicePane(html, 'reviews', 'resources');
  assert.ok(reviewsPane.includes('data-intervene-action="approve_release"'), 'reviews card needs approve release');
  assert.ok(reviewsPane.includes('data-intervene-action="changes_requested"'), 'reviews card needs changes requested');
  assert.ok(reviewsPane.includes('data-task-id="t-rev"'), 'review buttons bound to task');
  assert.ok(reviewsPane.includes('data-commit="8fd54f6"'), 'approve button bound to delivery commit');

  const codexLabel = h.run("role('codex').label");
  // reassign
  h.element('collabReassignTarget').value = 'codex';
  h.context.__el = fakeEl({ 'data-collab-action': 'task-intervene', 'data-intervene-action': 'reassign', 'data-task-id': 't-run' });
  h.responses.intervene = { ok: true, commandReceipt: { msgId: 901, targetAgent: 'codex', wakeupFeedback: [] } };
  h.run("handleCollabAction('task-intervene', __el, document.getElementById('extPanelHost'))");
  await flush();
  let call = h.calls.filter((c) => c.url === '/api/tasks/t-run/intervene' && c.method === 'POST').pop();
  assert.deepEqual(call.body, { action: 'reassign', targetAgent: 'codex' });
  assert.equal(h.lastToast(), '已改派接力给 ' + codexLabel + '（指令 #901）');

  // changes_requested carries note + commit
  h.element('collabReviewNote').value = '请补测试';
  h.responses.intervene = { ok: true, commandReceipt: { msgId: 902, targetAgent: 'antigravity', wakeupFeedback: [] } };
  h.context.__el = fakeEl({ 'data-collab-action': 'task-intervene', 'data-intervene-action': 'changes_requested', 'data-task-id': 't-rev', 'data-commit': '8fd54f6' });
  h.run("handleCollabAction('task-intervene', __el, document.getElementById('extPanelHost'))");
  await flush();
  call = h.calls.filter((c) => c.url === '/api/tasks/t-rev/intervene' && c.method === 'POST').pop();
  assert.deepEqual(call.body, { action: 'changes_requested', note: '请补测试', commit: '8fd54f6' });
  assert.equal(h.lastToast(), '已退回修改并唤醒 ' + h.run("role('antigravity').label") + '（指令 #902）');

  // approve_release carries commit
  h.context.__el = fakeEl({ 'data-collab-action': 'task-intervene', 'data-intervene-action': 'approve_release', 'data-task-id': 't-rev', 'data-commit': '8fd54f6' });
  h.run("handleCollabAction('task-intervene', __el, document.getElementById('extPanelHost'))");
  await flush();
  call = h.calls.filter((c) => c.url === '/api/tasks/t-rev/intervene' && c.method === 'POST').pop();
  assert.deepEqual(call.body, { action: 'approve_release', commit: '8fd54f6' });
  assert.ok(h.lastToast().includes('已批准合入上线'), h.lastToast());

  // nudge
  h.responses.intervene = { ok: true, commandReceipt: { msgId: 903, targetAgent: 'dsh', wakeupFeedback: [] } };
  h.context.__el = fakeEl({ 'data-collab-action': 'task-intervene', 'data-intervene-action': 'nudge', 'data-task-id': 't-run' });
  h.run("handleCollabAction('task-intervene', __el, document.getElementById('extPanelHost'))");
  await flush();
  call = h.calls.filter((c) => c.url === '/api/tasks/t-run/intervene' && c.method === 'POST').pop();
  assert.deepEqual(call.body, { action: 'nudge' });
  assert.ok(h.lastToast().includes('已向 ' + h.run("role('dsh').label") + ' 发出指令 #903'), h.lastToast());

  // cancel carries optional reason
  h.element('collabReviewNote').value = '不再需要';
  h.context.__el = fakeEl({ 'data-collab-action': 'task-intervene', 'data-intervene-action': 'cancel', 'data-task-id': 't-run' });
  h.run("handleCollabAction('task-intervene', __el, document.getElementById('extPanelHost'))");
  await flush();
  call = h.calls.filter((c) => c.url === '/api/tasks/t-run/intervene' && c.method === 'POST').pop();
  assert.deepEqual(call.body, { action: 'cancel', reason: '不再需要' });
  assert.ok(h.lastToast().includes('已取消任务'), h.lastToast());

  // failure toast
  h.responses.intervene = { ok: false, error: '无权操作该任务' };
  h.context.__el = fakeEl({ 'data-collab-action': 'task-intervene', 'data-intervene-action': 'nudge', 'data-task-id': 't-run' });
  h.run("handleCollabAction('task-intervene', __el, document.getElementById('extPanelHost'))");
  await flush();
  assert.equal(h.lastToast(), '操作失败：无权操作该任务');
});

test('Collab activation: memory candidates pill, list, export/discard, modal draft and shared skills view', async () => {
  const skills = [
    { name: 'agent-room-shared-memory', title: '共享记忆索引', description: '跨 Agent 共享记忆与技能入口', path: 'D:/Workspace/skills/README.md' }
  ];
  const candidates = [
    { candidateId: 'c1', kind: '坑', scope: 'project:agent-room', topicKey: 'paste-right-click', title: '右键菜单点击失焦', body: '右键菜单点击后触发失焦，粘贴失败', status: 'candidate' },
    { candidateId: 'c2', kind: '决定', scope: 'project:agent-room', topicKey: 'old-decision', title: '已经导出的旧候选', body: '不应显示', status: 'exported' }
  ];
  const h = createUiHarness(overviewPayload({ memoryCandidates: candidates }), { skills });
  let html = await openCollab(h);

  // overview pill
  const overview = slicePane(html, 'overview', 'tasks');
  assert.ok(overview.includes('待沉淀记忆候选 1 条'), 'overview pill counts only candidate status');
  assert.ok(overview.includes('data-collab-action="open-memory-candidates"'));

  // more pane: candidates + skills
  const more = slicePane(html, 'more', 'tasks') || html;
  assert.ok(html.includes('id="collabMemoryCandidatesSection"'), 'memory candidate section rendered');
  assert.ok(html.includes('id="collabSharedSkillsSection"'), 'shared skills section rendered');
  assert.ok(html.includes('右键菜单点击失焦'), 'candidate title rendered');
  assert.ok(html.includes('右键菜单点击后触发失焦，粘贴失败'), 'candidate summary rendered');
  assert.ok(html.includes('project:agent-room'), 'candidate scope rendered');
  assert.ok(html.includes('paste-right-click'), 'candidate topicKey rendered');
  assert.ok(html.includes('data-collab-action="memory-candidate-export" data-candidate-id="c1"'));
  assert.ok(html.includes('data-collab-action="memory-candidate-discard" data-candidate-id="c1"'));
  assert.ok(!html.includes('已经导出的旧候选'), 'only candidate-status entries are shown');
  assert.ok(html.includes('agent-room-shared-memory'), 'skill name rendered');
  assert.ok(html.includes('跨 Agent 共享记忆与技能入口'), 'skill description rendered');
  assert.ok(html.includes('D:/Workspace/skills/README.md'), 'skill path rendered');
  assert.ok(html.includes('只读'), 'shared skills view is read-only');
  assert.ok(!/collab-shared-skill[\s\S]{0,400}data-collab-action="[^"]*(skill|skill-edit|skill-delete)/i.test(html), 'no skill edit/delete actions');
  void more;

  // pill jumps to more tab
  h.context.__el = fakeEl({ 'data-collab-action': 'open-memory-candidates' });
  h.run("handleCollabAction('open-memory-candidates', __el, document.getElementById('extPanelHost'))");
  assert.equal(h.run('collabViewTab'), 'more');

  // export
  h.context.__el = fakeEl({ 'data-collab-action': 'memory-candidate-export', 'data-candidate-id': 'c1' });
  h.run("handleCollabAction('memory-candidate-export', __el, document.getElementById('extPanelHost'))");
  await flush();
  let call = h.calls.find((c) => c.url === '/api/memory-candidates/c1/export' && c.method === 'POST');
  assert.ok(call, 'export POST must be sent');
  assert.equal(call.body && typeof call.body === 'object' ? Object.keys(call.body).length : 0, 0);
  assert.equal(h.lastToast(), '已确认导出到收件箱：private/dsh/c1.md');

  // discard
  h.context.__el = fakeEl({ 'data-collab-action': 'memory-candidate-discard', 'data-candidate-id': 'c1' });
  h.run("handleCollabAction('memory-candidate-discard', __el, document.getElementById('extPanelHost'))");
  await flush();
  call = h.calls.find((c) => c.url === '/api/memory-candidates/c1/discard' && c.method === 'POST');
  assert.ok(call, 'discard POST must be sent');
  assert.ok(h.lastToast().includes('已丢弃记忆候选'), h.lastToast());

  // modal opened from task drawer is prefilled
  h.run("collabSelectedTaskId = 't-run'; collabViewTab = 'overview'; renderCollabView(document.getElementById('extPanelHost'), lastCollabOverview)");
  h.context.__el = fakeEl({ 'data-collab-action': 'memory-candidate-open', 'data-task-id': 't-run', 'data-campaign-id': 'camp-1' });
  h.run("handleCollabAction('memory-candidate-open', __el, document.getElementById('extPanelHost'))");
  html = h.element('extPanelHost').innerHTML;
  assert.ok(html.includes('id="collabMemoryModal"'), 'memory draft modal opens');
  const draft = h.run('JSON.stringify(collabMemoryDraft)');
  const d = JSON.parse(draft);
  assert.equal(d.taskId, 't-run');
  assert.equal(d.campaignId, 'camp-1');
  assert.ok(d.title.includes('实现协作中心盘活'), 'draft prefills task title');
  assert.ok(d.body.includes('实现协作中心盘活'), 'draft prefills task goal/summary');
  for (const id of ['collabMemKind', 'collabMemScope', 'collabMemTopicKey', 'collabMemTitle', 'collabMemBody']) {
    assert.ok(html.includes('id="' + id + '"'), 'modal missing field ' + id);
  }

  // submit creates candidate via POST /api/memory-candidates
  h.element('collabMemKind').value = '坑';
  h.element('collabMemScope').value = 'project:agent-room';
  h.element('collabMemTopicKey').value = 'paste-right-click';
  h.element('collabMemTitle').value = '右键粘贴失效坑';
  h.element('collabMemBody').value = '右键菜单点击失焦导致粘贴落空，须强制走宿主机兜底';
  h.context.__el = fakeEl({ 'data-collab-action': 'memory-candidate-submit' });
  h.run("handleCollabAction('memory-candidate-submit', __el, document.getElementById('extPanelHost'))");
  await flush();
  call = h.calls.find((c) => c.url === '/api/memory-candidates' && c.method === 'POST');
  assert.ok(call, 'memory candidate POST must be sent');
  assert.equal(call.body.roomId, 'room-a');
  assert.equal(call.body.sourceType, 'manual');
  assert.equal(call.body.sourceId, 'task:t-run');
  assert.equal(call.body.campaignId, 'camp-1');
  assert.equal(call.body.taskId, 't-run');
  assert.equal(call.body.kind, '坑');
  assert.equal(call.body.scope, 'project:agent-room');
  assert.equal(call.body.topicKey, 'paste-right-click');
  assert.equal(call.body.credibility, 'A');
  assert.equal(call.body.title, '右键粘贴失效坑');
  assert.equal(call.body.body, '右键菜单点击失焦导致粘贴落空，须强制走宿主机兜底');
  assert.ok(h.lastToast().includes('已创建记忆候选'), h.lastToast());
  assert.ok(!h.element('extPanelHost').innerHTML.includes('id="collabMemoryModal"'), 'modal closes after submit');

  // new generic candidate + close
  h.context.__el = fakeEl({ 'data-collab-action': 'memory-candidate-new' });
  h.run("handleCollabAction('memory-candidate-new', __el, document.getElementById('extPanelHost'))");
  assert.ok(h.element('extPanelHost').innerHTML.includes('id="collabMemoryModal"'), 'new candidate modal opens');
  h.context.__el = fakeEl({ 'data-collab-action': 'memory-candidate-close' });
  h.run("handleCollabAction('memory-candidate-close', __el, document.getElementById('extPanelHost'))");
  assert.ok(!h.element('extPanelHost').innerHTML.includes('id="collabMemoryModal"'), 'close dismisses modal');
});

test('Collab activation: refresh fetches candidates/skills with graceful degradation', async () => {
  // 1) overview without memoryCandidates/sharedSkills, endpoints unavailable -> empty states without crashing
  const h1 = createUiHarness(overviewPayload(), { skillsFail: true, candidatesFail: true });
  let html = await openCollab(h1);
  assert.ok(!html.includes('待沉淀记忆候选'), 'no pill when no candidates');
  assert.ok(html.includes('id="collabSharedSkillsSection"'));
  assert.ok(html.includes('暂无共享技能索引'), 'skills unavailable degrades gracefully');
  assert.ok(html.includes('暂无待沉淀的记忆候选'), 'candidates unavailable degrades gracefully');
  // fetch was attempted for both fallbacks
  assert.ok(h1.calls.some((c) => c.url === '/api/memory-candidates?status=candidate'));
  assert.ok(h1.calls.some((c) => c.url === '/api/knowledge/skills'));

  // 2) overview without memoryCandidates, candidates endpoint succeeds, skills endpoint succeeds
  const h2 = createUiHarness(overviewPayload(), {
    candidates: [{ candidateId: 'c9', kind: '决定', scope: 'project:agent-room', topicKey: 'k9', title: '接口拉取的候选', body: '来自 /api/memory-candidates', status: 'candidate' }],
    skills: [{ name: 'skill-from-api', description: '来自 /api/knowledge/skills', path: 'skills/skill-from-api/SKILL.md' }]
  });
  html = await openCollab(h2);
  assert.ok(html.includes('待沉淀记忆候选 1 条'), 'candidates fetched when overview omits them');
  assert.ok(html.includes('接口拉取的候选'), 'fetched candidate rendered');
  assert.ok(html.includes('skill-from-api'), 'skills fetched from endpoint rendered');
  assert.ok(html.includes('来自 /api/knowledge/skills'), 'fetched skill description rendered');

  // 3) overview.sharedSkills fallback when skills endpoint fails
  const h3 = createUiHarness(overviewPayload({
    sharedSkills: [{ name: 'fallback-skill', description: '来自 overview.sharedSkills', path: 'skills/fallback/SKILL.md' }]
  }), { skillsFail: true });
  html = await openCollab(h3);
  assert.ok(html.includes('fallback-skill'), 'overview.sharedSkills used as fallback');
  assert.ok(html.includes('来自 overview.sharedSkills'));
});

test('Collab activation: CSS uses theme variables and covers new components', () => {
  const start = cssSource.indexOf('协作中心盘活：一键指挥');
  assert.ok(start > 0, 'activation styles block exists');
  const block = cssSource.slice(start);
  for (const sel of [
    '.collab-quick-dispatch', '.collab-command-bar', '.collab-candidate-pill',
    '.collab-mem-backdrop', '.collab-mem-modal', '.collab-form-row',
    '.collab-memory-candidate', '.collab-shared-skill', '.topo-node.is-clickable', '.topo-dispatch-btn'
  ]) assert.ok(block.includes(sel), 'missing CSS selector ' + sel);
  for (const token of ['var(--b1)', 'var(--b2)', 'var(--ink)', 'var(--ls)', 'var(--settings-backdrop']) {
    assert.ok(block.includes(token), 'new styles must use theme variable ' + token);
  }
  assert.ok(!/html\[data-theme="pixel"\]\s*\.collab-quick-dispatch/.test(block), 'new styles must not be pixel-only');
  // app markers
  assert.ok(appSource.includes('function collabQuickDispatchHtml'));
  assert.ok(appSource.includes('function collabMemoryModalHtml'));
  assert.ok(appSource.includes('function collabSharedSkillsHtml'));
  assert.ok(appSource.includes('data-collab-action="topo-dispatch"'));
});

test('Collab activation: topology cards, bezier edges and readable layered layout', async () => {
  const h = createUiHarness(overviewPayload());
  const html = await openCollab(h);
  const start = html.indexOf('id="collabTopologySection"');
  assert.ok(start > 0, 'topology section rendered');
  const topo = html.slice(start, html.indexOf('</svg>', start) + 6);
  assert.ok(topo.includes('<rect class="topo-card"'), 'node card background rendered');
  assert.ok(topo.includes('class="topo-card-stripe"'), 'status stripe rendered');
  assert.ok(topo.includes('class="topo-status-pill"'), 'status pill rendered');
  assert.ok(topo.includes('class="topo-edge topo-edge-dispatch"'), 'dispatch edge rendered');
  const edgePath = /class="topo-edge topo-edge-dispatch"[^>]*d="M([^"]+)"/.exec(topo);
  assert.ok(edgePath && / C/.test(edgePath[1]), 'edges use cubic bezier curves and stop at card edges');
  assert.ok(topo.includes('class="topo-edge-label topo-edge-label-dispatch"'), 'edge label group rendered');
  assert.ok(topo.includes('class="topo-edge-pill"'), 'edge label capsule rendered');
  assert.ok(topo.includes('>派活</text>'), 'edge label text rendered');
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(topo);
  assert.ok(vb, 'viewBox present');
  const W = Number(vb[1]), H = Number(vb[2]);
  assert.equal(W, 720);
  assert.equal(H, 400);
  // geometry: every node footer baseline (y+51) keeps >=32px to the bottom edge
  const ys = [...topo.matchAll(/class="topo-node[^"]*"[^>]*transform="translate\(\d+,(\d+)\)"/g)].map((m) => Number(m[1]));
  assert.equal(ys.length, 4);
  for (const y of ys) assert.ok(y + 51 <= H - 32, 'node footer must keep 32px bottom margin, got y=' + y);
  assert.ok(ys.includes(104) && ys.includes(268), 'coordinators and executors are layered rows');
});

test('Collab activation: topology title cleanup and theme-aware CSS', async () => {
  const base = overviewPayload();
  const payload = {
    ...base,
    liveTopology: {
      ...base.liveTopology,
      nodes: base.liveTopology.nodes.map((n) => n.agent === 'dsh'
        ? { ...n, currentTaskTitle: '所属长任务：camp-1798733085525-95a8c5fb 【长任务】修复滚动弹顶' }
        : n)
    }
  };
  const h = createUiHarness(payload);
  assert.equal(h.run("cleanTopoTaskTitle('所属长任务：camp-1798733085525-95a8c5fb')"), '');
  assert.equal(h.run("cleanTopoTaskTitle('【长任务】实现活动长任务 UI')"), '实现活动长任务 UI');
  assert.equal(h.run("cleanTopoTaskTitle('所属长任务：camp-123 【长任务】修复滚动弹顶')"), '修复滚动弹顶');
  assert.equal(h.run("cleanTopoTaskTitle(' 普通任务 ')"), '普通任务');
  const html = await openCollab(h);
  const start = html.indexOf('id="collabTopologySection"');
  const topo = html.slice(start, html.indexOf('</svg>', start) + 6);
  assert.ok(topo.includes('修复滚动弹顶'), 'short title kept in topology');
  assert.ok(!topo.includes('camp-1798733085525-95a8c5fb'), 'campaign id template prefix filtered out');
  assert.ok(!topo.includes('所属长任务'), 'template label filtered out');
  assert.ok(!topo.includes('【长任务】'), 'bracket prefix filtered out');
  for (const sel of [
    '.collab-topo-svg .topo-name { font: 700 14px',
    '.collab-topo-svg .topo-role { font: 12px',
    '.collab-topo-svg .topo-task { font: 12px',
    '.collab-topo-svg .topo-iso { font: 700 12px',
    '.collab-topo-svg .topo-time { font: 12px',
    '.collab-topo-svg .topo-card {',
    '.collab-topo-svg .topo-edge-pill {',
    '.collab-topo-svg .topo-edge-text {',
    '--topo-card-bg:',
    '--topo-card-border:',
    '--topo-card-shadow:',
    '--topo-pill-bg:'
  ]) assert.ok(cssSource.includes(sel), 'missing topology polish CSS ' + sel);
  assert.ok((cssSource.match(/--topo-card-bg:/g) || []).length >= 3, 'card background variables defined for all 3 themes');
  assert.ok(cssSource.includes('html[data-theme="modern-light"]') && cssSource.includes('html[data-theme="dark-ops"]'));
});
