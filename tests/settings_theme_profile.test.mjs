// Offline tests for: unified settings center (appearance/agents/gateways/general),
// three theme profiles with persistence, custom actor profiles (nickname/avatar),
// and context-menu paste snapshot + host clipboard fallback.
// Pure offline: no real ports, no real Broker, no PowerShell. Reuses the vm + FakeElement
// style of tests/campaigns_visual_ui.test.mjs and tests/frontend_ext_collab.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const UI_DIR = path.join(ROOT, 'broker', 'board-ui');
const htmlSource = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
const cssSource = fs.readFileSync(path.join(UI_DIR, 'styles.css'), 'utf8');
const appSource = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8');

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

async function waitFor(check, tries = 200) {
  for (let i = 0; i < tries; i++) {
    let v = false;
    try { v = check(); } catch { v = false; }
    if (v) return v;
    await new Promise((r) => setImmediate(r));
  }
  return check();
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function parseAttributes(str, assign) {
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(str))) {
    const name = m[1];
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    assign(name, decodeEntities(value));
  }
}

function matchSimple(el, selector) {
  let sel = String(selector || '').trim();
  if (!sel) return false;
  if (sel === '*') return true;
  const re = /^([a-zA-Z][a-zA-Z0-9-]*)|#([A-Za-z0-9_-]+)|\.([A-Za-z0-9_-]+)|\[([^\]]+)\]/g;
  let consumed = 0;
  let m;
  let any = false;
  let ok = true;
  while ((m = re.exec(sel))) {
    if (m.index !== consumed) { ok = false; break; }
    consumed = re.lastIndex;
    any = true;
    if (m[1] && el.tagName !== m[1].toUpperCase()) { ok = false; break; }
    if (m[2] && String(el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') : '') || '') !== m[2]) { ok = false; break; }
    if (m[3] && !el.classList.contains(m[3])) { ok = false; break; }
    if (m[4]) {
      const am = m[4].match(/^\s*([A-Za-z0-9_:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*$/);
      if (!am) { ok = false; break; }
      const actual = typeof el.getAttribute === 'function' ? el.getAttribute(am[1]) : null;
      if (am[2] === undefined && am[3] === undefined && am[4] === undefined) {
        if (actual === null) { ok = false; break; }
      } else {
        const want = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4];
        if (actual === null || actual !== want) { ok = false; break; }
      }
    }
  }
  return ok && any && consumed === sel.length;
}

function matchesSelector(el, selector) {
  for (const part of String(selector || '').split(',')) {
    const s = part.trim();
    if (!s) continue;
    const chain = s.split(/\s+/);
    if (chain.length === 1) {
      if (matchSimple(el, chain[0])) return true;
      continue;
    }
    if (!matchSimple(el, chain[chain.length - 1])) continue;
    let cur = el.parentNode;
    let idx = chain.length - 2;
    while (cur && idx >= 0) {
      if (matchSimple(cur, chain[idx])) idx -= 1;
      cur = cur.parentNode || null;
    }
    if (idx < 0) return true;
  }
  return false;
}

function camelToKebab(str) {
  return String(str).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

class FakeClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  _sync(str) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
  _str() { return [...this.set].join(' '); }
  add(...cs) {
    for (const c of cs) for (const x of String(c).split(/\s+/)) if (x) this.set.add(x);
    this.el._className = this._str();
    if (this.el.attrs) this.el.attrs.set('class', this.el._className);
  }
  remove(...cs) {
    for (const c of cs) for (const x of String(c).split(/\s+/)) if (x) this.set.delete(x);
    this.el._className = this._str();
    if (this.el.attrs) this.el.attrs.set('class', this.el._className);
  }
  toggle(c, force) {
    const has = this.set.has(c);
    const next = force === undefined ? !has : !!force;
    if (next) this.set.add(c); else this.set.delete(c);
    this.el._className = this._str();
    if (this.el.attrs) this.el.attrs.set('class', this.el._className);
    return next;
  }
  contains(c) { return this.set.has(c); }
  replace(a, b) { if (this.set.has(a)) { this.set.delete(a); this.set.add(b); this.el._className = this._str(); return true; } return false; }
  toString() { return this._str(); }
}

class FakeElement {
  constructor(tagName, id = '') {
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.attrs = new Map();
    this._className = '';
    this.classList = new FakeClassList(this);
    this.id = id || '';
    this._listeners = new Map();
    this.children = [];
    this.parentNode = null;
    this.ownerDocument = null;
    this.value = '';
    this.files = [];
    this.options = [];
    this.open = false;
    this.hidden = false;
    this.disabled = false;
    this.focused = false;
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.clientHeight = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this._rawHtml = null;
    this._textParts = [];
    this.style = {
      setProperty(k, v) { this[k] = v; },
      removeProperty(k) { delete this[k]; },
      getPropertyValue(k) { return this[k] !== undefined ? this[k] : ''; },
    };
  }
  get className() { return this._className; }
  set className(v) {
    this._className = String(v ?? '');
    this.classList._sync(this._className);
    if (this.attrs) this.attrs.set('class', this._className);
  }
  get dataset() {
    const el = this;
    return new Proxy({}, {
      get(_, prop) {
        if (typeof prop !== 'string') return undefined;
        const v = el.getAttribute('data-' + camelToKebab(prop));
        return v === null ? undefined : v;
      },
      set(_, prop, value) {
        if (typeof prop === 'string') el.setAttribute('data-' + camelToKebab(prop), String(value));
        return true;
      },
      has(_, prop) { return typeof prop === 'string' && el.getAttribute('data-' + camelToKebab(prop)) !== null; },
    });
  }
  get textContent() {
    const own = (this._textParts || []).join('');
    if (!this.children.length) return own;
    return own + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._textParts = [String(v ?? '')];
    this.children = [];
    this._rawHtml = null;
  }
  get innerHTML() {
    if (this._rawHtml !== null) return this._rawHtml;
    return this.children.map(serializeEl).join('');
  }
  set innerHTML(value) {
    const raw = String(value ?? '');
    this._rawHtml = raw;
    this.children = [];
    this._textParts = [];
    parseHtmlInto(this, raw);
  }
  getAttribute(k) {
    const key = String(k);
    if (key === 'class') return this._className || (this.attrs.get('class') ?? null);
    if (key === 'id') return this.id || (this.attrs.get('id') ?? null);
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }
  setAttribute(k, v) {
    const key = String(k);
    const val = String(v);
    this.attrs.set(key, val);
    if (key === 'id') this.id = val;
    else if (key === 'class') { this._className = val; this.classList._sync(val); }
    else if (key === 'hidden') this.hidden = true;
    else if (key === 'value') this.value = val;
    else if (key === 'type') this.type = val;
    else if (key === 'disabled') this.disabled = true;
  }
  removeAttribute(k) {
    const key = String(k);
    this.attrs.delete(key);
    if (key === 'hidden') this.hidden = false;
    else if (key === 'disabled') this.disabled = false;
  }
  hasAttribute(k) { return this.getAttribute(k) !== null; }
  appendChild(child) {
    if (!child) return child;
    child.parentNode = this;
    if (this.ownerDocument && !child.ownerDocument) child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    this._rawHtml = null;
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child) child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode && typeof this.parentNode.removeChild === 'function') this.parentNode.removeChild(this);
    else this.parentNode = null;
  }
  contains(node) {
    let cur = node;
    while (cur) { if (cur === this) return true; cur = cur.parentNode || null; }
    return false;
  }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let cur = this;
    while (cur) { if (matchesSelector(cur, selector)) return cur; cur = cur.parentNode || null; }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    let found = null;
    const walk = (el) => {
      for (const child of el.children) {
        if (found) return;
        if (matchesSelector(child, selector)) { found = child; return; }
        walk(child);
        if (found) return;
      }
    };
    walk(this);
    return found;
  }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  focus() {
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    this.focused = false;
    if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  select() { this.selectionStart = 0; this.selectionEnd = String(this.value ?? '').length; }
  addEventListener(ev, fn) {
    if (typeof fn !== 'function') return;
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
  getBoundingClientRect() { return { left: 0, top: 0, right: 12, bottom: 12, width: 12, height: 12 }; }
  scrollIntoView() {}
  click() {
    if (typeof this.onclick === 'function') return this.onclick({ target: this, preventDefault() {}, stopPropagation() {} });
    return undefined;
  }
}

function serializeEl(el) {
  const tag = String(el.tagName || 'div').toLowerCase();
  const map = new Map(el.attrs || []);
  if (el.id && !map.has('id')) map.set('id', el.id);
  if (el.className && map.get('class') !== el.className) map.set('class', el.className);
  if (el.hidden && !map.has('hidden')) map.set('hidden', '');
  if (el.value !== undefined && el.value !== '' && !map.has('value') && ['INPUT', 'TEXTAREA', 'SELECT', 'OPTION'].includes(el.tagName)) map.set('value', el.value);
  if (el.tagName === 'IMG' && el.src && !map.has('src')) map.set('src', el.src);
  if (el.tagName === 'IMG' && el.alt && !map.has('alt')) map.set('alt', el.alt);
  let s = '<' + tag;
  for (const [k, v] of map) s += ' ' + k + '="' + escapeAttr(v) + '"';
  s += '>';
  if (['img', 'input', 'br', 'hr', 'meta', 'link'].includes(tag)) return s;
  s += (el._textParts || []).join('') + el.children.map(serializeEl).join('');
  s += '</' + tag + '>';
  return s;
}

function parseHtmlInto(root, html) {
  const stack = [root];
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(html))) {
    const text = html.slice(last, m.index);
    if (text.trim()) stack[stack.length - 1]._textParts.push(decodeEntities(text));
    last = re.lastIndex;
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const tag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tag) { stack.length = i; break; }
      }
      continue;
    }
    const tag = m[2].toUpperCase();
    const selfClose = m[4] === '/' || voidTags.has(m[2].toLowerCase());
    const child = new FakeElement(tag);
    if (stack[stack.length - 1].ownerDocument) child.ownerDocument = stack[stack.length - 1].ownerDocument;
    parseAttributes(m[3] || '', (k, v) => child.setAttribute(k, v));
    const parent = stack[stack.length - 1];
    child.parentNode = parent;
    parent.children.push(child);
    if (!selfClose) stack.push(child);
  }
  const tail = html.slice(last);
  if (tail.trim()) stack[stack.length - 1]._textParts.push(decodeEntities(tail));
}

class FakeFileReader {
  constructor() { this.result = null; this.onload = null; this.onerror = null; this.onloadend = null; }
  readAsDataURL(file) {
    const p = file && typeof file.arrayBuffer === 'function' ? file.arrayBuffer() : Promise.resolve(new ArrayBuffer(0));
    Promise.resolve(p).then((buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      this.result = 'data:' + ((file && file.type) || 'application/octet-stream') + ';base64,' + Buffer.from(bin, 'binary').toString('base64');
      if (typeof this.onload === 'function') this.onload({ target: this });
      if (typeof this.onloadend === 'function') this.onloadend({ target: this });
    }, (err) => { if (typeof this.onerror === 'function') this.onerror(err); });
  }
  readAsArrayBuffer(file) {
    if (file && typeof file.arrayBuffer === 'function') {
      file.arrayBuffer().then((buf) => {
        this.result = buf;
        if (typeof this.onload === 'function') this.onload({ target: this });
      }, (err) => { if (typeof this.onerror === 'function') this.onerror(err); });
    }
  }
}

function makeDefaultState(overrides = {}) {
  const now = Date.now();
  return {
    ok: true,
    pid: 1,
    roomId: 'room-a',
    rooms: [{ room_id: 'room-a', title: '房间 A', status: 'active', msg_count: 1, active_task_count: 0, last_activity_at: now }],
    messages: [{ msg_id: 'm-1', sender: 'antigravity', created_at: now, content: '大家好，这是默认消息', msg_type: 'message' }],
    tasks: [],
    bindings: [],
    roomBindings: [],
    ...overrides,
  };
}

function createHarness(options = {}) {
  const elements = new Map();
  const storage = new Map(options.storage ? options.storage.entries() : []);
  const storageWrites = [];
  const sessionStore = new Map();
  const calls = [];

  const document = new FakeElement('DOCUMENT', '#document');
  document.ownerDocument = document;
  document.documentElement = new FakeElement('HTML', 'html');
  document.documentElement.ownerDocument = document;
  document.documentElement.parentNode = document;
  document.body = new FakeElement('BODY', 'body');
  document.body.ownerDocument = document;
  document.body.parentNode = document;
  document.head = new FakeElement('HEAD', 'head');
  document.head.ownerDocument = document;
  document.head.parentNode = document;
  document.title = '';
  document.activeElement = null;
  document.createElement = (tag) => {
    const el = new FakeElement(String(tag || 'div').toUpperCase());
    el.ownerDocument = document;
    return el;
  };

  const element = (id) => {
    if (elements.has(id)) return elements.get(id);
    const el = new FakeElement('DIV', id);
    el.ownerDocument = document;
    el.parentNode = document.body;
    elements.set(id, el);
    return el;
  };
  document.getElementById = (id) => {
    if (id === 'body') return document.body;
    if (id === 'html' || id === 'documentElement') return document.documentElement;
    return element(id);
  };
  const collectDocumentElements = () => {
    const out = [];
    const seen = new Set();
    const push = (el) => { if (el && !seen.has(el)) { seen.add(el); out.push(el); } };
    const walk = (el) => { for (const c of el.children) { push(c); walk(c); } };
    walk(document.body);
    walk(document.documentElement);
    for (const el of elements.values()) push(el);
    return out;
  };
  document.querySelectorAll = (sel) => collectDocumentElements().filter((el) => matchesSelector(el, sel));
  document.querySelector = (sel) => collectDocumentElements().find((el) => matchesSelector(el, sel)) || null;

  // Pre-create the panel shell with the attributes from index.html.
  element('settingsOverlay').hidden = true;
  element('settingsOverlay').setAttribute('hidden', '');
  element('settingsOverlay').className = 'settings-overlay';
  element('boardContextMenu').hidden = true;
  element('boardContextMenu').setAttribute('hidden', '');
  element('boardContextMenu').className = 'ctx-menu';
  element('btnSettings').className = 'btn icon-btn settings-btn';
  element('msgInput').tagName = 'TEXTAREA';
  element('msgInput').value = '';
  element('msgList').className = 'feed';
  element('attachmentBar').hidden = true;

  for (const id of ['agyModel', 'codexModel', 'dshModel', 'agyEffort', 'codexEffort', 'dshEffort']) {
    const sel = element(id);
    sel.tagName = 'SELECT';
    sel.value = '';
  }
  element('extPanelHost').hidden = true;

  const location = {
    href: 'http://127.0.0.1:18866/board' + (options.search || ''),
    origin: 'http://127.0.0.1:18866',
    search: options.search || '',
    pathname: '/board',
    hash: '',
  };
  const history = {
    replaceState(_, __, nextUrl) {
      try {
        const r = new URL(nextUrl, location.origin);
        location.href = r.href;
        location.search = r.search;
        location.pathname = r.pathname;
      } catch {}
    },
  };

  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); storageWrites.push({ op: 'set', key: k, value: String(v) }); },
    removeItem: (k) => { storage.delete(k); storageWrites.push({ op: 'remove', key: k }); },
    clear: () => { for (const k of [...storage.keys()]) storage.delete(k); storageWrites.push({ op: 'clear' }); },
    key: (i) => [...storage.keys()][i] ?? null,
    get length() { return storage.size; },
  };
  const sessionStorage = {
    getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
    setItem: (k, v) => { sessionStore.set(k, String(v)); },
    removeItem: (k) => { sessionStore.delete(k); },
    clear: () => { sessionStore.clear(); },
  };

  const navigatorObject = options.navigator || {};
  const winListeners = new Map();
  const windowObject = {
    innerWidth: 1280,
    innerHeight: 720,
    location,
    localStorage,
    sessionStorage,
    navigator: navigatorObject,
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      if (winListeners.has(ev)) winListeners.set(ev, winListeners.get(ev).filter((x) => x !== fn));
    },
    dispatch(ev, payload = {}) { for (const fn of [...(winListeners.get(ev) || [])]) fn(payload); },
    getSelection: () => '',
    requestAnimationFrame: (fn) => { try { if (typeof fn === 'function') fn(); } catch {} return 1; },
    cancelAnimationFrame: () => {},
    matchMedia: (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  windowObject.window = windowObject;

  const defaultUpload = {
    ok: true, id: 'up-avatar-1', filename: 'avatar-x.png', url: '/uploads/avatar-x.png',
    filePath: '/uploads/avatar-x.png', mimeType: 'image/png', size: 10, isImage: true,
  };
  const defaultHostClip = { ok: true, kind: 'text', text: '宿主机文字' };

  const fetchStub = async (url, opt = {}) => {
    const raw = String(url);
    const method = String(opt.method || 'GET').toUpperCase();
    let body = null;
    const rawBody = opt.body !== undefined && opt.body !== null ? String(opt.body) : null;
    if (opt.body && typeof opt.body === 'string') {
      try { body = JSON.parse(opt.body); } catch { body = opt.body; }
    }
    const headers = {};
    try {
      if (opt.headers) {
        if (typeof opt.headers.forEach === 'function' && typeof opt.headers.get === 'function') {
          opt.headers.forEach((v, k) => { headers[String(k).toLowerCase()] = String(v); });
        } else if (Array.isArray(opt.headers)) {
          for (const pair of opt.headers) if (pair && pair.length >= 2) headers[String(pair[0]).toLowerCase()] = String(pair[1]);
        } else if (typeof opt.headers === 'object') {
          for (const [k, v] of Object.entries(opt.headers)) headers[String(k).toLowerCase()] = String(v);
        }
      }
    } catch {}
    const call = { url: raw, method, body, rawBody, headers };
    calls.push(call);

    if (raw === '/api/state' || raw.startsWith('/api/state?') || raw.startsWith('/api/state&')) {
      const state = typeof options.stateHandler === 'function' ? options.stateHandler(raw, call) : makeDefaultState(options.stateOverrides || {});
      return Response.json(state);
    }
    if (raw === '/api/clipboard/read' && method === 'POST') {
      if (options.clipboardBackendError) {
        return Response.json({ ok: false, error: 'Clipboard read failed', code: 'CLIPBOARD_UNAVAILABLE' }, { status: 503 });
      }
      const resp = typeof options.clipboardHandler === 'function'
        ? options.clipboardHandler(raw, call)
        : (options.hostClipboard || defaultHostClip);
      return Response.json(resp);
    }
    if (raw === '/api/uploads' && method === 'POST') {
      if (options.uploadError) return Response.json({ ok: false, error: 'upload failed' }, { status: 500 });
      const resp = typeof options.uploadResponse === 'function'
        ? options.uploadResponse(raw, call)
        : (options.uploadResponse || defaultUpload);
      return Response.json(resp);
    }
    if (raw === '/api/agents' || raw.startsWith('/api/agents?') || raw.startsWith('/api/agents/')) {
      if (options.agentsError) return Response.json({ ok: false, error: 'agents unavailable' }, { status: 500 });
      return Response.json(options.agentsPayload || {
        ok: true,
        agents: [
          { agent: 'dsh', displayName: '大肥鱼', status: 'idle' },
          { agent: 'antigravity', displayName: '哈基米', status: 'idle' },
        ],
      });
    }
    if (raw.startsWith('/api/gateways')) {
      if (options.gatewaysError) return Response.json({ ok: false, error: 'gateways unavailable' }, { status: 500 });
      return Response.json(options.gatewaysPayload || { ok: true, gateways: [] });
    }
    if (raw.startsWith('/api/settings')) {
      return Response.json({ ok: true, settings: {}, ...(options.settingsPayload || {}) });
    }
    if (raw === '/api/post') return Response.json({ ok: true, id: 'msg-ok' });
    if (raw.endsWith('-models') || raw.includes('-models?')) return Response.json({ ok: true, models: [] });
    if (raw.startsWith('/api/sessions/new')) return Response.json({ ok: true, model: '' });
    if (raw.startsWith('/api/collab/')) return Response.json({ ok: true });
    return new Response('not found', { status: 404 });
  };

  const context = vm.createContext({
    window: windowObject,
    navigator: navigatorObject,
    document,
    localStorage,
    sessionStorage,
    location,
    history,
    fetch: fetchStub,
    URL,
    URLSearchParams,
    Response,
    Headers,
    Date,
    Promise,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { try { if (typeof fn === 'function') fn(); } catch {} return 1; },
    cancelAnimationFrame: () => {},
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    FileReader: FakeFileReader,
    Event: class FakeEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    CustomEvent: class FakeCustomEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
  });

  vm.runInContext(appSource, context, { filename: 'board-ui/app.js' });
  const ready = vm.runInContext('Promise.all([refresh(), loadAgyModels(), loadDshModels(), loadCodexModels()])', context);

  const makeEvent = (type, el, extra = {}) => {
    const ev = {
      type,
      target: extra.target || el,
      currentTarget: el,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      propagationStopped: false,
      immediateStopped: false,
      clientX: 0,
      clientY: 0,
      button: 0,
      key: '',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault() { this.defaultPrevented = true; this.__pd = (this.__pd || 0) + 1; },
      stopPropagation() { this.propagationStopped = true; this.__sp = (this.__sp || 0) + 1; },
      stopImmediatePropagation() { this.immediateStopped = true; this.propagationStopped = true; this.__sp = (this.__sp || 0) + 1; },
    };
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'target' || !(k in ev)) ev[k] = v;
      else if (k === 'preventDefault' || k === 'stopPropagation') ev[k] = v;
    }
    return ev;
  };

  const bubbleTypes = new Set(['click', 'contextmenu', 'mousedown', 'mouseup', 'change', 'input', 'keydown', 'keyup', 'submit', 'focusout']);
  const fire = async (el, type, extra = {}) => {
    if (!el) throw new Error('fire: element missing for ' + type);
    const ev = makeEvent(type, el, extra);
    let cur = el;
    while (cur) {
      ev.currentTarget = cur;
      const listeners = cur._listeners && typeof cur._listeners.get === 'function' ? [...(cur._listeners.get(type) || [])] : [];
      for (const fn of listeners) {
        const r = fn.call(cur, ev);
        if (r && typeof r.then === 'function') await r;
        if (ev.immediateStopped) break;
      }
      if (!ev.immediateStopped && typeof cur['on' + type] === 'function') {
        const r = cur['on' + type].call(cur, ev);
        if (r && typeof r.then === 'function') await r;
      } else if (!ev.immediateStopped && type === 'click' && typeof cur.getAttribute === 'function') {
        const code = cur.getAttribute('onclick');
        if (code) {
          const fn = vm.runInContext('(function(event){\n' + code + '\n})', context);
          const r = fn.call(cur, ev);
          if (r && typeof r.then === 'function') await r;
        }
      }
      if (!bubbleTypes.has(type) || ev.propagationStopped) break;
      cur = cur.parentNode || null;
    }
    return ev;
  };

  return {
    context,
    document,
    window: windowObject,
    element,
    storage,
    storageWrites,
    calls,
    run: (code) => vm.runInContext(code, context),
    ready,
    flush,
    fire,
    click: (el, extra) => fire(el, 'click', extra),
  };
}

function cssBlockFor(css, selectorRe) {
  const m = selectorRe.exec(css);
  if (!m) return '';
  const open = css.indexOf('{', m.index + m[0].length - 1);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return '';
}

function hasToken(block, name) {
  return new RegExp('--' + name + '\\s*:', 'i').test(block);
}

function tokenValue(block, name) {
  const m = block.match(new RegExp('--' + name + '\\s*:\\s*([^;]+)', 'i'));
  return m ? m[1].trim() : '';
}

function pickByActor(root, attr, actor) {
  return root.querySelector('[' + attr + '="' + actor + '"]') ||
    root.querySelector('[' + attr + '][data-actor="' + actor + '"]');
}

// ---------------------------------------------------------------------------
// 1. Static markers: HTML shell, CSS theme tokens and legacy CSS hooks
// ---------------------------------------------------------------------------
test('静态标记：index.html 无 rosterStack、有 btnSettings/settingsOverlay、仍 2 个 script 且无 style', () => {
  assert.ok(!/\brosterStack\b/.test(htmlSource), 'index.html should not reference rosterStack anymore');
  assert.ok(!/id\s*=\s*["']rosterStack["']/.test(htmlSource), 'index.html must not keep id="rosterStack"');
  assert.match(htmlSource, /<button\b[^>]*\bid\s*=\s*["']btnSettings["'][^>]*>/i, 'index.html must contain <button id="btnSettings">');
  assert.match(htmlSource, /<div\b[^>]*\bid\s*=\s*["']settingsOverlay["'][^>]*>/i, 'index.html must contain <div id="settingsOverlay">');
  assert.match(htmlSource, /id\s*=\s*["']boardContextMenu["']/, 'index.html must keep the context menu container');
  assert.equal((htmlSource.match(/<script\b/gi) || []).length, 2, 'index.html must keep exactly 2 <script> tags');
  assert.ok(!/<style\b/i.test(htmlSource), 'index.html must not inline a <style> block');
});

test('静态标记：styles.css 四套主题 token、dot-pattern/字体覆盖与旧样式钩子保留', () => {
  const pixelRe = /html\[data-theme\s*=\s*["']?pixel["']?\s*\]/i;
  const modernRe = /html\[data-theme\s*=\s*["']?modern-light["']?\s*\]/i;
  const darkRe = /html\[data-theme\s*=\s*["']?dark-ops["']?\s*\]/i;
  const y2kRe = /html\[data-theme\s*=\s*["']?chat-y2k["']?\s*\]/i;
  assert.ok(pixelRe.test(cssSource), 'styles.css must define html[data-theme="pixel"]');
  assert.ok(modernRe.test(cssSource), 'styles.css must define html[data-theme="modern-light"]');
  assert.ok(darkRe.test(cssSource), 'styles.css must define html[data-theme="dark-ops"]');
  assert.ok(y2kRe.test(cssSource), 'styles.css must define html[data-theme="chat-y2k"]');

  const rootBlock = cssBlockFor(cssSource, /:root\s*\{/);
  const pixelBlock = cssBlockFor(cssSource, pixelRe);
  const pixelTokens = [pixelBlock, rootBlock].some((b) => hasToken(b, 'bg-page') && hasToken(b, 'dot-pattern') && hasToken(b, 'font-ui'));
  assert.ok(pixelTokens, 'pixel theme tokens (--bg-page/--dot-pattern/--font-ui) must be defined on [data-theme="pixel"] or :root');

  for (const [name, re] of [['modern-light', modernRe], ['dark-ops', darkRe]]) {
    const block = cssBlockFor(cssSource, re);
    assert.ok(hasToken(block, 'bg-page'), name + ' theme must override --bg-page');
    assert.ok(hasToken(block, 'dot-pattern'), name + ' theme must override --dot-pattern');
    assert.ok(hasToken(block, 'font-ui'), name + ' theme must override --font-ui');
    assert.match(tokenValue(block, 'dot-pattern'), /^none$/i, name + ' --dot-pattern must be none');
    const font = tokenValue(block, 'font-ui');
    const sansLike = /sans-serif/i.test(font) || /var\([^)]*sans[^)]*\)/i.test(font) || /system-ui|segoe ui|inter|arial/i.test(font);
    assert.ok(sansLike, name + ' --font-ui must point to a sans-serif stack (got: ' + font + ')');
    assert.ok(!/DotGothic16|Zpix|Fusion Pixel|SimSun|NSimSun/i.test(font), name + ' --font-ui must not use pixel fonts');
  }

  for (const marker of ['var(--b-dot, #E3DACB)', '.collab-panel', '.cbox-grip']) {
    assert.ok(cssSource.includes(marker), 'styles.css must keep ' + marker);
  }

  const y2kBlock = cssBlockFor(cssSource, y2kRe);
  assert.match(tokenValue(y2kBlock, 'bg-page').toLowerCase(), /^#c0c0c0$/, 'chat-y2k --bg-page must be Win98 gray');
  assert.equal(tokenValue(y2kBlock, 'accent-fill').toLowerCase(), '#000080', 'chat-y2k --accent-fill must be navy');
  assert.equal(tokenValue(y2kBlock, 'dot-pattern').toLowerCase(), 'none', 'chat-y2k --dot-pattern must be none');
  const y2kFont = tokenValue(y2kBlock, 'font-ui');
  assert.match(y2kFont, /^Tahoma\b/i, 'chat-y2k --font-ui must lead with Tahoma (got: ' + y2kFont + ')');
  assert.match(y2kFont, /sans-serif/i, 'chat-y2k --font-ui must keep a sans-serif fallback');
  assert.ok(hasToken(y2kBlock, 'b-ink') && hasToken(y2kBlock, 'b-bg'), 'chat-y2k must define legacy --b-ink/--b-bg tokens');
  assert.ok(cssSource.includes('.theme-swatch.chat-y2k'), 'styles.css must define .theme-swatch.chat-y2k');
  assert.match(cssSource, /\.theme-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(\s*165px/,
    'theme grid must auto-fit 4 theme cards');
  assert.ok(cssSource.includes('html[data-theme="chat-y2k"] .collab-badge'), 'chat-y2k must adapt collab status badges');
  assert.ok(cssSource.includes('html[data-theme="chat-y2k"] .camp-progress-fill'), 'chat-y2k must adapt campaign progress bars');
});

// ---------------------------------------------------------------------------
// 2. Universal actor profile helpers + boot must not write localStorage
// ---------------------------------------------------------------------------
test('通用函数：默认资料/提及选项正确、EXT 全部导出，且启动不写 localStorage', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush();

  // boot must not write localStorage
  assert.equal(h.storage.size, 0, 'boot must not populate localStorage');
  assert.equal(h.storageWrites.length, 0, 'boot must not call setItem/removeItem on localStorage');

  const ext = h.window.AGENT_ROOM_EXT;
  assert.ok(ext, 'window.AGENT_ROOM_EXT must exist');
  for (const name of [
    'getActorProfile', 'getActorLabel', 'getActorAvatar', 'getOwnerId', 'getOwnerLabel',
    'isOwnerActor', 'getMentionOptions', 'saveCustomProfiles', 'resetCustomProfiles',
  ]) {
    assert.equal(h.run('typeof ' + name), 'function', 'top-level ' + name + '() must be callable in vm');
    assert.equal(typeof ext[name], 'function', 'AGENT_ROOM_EXT.' + name + ' must be exported');
  }

  assert.equal(h.run('getActorLabel("keith")'), 'Owner');
  assert.equal(h.run('getActorLabel("antigravity")'), 'Antigravity');
  assert.equal(h.run('getActorLabel("dsh")'), 'DSH');
  assert.equal(h.run('getActorLabel("codex")'), 'Codex');
  assert.equal(h.run('getActorLabel("muse")'), 'Muse');
  assert.ok(h.run('getActorAvatar("antigravity")').includes('antigravity.jpg'), 'antigravity default avatar must reference antigravity.jpg');
  assert.equal(h.run('getOwnerId()'), 'keith');
  assert.equal(h.run('getOwnerLabel()'), 'Owner');
  assert.equal(h.run('isOwnerActor("keith")'), true);
  assert.equal(h.run('isOwnerActor("antigravity")'), false);

  const profile = h.run('JSON.parse(JSON.stringify(getActorProfile("antigravity")))');
  assert.equal(profile.label, 'Antigravity');
  assert.ok(String(profile.img || '').includes('antigravity.jpg'));

  const mentionOptions = h.run('JSON.parse(JSON.stringify(getMentionOptions()))');
  assert.ok(Array.isArray(mentionOptions));
  const agyOpt = mentionOptions.find((o) => o.key === '@antigravity');
  assert.ok(agyOpt, 'mention options must contain @antigravity');
  assert.equal(agyOpt.label, 'Antigravity');
  assert.equal(agyOpt.role, 'antigravity');
  const keithOpt = mentionOptions.find((o) => o.key === '@所有人');
  assert.ok(keithOpt, 'mention options must contain @所有人');
});

// ---------------------------------------------------------------------------
// 3. Custom profiles: save/reset, mention highlight, feed/mentionBar/menu sync, reload persistence
// ---------------------------------------------------------------------------
test('自定义资料：saveCustomProfiles 持久化并联动 fmtBody/消息流/提及条/新建会话菜单，重载可读，reset 恢复默认', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush();

  // create the new-session menu before customizing so refreshNewSessionMenuLabels is exercised too
  const menu = h.run('ensureNewSessionMenu()');
  assert.ok(menu, 'ensureNewSessionMenu must create the popup element');
  const defaultItem = menu.children.find((c) => c.getAttribute('data-new-session') === 'antigravity');
  if (defaultItem) assert.ok(defaultItem.textContent.includes('Antigravity'), 'new session item defaults to Antigravity');

  const custom = {
    antigravity: { label: '新昵称', avatarUrl: '/uploads/custom.png' },
    keith: { label: '船长' },
  };
  h.run('saveCustomProfiles(' + JSON.stringify(custom) + ')');
  await h.flush(12);

  assert.equal(h.run('getActorLabel("antigravity")'), '新昵称');
  assert.equal(h.run('getActorAvatar("antigravity")'), '/uploads/custom.png');
  assert.equal(h.run('getActorLabel("keith")'), '船长');
  assert.equal(h.run('getOwnerLabel()'), '船长');
  assert.equal(h.run('isOwnerActor("keith")'), true);
  assert.equal(h.run('isOwnerActor("antigravity")'), false);

  const options = h.run('JSON.parse(JSON.stringify(getMentionOptions()))');
  const agy = options.find((o) => o.key === '@antigravity');
  assert.ok(agy, 'mention options must keep @antigravity key after customizing');
  assert.equal(agy.label, '新昵称');

  // localStorage persistence
  const rawStored = h.storage.get('ab_actor_profiles');
  assert.ok(rawStored, 'ab_actor_profiles must be persisted to localStorage');
  const parsedStored = JSON.parse(rawStored);
  assert.equal(parsedStored.antigravity.label, '新昵称');
  assert.equal(parsedStored.antigravity.avatarUrl, '/uploads/custom.png');
  assert.equal(parsedStored.keith.label, '船长');

  // fmtBody highlight uses the custom label and actor class
  const bodyHtml = h.run('fmtBody("@新昵称 你好")');
  assert.ok(bodyHtml.includes('c-antigravity'), 'fmtBody must highlight custom mention with c-antigravity: ' + bodyHtml);
  assert.ok(bodyHtml.includes('@新昵称'), 'fmtBody must keep the custom mention text: ' + bodyHtml);
  assert.ok(bodyHtml.includes('mtag'), 'fmtBody mention must use the .mtag span');

  // state refresh: feed .mname + avatar use the custom profile
  await h.run('refresh()');
  await h.flush(8);
  const feedHtml = h.element('msgList').innerHTML;
  assert.ok(feedHtml.includes('新昵称'), 'feed message name must show custom label: ' + feedHtml.slice(0, 400));
  assert.ok(feedHtml.includes('/uploads/custom.png'), 'feed avatar must use custom avatarUrl');

  // mention bar sync
  const mentionHtml = h.element('mentionBar').innerHTML;
  assert.ok(mentionHtml.includes('新昵称'), '#mentionBar must refresh to show custom label');
  const mentionButtons = h.element('mentionBar').querySelectorAll('button');
  if (mentionButtons.length) {
    assert.ok(mentionButtons.some((b) => b.textContent.includes('新昵称')), 'mention bar button text must contain custom label');
  }

  // new session menu item refreshed in place
  const agyItem = menu.children.find((c) => c.getAttribute('data-new-session') === 'antigravity');
  assert.ok(agyItem, 'new session menu must contain antigravity item');
  assert.ok(agyItem.textContent.includes('新昵称'), 'new session item must show custom label, got: ' + agyItem.textContent);

  // reload: a fresh harness with the same storage must read custom profiles and must NOT clear them
  const h2 = createHarness({ storage: new Map(h.storage) });
  await h2.ready;
  await h2.flush(8);
  assert.equal(h2.run('getActorLabel("antigravity")'), '新昵称', 'reloaded harness must read custom label from localStorage');
  assert.equal(h2.run('getActorAvatar("antigravity")'), '/uploads/custom.png');
  assert.equal(h2.run('getOwnerLabel()'), '船长');
  assert.equal(h2.storage.get('ab_actor_profiles'), rawStored, 'boot must not clear ab_actor_profiles');
  assert.equal(h2.storageWrites.filter((w) => w.op !== 'set' || w.key !== 'ab_board_token').length, 0, 'boot with existing profile storage must not write localStorage');

  // reset restores defaults and clears storage
  h.run('resetCustomProfiles()');
  await h.flush(8);
  assert.equal(h.run('getActorLabel("antigravity")'), 'Antigravity');
  assert.equal(h.run('getActorLabel("keith")'), 'Owner');
  assert.equal(h.run('getOwnerLabel()'), 'Owner');
  assert.ok(h.run('getActorAvatar("antigravity")').includes('antigravity.jpg'));
  const afterReset = h.storage.get('ab_actor_profiles');
  assert.ok(afterReset === undefined || afterReset === null || afterReset === '' || afterReset === '{}', 'resetCustomProfiles must remove/clear ab_actor_profiles, got: ' + afterReset);
});

// ---------------------------------------------------------------------------
// 4. Theme registration, switching and persistence
// ---------------------------------------------------------------------------
test('主题切换：默认像素(retro-warm/pixel)/modern-light/dark-ops 注册齐全，applyTheme 写入 data-theme 与 ab_theme，boot 恢复且不再写', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush(8);

  const ext = h.window.AGENT_ROOM_EXT;
  const themes = ext.getThemes();
  assert.ok(Array.isArray(themes), 'getThemes() must return an array');
  const ids = themes.map((t) => t.id);
  for (const id of ['modern-light', 'dark-ops']) {
    assert.ok(ids.includes(id), 'theme registry must include ' + id + ', got: ' + ids.join(','));
  }
  const pixelIds = ids.filter((id) => id === 'pixel' || id === 'retro-warm');
  assert.ok(pixelIds.length >= 1, 'theme registry must include the default pixel theme (retro-warm or pixel), got: ' + ids.join(','));
  const defaultThemeId = pixelIds[0];

  const initialAttr = h.document.documentElement.getAttribute('data-theme');
  assert.ok(initialAttr === null || initialAttr === '' || pixelIds.includes(initialAttr), 'boot default data-theme should be the pixel theme or omitted, got: ' + initialAttr);
  assert.ok(pixelIds.includes(ext.getCurrentTheme()), 'default current theme must be the pixel theme, got: ' + ext.getCurrentTheme());
  assert.equal(h.storage.size, 0, 'applying the default theme at boot must not write localStorage');

  assert.equal(ext.applyTheme('modern-light', { persist: true }), true);
  assert.equal(h.document.documentElement.getAttribute('data-theme'), 'modern-light');
  assert.equal(h.storage.get('ab_theme'), 'modern-light');
  assert.equal(ext.getCurrentTheme(), 'modern-light');

  assert.equal(ext.applyTheme('dark-ops'), true);
  assert.equal(h.document.documentElement.getAttribute('data-theme'), 'dark-ops');
  assert.equal(ext.getCurrentTheme(), 'dark-ops');

  assert.equal(ext.applyTheme('dark-ops', { persist: true }), true);
  assert.equal(h.storage.get('ab_theme'), 'dark-ops');

  assert.equal(ext.applyTheme(defaultThemeId, { persist: true }), true);
  assert.equal(h.document.documentElement.getAttribute('data-theme'), defaultThemeId);
  assert.equal(ext.getCurrentTheme(), defaultThemeId);
  assert.equal(h.storage.get('ab_theme'), defaultThemeId);

  // app.js should register the three themes in source too
  for (const marker of [defaultThemeId, 'modern-light', 'dark-ops']) {
    assert.ok(appSource.includes(marker), 'app.js must reference theme ' + marker);
  }

  // boot restores persisted dark-ops without extra storage writes
  const persistedStorage = new Map([['ab_theme', 'dark-ops']]);
  const h2 = createHarness({ storage: persistedStorage });
  await h2.ready;
  await h2.flush(8);
  assert.equal(h2.document.documentElement.getAttribute('data-theme'), 'dark-ops', 'boot must restore saved theme');
  assert.equal(h2.window.AGENT_ROOM_EXT.getCurrentTheme(), 'dark-ops');
  assert.equal(h2.storageWrites.length, 0, 'boot restoring theme must not write localStorage again');
  assert.equal(h2.storage.get('ab_theme'), 'dark-ops');
});

// ---------------------------------------------------------------------------
// 5. Settings center: open / render / close / toggle
// ---------------------------------------------------------------------------
test('设置中心：点击 #btnSettings 打开 overlay 并渲染面板/4 标签/主题卡片，close 按钮与再次点击可关闭', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush(8);

  const overlay = h.element('settingsOverlay');
  assert.equal(overlay.hidden, true, 'settingsOverlay starts hidden');

  await h.click(h.element('btnSettings'));
  await h.flush(12);
  assert.equal(overlay.hidden, false, '#btnSettings click must open settingsOverlay');

  const panel = overlay.querySelector('.settings-panel');
  assert.ok(panel, 'settings panel (.settings-panel) must be rendered inside #settingsOverlay');

  const tabs = overlay.querySelectorAll('.settings-tab[data-settings-tab]');
  assert.equal(tabs.length, 4, 'settings panel must render 4 tabs with [data-settings-tab]');
  assert.deepEqual(tabs.map((t) => t.getAttribute('data-settings-tab')).sort(), ['agents', 'appearance', 'gateways', 'general']);

  const activeTabs = tabs.filter((t) => t.classList.contains('active') || t.getAttribute('aria-selected') === 'true');
  assert.equal(activeTabs.length >= 1, true, 'one settings tab must be active');
  const appearanceTab = tabs.find((t) => t.getAttribute('data-settings-tab') === 'appearance');
  assert.ok(appearanceTab.classList.contains('active') || appearanceTab.getAttribute('aria-selected') === 'true', 'appearance tab must be active by default');

  const themeCards = overlay.querySelectorAll('.theme-card[data-theme-option]');
  const themeOptions = themeCards.map((c) => c.getAttribute('data-theme-option'));
  for (const id of ['modern-light', 'dark-ops']) {
    assert.ok(themeOptions.includes(id), 'theme-card must include ' + id + ', got: ' + themeOptions.join(','));
  }
  assert.ok(themeOptions.some((id) => id === 'pixel' || id === 'retro-warm'), 'theme-card must include the default pixel theme (retro-warm or pixel), got: ' + themeOptions.join(','));

  // close via [data-settings-action="close"]
  const closeBtn = overlay.querySelector('[data-settings-action="close"]');
  assert.ok(closeBtn, 'appearance/header must render a close button [data-settings-action="close"]');
  await h.click(closeBtn);
  await h.flush(8);
  assert.equal(overlay.hidden, true, 'clicking close must hide settingsOverlay');

  // reopen via #btnSettings, then toggle closed with a second click
  await h.click(h.element('btnSettings'));
  await h.flush(10);
  assert.equal(overlay.hidden, false, '#btnSettings must reopen settingsOverlay');
  await h.click(h.element('btnSettings'));
  await h.flush(8);
  assert.equal(overlay.hidden, true, 'clicking #btnSettings again must close settingsOverlay');
});

// ---------------------------------------------------------------------------
// 6. Settings center: theme card click switches theme + persists + active follows
// ---------------------------------------------------------------------------
test('设置中心：点击 modern-light 主题卡片切换 data-theme、持久化 ab_theme 且 active 跟随', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush(8);

  const overlay = h.element('settingsOverlay');
  await h.click(h.element('btnSettings'));
  await h.flush(12);

  let card = overlay.querySelector('.theme-card[data-theme-option="modern-light"]');
  assert.ok(card, 'modern-light theme card must exist');
  const wasActive = card.classList.contains('active') || card.getAttribute('aria-pressed') === 'true' || card.getAttribute('aria-checked') === 'true';
  assert.equal(wasActive, false, 'modern-light card should not be active while pixel is current');

  await h.click(card);
  await h.flush(12);

  assert.equal(h.document.documentElement.getAttribute('data-theme'), 'modern-light');
  assert.equal(h.storage.get('ab_theme'), 'modern-light', 'clicking a theme card must persist ab_theme');
  assert.equal(h.window.AGENT_ROOM_EXT.getCurrentTheme(), 'modern-light');

  card = overlay.querySelector('.theme-card[data-theme-option="modern-light"]');
  assert.ok(card, 'modern-light card must exist after re-render');
  const isActive = card.classList.contains('active') || card.getAttribute('aria-pressed') === 'true' || card.getAttribute('aria-checked') === 'true';
  assert.ok(isActive, 'modern-light card must become active');

  const pixelCard = overlay.querySelector('.theme-card[data-theme-option="pixel"]');
  if (pixelCard) {
    const pixelActive = pixelCard.classList.contains('active') || pixelCard.getAttribute('aria-pressed') === 'true' || pixelCard.getAttribute('aria-checked') === 'true';
    assert.equal(pixelActive, false, 'pixel card must no longer be active');
  }

  // switch to dark-ops through its card as well
  const darkCard = overlay.querySelector('.theme-card[data-theme-option="dark-ops"]');
  assert.ok(darkCard, 'dark-ops theme card must exist');
  await h.click(darkCard);
  await h.flush(10);
  assert.equal(h.document.documentElement.getAttribute('data-theme'), 'dark-ops');
  assert.equal(h.storage.get('ab_theme'), 'dark-ops');
});

test('主题切换：chat-y2k 注册、设置卡片切换持久化、boot 恢复且不写 localStorage', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush(8);

  const ext = h.window.AGENT_ROOM_EXT;
  const theme = ext.getThemes().find((t) => t.id === 'chat-y2k');
  assert.ok(theme, 'chat-y2k must be registered');
  assert.equal(theme.label, 'ChatY2K（Win98）');

  const overlay = h.element('settingsOverlay');
  await h.click(h.element('btnSettings'));
  await h.flush(12);

  let card = overlay.querySelector('.theme-card[data-theme-option="chat-y2k"]');
  assert.ok(card, 'chat-y2k theme card must exist in settings');
  assert.ok(card.querySelector('.theme-swatch.chat-y2k'), 'chat-y2k card must use its Win98 swatch');
  assert.equal(card.classList.contains('active'), false, 'chat-y2k card should not be active while pixel is current');

  await h.click(card);
  await h.flush(12);
  assert.equal(h.document.documentElement.getAttribute('data-theme'), 'chat-y2k');
  assert.equal(h.storage.get('ab_theme'), 'chat-y2k');
  assert.equal(ext.getCurrentTheme(), 'chat-y2k');

  card = overlay.querySelector('.theme-card[data-theme-option="chat-y2k"]');
  assert.ok(card && card.classList.contains('active'), 'chat-y2k card must become active after switching');

  // switch back to pixel and away again: tokens/persist must follow the new theme
  assert.equal(ext.applyTheme('retro-warm', { persist: true }), true);
  assert.equal(h.storage.get('ab_theme'), 'retro-warm');
  assert.equal(ext.applyTheme('chat-y2k', { persist: true }), true);
  assert.equal(h.document.documentElement.getAttribute('data-theme'), 'chat-y2k');

  // boot restores persisted chat-y2k without extra storage writes
  const h2 = createHarness({ storage: new Map([['ab_theme', 'chat-y2k']]) });
  await h2.ready;
  await h2.flush(8);
  assert.equal(h2.document.documentElement.getAttribute('data-theme'), 'chat-y2k', 'boot must restore saved chat-y2k theme');
  assert.equal(h2.window.AGENT_ROOM_EXT.getCurrentTheme(), 'chat-y2k');
  assert.equal(h2.storageWrites.length, 0, 'boot restoring chat-y2k must not write localStorage');
  assert.equal(h2.storage.get('ab_theme'), 'chat-y2k');
});

// ---------------------------------------------------------------------------
// 7. Settings center: appearance profile rows edit/reset with global sync
// ---------------------------------------------------------------------------
test('设置中心：外观页资料行编辑 change 保存并全站刷新，reset-profile 恢复默认', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush(8);

  const overlay = h.element('settingsOverlay');
  await h.click(h.element('btnSettings'));
  await h.flush(12);

  const rows = overlay.querySelectorAll('.profile-row[data-profile-actor]');
  const actors = rows.map((r) => r.getAttribute('data-profile-actor'));
  for (const actor of ['keith', 'antigravity', 'codex', 'dsh', 'muse']) {
    assert.ok(actors.includes(actor), 'appearance page must render profile-row for ' + actor + ', got: ' + actors.join(','));
  }

  let input = pickByActor(overlay, 'data-profile-input', 'antigravity');
  assert.ok(input, 'profile input [data-profile-input][data-actor="antigravity"] must exist');
  assert.equal(String(input.value || ''), 'Antigravity', 'profile input should be prefilled with the current nickname');

  input.value = '设置昵称';
  await h.fire(input, 'change');
  await h.flush(14);

  assert.equal(h.run('getActorLabel("antigravity")'), '设置昵称', 'change event on profile input must save custom label');
  let stored = JSON.parse(h.storage.get('ab_actor_profiles') || '{}');
  assert.equal(stored.antigravity.label, '设置昵称', 'saved label must persist to ab_actor_profiles');
  assert.ok(h.element('mentionBar').innerHTML.includes('设置昵称'), 'mentionBar must refresh after settings edit');
  await h.run('refresh()');
  await h.flush(6);
  assert.ok(h.element('msgList').innerHTML.includes('设置昵称'), 'feed must refresh after settings edit');

  // reset button restores the default label
  let resetBtn = overlay.querySelector('[data-settings-action="reset-profile"][data-actor="antigravity"]');
  assert.ok(resetBtn, 'reset-profile button for antigravity must exist');
  await h.click(resetBtn);
  await h.flush(14);

  assert.equal(h.run('getActorLabel("antigravity")'), 'Antigravity', 'reset-profile must restore default label');
  const afterReset = h.storage.get('ab_actor_profiles');
  assert.ok(afterReset === undefined || afterReset === null || afterReset === '' || afterReset === '{}', 'reset must clear stored custom profiles, got: ' + afterReset);
  assert.ok(!h.element('mentionBar').innerHTML.includes('设置昵称'), 'mentionBar must drop the removed custom label');

  // input re-queried after re-render should show the default again (if still on appearance)
  resetBtn = null;
  input = pickByActor(overlay, 'data-profile-input', 'antigravity');
  if (input) assert.equal(String(input.value || ''), 'Antigravity');
});

// ---------------------------------------------------------------------------
// 8. Settings center: avatar upload via /api/uploads + tabs switch & failure tolerance
// ---------------------------------------------------------------------------
test('设置中心：头像文件 change 走 /api/uploads（失败回退本地 dataURL）并刷新消息流与预览；agents/gateways/general 标签可切换且接口失败不崩', async () => {
  const h = createHarness();
  await h.ready;
  await h.flush(8);

  const overlay = h.element('settingsOverlay');
  await h.click(h.element('btnSettings'));
  await h.flush(12);

  const fileInput = pickByActor(overlay, 'data-profile-file', 'antigravity');
  assert.ok(fileInput, 'avatar file input [data-profile-file][data-actor="antigravity"] must exist');
  const fakeFile = {
    name: 'avatar-x.png',
    type: 'image/png',
    size: 3,
    arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
  };
  fileInput.files = [fakeFile];
  await h.fire(fileInput, 'change');

  // Current implementation uploads to /api/uploads and falls back to the local data URL if the upload fails.
  const LOCAL_AVATAR = 'data:image/png;base64,AQID';
  const SERVER_AVATAR = '/uploads/avatar-x.png';
  await waitFor(() => {
    const av = h.run('getActorAvatar("antigravity")');
    return av === LOCAL_AVATAR || av === SERVER_AVATAR;
  }, 300);
  const uploadCall = h.calls.find((c) => c.url === '/api/uploads' && c.method === 'POST');
  let expectedAvatar;
  if (uploadCall) {
    assert.equal(uploadCall.body && uploadCall.body.filename, 'avatar-x.png');
    assert.ok(String(uploadCall.body && uploadCall.body.dataBase64 || '').startsWith('data:image/png;base64,'), 'upload body must include base64 data URL');
    expectedAvatar = SERVER_AVATAR;
  } else {
    expectedAvatar = LOCAL_AVATAR;
  }
  assert.equal(h.run('getActorAvatar("antigravity")'), expectedAvatar, 'avatar from file change must become the actor avatar');

  const stored = JSON.parse(h.storage.get('ab_actor_profiles') || '{}');
  assert.equal(stored.antigravity && stored.antigravity.avatarUrl, expectedAvatar, 'uploaded avatar must persist in ab_actor_profiles');

  await h.run('refresh()');
  await h.flush(8);
  assert.ok(h.element('msgList').innerHTML.includes(expectedAvatar), 'feed avatar must refresh to uploaded avatar');

  const previewRefreshed = await waitFor(() => {
    const ov = h.element('settingsOverlay');
    const row = ov.querySelector('.profile-row[data-profile-actor="antigravity"]');
    const html = row ? (row.innerHTML + serializeEl(row)) : ov.innerHTML;
    return html.includes(expectedAvatar);
  }, 120);
  assert.ok(previewRefreshed, 'appearance profile row preview must refresh to the uploaded avatar');

  // clicking 上传头像 triggers the hidden file input for that actor
  const overlayNow = h.element('settingsOverlay');
  let filePickerClicked = false;
  const pickInput = pickByActor(overlayNow, 'data-profile-file', 'antigravity');
  assert.ok(pickInput, 'avatar file input must be re-rendered after profile refresh');
  pickInput.click = () => { filePickerClicked = true; };
  const uploadBtn = overlayNow.querySelector('[data-settings-action="upload-avatar"][data-actor="antigravity"]');
  assert.ok(uploadBtn, 'upload-avatar button [data-settings-action="upload-avatar"][data-actor="antigravity"] must exist');
  await h.click(uploadBtn);
  assert.equal(filePickerClicked, true, 'upload-avatar button must click the actor file input');

  // tabs: agents / gateways / general can be switched without error
  for (const tabName of ['agents', 'gateways', 'general', 'appearance']) {
    let overlayNow = h.element('settingsOverlay');
    let tab = overlayNow.querySelector('.settings-tab[data-settings-tab="' + tabName + '"]');
    if (!tab) {
      // panel might have been re-rendered; reopen if closed
      if (overlayNow.hidden) { await h.click(h.element('btnSettings')); await h.flush(8); overlayNow = h.element('settingsOverlay'); }
      tab = overlayNow.querySelector('.settings-tab[data-settings-tab="' + tabName + '"]');
    }
    assert.ok(tab, 'settings tab ' + tabName + ' must exist');
    await h.click(tab);
    await h.flush(14);
    assert.equal(h.element('settingsOverlay').hidden, false, 'settings overlay must stay open after switching to ' + tabName);
    const tabsNow = h.element('settingsOverlay').querySelectorAll('.settings-tab[data-settings-tab]');
    const activeNow = tabsNow.find((t) => t.getAttribute('data-settings-tab') === tabName);
    if (activeNow) {
      assert.ok(activeNow.classList.contains('active') || activeNow.getAttribute('aria-selected') === 'true', 'tab ' + tabName + ' must become active');
    }
  }
  assert.ok(h.calls.some((c) => c.url === '/api/agents' || c.url.startsWith('/api/agents?')), 'agents tab must request /api/agents');

  // failure tolerance: /api/agents returns 500 -> clicking agents tab must not crash and overlay stays visible
  const hFail = createHarness({ agentsError: true, gatewaysError: true });
  await hFail.ready;
  await hFail.flush(8);
  await hFail.click(hFail.element('btnSettings'));
  await hFail.flush(10);
  const failOverlay = hFail.element('settingsOverlay');
  assert.equal(failOverlay.hidden, false);
  const agentsTab = failOverlay.querySelector('.settings-tab[data-settings-tab="agents"]');
  assert.ok(agentsTab, 'agents tab must exist in failing harness');
  await hFail.click(agentsTab);
  await hFail.flush(14);
  assert.equal(hFail.element('settingsOverlay').hidden, false, 'agents tab failure must not crash or close settings');
  const gatewaysTab = hFail.element('settingsOverlay').querySelector('.settings-tab[data-settings-tab="gateways"]');
  if (gatewaysTab) {
    await hFail.click(gatewaysTab);
    await hFail.flush(12);
    assert.equal(hFail.element('settingsOverlay').hidden, false, 'gateways tab failure must not crash or close settings');
  }
});

// ---------------------------------------------------------------------------
// 9. Context menu paste: uses snapshot at menu open + mousedown guards
// ---------------------------------------------------------------------------
test('右键粘贴：使用打开菜单时的光标快照（selection 2..4 → abXYef），容器与 .ctx-item 的 mousedown 均 preventDefault/stopPropagation 且不关闭菜单', async () => {
  const h = createHarness({
    navigator: { clipboard: { readText: async () => 'XY', writeText: async () => {} } },
  });
  await h.ready;
  await h.flush(8);

  const input = h.element('msgInput');
  const menu = h.element('boardContextMenu');
  input.value = 'abcdef';
  input.selectionStart = 2;
  input.selectionEnd = 4;

  const ctxEvent = await h.fire(input, 'contextmenu', { clientX: 80, clientY: 120 });
  assert.equal(ctxEvent.defaultPrevented, true, 'input contextmenu must call preventDefault');
  assert.equal(menu.hidden, false, 'context menu must open on input contextmenu');

  // menu container mousedown is swallowed
  const menuDown = await h.fire(menu, 'mousedown', {});
  assert.ok(menuDown.defaultPrevented, 'menu container mousedown must call preventDefault');
  assert.ok(menuDown.propagationStopped, 'menu container mousedown must call stopPropagation');
  assert.equal(menu.hidden, false, 'mousedown on menu container must not close the menu');
  assert.ok(menu.children.length >= 4, 'menu must still contain items after mousedown');

  const items = menu.children.filter((c) => c.classList.contains('ctx-item'));
  assert.ok(items.length >= 4, 'menu must render .ctx-item buttons');
  for (const item of items) {
    const down = await h.fire(item, 'mousedown', {});
    assert.ok(down.defaultPrevented, '.ctx-item mousedown must call preventDefault');
    assert.ok(down.propagationStopped, '.ctx-item mousedown must call stopPropagation');
    assert.equal(menu.hidden, false, 'mousedown on .ctx-item must not close the menu');
  }
  assert.ok(items.some((b) => b.textContent === '粘贴'), 'menu must contain a 粘贴 item');

  // simulate selection/focus loss before clicking 粘贴
  input.selectionStart = 0;
  input.selectionEnd = 0;
  input.focused = false;
  h.document.activeElement = null;

  const pasteItem = menu.children.find((b) => b.textContent === '粘贴');
  await h.click(pasteItem);
  await h.flush(10);

  assert.equal(input.value, 'abXYef', 'paste must insert at the snapshot range 2..4, not at the modified selection');
  assert.equal(menu.hidden, true, 'clicking a menu item must close the menu');
  assert.equal(input.selectionStart, 4, 'caret should move to the end of inserted text');
});

// ---------------------------------------------------------------------------
// 10. Host clipboard fallback: text with auth header, image attachment, empty toast
// ---------------------------------------------------------------------------
test('右键粘贴兜底：clipboard 缺失/抛错/空串时 POST /api/clipboard/read（{} + 鉴权头）插入宿主机文本；图片加入附件条且不改输入框；empty 提示剪贴板为空', async () => {
  const tokenStorage = new Map([['ab_board_token', 'tok-clip-1']]);

  // (a) no navigator.clipboard -> host text inserted at snapshot
  const hA = createHarness({ storage: new Map(tokenStorage), hostClipboard: { ok: true, kind: 'text', text: '宿主机文字' } });
  await hA.ready;
  await hA.flush(8);
  let input = hA.element('msgInput');
  input.value = '';
  input.selectionStart = 0;
  input.selectionEnd = 0;
  await hA.fire(input, 'contextmenu', { clientX: 40, clientY: 60 });
  const menuA = hA.element('boardContextMenu');
  assert.equal(menuA.hidden, false);
  await hA.click(menuA.children.find((b) => b.textContent === '粘贴'));
  await hA.flush(12);
  assert.equal(input.value, '宿主机文字', 'missing navigator.clipboard must fall back to host clipboard text');
  const callA = hA.calls.find((c) => c.url === '/api/clipboard/read' && c.method === 'POST');
  assert.ok(callA, 'POST /api/clipboard/read must be called');
  assert.deepEqual(callA.body, {}, 'clipboard fallback body must be an empty JSON object');
  assert.equal(callA.headers['authorization'], 'Bearer tok-clip-1', 'clipboard fallback must carry the Authorization header');

  // (b) readText throws -> still falls back to host clipboard
  let readTextThrown = false;
  const hB = createHarness({
    storage: new Map(tokenStorage),
    navigator: { clipboard: { readText: async () => { readTextThrown = true; throw new Error('denied'); } } },
    hostClipboard: { ok: true, kind: 'text', text: '宿主机文字二' },
  });
  await hB.ready;
  await hB.flush(8);
  input = hB.element('msgInput');
  input.value = '';
  input.selectionStart = 0;
  input.selectionEnd = 0;
  await hB.fire(input, 'contextmenu', { clientX: 40, clientY: 60 });
  await hB.click(hB.element('boardContextMenu').children.find((b) => b.textContent === '粘贴'));
  await hB.flush(12);
  assert.equal(readTextThrown, true, 'clipboard.readText should have been attempted first');
  assert.equal(input.value, '宿主机文字二', 'readText throwing must fall back to host clipboard text');
  assert.ok(hB.calls.some((c) => c.url === '/api/clipboard/read' && c.method === 'POST'), 'readText throwing must still POST /api/clipboard/read');

  // (c) readText returns empty string -> still falls back to host clipboard
  const hC = createHarness({
    navigator: { clipboard: { readText: async () => '' } },
    hostClipboard: { ok: true, kind: 'text', text: '宿主机文字三' },
  });
  await hC.ready;
  await hC.flush(8);
  input = hC.element('msgInput');
  input.value = '';
  input.selectionStart = 0;
  input.selectionEnd = 0;
  await hC.fire(input, 'contextmenu', { clientX: 40, clientY: 60 });
  await hC.click(hC.element('boardContextMenu').children.find((b) => b.textContent === '粘贴'));
  await hC.flush(12);
  assert.equal(input.value, '宿主机文字三', 'empty browser clipboard must fall back to host clipboard text');
  assert.ok(hC.calls.some((c) => c.url === '/api/clipboard/read'), 'empty browser clipboard must POST /api/clipboard/read');

  // (d) kind image -> attachment added to pendingAttachments + attachment bar thumbnail, input untouched
  const imageAttachment = {
    id: 'att-clip-1',
    filename: 'clipboard.png',
    url: '/uploads/x-clipboard.png',
    filePath: 'C:\\x.png',
    mimeType: 'image/png',
    size: 10,
    isImage: true,
  };
  const hD = createHarness({
    hostClipboard: { ok: true, kind: 'image', attachment: imageAttachment },
  });
  await hD.ready;
  await hD.flush(8);
  input = hD.element('msgInput');
  input.value = '保持不变';
  input.selectionStart = 0;
  input.selectionEnd = 0;
  await hD.fire(input, 'contextmenu', { clientX: 40, clientY: 60 });
  await hD.click(hD.element('boardContextMenu').children.find((b) => b.textContent === '粘贴'));
  await hD.flush(12);
  assert.equal(input.value, '保持不变', 'image fallback must not modify the input value');
  const pending = hD.run('JSON.parse(JSON.stringify(pendingAttachments))');
  assert.equal(pending.length, 1, 'image fallback must push the attachment into pendingAttachments');
  assert.equal(pending[0].id, 'att-clip-1');
  assert.equal(pending[0].filename, 'clipboard.png');
  assert.equal(pending[0].url, '/uploads/x-clipboard.png');
  assert.equal(pending[0].isImage, true);
  const bar = hD.element('attachmentBar');
  assert.equal(bar.hidden, false, '#attachmentBar must be visible with the pasted image');
  const barHtml = bar.innerHTML;
  assert.ok(barHtml.includes('attach-chip'), 'attachment bar must render .attach-chip, got: ' + barHtml);
  assert.ok(barHtml.includes('/uploads/x-clipboard.png'), 'attachment bar must render the image thumbnail url, got: ' + barHtml);

  // (e) kind empty -> toast 剪贴板为空, input untouched
  const hE = createHarness({ hostClipboard: { ok: true, kind: 'empty', text: '' } });
  await hE.ready;
  await hE.flush(8);
  input = hE.element('msgInput');
  input.value = '原样';
  input.selectionStart = 1;
  input.selectionEnd = 1;
  await hE.fire(input, 'contextmenu', { clientX: 40, clientY: 60 });
  await hE.click(hE.element('boardContextMenu').children.find((b) => b.textContent === '粘贴'));
  await hE.flush(12);
  assert.equal(input.value, '原样', 'empty host clipboard must not modify the input');
  const toastTexts = hE.element('toastStack').children.map((c) => c.textContent);
  assert.ok(toastTexts.some((t) => t.includes('剪贴板为空')), 'empty host clipboard must toast 剪贴板为空, got: ' + JSON.stringify(toastTexts));
});

// ---------------------------------------------------------------------------
// 11. Feed context menu: 粘贴到输入框 uses the snapshot taken at menu open
// ---------------------------------------------------------------------------
test('消息流右键菜单：点击「粘贴到输入框」使用菜单打开前的光标快照，菜单含复制/粘贴项', async () => {
  const h = createHarness({
    navigator: { clipboard: { readText: async () => 'XY', writeText: async () => {} } },
  });
  await h.ready;
  await h.flush(8);

  const input = h.element('msgInput');
  const msgList = h.element('msgList');
  const menu = h.element('boardContextMenu');
  input.value = 'abcdef';
  input.selectionStart = 2;
  input.selectionEnd = 4;

  const msgEl = h.document.createElement('div');
  msgEl.className = 'msg c-antigravity';
  msgEl.setAttribute('data-msg-idx', '0');
  msgEl._textParts = ['大家好，这是默认消息'];

  const ctxEv = await h.fire(msgList, 'contextmenu', { clientX: 120, clientY: 180, target: msgEl });
  assert.equal(ctxEv.defaultPrevented, true, 'feed contextmenu must call preventDefault');
  assert.equal(menu.hidden, false, 'feed contextmenu must open the menu');

  const labels = menu.children.map((c) => c.textContent);
  assert.ok(labels.includes('粘贴到输入框'), 'feed menu must contain 粘贴到输入框, got: ' + JSON.stringify(labels));
  assert.ok(labels.some((l) => l.includes('复制')), 'feed menu must keep copy items, got: ' + JSON.stringify(labels));

  // menu open -> then selection/focus changes (e.g. user clicks elsewhere / blur)
  input.selectionStart = 0;
  input.selectionEnd = 0;
  input.focused = false;
  h.document.activeElement = null;

  const pasteItem = menu.children.find((b) => b.textContent === '粘贴到输入框');
  await h.click(pasteItem);
  await h.flush(10);

  assert.equal(input.value, 'abXYef', 'feed menu paste must use the snapshot 2..4 captured at menu open');
  assert.equal(menu.hidden, true, 'feed menu must close after clicking an item');
});
