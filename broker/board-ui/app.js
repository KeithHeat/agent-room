/* Agent Room Pixel Frontend · 100% compatible with AgentBroker /api contract.
 * Append ?mock=1 to URL for offline local UI preview without hitting production /api.
 */

const ROLES = {
  keith: { label: 'Owner', cls: 'c-keith' },
  muse: { label: 'Muse', cls: 'c-muse', img: './assets/muse.jpg' },
  antigravity: { label: 'Antigravity', cls: 'c-antigravity', img: './assets/antigravity.jpg' },
  codex: { label: 'Codex', cls: 'c-codex', img: './assets/codex.jpg' },
  dsh: { label: 'DSH', cls: 'c-dsh', img: './assets/dsh.jpg' }
};

const AT_OPTS = [
  ['@antigravity', 'antigravity', 'Antigravity'],
  ['@codex', 'codex', 'Codex'],
  ['@dsh', 'dsh', 'DSH'],
  ['@muse', 'muse', 'Muse'],
  ['@所有人', 'keith', '全员']
].map(([key, role, label]) => ({ key, role, label }));

const URL_PARAMS = new URLSearchParams(window.location.search);
const MOCK_MODE = URL_PARAMS.get('mock') === '1';
const BOARD_SESSION_ID = (URL_PARAMS.get('sessionId') || '').trim();
let boardAuthToken = (() => {
  const fromUrl = (URL_PARAMS.get('token') || '').trim();
  if (fromUrl) {
    try { localStorage.setItem('ab_board_token', fromUrl); } catch {}
    try {
      const clean = new URL(location.href);
      clean.searchParams.delete('token');
      history.replaceState(null, '', clean.pathname + clean.search);
    } catch {}
    return fromUrl;
  }
  try {
    const stored = (localStorage.getItem('ab_board_token') || '').trim();
    if (stored) return stored;
  } catch {}
  try {
    const legacy = (sessionStorage.getItem('ab_board_token') || '').trim();
    if (legacy) {
      try { localStorage.setItem('ab_board_token', legacy); } catch {}
      return legacy;
    }
  } catch {}
  return '';
})();

let currentRoom = URL_PARAMS.get('room') || '';
let lastRooms = [];
let editing = null;
let lastEtag = '';
let atOpen = false;
let atIdx = 0;
let hideArchived = (() => { try { return localStorage.getItem('ab_hide_archived') === '1'; } catch { return false; } })();
let seenRoomState = (() => {
  try {
    const raw = localStorage.getItem('ab_seen_rooms');
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
})();
let seenRoomsInitialized = Object.keys(seenRoomState).length > 0;
let forceScrollBottom = true;
let feedHovered = false;
let lastRenderedRoomId = '';
let lastRenderedMsgSig = '';
let feedHoverBound = false;
let pendingAttachments = [];
let attachmentSeq = 0;
let lastFeedMessages = [];

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const role = (k) => { const p = getActorProfile(k); return { label: p.label, cls: p.cls, img: p.img }; };
const av = (k) => { const p = getActorProfile(k); return p.img ? '<img src="' + p.img + '" alt="' + esc(p.label) + '"/>' : '<span class="kpx">K</span>'; };

/* ---------------- Actor Profiles (custom nickname/avatar overrides) ---------------- */
const PROFILE_STORAGE_KEY = 'ab_actor_profiles';
function loadCustomProfiles() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, prof] of Object.entries(parsed)) {
      if (!prof || typeof prof !== 'object') continue;
      const entry = {};
      if (typeof prof.label === 'string' && prof.label.trim()) entry.label = prof.label.trim();
      if (typeof prof.avatarUrl === 'string' && prof.avatarUrl.trim()) entry.avatarUrl = prof.avatarUrl.trim();
      if (entry.label || entry.avatarUrl) out[id] = entry;
    }
    return out;
  } catch (_) { return {}; }
}
let customProfiles = loadCustomProfiles();

function getOwnerId() { return 'keith'; }
function getOwnerLabel() { return getActorLabel(getOwnerId()); }
function isOwnerActor(actorId) { return actorId === getOwnerId(); }
function getActorProfile(actorId) {
  const id = actorId;
  const base = ROLES[id];
  const custom = customProfiles && typeof customProfiles === 'object' ? customProfiles[id] : null;
  if (!base && !custom) return { id, label: String(id || ''), cls: 'c-keith', img: '', avatarUrl: '' };
  const customLabel = custom && typeof custom.label === 'string' ? custom.label.trim() : '';
  const label = customLabel || (base && base.label) || String(id || '');
  const avatarUrl = custom && typeof custom.avatarUrl === 'string' ? custom.avatarUrl.trim() : '';
  const img = avatarUrl || (base && base.img) || '';
  return { id, label, cls: (base && base.cls) || 'c-keith', img, avatarUrl };
}
function getActorLabel(actorId) { return getActorProfile(actorId).label; }
function getActorAvatar(actorId) { return getActorProfile(actorId).img; }
function copyCustomProfiles() {
  const out = {};
  for (const [id, prof] of Object.entries(customProfiles || {})) {
    if (prof && typeof prof === 'object') out[id] = { ...prof };
  }
  return out;
}
function getCustomProfiles() { return copyCustomProfiles(); }
function saveCustomProfiles(map) {
  const next = copyCustomProfiles();
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [id, prof] of Object.entries(map)) {
      const key = String(id || '').trim();
      if (!key || !prof || typeof prof !== 'object') continue;
      const cur = next[key] ? { ...next[key] } : {};
      if (Object.prototype.hasOwnProperty.call(prof, 'label')) {
        const label = typeof prof.label === 'string' ? prof.label.trim() : '';
        if (label) cur.label = label; else delete cur.label;
      }
      if (Object.prototype.hasOwnProperty.call(prof, 'avatarUrl')) {
        const avatarUrl = typeof prof.avatarUrl === 'string' ? prof.avatarUrl.trim() : '';
        if (avatarUrl) cur.avatarUrl = avatarUrl; else delete cur.avatarUrl;
      }
      if (cur.label || cur.avatarUrl) next[key] = cur; else delete next[key];
    }
  }
  customProfiles = next;
  try { localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(customProfiles)); } catch (_) {}
  refreshActorProfiles();
  return copyCustomProfiles();
}
function resetCustomProfiles() {
  customProfiles = {};
  try { localStorage.removeItem(PROFILE_STORAGE_KEY); } catch (_) {}
  refreshActorProfiles();
  return copyCustomProfiles();
}
function getMentionOptions() {
  return [
    ...['antigravity', 'codex', 'dsh', 'muse'].map((id) => ({ key: '@' + id, role: id, label: getActorLabel(id) })),
    { key: '@所有人', role: 'keith', label: '全员' }
  ];
}
function buildMentionMap() {
  const map = {};
  const add = (name, cls) => { const key = String(name || '').trim().toLowerCase(); if (key) map[key] = cls; };
  for (const id of Object.keys(ROLES)) {
    const cls = (ROLES[id] && ROLES[id].cls) || ('c-' + id);
    add(id, cls);
    const defLabel = ROLES[id] && ROLES[id].label;
    if (defLabel) { add(defLabel, cls); add(defLabel.replace(/\s+/g, ''), cls); }
  }
  add('所有人', 'c-keith');
  add('全员', 'c-keith');
  for (const id of Object.keys(customProfiles || {})) {
    const cls = (ROLES[id] && ROLES[id].cls) || ('c-' + id);
    const customLabel = getActorLabel(id);
    if (customLabel) { add(customLabel, cls); add(customLabel.replace(/\s+/g, ''), cls); }
  }
  return map;
}
function refreshNewSessionMenuLabels() {
  const pop = newSessionMenuEl || (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById('newSessionMenu') : null);
  if (!pop) return;
  const specByAgent = {};
  for (const spec of NEW_SESSION_SPECS) specByAgent[spec.agent] = spec;
  const apply = (el) => {
    if (!el) return;
    const key = typeof el.getAttribute === 'function' ? el.getAttribute('data-new-session') : (el.dataset && el.dataset.newSession);
    if (!key || key === 'all' || !specByAgent[key]) return;
    el.textContent = getActorLabel(specByAgent[key].agent);
  };
  if (typeof pop.querySelectorAll === 'function') {
    const nodes = pop.querySelectorAll('[data-new-session]');
    if (nodes && nodes.length) { for (const el of nodes) apply(el); return; }
  }
  if (pop.children) for (const el of pop.children) apply(el);
}
function renderMentionBar() {
  const bar = $('mentionBar');
  if (!bar) return;
  bar.innerHTML = getMentionOptions().map((o) =>
    '<button class="mbtn ' + role(o.role).cls + '" type="button" onclick="insertMention(\'' + o.key + ' \')">' +
    '<span>' + esc(o.key) + '</span><span class="mbtn-sub">' + esc(o.label) + '</span></button>'
  ).join('');
}
function refreshActorProfiles() {
  try { renderMentionBar(); } catch (_) {}
  try { if (atOpen) { const m = $('atMenu'); if (m) renderAt(); } } catch (_) {}
  try { refreshNewSessionMenuLabels(); } catch (_) {}
  try {
    const ov = $('settingsOverlay');
    if (ov && typeof window !== 'undefined' && typeof window.__abRefreshSettings === 'function') {
      const cls = ov.classList;
      const open = ov.hidden === false
        || (cls && typeof cls.contains === 'function' && (cls.contains('open') || cls.contains('show')))
        || (typeof ov.getAttribute === 'function' && ov.getAttribute('aria-hidden') === 'false');
      if (open) window.__abRefreshSettings();
    }
  } catch (_) {}
  try {
    lastRenderedMsgSig = '';
    if (typeof refresh === 'function') {
      const p = refresh();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (_) {}
  try {
    const ext = typeof window !== 'undefined' ? window.AGENT_ROOM_EXT : null;
    if (ext && typeof ext.getActivePanel === 'function' && ext.getActivePanel() === 'collab' && typeof refreshCollabOverview === 'function') {
      const p = refreshCollabOverview();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (_) {}
}

const fmtBody = (raw) => {
  let html = esc(raw)
    .replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, '<pre><code>$1</code></pre>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // 仅渲染站内 /uploads/ 安全图片路径（防 XSS：白名单字符集且拒绝 ..）
  html = html.replace(/!\[([^\]]*)\]\((\/uploads\/[A-Za-z0-9._-]+)\)/g, (m, alt, url) => {
    if (url.includes('..')) return m;
    return '<a class="msg-img-link" href="' + url + '" target="_blank" rel="noopener"><img class="msg-img" src="' + url + '" alt="' + alt + '"/></a>';
  });
  let mentionMap = null;
  try { mentionMap = typeof buildMentionMap === 'function' ? buildMentionMap() : null; } catch (_) { mentionMap = null; }
  if (!mentionMap || !Object.keys(mentionMap).length) return html;
  const mentionAlt = Object.keys(mentionMap)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return html.replace(new RegExp('@(' + mentionAlt + ')', 'gi'), (m, n) =>
    '<span class="mtag ' + (mentionMap[String(n).toLowerCase()] || 'c-keith') + '">' + m + '</span>'
  );
};

const toast = (msg, kind) => {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'err' ? ' err' : '');
  el.textContent = msg;
  $('toastStack').appendChild(el);
  setTimeout(() => el.remove(), 3000);
};

/* ---------------- Optional Mock Backend (only active with ?mock=1) ---------------- */
const mockState = (() => {
  const now = Date.now();
  return {
    pid: 28416,
    rev: 1,
    sessionBindings: {
      'mock-session-pixel': ['room-ui-pixel'],
      'mock-session-main': ['main-group'],
      'mock-session-shared': ['room-ui-pixel', 'main-group'],
      'mock-session-archived': ['room-archive-01'],
      'mock-session-revive': ['room-archive-01', 'main-group']
    },
    rooms: [
      { room_id: 'main-group', title: '四家工作群（主群）', status: 'active', msg_count: 5, active_task_count: 1, created_at: now - 400000 },
      { room_id: 'room-ui-pixel', title: '像素前端重构验收', status: 'active', msg_count: 2, active_task_count: 0, created_at: now - 300000 },
      { room_id: 'room-archive-01', title: '旧版接口排查归档', status: 'archived', msg_count: 1, active_task_count: 0, created_at: now - 90000000 }
    ],
    messagesByRoom: {
      'main-group': [
        { sender: 'keith', msg_type: 'chat', created_at: now - 320000, content: '@所有人 新版像素复古前端已经定稿，大家同步一下各自的检查项。' },
        { sender: 'muse', msg_type: 'chat', created_at: now - 260000, content: '视觉层面已对齐：暖米色底 + 块状像素边框，宠物区直接无底色悬浮在输入框上方。' },
        { sender: 'antigravity', msg_type: 'chat', created_at: now - 190000, content: '已核对 `/api/state` 的 `ETag` / `304` 协商逻辑，2000ms 轮询与原版保持一致。' },
        { sender: 'codex', msg_type: 'chat', created_at: now - 120000, content: '输入框保留横排直选 `@` 栏和三家模型 + 思考等级下拉框，去掉了多余的语音和附件按钮。' },
        { sender: 'dsh', msg_type: 'chat', created_at: now - 45000, content: '长按 600ms 的 `STOP ALL / RESUME` 已接入，随时可以试按一下看看进度条效果。' }
      ],
      'room-ui-pixel': [
        { sender: 'keith', msg_type: 'chat', created_at: now - 90000, content: '@codex 确认一下宠物悬浮位 `#petStage` 能不能直接挂载我自己的宠物脚本？' },
        { sender: 'codex', msg_type: 'chat', created_at: now - 30000, content: '可以，`#petStage` 是真实挂载容器；`window.AGENT_ROOM_PETS.getRig()` 返回 rig 实例，调用 `rig.dispose()` 会清理挂载。' }
      ],
      'room-archive-01': [
        { sender: 'muse', msg_type: 'chat', created_at: now - 86400000, content: '本话题已归档，如需继续讨论请点击左侧恢复按钮。' }
      ]
    },
    tasksByRoom: {
      'main-group': [
        { exec_status: 'running', target_agent: 'codex', model: 'gpt-6.3-astra@low', prompt: '校验 POST /api/post 模型与 effort 拼接契约' },
        { exec_status: 'queued', target_agent: 'antigravity', model: 'gemini-4-neon-high', prompt: '核对移动端抽屉折叠与长按 STOP 触控体验' },
        { exec_status: 'completed', target_agent: 'dsh', model: 'nth/deepseek-v4.1-flash', prompt: '检查四张本地头像相对路径与像素渲染' }
      ],
      'room-ui-pixel': [],
      'room-archive-01': []
    }
  };
})();

function mockRoomsByActivity() {
  return mockState.rooms.map((r) => {
    const messages = (mockState.messagesByRoom[r.room_id] || []).filter((m) => !['queue', 'dispatch', 'steer'].includes(m.msg_type));
    const tasks = mockState.tasksByRoom[r.room_id] || [];
    const lastMsgAt = messages.reduce((max, m) => Math.max(max, Number(m.created_at) || 0), 0);
    const lastMsgId = messages.reduce((max, m, idx) => Math.max(max, Number(m.msg_id) || (idx + 1)), 0);
    const lastKeithMentionId = messages.reduce((max, m, idx) => {
      const id = Number(m.msg_id) || (idx + 1);
      const txt = String(m.content || '');
      return m.sender !== 'keith' && (txt.includes('@keith') || txt.includes('@所有人')) ? Math.max(max, id) : max;
    }, 0);
    const lastBroadcastId = messages.reduce((max, m, idx) => {
      const id = Number(m.msg_id) || (idx + 1);
      return String(m.content || '').includes('@所有人') ? Math.max(max, id) : max;
    }, 0);
    const lastTaskAt = tasks.reduce((max, t) => Math.max(max, Number(t.created_at) || 0), 0);
    const createdAt = Number(r.created_at) || 0;
    return {
      ...r,
      last_msg_at: lastMsgAt,
      last_msg_id: lastMsgId,
      last_keith_mention_id: lastKeithMentionId,
      last_broadcast_id: lastBroadcastId,
      last_task_at: lastTaskAt,
      last_activity_at: Math.max(lastMsgAt, lastTaskAt, createdAt)
    };
  }).sort((a, b) => b.last_activity_at - a.last_activity_at || b.created_at - a.created_at);
}

async function mockApi(p, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (p.startsWith('/api/state')) {
    const u = new URL(p, location.origin);
    const rooms = mockRoomsByActivity();
    const rid = u.searchParams.get('roomId') || '';
    const sid = (u.searchParams.get('sessionId') || '').trim();
    const fallbackRoom = rooms.find((r) => r.status !== 'archived') || rooms[0];
    let room = (rid && rooms.find((r) => r.room_id === rid)) || fallbackRoom;
    const boundIds = !rid && sid && Array.isArray(mockState.sessionBindings?.[sid]) ? mockState.sessionBindings[sid] : [];
    if (boundIds.length) {
      const boundRooms = rooms.filter((r) => boundIds.includes(r.room_id));
      room = boundRooms.find((r) => r.status !== 'archived') || boundRooms[0] || room;
    }
    if (!room) return { ok: true, pid: mockState.pid, roomId: rid || 'main-group', rooms: [], messages: [], tasks: [], bindings: [], roomBindings: [] };
    const msgs = mockState.messagesByRoom[room.room_id] || [];
    const tasks = mockState.tasksByRoom[room.room_id] || [];
    const roomBindings = (mockState.roomBindings && mockState.roomBindings[room.room_id]) || [];
    return {
      ok: true,
      pid: mockState.pid,
      roomId: room.room_id,
      rooms,
      messages: msgs,
      tasks,
      bindings: roomBindings,
      roomBindings
    };
  }
  if (p === '/api/post' && method === 'POST') {
    const rid = body.roomId || 'main-group';
    const room = mockState.rooms.find((r) => r.room_id === rid);
    if (room && room.status === 'archived') return { ok: false, error: 'Room is archived' };
    if (body.content === '紧急停止' && room) {
      room.status = 'paused';
      (mockState.messagesByRoom[rid] ||= []).push({ sender: 'keith', msg_type: 'chat', created_at: Date.now(), content: '紧急停止' });
      room.msg_count = mockState.messagesByRoom[rid].length;
      mockState.rev++;
      return { ok: true, posted: true };
    }
    (mockState.messagesByRoom[rid] ||= []).push({
      sender: body.sender || 'keith',
      msg_type: 'chat',
      created_at: Date.now(),
      content: body.content
    });
    if (room) room.msg_count = mockState.messagesByRoom[rid].length;
    mockState.rev++;
    return { ok: true, posted: true, dispatched: true };
  }
  if (p === '/api/rooms' && method === 'POST') {
    const room = { room_id: body.roomId, title: body.title || body.roomId, status: 'active', msg_count: 0, active_task_count: 0, created_at: Date.now() };
    mockState.rooms.unshift(room);
    mockState.messagesByRoom[room.room_id] = [];
    mockState.tasksByRoom[room.room_id] = [];
    mockState.rev++;
    return { ok: true, room };
  }
  const pauseMatch = p.match(/^\/api\/rooms\/([^/]+)\/pause$/);
  if (pauseMatch && method === 'POST') {
    const rid = decodeURIComponent(pauseMatch[1]);
    const room = mockState.rooms.find((r) => r.room_id === rid);
    if (room) room.status = 'paused';
    mockState.rev++;
    return { ok: true, paused: true, roomId: rid };
  }
  if (p === '/api/sessions/new' && method === 'POST') {
    mockState.rev++;
    return { ok: true, roomId: body.roomId || 'main-group', agent: body.agent, model: body.model || null, sessionId: null, readyForNewSession: true };
  }
  if (p === '/api/sessions/recover' && method === 'POST') {
    mockState.rev++;
    return { ok: true, roomId: body.roomId || 'main-group', agent: body.agent, recovered: true };
  }
  const resumeMatch = p.match(/^\/api\/rooms\/([^/]+)\/resume$/);
  if (resumeMatch && method === 'POST') {
    const rid = decodeURIComponent(resumeMatch[1]);
    const room = mockState.rooms.find((r) => r.room_id === rid);
    if (room) room.status = 'active';
    mockState.rev++;
    return { ok: true, roomId: rid, status: 'active' };
  }
  const patchMatch = p.match(/^\/api\/rooms\/([^/]+)$/);
  if (patchMatch && method === 'PATCH') {
    const rid = decodeURIComponent(patchMatch[1]);
    const room = mockState.rooms.find((r) => r.room_id === rid);
    if (!room) return { ok: false, error: 'Room not found' };
    if (body.title) room.title = body.title;
    if (body.status) room.status = body.status;
    mockState.rev++;
    return { ok: true, room };
  }
  if (p.startsWith('/api/collab/overview')) {
    const now = Date.now();
    const rooms = mockRoomsByActivity();
    const tasks = [];
    for (const r of rooms) {
      for (const [idx, t] of (mockState.tasksByRoom[r.room_id] || []).entries()) {
        const stage = t.exec_status === 'running' ? 'running' : t.exec_status === 'queued' ? 'dispatched' : t.exec_status === 'completed' ? 'completed' : 'blocked';
        tasks.push({
          taskId: 'mock-' + r.room_id + '-' + idx,
          roomId: r.room_id,
          roomTitle: r.title,
          originAgent: 'keith',
          targetAgent: t.target_agent,
          reviewerAgent: 'antigravity',
          execStatus: t.exec_status,
          replyStatus: t.exec_status === 'completed' ? 'returned' : 'none',
          deliveryStatus: t.exec_status === 'completed' ? 'approved' : 'none',
          deliveryCommit: null,
          deliverySummary: null,
          reviewNote: null,
          stage,
          prompt: t.prompt,
          model: t.model || null,
          worktreePath: null,
          blockers: [],
          lastErrorCode: null,
          lastError: null,
          createdAt: now - 60000,
          startedAt: t.exec_status === 'running' ? now - 30000 : null,
          updatedAt: now - 5000,
          deliveredAt: null,
          reviewedAt: null,
          elapsedMs: t.exec_status === 'running' ? 30000 : 0
        });
      }
    }
    mockState.collabDecisions ||= [
      {
        decisionId: 'mock-dec-1',
        roomId: 'room-ui-pixel',
        proposerAgent: 'antigravity',
        title: '协作中心默认展开还是分栏折叠？',
        context: '默认全展开便于一眼巡检，也支持顶部标签聚焦单模块。',
        options: [
          { id: 'all', label: '默认展开 + 标签筛选', summary: '信息全量可见且支持聚焦', recommended: true },
          { id: 'tabs', label: '仅单标签页', summary: '首屏更短但需手动切换', recommended: false }
        ],
        recommendedOption: 'all',
        autoResumeAgent: 'antigravity',
        status: 'pending',
        createdAt: now - 90000
      }
    ];
    mockState.collabHelp ||= [
      {
        requestId: 'mock-help-1',
        roomId: 'main-group',
        requesterAgent: 'codex',
        helperAgent: 'dsh',
        reason: '等待确认 SQLite 索引字段命名',
        autoWake: true,
        status: 'open',
        createdAt: now - 45000
      }
    ];
    mockState.collabIssues ||= [
      {
        issueId: 'CF-001',
        category: 'workflow',
        module: 'broker/board_http',
        priority: 'P1',
        title: '跨房间广播缺少未读角标提醒',
        status: 'open',
        assigneeAgent: 'antigravity',
        linkedTaskId: null,
        linkedRoomId: 'main-group',
        occurrenceCount: 2,
        reporterCount: 2,
        reporters: ['codex', 'dsh'],
        blockedDurationMs: 120000,
        reopenedCount: 0,
        reports: [
          { reportId: 'r1', reporterAgent: 'codex', phenomenon: '主群广播在子房间看不到提示', createdAt: now - 180000 },
          { reportId: 'r2', reporterAgent: 'dsh', phenomenon: '跨房未读需红点标识', createdAt: now - 60000 }
        ],
        similarIssues: [],
        createdAt: now - 180000,
        updatedAt: now - 60000
      }
    ];
    const openHelps = mockState.collabHelp.filter((h) => h.status === 'open');
    const pendingDecs = mockState.collabDecisions.filter((d) => d.status === 'pending');
    const openIss = mockState.collabIssues.filter((i) => i.status !== 'closed' && i.status !== 'merged');
    return {
      ok: true,
      generatedAt: now,
      staleHeartbeatMs: 120000,
      summary: {
        onlineAgents: 4,
        totalAgents: 4,
        runningTasks: tasks.filter((t) => t.stage === 'running').length,
        waitingTasks: 0,
        blockedTasks: 0,
        pendingReviewTasks: 0,
        activeClaims: 1,
        staleClaims: 0,
        pendingApprovals: 0,
        openHelpRequests: openHelps.length,
        waitingClaimCount: 0,
        pendingDecisions: pendingDecs.length,
        openIssues: openIss.length,
        unackedBroadcasts: 1,
        anomalyCount: 0,
        takeoverCount: 0
      },
      agents: [
        { agent: 'antigravity', registered: true, agentStatus: 'idle', heartbeatAt: now - 5000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 1, currentTask: null },
        { agent: 'codex', registered: true, agentStatus: 'running', heartbeatAt: now - 4000, heartbeatStale: false, activeSlotCount: 1, activeClaimCount: 0, currentTask: tasks.find((t) => t.targetAgent === 'codex') || null },
        { agent: 'dsh', registered: true, agentStatus: 'idle', heartbeatAt: now - 8000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 0, currentTask: null },
        { agent: 'muse', registered: true, agentStatus: 'idle', heartbeatAt: now - 15000, heartbeatStale: false, activeSlotCount: 0, activeClaimCount: 0, currentTask: null }
      ],
      writeClaims: [
        {
          claimId: 'mock-claim-1',
          project: 'agent-room',
          repoPath: '/workspace/agent-room',
          worktreePath: '/workspace/agent-room-worktree',
          branch: 'feat/frontend-ext-collab',
          scope: ['broker/board-ui/'],
          ownerAgent: 'antigravity',
          taskId: null,
          roomId: 'room-ui-pixel',
          status: 'active',
          note: 'Mock preview claim',
          claimedAt: now - 120000,
          heartbeatAt: now - 5000,
          heartbeatStale: false,
          overlapWarnings: []
        }
      ],
      claimHistory: [],
      tasks,
      dependencyCycles: [],
      pendingApprovals: [],
      collabGraph: {
        nodes: ['antigravity', 'codex', 'dsh', 'keith', 'muse'],
        edges: [
          ...openHelps.map((h) => ({ kind: 'help_request', blocking: true, fromAgent: h.requesterAgent, toAgent: h.helperAgent, requestId: h.requestId, roomId: h.roomId, label: h.reason, status: h.status })),
          { kind: 'delegation', blocking: false, fromAgent: 'keith', toAgent: 'codex', roomId: 'main-group', label: '派活 · running', status: 'running' }
        ],
        agentCycles: []
      },
      helpRequests: mockState.collabHelp,
      claimWaiters: [],
      pendingDecisions: pendingDecs,
      broadcastReceipts: [
        {
          msgId: 1,
          roomId: 'main-group',
          roomTitle: '四家工作群（主群）',
          sender: 'keith',
          preview: '@所有人 新版像素复古前端已经定稿，大家同步一下各自的检查项。',
          createdAt: now - 320000,
          totalRecipients: 4,
          ackedCount: 3,
          failedCount: 0,
          pendingCount: 1,
          recipients: [
            { agent: 'antigravity', stage: 'acked', acked: true, failed: false },
            { agent: 'codex', stage: 'acked', acked: true, failed: false },
            { agent: 'dsh', stage: 'acked', acked: true, failed: false },
            { agent: 'muse', stage: 'delivered', acked: false, failed: false }
          ]
        }
      ],
      issues: mockState.collabIssues,
      agentProfiles: [
        { agent: 'antigravity', skills: ['frontend', 'ui', 'review', 'architecture'], strengths: '前端扩展与验收闭环', maxConcurrency: 2 },
        { agent: 'dsh', skills: ['backend', 'sqlite', 'testing', 'windows'], strengths: '后端协议与离线测试', maxConcurrency: 2 },
        { agent: 'codex', skills: ['backend', 'algorithm', 'contract', 'api'], strengths: '状态机与契约建模', maxConcurrency: 2 },
        { agent: 'muse', skills: ['product', 'planning', 'docs', 'cloud'], strengths: '需求拆解与文档规范', maxConcurrency: 2 }
      ],
      takeoverSuggestions: [],
      metrics: {
        totalTasks: tasks.length,
        completedTasks: 1,
        failedTasks: 0,
        cancelledTasks: 0,
        completionRate: tasks.length ? Number((1 / tasks.length).toFixed(3)) : 0,
        avgExecutionMs: 24000,
        reviewedCount: 1,
        avgReviewTurnaroundMs: 12000,
        firstPassApprovalRate: 1,
        helpRequestsTotal: mockState.collabHelp.length,
        helpRequestsResolved: mockState.collabHelp.filter((h) => h.status === 'resolved').length,
        avgHelpResolutionMs: null,
        writeConflictsCount: 0,
        issuesOpenCount: openIss.length,
        issuesClosedCount: mockState.collabIssues.filter((i) => i.status === 'closed').length,
        issuesReopenedCount: 0,
        perAgent: {
          antigravity: { totalTasks: 1, completedTasks: 0, activeTasks: 1, completionRate: 0, avgExecutionMs: null, reviewsCompleted: 1, openAssignedIssues: openIss.length },
          codex: { totalTasks: 1, completedTasks: 0, activeTasks: 1, completionRate: 0, avgExecutionMs: null, reviewsCompleted: 0, openAssignedIssues: 0 },
          dsh: { totalTasks: 1, completedTasks: 1, activeTasks: 0, completionRate: 1, avgExecutionMs: 24000, reviewsCompleted: 0, openAssignedIssues: 0 },
          muse: { totalTasks: 0, completedTasks: 0, activeTasks: 0, completionRate: 0, avgExecutionMs: null, reviewsCompleted: 0, openAssignedIssues: 0 }
        }
      },
      anomalies: []
    };
  }
  if (p === '/api/collab/decisions/decide' && method === 'POST') {
    const item = (mockState.collabDecisions || []).find((d) => d.decisionId === body.decisionId);
    if (item) { item.status = 'decided'; item.chosenOption = body.chosenOption; }
    return { ok: true, decision: item, wakeups: [] };
  }
  if (p === '/api/collab/approvals/decide' && method === 'POST') {
    return { ok: true, approval: { approvalId: body.approvalId, status: body.decision === 'reject' ? 'rejected' : 'approved' } };
  }
  if (p === '/api/collab/help/resolve' && method === 'POST') {
    const item = (mockState.collabHelp || []).find((h) => h.requestId === body.requestId);
    if (item) { item.status = body.status || 'resolved'; item.resolution = body.resolution || '已处理'; }
    return { ok: true, helpRequest: item, wakeups: [] };
  }
  if (p === '/api/collab/issues' && method === 'POST') {
    mockState.collabIssues ||= [];
    const id = 'CF-' + String(mockState.collabIssues.length + 1).padStart(3, '0');
    const created = {
      issueId: id, category: body.category || 'workflow', module: body.module || 'general', priority: body.priority || 'P1',
      title: body.title || '新问题', status: 'open', assigneeAgent: null, occurrenceCount: 1, reporterCount: 1,
      reporters: ['keith'], blockedDurationMs: 0, reopenedCount: 0, reports: [{ reportId: 'r-' + id, reporterAgent: 'keith', phenomenon: body.phenomenon || '' }],
      similarIssues: [], createdAt: Date.now(), updatedAt: Date.now()
    };
    mockState.collabIssues.unshift(created);
    return { ok: true, issue: created, appended: false, similarIssues: [] };
  }
  if (p === '/api/collab/issues/manage' && method === 'POST') {
    const list = mockState.collabIssues || [];
    const item = list.find((i) => i.issueId === body.issueId);
    if (!item) return { ok: false, error: 'issue not found' };
    if (body.action === 'merge') {
      const target = list.find((i) => i.issueId === body.targetIssueId);
      if (target) {
        target.reports = [...(target.reports || []), ...(item.reports || [])];
        target.occurrenceCount += item.occurrenceCount;
        item.status = 'merged';
        item.mergedInto = target.issueId;
      }
      return { ok: true, action: 'merge', sourceIssue: item, targetIssue: target };
    }
    if (body.action === 'reopen') { item.status = 'open'; item.reopenedCount = (item.reopenedCount || 0) + 1; }
    else if (body.status) item.status = body.status;
    return { ok: true, action: body.action || 'update', issue: item };
  }
  if (p.startsWith('/api/collab/recommend')) {
    return {
      ok: true,
      recommendations: [
        { agent: 'antigravity', score: 89, available: true, agentStatus: 'idle', matchedSkills: ['frontend', 'ui'], reasons: ['匹配能力：frontend, ui (+28)', '当前空闲可立即接单 (+25)'] },
        { agent: 'dsh', score: 75, available: true, agentStatus: 'idle', matchedSkills: ['backend'], reasons: ['当前空闲可立即接单 (+25)'] }
      ]
    };
  }
  if (p === '/api/collab/takeover' && method === 'POST') {
    return { ok: true, toAgent: body.toAgent, handoverSummary: {}, wakeups: [] };
  }
  return { ok: false, error: 'Not found' };
}

let pendingTokenPrompt = null;
const requestBoardToken = () => {
  if (pendingTokenPrompt) return pendingTokenPrompt;
  if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
    pendingTokenPrompt = new Promise((resolve) => {
      const old = document.getElementById('abAuthModal');
      if (old) try { old.remove(); } catch {}
      const overlay = document.createElement('div');
      overlay.id = 'abAuthModal';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:system-ui,-apple-system,sans-serif;';
      const card = document.createElement('div');
      card.style.cssText = 'width:100%;max-width:440px;background:#fff;color:#1e293b;border-radius:12px;padding:18px 20px;box-shadow:0 20px 50px rgba(0,0,0,.28);';
      const title = document.createElement('div');
      title.textContent = '看板鉴权（HTTP 401）';
      title.style.cssText = 'font-size:15px;font-weight:700;margin-bottom:6px;';
      const hint = document.createElement('div');
      hint.textContent = '请粘贴看板访问令牌（路径：%LOCALAPPDATA%\\AgentRoom\\auth\\board.token），确认后自动保存并重试发送：';
      hint.style.cssText = 'font-size:12px;line-height:1.5;color:#475569;margin-bottom:10px;word-break:break-all;';
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.placeholder = '粘贴 64 位令牌…';
      input.style.cssText = 'width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;outline:none;margin-bottom:12px;';
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText = 'padding:6px 14px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;border-radius:7px;cursor:pointer;font-size:12px;';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = '确认并重试';
      okBtn.style.cssText = 'padding:6px 14px;border:0;background:#2563eb;color:#fff;border-radius:7px;cursor:pointer;font-size:12px;font-weight:600;';
      const finish = (val) => {
        pendingTokenPrompt = null;
        try { overlay.remove(); } catch {}
        resolve(val);
      };
      cancelBtn.onclick = () => finish(null);
      okBtn.onclick = () => finish((input.value || '').trim() || null);
      overlay.onclick = (e) => { if (e.target === overlay) finish(null); };
      input.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish((input.value || '').trim() || null); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      };
      row.appendChild(cancelBtn);
      row.appendChild(okBtn);
      card.appendChild(title);
      card.appendChild(hint);
      card.appendChild(input);
      card.appendChild(row);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      try { input.focus(); } catch {}
    });
    return pendingTokenPrompt;
  }
  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    const v = window.prompt?.('看板鉴权失败（HTTP 401），请粘贴看板访问令牌（位于 %LOCALAPPDATA%\\AgentRoom\\auth\\board.token）：');
    return Promise.resolve((v || '').trim() || null);
  }
  return Promise.resolve(null);
};

const api = async (p, opts) => {
  if (MOCK_MODE) return mockApi(p, opts);
  const reqOpts = opts ? { ...opts } : {};
  const buildHeaders = () => {
    const r = { ...reqOpts };
    if (boardAuthToken) {
      const hdrs = new Headers(r.headers || undefined);
      if (!hdrs.has('Authorization')) hdrs.set('Authorization', 'Bearer ' + boardAuthToken);
      r.headers = hdrs;
    }
    return r;
  };
  const parseRes = async (res) => {
    let data;
    try {
      data = JSON.parse(await res.text());
    } catch (_) {
      return { ok: false, error: 'Broker 返回非 JSON 响应（HTTP ' + res.status + '）' };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: 'Broker 返回无效响应（HTTP ' + res.status + '）' };
    }
    if (!res.ok && data.ok !== false) return { ok: false, error: data.error || ('HTTP ' + res.status) };
    return data;
  };

  let res;
  try {
    res = await fetch(p, buildHeaders());
  } catch (e) {
    return { ok: false, error: '网络请求失败：' + (e && e.message ? e.message : '无法连接 Broker') };
  }

  if (res.status === 401) {
    const tok = ((await requestBoardToken()) || '').trim();
    if (tok) {
      try { localStorage.setItem('ab_board_token', tok); } catch {}
      try { sessionStorage.removeItem('ab_board_token'); } catch {}
      boardAuthToken = tok;
      let res2;
      try {
        res2 = await fetch(p, buildHeaders());
      } catch (e) {
        return { ok: false, error: '网络请求失败：' + (e && e.message ? e.message : '无法连接 Broker') };
      }
      if (res2.status === 401) {
        try { localStorage.removeItem('ab_board_token'); } catch {}
        try { sessionStorage.removeItem('ab_board_token'); } catch {}
        boardAuthToken = '';
        return { ok: false, error: '看板令牌无效（重试仍返回 401），已清除本地令牌。' };
      }
      res = res2;
    }
  }

  return parseRes(res);
};

/* ---------------- Layout & Pane Toggles ---------------- */
const isNarrow = () => window.innerWidth <= 960;
const syncPanes = () => {
  const btnLeft = $('btnLeft');
  if (btnLeft) btnLeft.classList.toggle('on', !document.body.classList.contains('hide-left'));
  const btnRight = $('btnRight');
  if (btnRight) btnRight.classList.toggle('on', !document.body.classList.contains('hide-right'));
};
const closeDrawers = () => { document.body.classList.add('hide-left', 'hide-right'); syncPanes(); };
const updateUrl = () => {
  try {
    const u = new URL(location.href);
    if (currentRoom) u.searchParams.set('room', currentRoom);
    const activePanel = window.AGENT_ROOM_EXT ? window.AGENT_ROOM_EXT.getActivePanel() : null;
    if (activePanel) u.searchParams.set('view', activePanel);
    else u.searchParams.delete('view');
    history.replaceState(null, '', u.pathname + u.search);
  } catch {}
};

function togglePane(side) {
  const c = side === 'left' ? 'hide-left' : 'hide-right';
  const o = side === 'left' ? 'hide-right' : 'hide-left';
  if (isNarrow() && document.body.classList.contains(c)) document.body.classList.add(o);
  document.body.classList.toggle(c);
  if (!isNarrow()) try { localStorage.setItem('ab_' + c, document.body.classList.contains(c) ? '1' : '0'); } catch {}
  syncPanes();
}

function initPanes() {
  if (isNarrow()) document.body.classList.add('hide-left', 'hide-right');
  else try {
    if (localStorage.getItem('ab_hide-left') === '1') document.body.classList.add('hide-left');
    if (localStorage.getItem('ab_hide-right') === '1') document.body.classList.add('hide-right');
  } catch {}
  syncPanes();
}

/* ---------------- Rooms CRUD ---------------- */
const openNewTopic = () => { $('newTopicBox').classList.add('open'); $('newTopicInput').value = ''; $('newTopicInput').focus(); };
const cancelNewTopic = () => $('newTopicBox').classList.remove('open');

async function submitNewRoom() {
  const title = $('newTopicInput').value.trim();
  if (!title) return toast('请输入话题名称', 'err');
  const roomId = 'room-' + Date.now();
  const r = await api('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId, title })
  });
  if (!r.ok) return toast(r.error || '创建失败', 'err');
  cancelNewTopic();
  switchRoom(roomId);
  if (isNarrow()) closeDrawers();
  $('msgInput').focus();
}

function persistSeenRooms() {
  try { localStorage.setItem('ab_seen_rooms', JSON.stringify(seenRoomState)); } catch {}
}

function syncSeenRooms(rooms, { persist = false } = {}) {
  const list = Array.isArray(rooms) ? rooms : [];
  if (!seenRoomsInitialized && list.length) {
    for (const r of list) {
      if (!seenRoomState[r.room_id]) {
        seenRoomState[r.room_id] = {
          msgId: Number(r.last_msg_id) || 0,
          count: Number(r.msg_count) || 0
        };
      }
    }
    seenRoomsInitialized = true;
  }
  const cur = list.find((r) => r.room_id === currentRoom);
  if (cur) {
    const prev = seenRoomState[cur.room_id] || { msgId: 0, count: 0 };
    seenRoomState[cur.room_id] = {
      msgId: Math.max(prev.msgId, Number(cur.last_msg_id) || 0),
      count: Math.max(prev.count, Number(cur.msg_count) || 0)
    };
  }
  if (persist) persistSeenRooms();
}

const switchRoom = (id) => {
  const prev = currentRoom;
  currentRoom = id;
  forceScrollBottom = true;
  lastRenderedMsgSig = '';
  lastEtag = '';
  syncSeenRooms(lastRooms, { persist: true });
  if (window.AGENT_ROOM_EXT && window.AGENT_ROOM_EXT.getActivePanel()) {
    window.AGENT_ROOM_EXT.closePanel({ silentUrl: true });
  }
  updateUrl();
  if (window.AGENT_ROOM_EXT) window.AGENT_ROOM_EXT.emit('roomSwitch', { from: prev, to: id });
  refresh();
};

function beginRename(id, src) {
  const r = lastRooms.find((x) => x.room_id === id);
  editing = { id, src, draft: r ? r.title : id };
  renderRooms(lastRooms);
  renderHeader(lastRooms.find((x) => x.room_id === currentRoom));
  const inp = $('renameInput');
  if (inp) { inp.focus(); inp.select(); }
}

const cancelRename = () => {
  editing = null;
  renderRooms(lastRooms);
  renderHeader(lastRooms.find((x) => x.room_id === currentRoom));
};

async function saveRename() {
  if (!editing) return;
  const inp = $('renameInput');
  const title = (inp ? inp.value : editing.draft).trim();
  if (!title) return toast('群名不能为空', 'err');
  const r = await api('/api/rooms/' + encodeURIComponent(editing.id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title })
  });
  if (!r.ok) return toast(r.error || '改名失败', 'err');
  editing = null;
  lastEtag = '';
  toast('群名已更新');
  refresh();
}

async function toggleArchive(id) {
  const status = lastRooms.find((x) => x.room_id === id)?.status === 'archived' ? 'active' : 'archived';
  const r = await api('/api/rooms/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status })
  });
  if (!r.ok) return toast(r.error || '操作失败', 'err');
  lastEtag = '';
  toast(status === 'archived' ? '已归档' : '已恢复活跃');
  refresh();
}

function syncArchToggle(rooms) {
  const btn = $('toggleArchBtn');
  if (!btn) return;
  const archCount = (rooms || []).filter((r) => r.status === 'archived').length;
  btn.classList.toggle('on', hideArchived);
  btn.textContent = (hideArchived ? '☑ 隐藏归档' : '☐ 隐藏归档') + (archCount ? ' (' + archCount + ')' : '');
}

function toggleHideArchived() {
  hideArchived = !hideArchived;
  try { localStorage.setItem('ab_hide_archived', hideArchived ? '1' : '0'); } catch {}
  renderRooms(lastRooms);
}

function renderRooms(rooms) {
  syncArchToggle(rooms);
  const visible = hideArchived ? rooms.filter((r) => r.status !== 'archived') : rooms;
  if (!visible.length) {
    $('roomList').innerHTML = '<div class="empty-tasks">暂无活跃会话</div>';
    return;
  }
  $('roomList').innerHTML = visible.map((r) => {
    const act = r.room_id === currentRoom;
    const arch = r.status === 'archived';
    const mc = Number(r.msg_count) || 0;
    const tc = Number(r.active_task_count) || 0;
    const seen = seenRoomState[r.room_id];
    const lastId = Number(r.last_msg_id) || 0;
    const mentionId = Number(r.last_keith_mention_id) || 0;
    const bcastId = Number(r.last_broadcast_id) || 0;
    const unreadDelta = (!act && seen) ? Math.max(0, mc - (Number(seen.count) || 0)) : 0;
    const hasNewMsg = !act && seen && (lastId > (Number(seen.msgId) || 0) || unreadDelta > 0);
    const hasMention = !act && seen && (mentionId > (Number(seen.msgId) || 0) || bcastId > (Number(seen.msgId) || 0));
    const badgeHtml = (hasMention || hasNewMsg)
      ? '<span class="r-badges">' +
        (hasMention ? '<span class="r-badge mention" title="有跨房间提及或广播">@</span>' : '') +
        (hasNewMsg ? '<span class="r-badge unread" title="有未读消息">' + (unreadDelta > 0 ? '+' + unreadDelta : 'NEW') + '</span>' : '') +
        '</span>'
      : '';
    if (editing && editing.src === 'list' && editing.id === r.room_id) {
      return '<div class="room-row act"><input id="renameInput" class="r-in" value="' + esc(editing.draft) + '" onkeydown="if(event.key===\'Enter\')saveRename();if(event.key===\'Escape\')cancelRename();"/><button class="r-act" type="button" onclick="saveRename()">&#10003;</button><button class="r-act" type="button" onclick="cancelRename()">&#10005;</button></div>';
    }
    return '<div class="room-row' + (act ? ' act' : '') + (arch ? ' arch' : '') + '" onclick="switchRoom(\'' + esc(r.room_id) + '\')">' +
      '<span class="r-name" title="' + esc(r.title) + '">' + esc(r.title) + '</span>' +
      badgeHtml +
      '<span class="r-meta">' + mc + (tc ? '·' + tc : '') + '</span>' +
      '<button class="r-act" type="button" onclick="event.stopPropagation();beginRename(\'' + esc(r.room_id) + '\',\'list\')" title="改名">&#9998;</button>' +
      '<button class="r-act" type="button" onclick="event.stopPropagation();toggleArchive(\'' + esc(r.room_id) + '\')" title="' + (arch ? '取消归档' : '归档') + '">' + (arch ? '&#8634;' : '&#9635;') + '</button>' +
      '<a class="r-act" href="/board?room=' + encodeURIComponent(r.room_id) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" title="新窗口打开">&#8599;</a>' +
      '</div>';
  }).join('');
}

function renderHeader(cur) {
  const t = cur ? cur.title : currentRoom;
  $('roomTitleWrap').innerHTML = (editing && editing.src === 'header')
    ? '<input id="renameInput" class="r-in" style="max-width:260px" value="' + esc(editing.draft) + '" onkeydown="if(event.key===\'Enter\')saveRename();if(event.key===\'Escape\')cancelRename();"/><button class="btn pri" type="button" onclick="saveRename()">保存</button><button class="btn" type="button" onclick="cancelRename()">取消</button>'
    : '<div class="topic-title" id="roomHeader">' + esc(t) + '</div><button class="r-act" id="btnRenameRoom" type="button" onclick="beginRename(currentRoom,\'header\')" title="修改群名">&#9998;</button>';
}

/* ---------------- Mentions & Composer ---------------- */
const insertMention = (txt) => {
  const el = $('msgInput');
  const p = el.selectionStart ?? el.value.length;
  el.value = el.value.slice(0, p) + txt + el.value.slice(el.selectionEnd ?? p);
  el.focus();
  el.selectionStart = el.selectionEnd = p + txt.length;
};
const closeAt = () => { atOpen = false; $('atMenu').classList.remove('open'); };
const renderAt = () => {
  $('atMenu').innerHTML = getMentionOptions().map((o, i) =>
    '<div class="at-it' + (i === atIdx ? ' sel' : '') + '" onmousedown="event.preventDefault();pickAt(' + i + ')"><span>' + o.key + '</span><span>' + o.label + '</span></div>'
  ).join('');
};
const pickAt = (i) => {
  const el = $('msgInput');
  const p = el.selectionStart ?? el.value.length;
  const pre = el.value.slice(0, p).replace(/@[^\s@]*$/, '');
  const opt = getMentionOptions()[i];
  if (!opt) return;
  const ins = opt.key + ' ';
  el.value = pre + ins + el.value.slice(p);
  el.focus();
  el.selectionStart = el.selectionEnd = pre.length + ins.length;
  closeAt();
};

/* ---------------- Models & Efforts ---------------- */
const MODEL_CATALOG = { agyModel: [], codexModel: [], dshModel: [] };
const EFFORT_SELECT = { agyModel: 'agyEffort', codexModel: 'codexEffort', dshModel: 'dshEffort' };

function syncEffortSelect(selectId) {
  const sel = document.getElementById(selectId);
  const effSel = document.getElementById(EFFORT_SELECT[selectId]);
  if (!sel || !effSel) return;
  const entry = (MODEL_CATALOG[selectId] || []).find((e) => e.id === sel.value);
  const efforts = Array.isArray(entry?.efforts) ? entry.efforts : [];
  if (!efforts.length) { effSel.innerHTML = ''; effSel.style.display = 'none'; return; }
  const prev = effSel.value;
  effSel.innerHTML = '';
  for (const ef of efforts) {
    const opt = document.createElement('option');
    opt.value = ef.id;
    opt.textContent = ef.label || ef.id;
    effSel.appendChild(opt);
  }
  let savedEffort = '';
  try { savedEffort = localStorage.getItem('ab_effort_' + selectId) || ''; } catch (_) {}
  const hasPrev = prev && efforts.some((e) => e.id === prev);
  const hasSaved = savedEffort && efforts.some((e) => e.id === savedEffort);
  const hasDef = entry.defaultEffort !== undefined && entry.defaultEffort !== null && efforts.some((e) => e.id === entry.defaultEffort);
  effSel.value = hasPrev ? prev : (hasSaved ? savedEffort : (hasDef ? entry.defaultEffort : efforts[0].id));
  effSel.style.display = '';
}

function resolveSelectedModel(selectId) {
  const sel = document.getElementById(selectId);
  const effSel = document.getElementById(EFFORT_SELECT[selectId]);
  if (!sel) return '';
  const entry = (MODEL_CATALOG[selectId] || []).find((e) => e.id === sel.value);
  const efforts = Array.isArray(entry?.efforts) ? entry.efforts : [];
  if (effSel && efforts.length) {
    const ef = efforts.find((e) => e.id === effSel.value);
    if (ef?.modelId) return ef.modelId;
    if (effSel.value) return sel.value + '@' + effSel.value;
  }
  return sel.value;
}

function describeWakeupFeedback(items) {
  const statusMap = {
    idle_waking: '空闲唤醒',
    busy_queued: '忙碌排队',
    isolated_blocked: '隔离阻塞',
    offline_retrying: '离线重试',
    throttled: '限流',
    silent_skipped: '静默'
  };
  return (Array.isArray(items) ? items : []).map((f) => {
    const label = role(f && f.agent).label || (f && f.agent) || '';
    const st = f && f.status;
    let extra = '';
    if (st === 'busy_queued' && f.waitingCount) extra = '（待处理 ' + f.waitingCount + '）';
    else if (st === 'isolated_blocked') extra = '（' + (f.reason || '会话隔离') + '，等待 ' + (f.waitingCount ?? 0) + '）';
    else if ((st === 'offline_retrying' || st === 'throttled') && f.reason) extra = '（' + f.reason + '）';
    return label + '：' + (statusMap[st] || st || '已入队') + extra;
  });
}

async function recoverIsolatedSession(binding) {
  const r = await api('/api/sessions/recover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: currentRoom, agent: binding.agent, expectedVersion: binding.binding_version, mode: 'manual' })
  });
  if (!r || !r.ok) return toast('恢复会话失败：' + (r && r.error ? r.error : '未知错误'), 'err');
  toast('已恢复 ' + (role(binding.agent).label || binding.agent) + ' 原会话');
  lastEtag = '';
  refresh();
}

async function startNewSessionForIsolated(binding) {
  const r = await api('/api/sessions/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: currentRoom, agent: binding.agent })
  });
  if (!r || !r.ok) return toast('新建会话失败：' + (r && r.error ? r.error : '未知错误'), 'err');
  toast('已为 ' + (role(binding.agent).label || binding.agent) + ' 新建会话');
  lastEtag = '';
  refresh();
}

function renderIsolationBanner(bindings) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const wrap = document.querySelector('.feed-wrap');
  if (!wrap || typeof wrap.insertBefore !== 'function') return;
  const list = Array.isArray(bindings) ? bindings.filter((b) => b && b.session_state === 'isolated') : [];
  let banner = document.getElementById('abIsolatedBanner');
  if (!list.length) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'abIsolatedBanner';
    banner.setAttribute('role', 'status');
    banner.style.cssText = 'flex:0 0 auto;margin:8px 12px;padding:8px 12px;border:1px solid #d97706;border-radius:10px;background:#fff7ed;color:#7c2d12;font-size:12px;display:flex;flex-direction:column;gap:6px;';
    wrap.insertBefore(banner, wrap.firstChild);
  }
  banner.textContent = '';
  const title = document.createElement('div');
  title.style.fontWeight = '600';
  title.textContent = '隔离态会话需要恢复或新建';
  banner.appendChild(title);
  for (const b of list) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
    const info = document.createElement('span');
    info.textContent = (role(b.agent).label || b.agent) + ' · 原因：' + (b.isolated_reason || '未知') + ' · 等待任务：' + (b.waitingCount ?? 0);
    row.appendChild(info);
    const recoverBtn = document.createElement('button');
    recoverBtn.type = 'button';
    recoverBtn.className = 'r-act';
    recoverBtn.textContent = '恢复原会话';
    recoverBtn.onclick = () => recoverIsolatedSession(b);
    row.appendChild(recoverBtn);
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'r-act';
    newBtn.textContent = '新建会话';
    newBtn.onclick = () => startNewSessionForIsolated(b);
    row.appendChild(newBtn);
    banner.appendChild(row);
  }
}

async function sendMsg() {
  const el = $('msgInput');
  const text = String(el.value || '').trim();
  if (!text && pendingAttachments.length === 0) return;
  const attachmentText = serializeAttachments(pendingAttachments);
  const content = text && attachmentText ? text + '\n' + attachmentText : (text || attachmentText);
  if (window.AGENT_ROOM_EXT) window.AGENT_ROOM_EXT.emit('beforeSend', { roomId: currentRoom, content });
  el.value = '';
  closeAt();
  const sentAttachments = pendingAttachments.slice();
  pendingAttachments = [];
  renderAttachmentBar();
  const r = await api('/api/post', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      roomId: currentRoom,
      content,
      models: {
        antigravity: resolveSelectedModel('agyModel'),
        codex: resolveSelectedModel('codexModel'),
        dsh: resolveSelectedModel('dshModel')
      }
    })
  });
  if (!r.ok) {
    el.value = text;
    pendingAttachments = sentAttachments;
    renderAttachmentBar();
    return toast('发送失败：' + (r.error || '未知错误') + '（输入已恢复）', 'err');
  }
  forceScrollBottom = true;
  const feedback = Array.isArray(r.wakeupFeedback) ? r.wakeupFeedback : [];
  const notableFeedback = feedback.filter((f) => f && f.status && f.status !== 'idle_waking');
  if (notableFeedback.length) {
    toast(describeWakeupFeedback(notableFeedback).join('；'));
  }
  if (mascotRig && typeof mascotRig.notify === 'function') mascotRig.notify('send');
  if (window.AGENT_ROOM_EXT) window.AGENT_ROOM_EXT.emit('afterSend', { roomId: currentRoom, content, response: r });
  lastEtag = '';
  refresh();
}

function populateModelSelect(selectId, entries) {
  const sel = document.getElementById(selectId);
  if (!sel || !entries.length) return;
  MODEL_CATALOG[selectId] = entries;
  let saved = '';
  try { saved = localStorage.getItem('ab_model_' + selectId) || ''; } catch (_) {}
  const prev = sel.value;
  sel.innerHTML = '';
  for (const entry of entries) {
    const option = document.createElement('option');
    option.value = entry.id;
    option.textContent = entry.label || entry.id;
    sel.appendChild(option);
  }
  const defEntry = entries.find((e) => e.isDefault);
  sel.value = (saved && entries.some((e) => e.id === saved)) ? saved
    : (defEntry ? defEntry.id : (prev && entries.some((e) => e.id === prev) ? prev : entries[0].id));
  syncEffortSelect(selectId);
}

for (const sid of ['agyModel', 'codexModel', 'dshModel']) {
  const el = $(sid);
  if (el) el.onchange = () => {
    try { localStorage.setItem('ab_model_' + sid, el.value); } catch (_) {}
    syncEffortSelect(sid);
  };
  const effEl = $(EFFORT_SELECT[sid]);
  if (effEl) effEl.onchange = () => {
    try { localStorage.setItem('ab_effort_' + sid, effEl.value); } catch (_) {}
  };
}

async function loadDshModels() {
  if (MOCK_MODE) return;
  try {
    const data = await api('/api/dsh-models');
    if (data?.ok && Array.isArray(data.models)) {
      const entries = data.models.filter((e) => e && typeof e.id === 'string' && e.id).map((e) => {
        const base = e.label || e.model || e.id;
        const prov = e.provider || (e.id.includes('/') ? e.id.split('/')[0] : '');
        const label = prov && !base.startsWith('[' + prov + ']') ? '[' + prov + '] ' + base : base;
        const rawEfforts = Array.isArray(e.efforts) ? e.efforts : [];
        const efforts = rawEfforts.length ? (rawEfforts[0]?.id === '' ? rawEfforts : [{ id: '', label: '默认' }, ...rawEfforts]) : [];
        return { ...e, label, efforts };
      });
      populateModelSelect('dshModel', entries);
    }
  } catch (_) {}
}

async function loadAgyModels() {
  if (MOCK_MODE) return;
  try {
    const data = await api('/api/antigravity-models');
    if (data?.ok && Array.isArray(data.models)) {
      populateModelSelect('agyModel', data.models.filter((e) => e && typeof e.id === 'string' && e.id));
    }
  } catch (_) {}
}

async function loadCodexModels() {
  if (MOCK_MODE) return;
  try {
    const data = await api('/api/codex-models');
    if (data?.ok && Array.isArray(data.models)) {
      populateModelSelect('codexModel', data.models.filter((e) => e && typeof e.id === 'string' && e.id));
    }
  } catch (_) {}
}

/* ---------------- Floating Pixel Mascot Rig (dual-mascot-rig.js) ---------------- */
let mascotRig = null;
const AGENT_TO_CAMP = {
  muse: 'claude',
  antigravity: 'gemini',
  codex: 'gpt',
  dsh: 'deepseek'
};

function initMascotRig() {
  const stage = $('petStage');
  const rigApi = window.__agDualMascotRig;
  if (!stage || !rigApi || typeof rigApi.mountDualMascotStage !== 'function') return;
  if (mascotRig && typeof mascotRig.dispose === 'function') mascotRig.dispose();
  mascotRig = rigApi.mountDualMascotStage(stage, {
    mascot: 'quad',
    camp: 'gemini',
    streaming: false,
    reducedMotion: false
  });
  window.AGENT_ROOM_PETS = {
    containerId: 'petStage',
    getRig: () => mascotRig
  };
}

function renderPets(activeAgents) {
  if (!mascotRig) initMascotRig();
  if (!mascotRig) return;
  const list = Array.isArray(activeAgents) ? activeAgents : [];
  const primary = list[0];
  mascotRig.setState({
    streaming: list.length > 0,
    camp: primary && AGENT_TO_CAMP[primary] ? AGENT_TO_CAMP[primary] : 'gemini'
  });
}

/* ---------------- Realtime SSE (chat main area; 2s polling stays as fallback) ---------------- */
const REALTIME_EVENT_TYPES = ['message.created', 'task.changed', 'session.state_changed', 'room.status_changed'];
const REALTIME_EXTRA_EVENT_TYPES = ['campaign.changed'];
let realtimeConnected = false, realtimeConnecting = false, realtimeRetryTimer = null, realtimeFailureCount = 0;
let realtimeRefreshTimer = null, realtimeLastEventId = '', realtimeAbortController = null, realtimeLifecycleBound = false;

function disconnectRealtimeEvents() {
  realtimeConnected = false;
  realtimeConnecting = false;
  if (realtimeRetryTimer) { clearTimeout(realtimeRetryTimer); realtimeRetryTimer = null; }
  if (realtimeAbortController) {
    try { realtimeAbortController.abort(); } catch (_) {}
    realtimeAbortController = null;
  }
}
function bindRealtimeLifecycle() {
  if (realtimeLifecycleBound) return;
  realtimeLifecycleBound = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', disconnectRealtimeEvents);
    window.addEventListener('beforeunload', disconnectRealtimeEvents);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        disconnectRealtimeEvents();
      } else {
        startRealtimeEvents();
        refresh();
      }
    });
  }
}

function realtimeRefreshSoon() {
  if (realtimeRefreshTimer) return;
  realtimeRefreshTimer = setTimeout(() => { realtimeRefreshTimer = null; refresh(); }, 250);
  if (realtimeRefreshTimer && typeof realtimeRefreshTimer.unref === 'function') realtimeRefreshTimer.unref();
}
function handleRealtimeFrame(frame) {
  let eventType = '', eventId = '', data = '';
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('id:')) eventId = line.slice(3).trim();
    else if (line.startsWith('event:')) eventType = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (eventId) realtimeLastEventId = eventId;
  if (!eventType && data) { try { eventType = JSON.parse(data).type || ''; } catch (_) {} }
  if (eventType === 'campaign.changed') { try { Promise.resolve(refreshCollabOverview()).catch(() => {}); } catch (_) {} }
  if (REALTIME_EXTRA_EVENT_TYPES.includes(eventType)) realtimeRefreshSoon();
  if (REALTIME_EVENT_TYPES.includes(eventType)) realtimeRefreshSoon();
}
function scheduleRealtimeReconnect() {
  realtimeConnected = false;
  realtimeConnecting = false;
  realtimeAbortController = null;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (realtimeRetryTimer) return;
  const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(realtimeFailureCount, 4)));
  realtimeFailureCount += 1;
  realtimeRetryTimer = setTimeout(() => { realtimeRetryTimer = null; connectRealtimeEvents(); }, delay);
  if (realtimeRetryTimer && typeof realtimeRetryTimer.unref === 'function') realtimeRetryTimer.unref();
}
async function connectRealtimeEvents() {
  if (realtimeConnected || realtimeConnecting || MOCK_MODE) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (typeof fetch !== 'function' || typeof TextDecoder !== 'function') return;
  realtimeConnecting = true;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  realtimeAbortController = controller;
  const headers = { Accept: 'text/event-stream' };
  if (boardAuthToken) headers.Authorization = 'Bearer ' + boardAuthToken;
  if (realtimeLastEventId) headers['Last-Event-ID'] = realtimeLastEventId;
  let response;
  try {
    const fetchOpts = { headers, cache: 'no-store' };
    if (controller) fetchOpts.signal = controller.signal;
    response = await fetch('/api/events?types=' + encodeURIComponent(REALTIME_EVENT_TYPES.concat(REALTIME_EXTRA_EVENT_TYPES).join(',')), fetchOpts);
  } catch (_) {
    if (controller && controller.signal.aborted) { realtimeConnecting = false; return; }
    scheduleRealtimeReconnect();
    return;
  }
  if (controller && controller.signal.aborted) { realtimeConnecting = false; return; }
  if (response && response.status === 400) realtimeLastEventId = '';
  if (!response || !response.ok || !response.body || typeof response.body.getReader !== 'function') { scheduleRealtimeReconnect(); return; }
  realtimeConnecting = false;
  realtimeConnected = true;
  realtimeFailureCount = 0;
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let split;
      while ((split = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        handleRealtimeFrame(frame);
      }
    }
  } catch (_) {
    if (controller && controller.signal.aborted) { realtimeConnected = false; return; }
  }
  scheduleRealtimeReconnect();
}
function startRealtimeEvents() {
  bindRealtimeLifecycle();
  if (MOCK_MODE || typeof fetch !== 'function' || typeof TextDecoder !== 'function') return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (!boardAuthToken || realtimeConnected || realtimeConnecting || realtimeRetryTimer) return;
  connectRealtimeEvents();
}

function bindFeedHover() {
  if (feedHoverBound) return;
  const feed = $('msgList');
  if (!feed || typeof feed.addEventListener !== 'function') return;
  feed.addEventListener('mouseenter', () => { feedHovered = true; });
  feed.addEventListener('mouseleave', () => { feedHovered = false; });
  feedHoverBound = true;
}

/* ---------------- State Polling & Render ---------------- */
async function refresh() {
  try {
    const stateQuery = [];
    if (currentRoom) stateQuery.push('roomId=' + encodeURIComponent(currentRoom));
    if (BOARD_SESSION_ID) stateQuery.push('sessionId=' + encodeURIComponent(BOARD_SESSION_ID));
    const statePath = '/api/state' + (stateQuery.length ? '?' + stateQuery.join('&') : '');
    let d;
    if (MOCK_MODE) {
      d = await mockApi(statePath);
    } else {
      const canUseEtag = Boolean(lastEtag && lastRooms.length);
      let res = await fetch(statePath, {
        cache: 'no-store',
        headers: canUseEtag ? { 'If-None-Match': lastEtag } : {}
      });
      if (res.status === 304) {
        if (lastRooms.length) {
          $('sbClock').textContent = new Date().toTimeString().slice(0, 8);
          return;
        }
        lastEtag = '';
        res = await fetch(statePath + (statePath.includes('?') ? '&' : '?') + '_t=' + Date.now(), { cache: 'no-store' });
      }
      const etag = res.headers.get('etag');
      if (etag) lastEtag = etag;
      d = await res.json();
    }
    if (!d.ok) return;

    lastRooms = d.rooms || [];
    if (typeof d.roomId === 'string' && d.roomId && d.roomId !== currentRoom) {
      currentRoom = d.roomId;
      lastEtag = '';
      updateUrl();
    }
    if (!lastRooms.some((r) => r.room_id === currentRoom) && lastRooms.length) {
      const fallbackRoom = lastRooms.find((r) => r.status !== 'archived') || lastRooms[0];
      currentRoom = fallbackRoom.room_id;
      lastEtag = '';
      updateUrl();
    }

    const cur = lastRooms.find((r) => r.room_id === currentRoom);
    syncSeenRooms(lastRooms, { persist: false });
    const paused = cur?.status === 'paused';
    document.body.classList.toggle('paused', paused);
    const stopBtn = $('stopBtn');
    if (stopBtn) stopBtn.classList.toggle('paused', paused);
    const stopLabel = $('stopLabel');
    if (stopLabel) stopLabel.textContent = paused ? 'RESUME' : 'STOP ALL';
    if (!editing) { renderRooms(lastRooms); renderHeader(cur); }
    renderIsolationBanner(d.bindings || d.roomBindings || []);

    const msgs = (d.messages || []).filter((m) => !['dispatch', 'queue', 'steer'].includes(m.msg_type));
    lastFeedMessages = msgs;
    const feed = $('msgList');
    bindFeedHover();
    const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
    const msgSig = currentRoom + '|' + msgs.length + '|' + (lastMsg
      ? [lastMsg.msg_id ?? lastMsg.id ?? '', lastMsg.created_at ?? '', String(lastMsg.content || '').length, lastMsg.msg_type || ''].join(':')
      : '');
    if (currentRoom === lastRenderedRoomId && msgSig === lastRenderedMsgSig) {
      if (forceScrollBottom) {
        feed.scrollTop = feed.scrollHeight;
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { feed.scrollTop = feed.scrollHeight; });
        forceScrollBottom = false;
      }
    } else {
      const prevScrollTop = feed.scrollTop;
      const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
      feed.innerHTML = msgs.map((m, msgIdx) => {
        const r = role(m.sender);
        return '<div class="msg ' + r.cls + (m.sender === 'keith' ? ' keith' : '') + '" data-msg-idx="' + msgIdx + '">' +
          '<div class="mav">' + av(m.sender) + '</div>' +
          '<div class="mc">' +
            '<div class="mmeta"><span class="mname">' + esc(r.label) + '</span><span class="mtime">' + new Date(m.created_at).toTimeString().slice(0, 8) + '</span></div>' +
            '<div class="mbody">' + fmtBody(m.content) + '</div>' +
          '</div></div>';
      }).join('') || '<div class="empty-feed">暂无消息，点击上方 @ 选人开始对话</div>';
      lastRenderedRoomId = currentRoom;
      lastRenderedMsgSig = msgSig;
      if (forceScrollBottom) {
        feed.scrollTop = feed.scrollHeight;
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { feed.scrollTop = feed.scrollHeight; });
        forceScrollBottom = false;
      } else if (atBottom && !feedHovered) {
        feed.scrollTop = feed.scrollHeight;
      } else {
        feed.scrollTop = prevScrollTop;
      }
    }

    const tasks = d.tasks || [];
    const tc = $('taskCount');
    if (tc) tc.textContent = String(tasks.length);
    const tbc = $('taskBtnCnt');
    if (tbc) tbc.textContent = String(tasks.length);
    const groups = [
      { l: 'RUNNING', c: 'var(--a)', it: tasks.filter((t) => ['claimed', 'delivered', 'accepted', 'running'].includes(t.exec_status)) },
      { l: 'QUEUED', c: 'var(--ink2)', it: tasks.filter((t) => t.exec_status === 'queued') },
      { l: 'ATTENTION', c: 'var(--warn)', it: tasks.filter((t) => ['cancel_requested', 'recovering', 'unknown', 'failed'].includes(t.exec_status)) },
      { l: 'COMPLETED', c: 'var(--ok)', it: tasks.filter((t) => ['completed', 'cancelled'].includes(t.exec_status)).slice(0, 15) }
    ];
    $('taskList').innerHTML = groups.filter((g) => g.it.length).map((g) =>
      '<div class="tgroup"><div class="tghead"><span style="color:' + g.c + '">' + g.l + '</span><span>' + g.it.length + '</span></div>' +
      g.it.map((t) =>
        '<div class="tcard' + (g.l === 'ATTENTION' ? ' warn' : g.l === 'COMPLETED' ? ' done' : '') + '">' +
        '<div class="ttop"><span style="color:' + g.c + '">' + esc(t.exec_status) + ' · ' + esc(role(t.target_agent).label) + '</span><span>' + esc(t.model || '-') + '</span></div>' +
        '<div class="tprompt">' + esc(t.prompt) + '</div>' +
        (t.last_error ? '<div class="terr">' + esc(t.last_error) + '</div>' : '') +
        '</div>'
      ).join('') + '</div>'
    ).join('') || '<div class="empty-tasks">NO ACTIVE TASKS</div>';

    const rosterEl = $('rosterStack');
    if (rosterEl) rosterEl.innerHTML = ['keith', 'muse', 'antigravity', 'codex', 'dsh'].map((k) =>
      '<div class="rav" title="' + esc(role(k).label) + '">' + av(k) + '</div>'
    ).join('');

    $('sbStatus').textContent = paused ? 'PAUSED' : (MOCK_MODE ? 'MOCK PREVIEW' : 'BROKER READY');
    const activeTasks = groups[0].it;
    const sbRun = $('sbRunning');
    if (activeTasks.length) {
      const names = [];
      for (const t of activeTasks) {
        const label = role(t.target_agent).label;
        if (!names.includes(label)) names.push(label);
      }
      $('sbRunningText').textContent = activeTasks.length + ' RUNNING · ' + names.join(' / ');
      sbRun.classList.add('on');
    } else {
      sbRun.classList.remove('on');
      $('sbRunningText').textContent = '';
    }
    renderPets(activeTasks.map((t) => t.target_agent));

    $('sbPid').textContent = 'PID ' + d.pid;
    $('sbMsgs').textContent = msgs.length + ' MSGS';
    $('sbClock').textContent = new Date().toTimeString().slice(0, 8);
    if (window.AGENT_ROOM_EXT) window.AGENT_ROOM_EXT.emit('state', d);
    startRealtimeEvents();
  } catch {}
}

/* ---------------- Bindings & Bootstrap ---------------- */
renderMentionBar();

$('newTopicInput').onkeydown = (e) => {
  if (e.key === 'Enter') { e.preventDefault(); submitNewRoom(); }
  else if (e.key === 'Escape') cancelNewTopic();
};

$('msgInput').onkeydown = (e) => {
  if (atOpen) {
    const mentionCount = getMentionOptions().length;
    if (e.key === 'ArrowDown') { e.preventDefault(); atIdx = (atIdx + 1) % mentionCount; return renderAt(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); atIdx = (atIdx + mentionCount - 1) % mentionCount; return renderAt(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return pickAt(atIdx); }
    if (e.key === 'Escape') { e.preventDefault(); return closeAt(); }
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); sendMsg(); }
};

$('msgInput').oninput = (e) => {
  if (mascotRig && typeof mascotRig.onUserType === 'function') mascotRig.onUserType(e.target.value);
  if (/(^|\s)@[^\s@]*$/.test(e.target.value.slice(0, e.target.selectionStart ?? 0))) {
    atOpen = true;
    atIdx = 0;
    renderAt();
    $('atMenu').classList.add('open');
  } else {
    closeAt();
  }
};

/* 600ms long-press STOP ALL / RESUME (pointer events + mouse compatible) */
(() => {
  const b = $('stopBtn');
  if (!b) return;
  let t = null;
  const go = (e) => {
    if (e && e.button !== undefined && e.button !== 0) return;
    clearTimeout(t);
    b.classList.add('holding');
    t = setTimeout(async () => {
      b.classList.remove('holding');
      let r;
      if (document.body.classList.contains('paused')) {
        r = await api('/api/rooms/' + encodeURIComponent(currentRoom) + '/resume', { method: 'POST' });
      } else {
        r = await api('/api/rooms/' + encodeURIComponent(currentRoom) + '/pause', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'manual_stop' })
        });
      }
      if (!r || !r.ok) return toast('操作失败：' + (r && r.error ? r.error : '未知错误'), 'err');
      toast(document.body.classList.contains('paused') ? '已恢复房间自动唤醒' : '已发送紧急停止指令', document.body.classList.contains('paused') ? undefined : 'err');
      lastEtag = '';
      refresh();
    }, 600);
  };
  const stop = () => { clearTimeout(t); t = null; b.classList.remove('holding'); };
  b.addEventListener('pointerdown', go);
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointerleave', stop);
  b.addEventListener('pointercancel', stop);
})();

/* Built-in model constants preserved verbatim from original snapshot */
const AGY_MODELS = [{"id":"gemini-4-neon","label":"Gemini Neon","defaultEffort":"high","efforts":[{"id":"low","label":"Low","modelId":"gemini-4-neon-low"},{"id":"medium","label":"Medium","modelId":"gemini-4-neon-medium"},{"id":"high","label":"High","modelId":"gemini-4-neon-high"},{"id":"xhigh","label":"Extra","modelId":"gemini-4-neon-xhigh"}]},{"id":"gemini-4-carbon","label":"Gemini Carbon","defaultEffort":"high","efforts":[{"id":"low","label":"Low","modelId":"gemini-4-carbon-low"},{"id":"medium","label":"Medium","modelId":"gemini-4-carbon-medium"},{"id":"high","label":"High","modelId":"gemini-4-carbon-high"}]},{"id":"gemini-helium","label":"Gemini Helium","defaultEffort":"high","efforts":[{"id":"low","label":"Low","modelId":"gemini-helium-low"},{"id":"medium","label":"Medium","modelId":"gemini-helium-medium"},{"id":"high","label":"High","modelId":"gemini-helium-high"}]},{"id":"gemini-helium-tiered","label":"Gemini Helium Tiered","defaultEffort":"high","efforts":[{"id":"high","label":"High","modelId":"gemini-helium-tiered-high"}]},{"id":"gemini-4-hydrogen","label":"Gemini Hydrogen","defaultEffort":"high","efforts":[{"id":"low","label":"Low","modelId":"gemini-4-hydrogen-low"},{"id":"medium","label":"Medium","modelId":"gemini-4-hydrogen-medium"},{"id":"high","label":"High","modelId":"gemini-4-hydrogen-high"},{"id":"xhigh","label":"Extra","modelId":"gemini-4-hydrogen-xhigh"}]},{"id":"gemini-4-hydrogen-tiered","label":"Gemini Hydrogen Tiered","defaultEffort":"high","efforts":[{"id":"high","label":"High","modelId":"gemini-4-hydrogen-tiered-high"},{"id":"xhigh","label":"Extra","modelId":"gemini-4-hydrogen-tiered-xhigh"}]},{"id":"claude-opus-5-5","label":"Claude Opus 5.5","defaultEffort":"high","efforts":[{"id":"low","label":"Low","modelId":"claude-opus-5-5-low"},{"id":"medium","label":"Medium","modelId":"claude-opus-5-5-medium"},{"id":"high","label":"High","modelId":"claude-opus-5-5-high"}]},{"id":"claude-sonnet-5-5","label":"Claude Sonnet 5.5","defaultEffort":"high","efforts":[{"id":"low","label":"Low","modelId":"claude-sonnet-5-5-low"},{"id":"medium","label":"Medium","modelId":"claude-sonnet-5-5-medium"},{"id":"high","label":"High","modelId":"claude-sonnet-5-5-high"}]},{"id":"gemini-3.8-flash-tiered","label":"Gemini 3.8 Flash Tiered","defaultEffort":null,"efforts":[]},{"id":"gemini-3.5-flash-lite","label":"Gemini 3.5 Flash Lite","defaultEffort":null,"efforts":[]}];
const CODEX_EFFORTS = [{"id":"low","label":"low"},{"id":"medium","label":"medium"},{"id":"high","label":"high"},{"id":"xhigh","label":"xhigh"}];
const CODEX_MODELS = ['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-sol','gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-6','gpt-5.6-terra','gpt-5.6-sol','gpt-5.6-luna','gpt-5.6','gpt-5.5','gpt-5.4','gpt-reserve'].map((id)=>({id,label:id,defaultEffort:'low',efforts:CODEX_EFFORTS}));
const DSH_MODELS = [{id:'nth/deepseek-v4.1-flash',label:'[nth] DeepSeek V4.1 Flash',efforts:[]},{id:'nth/deepseek-v4-pro',label:'[nth] DeepSeek V4 Pro',efforts:[]},{id:'cscxigua/deepseek-v4.1-flash-eco',label:'[cscxigua] DeepSeek V4.1 Flash Eco',efforts:[]}];

populateModelSelect('agyModel', AGY_MODELS);
populateModelSelect('codexModel', CODEX_MODELS);
populateModelSelect('dshModel', DSH_MODELS);

renderPets([]);
initPanes();

/* ---------------- Frontend Extension API (ISSUE-006) ---------------- */
const EXT = (() => {
  const themes = new Map();
  const composerActions = new Map();
  const panels = new Map();
  const listeners = new Map();
  let currentThemeId = 'pixel';
  const appliedTokenKeys = new Set();
  let activePanelId = null;
  let mountedPanelId = null;

  const getSlot = (name) => {
    const ids = {
      petStage: 'petStage',
      composerActions: 'composerActions',
      headerRight: 'extPanelBtns',
      panelHost: 'extPanelHost'
    };
    return ids[name] ? $(ids[name]) : null;
  };

  const emit = (event, payload) => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch {}
    }
  };

  const on = (event, fn) => {
    if (typeof event !== 'string' || !event || typeof fn !== 'function') return () => {};
    let set = listeners.get(event);
    if (!set) { set = new Set(); listeners.set(event, set); }
    set.add(fn);
    return () => { set.delete(fn); };
  };

  const registerTheme = (id, cfg = {}) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid theme id');
    const entry = {
      id: id.trim(),
      label: cfg.label || id.trim(),
      tokens: cfg.tokens && typeof cfg.tokens === 'object' ? { ...cfg.tokens } : {},
      mascotTheme: cfg.mascotTheme || 'light'
    };
    themes.set(entry.id, entry);
    return entry;
  };

  const applyTheme = (id, opts = {}) => {
    const entry = themes.get(id);
    if (!entry) return false;
    currentThemeId = entry.id;
    const root = document.documentElement;
    if (root) {
      if (typeof root.setAttribute === 'function') root.setAttribute('data-theme', entry.id);
      if (root.style && typeof root.style.setProperty === 'function') {
        if (opts.resetTokens && typeof root.style.removeProperty === 'function') {
          for (const k of appliedTokenKeys) { try { root.style.removeProperty(k); } catch {} }
          appliedTokenKeys.clear();
        }
        for (const [k, v] of Object.entries(entry.tokens)) {
          root.style.setProperty(k, v);
          appliedTokenKeys.add(k);
        }
      }
    }
    if (opts.persist) {
      try { localStorage.setItem('ab_theme', entry.id); } catch {}
    }
    emit('themeChange', { id: entry.id, theme: entry });
    return true;
  };

  const buildComposerCtx = () => {
    const el = $('msgInput');
    const getSelection = () => {
      const val = el ? String(el.value ?? '') : '';
      const start = el && typeof el.selectionStart === 'number' ? el.selectionStart : val.length;
      const end = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
      return { start, end, text: val.slice(start, end) };
    };
    const setCaret = (pos) => {
      if (!el) return;
      el.selectionStart = el.selectionEnd = pos;
      if (typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(pos, pos); } catch {}
      }
    };
    const syncAfterEdit = () => {
      if (!el) return;
      if (typeof el.oninput === 'function') el.oninput({ target: el });
    };
    return {
      input: el,
      getValue: () => (el ? String(el.value ?? '') : ''),
      setValue: (next, caretPos) => {
        if (!el) return;
        el.value = String(next ?? '');
        setCaret(typeof caretPos === 'number' ? caretPos : el.value.length);
        syncAfterEdit();
      },
      getSelection,
      replaceSelection: (text) => {
        if (!el) return;
        const val = String(el.value ?? '');
        const { start, end } = getSelection();
        const ins = String(text ?? '');
        el.value = val.slice(0, start) + ins + val.slice(end);
        setCaret(start + ins.length);
        el.focus();
        syncAfterEdit();
      },
      toast,
      currentRoom: () => currentRoom
    };
  };

  const renderComposerActions = () => {
    const bar = getSlot('composerActions');
    if (!bar) return;
    const list = [...composerActions.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    bar.innerHTML = '';
    for (const act of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'cact-' + act.id;
      btn.className = 'cact-btn';
      btn.textContent = act.label;
      if (act.title) btn.title = act.title;
      btn.onclick = () => act.onClick(buildComposerCtx());
      bar.appendChild(btn);
    }
  };

  const registerComposerAction = (cfg = {}) => {
    if (typeof cfg.id !== 'string' || !cfg.id.trim() || typeof cfg.onClick !== 'function') {
      throw new Error('Invalid composer action');
    }
    const entry = {
      id: cfg.id.trim(),
      label: cfg.label || cfg.id.trim(),
      title: cfg.title || '',
      order: Number.isFinite(cfg.order) ? cfg.order : 50,
      onClick: cfg.onClick
    };
    composerActions.set(entry.id, entry);
    renderComposerActions();
    return entry;
  };

  const unregisterComposerAction = (id) => {
    const removed = composerActions.delete(id);
    if (removed) renderComposerActions();
    return removed;
  };

  const renderPanelButtons = () => {
    const host = getSlot('headerRight');
    if (!host) return;
    const list = [...panels.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    host.innerHTML = '';
    for (const p of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = p.buttonId || ('btnPanel-' + p.id);
      btn.className = 'btn' + (activePanelId === p.id ? ' on' : '');
      btn.textContent = p.label + (p.badge ? ' ' + p.badge : '');
      if (p.title) btn.title = p.title;
      btn.onclick = () => togglePanel(p.id);
      host.appendChild(btn);
    }
  };

  const closePanel = (opts = {}) => {
    if (!activePanelId) return false;
    const prev = panels.get(activePanelId);
    const host = getSlot('panelHost');
    activePanelId = null;
    document.body.classList.remove('ext-panel-open');
    if (host) host.hidden = true;
    if (prev && typeof prev.onHide === 'function') {
      try { prev.onHide(host); } catch {}
    }
    renderPanelButtons();
    if (!opts.silentUrl) updateUrl();
    return true;
  };

  const openPanel = (id) => {
    const next = panels.get(id);
    const host = getSlot('panelHost');
    if (!next || !host) return false;
    if (activePanelId && activePanelId !== id) {
      const old = panels.get(activePanelId);
      if (old && typeof old.onHide === 'function') {
        try { old.onHide(host); } catch {}
      }
    }
    if (mountedPanelId && mountedPanelId !== id) {
      const oldMounted = panels.get(mountedPanelId);
      if (oldMounted && typeof oldMounted.unmount === 'function') {
        try { oldMounted.unmount(host); } catch {}
      }
      host.innerHTML = '';
      mountedPanelId = null;
    }
    activePanelId = id;
    host.hidden = false;
    document.body.classList.add('ext-panel-open');
    if (mountedPanelId !== id) {
      if (typeof next.mount === 'function') next.mount(host);
      mountedPanelId = id;
    }
    if (typeof next.onShow === 'function') next.onShow(host);
    renderPanelButtons();
    updateUrl();
    return true;
  };

  const togglePanel = (id) => (activePanelId === id ? closePanel() : openPanel(id));

  const registerPanel = (cfg = {}) => {
    if (typeof cfg.id !== 'string' || !cfg.id.trim()) throw new Error('Invalid panel id');
    const entry = {
      id: cfg.id.trim(),
      label: cfg.label || cfg.id.trim(),
      title: cfg.title || '',
      badge: cfg.badge || '',
      buttonId: cfg.buttonId || ('btnPanel-' + cfg.id.trim()),
      order: Number.isFinite(cfg.order) ? cfg.order : 50,
      mount: cfg.mount,
      unmount: cfg.unmount,
      onShow: cfg.onShow,
      onHide: cfg.onHide,
      onState: cfg.onState
    };
    panels.set(entry.id, entry);
    renderPanelButtons();
    return entry;
  };

  on('state', (d) => {
    if (!activePanelId) return;
    const p = panels.get(activePanelId);
    if (p && typeof p.onState === 'function') {
      try { p.onState(d); } catch {}
    }
  });

  return {
    version: '1.0.0',
    registerTheme,
    applyTheme,
    getThemes: () => [...themes.values()],
    getCurrentTheme: () => currentThemeId,
    registerComposerAction,
    unregisterComposerAction,
    getComposerActions: () => [...composerActions.values()],
    registerPanel,
    openPanel,
    closePanel,
    togglePanel,
    getActivePanel: () => activePanelId,
    on,
    emit,
    getSlot,
    getActorProfile,
    getActorLabel,
    getActorAvatar,
    getOwnerId,
    getOwnerLabel,
    isOwnerActor,
    getMentionOptions,
    saveCustomProfiles,
    resetCustomProfiles,
    getCustomProfiles
  };
})();

window.AGENT_ROOM_EXT = EXT;

EXT.registerTheme('pixel', {
  label: '像素复古（默认）',
  mascotTheme: 'light',
  tokens: {}
});
EXT.registerTheme('retro-warm', {
  label: '像素复古（兼容别名）',
  mascotTheme: 'light',
  tokens: {}
});
EXT.registerTheme('modern-light', {
  label: '现代浅色',
  mascotTheme: 'light',
  tokens: {}
});
EXT.registerTheme('dark-ops', {
  label: '深色运维',
  mascotTheme: 'dark',
  tokens: {}
});
EXT.registerTheme('chat-y2k', {
  label: 'ChatY2K（Win98）',
  mascotTheme: 'light',
  tokens: {}
});

/* ---------------- Composer Clipboard Actions (ISSUE-005) ---------------- */
function getClipboardApi() {
  const nav = typeof navigator !== 'undefined' ? navigator : window.navigator;
  return nav && nav.clipboard ? nav.clipboard : null;
}

async function writeClipboardText(text, fallbackCmd) {
  const value = String(text ?? '');
  if (!value) return false;
  const clip = getClipboardApi();
  if (clip && typeof clip.writeText === 'function') {
    try {
      await clip.writeText(value);
      return true;
    } catch (_) {}
  }
  // 浏览器/WebView 剪贴板写入被拒时，回退到 Broker 宿主机剪贴板（PowerShell 5.1 STA）
  if (await writeHostClipboardFallback(value)) return true;
  if (typeof document.execCommand === 'function') {
    const ok = document.execCommand(fallbackCmd || 'copy');
    if (ok) return true;
  }
  throw new Error('Clipboard write unavailable');
}

async function writeHostClipboardFallback(text) {
  try {
    const r = await api('/api/clipboard/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: String(text ?? '') })
    });
    return !!(r && r.ok);
  } catch (_) {
    return false;
  }
}

/* ---------------- Composer Upload, Attachments & Context Menu ---------------- */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'function') {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('read failed'));
      fr.readAsDataURL(file);
      return;
    }
    if (file && typeof file.arrayBuffer === 'function') {
      file.arrayBuffer().then((buf) => {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        resolve('data:' + (file.type || 'application/octet-stream') + ';base64,' + btoa(bin));
      }).catch(reject);
      return;
    }
    reject(new Error('FileReader unavailable'));
  });
}

function serializeAttachments(list) {
  const lines = [];
  for (const att of Array.isArray(list) ? list : []) {
    if (!att || att.uploading) continue;
    const name = String(att.filename || 'file');
    if (att.isImage && att.url) lines.push('![' + name + '](' + att.url + ') (' + (att.filePath || att.url) + ')');
    else lines.push('[附件: ' + name + '] (' + (att.filePath || att.url || '') + ')');
  }
  return lines.join('\n');
}

function renderAttachmentBar() {
  const bar = $('attachmentBar');
  if (!bar) return;
  if (!pendingAttachments.length) {
    bar.innerHTML = '';
    bar.hidden = true;
    if (typeof bar.setAttribute === 'function') bar.setAttribute('hidden', '');
    return;
  }
  bar.hidden = false;
  if (typeof bar.removeAttribute === 'function') bar.removeAttribute('hidden');
  bar.innerHTML = '';
  for (const att of pendingAttachments) {
    const chip = document.createElement('span');
    chip.className = 'attach-chip' + (att.uploading ? ' uploading' : '');
    if (att.isImage && att.url) {
      const im = document.createElement('img');
      im.src = att.url;
      im.alt = att.filename || 'image';
      im.className = 'attach-thumb';
      chip.appendChild(im);
    }
    const name = document.createElement('span');
    name.className = 'attach-name';
    name.textContent = (att.filename || 'upload') + (att.uploading ? '（上传中…）' : '');
    chip.appendChild(name);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'attach-del';
    del.textContent = '×';
    del.title = '移除附件';
    if (typeof del.setAttribute === 'function') del.setAttribute('aria-label', '移除附件');
    del.onclick = (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (att.uploading) return;
      pendingAttachments = pendingAttachments.filter((a) => a !== att);
      renderAttachmentBar();
    };
    chip.appendChild(del);
    bar.appendChild(chip);
  }
}

async function uploadAttachment(file) {
  if (!file) return null;
  const localId = ++attachmentSeq;
  const filename = String(file.name || ('upload-' + localId));
  const temp = { id: localId, filename, uploading: true, url: '', filePath: '', isImage: false, mimeType: file.type || '', size: 0 };
  pendingAttachments.push(temp);
  renderAttachmentBar();
  try {
    const dataUrl = await fileToDataUrl(file);
    const r = await api('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, mimeType: file.type || '', dataBase64: dataUrl })
    });
    if (!r || !r.ok) throw new Error((r && (r.error || r.code)) || 'upload failed');
    temp.uploading = false;
    temp.id = r.id || temp.id;
    temp.url = r.url || '';
    temp.filePath = r.filePath || '';
    temp.isImage = !!r.isImage;
    temp.size = r.size || 0;
    temp.mimeType = r.mimeType || temp.mimeType;
    temp.filename = r.filename || filename;
    renderAttachmentBar();
    return temp;
  } catch (err) {
    pendingAttachments = pendingAttachments.filter((a) => a !== temp);
    renderAttachmentBar();
    toast('上传失败：' + (err && err.message ? err.message : '未知错误'), 'err');
    return null;
  }
}

function extractClipboardImageFiles(clipboardData) {
  const files = [];
  if (!clipboardData) return files;
  const items = clipboardData.items ? Array.from(clipboardData.items) : [];
  for (const item of items) {
    if (!item) continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if (type.indexOf('image/') !== 0) continue;
    if (typeof item.getAsFile === 'function') {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (!files.length && clipboardData.files) {
    for (const file of Array.from(clipboardData.files)) {
      if (file && typeof file.type === 'string' && file.type.indexOf('image/') === 0) files.push(file);
    }
  }
  return files;
}

function onComposerPaste(ev) {
  const imageFiles = extractClipboardImageFiles(ev && ev.clipboardData);
  if (!imageFiles.length) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  for (const file of imageFiles) uploadAttachment(file);
}

function onDocumentPaste(ev) {
  const input = $('msgInput');
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const target = ev && ev.target;
  if (input && (target === input || active === input)) return;
  if (active && active !== document.body) {
    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) return;
  }
  const imageFiles = extractClipboardImageFiles(ev && ev.clipboardData);
  if (!imageFiles.length) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  for (const file of imageFiles) uploadAttachment(file);
}

function makeClipboardFile(blob, filename, type) {
  try {
    if (typeof File === 'function') return new File([blob], filename, { type });
  } catch {}
  return {
    name: filename,
    type: type || (blob && blob.type) || 'image/png',
    size: blob && blob.size ? blob.size : 0,
    arrayBuffer: blob && typeof blob.arrayBuffer === 'function' ? () => blob.arrayBuffer() : undefined,
  };
}

function focusMsgInput() {
  const input = $('msgInput');
  if (input && typeof input.focus === 'function') input.focus();
}

let ctxInputSnapshot = null;
let feedSelectionSnapshot = '';

function captureInputSnapshot() {
  const input = $('msgInput');
  if (!input) return null;
  const val = String(input.value || '');
  const rawStart = Number.isInteger(input.selectionStart) ? input.selectionStart : val.length;
  const rawEnd = Number.isInteger(input.selectionEnd) ? input.selectionEnd : val.length;
  const start = Math.max(0, Math.min(rawStart, val.length));
  const end = Math.max(0, Math.min(rawEnd, val.length));
  return start <= end ? { start, end } : { start: end, end: start };
}

function insertTextIntoInput(text, snapshot) {
  const input = $('msgInput');
  if (!input) return;
  const val = String(input.value || '');
  const snap = snapshot && Number.isFinite(snapshot.start) && Number.isFinite(snapshot.end) ? snapshot : null;
  let start, end;
  if (snap) {
    start = Math.max(0, Math.min(Math.trunc(snap.start), val.length));
    end = Math.max(0, Math.min(Math.trunc(snap.end), val.length));
    if (end < start) { const t = start; start = end; end = t; }
  } else {
    start = Number.isInteger(input.selectionStart) ? Math.max(0, Math.min(input.selectionStart, val.length)) : val.length;
    end = Number.isInteger(input.selectionEnd) ? Math.max(start, Math.min(input.selectionEnd, val.length)) : val.length;
  }
  input.value = val.slice(0, start) + text + val.slice(end);
  const pos = start + text.length;
  if (typeof input.setSelectionRange === 'function') input.setSelectionRange(pos, pos);
  else { input.selectionStart = pos; input.selectionEnd = pos; }
  if (typeof input.focus === 'function') input.focus();
  if (typeof input.oninput === 'function') {
    try { input.oninput({ target: input }); } catch (_) {}
  } else if (typeof input.dispatchEvent === 'function' && typeof Event === 'function') {
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
  }
}

function selectAllInput() {
  const input = $('msgInput');
  if (!input) return;
  if (typeof input.focus === 'function') input.focus();
  if (typeof input.select === 'function') input.select();
  else { const len = String(input.value || '').length; input.selectionStart = 0; input.selectionEnd = len; }
}

async function copyInputSelection() {
  const input = $('msgInput');
  if (!input) return;
  const val = String(input.value || '');
  const start = Number.isInteger(input.selectionStart) ? input.selectionStart : 0;
  const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : 0;
  const sel = end > start ? val.slice(start, end) : '';
  const target = sel || val;
  if (!target) return toast('输入框为空，无可复制内容', 'err');
  try {
    await writeClipboardText(target, 'copy');
    toast('已复制');
  } catch {
    toast('复制失败：当前宿主未授予剪贴板权限，请使用 Ctrl+C', 'err');
  }
}

async function cutInputSelection() {
  const input = $('msgInput');
  if (!input) return;
  const val = String(input.value || '');
  const start = Number.isInteger(input.selectionStart) ? input.selectionStart : 0;
  const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : 0;
  const hasSel = end > start;
  const target = hasSel ? val.slice(start, end) : val;
  if (!target) return toast('输入框为空，无可剪切内容', 'err');
  try {
    await writeClipboardText(target, 'cut');
    if (hasSel) {
      input.value = val.slice(0, start) + val.slice(end);
      const pos = start;
      if (typeof input.setSelectionRange === 'function') input.setSelectionRange(pos, pos);
      else { input.selectionStart = pos; input.selectionEnd = pos; }
    } else {
      input.value = '';
      if (typeof input.setSelectionRange === 'function') input.setSelectionRange(0, 0);
      else { input.selectionStart = 0; input.selectionEnd = 0; }
    }
    toast('已剪切');
  } catch {
    toast('剪切失败：当前宿主未授予剪贴板权限，请使用 Ctrl+X', 'err');
  }
}

async function readHostClipboardFallback() {
  try {
    const r = await api('/api/clipboard/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (!r || !r.ok) return null;
    if (r.kind === 'image' && r.attachment) return { kind: 'image', attachment: r.attachment };
    if (r.kind === 'empty') return { kind: 'empty' };
    if (typeof r.text === 'string') return { kind: r.text ? 'text' : 'empty', text: r.text };
    return null;
  } catch (_) {
    return null;
  }
}

async function pasteIntoInputContext(snapshot) {
  const snap = snapshot || ctxInputSnapshot;
  const clip = getClipboardApi();
  if (clip && typeof clip.read === 'function') {
    try {
      let handledImage = false;
      const items = await clip.read();
      for (const item of (Array.isArray(items) ? items : [])) {
        const types = Array.from(item && item.types ? item.types : []);
        for (const type of types) {
          if (typeof type !== 'string' || type.indexOf('image/') !== 0) continue;
          if (typeof item.getType !== 'function') continue;
          const blob = await item.getType(type);
          if (!blob) continue;
          const ext = (type.split('/')[1] || 'png').split('+')[0].split(';')[0] || 'png';
          const file = makeClipboardFile(blob, 'pasted-' + Date.now() + '.' + ext, type);
          await uploadAttachment(file);
          handledImage = true;
        }
      }
      if (handledImage) { ctxInputSnapshot = null; toast('已粘贴图片'); return; }
    } catch {}
  }
  if (clip && typeof clip.readText === 'function') {
    try {
      const text = await clip.readText();
      if (text) { insertTextIntoInput(text, snap); ctxInputSnapshot = null; toast('已粘贴'); return; }
    } catch {}
  }
  // 浏览器/clipboard API 不可用、为空或抛错：无条件回退读取宿主机剪贴板（Broker 侧 PowerShell 5.1 STA，支持图片与文本）
  const hostClip = await readHostClipboardFallback();
  if (hostClip && hostClip.kind === 'image' && hostClip.attachment) {
    pendingAttachments.push({ ...hostClip.attachment, uploading: false });
    renderAttachmentBar();
    ctxInputSnapshot = null;
    toast('已粘贴图片');
    return;
  }
  if (hostClip && hostClip.kind === 'text' && hostClip.text) { insertTextIntoInput(hostClip.text, snap); ctxInputSnapshot = null; toast('已粘贴'); return; }
  if (hostClip && hostClip.kind === 'empty') return toast('剪贴板为空', 'err');
  focusMsgInput();
  toast('无法直接读取剪贴板，请点击输入框按 Ctrl+V 粘贴', 'err');
}

function resolveMessageTextFromEl(msgEl) {
  if (!msgEl) return '';
  let idxRaw = null;
  try {
    if (msgEl.dataset && msgEl.dataset.msgIdx != null) idxRaw = msgEl.dataset.msgIdx;
    else if (typeof msgEl.getAttribute === 'function') idxRaw = msgEl.getAttribute('data-msg-idx');
  } catch {}
  if (idxRaw != null && idxRaw !== '') {
    const idx = Number(idxRaw);
    if (Number.isInteger(idx) && idx >= 0 && lastFeedMessages[idx]) return String(lastFeedMessages[idx].content || '');
  }
  const body = typeof msgEl.querySelector === 'function' ? msgEl.querySelector('.mbody') : null;
  if (body && body.textContent) return String(body.textContent);
  return String(msgEl.textContent || '');
}

function showContextMenu(x, y, items) {
  const menu = $('boardContextMenu');
  if (!menu) return;
  const swallowMouseDown = (ev) => {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  };
  if (typeof menu.addEventListener === 'function') {
    if (!menu.__abCtxMenuMousedownBound) {
      menu.addEventListener('mousedown', swallowMouseDown);
      menu.__abCtxMenuMousedownBound = true;
    }
  } else {
    menu.onmousedown = swallowMouseDown;
  }
  menu.innerHTML = '';
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-item';
    btn.textContent = item.label;
    if (typeof btn.setAttribute === 'function') btn.setAttribute('role', 'menuitem');
    if (typeof btn.addEventListener === 'function') btn.addEventListener('mousedown', swallowMouseDown);
    else btn.onmousedown = swallowMouseDown;
    btn.onclick = async (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      closeContextMenu();
      try { await item.onClick(); } catch {}
    };
    menu.appendChild(btn);
  }
  const vw = Number(window.innerWidth) || 1280;
  const vh = Number(window.innerHeight) || 720;
  const left = Math.max(8, Math.min(Number(x) || 0, vw - 190));
  const top = Math.max(8, Math.min(Number(y) || 0, vh - (items.length * 36 + 16)));
  if (menu.style) { menu.style.left = left + 'px'; menu.style.top = top + 'px'; }
  menu.hidden = false;
  if (typeof menu.removeAttribute === 'function') menu.removeAttribute('hidden');
  if (typeof menu.setAttribute === 'function') menu.setAttribute('aria-hidden', 'false');
}

function closeContextMenu() {
  const menu = $('boardContextMenu');
  if (!menu) return;
  menu.hidden = true;
  menu.innerHTML = '';
  if (typeof menu.setAttribute === 'function') menu.setAttribute('hidden', '');
}

function getSelectedText() {
  try {
    if (typeof window.getSelection === 'function') return String(window.getSelection() || '');
    if (typeof document.getSelection === 'function') return String(document.getSelection() || '');
  } catch {}
  return '';
}

function onFeedContextMenu(ev) {
  if (!ev) return;
  ctxInputSnapshot = captureInputSnapshot();
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  const target = ev.target;
  let msgEl = target && typeof target.closest === 'function' ? target.closest('.msg') : null;
  if (!msgEl && target && ((target.dataset && target.dataset.msgIdx != null) || (typeof target.getAttribute === 'function' && target.getAttribute('data-msg-idx') != null))) msgEl = target;
  const currentSel = getSelectedText();
  const selText = currentSel.trim() ? currentSel : feedSelectionSnapshot;
  feedSelectionSnapshot = '';
  const items = [];
  if (selText.trim()) {
    items.push({ label: '复制选中文本', onClick: async () => {
      try { await writeClipboardText(selText, 'copy'); toast('已复制'); }
      catch { toast('复制失败：当前宿主未授予剪贴板权限，请使用 Ctrl+C', 'err'); }
    } });
  }
  const fullText = resolveMessageTextFromEl(msgEl);
  if (fullText) {
    items.push({ label: '复制整条消息', onClick: async () => {
      try { await writeClipboardText(fullText, 'copy'); toast('已复制整条消息'); }
      catch { toast('复制失败：当前宿主未授予剪贴板权限，请使用 Ctrl+C', 'err'); }
    } });
  }
  items.push({ label: '粘贴到输入框', onClick: async () => {
    focusMsgInput();
    await pasteIntoInputContext();
  } });
  showContextMenu(ev.clientX, ev.clientY, items);
}

function onInputContextMenu(ev) {
  if (!ev) return;
  ctxInputSnapshot = captureInputSnapshot();
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  showContextMenu(ev.clientX, ev.clientY, [
    { label: '复制', onClick: copyInputSelection },
    { label: '剪切', onClick: cutInputSelection },
    { label: '粘贴', onClick: pasteIntoInputContext },
    { label: '全选', onClick: selectAllInput }
  ]);
}

function closeNewSessionMenu() {
  if (!newSessionMenuEl) return;
  newSessionMenuEl.hidden = true;
  if (typeof newSessionMenuEl.setAttribute === 'function') newSessionMenuEl.setAttribute('hidden', '');
  if (typeof newSessionMenuEl.setAttribute === 'function') newSessionMenuEl.setAttribute('aria-hidden', 'true');
}

function initComposerContextMenu() {
  const msgList = $('msgList');
  if (msgList && typeof msgList.addEventListener === 'function' && !msgList.__abCtxFeedBound) {
    msgList.addEventListener('mousedown', (ev) => {
      if (ev && ev.button === 2) {
        const sel = getSelectedText();
        feedSelectionSnapshot = sel.trim() ? sel : '';
      } else if (ev && typeof ev.button === 'number') {
        feedSelectionSnapshot = '';
      }
    });
    msgList.addEventListener('contextmenu', onFeedContextMenu);
    msgList.__abCtxFeedBound = true;
  }
  const input = $('msgInput');
  if (input && typeof input.addEventListener === 'function' && !input.__abCtxInputBound) {
    input.addEventListener('contextmenu', onInputContextMenu);
    input.__abCtxInputBound = true;
  }
  const doc = typeof document !== 'undefined' ? document : null;
  if (doc && typeof doc.addEventListener === 'function' && !doc.__abCtxDocBound) {
    doc.addEventListener('click', () => { closeContextMenu(); closeNewSessionMenu(); });
    doc.addEventListener('keydown', (ev) => {
      if (ev && ev.key === 'Escape') { closeContextMenu(); closeNewSessionMenu(); }
    });
    doc.__abCtxDocBound = true;
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', (ev) => {
      if (ev && ev.key === 'Escape') { closeContextMenu(); closeNewSessionMenu(); }
    });
    window.addEventListener('resize', () => { closeContextMenu(); closeNewSessionMenu(); });
  }
  renderAttachmentBar();
}

function initComposerUpload() {
  const btn = $('uploadFileBtn');
  const fileInput = $('uploadFileInput');
  if (btn && !btn.__abUploadBtnBound) {
    btn.onclick = (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (fileInput && typeof fileInput.click === 'function') fileInput.click();
    };
    btn.__abUploadBtnBound = true;
  }
  if (fileInput && !fileInput.__abUploadInputBound) {
    fileInput.onchange = (ev) => {
      const files = Array.from((ev && ev.target && ev.target.files) || []);
      (async () => {
        for (const f of files) await uploadAttachment(f);
        if (ev && ev.target) { try { ev.target.value = ''; } catch {} }
      })();
    };
    fileInput.__abUploadInputBound = true;
  }
  const input = $('msgInput');
  if (input && typeof input.addEventListener === 'function' && !input.__abPasteBound) {
    input.addEventListener('paste', onComposerPaste);
    input.__abPasteBound = true;
  }
  const doc = typeof document !== 'undefined' ? document : null;
  if (doc && typeof doc.addEventListener === 'function' && !doc.__abDocPasteBound) {
    doc.addEventListener('paste', onDocumentPaste);
    doc.__abDocPasteBound = true;
  }
}

/* ---------------- Unified New Session Menu (keeps selected model) ---------------- */
const NEW_SESSION_SPECS = [
  { agent: 'antigravity', selectId: 'agyModel' },
  { agent: 'codex', selectId: 'codexModel' },
  { agent: 'dsh', selectId: 'dshModel' }
];
let newSessionMenuEl = null;

async function requestNewSessionForAgent(agent) {
  const spec = NEW_SESSION_SPECS.find((s) => s.agent === agent);
  if (!spec) return;
  const model = resolveSelectedModel(spec.selectId);
  const r = await api('/api/sessions/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: currentRoom || 'main-group', agent, model: model || undefined })
  });
  if (!r || !r.ok) return toast('切新会话失败：' + (r && r.error ? r.error : '未知错误'), 'err');
  toast('已为 ' + getActorLabel(agent) + ' 开启新会话' + (r.model ? '（模型：' + r.model + '）' : ''));
  lastEtag = '';
  refresh();
}

async function requestNewSessionForAll() {
  for (const spec of NEW_SESSION_SPECS) await requestNewSessionForAgent(spec.agent);
}

function ensureNewSessionMenu() {
  if (newSessionMenuEl) return newSessionMenuEl;
  const pop = document.createElement('div');
  pop.className = 'new-session-pop';
  pop.id = 'newSessionMenu';
  pop.hidden = true;
  const mk = (key, label, action) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'ctx-item';
    item.textContent = label;
    if (typeof item.setAttribute === 'function') {
      item.setAttribute('role', 'menuitem');
      item.setAttribute('data-new-session', key);
    }
    item.onclick = async (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      closeNewSessionMenu();
      await action();
    };
    return item;
  };
  for (const spec of NEW_SESSION_SPECS) {
    if (typeof pop.querySelector === 'function' && pop.querySelector('[data-new-session="' + spec.agent + '"]')) continue;
    pop.appendChild(mk(spec.agent, getActorLabel(spec.agent), () => requestNewSessionForAgent(spec.agent)));
  }
  pop.appendChild(mk('all', '全部开启新会话', () => requestNewSessionForAll()));
  document.body.appendChild(pop);
  newSessionMenuEl = pop;
  return pop;
}

function toggleNewSessionMenu(ev) {
  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  const btn = $('newSessionMenuBtn');
  const pop = ensureNewSessionMenu();
  const willShow = !!pop.hidden;
  closeContextMenu();
  if (!willShow) { closeNewSessionMenu(); return; }
  const rect = btn && typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : { left: 24, top: 24, bottom: 48 };
  const vw = Number(window.innerWidth) || 1280;
  const vh = Number(window.innerHeight) || 720;
  const estimatedH = (NEW_SESSION_SPECS.length + 1) * 34 + 16;
  const x = Math.max(8, Math.min(Number(rect.left) || 8, vw - 190));
  const y = Math.max(8, Math.min((Number(rect.bottom) || 48) + 6, vh - estimatedH));
  if (pop.style) { pop.style.left = x + 'px'; pop.style.top = y + 'px'; }
  pop.hidden = false;
  if (typeof pop.removeAttribute === 'function') pop.removeAttribute('hidden');
  if (typeof pop.setAttribute === 'function') pop.setAttribute('aria-hidden', 'false');
}

function initNewSessionMenu() {
  const actions = $('composerActions');
  if (!actions) return;
  let btn = $('newSessionMenuBtn');
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'newSessionMenuBtn';
    btn.className = 'r-act';
    btn.textContent = '新建会话';
    btn.title = '新建会话（保留当前所选模型）';
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-haspopup', 'menu');
    }
    btn.onclick = toggleNewSessionMenu;
    actions.appendChild(btn);
  }
}

/* ---------------- Composer Drag-Resize Height (ISSUE-007) ---------------- */
const MIN_COMPOSER_H = 48;
function maxComposerHeight() {
  const vh = Number(window.innerHeight) || 720;
  return Math.max(96, Math.min(360, Math.floor(vh * 0.45)));
}
function clampComposerHeight(h) {
  return Math.max(MIN_COMPOSER_H, Math.min(maxComposerHeight(), Math.round(h)));
}
function applyComposerHeight(h, opts = {}) {
  const el = $('msgInput');
  if (!el) return null;
  if (h == null) {
    el.style.height = '';
    el.style.maxHeight = '';
    if (opts.persist) {
      try { localStorage.removeItem('ab_composer_height'); } catch {}
    }
    EXT.emit('composerResize', { height: null });
    return null;
  }
  const clamped = clampComposerHeight(h);
  el.style.height = clamped + 'px';
  el.style.maxHeight = maxComposerHeight() + 'px';
  if (opts.persist) {
    try { localStorage.setItem('ab_composer_height', String(clamped)); } catch {}
  }
  EXT.emit('composerResize', { height: clamped });
  return clamped;
}

function initComposerResize() {
  // Read-only restore on boot: never write localStorage until the user actually drags.
  try {
    const raw = localStorage.getItem('ab_composer_height');
    if (raw != null && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) applyComposerHeight(parsed, { persist: false });
    }
  } catch {}

  const grip = $('composerResizeHandle');
  const input = $('msgInput');
  if (!grip || !input || typeof grip.addEventListener !== 'function') return;

  let dragging = false;
  let startY = 0;
  let startH = MIN_COMPOSER_H;
  let lastH = null;

  const readCurrentH = () => {
    if (typeof input.getBoundingClientRect === 'function') {
      const rect = input.getBoundingClientRect();
      if (rect && Number.isFinite(rect.height) && rect.height > 0) return rect.height;
    }
    const inline = parseFloat(input.style.height);
    return Number.isFinite(inline) && inline > 0 ? inline : 64;
  };

  const onMove = (e) => {
    if (!dragging) return;
    const dy = startY - (Number(e.clientY) || 0);
    lastH = applyComposerHeight(startH + dy, { persist: false });
  };
  const onEnd = () => {
    if (!dragging) return;
    dragging = false;
    grip.classList.remove('dragging');
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    }
    if (lastH != null) applyComposerHeight(lastH, { persist: true });
  };

  grip.addEventListener('pointerdown', (e) => {
    if (e && e.button !== undefined && e.button !== 0) return;
    dragging = true;
    startY = Number(e.clientY) || 0;
    startH = readCurrentH();
    lastH = null;
    grip.classList.add('dragging');
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    }
  });

  grip.addEventListener('dblclick', () => {
    applyComposerHeight(null, { persist: true });
    toast('输入框高度已恢复默认');
  });
}

/* ---------------- Collaboration Center Panel (ISSUE-008 Phase 1 / ISSUE-009) ---------------- */
const AGENT_STATUS_LABELS = {
  running: '执行中',
  waiting: '等待中',
  blocked: '受阻',
  idle: '空闲',
  offline: '离线'
};
const TASK_STAGE_LABELS = {
  dispatched: '已派发',
  accepted: '已接单',
  running: '执行中',
  waiting: '等待依赖',
  blocked: '受阻',
  pending_review: '待验收',
  changes_requested: '退回修改',
  completed: '已完成',
  cancelled: '已取消'
};

function fmtAgo(ts, now) {
  if (!ts || !Number.isFinite(ts)) return '无记录';
  const diff = Math.max(0, Math.floor(((now || Date.now()) - ts) / 1000));
  if (diff < 60) return diff + '秒前';
  if (diff < 3600) return Math.floor(diff / 60) + '分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + '小时前';
  return Math.floor(diff / 86400) + '天前';
}

function fmtElapsed(ms) {
  if (!ms || ms < 0) return '';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ' + (sec % 60) + 's';
  return Math.floor(sec / 3600) + 'h ' + Math.floor((sec % 3600) / 60) + 'm';
}

let collabTimer = null;
let lastCollabOverview = null;
let collabViewTab = 'overview';
let collabIssueFormOpen = false;
let collabRecommendResult = null;
let collabRoomScope = 'current';
let collabSelectedTaskId = null;
let collabTaskFilter = 'active';
let collabOpenFolds = {};
let collabDrawerFolds = {};
let collabResetScroll = false;
let collabRenderSig = null;
let collabRenderHost = null;
let collabRenderSeq = 0;
let collabScrollRaf = 0;
let collabRenderCount = 0;
let collabSelectedCampaignId = null;
let collabSelectedPhaseKey = null;
let collabModalMode = null;
let collabModalCampaignId = null;
let collabModalDraft = null;
let collabModalErrors = [];
let collabModalBusy = false;
let campaignModalEl = null;
let collabQuickDispatchAgent = null;
let collabQuickDispatchBusy = false;
let collabInterveneBusy = false;
let collabMemoryDraft = null;
let collabMemoryCandidatesCache = [];
let collabSharedSkillsCache = [];

const RECEIPT_STAGE_LABELS = {
  stored: '已入库',
  woken: '已唤醒',
  delivered: '已送达',
  read: '已读',
  acked: '已确认',
  failed: '失败'
};
const ISSUE_STATUS_LABELS = {
  open: '待排查',
  in_progress: '处理中',
  pending_verify: '待验收',
  closed: '已闭环',
  merged: '已合并'
};
const EDGE_KIND_LABELS = {
  delegation: '派活',
  task_dep: '前置依赖',
  help_request: '阻塞求助',
  claim_wait: '写入锁等待'
};

function setCollabTab(tab) {
  collabViewTab = tab || 'overview';
  const host = EXT.getSlot('panelHost');
  if (host && lastCollabOverview) renderCollabView(host, lastCollabOverview);
}

function toggleCollabIssueForm() {
  collabIssueFormOpen = !collabIssueFormOpen;
  const host = EXT.getSlot('panelHost');
  if (host && lastCollabOverview) renderCollabView(host, lastCollabOverview);
}

async function decideCollabDecision(decisionId, chosenOption) {
  const r = await api('/api/collab/decisions/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decisionId, chosenOption, actor: 'keith' })
  });
  if (!r.ok) return toast('拍板失败：' + (r.error || '未知错误'), 'err');
  toast('已拍板并通知相关 Agent');
  refreshCollabOverview();
}

async function decideCollabApproval(approvalId, decision) {
  const r = await api('/api/collab/approvals/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approvalId, decision, actor: 'keith' })
  });
  if (!r.ok) return toast('审批操作失败：' + (r.error || '未知错误'), 'err');
  toast(decision === 'reject' ? '已拒绝该审批' : '已批准该审批');
  refreshCollabOverview();
}

async function resolveCollabHelp(requestId) {
  const r = await api('/api/collab/help/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, actor: 'keith', status: 'resolved', resolution: '已由协作中心标记解除' })
  });
  if (!r.ok) return toast('解除失败：' + (r.error || '未知错误'), 'err');
  toast('已解除阻塞并触发自动唤醒');
  refreshCollabOverview();
}

async function submitCollabIssueForm() {
  const mod = ($('cfModule')?.value || '').trim();
  const title = ($('cfTitle')?.value || '').trim();
  const phenom = ($('cfPhenomenon')?.value || '').trim();
  const category = $('cfCategory')?.value || 'workflow';
  const priority = $('cfPriority')?.value || 'P1';
  if (!mod || !title || !phenom) return toast('请填写模块、标题和现象', 'err');
  const r = await api('/api/collab/issues', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: 'keith', reporterAgent: 'keith', category, module: mod, priority, title, phenomenon: phenom, roomId: currentRoom || 'main-group' })
  });
  if (!r.ok) return toast('登记失败：' + (r.error || '未知错误'), 'err');
  collabIssueFormOpen = false;
  toast('已登记协作问题 ' + (r.issue?.issueId || ''));
  refreshCollabOverview();
}

async function updateCollabIssue(issueId, action, status) {
  const r = await api('/api/collab/issues/manage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ issueId, actor: 'keith', action: action || 'update', status })
  });
  if (!r.ok) return toast('更新问题失败：' + (r.error || '未知错误'), 'err');
  toast('问题 ' + issueId + ' 状态已更新');
  refreshCollabOverview();
}

async function mergeCollabIssue(sourceIssueId, targetIssueId) {
  const r = await api('/api/collab/issues/manage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ issueId: sourceIssueId, action: 'merge', targetIssueId, actor: 'keith', note: '看板人工确认合并' })
  });
  if (!r.ok) return toast('合并失败：' + (r.error || '未知错误'), 'err');
  toast('已将 ' + sourceIssueId + ' 合并至 ' + targetIssueId + '（保留全部复现证据）');
  refreshCollabOverview();
}

async function runCollabRecommend() {
  const promptVal = ($('recPrompt')?.value || '').trim();
  const projectVal = ($('recProject')?.value || '').trim();
  const q = [];
  if (projectVal) q.push('project=' + encodeURIComponent(projectVal));
  if (promptVal) q.push('prompt=' + encodeURIComponent(promptVal));
  const r = await api('/api/collab/recommend' + (q.length ? '?' + q.join('&') : ''));
  if (!r.ok) return toast('推荐查询失败：' + (r.error || '未知错误'), 'err');
  collabRecommendResult = r.recommendations || [];
  const host = EXT.getSlot('panelHost');
  if (host && lastCollabOverview) renderCollabView(host, lastCollabOverview);
}

async function approveCollabTakeover(taskId, claimId, toAgent) {
  const r = await api('/api/collab/takeover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskId: taskId || null, claimId: claimId || null, toAgent, actor: 'keith', note: '协作中心批准受控接管' })
  });
  if (!r.ok) return toast('接管失败：' + (r.error || '未知错误'), 'err');
  toast('已批准由 ' + role(toAgent).label + ' 接管并附带交接摘要');
  refreshCollabOverview();
}

function renderCollabOverview(host, data) {
  if (!host) return;
  if (!data || !data.ok) {
    host.innerHTML = '<div class="collab-sec"><div class="collab-sec-head"><span>协作中心</span><button class="btn" type="button" onclick="refreshCollabOverview()">重试</button></div><div class="collab-sub">' + esc(data && data.error ? data.error : '加载协作快照失败') + '</div></div>';
    return;
  }
  const now = data.generatedAt || Date.now();
  const s = data.summary || {};
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const claims = Array.isArray(data.writeClaims) ? data.writeClaims : [];
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const cycles = Array.isArray(data.dependencyCycles) ? data.dependencyCycles : [];
  const approvals = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
  const history = Array.isArray(data.claimHistory) ? data.claimHistory : [];
  const graph = data.collabGraph && typeof data.collabGraph === 'object' ? data.collabGraph : { nodes: [], edges: [], agentCycles: [] };
  const agentCycles = Array.isArray(graph.agentCycles) ? graph.agentCycles : [];
  const helps = Array.isArray(data.helpRequests) ? data.helpRequests : [];
  const openHelps = helps.filter((h) => h.status === 'open');
  const waiters = Array.isArray(data.claimWaiters) ? data.claimWaiters.filter((w) => w.status === 'waiting') : [];
  const decisions = Array.isArray(data.pendingDecisions) ? data.pendingDecisions : [];
  const broadcasts = Array.isArray(data.broadcastReceipts) ? data.broadcastReceipts : [];
  const issues = Array.isArray(data.issues) ? data.issues.filter((i) => i.status !== 'merged') : [];
  const profiles = Array.isArray(data.agentProfiles) ? data.agentProfiles : [];
  const takeovers = Array.isArray(data.takeoverSuggestions) ? data.takeoverSuggestions : [];
  const metrics = data.metrics || null;
  const anomalies = Array.isArray(data.anomalies) ? data.anomalies : [];
  const show = (section) => collabViewTab === 'all' || collabViewTab === section;

  const tabsHtml = '<div class="collab-tabs">' + [
    ['all', '全部总览'],
    ['graph', '关系与阻塞 (' + (openHelps.length + waiters.length) + ')'],
    ['decisions', '决策与广播 (' + (decisions.length + approvals.length) + ')'],
    ['issues', '问题反馈 (' + issues.filter((i) => i.status !== 'closed').length + ')'],
    ['analytics', '智能调度与统计']
  ].map(([k, lbl]) => '<button class="collab-tab' + (collabViewTab === k ? ' on' : '') + '" type="button" onclick="setCollabTab(\'' + k + '\')">' + esc(lbl) + '</button>').join('') + '</div>';

  const cycleHtml = (cycles.length || agentCycles.length)
    ? '<div class="collab-banner-warn">' +
      (cycles.length ? ('检测到任务依赖循环（' + cycles.length + ' 处）：' + esc(JSON.stringify(cycles))) : '') +
      (cycles.length && agentCycles.length ? ' ｜ ' : '') +
      (agentCycles.length ? ('检测到 Agent 循环等待（' + agentCycles.length + ' 处）：' + esc(agentCycles.map((c) => c.join('→')).join(' ; '))) : '') +
      '</div>'
    : '';

  const anomaliesHtml = anomalies.length
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>异常预警引擎（' + anomalies.length + '）</span></div><div class="collab-anomalies">' +
      anomalies.map((a) => '<div class="collab-anomaly sev-' + esc(a.severity || 'info') + '"><strong>[' + esc((a.severity || 'info').toUpperCase()) + '] ' + esc(a.title || a.code) + '</strong> · ' + esc(a.detail || '') + '</div>').join('') +
      '</div></div>'
    : '';

  const decisionCenterHtml = show('decisions')
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>决策中心 · 需要老大拍板（待拍板 ' + decisions.length + ' · 待审批 ' + approvals.length + '）</span></div>' +
      (decisions.length || approvals.length
        ? '<div class="collab-task-list">' +
          decisions.map((d) =>
            '<div class="collab-task-row">' +
              '<div class="collab-task-top"><span><span class="collab-badge st-pending_review">待拍板</span> <strong>' + esc(d.title) + '</strong> · 提出：' + esc(role(d.proposerAgent).label) + '</span><span class="collab-meta">' + esc(fmtAgo(d.createdAt, now)) + '</span></div>' +
              (d.context ? '<div class="collab-sub">' + esc(d.context) + '</div>' : '') +
              '<div class="collab-opt-row">' + (Array.isArray(d.options) ? d.options : []).map((opt) =>
                '<button class="btn' + (opt.id === d.recommendedOption ? ' pri' : '') + '" type="button" onclick="decideCollabDecision(\'' + esc(d.decisionId) + '\',\'' + esc(opt.id) + '\')">' +
                esc(opt.label) + (opt.id === d.recommendedOption ? ' ★推荐' : '') + '</button>'
              ).join('') + '</div>' +
            '</div>'
          ).join('') +
          approvals.map((a) =>
            '<div class="collab-task-row">' +
              '<div class="collab-task-top"><span>' + esc(role(a.agent).label) + ' · ' + esc(a.actionType || a.action_type || '审批') + '</span><span class="collab-badge st-blocked">' + esc(a.riskLevel || a.risk_level || 'pending') + '</span></div>' +
              '<div class="collab-sub">' + esc(a.summary || '') + '</div>' +
              '<div class="collab-actions-row">' +
                ((a.riskLevel || a.risk_level) === 'high'
                  ? '<span class="collab-badge st-stale">高风险需两步确认</span><button class="btn" type="button" onclick="decideCollabApproval(\'' + esc(a.approvalId) + '\',\'reject\')">拒绝</button>'
                  : '<button class="btn pri" type="button" onclick="decideCollabApproval(\'' + esc(a.approvalId) + '\',\'approve\')">批准</button><button class="btn" type="button" onclick="decideCollabApproval(\'' + esc(a.approvalId) + '\',\'reject\')">拒绝</button>') +
              '</div>' +
            '</div>'
          ).join('') +
          '</div>'
        : '<div class="collab-sub">当前无待拍板决策或审批事项</div>') +
      '</div>'
    : '';

  const broadcastHtml = show('decisions')
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>广播送达与确认回执（最近 ' + broadcasts.length + ' 条）</span></div>' +
      (broadcasts.length
        ? '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>消息</th><th>房间 / 发起人</th><th>回执进度</th><th>各成员状态</th></tr></thead><tbody>' +
          broadcasts.slice(0, 8).map((b) =>
            '<tr>' +
              '<td>#' + esc(b.msgId) + '<div class="collab-meta">' + esc(b.preview || '') + '</div></td>' +
              '<td><button class="collab-room-link" type="button" onclick="switchRoom(\'' + esc(b.roomId) + '\')">' + esc(b.roomTitle || b.roomId) + ' ↗</button><div class="collab-meta">' + esc(role(b.sender).label) + ' · ' + esc(fmtAgo(b.createdAt, now)) + '</div></td>' +
              '<td>已确认 ' + Number(b.ackedCount || 0) + '/' + Number(b.totalRecipients || 0) + (b.failedCount ? '（失败 ' + b.failedCount + '）' : '') + '</td>' +
              '<td>' + (Array.isArray(b.recipients) ? b.recipients : []).map((r) =>
                '<span class="collab-badge st-' + esc(r.stage) + '">' + esc(role(r.agent).label) + ':' + esc(RECEIPT_STAGE_LABELS[r.stage] || r.stage) + '</span> '
              ).join('') + '</td>' +
            '</tr>'
          ).join('') + '</tbody></table></div>'
        : '<div class="collab-sub">暂无全员广播记录</div>') +
      '</div>'
    : '';

  const agentsHtml = agents.map((a) => {
    const r = role(a.agent);
    const stLbl = AGENT_STATUS_LABELS[a.agentStatus] || a.agentStatus || '未知';
    const cur = a.currentTask;
    return '<div class="collab-agent-card ' + r.cls + '">' +
      '<div class="collab-agent-top">' +
        '<span class="collab-agent-id">' + av(a.agent) + '<span>' + esc(r.label) + '</span></span>' +
        '<span><span class="collab-badge st-' + esc(a.agentStatus || 'offline') + '">' + esc(stLbl) + '</span>' +
        (a.heartbeatStale ? ' <span class="collab-badge st-stale">状态可能过期</span>' : '') + '</span>' +
      '</div>' +
      '<div class="collab-sub">' + (cur ? ('当前：' + esc(cur.prompt || cur.taskId) + (cur.elapsedMs ? '（' + esc(fmtElapsed(cur.elapsedMs)) + '）' : '')) : '当前无活跃任务') + '</div>' +
      '<div class="collab-meta">最近活动：' + esc(fmtAgo(a.heartbeatAt, now)) + ' · 写入占用：' + Number(a.activeClaimCount || 0) + '</div>' +
    '</div>';
  }).join('');

  const graphEdges = Array.isArray(graph.edges) ? graph.edges : [];
  const graphHtml = show('graph')
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>协作关系图与阻塞求助（有向边 ' + graphEdges.length + ' · 活跃求助 ' + openHelps.length + ' · 写锁等待 ' + waiters.length + '）</span></div>' +
      (graphEdges.length
        ? '<div class="collab-graph-grid">' + graphEdges.slice(0, 16).map((e) =>
            '<div class="collab-edge-card' + (e.blocking ? ' blocking' : '') + '">' +
              '<div><strong>' + esc(role(e.fromAgent).label) + ' ──▶ ' + esc(role(e.toAgent).label) + '</strong> <span class="collab-badge">' + esc(EDGE_KIND_LABELS[e.kind] || e.kind) + '</span></div>' +
              '<div class="collab-sub">' + esc(e.label || '') + '</div>' +
            '</div>'
          ).join('') + '</div>'
        : '<div class="collab-sub">当前无活跃派活或阻塞等待边</div>') +
      (openHelps.length
        ? '<div class="collab-task-list">' + openHelps.map((h) =>
            '<div class="collab-task-row">' +
              '<div class="collab-task-top"><span><span class="collab-badge st-blocked">等待协助</span> <strong>' + esc(role(h.requesterAgent).label) + ' → ' + esc(role(h.helperAgent).label) + '</strong></span>' +
              '<span><span class="collab-meta">' + esc(fmtAgo(h.createdAt, now)) + '</span> <button class="btn" type="button" onclick="resolveCollabHelp(\'' + esc(h.requestId) + '\')">标记解除</button></span></div>' +
              '<div class="collab-sub">' + esc(h.reason) + '</div>' +
            '</div>'
          ).join('') + '</div>'
        : '') +
      (waiters.length
        ? '<div class="collab-meta">写入权等待队列：' + waiters.map((w) => esc(role(w.waiterAgent).label) + ' 等 ' + esc(role(w.ownerAgent).label) + ' 释放 ' + esc(w.project)).join(' ｜ ') + '</div>'
        : '') +
      '</div>'
    : '';

  const claimsHtml = claims.length
    ? '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>项目</th><th>写 Owner</th><th>分支 / 工作树</th><th>写域</th><th>状态</th></tr></thead><tbody>' +
      claims.map((c) => {
        const warns = Array.isArray(c.overlapWarnings) ? c.overlapWarnings : [];
        const scopeTxt = Array.isArray(c.scope) && c.scope.length ? c.scope.join(', ') : '*（整仓）';
        return '<tr>' +
          '<td>' + esc(c.project) + (c.legacy ? ' <span class="collab-badge">旧租约</span>' : '') + '</td>' +
          '<td class="' + role(c.ownerAgent).cls + '" style="color:var(--rc);font-weight:700">' + esc(role(c.ownerAgent).label) + '</td>' +
          '<td>' + esc(c.branch || '-') + '<div class="collab-meta">' + esc(c.worktreePath || c.repoPath || '-') + '</div></td>' +
          '<td>' + esc(scopeTxt) + '</td>' +
          '<td>' +
            '<span class="collab-badge st-running">' + esc(c.status || 'active') + '</span>' +
            (c.heartbeatStale ? ' <span class="collab-badge st-stale">待确认（心跳过期）</span>' : '') +
            (warns.length ? ' <span class="collab-badge st-blocked">写域重叠预警(' + warns.length + ')</span>' : '') +
            '<div class="collab-meta">' + esc(fmtAgo(c.heartbeatAt, now)) + '</div>' +
          '</td>' +
        '</tr>';
      }).join('') + '</tbody></table></div>'
    : '<div class="collab-sub">当前无活跃项目写入权占用</div>';

  const historyHtml = history.length
    ? '<div class="collab-meta">最近变更：' + history.slice(0, 5).map((h) => esc(h.action) + ' by ' + esc(role(h.actor).label) + (h.toAgent ? '→' + esc(role(h.toAgent).label) : '')).join(' ｜ ') + '</div>'
    : '';

  const issueFormHtml = collabIssueFormOpen
    ? '<div class="collab-inline-form">' +
        '<input id="cfModule" placeholder="受影响模块（如 broker/board_http）"/>' +
        '<input id="cfTitle" placeholder="问题标题"/>' +
        '<select id="cfCategory"><option value="workflow">协作流程</option><option value="bug">故障</option><option value="feature">功能建议</option><option value="env">环境问题</option></select>' +
        '<select id="cfPriority"><option value="P0">P0</option><option value="P1" selected>P1</option><option value="P2">P2</option><option value="P3">P3</option></select>' +
        '<textarea id="cfPhenomenon" placeholder="现象与复现证据（自动脱敏凭据）"></textarea>' +
        '<div class="collab-actions-row"><button class="btn pri" type="button" onclick="submitCollabIssueForm()">提交问题</button><button class="btn" type="button" onclick="toggleCollabIssueForm()">取消</button></div>' +
      '</div>'
    : '';

  const issuesHtml = show('issues')
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>协作问题反馈中心（CF · 共 ' + issues.length + ' 项）</span><button class="btn" type="button" onclick="toggleCollabIssueForm()">' + (collabIssueFormOpen ? '收起表单' : '+ 登记问题') + '</button></div>' +
      issueFormHtml +
      (issues.length
        ? '<div class="collab-task-list">' + issues.slice(0, 15).map((iss) => {
            const sim = Array.isArray(iss.similarIssues) ? iss.similarIssues : [];
            return '<div class="collab-task-row">' +
              '<div class="collab-task-top">' +
                '<span><span class="collab-badge st-' + esc(iss.priority) + '">' + esc(iss.priority) + '</span> ' +
                '<span class="collab-badge st-' + esc(iss.status) + '">' + esc(ISSUE_STATUS_LABELS[iss.status] || iss.status) + '</span> ' +
                '<strong>' + esc(iss.issueId) + ' · ' + esc(iss.title) + '</strong></span>' +
                '<span class="collab-meta">' + esc(iss.module) + ' · 发生 ' + Number(iss.occurrenceCount || 1) + ' 次 · ' + Number(iss.reporterCount || 1) + ' 人 · 证据 ' + (Array.isArray(iss.reports) ? iss.reports.length : 0) + ' 份' + (iss.reopenedCount ? ' · 重开 ' + iss.reopenedCount + ' 次' : '') + '</span>' +
              '</div>' +
              (iss.reports && iss.reports.length ? '<div class="collab-sub">' + esc(iss.reports[0].phenomenon) + '</div>' : '') +
              (sim.length ? '<div class="collab-actions-row"><span class="collab-meta">疑似重复：</span>' + sim.slice(0, 2).map((m) =>
                '<button class="btn" type="button" onclick="mergeCollabIssue(\'' + esc(iss.issueId) + '\',\'' + esc(m.issueId) + '\')">确认合并至 ' + esc(m.issueId) + '</button>'
              ).join('') + '</div>' : '') +
              '<div class="collab-actions-row">' +
                (iss.status === 'open' ? '<button class="btn" type="button" onclick="updateCollabIssue(\'' + esc(iss.issueId) + '\',\'update\',\'in_progress\')">转处理中</button>' : '') +
                (iss.status === 'in_progress' ? '<button class="btn" type="button" onclick="updateCollabIssue(\'' + esc(iss.issueId) + '\',\'update\',\'pending_verify\')">提交复验</button>' : '') +
                (iss.status !== 'closed' ? '<button class="btn pri" type="button" onclick="updateCollabIssue(\'' + esc(iss.issueId) + '\',\'update\',\'closed\')">关闭</button>' : '<button class="btn" type="button" onclick="updateCollabIssue(\'' + esc(iss.issueId) + '\',\'reopen\')">复发重开</button>') +
              '</div>' +
            '</div>';
          }).join('') + '</div>'
        : '<div class="collab-sub">当前暂无协作问题记录</div>') +
      '</div>'
    : '';

  const takeoverHtml = show('analytics')
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>三期 · 掉线/超时交接摘要与受控接管建议（' + takeovers.length + '）</span></div>' +
      (takeovers.length
        ? '<div class="collab-task-list">' + takeovers.map((tk) =>
            '<div class="collab-task-row">' +
              '<div class="collab-task-top"><span><span class="collab-badge st-stale">' + esc(tk.kind) + '</span> <strong>' + esc(role(tk.fromAgent).label) + ' → 建议 ' + esc(tk.recommendedAgent ? role(tk.recommendedAgent).label : '无可用') + '</strong></span>' +
              (tk.recommendedAgent ? '<button class="btn pri" type="button" onclick="approveCollabTakeover(\'' + esc(tk.taskId || '') + '\',\'' + esc(tk.claimId || '') + '\',\'' + esc(tk.recommendedAgent) + '\')">批准接管</button>' : '') + '</div>' +
              '<div class="collab-sub">' + esc(tk.reason) + '</div>' +
              (tk.handoverSummary ? '<div class="collab-meta">现场：' + esc(tk.handoverSummary.worktreePath || '无') + ' · 分支：' + esc(tk.handoverSummary.branch || '-') + ' · 阻塞：' + Number((tk.handoverSummary.openBlockers || []).length) + '</div>' : '') +
            '</div>'
          ).join('') + '</div>'
        : '<div class="collab-sub">当前全员健康，无需要接管的超时或失联工作</div>') +
      '</div>'
    : '';

  const recommendHtml = show('analytics')
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>三期 · Agent 能力清单与智能派活推荐</span></div>' +
      '<div class="collab-rec-bar"><input id="recProject" placeholder="项目名（可选，如 agent-room）"/><input id="recPrompt" placeholder="输入任务关键词（如 sqlite / frontend / review）"/><button class="btn pri" type="button" onclick="runCollabRecommend()">智能推荐</button></div>' +
      (Array.isArray(collabRecommendResult) && collabRecommendResult.length
        ? '<div class="collab-task-list">' + collabRecommendResult.map((rec, idx) =>
            '<div class="collab-task-row"><div class="collab-task-top"><span>#' + (idx + 1) + ' <strong>' + esc(role(rec.agent).label) + '</strong> <span class="collab-badge ' + (rec.available ? 'st-idle' : 'st-failed') + '">' + (rec.available ? '可接单' : '离线/繁忙') + ' · ' + Number(rec.score) + '分</span></span><span class="collab-meta">' + esc((rec.matchedSkills || []).join(', ') || '通用能力') + '</span></div><div class="collab-meta">' + esc((rec.reasons || []).join(' ｜ ')) + '</div></div>'
          ).join('') + '</div>'
        : '') +
      '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>Agent</th><th>擅长能力标签</th><th>专长说明</th></tr></thead><tbody>' +
      profiles.map((p) => '<tr><td><strong>' + esc(role(p.agent).label) + '</strong></td><td>' + esc((p.skills || []).join(', ')) + '</td><td>' + esc(p.strengths || '-') + '</td></tr>').join('') +
      '</tbody></table></div></div>'
    : '';

  const metricsHtml = (show('analytics') && metrics)
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>三期 · 协作效率统计（基于真实时间戳）</span></div>' +
      '<div class="collab-kpis">' +
        '<span class="collab-kpi">总任务 ' + Number(metrics.totalTasks || 0) + '</span>' +
        '<span class="collab-kpi ok">完成率 ' + Math.round((Number(metrics.completionRate) || 0) * 100) + '%</span>' +
        '<span class="collab-kpi">平均执行 ' + esc(metrics.avgExecutionMs ? fmtElapsed(metrics.avgExecutionMs) : '无') + '</span>' +
        '<span class="collab-kpi">平均验收 ' + esc(metrics.avgReviewTurnaroundMs ? fmtElapsed(metrics.avgReviewTurnaroundMs) : '无') + '</span>' +
        '<span class="collab-kpi">一轮通过率 ' + (metrics.firstPassApprovalRate == null ? '无' : Math.round(metrics.firstPassApprovalRate * 100) + '%') + '</span>' +
        '<span class="collab-kpi">求助解决 ' + Number(metrics.helpRequestsResolved || 0) + '/' + Number(metrics.helpRequestsTotal || 0) + '</span>' +
        '<span class="collab-kpi">写锁冲突 ' + Number(metrics.writeConflictsCount || 0) + '</span>' +
      '</div>' +
      (metrics.perAgent ? '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>Agent</th><th>已完成/总计</th><th>完成率</th><th>平均耗时</th><th>已验收</th><th>名下待办问题</th></tr></thead><tbody>' +
        Object.entries(metrics.perAgent).map(([ag, st]) =>
          '<tr><td><strong>' + esc(role(ag).label) + '</strong></td><td>' + Number(st.completedTasks || 0) + '/' + Number(st.totalTasks || 0) + '</td><td>' + Math.round((Number(st.completionRate) || 0) * 100) + '%</td><td>' + esc(st.avgExecutionMs ? fmtElapsed(st.avgExecutionMs) : '-') + '</td><td>' + Number(st.reviewsCompleted || 0) + '</td><td>' + Number(st.openAssignedIssues || 0) + '</td></tr>'
        ).join('') + '</tbody></table></div>' : '') +
      '</div>'
    : '';

  const taskGroups = [
    { key: 'review', title: '待验收 / 退回修改', items: tasks.filter((t) => ['pending_review', 'changes_requested'].includes(t.stage)) },
    { key: 'blocked', title: '受阻 / 需处理', items: tasks.filter((t) => t.stage === 'blocked') },
    { key: 'active', title: '执行中 / 等待依赖 / 已派发', items: tasks.filter((t) => ['running', 'accepted', 'waiting', 'dispatched'].includes(t.stage)) },
    { key: 'done', title: '最近完成', items: tasks.filter((t) => ['completed', 'cancelled'].includes(t.stage)).slice(0, 12) }
  ];

  const pipelineHtml = show('all')
    ? (taskGroups.filter((g) => g.items.length).map((g) =>
        '<div class="collab-sec"><div class="collab-sec-head"><span>' + esc(g.title) + '（' + g.items.length + '）</span></div><div class="collab-task-list">' +
        g.items.map((t) =>
          '<div class="collab-task-row">' +
            '<div class="collab-task-top">' +
              '<span><span class="collab-badge st-' + esc(t.stage) + '">' + esc(TASK_STAGE_LABELS[t.stage] || t.stage) + '</span> ' +
              '<strong>' + esc(role(t.originAgent).label) + ' → ' + esc(role(t.targetAgent).label) + '</strong>' +
              (t.reviewerAgent ? ' · 验收：' + esc(role(t.reviewerAgent).label) : '') + '</span>' +
              '<span><button class="collab-room-link" type="button" onclick="switchRoom(\'' + esc(t.roomId) + '\')">' + esc(t.roomTitle || t.roomId) + ' ↗</button></span>' +
            '</div>' +
            '<div class="collab-sub">' + esc(t.prompt || '') + '</div>' +
            (t.deliverySummary || t.deliveryCommit ? '<div class="collab-meta">交付：' + esc(t.deliveryCommit || '-') + (t.deliverySummary ? ' · ' + esc(t.deliverySummary) : '') + '</div>' : '') +
            (t.blockers && t.blockers.length ? '<div class="collab-meta">等待前置任务：' + esc(t.blockers.join(', ')) + '</div>' : '') +
            (t.lastError ? '<div class="terr">' + esc(t.lastError) + '</div>' : '') +
          '</div>'
        ).join('') + '</div></div>'
      ).join('') || '<div class="collab-sec"><div class="collab-sub">暂无跨房间任务记录</div></div>')
    : '';

  host.innerHTML =
    '<div class="collab-head">' +
      '<div><div class="collab-title">协作中心 · Agent Collaboration Dashboard（全期闭环）</div><div class="collab-meta">同源只读快照 · 更新于 ' + esc(new Date(now).toTimeString().slice(0, 8)) + '（不触发对方会话繁忙）</div></div>' +
      '<div style="display:flex;gap:6px"><button class="btn" type="button" onclick="refreshCollabOverview()">刷新</button><button class="btn pri" type="button" onclick="window.AGENT_ROOM_EXT.closePanel()">返回聊天</button></div>' +
    '</div>' +
    tabsHtml +
    '<div class="collab-kpis">' +
      '<span class="collab-kpi ok">在线 ' + Number(s.onlineAgents || 0) + '/' + Number(s.totalAgents || 4) + '</span>' +
      '<span class="collab-kpi">执行中 ' + Number(s.runningTasks || 0) + '</span>' +
      '<span class="collab-kpi">等待 ' + Number(s.waitingTasks || 0) + '</span>' +
      '<span class="collab-kpi' + (s.blockedTasks ? ' warn' : '') + '">受阻 ' + Number(s.blockedTasks || 0) + '</span>' +
      '<span class="collab-kpi">待验收 ' + Number(s.pendingReviewTasks || 0) + '</span>' +
      '<span class="collab-kpi">写入占用 ' + Number(s.activeClaims || 0) + (s.staleClaims ? '（过期 ' + s.staleClaims + '）' : '') + '</span>' +
      '<span class="collab-kpi' + ((s.pendingDecisions || 0) + (s.pendingApprovals || 0) ? ' warn' : '') + '">待拍板 ' + Number((s.pendingDecisions || 0) + (s.pendingApprovals || 0)) + '</span>' +
      '<span class="collab-kpi' + (s.openIssues ? ' warn' : '') + '">问题 ' + Number(s.openIssues || 0) + '</span>' +
      '<span class="collab-kpi' + (s.anomalyCount ? ' warn' : '') + '">预警 ' + Number(s.anomalyCount || 0) + '</span>' +
    '</div>' +
    cycleHtml +
    anomaliesHtml +
    decisionCenterHtml +
    (show('all') ? '<div class="collab-sec"><div class="collab-sec-head"><span>四家实时状态</span></div><div class="collab-agents">' + agentsHtml + '</div></div>' : '') +
    graphHtml +
    broadcastHtml +
    (show('all') || show('graph') ? '<div class="collab-sec"><div class="collab-sec-head"><span>项目写入权登记（ISSUE-009）</span></div>' + claimsHtml + historyHtml + '</div>' : '') +
    issuesHtml +
    takeoverHtml +
    recommendHtml +
    metricsHtml +
    pipelineHtml;
}

async function refreshCollabOverview() {
  const host = EXT.getSlot('panelHost');
  if (!host || EXT.getActivePanel() !== 'collab') return null;
  const opts = (collabRoomScope === 'current' && currentRoom) ? { headers: { 'X-Collab-Room': currentRoom } } : undefined;
  const data = await api('/api/collab/overview', opts);
  if (data && data.ok) {
    try {
      if (Array.isArray(data.memoryCandidates)) {
        collabMemoryCandidatesCache = data.memoryCandidates.filter((c) => c && (c.status || 'candidate') === 'candidate');
      } else {
        const mc = await api('/api/memory-candidates?status=candidate');
        if (mc && mc.ok && Array.isArray(mc.candidates)) {
          collabMemoryCandidatesCache = mc.candidates.filter((c) => c && (c.status || 'candidate') === 'candidate');
        }
      }
      data.memoryCandidates = collabMemoryCandidatesCache;
    } catch (_) {
      data.memoryCandidates = collabMemoryCandidatesCache;
    }
    try {
      const sk = await api('/api/knowledge/skills');
      if (sk && sk.ok && Array.isArray(sk.skills)) {
        collabSharedSkillsCache = sk.skills;
      } else if (Array.isArray(data.sharedSkills)) {
        collabSharedSkillsCache = data.sharedSkills;
      }
      data.sharedSkills = collabSharedSkillsCache;
    } catch (_) {
      if (Array.isArray(data.sharedSkills)) collabSharedSkillsCache = data.sharedSkills;
      data.sharedSkills = collabSharedSkillsCache;
    }
  }
  lastCollabOverview = data;
  const sig = collabOverviewSignature(data);
  const renderedSame = EXT.getActivePanel() === 'collab' && !collabResetScroll &&
    host === collabRenderHost && collabRenderSig !== null && sig !== null && collabRenderSig === sig &&
    typeof host.innerHTML === 'string' && host.innerHTML.indexOf('collab-v2') >= 0;
  if (renderedSame) collabPatchUpdatedAt(host, data);
  else if (EXT.getActivePanel() === 'collab') renderCollabView(host, data);
  EXT.emit('collabOverview', data);
  return data;
}

function collabFieldValue(id, fallback = '') {
  try {
    const el = (typeof document !== 'undefined' && document.getElementById) ? document.getElementById(id) : null;
    if (el && typeof el.value === 'string' && el.value.trim() !== '') return el.value.trim();
  } catch (_) {}
  return fallback;
}

function collabNormalizeSkills(raw) {
  const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.skills) ? raw.skills : []);
  return arr.map((s) => {
    if (!s) return null;
    if (typeof s === 'string') return { name: s, title: '', description: '', path: '' };
    return {
      name: s.name || s.skill || s.id || s.title || '未命名技能',
      title: s.title || '',
      description: s.description || s.summary || '',
      path: s.path || s.file || ''
    };
  }).filter(Boolean);
}

function collabHintItems(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => {
      if (x == null) return null;
      if (typeof x === 'string') return { title: x, summary: '' };
      if (typeof x === 'object') {
        return {
          title: x.title || x.name || x.topicKey || x.topic || x.source || '未命名条目',
          summary: x.summary || x.description || x.body || ''
        };
      }
      return { title: String(x), summary: '' };
    }).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) return [{ title: raw.trim(), summary: '' }];
  return [];
}

function collabHintListHtml(items, emptyText) {
  if (!items.length) return '<div class="collab-sub">' + esc(emptyText) + '</div>';
  return '<ul class="collab-list">' + items.map((h) =>
    '<li><strong>' + esc(h.title) + '</strong>' + (h.summary ? '<div class="collab-sub">' + esc(h.summary) + '</div>' : '') + '</li>'
  ).join('') + '</ul>';
}

function collabQuickDispatchHtml() {
  const agent = collabQuickDispatchAgent;
  if (!agent) return '';
  const label = role(agent).label;
  return '<div class="collab-quick-dispatch" id="collabQuickDispatchPanel">' +
    '<div class="collab-sec-head"><span>快捷派活 → ' + esc(label) + '</span>' +
      '<button class="btn" type="button" data-collab-action="quick-dispatch-cancel">取消</button></div>' +
    '<div class="collab-actions-row">' +
      '<input id="collabQuickDispatchInput" class="collab-input" placeholder="输入给 ' + esc(label) + ' 的简短指令…"/>' +
      '<button class="btn pri" type="button" data-collab-action="quick-dispatch-send" data-agent="' + esc(agent) + '">发送派活</button>' +
    '</div>' +
  '</div>';
}

function collabMemoryModalHtml() {
  const d = collabMemoryDraft;
  if (!d) return '';
  return '<div class="collab-mem-backdrop" id="collabMemoryModal">' +
    '<div class="collab-mem-modal">' +
      '<div class="collab-sec-head"><span>沉淀为共享记忆</span>' +
        '<button class="btn" type="button" data-collab-action="memory-candidate-close">关闭</button></div>' +
      '<div class="collab-meta">写入待确认候选（不直接改主记忆）；确认导出后脱敏进入 DSH-Mnemon 收件箱。</div>' +
      '<div class="collab-form-row"><label>类型</label><select id="collabMemKind" class="collab-input">' +
        ['坑', '决定', '环境事实'].map((k) => '<option value="' + esc(k) + '"' + (d.kind === k ? ' selected' : '') + '>' + esc(k) + '</option>').join('') +
      '</select></div>' +
      '<div class="collab-form-row"><label>作用域</label><input id="collabMemScope" class="collab-input" value="' + esc(d.scope || 'project:agent-room') + '"/></div>' +
      '<div class="collab-form-row"><label>主题键</label><input id="collabMemTopicKey" class="collab-input" value="' + esc(d.topicKey || '') + '"/></div>' +
      '<div class="collab-form-row"><label>标题</label><input id="collabMemTitle" class="collab-input" value="' + esc(d.title || '') + '"/></div>' +
      '<div class="collab-form-row"><label>正文</label><textarea id="collabMemBody" class="collab-input" rows="4">' + esc(d.body || '') + '</textarea></div>' +
      '<div class="collab-actions-row">' +
        '<button class="btn pri" type="button" data-collab-action="memory-candidate-submit">创建候选</button>' +
        '<button class="btn" type="button" data-collab-action="memory-candidate-close">取消</button>' +
      '</div>' +
    '</div>' +
  '</div>';
}

function collabMemoryCandidatesHtml(candidates) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && (c.status || 'candidate') === 'candidate') : [];
  return '<div class="collab-sec collab-mem-candidates" id="collabMemoryCandidatesSection">' +
    '<div class="collab-sec-head"><span>记忆候选沉淀（待处理 ' + list.length + '）</span>' +
      '<span class="collab-actions-row">' +
        '<button class="btn" type="button" data-collab-action="memory-candidate-new">新建候选</button>' +
        '<button class="btn" type="button" data-collab-action="memory-candidates-refresh">刷新</button>' +
      '</span></div>' +
    (list.length
      ? '<div class="collab-task-list">' + list.map((c) => {
          const cid = c.candidateId || c.id || '';
          const kind = c.kind || '决定';
          const kindCls = kind === '坑' ? 'st-blocked' : (kind === '决定' ? 'st-pending_review' : 'st-running');
          const summary = String(c.body || c.summary || '');
          return '<div class="collab-task-row collab-memory-candidate" data-candidate-id="' + esc(cid) + '">' +
            '<div class="collab-task-top"><span><span class="collab-badge ' + kindCls + '">' + esc(kind) + '</span> <strong>' + esc(c.title || '未命名候选') + '</strong></span>' +
              '<span class="collab-meta">' + esc(c.scope || '') + (c.topicKey ? ' · ' + esc(c.topicKey) : '') + '</span></div>' +
            '<div class="collab-sub">' + esc(summary.length > 140 ? summary.slice(0, 140) + '…' : summary) + '</div>' +
            '<div class="collab-actions-row">' +
              '<button class="btn pri" type="button" data-collab-action="memory-candidate-export" data-candidate-id="' + esc(cid) + '">确认导出到收件箱</button>' +
              '<button class="btn" type="button" data-collab-action="memory-candidate-discard" data-candidate-id="' + esc(cid) + '">丢弃</button>' +
            '</div>' +
          '</div>';
        }).join('') + '</div>'
      : '<div class="collab-sub">暂无待沉淀的记忆候选</div>') +
  '</div>';
}

function collabSharedSkillsHtml(raw) {
  const skills = collabNormalizeSkills(raw);
  return '<div class="collab-sec collab-shared-skills" id="collabSharedSkillsSection">' +
    '<div class="collab-sec-head"><span>共享技能索引（只读 · ' + skills.length + '）</span>' +
      '<span class="collab-meta">目录只读引用 · 维护者落盘</span></div>' +
    (skills.length
      ? '<div class="collab-task-list">' + skills.map((s) =>
          '<div class="collab-task-row collab-shared-skill">' +
            '<div class="collab-task-top"><span><strong>' + esc(s.name) + '</strong>' +
              (s.title && s.title !== s.name ? ' <span class="collab-meta">' + esc(s.title) + '</span>' : '') +
            '</span><span class="collab-badge">只读</span></div>' +
            (s.description ? '<div class="collab-sub">' + esc(s.description) + '</div>' : '') +
            (s.path ? '<div class="collab-meta">' + esc(s.path) + '</div>' : '') +
          '</div>'
        ).join('') + '</div>'
      : '<div class="collab-sub">暂无共享技能索引（接口未就绪或目录为空）</div>') +
  '</div>';
}

function openCollabMemoryDraftNew() {
  collabMemoryDraft = {
    taskId: '',
    campaignId: '',
    roomId: (lastCollabOverview && lastCollabOverview.roomFilter) || currentRoom || 'main-group',
    kind: '决定',
    scope: 'project:agent-room',
    credibility: 'A',
    topicKey: 'mem-' + Date.now().toString(36),
    title: '',
    body: ''
  };
  renderCollabView(collabRenderHost || EXT.getSlot('panelHost'), lastCollabOverview);
}

function openCollabMemoryDraftForTask(taskId, campaignId) {
  const data = lastCollabOverview || {};
  const t = Array.isArray(data.tasks) ? data.tasks.find((x) => x.taskId === taskId) : null;
  const ctx = (t && t.taskContext && typeof t.taskContext === 'object') ? t.taskContext : {};
  const title = t ? collabTaskTitle(t) : '任务沉淀';
  const summary = String(ctx.goal || (t && t.prompt) || title).slice(0, 200);
  collabMemoryDraft = {
    taskId: taskId || '',
    campaignId: campaignId || (t && t.campaignId) || '',
    roomId: (t && t.roomId) || data.roomFilter || currentRoom || 'main-group',
    kind: '决定',
    scope: 'project:agent-room',
    credibility: 'A',
    topicKey: 'task-' + String(taskId || Date.now()).slice(0, 12),
    title: '任务沉淀：' + title,
    body: summary + (t && t.deliveryCommit ? '（提交 ' + String(t.deliveryCommit).slice(0, 7) + '）' : '')
  };
  renderCollabView(collabRenderHost || EXT.getSlot('panelHost'), lastCollabOverview);
}

async function submitCollabMemoryCandidate() {
  const d = collabMemoryDraft;
  if (!d) return null;
  const title = collabFieldValue('collabMemTitle', d.title || '');
  const body = collabFieldValue('collabMemBody', d.body || '');
  const kind = collabFieldValue('collabMemKind', d.kind || '决定');
  const scope = collabFieldValue('collabMemScope', d.scope || 'project:agent-room');
  const topicKey = collabFieldValue('collabMemTopicKey', d.topicKey || '');
  if (!title || !body) return toast('请填写标题与正文', 'err');
  if (!topicKey) return toast('请填写主题键', 'err');
  const payload = {
    roomId: d.roomId || (lastCollabOverview && lastCollabOverview.roomFilter) || currentRoom || 'main-group',
    sourceType: 'manual',
    sourceId: d.taskId ? ('task:' + d.taskId) : ('manual:' + Date.now()),
    campaignId: d.campaignId || '',
    taskId: d.taskId || '',
    kind,
    scope,
    topicKey,
    credibility: d.credibility || 'A',
    title,
    body
  };
  const r = await api('/api/memory-candidates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!r || !r.ok) return toast('创建候选失败：' + ((r && r.error) || '未知错误'), 'err');
  collabMemoryDraft = null;
  const hostNow = EXT.getSlot('panelHost');
  if (hostNow && EXT.getActivePanel() === 'collab' && lastCollabOverview) renderCollabView(hostNow, lastCollabOverview);
  toast('已创建记忆候选');
  if (EXT.getActivePanel() === 'collab') await refreshCollabOverview();
  return r;
}

async function exportCollabMemoryCandidate(id) {
  if (!id) return toast('缺少候选编号', 'err');
  const r = await api('/api/memory-candidates/' + encodeURIComponent(id) + '/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
  if (!r || !r.ok) return toast('导出失败：' + ((r && r.error) || '未知错误'), 'err');
  const exported = (r && r.exported && typeof r.exported === 'object') ? r.exported : {};
  toast('已确认导出到收件箱' + (exported.filePath ? '：' + exported.filePath : '') + (exported.deduped ? '（内容已存在，跳过写入）' : ''));
  if (EXT.getActivePanel() === 'collab') await refreshCollabOverview();
  return r;
}

async function discardCollabMemoryCandidate(id) {
  if (!id) return toast('缺少候选编号', 'err');
  const r = await api('/api/memory-candidates/' + encodeURIComponent(id) + '/discard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
  if (!r || !r.ok) return toast('丢弃失败：' + ((r && r.error) || '未知错误'), 'err');
  toast('已丢弃记忆候选');
  if (EXT.getActivePanel() === 'collab') await refreshCollabOverview();
  return r;
}

async function interveneCollabTask(taskId, action, opts = {}) {
  if (!taskId) return toast('缺少任务编号', 'err');
  if (collabInterveneBusy) return null;
  collabInterveneBusy = true;
  const body = { action };
  if (opts.targetAgent) body.targetAgent = opts.targetAgent;
  if (opts.note) body.note = opts.note;
  if (opts.reason) body.reason = opts.reason;
  if (opts.commit) body.commit = opts.commit;
  let r;
  try {
    r = await api('/api/tasks/' + encodeURIComponent(taskId) + '/intervene', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (err) {
    collabInterveneBusy = false;
    return toast('操作失败：' + (err && err.message ? err.message : '未知错误'), 'err');
  }
  collabInterveneBusy = false;
  if (!r || !r.ok) return toast('操作失败：' + ((r && r.error) || '未知错误'), 'err');
  const receipt = (r.commandReceipt && typeof r.commandReceipt === 'object') ? r.commandReceipt : {};
  const target = receipt.targetAgent || opts.targetAgent || '';
  const agLabel = target ? role(target).label : '目标';
  const msgId = receipt.msgId || receipt.msg_id || '';
  let msg;
  if (action === 'approve_release') msg = '已批准合入上线，第 4 关 final_approval 已通过并唤醒' + agLabel;
  else if (action === 'reassign') msg = '已改派接力给 ' + agLabel + (msgId ? '（指令 #' + msgId + '）' : '');
  else if (action === 'changes_requested') msg = '已退回修改并唤醒 ' + agLabel + (msgId ? '（指令 #' + msgId + '）' : '');
  else if (action === 'cancel') msg = '已取消任务' + (msgId ? '（指令 #' + msgId + '）' : '');
  else msg = '已向 ' + agLabel + ' 发出指令' + (msgId ? ' #' + msgId : '');
  if (receipt.wake === false) msg += '（未触发唤醒）';
  toast(msg);
  if (EXT.getActivePanel() === 'collab') await refreshCollabOverview();
  return r;
}

async function submitCollabQuickDispatch() {
  const agent = collabQuickDispatchAgent;
  if (!agent) return null;
  if (collabQuickDispatchBusy) return null;
  const prompt = collabFieldValue('collabQuickDispatchInput');
  if (!prompt) return toast('请输入派活指令', 'err');
  collabQuickDispatchBusy = true;
  const roomId = (lastCollabOverview && lastCollabOverview.roomFilter) || currentRoom || 'main-group';
  const r = await api('/api/post', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId, content: '@' + agent + ' ' + prompt })
  });
  collabQuickDispatchBusy = false;
  if (!r || !r.ok) return toast('派活失败：' + ((r && r.error) || '未知错误'), 'err');
  const receipt = (r.commandReceipt && typeof r.commandReceipt === 'object') ? r.commandReceipt : {};
  const msgId = receipt.msgId || receipt.msg_id || r.msgId || '';
  collabQuickDispatchAgent = null;
  toast('已向 ' + role(agent).label + ' 发出派活指令' + (msgId ? ' #' + msgId : ''));
  if (collabRenderHost && lastCollabOverview) renderCollabView(collabRenderHost, lastCollabOverview);
  if (EXT.getActivePanel() === 'collab') await refreshCollabOverview();
  return r;
}

const COLLAB_VIEW_TABS = [
  ['overview', '总览'],
  ['tasks', '任务'],
  ['reviews', '验收'],
  ['resources', '资源'],
  ['more', '更多']
];
const COLLAB_REVIEW_STAGES = [
  ['self_test', '自测'],
  ['independent_review', '独立验收'],
  ['integration_review', '集成验收'],
  ['final_approval', '最终批准']
];
const COLLAB_GATE_STATUS = { passed: '通过', failed: '失败', changes_requested: '退回修改', pending: '待执行' };
const COLLAB_TIER_LABELS = { core_prod: 'L0 核心/生产', preauth_legacy_test: 'L1 预授权旧测试', claimed_by_other: 'L1 已占文件', shared_public: 'L2 公共文件', human_secret_prod: 'L3 人工/凭据/生产库' };
const COLLAB_TASK_FILTERS = [
  ['active', '全部活跃', ['dispatched', 'accepted', 'running', 'waiting', 'blocked', 'pending_review', 'changes_requested']],
  ['running', '执行中', ['dispatched', 'accepted', 'running']],
  ['blocked', '阻塞', ['blocked']],
  ['pending_review', '待验收', ['pending_review']],
  ['changes_requested', '退回修改', ['changes_requested']],
  ['done', '已完成', ['completed', 'cancelled']]
];
const COLLAB_SCOPE_LABELS = { current: '当前群聊', all: '全部群聊' };

function collabTaskTitle(t) {
  if (t && typeof t.title === 'string' && t.title.trim()) return t.title.trim();
  const raw = String((t && t.prompt) || '')
    .replace(/^\s*(?:【[^】]*】\s*)+/, '')
    .split(/\r?\n/)
    .map((x) => x.replace(/^\s*#{1,6}\s*/, '').trim())
    .find(Boolean) || '';
  return raw.slice(0, 60) || '未命名任务';
}

function collabTaskRowHtml(t) {
  const r = role(t.targetAgent);
  const title = collabTaskTitle(t);
  return '<button class="collab-row" type="button" data-collab-action="select-task" data-task-id="' + esc(t.taskId) + '" title="' + esc(title) + '">' +
    '<span class="collab-row-dot st-' + esc(t.stage || 'waiting') + '"></span>' +
    '<span class="collab-row-agent ' + r.cls + '">' + esc(r.label) + '</span>' +
    '<span class="collab-row-title">' + esc(title) + '</span>' +
    '<span class="collab-row-meta">' + esc(fmtElapsed(t.elapsedMs) || '') + '</span>' +
    '<span class="collab-row-stage">' + esc(TASK_STAGE_LABELS[t.stage] || t.stage || '') + '</span>' +
    '<span class="collab-row-arrow">›</span>' +
  '</button>';
}

function collabGatesHtml(gates) {
  const list = Array.isArray(gates) ? gates : [];
  return '<div class="collab-gates">' + COLLAB_REVIEW_STAGES.map(([key, label]) => {
    const g = list.find((x) => x && x.stage === key) || null;
    const st = g ? (g.status || 'pending') : 'pending';
    const commit = g && g.commitHash ? ' · ' + String(g.commitHash).slice(0, 7) : '';
    return '<span class="collab-gate st-' + esc(st) + '" title="' + esc((g && g.note) || '') + '">' + esc(label) + ' · ' + esc(COLLAB_GATE_STATUS[st] || st) + esc(commit) + '</span>';
  }).join('') + '</div>';
}

function collabProgressHtml(t) {
  const steps = ['已派发', '已接单', '执行中', '待验收'];
  let idx = 0;
  if (t.stage === 'completed') idx = 4;
  else if (t.stage === 'pending_review' || t.stage === 'changes_requested') idx = 3;
  else if (t.stage === 'running') idx = 2;
  else if (t.stage === 'accepted' || t.stage === 'blocked' || t.stage === 'waiting') idx = 1;
  return '<div class="collab-progress">' + steps.map((label, i) => '<span class="collab-progress-step' + (i < idx ? ' done' : (i === idx ? ' cur' : '')) + '">' + esc(label) + '</span>').join('<span class="collab-progress-sep">→</span>') + '</div>';
}

function collabDrawerHtml(t, data, now) {
  if (!t) return '';
  const r = role(t.targetAgent);
  const ctx = (t.taskContext && typeof t.taskContext === 'object') ? t.taskContext : {};
  const gates = Array.isArray(t.reviewGates) ? t.reviewGates : [];
  const fold = (key, label, body) => {
    const k = String(t.taskId || '') + ':' + key;
    const open = !!collabDrawerFolds[k];
    return '<details class="collab-detail" data-collab-drawer-fold="' + esc(k) + '"' + (open ? ' open' : '') + '><summary>' + esc(label) + '</summary><div class="collab-detail-body">' + body + '</div></details>';
  };
  const list = (arr) => (Array.isArray(arr) && arr.length)
    ? '<ul class="collab-list">' + arr.map((x) => '<li>' + esc(typeof x === 'string' ? x : JSON.stringify(x)) + '</li>').join('') + '</ul>'
    : '<div class="collab-sub">无</div>';
  const gateLines = gates.length
    ? gates.map((g) => '<div class="collab-gate-line"><span class="collab-badge st-' + esc(g.status || 'pending') + '">' + esc(COLLAB_REVIEW_STAGES.find((x) => x[0] === g.stage)?.[1] || g.stage) + '</span> ' +
        esc(g.commitHash ? String(g.commitHash).slice(0, 7) : '-') + (g.reviewer ? ' · ' + esc(role(g.reviewer).label) : '') +
        (g.note ? '<div class="collab-sub">意见：' + esc(g.note) + '</div>' : '') +
        (g.evidence && Object.keys(g.evidence).length ? '<div class="collab-meta">证据：' + esc(JSON.stringify(g.evidence)) + '</div>' : '') + '</div>').join('')
    : '<div class="collab-sub">尚无验收记录</div>';
  const reviewer = t.reviewerAgent || ctx.reviewerAgent || null;
  const targetTask = data && Array.isArray(data.tasks) ? data.tasks.find((x) => x.taskId === t.taskId) : null;
  const blockers = (Array.isArray(t.blockers) ? t.blockers : []).map((id) => {
    const bt = data && Array.isArray(data.tasks) ? data.tasks.find((x) => x.taskId === id) : null;
    return bt ? (id.slice(0, 8) + ' · ' + collabTaskTitle(bt)) : id;
  });
  if (Array.isArray(ctx.upstreamCommits)) for (const c of ctx.upstreamCommits) blockers.push('上游提交 ' + (typeof c === 'string' ? c : JSON.stringify(c)));
  const detailGoal = (ctx.goal ? '<div class="collab-sub">目标：' + esc(ctx.goal) + '</div>' : '') +
    '<pre class="collab-prompt-pre">' + esc(t.prompt || '（无提示词）') + '</pre>';
  const detailScope = '<div class="collab-meta">工作树：' + esc(ctx.worktreePath || t.worktreePath || '—') + ' · 分支：' + esc(ctx.branch || '—') + '</div>' +
    '<div class="collab-sub">写入范围：</div>' + list(ctx.writeScope) + '<div class="collab-sub">非目标：</div>' + list(ctx.nonGoals);
  const detailDeps = '<div class="collab-meta">协作状态：' + esc(t.collabState || '—') +
    (t.blockedReason ? ' · 阻塞原因：' + esc(t.blockedReason) : '') +
    (t.blockedOwner ? ' · 阻塞归属：' + esc(t.blockedOwner) : '') +
    (t.unblockCondition ? ' · 解阻条件：' + esc(t.unblockCondition) : '') + '</div>' +
    '<div class="collab-sub">上游依赖：</div>' + list(blockers);
  const detailEvidence = '<div class="collab-sub">验收命令：</div>' + list(ctx.verifyCommands) +
    '<div class="collab-meta">交付提交：' + esc(t.deliveryCommit || '—') + (t.deliverySummary ? ' · ' + esc(t.deliverySummary) : '') + '</div>' +
    (ctx.lastTestResult ? '<div class="collab-meta">最近测试：' + esc(JSON.stringify(ctx.lastTestResult)) + '</div>' : '') +
    '<div class="collab-sub">四关记录：</div>' + gateLines;
  const detailDecisions = '<div class="collab-sub">决策：</div>' + list(ctx.decisions) +
    '<div class="collab-sub">退回意见：</div>' + list(ctx.reviewFeedback) +
    (t.reviewNote ? '<div class="collab-sub">验收备注：' + esc(t.reviewNote) + '</div>' : '') +
    '<div class="collab-sub">提前停止规则：</div>' + list(ctx.earlyStopRules);
  const memoryHints = collabHintItems(Array.isArray(ctx.memoryHints) ? ctx.memoryHints : t.memoryHints);
  const skillHints = collabHintItems(Array.isArray(ctx.skillHints) ? ctx.skillHints : t.skillHints);
  const reassignAgents = (data && Array.isArray(data.agents) ? data.agents : [])
    .map((a) => (typeof a === 'string' ? a : (a && (a.agent || a.agentId))))
    .filter((a) => a && a !== t.targetAgent);
  const reassignOptions = reassignAgents.length
    ? reassignAgents.map((a) => '<option value="' + esc(a) + '">' + esc(role(a).label) + '</option>').join('')
    : '<option value="">无可改派 Agent</option>';
  const commandBarHtml = '<div class="collab-drawer-sec collab-command-bar"><div class="collab-drawer-sub">一键指挥</div>' +
    '<div class="collab-actions-row">' +
      '<button class="btn pri" type="button" data-collab-action="task-intervene" data-intervene-action="nudge" data-task-id="' + esc(t.taskId) + '">催办</button>' +
      '<button class="btn" type="button" data-collab-action="task-intervene" data-intervene-action="cancel" data-task-id="' + esc(t.taskId) + '">取消任务</button>' +
      '<button class="btn" type="button" data-collab-action="memory-candidate-open" data-task-id="' + esc(t.taskId) + '" data-campaign-id="' + esc(t.campaignId || '') + '">沉淀为共享记忆</button>' +
    '</div>' +
    '<div class="collab-actions-row collab-reassign-row">' +
      '<select id="collabReassignTarget" class="collab-input" aria-label="改派目标">' + reassignOptions + '</select>' +
      '<button class="btn" type="button" data-collab-action="task-intervene" data-intervene-action="reassign" data-task-id="' + esc(t.taskId) + '">改派接力</button>' +
    '</div>' +
    '<div class="collab-actions-row collab-changes-row">' +
      '<input id="collabReviewNote" class="collab-input" placeholder="退回原因或取消原因（可选）"/>' +
      '<button class="btn" type="button" data-collab-action="task-intervene" data-intervene-action="changes_requested" data-task-id="' + esc(t.taskId) + '">退回修改</button>' +
    '</div>' +
  '</div>';
  return '<aside class="collab-drawer" id="collabTaskDrawer" data-task-id="' + esc(t.taskId) + '">' +
    '<div class="collab-drawer-head"><div><div class="collab-drawer-title">' + esc(collabTaskTitle(t)) + '</div>' +
      '<div class="collab-meta">' + esc(r.label) + ' · ' + esc(TASK_STAGE_LABELS[t.stage] || t.stage || '') + ' · 耗时 ' + esc(fmtElapsed(t.elapsedMs) || '—') + '</div></div>' +
      '<button class="btn" type="button" data-collab-action="close-drawer">关闭</button></div>' +
    collabProgressHtml(t) +
    commandBarHtml +
    '<div class="collab-drawer-sec"><div class="collab-drawer-sub">四关验收</div>' + collabGatesHtml(gates) + '</div>' +
    '<div class="collab-drawer-sec"><div class="collab-drawer-sub">执行信息</div>' +
      '<div class="collab-meta">分支：' + esc(ctx.branch || '—') + ' · 基线：' + esc(ctx.baseCommit || '—') + ' · 验收人：' + esc(reviewer ? role(reviewer).label : '—') + '</div>' +
      '<div class="collab-meta">关联契约：' + esc((t.contractId || ctx.contractId || '—') + (t.contractVersion || ctx.contractVersion ? ' v' + (t.contractVersion || ctx.contractVersion) : '')) +
      ' · 模型：' + esc(t.model || '—') + ' · 房间：' + esc(t.roomTitle || t.roomId || '—') + '</div>' +
      (targetTask ? '' : '') +
    '</div>' +
    fold('goal', '任务目标与完整提示词', detailGoal) +
    fold('scope', '文件写入范围', detailScope) +
    fold('deps', '上下游依赖', detailDeps) +
    fold('evidence', '测试与交付证据', detailEvidence) +
    fold('decisions', '决策与退回记录', detailDecisions) +
    fold('memoryHints', '已注入记忆（' + memoryHints.length + '）', '<div data-hint-kind="memory">' + collabHintListHtml(memoryHints, '暂无命中历史记忆') + '</div>') +
    fold('skillHints', '已注入共享技能（' + skillHints.length + '）', '<div data-hint-kind="skill">' + collabHintListHtml(skillHints, '暂无命中共享技能') + '</div>') +
  '</aside>';
}

function collabAgentCardHtml(a, now) {
  const r = role(a.agent);
  const stLbl = AGENT_STATUS_LABELS[a.agentStatus] || a.agentStatus || '未知';
  const cur = a.currentTask;
  const sessionState = a.sessionState || 'idle';
  const isolated = sessionState === 'isolated';
  const sessionLabels = { idle: '空闲', running: '运行中', cancelling: '取消中', isolated: '隔离', recovering: '恢复中', offline: '离线' };
  return '<div class="collab-agent-card ' + r.cls + (isolated ? ' isolated' : '') + '">' +
    '<div class="collab-agent-top">' +
      '<span class="collab-agent-id">' + av(a.agent) + '<span>' + esc(r.label) + '</span></span>' +
      '<span><span class="collab-badge st-' + esc(a.agentStatus || 'offline') + '">' + esc(stLbl) + '</span> ' +
        '<span class="collab-badge st-' + esc(sessionState) + '">' + esc(sessionLabels[sessionState] || sessionState) + '</span>' +
        (a.heartbeatStale ? ' <span class="collab-badge st-stale">状态可能过期</span>' : '') + '</span>' +
    '</div>' +
    '<div class="collab-sub">' + (cur ? ('当前：' + esc(String(cur.prompt || cur.taskId || '').slice(0, 28)) + (cur.elapsedMs ? '（' + esc(fmtElapsed(cur.elapsedMs)) + '）' : '')) : '当前无活跃任务') + '</div>' +
    (isolated
      ? '<div class="collab-isolated">隔离原因：' + esc(a.isolatedReason || '会话处于隔离态') + ' · 等待任务：' + Number(a.waitingCount || 0) + '</div>' +
        '<div class="collab-actions-row">' +
          '<button class="btn" type="button" data-collab-action="recover-agent" data-agent="' + esc(a.agent) + '">恢复原会话</button>' +
          '<button class="btn" type="button" data-collab-action="new-session-agent" data-agent="' + esc(a.agent) + '">新建会话</button>' +
        '</div>'
      : '') +
    '<div class="collab-meta">最近活动：' + esc(fmtAgo(a.heartbeatAt, now)) + ' · 写入占用：' + Number(a.activeClaimCount || 0) + ' · 等待任务：' + Number(a.waitingCount || 0) + (a.bindingVersion ? ' · 绑定 v' + Number(a.bindingVersion) : '') + '</div>' +
  '</div>';
}

function collabClaimsHtml(claims, writeConflicts, now) {
  if (!claims.length) return '<div class="collab-sub">当前无活跃项目写入权占用</div>';
  const conflictIds = new Set();
  for (const c of writeConflicts) { if (c.claimId) conflictIds.add(c.claimId); if (c.conflictsWithClaimId) conflictIds.add(c.conflictsWithClaimId); }
  return '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>项目</th><th>写 Owner</th><th>分支 / 工作树</th><th>写域</th><th>资源档 / 决策级</th><th>状态</th></tr></thead><tbody>' +
    claims.map((c) => {
      const warns = Array.isArray(c.overlapWarnings) ? c.overlapWarnings : [];
      const scopeTxt = Array.isArray(c.scope) && c.scope.length ? c.scope.join(', ') : '*（整仓）';
      const tier = c.resourceTier || 'core_prod';
      return '<tr' + (conflictIds.has(c.claimId) ? ' class="collab-conflict-row"' : '') + '>' +
        '<td>' + esc(c.project) + (c.legacy ? ' <span class="collab-badge">旧租约</span>' : '') + '</td>' +
        '<td class="' + role(c.ownerAgent).cls + '">' + esc(role(c.ownerAgent).label) + '</td>' +
        '<td>' + esc(c.branch || '-') + '<div class="collab-meta">' + esc(c.worktreePath || c.repoPath || '-') + '</div></td>' +
        '<td>' + esc(scopeTxt) + '</td>' +
        '<td>' + esc(COLLAB_TIER_LABELS[tier] || tier) + '<div class="collab-meta">' + esc(c.decisionLevel || '—') + '</div></td>' +
        '<td>' +
          '<span class="collab-badge st-running">' + esc(c.status || 'active') + '</span>' +
          (c.heartbeatStale ? ' <span class="collab-badge st-stale">待确认（心跳过期）</span>' : '') +
          (warns.length ? ' <span class="collab-badge st-blocked">写域重叠预警(' + warns.length + ')</span>' : '') +
          '<div class="collab-meta">' + esc(fmtAgo(c.heartbeatAt, now)) + '</div>' +
        '</td>' +
      '</tr>';
    }).join('') + '</tbody></table></div>';
}

function collabContractsHtml(contracts, tasks, now) {
  if (!contracts.length) return '<div class="collab-sub">当前无已登记契约</div>';
  const statusLabels = { draft: '草稿', frozen: '已冻结', active: '生效中', superseded: '已替代' };
  return '<div class="collab-task-list">' + contracts.map((c) => {
    const affected = tasks.filter((t) => t.contractId === c.contractId).map((t) => collabTaskTitle(t));
    const tests = Array.isArray(c.acceptanceTests) ? c.acceptanceTests : [];
    return '<div class="collab-task-row">' +
      '<div class="collab-task-top"><span><strong>' + esc(c.contractId) + '</strong> <span class="collab-badge">v' + Number(c.version || 1) + '</span> ' +
        '<span class="collab-badge ' + (c.status === 'frozen' ? 'st-completed' : 'st-pending_review') + '">' + esc(statusLabels[c.status] || c.status || 'draft') + '</span></span>' +
        '<span class="collab-meta">' + esc(fmtAgo(c.updatedAt || c.createdAt, now)) + '</span></div>' +
      '<div class="collab-sub">' + esc(c.summary || '无摘要') + '</div>' +
      '<div class="collab-meta">Owner：' + esc(c.owner || '—') + ' · 基线 ' + esc(c.baseCommit ? String(c.baseCommit).slice(0, 7) : '—') +
        ' · 冻结提交 ' + esc(c.frozenCommit ? String(c.frozenCommit).slice(0, 7) : '—') + ' · 测试门禁 ' + tests.length + ' 项' +
        (affected.length ? ' · 受影响任务：' + esc(affected.join(' / ')) : '') + '</div>' +
    '</div>';
  }).join('') + '</div>';
}

function collabBroadcastHtml(broadcasts, now) {
  if (!broadcasts.length) return '<div class="collab-sub">暂无全员广播记录</div>';
  return '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>消息</th><th>房间 / 发起人</th><th>回执进度</th><th>各成员状态</th></tr></thead><tbody>' +
    broadcasts.slice(0, 10).map((b) => '<tr>' +
      '<td>#' + esc(b.msgId) + '<div class="collab-meta">' + esc(b.preview || '') + '</div></td>' +
      '<td>' + esc(b.roomTitle || b.roomId) + '<div class="collab-meta">' + esc(role(b.sender).label) + ' · ' + esc(fmtAgo(b.createdAt, now)) + '</div></td>' +
      '<td>已确认 ' + Number(b.ackedCount || 0) + '/' + Number(b.totalRecipients || 0) + (b.failedCount ? '（失败 ' + Number(b.failedCount) + '）' : '') + '</td>' +
      '<td>' + (Array.isArray(b.recipients) ? b.recipients : []).map((r) => '<span class="collab-badge st-' + esc(r.stage) + '">' + esc(role(r.agent).label) + ':' + esc(RECEIPT_STAGE_LABELS[r.stage] || r.stage) + '</span> ').join('') + '</td>' +
    '</tr>').join('') + '</tbody></table></div>';
}

function collabDeliveriesHtml(deliveries, now) {
  if (!deliveries.length) return '<div class="collab-sub">暂无逐人投递账本记录</div>';
  return '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>消息</th><th>房间</th><th>Agent</th><th>投递</th><th>唤醒</th><th>已确认</th><th>原因 / 时间</th></tr></thead><tbody>' +
    deliveries.slice(0, 50).map((d) => '<tr>' +
      '<td>#' + esc(d.msgId) + '</td><td>' + esc(d.roomId || '—') + '</td><td>' + esc(role(d.agent).label) + '</td>' +
      '<td><span class="collab-badge st-' + esc(d.deliveryStatus || 'queued') + '">' + esc(d.deliveryStatus || 'queued') + '</span></td>' +
      '<td><span class="collab-badge">' + esc(d.wakeupStatus || 'none') + '</span></td>' +
      '<td>' + (d.acked ? '是' : '否') + '</td>' +
      '<td><div class="collab-meta">' + esc(d.reason || '—') + ' · ' + esc(fmtAgo(d.updatedAt || d.deliveredAt, now)) + '</div></td>' +
    '</tr>').join('') + '</tbody></table></div>';
}

function collabIssuesHtml(issues) {
  const form = collabIssueFormOpen
    ? '<div class="collab-inline-form">' +
        '<input id="cfModule" placeholder="受影响模块（如 broker/board_http）"/>' +
        '<input id="cfTitle" placeholder="问题标题"/>' +
        '<select id="cfCategory"><option value="workflow">协作流程</option><option value="bug">故障</option><option value="feature">功能建议</option><option value="env">环境问题</option></select>' +
        '<select id="cfPriority"><option value="P0">P0</option><option value="P1" selected>P1</option><option value="P2">P2</option><option value="P3">P3</option></select>' +
        '<textarea id="cfPhenomenon" placeholder="现象与复现证据（自动脱敏凭据）"></textarea>' +
        '<div class="collab-actions-row"><button class="btn pri" type="button" data-collab-action="submit-issue">提交问题</button><button class="btn" type="button" data-collab-action="toggle-issue-form">取消</button></div>' +
      '</div>'
    : '';
  return '<div class="collab-sec"><div class="collab-sec-head"><span>协作问题反馈中心（CF · 共 ' + issues.length + ' 项）</span>' +
    '<button class="btn" type="button" data-collab-action="toggle-issue-form">' + (collabIssueFormOpen ? '收起表单' : '+ 登记问题') + '</button></div>' +
    form +
    (issues.length
      ? '<div class="collab-task-list">' + issues.slice(0, 15).map((iss) => {
          const sim = Array.isArray(iss.similarIssues) ? iss.similarIssues : [];
          return '<div class="collab-task-row">' +
            '<div class="collab-task-top">' +
              '<span><span class="collab-badge st-' + esc(iss.priority) + '">' + esc(iss.priority) + '</span> ' +
              '<span class="collab-badge st-' + esc(iss.status) + '">' + esc(ISSUE_STATUS_LABELS[iss.status] || iss.status) + '</span> ' +
              '<strong>' + esc(iss.issueId) + ' · ' + esc(iss.title) + '</strong></span>' +
              '<span class="collab-meta">' + esc(iss.module) + ' · 发生 ' + Number(iss.occurrenceCount || 1) + ' 次 · 证据 ' + (Array.isArray(iss.reports) ? iss.reports.length : 0) + ' 份</span>' +
            '</div>' +
            (iss.reports && iss.reports.length ? '<div class="collab-sub">' + esc(iss.reports[0].phenomenon) + '</div>' : '') +
            (sim.length ? '<div class="collab-actions-row"><span class="collab-meta">疑似重复：</span>' + sim.slice(0, 2).map((m) =>
              '<button class="btn" type="button" data-collab-action="merge-issue" data-issue-id="' + esc(iss.issueId) + '" data-target-id="' + esc(m.issueId) + '">确认合并至 ' + esc(m.issueId) + '</button>'
            ).join('') + '</div>' : '') +
            '<div class="collab-actions-row">' +
              (iss.status === 'open' ? '<button class="btn" type="button" data-collab-action="issue-action" data-manage-action="update" data-status="in_progress" data-issue-id="' + esc(iss.issueId) + '">转处理中</button>' : '') +
              (iss.status === 'in_progress' ? '<button class="btn" type="button" data-collab-action="issue-action" data-manage-action="update" data-status="pending_verify" data-issue-id="' + esc(iss.issueId) + '">提交复验</button>' : '') +
              (iss.status !== 'closed'
                ? '<button class="btn pri" type="button" data-collab-action="issue-action" data-manage-action="update" data-status="closed" data-issue-id="' + esc(iss.issueId) + '">关闭</button>'
                : '<button class="btn" type="button" data-collab-action="issue-action" data-manage-action="update" data-status="open" data-issue-id="' + esc(iss.issueId) + '">复发重开</button>') +
            '</div>' +
          '</div>';
        }).join('') + '</div>'
      : '<div class="collab-sub">当前暂无协作问题记录</div>') +
  '</div>';
}

function collabFoldHtml(key, label, body) {
  const open = !!collabOpenFolds[key];
  return '<details class="collab-fold" data-collab-fold="' + esc(key) + '"' + (open ? ' open' : '') + '><summary>' + esc(label) + '</summary><div class="collab-detail-body">' + body + '</div></details>';
}

/* ===== P4 · 活动长任务编排 / 图形化任务进度 / 实时派活拓扑 ===== */
const COLLAB_PROG_STEPS = [['dispatch', '派活'], ['execute', '执行'], ['review', '验收'], ['merge', '合入']];
const COLLAB_PROG_STATE_LABELS = { done: '已完成', current: '进行中', failed: '受阻/退回', pending: '未开始' };
const COLLAB_CAMPAIGN_STATUS = { active: '进行中', paused: '已暂停', completed: '已完成', archived: '已归档' };
const COLLAB_STEP_STATUS = { pending: '未开始', running: '执行中', reviewing: '待验收', changes_requested: '退回修改', blocked: '受阻', completed: '已完成', archived: '已归档', failed: '失败' };
const COLLAB_PHASE_STATUS = { pending: '待开始', running: '进行中', reviewing: '待验收', changes_requested: '退回修改', blocked: '受阻', completed: '已完成', archived: '已归档' };
const COLLAB_TOPO_STATUS = {
  isolated: ['隔离', '#D26A3F'], blocked: ['受阻', '#C0504D'], reviewing: ['验收中', '#8E6BB8'],
  working: ['执行中', '#3F8FD0'], idle: ['空闲', '#5A9A4A'], offline: ['离线', '#8A7A64']
};
const COLLAB_TOPO_EDGES = {
  dispatch: { label: '派活', color: '#3F8FD0', dash: '7 5' },
  review: { label: '待验', color: '#8E6BB8', dash: '3 4' },
  blocked: { label: '阻塞', color: '#C0504D', dash: '2 4' }
};

function collabCampaigns(data) {
  return data && Array.isArray(data.campaigns) ? data.campaigns.filter((c) => c && c.campaignId) : [];
}

function collabProgHtml(segments, extraCls) {
  return '<span class="collab-prog' + (extraCls ? ' ' + extraCls : '') + '" role="img" aria-label="任务进度">' +
    COLLAB_PROG_STEPS.map(([key, label], i) => {
      const st = (segments && segments[i]) || 'pending';
      return '<span class="collab-prog-seg st-' + esc(st) + '" data-prog="' + key + '" title="' + esc(label + '：' + (COLLAB_PROG_STATE_LABELS[st] || st)) + '">' +
        '<i></i><b>' + esc(label) + '</b></span>';
    }).join('') + '</span>';
}

function collabTaskSegments(t) {
  const stage = String((t && t.stage) || '');
  const collab = String((t && t.collabState) || '');
  if (stage === 'cancelled' || stage === 'failed') return ['failed', 'failed', 'failed', 'failed'];
  const dispatched = ['accepted', 'running', 'blocked', 'pending_review', 'changes_requested', 'completed'].includes(stage) ||
    ['accepted', 'running', 'reviewing', 'integrated'].includes(collab);
  const dispatch = dispatched ? 'done' : ((['waiting', 'dispatched', 'queued'].includes(stage) || !stage) ? 'current' : 'done');
  let exec = 'pending';
  if (['accepted', 'running'].includes(stage)) exec = 'current';
  else if (stage === 'blocked') exec = 'failed';
  else if (['pending_review', 'changes_requested', 'completed'].includes(stage)) exec = 'done';
  let review = 'pending';
  if (stage === 'pending_review' || collab === 'reviewing') review = 'current';
  else if (stage === 'changes_requested') review = 'failed';
  else if (stage === 'completed') review = 'done';
  const merged = Boolean(t && (t.mergedAt || t.integratedAt || t.mergeCommit || t.integratedCommit ||
    collab === 'integrated' || stage === 'integrated' || t.deliveryStatus === 'merged'));
  const merge = merged ? 'done' : (stage === 'completed' ? 'current' : 'pending');
  return [dispatch, exec, review, merge];
}

function collabTaskProgressRowHtml(t) {
  const r = role(t.targetAgent);
  const title = collabTaskTitle(t);
  const segs = collabTaskSegments(t);
  const elapsed = fmtElapsed(Number(t.elapsedMs) || 0);
  return '<button class="collab-task-prog ' + r.cls + '" type="button" data-collab-action="select-task" data-task-id="' + esc(t.taskId) + '" title="' + esc(title) + '">' +
    '<span class="collab-row-dot st-' + esc(t.stage || 'waiting') + '"></span>' +
    '<span class="camp-av sm ' + r.cls + '" title="' + esc(r.label) + '">' + av(t.targetAgent) + '</span>' +
    '<span class="collab-prog-title">' + esc(title) + '</span>' +
    collabProgHtml(segs, 'inline') +
    '<span class="collab-prog-timer" title="已耗时">⏱ ' + esc(elapsed || '0s') + '</span>' +
    '<span class="collab-prog-arrow">›</span>' +
  '</button>';
}

function collabStepMeta(step) {
  const st = step && step.status ? String(step.status) : 'pending';
  return { status: st, label: COLLAB_STEP_STATUS[st] || st };
}

function collabStepCardHtml(campaign, phase, step, data) {
  const tasks = data && Array.isArray(data.tasks) ? data.tasks : [];
  const linked = tasks.find((t) => t && t.campaignId === campaign.campaignId && t.phaseKey === phase.key && t.stepKey === step.key) ||
    (step.taskId ? tasks.find((t) => t && t.taskId === step.taskId) : null) || null;
  const meta = collabStepMeta(step);
  const dispatcher = step.dispatcherAgent || step.originAgent || campaign.coordinatorAgent || null;
  const executor = step.ownerAgent || step.targetAgent || step.executorAgent || (linked && linked.targetAgent) || null;
  const reviewer = step.reviewerAgent || (linked && linked.reviewerAgent) || null;
  const segs = linked ? collabTaskSegments(linked)
    : (meta.status === 'completed' ? ['done', 'done', 'done', 'done']
      : meta.status === 'pending' ? ['pending', 'pending', 'pending', 'pending']
        : ['done', 'current', 'pending', 'pending']);
  const elapsed = fmtElapsed(Number((linked && linked.elapsedMs) || step.elapsedMs || 0));
  const mergedCommit = step.mergedCommit || step.integrationCommit ||
    (linked && (linked.collabState === 'integrated' || linked.stage === 'integrated' || linked.mergedAt) ? linked.deliveryCommit : null) || null;
  const actor = (label, agent, cls) => '<span class="camp-actor ' + cls + '"><span class="camp-actor-role">' + esc(label) + '</span>' +
    (agent ? '<span class="camp-av ' + role(agent).cls + '" title="' + esc(role(agent).label) + '">' + av(agent) + '</span><span class="camp-actor-name">' + esc(role(agent).label) + '</span>'
      : '<span class="camp-actor-name camp-actor-none">—</span>') + '</span>';
  return '<div class="camp-step-card st-' + esc(meta.status) + '" data-step-key="' + esc(step.key || '') + '">' +
    '<div class="camp-step-head"><span class="camp-step-title">' + esc(step.title || step.key || '步骤') + '</span>' +
      '<span class="collab-badge st-' + esc(meta.status) + '">' + esc(meta.label) + '</span>' +
      (linked ? '<button class="btn camp-step-open" type="button" data-collab-action="select-task" data-task-id="' + esc(linked.taskId) + '">查看任务 ›</button>' : '') +
    '</div>' +
    (step.goal ? '<div class="camp-step-goal">' + esc(step.goal) + '</div>' : '') +
    '<div class="camp-step-actors">' + actor('派活', dispatcher, 'is-dispatch') + '<span class="camp-arrow">→</span>' + actor('执行', executor, 'is-exec') + '<span class="camp-arrow">⇢</span>' + actor('验收', reviewer, 'is-review') + '</div>' +
    '<div class="camp-step-progress">' + collabProgHtml(segs, 'inline') +
      '<span class="collab-prog-timer" title="已耗时">⏱ ' + esc(elapsed || '0s') + '</span>' +
      (mergedCommit ? '<span class="camp-merged">已合入 ' + esc(String(mergedCommit).slice(0, 7)) + '</span>' : '') +
    '</div>' +
  '</div>';
}

function collabCampaignPhaseBarHtml(campaign, selectedPhaseKey) {
  const phases = Array.isArray(campaign.phases) ? campaign.phases : [];
  if (!phases.length) return '';
  const currentKey = campaign.currentPhaseKey;
  return '<div class="camp-phases" role="tablist" aria-label="活动阶段进度">' + phases.map((p, i) => {
    const st = p.status || 'pending';
    const isSelected = p.key === selectedPhaseKey;
    const isCurrent = p.key === currentKey;
    const done = st === 'completed';
    return '<div class="camp-phase-node st-' + esc(st) + (isSelected ? ' on' : '') + (isCurrent ? ' is-current' : '') + '" role="tab" aria-selected="' + (isSelected ? 'true' : 'false') + '" data-collab-action="select-phase" data-phase-key="' + esc(p.key) + '" title="' + esc(p.title || p.key) + '">' +
      '<span class="camp-phase-num">' + (done ? '✓' : String(i + 1)) + '</span>' +
      '<span class="camp-phase-text"><span class="camp-phase-title">' + esc(p.title || p.key) + '</span>' +
        '<span class="camp-phase-status">' + esc(COLLAB_PHASE_STATUS[st] || st) + '</span></span>' +
      (isCurrent ? '<span class="camp-phase-flag">当前</span>' : '') +
    '</div>' + (i < phases.length - 1 ? '<span class="camp-phase-link' + (done ? ' done' : '') + '"></span>' : '');
  }).join('') + '</div>';
}

function collabCampaignsHtml(data, now) {
  const campaigns = collabCampaigns(data);
  const selected = campaigns.find((c) => c.campaignId === collabSelectedCampaignId) || campaigns[0] || null;
  const phaseList = selected && Array.isArray(selected.phases) ? selected.phases : [];
  const phase = (collabSelectedPhaseKey ? phaseList.find((p) => p.key === collabSelectedPhaseKey) : null) ||
    (selected ? (phaseList.find((p) => p.key === selected.currentPhaseKey) || phaseList[0] || null) : null);
  const campaignOpts = campaigns.map((c) => '<option value="' + esc(c.campaignId) + '"' + (selected && c.campaignId === selected.campaignId ? ' selected' : '') + '>' +
    esc(c.title || c.campaignId) + ' · v' + Number(c.version || 1) + '</option>').join('');
  let bodyHtml = '';
  if (!selected) {
    bodyHtml = '<div class="collab-sub">暂无活动长任务 · 点击「＋ 创建活动」编排阶段与步骤</div>';
  } else {
    const status = selected.status || 'active';
    const coordRole = role(selected.coordinatorAgent);
    const pct = Math.max(0, Math.min(100, Number(selected.progressPct) || 0));
    const steps = phase && Array.isArray(phase.steps) ? phase.steps : [];
    const stepsHtml = steps.length
      ? '<div class="camp-steps">' + steps.map((s) => collabStepCardHtml(selected, phase, s, data)).join('') + '</div>'
      : '<div class="collab-sub">' + (phase ? '当前阶段尚未编排步骤' : '尚未编排阶段，点击「编辑活动」添加') + '</div>';
    bodyHtml =
      '<div class="camp-card" data-campaign-id="' + esc(selected.campaignId) + '">' +
        '<div class="camp-card-head">' +
          '<div class="camp-card-title">' + esc(selected.title || selected.campaignId) +
            ' <span class="collab-badge st-' + esc(status) + '">' + esc(COLLAB_CAMPAIGN_STATUS[status] || status) + '</span>' +
            ' <span class="collab-badge">v' + Number(selected.version || 1) + '</span></div>' +
          '<button class="btn" type="button" data-collab-action="campaign-edit" data-campaign-id="' + esc(selected.campaignId) + '">编辑活动</button>' +
        '</div>' +
        (selected.goal ? '<div class="camp-goal">' + esc(selected.goal) + '</div>' : '') +
        '<div class="camp-coord">' +
          '<span class="camp-coord-avatar ' + coordRole.cls + '">' + av(selected.coordinatorAgent) + '</span>' +
          '<span class="camp-coord-text">协调者：<strong>' + esc(coordRole.label) + '</strong></span>' +
          '<span class="camp-coord-tag" title="协调者可自动汇集与派活">总控 · 自动派活</span>' +
          '<span class="camp-coord-meta">房间 ' + esc(selected.roomId || '—') + ' · 更新 ' + esc(fmtAgo(selected.updatedAt, now) || '—') + '</span>' +
        '</div>' +
        '<div class="camp-progress-line" title="活动完成度 ' + pct + '%"><span class="camp-progress-fill" style="width:' + pct + '%"></span><span class="camp-progress-pct">' + pct + '%</span></div>' +
        collabCampaignPhaseBarHtml(selected, phase ? phase.key : null) +
        (phase ? '<div class="camp-phase-detail"><div class="camp-phase-detail-head"><span>阶段：' + esc(phase.title || phase.key) + '</span><span class="collab-meta">' + esc(steps.length + ' 个步骤') + '</span></div>' + stepsHtml + '</div>'
          : (phaseList.length ? '' : '<div class="collab-sub">尚未编排阶段，点击「编辑活动」添加</div>')) +
      '</div>';
  }
  return '<div class="collab-sec camp-sec" id="collabCampaignSection">' +
    '<div class="collab-sec-head"><span>活动长任务 <span class="collab-meta">协调者总控 · 阶段编排与进度</span></span>' +
      '<span class="camp-toolbar">' +
        (campaigns.length ? '<select id="collabCampaignSelect" class="camp-select" aria-label="切换活动">' + campaignOpts + '</select>' : '') +
        '<button class="btn pri" type="button" data-collab-action="campaign-create">＋ 创建活动</button>' +
      '</span></div>' +
    bodyHtml +
  '</div>';
}

function cleanTopoTaskTitle(raw) {
  let s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // 过滤“所属长任务：camp-xxx”模板段，避免把长任务 ID 当任务标题展示
  s = s.replace(/所属长任务\s*[:：]\s*[A-Za-z0-9_-]+/g, ' ').trim();
  // 过滤开头的【...】模板前缀
  s = s.replace(/^(?:【[^】]{0,24}】\s*)+/, '');
  return s.replace(/^[\s·\-—|｜:：]+|[\s·\-—|｜:：]+$/g, '').replace(/\s+/g, ' ').trim();
}

function truncateTopoText(s, max) {
  const str = String(s == null ? '' : s).trim();
  if (!str) return '';
  if (str.length <= max) return str;
  return str.slice(0, Math.max(1, max - 1)) + '…';
}

function topoRowXs(count, W) {
  if (count <= 0) return [];
  if (count === 1) return [Math.round(W / 2)];
  const gap = count > 3 ? 32 : 64;
  const CW = 180;
  const total = count * CW + (count - 1) * gap;
  const margin = Math.max(24, (W - total) / 2);
  const xs = [];
  for (let i = 0; i < count; i++) xs.push(Math.round(margin + CW / 2 + i * (CW + gap)));
  return xs;
}

function collabTopologyHtml(data) {
  const topo = data && data.liveTopology && typeof data.liveTopology === 'object' ? data.liveTopology : null;
  const nodes = topo && Array.isArray(topo.nodes) ? topo.nodes.filter((n) => n && n.agent) : [];
  if (!nodes.length) return '';
  const edges = topo && Array.isArray(topo.edges) ? topo.edges : [];
  const coordinators = new Set(Array.isArray(topo.coordinators) ? topo.coordinators : []);
  const isCoordNode = (n) => Boolean(n.isCoordinator || coordinators.has(n.agent));
  const coordNodes = nodes.filter(isCoordNode);
  const execNodes = nodes.filter((n) => !isCoordNode(n));
  const maxRow = Math.max(1, coordNodes.length, execNodes.length);
  const W = maxRow > 3 ? (maxRow * 180 + (maxRow - 1) * 32 + 48) : 720;
  const H = 400;
  const topY = 104, bottomY = 268, soloY = 200;
  const hasBoth = coordNodes.length > 0 && execNodes.length > 0;
  const pos = new Map();
  const placeRow = (list, y) => {
    const xs = topoRowXs(list.length, W);
    list.forEach((n, i) => pos.set(n.agent, { x: xs[i], y, node: n }));
  };
  if (coordNodes.length) placeRow(coordNodes, hasBoth ? topY : soloY);
  if (execNodes.length) placeRow(execNodes, hasBoth ? bottomY : soloY);
  // 卡片外框：x±90，y-58 ~ y+64；连线锚点精确落在卡片边缘
  const CARD_HW = 90, CARD_UP = 58, CARD_DOWN = 64;
  const rectExit = (from, to) => {
    const dx = to.x - from.x, dy = to.y - from.y;
    if (!dx && !dy) return { x: from.x, y: from.y };
    const tx = dx !== 0 ? CARD_HW / Math.abs(dx) : Infinity;
    const ty = dy !== 0 ? ((dy > 0 ? CARD_DOWN : CARD_UP) / Math.abs(dy)) : Infinity;
    const t = Math.min(tx, ty);
    return { x: from.x + dx * t, y: from.y + dy * t };
  };
  const markers = Object.entries(COLLAB_TOPO_EDGES).map(([kind, cfg]) =>
    '<marker id="topoArrow-' + kind + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="' + cfg.color + '"/></marker>'
  ).join('');
  const edgeSvg = edges.map((e, idx) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) return '';
    const cfg = COLLAB_TOPO_EDGES[e.kind] || COLLAB_TOPO_EDGES.dispatch;
    const kind = COLLAB_TOPO_EDGES[e.kind] ? e.kind : 'dispatch';
    const s = rectExit(a, b), t = rectExit(b, a);
    const dx = t.x - s.x, dy = t.y - s.y, len = Math.hypot(dx, dy) || 1;
    const px = -dy / len, py = dx / len;
    const dir = idx % 2 === 0 ? 1 : -1;
    const bend = (14 + (idx % 3) * 7) * dir;
    const c1x = s.x + dx / 3 + px * bend, c1y = s.y + dy / 3 + py * bend;
    const c2x = s.x + (dx * 2) / 3 + px * bend, c2y = s.y + (dy * 2) / 3 + py * bend;
    const lx = (s.x + t.x) / 2 + px * bend * 0.75, ly = (s.y + t.y) / 2 + py * bend * 0.75;
    const fullLabel = cfg.label + ' · ' + (e.label || (role(e.from).label + '→' + role(e.to).label));
    const pillW = Math.max(46, cfg.label.length * 14 + 18);
    return '<g class="topo-edge-group">' +
      '<path class="topo-edge topo-edge-' + esc(kind) + '" data-edge="' + esc(kind) + '" data-from="' + esc(e.from) + '" data-to="' + esc(e.to) + '" d="M' + s.x.toFixed(1) + ' ' + s.y.toFixed(1) + ' C' + c1x.toFixed(1) + ' ' + c1y.toFixed(1) + ' ' + c2x.toFixed(1) + ' ' + c2y.toFixed(1) + ' ' + t.x.toFixed(1) + ' ' + t.y.toFixed(1) + '" fill="none" stroke="' + cfg.color + '" stroke-width="2.2" stroke-dasharray="' + cfg.dash + '" marker-end="url(#topoArrow-' + kind + ')">' +
        '<title>' + esc(fullLabel) + '</title></path>' +
      '<g class="topo-edge-label topo-edge-label-' + esc(kind) + '" data-edge-label="' + esc(kind) + '" transform="translate(' + lx.toFixed(1) + ',' + ly.toFixed(1) + ')" pointer-events="none">' +
        '<rect class="topo-edge-pill" x="' + (-pillW / 2).toFixed(1) + '" y="-10" width="' + pillW.toFixed(1) + '" height="20" rx="10" stroke="' + cfg.color + '" stroke-width="1.5"/>' +
        '<text class="topo-edge-text" x="0" y="4" text-anchor="middle" fill="' + cfg.color + '">' + esc(cfg.label) + '</text>' +
      '</g></g>';
  }).join('');
  const nodeSvg = nodes.map((n, i) => {
    const p = pos.get(n.agent);
    const r = role(n.agent);
    const isCoord = isCoordNode(n);
    const statusKey = COLLAB_TOPO_STATUS[n.status] ? n.status : (n.sessionState === 'isolated' ? 'isolated' : 'idle');
    const statusMeta = COLLAB_TOPO_STATUS[statusKey];
    const statusColor = statusMeta[1];
    const statusLabel = statusMeta[0];
    const isolated = n.sessionState === 'isolated' || statusKey === 'isolated';
    const img = r.img;
    const clipId = 'topoClip' + i;
    const taskTitle = cleanTopoTaskTitle(n.currentTaskTitle);
    const elapsed = fmtElapsed(Number(n.elapsedMs) || 0);
    const roleLbl = n.roleLabel || (isCoord ? '协调者' : '执行者');
    const isoReason = String(n.isolatedReason || '会话隔离');
    const taskShort = truncateTopoText(taskTitle, isolated && elapsed ? 7 : 11);
    let taskLine = '';
    if (isolated) taskLine = taskShort ? (taskShort + (elapsed ? ' · ' + elapsed : '')) : (elapsed ? '耗时 ' + elapsed : '');
    else taskLine = taskShort;
    let footerHtml = '';
    if (isolated) footerHtml = '<text class="topo-iso" x="0" y="51" text-anchor="middle">隔离 · ' + esc(isoReason.slice(0, 12)) + '</text>';
    else if (elapsed) footerHtml = '<text class="topo-time" x="0" y="51" text-anchor="middle">耗时 ' + esc(elapsed) + '</text>';
    const pillTextLen = String(roleLbl).length + String(statusLabel).length + 3;
    const pillW = Math.max(84, Math.min(168, 20 + pillTextLen * 11));
    const titleFull = r.label + ' · ' + statusLabel + (isCoord ? ' · 协调者' : '') + (taskTitle ? ' · ' + taskTitle : '') + (elapsed ? ' · ' + elapsed : '') + (isolated ? ' · 隔离：' + isoReason : '');
    const clickable = statusKey !== 'offline';
    const dispatchTitle = clickable ? '<title>点击向 ' + esc(r.label) + ' 快捷派活</title>' : '';
    return '<g class="topo-node st-' + esc(statusKey) + (isCoord ? ' is-coordinator' : '') + (isolated ? ' is-isolated' : '') + (clickable ? ' is-clickable' : '') + '"' +
      ' role="' + (clickable ? 'button' : 'img') + '"' + (clickable ? ' tabindex="0" data-collab-action="topo-dispatch"' : '') +
      ' data-agent="' + esc(n.agent) + '" data-status="' + esc(statusKey) + '" transform="translate(' + p.x + ',' + p.y + ')">' +
      '<title>' + esc(titleFull) + '</title>' +
      (isCoord ? '<rect class="topo-halo" x="-98" y="-68" width="196" height="136" rx="22" fill="none" stroke="#D8A63A" stroke-width="2.5" stroke-dasharray="5 4"/><text class="topo-crown" x="0" y="-64" text-anchor="middle">👑</text>' : '') +
      '<rect class="topo-card" x="-90" y="-58" width="180" height="122" rx="14" stroke-width="2"/>' +
      '<path class="topo-card-stripe" d="M -76 -58 H 76" stroke="' + statusColor + '" stroke-width="4" stroke-linecap="round" opacity="0.8"/>' +
      '<circle class="topo-node-ring" cx="0" cy="-36" r="15" fill="var(--topo-node-bg, #FFFDF7)" stroke="' + statusColor + '" stroke-width="' + (isolated ? '3.5' : '2.5') + '"' + (isolated ? ' stroke-dasharray="4 3"' : '') + '/>' +
      '<clipPath id="' + clipId + '"><circle cx="0" cy="-36" r="12"/></clipPath>' +
      (img ? '<image href="' + esc(img) + '" x="-12" y="-48" width="24" height="24" preserveAspectRatio="xMidYMid slice" clip-path="url(#' + clipId + ')"/>'
        : '<text class="topo-initial" x="0" y="-31" text-anchor="middle" font-size="14" font-weight="700" fill="#7A3418">' + esc(r.label.slice(0, 1)) + '</text>') +
      '<circle class="topo-status-dot" cx="11" cy="-25" r="4.5" fill="' + statusColor + '" stroke="#FFFDF7" stroke-width="1.5"/>' +
      '<text class="topo-name" x="0" y="-3" text-anchor="middle">' + esc(r.label) + '</text>' +
      '<rect class="topo-status-pill" x="' + (-pillW / 2).toFixed(1) + '" y="4" width="' + pillW.toFixed(1) + '" height="18" rx="9" fill="' + statusColor + '" fill-opacity="0.13" stroke="' + statusColor + '" stroke-width="1" stroke-opacity="0.5"/>' +
      '<text class="topo-role" x="0" y="17" text-anchor="middle" fill="' + statusColor + '">' + esc(roleLbl) + ' · ' + esc(statusLabel) + '</text>' +
      (taskLine ? '<text class="topo-task" x="0" y="35" text-anchor="middle">' + esc(taskLine) + '</text>' : '') +
      footerHtml +
      (clickable ? '<g class="topo-dispatch-btn" data-collab-action="topo-dispatch" data-agent="' + esc(n.agent) + '" transform="translate(78,-44)">' +
        dispatchTitle + '<circle r="10" cx="0" cy="0"/><text x="0" y="4" text-anchor="middle" font-size="13" font-weight="700">+</text></g>' : '') +
    '</g>';
  }).join('');
  const legend = '<span class="topo-legend-item"><i style="background:' + COLLAB_TOPO_EDGES.dispatch.color + '"></i>' + COLLAB_TOPO_EDGES.dispatch.label + '</span>' +
    '<span class="topo-legend-item"><i style="background:' + COLLAB_TOPO_EDGES.review.color + '"></i>' + COLLAB_TOPO_EDGES.review.label + '</span>' +
    '<span class="topo-legend-item"><i style="background:' + COLLAB_TOPO_EDGES.blocked.color + '"></i>' + COLLAB_TOPO_EDGES.blocked.label + '</span>' +
    '<span class="topo-legend-item"><i style="background:#D8A63A"></i>协调者光环</span>';
  return '<div class="collab-sec collab-topo-sec" id="collabTopologySection">' +
    '<div class="collab-sec-head"><span>实时派活拓扑 <span class="collab-meta">节点 ' + nodes.length + ' · 连线 ' + edges.length + '</span></span></div>' +
    '<div class="collab-topo-wrap"><svg class="collab-topo-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="实时派活拓扑">' +
      '<defs>' + markers + '</defs>' +
      edgeSvg + nodeSvg +
    '</svg></div>' +
    '<div class="collab-topo-legend">' + legend + '</div>' +
  '</div>';
}

function campaignDraftFromCampaign(c) {
  const phases = (Array.isArray(c.phases) ? c.phases : []).map((p, pi) => ({
    key: p.key || ('phase-' + (pi + 1)), title: p.title || '',
    steps: (Array.isArray(p.steps) ? p.steps : []).map((s, si) => ({
      key: s.key || ('step-' + (si + 1)), title: s.title || '', goal: s.goal || '',
      taskId: s.taskId || (Array.isArray(s.tasks) && s.tasks[0] && s.tasks[0].taskId) || ''
    }))
  }));
  if (!phases.length) phases.push({ key: 'phase-1', title: '阶段 1', steps: [{ key: 'step-1', title: '', goal: '', taskId: '' }] });
  return {
    campaignId: c.campaignId, title: c.title || '', goal: c.goal || '', roomId: c.roomId || '',
    coordinatorAgent: c.coordinatorAgent || 'antigravity', status: c.status || 'active',
    currentPhaseKey: c.currentPhaseKey || '', changeNote: '', dispatchCommand: true, phases
  };
}

function newCampaignDraft(data) {
  const agents = Array.isArray(data && data.agents) ? data.agents.map((a) => a && a.agent).filter(Boolean) : [];
  const coordinatorAgent = agents.includes('antigravity') ? 'antigravity' : (agents[0] || 'antigravity');
  const roomId = (data && data.roomFilter) || currentRoom || 'main-group';
  return {
    campaignId: null, title: '', goal: '', roomId, coordinatorAgent, status: 'active',
    currentPhaseKey: '', changeNote: '', dispatchCommand: true,
    phases: [{ key: 'phase-1', title: '阶段 1', steps: [{ key: 'step-1', title: '', goal: '', taskId: '' }] }]
  };
}

function ensureCampaignModalEl() {
  if (campaignModalEl) return campaignModalEl;
  if (typeof document === 'undefined' || !document.body) return null;
  const el = document.createElement('div');
  el.id = 'campaignModal';
  el.className = 'camp-modal-backdrop';
  el.hidden = true;
  if (typeof el.setAttribute === 'function') {
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-hidden', 'true');
  }
  if (typeof el.addEventListener === 'function') {
    el.addEventListener('click', (ev) => {
      const target = ev && ev.target;
      if (target === el) { closeCampaignModal(); return; }
      const actionEl = target && typeof target.closest === 'function' ? target.closest('[data-collab-action]') : null;
      if (actionEl && typeof actionEl.getAttribute === 'function') {
        handleCollabAction(actionEl.getAttribute('data-collab-action'), actionEl, EXT.getSlot('panelHost'));
      }
    });
    el.addEventListener('keydown', (ev) => { if (ev && ev.key === 'Escape') closeCampaignModal(); });
  }
  document.body.appendChild(el);
  campaignModalEl = el;
  return el;
}

function campaignPhaseEditorHtml(p, pi) {
  const steps = Array.isArray(p.steps) ? p.steps : [];
  const stepHtml = steps.map((s, si) =>
    '<div class="camp-modal-step" data-step-idx="' + si + '">' +
      '<input class="camp-input camp-input-xs" data-camp-field="stepKey" data-phase-idx="' + pi + '" data-step-idx="' + si + '" value="' + esc(s.key || '') + '" placeholder="步骤 key" aria-label="步骤 key"/>' +
      '<input class="camp-input camp-input-grow" data-camp-field="stepTitle" data-phase-idx="' + pi + '" data-step-idx="' + si + '" value="' + esc(s.title || '') + '" placeholder="步骤标题（如：完成后端底座）" aria-label="步骤标题"/>' +
      '<input class="camp-input" data-camp-field="stepGoal" data-phase-idx="' + pi + '" data-step-idx="' + si + '" value="' + esc(s.goal || '') + '" placeholder="步骤目标（可选）" aria-label="步骤目标"/>' +
      '<input class="camp-input camp-input-xs" data-camp-field="stepTaskId" data-phase-idx="' + pi + '" data-step-idx="' + si + '" value="' + esc(s.taskId || '') + '" placeholder="任务 ID（可选）" aria-label="关联任务 ID"/>' +
      '<button class="btn" type="button" data-collab-action="campaign-remove-step" data-phase-idx="' + pi + '" data-step-idx="' + si + '" title="删除步骤">删除</button>' +
    '</div>').join('');
  const canRemovePhase = Boolean(collabModalDraft && Array.isArray(collabModalDraft.phases) && collabModalDraft.phases.length > 1);
  return '<div class="camp-modal-phase" data-phase-idx="' + pi + '">' +
    '<div class="camp-modal-phase-head">' +
      '<span class="camp-modal-idx">阶段 ' + (pi + 1) + '</span>' +
      '<input class="camp-input camp-input-xs" data-camp-field="phaseKey" data-phase-idx="' + pi + '" value="' + esc(p.key || '') + '" placeholder="阶段 key（如 p1）" aria-label="阶段 key"/>' +
      '<input class="camp-input camp-input-grow" data-camp-field="phaseTitle" data-phase-idx="' + pi + '" value="' + esc(p.title || '') + '" placeholder="阶段标题" aria-label="阶段标题"/>' +
      (canRemovePhase ? '<button class="btn" type="button" data-collab-action="campaign-remove-phase" data-phase-idx="' + pi + '">删除阶段</button>' : '') +
    '</div>' + stepHtml +
    '<button class="btn camp-modal-add-step" type="button" data-collab-action="campaign-add-step" data-phase-idx="' + pi + '">＋ 添加步骤</button>' +
  '</div>';
}

function campaignModalHtml() {
  const d = collabModalDraft;
  if (!d) return '';
  const isEdit = collabModalMode === 'edit';
  const data = lastCollabOverview || {};
  const agentSet = new Set();
  for (const a of (Array.isArray(data.agents) ? data.agents : [])) if (a && a.agent) agentSet.add(a.agent);
  for (const a of ['antigravity', 'codex', 'dsh', 'keith']) agentSet.add(a);
  if (d.coordinatorAgent) agentSet.add(d.coordinatorAgent);
  const coordOpts = Array.from(agentSet).map((ag) =>
    '<option value="' + esc(ag) + '"' + (ag === d.coordinatorAgent ? ' selected' : '') + '>' + esc(role(ag).label) + (ag === 'keith' ? '（人类总控）' : '') + '</option>'
  ).join('');
  const roomMap = new Map();
  for (const r of (Array.isArray(lastRooms) ? lastRooms : [])) if (r && r.room_id) roomMap.set(r.room_id, r.title || r.room_id);
  if (d.roomId && !roomMap.has(d.roomId)) roomMap.set(d.roomId, d.roomId);
  if (!roomMap.size) roomMap.set('main-group', '四家工作群（主群）');
  const roomOpts = Array.from(roomMap.entries()).map(([id, label]) =>
    '<option value="' + esc(id) + '"' + (id === d.roomId ? ' selected' : '') + '>' + esc(label) + '</option>'
  ).join('');
  const phaseOpts = '<option value="">自动（首个阶段）</option>' + (Array.isArray(d.phases) ? d.phases : []).map((p, i) => {
    const k = p.key || ('phase-' + (i + 1));
    return '<option value="' + esc(k) + '"' + (k === d.currentPhaseKey ? ' selected' : '') + '>' + esc(p.title || k) + '</option>';
  }).join('');
  const statusOpts = [['active', '进行中'], ['paused', '已暂停'], ['completed', '已完成'], ['archived', '已归档']].map(([k, label]) =>
    '<option value="' + k + '"' + (k === (d.status || 'active') ? ' selected' : '') + '>' + label + '</option>'
  ).join('');
  const errorsHtml = collabModalErrors.length
    ? '<div class="camp-modal-errors" role="alert">' + collabModalErrors.map((e) => '<div>' + esc(e) + '</div>').join('') + '</div>'
    : '';
  const phasesHtml = (Array.isArray(d.phases) ? d.phases : []).map((p, pi) => campaignPhaseEditorHtml(p, pi)).join('');
  return '<div class="camp-modal" role="document">' +
    '<div class="camp-modal-head"><span class="camp-modal-title">' + (isEdit ? '编辑活动长任务' : '创建活动长任务') + '</span>' +
      '<button class="btn" type="button" data-collab-action="campaign-close-modal">✕ 关闭</button></div>' +
    errorsHtml +
    '<div class="camp-modal-grid">' +
      '<label class="camp-field camp-field-wide"><span>活动标题 *</span><input class="camp-input" data-camp-field="title" value="' + esc(d.title) + '" placeholder="如：Phase 2 核心重构" maxlength="120"/></label>' +
      '<label class="camp-field camp-field-wide"><span>活动目标</span><textarea class="camp-input camp-textarea" data-camp-field="goal" placeholder="本次长任务的总体目标与边界">' + esc(d.goal) + '</textarea></label>' +
      '<label class="camp-field"><span>所属房间</span><select class="camp-input" data-camp-field="roomId"' + (isEdit ? ' disabled' : '') + '>' + roomOpts + '</select></label>' +
      '<label class="camp-field"><span>协调者（总控）</span><select class="camp-input" data-camp-field="coordinatorAgent">' + coordOpts + '</select></label>' +
      '<label class="camp-field"><span>当前阶段</span><select class="camp-input" data-camp-field="currentPhaseKey">' + phaseOpts + '</select></label>' +
      '<label class="camp-field"><span>活动状态</span><select class="camp-input" data-camp-field="status"' + (isEdit ? '' : ' disabled') + '>' + statusOpts + '</select></label>' +
      (isEdit ? '<label class="camp-field camp-field-wide"><span>变更说明（记录到派发命令）</span><input class="camp-input" data-camp-field="changeNote" value="' + esc(d.changeNote || '') + '" placeholder="可选：本次编排的变更原因"/></label>' : '') +
    '</div>' +
    '<div class="camp-modal-phases-head"><span>阶段与步骤编排</span><button class="btn" type="button" data-collab-action="campaign-add-phase">＋ 添加阶段</button></div>' +
    '<div class="camp-modal-phases">' + phasesHtml + '</div>' +
    '<label class="camp-modal-check"><input type="checkbox" data-camp-field="dispatchCommand"' + (d.dispatchCommand !== false ? ' checked' : '') + '/><span>保存后向目标 Agent 发出编排命令（@协调者）</span></label>' +
    '<div class="camp-modal-foot">' +
      '<button class="btn" type="button" data-collab-action="campaign-close-modal">取消</button>' +
      '<button class="btn pri" type="button" data-collab-action="campaign-submit"' + (collabModalBusy ? ' disabled' : '') + '>' + (collabModalBusy ? '保存中…' : (isEdit ? '保存修改' : '创建活动')) + '</button>' +
    '</div>' +
  '</div>';
}

function renderCampaignModal() {
  const modal = ensureCampaignModalEl();
  if (!modal) return;
  if (!collabModalDraft) {
    modal.hidden = true;
    modal.innerHTML = '';
    if (typeof modal.setAttribute === 'function') modal.setAttribute('aria-hidden', 'true');
    return;
  }
  modal.innerHTML = campaignModalHtml();
  modal.hidden = false;
  if (typeof modal.removeAttribute === 'function') modal.removeAttribute('hidden');
  if (typeof modal.setAttribute === 'function') modal.setAttribute('aria-hidden', 'false');
}

function openCampaignModal(mode, campaignId) {
  const data = lastCollabOverview || {};
  if (mode === 'edit') {
    const c = collabCampaigns(data).find((x) => x && x.campaignId === campaignId);
    if (!c) { toast('未找到要编辑的活动', 'err'); return; }
    collabModalMode = 'edit';
    collabModalCampaignId = c.campaignId;
    collabModalDraft = campaignDraftFromCampaign(c);
  } else {
    collabModalMode = 'create';
    collabModalCampaignId = null;
    collabModalDraft = newCampaignDraft(data);
  }
  collabModalErrors = [];
  collabModalBusy = false;
  renderCampaignModal();
}

function closeCampaignModal() {
  collabModalDraft = null;
  collabModalMode = null;
  collabModalCampaignId = null;
  collabModalErrors = [];
  collabModalBusy = false;
  if (campaignModalEl) {
    campaignModalEl.hidden = true;
    campaignModalEl.innerHTML = '';
    if (typeof campaignModalEl.setAttribute === 'function') campaignModalEl.setAttribute('aria-hidden', 'true');
  }
}

function syncCampaignDraftFromModal() {
  const d = collabModalDraft, modal = campaignModalEl;
  if (!d || !modal || typeof modal.querySelectorAll !== 'function' || typeof modal.querySelector !== 'function') return;
  const one = (field) => { const el = modal.querySelector('[data-camp-field="' + field + '"]'); return el ? el.value : undefined; };
  const setIf = (field, key) => { const v = one(field); if (v !== undefined) d[key] = v; };
  setIf('title', 'title'); setIf('goal', 'goal'); setIf('roomId', 'roomId');
  setIf('coordinatorAgent', 'coordinatorAgent'); setIf('status', 'status');
  setIf('currentPhaseKey', 'currentPhaseKey'); setIf('changeNote', 'changeNote');
  const dcEl = modal.querySelector('[data-camp-field="dispatchCommand"]');
  if (dcEl) d.dispatchCommand = Boolean(dcEl.checked);
  const phases = Array.isArray(d.phases) ? d.phases : [];
  for (const field of ['phaseKey', 'phaseTitle']) {
    for (const el of Array.from(modal.querySelectorAll('[data-camp-field="' + field + '"]'))) {
      const pi = Number(el.getAttribute('data-phase-idx'));
      if (!phases[pi]) continue;
      if (field === 'phaseKey') phases[pi].key = el.value; else phases[pi].title = el.value;
    }
  }
  const stepFields = { stepKey: 'key', stepTitle: 'title', stepGoal: 'goal', stepTaskId: 'taskId' };
  for (const [field, key] of Object.entries(stepFields)) {
    for (const el of Array.from(modal.querySelectorAll('[data-camp-field="' + field + '"]'))) {
      const pi = Number(el.getAttribute('data-phase-idx'));
      const si = Number(el.getAttribute('data-step-idx'));
      const step = phases[pi] && Array.isArray(phases[pi].steps) ? phases[pi].steps[si] : null;
      if (step) step[key] = el.value;
    }
  }
}

function campaignModalMutate(kind, phaseIdx, stepIdx) {
  syncCampaignDraftFromModal();
  const d = collabModalDraft;
  if (!d) return;
  if (!Array.isArray(d.phases)) d.phases = [];
  if (kind === 'add-phase') {
    const n = d.phases.length + 1;
    d.phases.push({ key: 'phase-' + n + '-' + String(Date.now()).slice(-3), title: '阶段 ' + n, steps: [{ key: 'step-1', title: '', goal: '', taskId: '' }] });
  } else if (kind === 'remove-phase' && Number.isInteger(phaseIdx) && d.phases.length > 1 && d.phases[phaseIdx]) {
    d.phases.splice(phaseIdx, 1);
  } else if (kind === 'add-step' && d.phases[phaseIdx]) {
    if (!Array.isArray(d.phases[phaseIdx].steps)) d.phases[phaseIdx].steps = [];
    const steps = d.phases[phaseIdx].steps;
    steps.push({ key: 'step-' + (steps.length + 1), title: '', goal: '', taskId: '' });
  } else if (kind === 'remove-step' && d.phases[phaseIdx] && Array.isArray(d.phases[phaseIdx].steps) && d.phases[phaseIdx].steps[stepIdx]) {
    d.phases[phaseIdx].steps.splice(stepIdx, 1);
  }
  collabModalErrors = [];
  renderCampaignModal();
}

async function submitCampaignModal() {
  syncCampaignDraftFromModal();
  const d = collabModalDraft;
  if (!d || collabModalBusy) return;
  const title = String(d.title || '').trim();
  if (!title) { collabModalErrors = ['请填写活动标题']; renderCampaignModal(); return; }
  if (!d.coordinatorAgent) { collabModalErrors = ['请选择协调者']; renderCampaignModal(); return; }
  const phases = (Array.isArray(d.phases) ? d.phases : []).map((p, pi) => ({
    key: String(p.key || '').trim() || ('phase-' + (pi + 1)),
    title: String(p.title || '').trim() || ('阶段 ' + (pi + 1)),
    steps: (Array.isArray(p.steps) ? p.steps : []).map((s, si) => {
      const step = { key: String(s.key || '').trim() || ('step-' + (si + 1)), title: String(s.title || '').trim() || ('步骤 ' + (si + 1)) };
      if (String(s.goal || '').trim()) step.goal = String(s.goal).trim();
      if (String(s.taskId || '').trim()) step.taskId = String(s.taskId).trim();
      return step;
    })
  }));
  if (!phases.length) { collabModalErrors = ['至少需要一个阶段']; renderCampaignModal(); return; }
  const phaseKeys = phases.map((p) => p.key);
  if (new Set(phaseKeys).size !== phaseKeys.length) { collabModalErrors = ['阶段 key 不能重复']; renderCampaignModal(); return; }
  const isEdit = collabModalMode === 'edit';
  const body = {
    title,
    goal: String(d.goal || '').trim(),
    coordinatorAgent: d.coordinatorAgent,
    currentPhaseKey: d.currentPhaseKey && phaseKeys.includes(d.currentPhaseKey) ? d.currentPhaseKey : (phaseKeys[0] || null),
    phases,
    status: d.status || 'active',
    dispatchCommand: d.dispatchCommand === true
  };
  if (!isEdit) body.roomId = d.roomId || currentRoom || 'main-group';
  if (String(d.changeNote || '').trim()) body.changeNote = String(d.changeNote).trim();
  collabModalBusy = true;
  collabModalErrors = [];
  renderCampaignModal();
  const url = isEdit ? '/api/campaigns/' + encodeURIComponent(collabModalCampaignId || d.campaignId || '') : '/api/campaigns';
  const r = await api(url, {
    method: isEdit ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  collabModalBusy = false;
  if (!r || !r.ok) {
    const msg = r && (r.error || r.code) ? String(r.error || r.code) : '保存失败';
    collabModalErrors = [msg];
    renderCampaignModal();
    toast('保存活动失败：' + msg, 'err');
    return;
  }
  const saved = r.campaign || null;
  if (saved && saved.campaignId) {
    collabSelectedCampaignId = saved.campaignId;
    if (saved.currentPhaseKey) collabSelectedPhaseKey = saved.currentPhaseKey;
  } else if (isEdit && collabModalCampaignId) {
    collabSelectedCampaignId = collabModalCampaignId;
  }
  const receipt = r.commandReceipt || null;
  closeCampaignModal();
  if (receipt && receipt.targetAgent) {
    const fb = Array.isArray(receipt.wakeupFeedback) ? receipt.wakeupFeedback : [];
    const fbTxt = fb.map((x) => (x && (x.status || x.state || x.reason)) ? String(x.status || x.state || x.reason) : '').filter(Boolean).join(' / ');
    toast('已向 ' + role(receipt.targetAgent).label + ' 发出新命令' + (fbTxt ? '（' + fbTxt + '）' : ''));
  } else {
    toast(isEdit ? '活动已保存' : '活动已创建');
  }
  if (EXT.getActivePanel() === 'collab') await refreshCollabOverview();
}

function handleCollabAction(action, el, host) {
  const ds = (name) => el.getAttribute('data-' + name);
  if (action === 'set-tab') { collabResetScroll = true; setCollabTab(ds('tab')); }
  else if (action === 'room-scope') { collabRoomScope = ds('scope') === 'all' ? 'all' : 'current'; collabResetScroll = true; refreshCollabOverview(); }
  else if (action === 'refresh') { refreshCollabOverview(); }
  else if (action === 'task-filter') { collabTaskFilter = ds('filter') || 'active'; collabResetScroll = true; renderCollabView(host, lastCollabOverview); }
  else if (action === 'select-task') { collabSelectedTaskId = ds('task-id') || null; renderCollabView(host, lastCollabOverview); }
  else if (action === 'close-drawer') { collabSelectedTaskId = null; renderCollabView(host, lastCollabOverview); }
  else if (action === 'select-phase') { collabSelectedPhaseKey = ds('phase-key') || null; renderCollabView(host, lastCollabOverview); }
  else if (action === 'toggle-overview-fold') {
    const key = ds('fold-key') === 'overviewAgents' ? 'overviewAgents' : 'overviewTasks';
    collabOpenFolds[key] = !collabOpenFolds[key];
    renderCollabView(host, lastCollabOverview);
  }
  else if (action === 'campaign-create') { openCampaignModal('create'); }
  else if (action === 'campaign-edit') { openCampaignModal('edit', ds('campaign-id')); }
  else if (action === 'campaign-close-modal') { closeCampaignModal(); }
  else if (action === 'campaign-add-phase') { campaignModalMutate('add-phase'); }
  else if (action === 'campaign-remove-phase') { campaignModalMutate('remove-phase', Number(ds('phase-idx'))); }
  else if (action === 'campaign-add-step') { campaignModalMutate('add-step', Number(ds('phase-idx'))); }
  else if (action === 'campaign-remove-step') { campaignModalMutate('remove-step', Number(ds('phase-idx')), Number(ds('step-idx'))); }
  else if (action === 'campaign-submit') { submitCampaignModal(); }
  else if (action === 'decide-decision') { decideCollabDecision(ds('decision-id'), ds('option')); }
  else if (action === 'decide-approval') { decideCollabApproval(ds('approval-id'), ds('decision')); }
  else if (action === 'resolve-help') { resolveCollabHelp(ds('request-id')); }
  else if (action === 'takeover') { approveCollabTakeover(ds('task-id') || '', ds('claim-id') || '', ds('agent')); }
  else if (action === 'toggle-issue-form') { toggleCollabIssueForm(); }
  else if (action === 'submit-issue') { submitCollabIssueForm(); }
  else if (action === 'merge-issue') { mergeCollabIssue(ds('issue-id'), ds('target-id')); }
  else if (action === 'issue-action') { updateCollabIssue(ds('issue-id'), ds('manage-action'), ds('status')); }
  else if (action === 'recover-agent') { if (typeof recoverIsolatedSession === 'function') recoverIsolatedSession(ds('agent')); }
  else if (action === 'new-session-agent') { if (typeof startNewSessionForIsolated === 'function') startNewSessionForIsolated(ds('agent')); }
  else if (action === 'recommend') { runCollabRecommend(); }
  else if (action === 'topo-dispatch') { collabQuickDispatchAgent = ds('agent') || null; renderCollabView(host, lastCollabOverview); }
  else if (action === 'quick-dispatch-cancel') { collabQuickDispatchAgent = null; renderCollabView(host, lastCollabOverview); }
  else if (action === 'quick-dispatch-send') { submitCollabQuickDispatch(); }
  else if (action === 'task-intervene') {
    const act = ds('intervene-action');
    const taskId = ds('task-id');
    const opts = {};
    if (act === 'reassign') opts.targetAgent = collabFieldValue('collabReassignTarget');
    if (act === 'changes_requested') {
      opts.note = collabFieldValue('collabReviewNote') || '请按反馈修改后重新交付';
      if (ds('commit')) opts.commit = ds('commit');
    }
    if (act === 'approve_release' && ds('commit')) opts.commit = ds('commit');
    if (act === 'cancel') {
      const reason = collabFieldValue('collabReviewNote');
      if (reason) opts.reason = reason;
    }
    if (act === 'reassign' && !opts.targetAgent) { toast('请选择改派目标 Agent', 'err'); return; }
    interveneCollabTask(taskId, act, opts);
  }
  else if (action === 'memory-candidate-open') { openCollabMemoryDraftForTask(ds('task-id'), ds('campaign-id')); }
  else if (action === 'memory-candidate-new') { openCollabMemoryDraftNew(); }
  else if (action === 'memory-candidate-close') { collabMemoryDraft = null; renderCollabView(host, lastCollabOverview); }
  else if (action === 'memory-candidate-submit') { submitCollabMemoryCandidate(); }
  else if (action === 'memory-candidate-export') { exportCollabMemoryCandidate(ds('candidate-id')); }
  else if (action === 'memory-candidate-discard') { discardCollabMemoryCandidate(ds('candidate-id')); }
  else if (action === 'memory-candidates-refresh') { refreshCollabOverview(); }
  else if (action === 'open-memory-candidates') { collabViewTab = 'more'; collabResetScroll = true; renderCollabView(host, lastCollabOverview); }
}

function bindCollabHostEvents(host) {
  if (!host || host._collabEventsBound || typeof host.addEventListener !== 'function') return;
  host._collabEventsBound = true;
  host.addEventListener('click', (ev) => {
    const target = ev && ev.target;
    const el = target && typeof target.closest === 'function' ? target.closest('[data-collab-action]') : null;
    if (!el) return;
    handleCollabAction(el.getAttribute('data-collab-action'), el, host);
  });
  host.addEventListener('toggle', (ev) => {
    const target = ev && ev.target;
    if (!target || typeof target.getAttribute !== 'function') return;
    const key = target.getAttribute('data-collab-fold');
    if (key) collabOpenFolds[key] = Boolean(target.open);
    const dkey = target.getAttribute('data-collab-drawer-fold');
    if (dkey) collabDrawerFolds[dkey] = Boolean(target.open);
  }, true);
  host.addEventListener('change', (ev) => {
    const target = ev && ev.target;
    if (!target || typeof target.getAttribute !== 'function') return;
    if (target.id === 'collabCampaignSelect') {
      collabSelectedCampaignId = target.value || null;
      collabSelectedPhaseKey = null;
      renderCollabView(host, lastCollabOverview);
    }
  });
}

/* 协作中心滚动与刷新去抖：只对真实滚动元素保存/恢复位置；数据签名未变时不重建 innerHTML。 */
function collabOverviewSignature(data) {
  try {
    return JSON.stringify(data, (key, value) => {
      if (key === 'generatedAt' || key === 'now' || key === 'elapsedMs' || key === 'serverTime' || key === 'lastSeenAgo') return undefined;
      return value;
    });
  } catch (_) { return null; }
}

function collabInnerScroller(host) {
  try {
    if (host && typeof host.querySelector === 'function') return host.querySelector('.collab-v2');
  } catch (_) {}
  return null;
}

function collabPatchUpdatedAt(host, data) {
  try {
    if (!host || typeof host.querySelector !== 'function' || !data || !data.generatedAt) return;
    const el = host.querySelector('[data-collab-updated]');
    if (el) el.textContent = new Date(data.generatedAt).toTimeString().slice(0, 8);
  } catch (_) {}
}

function renderCollabView(host, data) {
  if (!host) return;
  const resetScroll = !!collabResetScroll;
  collabResetScroll = false;
  const prevInner = collabInnerScroller(host);
  const savedHostScrollTop = resetScroll ? 0 : (Number(host.scrollTop) || 0);
  const savedInnerScrollTop = resetScroll ? 0 : (prevInner ? (Number(prevInner.scrollTop) || 0) : 0);
  collabRenderSeq += 1;
  const renderSeq = collabRenderSeq;
  bindCollabHostEvents(host);
  if (!data || !data.ok) {
    host.innerHTML = '<div class="collab-sec"><div class="collab-sec-head"><span>协作中心</span><button class="btn" type="button" data-collab-action="refresh">重试</button></div><div class="collab-sub">' + esc(data && data.error ? data.error : '加载协作快照失败') + '</div></div>';
    collabRenderSig = null;
    collabRenderHost = null;
    return;
  }
  const now = data.generatedAt || Date.now();
  const s = data.summary || {};
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const claims = Array.isArray(data.writeClaims) ? data.writeClaims : [];
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const cycles = Array.isArray(data.dependencyCycles) ? data.dependencyCycles : [];
  const approvals = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
  const history = Array.isArray(data.claimHistory) ? data.claimHistory : [];
  const graph = data.collabGraph && typeof data.collabGraph === 'object' ? data.collabGraph : { nodes: [], edges: [], agentCycles: [] };
  const agentCycles = Array.isArray(graph.agentCycles) ? graph.agentCycles : [];
  const edgeCount = Array.isArray(graph.edges) ? graph.edges.length : 0;
  const helps = Array.isArray(data.helpRequests) ? data.helpRequests : [];
  const openHelps = helps.filter((h) => h.status === 'open');
  const waiters = Array.isArray(data.claimWaiters) ? data.claimWaiters.filter((w) => w.status === 'waiting') : [];
  const decisions = Array.isArray(data.pendingDecisions) ? data.pendingDecisions : [];
  const broadcasts = Array.isArray(data.broadcastReceipts) ? data.broadcastReceipts : [];
  const issues = Array.isArray(data.issues) ? data.issues.filter((i) => i.status !== 'merged') : [];
  const profiles = Array.isArray(data.agentProfiles) ? data.agentProfiles : [];
  const takeovers = Array.isArray(data.takeoverSuggestions) ? data.takeoverSuggestions : [];
  const metrics = data.metrics || null;
  const anomalies = Array.isArray(data.anomalies) ? data.anomalies : [];
  const contracts = Array.isArray(data.contracts) ? data.contracts : [];
  const writeConflicts = Array.isArray(data.writeConflicts) ? data.writeConflicts : [];
  const deliveries = Array.isArray(data.deliveries) ? data.deliveries : [];
  const memoryCandidatesRaw = Array.isArray(data.memoryCandidates) ? data.memoryCandidates : collabMemoryCandidatesCache;
  const memoryCandidates = Array.isArray(memoryCandidatesRaw)
    ? memoryCandidatesRaw.filter((c) => c && (c.status || 'candidate') === 'candidate') : [];
  const sharedSkillsList = collabNormalizeSkills(data.sharedSkills || collabSharedSkillsCache);
  const activeTab = COLLAB_VIEW_TABS.some(([k]) => k === collabViewTab) ? collabViewTab : 'overview';
  const selectedTask = collabSelectedTaskId ? (tasks.find((t) => t.taskId === collabSelectedTaskId) || null) : null;
  if (collabSelectedTaskId && !selectedTask) collabSelectedTaskId = null;
  const scopeLabel = COLLAB_SCOPE_LABELS[collabRoomScope] || COLLAB_SCOPE_LABELS.current;
  const roomNote = collabRoomScope === 'current' && currentRoom ? ('当前房间：' + currentRoom) : ('全部房间' + (typeof s.allRoomsTasks === 'number' ? ' · 总任务 ' + Number(s.allRoomsTasks) : ''));

  const tabsHtml = '<div class="collab-tabs">' + COLLAB_VIEW_TABS.map(([k, lbl]) =>
    '<button class="collab-tab' + (activeTab === k ? ' on' : '') + '" type="button" data-collab-action="set-tab" data-tab="' + esc(k) + '">' + esc(lbl) + '</button>'
  ).join('') + '</div>';

  const headerHtml = '<div class="collab-head">' +
    '<div><div class="collab-title">协作中心 · 多 Agent 实时指挥台</div>' +
      '<div class="collab-meta">同源只读快照 · <span class="collab-live">● 实时同步</span> · 更新于 <span data-collab-updated>' + esc(new Date(now).toTimeString().slice(0, 8)) + '</span> · ' + esc(roomNote) + '</div></div>' +
    '<div class="collab-head-actions">' +
      '<span class="collab-scope">' +
        '<button class="btn' + (collabRoomScope === 'current' ? ' pri' : '') + '" type="button" data-collab-action="room-scope" data-scope="current">当前群聊</button>' +
        '<button class="btn' + (collabRoomScope === 'all' ? ' pri' : '') + '" type="button" data-collab-action="room-scope" data-scope="all">全部群聊</button>' +
      '</span>' +
      '<button class="btn" type="button" data-collab-action="refresh">刷新</button>' +
      '<button class="btn pri" type="button" onclick="window.AGENT_ROOM_EXT.closePanel()">返回聊天</button>' +
    '</div>' +
  '</div>';

  const cycleHtml = (cycles.length || agentCycles.length)
    ? '<div class="collab-banner-warn">' +
      (cycles.length ? ('检测到任务依赖循环（' + cycles.length + ' 处）：' + esc(JSON.stringify(cycles))) : '') +
      (cycles.length && agentCycles.length ? ' ｜ ' : '') +
      (agentCycles.length ? ('检测到 Agent 循环等待（' + agentCycles.length + ' 处）：' + esc(agentCycles.map((c) => c.join('→')).join(' ; '))) : '') +
      '</div>'
    : '';

  const agentsHtml = agents.length
    ? '<div class="collab-agents">' + agents.map((a) => collabAgentCardHtml(a, now)).join('') + '</div>'
    : '<div class="collab-sub">暂无 Agent 状态</div>';

  const decisionCenterHtml = (decisions.length || approvals.length)
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>需要你处理 · 需要老大拍板（待拍板 ' + decisions.length + ' · 待审批 ' + approvals.length + '）</span></div>' +
      '<div class="collab-task-list">' +
        decisions.map((d) =>
          '<div class="collab-task-row">' +
            '<div class="collab-task-top"><span><span class="collab-badge st-pending_review">待拍板</span> <strong>' + esc(d.title) + '</strong> · 提出：' + esc(role(d.proposerAgent).label) + '</span><span class="collab-meta">' + esc(fmtAgo(d.createdAt, now)) + '</span></div>' +
            (d.context ? '<div class="collab-sub">' + esc(d.context) + '</div>' : '') +
            '<div class="collab-opt-row">' + (Array.isArray(d.options) ? d.options : []).map((opt) =>
              '<button class="btn' + (opt.id === d.recommendedOption ? ' pri' : '') + '" type="button" data-collab-action="decide-decision" data-decision-id="' + esc(d.decisionId) + '" data-option="' + esc(opt.id) + '">' +
              esc(opt.label) + (opt.id === d.recommendedOption ? ' ★推荐' : '') + '</button>'
            ).join('') + '</div>' +
          '</div>'
        ).join('') +
        approvals.map((a) =>
          '<div class="collab-task-row">' +
            '<div class="collab-task-top"><span>' + esc(role(a.agent).label) + ' · ' + esc(a.actionType || a.action_type || '审批') + '</span><span class="collab-badge st-blocked">' + esc(a.riskLevel || a.risk_level || 'pending') + '</span></div>' +
            '<div class="collab-sub">' + esc(a.summary || '') + '</div>' +
            '<div class="collab-actions-row">' +
              ((a.riskLevel || a.risk_level) === 'high'
                ? '<span class="collab-badge st-stale">高风险需两步确认</span><button class="btn" type="button" data-collab-action="decide-approval" data-approval-id="' + esc(a.approvalId) + '" data-decision="reject">拒绝</button>'
                : '<button class="btn pri" type="button" data-collab-action="decide-approval" data-approval-id="' + esc(a.approvalId) + '" data-decision="approve">批准</button><button class="btn" type="button" data-collab-action="decide-approval" data-approval-id="' + esc(a.approvalId) + '" data-decision="reject">拒绝</button>') +
            '</div>' +
          '</div>'
        ).join('') +
      '</div></div>'
    : '';

  const activeStages = COLLAB_TASK_FILTERS[0][2];
  const activeTasks = tasks.filter((t) => activeStages.includes(t.stage));
  const overviewTasksHtml = '<div class="collab-sec"><div class="collab-sec-head"><span>活跃任务（' + activeTasks.length + '）</span></div>' +
    (activeTasks.length
      ? '<div class="collab-task-prog-list">' + activeTasks.slice(0, 30).map((t) => collabTaskProgressRowHtml(t)).join('') + '</div>'
      : '') + '</div>';
  const campaignSectionHtml = collabCampaignsHtml(data, now);
  const topologyHtml = collabTopologyHtml(data);
  const quickDispatchHtml = collabQuickDispatchHtml();
  const memoryCandidatesHtml = collabMemoryCandidatesHtml(memoryCandidates);
  const sharedSkillsHtml = collabSharedSkillsHtml(sharedSkillsList);
  const memoryModalHtml = collabMemoryModalHtml();

  const anomaliesHtml = anomalies.length
    ? '<div class="collab-anomalies">' + anomalies.map((a) =>
        '<div class="collab-anomaly sev-' + esc(a.severity || 'info') + '"><strong>[' + esc((a.severity || 'info').toUpperCase()) + '] ' + esc(a.title || a.code) + '</strong> · ' + esc(a.detail || '') + '</div>'
      ).join('') + '</div>'
    : '';

  const conflictsHtml = writeConflicts.length
    ? '<div class="collab-task-list">' + writeConflicts.map((w) =>
        '<div class="collab-task-row"><div class="collab-task-top"><span><span class="collab-badge st-' + (w.severity === 'conflict' ? 'blocked' : 'stale') + '">' + esc(w.severity === 'conflict' ? '写域冲突' : '写域预警') + '</span> <strong>' + esc(role(w.ownerAgent).label) + ' ↔ ' + esc(role(w.conflictsWithAgent).label) + '</strong></span></div>' +
          '<div class="collab-meta">' + esc(w.branch || '') + ' · ' + esc((Array.isArray(w.overlappingScope) ? w.overlappingScope.join(', ') : '')) + '</div></div>'
      ).join('') + '</div>'
    : '';

  const helpsHtml = openHelps.length
    ? '<div class="collab-task-list">' + openHelps.map((h) =>
        '<div class="collab-task-row"><div class="collab-task-top"><span><span class="collab-badge st-blocked">等待协助</span> <strong>' + esc(role(h.requesterAgent).label) + ' → ' + esc(role(h.helperAgent).label) + '</strong></span>' +
          '<span><span class="collab-meta">' + esc(fmtAgo(h.createdAt, now)) + '</span> <button class="btn" type="button" data-collab-action="resolve-help" data-request-id="' + esc(h.requestId) + '">标记解除</button></span></div>' +
          '<div class="collab-sub">' + esc(h.reason) + '</div></div>'
      ).join('') + '</div>'
    : '';

  const waitersHtml = waiters.length
    ? '<div class="collab-meta">写入权等待队列：' + waiters.map((w) => esc(role(w.waiterAgent).label) + ' 等 ' + esc(role(w.ownerAgent).label) + ' 释放 ' + esc(w.project)).join(' ｜ ') + '</div>'
    : '';

  const blockedTotal = anomalies.length + writeConflicts.length + openHelps.length + waiters.length + cycles.length + agentCycles.length;
  const blockedHtml = blockedTotal
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>阻塞与异常（' + blockedTotal + '）</span></div>' +
      (anomalies.length ? '<div class="collab-sec-head collab-sec-sub"><span>异常预警引擎（' + anomalies.length + '）</span></div>' + anomaliesHtml : '') +
      cycleHtml +
      (conflictsHtml ? '<div class="collab-sec-head collab-sec-sub"><span>写域冲突与预警（' + writeConflicts.length + '）</span></div>' + conflictsHtml : '') +
      helpsHtml + waitersHtml +
    '</div>'
    : '';
  const topAlertHtml = (anomalies.length || cycles.length || agentCycles.length || writeConflicts.length)
    ? '<div class="collab-banner-warn">⚠ 告警：异常预警 ' + anomalies.length + ' 条 · 依赖循环 ' + (cycles.length + agentCycles.length) + ' 处 · 写域冲突/预警 ' + writeConflicts.length + ' 条（明细见「更多」Tab 的「阻塞与异常」）</div>'
    : '';

  const agentsOpen = !!collabOpenFolds.overviewAgents;
  const tasksOpen = !!collabOpenFolds.overviewTasks;
  const kpiToggleAttrs = (key, open) => ' data-collab-action="toggle-overview-fold" data-fold-key="' + key + '" aria-expanded="' + (open ? 'true' : 'false') + '" title="' + (open ? '点击收起' : '点击展开') + '"';
  const kpiCaret = (open) => ' <span class="collab-kpi-caret">' + (open ? '▾' : '▸') + '</span>';
  const agentsFoldHtml = '<div class="collab-overview-fold" data-overview-fold="overviewAgents"' + (agentsOpen ? '' : ' hidden') + '>' +
    '<div class="collab-sec"><div class="collab-sec-head"><span>Agent 状态（' + agents.length + '）</span>' +
      '<button class="btn" type="button" data-collab-action="toggle-overview-fold" data-fold-key="overviewAgents">收起</button></div>' + agentsHtml + '</div>' +
  '</div>';
  const tasksFoldHtml = '<div class="collab-overview-fold" data-overview-fold="overviewTasks"' + (tasksOpen ? '' : ' hidden') + '>' +
    overviewTasksHtml +
  '</div>';
  const overviewPane = '<div class="collab-pane" data-collab-pane="overview"' + (activeTab === 'overview' ? '' : ' hidden') + '>' +
    '<div class="collab-kpis">' +
      '<button class="collab-kpi ok collab-kpi-toggle' + (agentsOpen ? ' on' : '') + '" type="button"' + kpiToggleAttrs('overviewAgents', agentsOpen) + '>在线 ' + Number(s.onlineAgents || 0) + '/' + Number(s.totalAgents || agents.length || 4) + kpiCaret(agentsOpen) + '</button>' +
      '<button class="collab-kpi collab-kpi-toggle' + (tasksOpen ? ' on' : '') + '" type="button"' + kpiToggleAttrs('overviewTasks', tasksOpen) + '>执行中 ' + Number(s.runningTasks || 0) + kpiCaret(tasksOpen) + '</button>' +
      '<button class="collab-kpi collab-kpi-toggle' + (tasksOpen ? ' on' : '') + '" type="button"' + kpiToggleAttrs('overviewTasks', tasksOpen) + '>等待 ' + Number(s.waitingTasks || 0) + kpiCaret(tasksOpen) + '</button>' +
      '<button class="collab-kpi collab-kpi-toggle' + (s.blockedTasks ? ' warn' : '') + (tasksOpen ? ' on' : '') + '" type="button"' + kpiToggleAttrs('overviewTasks', tasksOpen) + '>受阻 ' + Number(s.blockedTasks || 0) + kpiCaret(tasksOpen) + '</button>' +
      '<button class="collab-kpi collab-kpi-toggle' + (tasksOpen ? ' on' : '') + '" type="button"' + kpiToggleAttrs('overviewTasks', tasksOpen) + '>待验收 ' + Number(s.pendingReviewTasks || 0) + kpiCaret(tasksOpen) + '</button>' +
      '<span class="collab-kpi">写入占用 ' + Number(s.activeClaims || 0) + (s.staleClaims ? '（过期 ' + Number(s.staleClaims) + '）' : '') + '</span>' +
    '</div>' +
    topAlertHtml +
    (memoryCandidates.length ? '<div class="collab-candidate-bar"><button class="collab-candidate-pill" type="button" data-collab-action="open-memory-candidates">待沉淀记忆候选 ' + memoryCandidates.length + ' 条 ›</button></div>' : '') +
    agentsFoldHtml +
    tasksFoldHtml +
    campaignSectionHtml +
    topologyHtml +
    quickDispatchHtml +
  '</div>';

  const filterDef = COLLAB_TASK_FILTERS.find(([k]) => k === collabTaskFilter) || COLLAB_TASK_FILTERS[0];
  const filteredTasks = tasks.filter((t) => filterDef[2].includes(t.stage));
  const filterChips = '<div class="collab-filters">' + COLLAB_TASK_FILTERS.map(([k, lbl]) =>
    '<button class="btn' + (filterDef[0] === k ? ' pri' : '') + '" type="button" data-collab-action="task-filter" data-filter="' + esc(k) + '">' + esc(lbl) + '</button>'
  ).join('') + '</div>';
  const tasksPane = '<div class="collab-pane" data-collab-pane="tasks"' + (activeTab === 'tasks' ? '' : ' hidden') + '>' +
    '<div class="collab-sec"><div class="collab-sec-head"><span>任务列表（' + filteredTasks.length + '）</span></div>' + filterChips +
      (filteredTasks.length
        ? '<div class="collab-rows">' + filteredTasks.slice(0, 60).map(collabTaskRowHtml).join('') + '</div>'
        : '<div class="collab-sub">当前筛选无任务</div>') +
    '</div>' +
  '</div>';

  const reviewTasks = tasks.filter((t) => (Array.isArray(t.reviewGates) && t.reviewGates.length) || t.deliveryCommit || ['pending_review', 'changes_requested'].includes(t.stage));
  const reviewsPane = '<div class="collab-pane" data-collab-pane="reviews"' + (activeTab === 'reviews' ? '' : ' hidden') + '>' +
    '<div class="collab-sec"><div class="collab-sec-head"><span>验收进度（' + reviewTasks.length + '）</span></div>' +
      (reviewTasks.length
        ? '<div class="collab-task-list">' + reviewTasks.slice(0, 30).map((t) => {
          const gates = Array.isArray(t.reviewGates) ? t.reviewGates : [];
          const feedback = Array.isArray(t.taskContext && t.taskContext.reviewFeedback) ? t.taskContext.reviewFeedback : [];
          const notes = gates.filter((g) => g && (g.note || (g.evidence && Object.keys(g.evidence).length)))
            .map((g) => '<div class="collab-gate-line"><span class="collab-badge st-' + esc(g.status) + '">' + esc(COLLAB_REVIEW_STAGES.find((x) => x[0] === g.stage)?.[1] || g.stage) + '</span> ' +
                (g.note ? '意见：' + esc(g.note) + ' ' : '') + (g.evidence && Object.keys(g.evidence).length ? '证据：' + esc(JSON.stringify(g.evidence)) : '') + '</div>').join('');
          return '<div class="collab-review-card">' +
              '<div class="collab-task-top"><span><span class="collab-row-dot st-' + esc(t.stage) + '"></span> <strong>' + esc(collabTaskTitle(t)) + '</strong></span>' +
                '<span class="collab-meta">提交：' + esc(t.deliveryCommit ? String(t.deliveryCommit).slice(0, 7) : '—') + ' · 验收人：' + esc(role(t.reviewerAgent || 'antigravity').label) + '</span></div>' +
              collabGatesHtml(gates) + notes +
              (feedback.length ? '<div class="collab-detail-body"><div class="collab-sub">退回意见：</div><ul class="collab-list">' + feedback.map((f) => '<li>' + esc(typeof f === 'string' ? f : JSON.stringify(f)) + '</li>').join('') + '</ul></div>' : '') +
              '<div class="collab-actions-row collab-review-actions">' +
                '<button class="btn pri" type="button" data-collab-action="task-intervene" data-intervene-action="approve_release" data-task-id="' + esc(t.taskId) + '" data-commit="' + esc(t.deliveryCommit || '') + '">批准合入上线</button>' +
                '<button class="btn" type="button" data-collab-action="task-intervene" data-intervene-action="changes_requested" data-task-id="' + esc(t.taskId) + '" data-commit="' + esc(t.deliveryCommit || '') + '">退回修改</button>' +
              '</div>' +
            '</div>';
          }).join('') + '</div>'
        : '<div class="collab-sub">暂无待验收或已交付任务</div>') +
    '</div>' +
  '</div>';

  const historyHtml = history.length
    ? '<div class="collab-meta">最近变更：' + history.slice(0, 5).map((h) => esc(h.action) + ' by ' + esc(role(h.actor).label) + (h.toAgent ? '→' + esc(role(h.toAgent).label) : '')).join(' ｜ ') + '</div>' +
      collabFoldHtml('claimHistory', '释放历史与变更记录（' + history.length + '）',
        '<div class="collab-task-list">' + history.slice(0, 40).map((h) =>
          '<div class="collab-task-row"><div class="collab-meta">' + esc(h.action) + ' · ' + esc(h.actor) + (h.fromAgent ? ' · ' + esc(h.fromAgent) + '→' + esc(h.toAgent || '') : '') + ' · ' + esc(fmtAgo(h.createdAt, now)) + '</div></div>'
        ).join('') + '</div>')
    : '';
  const resourcesPane = '<div class="collab-pane" data-collab-pane="resources"' + (activeTab === 'resources' ? '' : ' hidden') + '>' +
    '<div class="collab-sec"><div class="collab-sec-head"><span>契约与冻结基线（' + contracts.length + '）</span></div>' +
      collabContractsHtml(contracts, tasks, now) + '</div>' +
    '<div class="collab-sec"><div class="collab-sec-head"><span>项目写入权登记（活跃 ' + claims.length + '）</span></div>' +
      collabClaimsHtml(claims, writeConflicts, now) + historyHtml + '</div>' +
  '</div>';

  const takeoverHtml = '<div class="collab-sec"><div class="collab-sec-head"><span>掉线/超时交接摘要与受控接管建议（' + takeovers.length + '）</span></div>' +
    (takeovers.length
      ? '<div class="collab-task-list">' + takeovers.map((tk) =>
          '<div class="collab-task-row"><div class="collab-task-top"><span><span class="collab-badge st-stale">' + esc(tk.kind) + '</span> <strong>' + esc(role(tk.fromAgent).label) + ' → 建议 ' + esc(tk.recommendedAgent ? role(tk.recommendedAgent).label : '无可用') + '</strong></span>' +
            (tk.recommendedAgent ? '<button class="btn pri" type="button" data-collab-action="takeover" data-task-id="' + esc(tk.taskId || '') + '" data-claim-id="' + esc(tk.claimId || '') + '" data-agent="' + esc(tk.recommendedAgent) + '">批准接管</button>' : '') + '</div>' +
            '<div class="collab-sub">' + esc(tk.reason) + '</div>' +
            (tk.handoverSummary ? '<div class="collab-meta">现场：' + esc(tk.handoverSummary.worktreePath || '无') + ' · 分支：' + esc(tk.handoverSummary.branch || '-') + ' · 阻塞：' + Number((tk.handoverSummary.openBlockers || []).length) + '</div>' : '') +
          '</div>'
        ).join('') + '</div>'
      : '<div class="collab-sub">当前全员健康，无需要接管的超时或失联工作</div>') +
  '</div>';

  const recommendHtml = '<div class="collab-sec"><div class="collab-sec-head"><span>Agent 能力清单与智能派活推荐</span></div>' +
    '<div class="collab-rec-bar"><input id="recProject" placeholder="项目名（可选，如 agent-room）"/><input id="recPrompt" placeholder="输入任务关键词（如 sqlite / frontend / review）"/><button class="btn pri" type="button" data-collab-action="recommend">智能推荐</button></div>' +
    (Array.isArray(collabRecommendResult) && collabRecommendResult.length
      ? '<div class="collab-task-list">' + collabRecommendResult.map((rec, idx) =>
          '<div class="collab-task-row"><div class="collab-task-top"><span>#' + (idx + 1) + ' <strong>' + esc(role(rec.agent).label) + '</strong> <span class="collab-badge ' + (rec.available ? 'st-idle' : 'st-failed') + '">' + (rec.available ? '可接单' : '离线/繁忙') + ' · ' + Number(rec.score) + '分</span></span><span class="collab-meta">' + esc((rec.matchedSkills || []).join(', ') || '通用能力') + '</span></div><div class="collab-meta">' + esc((rec.reasons || []).join(' ｜ ')) + '</div></div>'
        ).join('') + '</div>'
      : '') +
    '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>Agent</th><th>擅长能力标签</th><th>专长说明</th></tr></thead><tbody>' +
      profiles.map((p) => '<tr><td><strong>' + esc(role(p.agent).label) + '</strong></td><td>' + esc((p.skills || []).join(', ')) + '</td><td>' + esc(p.strengths || '-') + '</td></tr>').join('') +
    '</tbody></table></div></div>';

  const metricsHtml = metrics
    ? '<div class="collab-sec"><div class="collab-sec-head"><span>协作效率统计（基于真实时间戳）</span></div>' +
      '<div class="collab-kpis">' +
        '<span class="collab-kpi">总任务 ' + Number(metrics.totalTasks || 0) + '</span>' +
        '<span class="collab-kpi ok">完成率 ' + Math.round((Number(metrics.completionRate) || 0) * 100) + '%</span>' +
        '<span class="collab-kpi">平均执行 ' + esc(metrics.avgExecutionMs ? fmtElapsed(metrics.avgExecutionMs) : '无') + '</span>' +
        '<span class="collab-kpi">平均验收 ' + esc(metrics.avgReviewTurnaroundMs ? fmtElapsed(metrics.avgReviewTurnaroundMs) : '无') + '</span>' +
        '<span class="collab-kpi">一轮通过率 ' + (metrics.firstPassApprovalRate == null ? '无' : Math.round(metrics.firstPassApprovalRate * 100) + '%') + '</span>' +
        '<span class="collab-kpi">求助解决 ' + Number(metrics.helpRequestsResolved || 0) + '/' + Number(metrics.helpRequestsTotal || 0) + '</span>' +
        '<span class="collab-kpi">写锁冲突 ' + Number(metrics.writeConflictsCount || 0) + '</span>' +
      '</div>' +
      (metrics.perAgent ? '<div class="collab-table-wrap"><table class="collab-table"><thead><tr><th>Agent</th><th>已完成/总计</th><th>完成率</th><th>平均耗时</th><th>已验收</th><th>名下待办问题</th></tr></thead><tbody>' +
        Object.entries(metrics.perAgent).map(([ag, st]) =>
          '<tr><td><strong>' + esc(role(ag).label) + '</strong></td><td>' + Number(st.completedTasks || 0) + '/' + Number(st.totalTasks || 0) + '</td><td>' + Math.round((Number(st.completionRate) || 0) * 100) + '%</td><td>' + esc(st.avgExecutionMs ? fmtElapsed(st.avgExecutionMs) : '-') + '</td><td>' + Number(st.reviewsCompleted || 0) + '</td><td>' + Number(st.openAssignedIssues || 0) + '</td></tr>'
        ).join('') + '</tbody></table></div>' : '') +
      '</div>'
    : '';

  const morePane = '<div class="collab-pane" data-collab-pane="more"' + (activeTab === 'more' ? '' : ' hidden') + '>' +
    memoryCandidatesHtml + sharedSkillsHtml +
    decisionCenterHtml + blockedHtml +
    '<div class="collab-sec"><div class="collab-sec-head"><span>投递与回执（逐人账本 ' + deliveries.length + ' · 广播 ' + broadcasts.length + '）</span></div>' +
      '<div class="collab-sec-head collab-sec-sub"><span>逐人投递账本（delivered ≠ acked）</span></div>' + collabDeliveriesHtml(deliveries, now) +
      '<div class="collab-sec-head collab-sec-sub"><span>广播送达与确认回执（最近 ' + broadcasts.length + ' 条）</span></div>' +
      collabFoldHtml('broadcasts', '展开广播回执明细', collabBroadcastHtml(broadcasts, now)) +
    '</div>' +
    collabIssuesHtml(issues) +
    collabFoldHtml('takeover', '掉线/超时交接与受控接管建议（' + takeovers.length + '）', takeoverHtml) +
    collabFoldHtml('recommend', 'Agent 能力清单与智能派活推荐', recommendHtml) +
    (metrics ? collabFoldHtml('metrics', '协作效率统计', metricsHtml) : '') +
  '</div>';

  const drawerHtml = selectedTask ? collabDrawerHtml(selectedTask, data, now) : '';
  const html = '<div class="collab-panel collab-v2">' +
    headerHtml + tabsHtml +
    overviewPane + tasksPane + reviewsPane + resourcesPane + morePane +
    memoryModalHtml +
    drawerHtml +
    '<div class="collab-meta collab-footnote">同源只读快照 · 图边 ' + edgeCount + ' 条 · 待办求助 ' + openHelps.length + ' · 写锁等待 ' + waiters.length + '</div>' +
  '</div>';
  host.innerHTML = html;
  collabRenderCount += 1;
  collabRenderSig = collabOverviewSignature(data);
  collabRenderHost = host;
  const restoreCollabScroll = () => {
    if (renderSeq !== collabRenderSeq) return;
    const inner = collabInnerScroller(host);
    if (resetScroll) {
      try { host.scrollTop = 0; } catch (_) {}
      if (inner) { try { inner.scrollTop = 0; } catch (_) {} }
      return;
    }
    if (savedHostScrollTop > 0 && Number(host.scrollTop) !== savedHostScrollTop) { try { host.scrollTop = savedHostScrollTop; } catch (_) {} }
    if (savedInnerScrollTop > 0) {
      const target = inner || host;
      if (Number(target.scrollTop) !== savedInnerScrollTop) { try { target.scrollTop = savedInnerScrollTop; } catch (_) {} }
    }
  };
  restoreCollabScroll();
  if (typeof requestAnimationFrame === 'function') {
    if (collabScrollRaf && typeof cancelAnimationFrame === 'function') { try { cancelAnimationFrame(collabScrollRaf); } catch (_) {} }
    collabScrollRaf = requestAnimationFrame(() => {
      collabScrollRaf = 0;
      restoreCollabScroll();
      if (renderSeq !== collabRenderSeq) return;
      if (typeof requestAnimationFrame === 'function') {
        collabScrollRaf = requestAnimationFrame(() => {
          collabScrollRaf = 0;
          restoreCollabScroll();
        });
      }
    });
  }
}

EXT.registerPanel({
  id: 'collab',
  buttonId: 'btnCollab',
  label: '协作中心',
  title: '切换多 Agent 实时指挥台（只读总览）',
  order: 10,
  mount: (host) => {
    collabRenderSig = null;
    collabRenderHost = null;
    collabRenderSeq += 1;
    host.innerHTML = '<div class="collab-sec"><div class="collab-sub">正在加载协作中心只读快照...</div></div>';
  },
  onShow: () => {
    refreshCollabOverview();
    clearInterval(collabTimer);
    collabTimer = setInterval(() => {
      if (EXT.getActivePanel() === 'collab') refreshCollabOverview();
    }, 5000);
  },
  onHide: () => {
    clearInterval(collabTimer);
    collabTimer = null;
  }
});

/* ---------------- Settings Center (appearance / profiles / agents / gateways) ---------------- */
const SETTINGS_TAB_IDS = ['appearance', 'agents', 'gateways', 'general'];
const SETTINGS_TAB_LABELS = {
  appearance: '外观与头像',
  agents: 'Agent 配置',
  gateways: '网关与凭据',
  general: '通用偏好'
};
const SETTINGS_THEMES = [
  { id: 'retro-warm', name: '像素复古', desc: '暖米纸面 · 像素边框（默认）', swatch: 'pixel' },
  { id: 'modern-light', name: '现代浅色', desc: '通透留白 · 柔和圆角', swatch: 'modern-light' },
  { id: 'dark-ops', name: '深色运维', desc: '低亮护眼 · 终端氛围', swatch: 'dark-ops' },
  { id: 'chat-y2k', name: 'ChatY2K 复古', desc: '经典蓝条 · Win98 立体灰框', swatch: 'chat-y2k' }
];
let settingsOpen = false;
let settingsTab = 'appearance';
let settingsAgents = [];
let settingsAgentsLoaded = false;
let settingsAgentsLoading = false;
let settingsAgentsError = '';

function settingsThemeAvailable(id) {
  return EXT.getThemes().some((t) => t && t.id === id);
}

function currentThemeOptionId() {
  const cur = EXT.getCurrentTheme();
  return SETTINGS_THEMES.some((t) => t.id === cur) ? cur : 'pixel';
}

function openSettings(tab) {
  const overlay = $('settingsOverlay');
  if (!overlay) return false;
  if (typeof tab === 'string' && SETTINGS_TAB_IDS.includes(tab)) settingsTab = tab;
  settingsOpen = true;
  overlay.hidden = false;
  if (overlay.classList && typeof overlay.classList.add === 'function') overlay.classList.add('open');
  renderSettingsPanel();
  if (settingsTab === 'agents') loadSettingsAgents();
  return true;
}

function closeSettings() {
  const overlay = $('settingsOverlay');
  if (overlay) {
    overlay.hidden = true;
    if (overlay.classList && typeof overlay.classList.remove === 'function') overlay.classList.remove('open');
  }
  settingsOpen = false;
  return true;
}

function toggleSettings(tab) {
  if (settingsOpen) return closeSettings();
  return openSettings(tab);
}

function selectSettingsTab(tab) {
  if (!SETTINGS_TAB_IDS.includes(tab)) return false;
  settingsTab = tab;
  renderSettingsPanel();
  if (tab === 'agents' && settingsOpen) loadSettingsAgents();
  return true;
}

function applyThemeOption(themeId) {
  if (!SETTINGS_THEMES.some((t) => t.id === themeId)) return false;
  if (!settingsThemeAvailable(themeId)) return false;
  const ok = EXT.applyTheme(themeId, { persist: true, resetTokens: true });
  if (ok) {
    renderSettingsPanel();
    toast('已切换主题');
  }
  return ok;
}

async function loadSettingsAgents(force) {
  if (settingsAgentsLoading) return;
  if (settingsAgentsLoaded && !force) return;
  settingsAgentsLoading = true;
  settingsAgentsError = '';
  try {
    const data = await api('/api/agents');
    if (data && data.ok !== false && Array.isArray(data.agents)) {
      settingsAgents = data.agents;
      settingsAgentsLoaded = true;
    } else {
      settingsAgentsError = (data && data.error) || '读取 Agent 配置失败';
    }
  } catch (err) {
    settingsAgentsError = (err && err.message) || '读取 Agent 配置失败';
  } finally {
    settingsAgentsLoading = false;
  }
  if (settingsOpen) renderSettingsPanel();
}

function settingsActorIds() {
  const base = ['keith', 'antigravity', 'codex', 'dsh', 'muse'];
  let custom = {};
  try { custom = typeof getCustomProfiles === 'function' ? (getCustomProfiles() || {}) : {}; } catch (_) { custom = {}; }
  const ids = base.concat(Object.keys(custom).filter((k) => k && !base.includes(k)));
  for (const a of settingsAgents) {
    const id = String((a && (a.agentId || a.agent || a.id || a.name)) || '').trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function settingsProfileRowHtml(actorId) {
  const profile = typeof getActorProfile === 'function'
    ? getActorProfile(actorId)
    : { label: actorId, img: '', avatarUrl: '' };
  const label = profile.label || actorId;
  const avatarHtml = profile.img
    ? '<img src="' + esc(profile.img) + '" alt="' + esc(label) + '">'
    : '<span>' + esc(label.slice(0, 1)) + '</span>';
  const ownerText = typeof isOwnerActor === 'function' && isOwnerActor(actorId)
    ? '当前账号 · 本地资料'
    : '归属：' + esc(typeof getOwnerLabel === 'function' ? getOwnerLabel() : '') + ' · 本地资料';
  return '<div class="profile-row" data-profile-actor="' + esc(actorId) + '">' +
    '<span class="profile-avatar">' + avatarHtml + '</span>' +
    '<div class="profile-meta">' +
      '<div class="profile-name">' + esc(label) + '</div>' +
      '<div class="profile-id">' + esc(actorId) + ' · ' + ownerText + '</div>' +
    '</div>' +
    '<input class="profile-input" type="text" data-profile-input="' + esc(actorId) + '" data-actor="' + esc(actorId) + '" value="' + esc(label) + '" placeholder="输入昵称" aria-label="' + esc(actorId) + ' 昵称">' +
    '<button class="btn" type="button" data-settings-action="upload-avatar" data-actor="' + esc(actorId) + '" title="上传本地头像（仅保存在此浏览器）">上传头像</button>' +
    '<button class="btn" type="button" data-settings-action="reset-profile" data-actor="' + esc(actorId) + '" title="恢复默认昵称与头像">重置</button>' +
    '<input type="file" accept="image/*" data-profile-file="' + esc(actorId) + '" data-actor="' + esc(actorId) + '" hidden>' +
  '</div>';
}

function settingsAppearanceHtml() {
  const cur = currentThemeOptionId();
  const cards = SETTINGS_THEMES.filter((t) => settingsThemeAvailable(t.id)).map((t) =>
    '<button type="button" class="theme-card' + (t.id === cur ? ' active' : '') + '" data-theme-option="' + esc(t.id) + '" aria-pressed="' + (t.id === cur ? 'true' : 'false') + '">' +
      '<span class="theme-swatch ' + esc(t.swatch) + '"></span>' +
      '<span class="theme-name">' + esc(t.name) + '</span>' +
      '<span class="theme-desc">' + esc(t.desc) + '</span>' +
    '</button>'
  ).join('');
  const profiles = settingsActorIds().map((id) => settingsProfileRowHtml(id)).join('');
  return '<section class="settings-section" data-settings-pane="appearance">' +
    '<div class="settings-sec-title">外观主题</div>' +
    '<div class="theme-grid">' + cards + '</div>' +
    '<div class="settings-muted">主题切换即时生效并保存在当前浏览器（localStorage: ab_theme）；默认像素复古。</div>' +
    '<div class="settings-sec-title">Agent 昵称与头像</div>' +
    '<div class="settings-muted">仅覆盖当前浏览器显示（localStorage: ab_actor_profiles），不改变 Broker 数据与真实身份。</div>' +
    '<div class="settings-profiles">' + profiles + '</div>' +
  '</section>';
}

function settingsAgentsHtml() {
  let inner = '';
  if (settingsAgentsLoading && !settingsAgents.length) {
    inner = '<div class="settings-muted">正在读取 Agent 配置…</div>';
  } else if (settingsAgentsError && !settingsAgents.length) {
    inner = '<div class="settings-muted">读取失败：' + esc(settingsAgentsError) + '</div>';
  } else if (!settingsAgents.length) {
    inner = '<div class="settings-muted">暂无注册 Agent（/api/agents 返回空列表）。</div>';
  } else {
    inner = settingsAgents.map((a) => {
      const id = String((a && (a.agentId || a.agent || a.id || a.name)) || '').trim();
      if (!id) return '';
      const label = typeof getActorLabel === 'function' ? getActorLabel(id) : id;
      const status = String((a && (a.status || a.state)) || 'unknown');
      const kind = (a && a.kind) ? String(a.kind) : '';
      const tenant = (a && a.tenantId) ? String(a.tenantId) : '';
      return '<div class="settings-list-row" data-agent-id="' + esc(id) + '">' +
        '<span class="settings-list-name">' + esc(label) + ' <span class="settings-muted">(' + esc(id) + ')</span></span>' +
        (kind ? '<span class="settings-badge">' + esc(kind) + '</span>' : '') +
        (tenant ? '<span class="settings-badge">租户 ' + esc(tenant) + '</span>' : '') +
        '<span class="settings-badge">' + esc(status) + '</span>' +
      '</div>';
    }).join('');
  }
  return '<section class="settings-section" data-settings-pane="agents">' +
    '<div class="settings-sec-title">注册 Agent（只读）</div>' +
    '<div class="settings-muted">数据来自 Broker <code>/api/agents</code>，本面板不修改、不推测在线状态。</div>' +
    '<div class="settings-list">' + inner + '</div>' +
    '<div class="settings-actions"><button class="btn" type="button" data-settings-action="refresh-agents">刷新列表</button></div>' +
  '</section>';
}

function settingsGatewaysHtml() {
  return '<section class="settings-section" data-settings-pane="gateways">' +
    '<div class="settings-sec-title">网关与凭据（只读说明）</div>' +
    '<div class="settings-muted">凭据与网关配置保存在服务端安全目录，看板不读取、不展示、不缓存任何密钥或令牌。需要修改时请在服务端配置文件或由管理员操作。</div>' +
    '<div class="settings-list">' +
      '<div class="settings-list-row"><span class="settings-list-name">Broker 本地网关</span><span class="settings-badge">服务端管理</span></div>' +
      '<div class="settings-list-row"><span class="settings-list-name">Muse 云端通道</span><span class="settings-badge">服务端管理</span></div>' +
      '<div class="settings-list-row"><span class="settings-list-name">模型网关（Antigravity / Codex / DSH）</span><span class="settings-badge">宿主侧配置</span></div>' +
    '</div>' +
  '</section>';
}

function settingsGeneralHtml() {
  const curTheme = SETTINGS_THEMES.find((t) => t.id === currentThemeOptionId());
  let localReady = false;
  try { localReady = typeof localStorage !== 'undefined' && !!localStorage; } catch (_) { localReady = false; }
  return '<section class="settings-section" data-settings-pane="general">' +
    '<div class="settings-sec-title">通用偏好</div>' +
    '<div class="settings-list">' +
      '<div class="settings-list-row"><span class="settings-list-name">当前主题</span><span class="settings-badge">' + esc(curTheme ? curTheme.name : EXT.getCurrentTheme()) + '</span></div>' +
      '<div class="settings-list-row"><span class="settings-list-name">本地偏好存储</span><span class="settings-badge">' + (localReady ? '可用（localStorage）' : '不可用') + '</span></div>' +
      '<div class="settings-list-row"><span class="settings-list-name">数据作用域</span><span class="settings-badge">仅当前浏览器</span></div>' +
    '</div>' +
    '<div class="settings-muted">看板偏好仅保存在本机浏览器，不会同步到 Broker 或其他成员。</div>' +
  '</section>';
}

function renderSettingsPanel() {
  const overlay = $('settingsOverlay');
  if (!overlay) return;
  if (!SETTINGS_TAB_IDS.includes(settingsTab)) settingsTab = 'appearance';
  let bodyHtml;
  if (settingsTab === 'agents') bodyHtml = settingsAgentsHtml();
  else if (settingsTab === 'gateways') bodyHtml = settingsGatewaysHtml();
  else if (settingsTab === 'general') bodyHtml = settingsGeneralHtml();
  else bodyHtml = settingsAppearanceHtml();
  const tabsHtml = SETTINGS_TAB_IDS.map((id) =>
    '<button type="button" class="settings-tab' + (id === settingsTab ? ' active' : '') + '" role="tab" data-settings-tab="' + id + '" aria-selected="' + (id === settingsTab ? 'true' : 'false') + '">' + esc(SETTINGS_TAB_LABELS[id]) + '</button>'
  ).join('');
  overlay.innerHTML =
    '<div class="settings-panel" role="dialog" aria-modal="true" aria-label="设置中心">' +
      '<div class="settings-head">' +
        '<div><div class="settings-title">设置中心</div><div class="settings-muted">外观 · 昵称头像 · Agent 配置 · 网关与凭据</div></div>' +
        '<button type="button" class="settings-close" data-settings-action="close" aria-label="关闭设置" title="关闭">×</button>' +
      '</div>' +
      '<div class="settings-tabs" role="tablist" aria-label="设置分类">' + tabsHtml + '</div>' +
      '<div class="settings-body" id="settingsBody">' + bodyHtml + '</div>' +
    '</div>';
}

function closestSettingsEl(target, attr) {
  let el = target;
  let guard = 0;
  while (el && guard++ < 8) {
    if (typeof el.getAttribute === 'function') {
      try {
        const val = el.getAttribute(attr);
        if (val !== null && val !== undefined) return { el, value: val };
      } catch (_) {}
    }
    if (typeof el.closest === 'function') {
      try {
        const found = el.closest('[' + attr + ']');
        if (found) {
          const val2 = typeof found.getAttribute === 'function' ? found.getAttribute(attr) : null;
          if (val2 !== null && val2 !== undefined) return { el: found, value: val2 };
        }
      } catch (_) {}
    }
    el = el.parentElement || el.parentNode || null;
  }
  return null;
}

function triggerSettingsAvatarPick(actor) {
  const id = String(actor || '').trim();
  if (!id) return false;
  const selector = '[data-profile-file][data-actor="' + id + '"]';
  const overlay = $('settingsOverlay');
  let input = null;
  if (overlay && typeof overlay.querySelector === 'function') {
    try { input = overlay.querySelector(selector); } catch (_) { input = null; }
  }
  if (!input && typeof document.querySelector === 'function') {
    try { input = document.querySelector(selector); } catch (_) { input = null; }
  }
  if (input && typeof input.click === 'function') { input.click(); return true; }
  return false;
}

function handleSettingsClick(target) {
  if (!settingsOpen) return false;
  const overlay = $('settingsOverlay');
  if (target && target === overlay) return closeSettings();
  const themeHit = closestSettingsEl(target, 'data-theme-option');
  if (themeHit) return applyThemeOption(themeHit.value);
  const tabHit = closestSettingsEl(target, 'data-settings-tab');
  if (tabHit) return selectSettingsTab(tabHit.value);
  const actHit = closestSettingsEl(target, 'data-settings-action');
  if (actHit) {
    const action = actHit.value;
    if (action === 'close') return closeSettings();
    if (action === 'refresh-agents') { loadSettingsAgents(true); return true; }
    const actor = (actHit.el && typeof actHit.el.getAttribute === 'function')
      ? (actHit.el.getAttribute('data-actor') || '')
      : '';
    if (action === 'upload-avatar') return triggerSettingsAvatarPick(actor);
    if (action === 'reset-profile') return resetActorProfile(actor);
    return false;
  }
  return false;
}

function handleSettingsChange(target) {
  if (!settingsOpen) return false;
  const inputHit = closestSettingsEl(target, 'data-profile-input');
  if (inputHit) {
    const actor = (target && typeof target.getAttribute === 'function' && target.getAttribute('data-actor'))
      || (inputHit.el && typeof inputHit.el.getAttribute === 'function' && inputHit.el.getAttribute('data-actor'))
      || '';
    return handleProfileInput(actor, target ? target.value : '');
  }
  const fileHit = closestSettingsEl(target, 'data-profile-file');
  if (fileHit) {
    const actor = (target && typeof target.getAttribute === 'function' && target.getAttribute('data-actor'))
      || (fileHit.el && typeof fileHit.el.getAttribute === 'function' && fileHit.el.getAttribute('data-actor'))
      || '';
    const file = target && target.files && target.files[0];
    if (file) handleProfileAvatarFile(actor, file);
    return true;
  }
  return false;
}

function handleProfileInput(actorId, value) {
  const id = String(actorId || '').trim();
  if (!id) return false;
  const defaultLabel = (ROLES[id] && ROLES[id].label) || '';
  const next = String(value == null ? '' : value).trim();
  const saved = saveCustomProfiles({ [id]: { label: (!next || next === defaultLabel) ? '' : next } });
  if (settingsOpen) renderSettingsPanel();
  return saved;
}

async function handleProfileAvatarFile(actorId, file) {
  const id = String(actorId || '').trim();
  if (!id || !file) return false;
  if (file.size && Number(file.size) > 300 * 1024) {
    toast('头像文件过大（上限 300KB）', 'err');
    return false;
  }
  let dataUrl = '';
  try { dataUrl = await fileToDataUrl(file); } catch (_) { dataUrl = ''; }
  if (!dataUrl || !/^data:image\//i.test(String(dataUrl))) {
    toast('头像读取失败，仅支持图片文件', 'err');
    return false;
  }
  // 捷径：头像存为本地 data URL（上限 300KB）；需要跨浏览器共享头像时改走 /api/uploads
  saveCustomProfiles({ [id]: { avatarUrl: dataUrl } });
  if (settingsOpen) renderSettingsPanel();
  toast('头像已保存到本地');
  return true;
}

function resetActorProfile(actorId) {
  const id = String(actorId || '').trim();
  if (!id) return false;
  saveCustomProfiles({ [id]: { label: '', avatarUrl: '' } });
  if (settingsOpen) renderSettingsPanel();
  return true;
}

function initStoredTheme() {
  let saved = '';
  try { saved = localStorage.getItem('ab_theme') || ''; } catch (_) { saved = ''; }
  if (saved && typeof saved === 'string' && EXT.getThemes().some((t) => t && t.id === saved)) {
    EXT.applyTheme(saved, { resetTokens: false });
  }
}

function initSettingsCenter() {
  const btn = $('btnSettings');
  if (btn) btn.onclick = () => toggleSettings();
  const overlay = $('settingsOverlay');
  if (overlay && typeof overlay.addEventListener === 'function') {
    overlay.addEventListener('click', (ev) => {
      const target = ev && ev.target ? ev.target : null;
      if (target) handleSettingsClick(target);
    });
    overlay.addEventListener('change', (ev) => {
      const target = ev && ev.target ? ev.target : null;
      if (target) handleSettingsChange(target);
    });
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', (ev) => {
      if (ev && ev.key === 'Escape' && settingsOpen) closeSettings();
    });
  }
  window.__abRefreshSettings = () => { if (settingsOpen) renderSettingsPanel(); };
}

initSettingsCenter();
initStoredTheme();
initComposerContextMenu();
initComposerUpload();
initNewSessionMenu();
initComposerResize();
if (URL_PARAMS.get('view') === 'collab') {
  EXT.openPanel('collab');
}
loadAgyModels();
loadDshModels();
loadCodexModels();
refresh();
setInterval(refresh, 2000);
startRealtimeEvents();
