const AGENTS = ['muse', 'antigravity', 'codex', 'dsh', 'pc-broker']
const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { fatal: true })
const reply = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
const errRes = (status) => reply({ error: status }, status)
const hexToBytes = (hex) => { const out = new Uint8Array(hex.length >> 1); for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16); return out }
const eqConst = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0 }
const sha256Hex = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('')

// These routes dominate traffic and must not consume D1 write quota for nonce bookkeeping.
const VOLATILE_ROUTES = new Set(['POST /v1/outbox/poll', 'GET /v1/muse/inbox', 'GET /v1/board/state'])
const isTaskRoute = (path) => /^\/v1\/tasks\/[^/]+$/.test(path)
const isVolatileRoute = (method, path) => VOLATILE_ROUTES.has(`${method} ${path}`) || (method === 'GET' && isTaskRoute(path))

// Pure WebCrypto implementation: zero node: imports, zero warnings on Cloudflare Workers.

export function memoryStorage() {
  const tasks = new Map(), idemTasks = new Map(), activeTasks = new Set()
  const revoked = new Set(), nonces = new Map(), museInbox = new Map(), idemMuse = new Map(), pendingMuse = new Set()
  let boardSnapshot = null, nextSweepAt = 0
  return {
    revoke: (agent) => revoked.add(agent),
    authorize(agent, nonce, expiry, now, _opts) {
      if (revoked.has(agent)) return 403
      const prev = nonces.get(nonce)
      if (prev !== undefined && prev >= now) return 401
      if (nonces.size > 4096 && now >= nextSweepAt) {
        nextSweepAt = now + 5000
        for (const [k, u] of nonces) if (u < now) nonces.delete(k)
      }
      nonces.set(nonce, expiry)
      return 200
    },
    enqueue(task) {
      const k = `${task.owner}\0${task.idempotencyKey}`, ex = idemTasks.get(k)
      if (ex) return ex
      tasks.set(task.id, task); idemTasks.set(k, task)
      if (task.status === 'queued' || task.status === 'leased') activeTasks.add(task.id)
      return task
    },
    get: (id) => tasks.get(id),
    poll(now, lease) {
      // O(1) amortized: scans only non-terminal tasks instead of all historical completed tasks
      for (const id of activeTasks) {
        const t = tasks.get(id)
        if (!t || (t.status !== 'queued' && t.status !== 'leased')) { activeTasks.delete(id); continue }
        if (t.status === 'queued' || t.leaseUntil <= now) return Object.assign(t, lease)
      }
    },
    finish(id, leaseId, result) {
      const t = tasks.get(id)
      if (t?.status === 'leased' && t.leaseId === leaseId) { Object.assign(t, result); activeTasks.delete(id) }
      return t
    },
    museEnqueue(item) {
      const ex = idemMuse.get(item.idempotencyKey)
      if (ex) return ex
      museInbox.set(item.id, item); idemMuse.set(item.idempotencyKey, item)
      if (item.status === 'pending') pendingMuse.add(item.id)
      return item
    },
    museListPending: () => [...pendingMuse].map((id) => museInbox.get(id)).filter(Boolean).sort((a, b) => a.createdAt - b.createdAt),
    museAck(ids) {
      let count = 0
      for (const id of ids) { const m = museInbox.get(id); if (m?.status === 'pending') { m.status = 'acked'; pendingMuse.delete(id); count++ } }
      return count
    },
    saveBoardSnapshot: (snap) => { boardSnapshot = snap; return { ok: true, updatedAt: snap.updatedAt } },
    getBoardSnapshot: () => boardSnapshot,
  }
}

export function createMailboxApp(storage = memoryStorage(), config = {}) {
  const { secrets = {}, now = Date.now, leaseMs = 60000 } = config
  const subtleKeys = new Map(), seen = new Set()
  for (const agent of [...AGENTS, 'admin']) {
    const secret = secrets[agent]
    if (!secret) continue
    if (typeof secret !== 'string' || seen.has(secret)) throw Error('Require independent keys')
    seen.add(secret)
    subtleKeys.set(agent, crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']))
  }
  let cachedCookieHex = null
  const getCookieHex = () => (cachedCookieHex ??= sha256Hex('agent-room-board-v1:' + secrets.admin))

  const verifyMac = async (agent, prefixStr, rawBytes, sigHex) => {
    const prefix = enc.encode(prefixStr), signed = new Uint8Array(prefix.length + rawBytes.length)
    signed.set(prefix); signed.set(rawBytes, prefix.length)
    return crypto.subtle.verify('HMAC', await subtleKeys.get(agent), hexToBytes(sigHex), signed)
  }

  async function revokeAgent(agent) {
    if (!AGENTS.includes(agent)) throw RangeError('Unknown agent')
    await storage.revoke(agent)
  }

  async function checkBoardCookie(request) {
    if (!secrets.admin) return false
    const m = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)kb_session=([a-f0-9]{64})(?:;|$)/i)
    return m ? eqConst(await getCookieHex(), m[1].toLowerCase()) : false
  }

  async function fetch(request) {
    const { headers, method } = request, path = new URL(request.url).pathname

    if (method === 'POST' && path === '/board/login') {
      if (!secrets.admin) return errRes(503)
      let body; try { body = JSON.parse((await request.text()) || '{}') } catch { return errRes(400) }
      if (!eqConst(String(body.token || ''), secrets.admin)) return errRes(401)
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': `kb_session=${await getCookieHex()}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000` } })
    }
    if (method === 'GET' && path === '/board/state') {
      if (!await checkBoardCookie(request)) return errRes(401)
      return reply({ ok: true, ...((await storage.getBoardSnapshot?.()) || { rooms: [], messages: [], tasks: [], updatedAt: 0 }) })
    }
    if (method === 'POST' && path === '/board/post') {
      if (!await checkBoardCookie(request)) return errRes(401)
      let body; try { body = JSON.parse((await request.text()) || '{}') } catch { return errRes(400) }
      const roomId = typeof body.roomId === 'string' ? body.roomId.trim() : ''
      if (!roomId || !body.content || typeof body.content !== 'string') return errRes(400)
      const snap = await storage.getBoardSnapshot?.()
      if (Array.isArray(snap?.rooms) && snap.rooms.length && !snap.rooms.some((r) => r.room_id === roomId)) return errRes(404)
      const task = await storage.enqueue({ id: crypto.randomUUID(), owner: 'muse', idempotencyKey: body.idempotencyKey || crypto.randomUUID(), status: 'queued', payload: { roomId, prompt: body.content, mentions: Array.isArray(body.mentions) ? body.mentions : undefined, models: body.models || undefined } })
      return reply({ ok: true, taskId: task.id })
    }
    if (method === 'GET' && (path === '/board' || path === '/')) {
      return new Response(await checkBoardCookie(request) ? CLOUD_BOARD_HTML : CLOUD_GATE_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
    }

    const agent = headers.get('X-Agent'), stamp = headers.get('X-Timestamp') ?? '', nonce = headers.get('X-Nonce'), sig = headers.get('X-Signature') ?? ''
    if (!subtleKeys.has(agent) || !nonce || nonce.length > 256 || !/^(?:\d{10}|\d{13})$/.test(stamp) || !/^[a-f\d]{64}$/i.test(sig)) return errRes(401)
    const time = Number(stamp) * (stamp.length === 10 ? 1000 : 1), at = now()
    if (Math.abs(at - time) > 60000) return errRes(401)
    const raw = new Uint8Array(await request.arrayBuffer())
    if (!await verifyMac(agent, `${method}\n${path}\n${stamp}\n${nonce}\n`, raw, sig)) return errRes(401)
    const auth = await storage.authorize(agent, `${agent}:${nonce}`, time + 60000, at, { volatile: isVolatileRoute(method, path) })
    if (auth !== 200) return errRes(auth)

    const broker = agent === 'pc-broker'
    if (method === 'GET' && path === '/v1/board/state') {
      if (agent !== 'muse' && !broker && agent !== 'admin') return errRes(403)
      return reply({ ok: true, ...((await storage.getBoardSnapshot?.()) || { rooms: [], messages: [], tasks: [], bindings: [], pendingApprovals: [], updatedAt: 0 }) })
    }
    if (method === 'GET' && path === '/v1/muse/inbox') {
      if (agent !== 'muse' && !broker) return errRes(403)
      const items = (await storage.museListPending?.()) || []
      return reply({ ok: true, count: items.length, items })
    }
    if (method === 'GET' && isTaskRoute(path)) {
      const task = await storage.get(path.slice(10))
      return !task ? errRes(404) : (broker || task.owner === agent ? reply(task) : errRes(403))
    }
    if (method !== 'POST') return errRes(404)
    let body; try { body = JSON.parse(dec.decode(raw) || '{}') } catch { return errRes(400) }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return errRes(400)
    if (path === '/v1/admin/revoke') {
      if (agent !== 'admin') return errRes(403)
      if (!AGENTS.includes(body.agent)) return errRes(400)
      await revokeAgent(body.agent); return reply({ revoked: body.agent })
    }
    if (path === '/v1/muse/ack') {
      if (agent !== 'muse') return errRes(403)
      const ids = Array.isArray(body.ids) ? body.ids : (typeof body.id === 'string' ? [body.id] : [])
      return ids.length ? reply({ ok: true, acked: (await storage.museAck?.(ids)) ?? 0 }) : errRes(400)
    }
    if (path === '/v1/inbox/enqueue') {
      if (!AGENTS.includes(agent)) return errRes(403)
      const { idempotencyKey = crypto.randomUUID(), ...payload } = body
      if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) return errRes(400)
      return reply(await storage.enqueue({ id: crypto.randomUUID(), owner: agent, idempotencyKey, payload, status: 'queued' }))
    }
    if (!broker) return errRes(403)
    if (path === '/v1/muse/enqueue') {
      const { idempotencyKey = crypto.randomUUID(), msgId = null, sender = 'keith', content = '' } = body
      const roomId = typeof body.roomId === 'string' ? body.roomId.trim() : ''
      if (!roomId || typeof content !== 'string' || !content.trim()) return errRes(400)
      return reply({ ok: true, item: await storage.museEnqueue({ id: crypto.randomUUID(), idempotencyKey, roomId, msgId, sender, content, status: 'pending', createdAt: at }) })
    }
    if (path === '/v1/board/sync') return reply(await storage.saveBoardSnapshot({
      rooms: Array.isArray(body.rooms) ? body.rooms : [],
      messages: Array.isArray(body.messages) ? body.messages : [],
      tasks: Array.isArray(body.tasks) ? body.tasks : [],
      bindings: Array.isArray(body.bindings) ? body.bindings : [],
      pendingApprovals: Array.isArray(body.pendingApprovals) ? body.pendingApprovals : [],
      updatedAt: at,
    }))
    if (path === '/v1/outbox/poll') {
      const task = await storage.poll(at, { status: 'leased', leaseId: crypto.randomUUID(), leaseUntil: at + leaseMs })
      return reply({ tasks: task ? [task] : [] })
    }
    if (path === '/v1/outbox/result') {
      const { id, leaseId, status, evidence, result = null } = body
      if (typeof id !== 'string' || typeof leaseId !== 'string' || !['completed', 'failed'].includes(status) || evidence === undefined) return errRes(400)
      const task = await storage.finish(id, leaseId, { status, evidence, result })
      return !task ? errRes(404) : (task.leaseId === leaseId && task.status === status ? reply(task) : errRes(409))
    }
    return errRes(404)
  }
  return { fetch, revokeAgent }
}

const CLOUD_GATE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>AGENT ROOM · Cloud Gate</title>
<style>*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#FBFBFC;color:#0A0A2E;font-family:system-ui,"Microsoft YaHei UI",sans-serif;box-shadow:inset 0 0 0 4px #0000F2}.card{width:340px;background:#fff;border:1px solid rgba(10,10,46,.14);padding:24px;border-radius:2px}h1{margin:0 0 6px;font-size:22px}h1 span{color:#0000F2}p{margin:0 0 16px;font-size:12.5px;color:#4A4A68}input{width:100%;height:36px;padding:0 10px;border:1px solid rgba(10,10,46,.14);margin-bottom:12px;font-family:monospace}button{width:100%;height:34px;border:0;background:#0000F2;color:#fff;font-weight:700;cursor:pointer}.err{color:#E5484D;font-size:12px;margin-top:8px;min-height:16px}</style></head>
<body><div class="card"><h1>AGENT <span>ROOM</span></h1><p>云端镜像入口 · 请输入本机 secrets.admin 口令</p><input id="tk" type="password" placeholder="Admin Secret Token" autofocus/><button onclick="go()">UNLOCK BOARD</button><div class="err" id="err"></div></div>
<script>async function go(){const r=await fetch('/board/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:tk.value.trim()})});if(r.ok)location.reload();else err.textContent='口令错误 ('+r.status+')';}tk.onkeydown=e=>{if(e.key==='Enter')go();};</script></body></html>`

const CLOUD_BOARD_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>AGENT ROOM · Cloud Mirror</title>
<style>:root{--a:#0000F2;--l:rgba(10,10,46,.1);--t1:#0A0A2E;--t3:#8A8AA3;--c-keith:#0000F2;--c-muse:#B45309;--c-antigravity:#7E22CE;--c-codex:#475569;--c-dsh:#0284C7}*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;flex-direction:column;background:#FBFBFC;color:var(--t1);font-family:system-ui,"Microsoft YaHei UI",sans-serif;box-shadow:inset 0 0 0 4px var(--a);padding:4px}header{height:44px;padding:0 14px;background:#F2F2F2;border-bottom:1px solid var(--l);display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:700}header span{color:var(--a)}.hright{display:flex;align-items:center;gap:8px}#roomSel{max-width:230px;height:28px;border:1px solid var(--l);background:#fff;font-size:12px;font-weight:600;padding:0 6px}.feed{flex:1;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px}.msg{border-left:2px solid var(--rc,var(--a));padding-left:10px}.msg.keith{background:#fff;border:1px solid var(--l);border-left:2px solid var(--a);padding:10px 12px}.meta{font-size:12px;margin-bottom:4px;display:flex;gap:8px}.name{font-weight:700;color:var(--rc)}.time{font-family:monospace;font-size:11px;color:var(--t3)}.body{font-size:14px;line-height:1.6;white-space:pre-wrap;word-break:break-word}.comp{padding:10px 14px;border-top:1px solid var(--l);background:#F2F2F2;display:flex;gap:8px}textarea{flex:1;min-height:40px;max-height:100px;border:1px solid var(--l);background:#fff;padding:8px;font-family:inherit;font-size:13.5px;resize:none}button{padding:0 14px;background:var(--a);color:#fff;border:0;font-weight:700;cursor:pointer}.c-keith{--rc:var(--c-keith)}.c-muse{--rc:var(--c-muse)}.c-antigravity{--rc:var(--c-antigravity)}.c-codex{--rc:var(--c-codex)}.c-dsh{--rc:var(--c-dsh)}</style></head>
<body><header><div><span>AGENT ROOM</span> · CLOUD MIRROR</div><div class="hright"><select id="roomSel" onchange="switchRoom(this.value)" aria-label="切换群聊"><option value="">LOADING...</option></select><div id="st" style="font-family:monospace;font-size:11px;color:var(--t3)">SYNCING...</div></div></header>
<div class="feed" id="feed"></div><div class="comp"><textarea id="inp" placeholder="向当前群聊发话（如 @所有人 ...）"></textarea><button onclick="send()">发送</button></div>
<script>const L={keith:'Owner',muse:'Muse',antigravity:'Antigravity',codex:'Codex',dsh:'DSH'},INTERNAL=new Set(['dispatch','queue','steer']);let snap={rooms:[],messages:[],tasks:[]};let selectedRoomId='';
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const roomOf=(m,rooms)=>m.room_id||(rooms.length===1?rooms[0].room_id:'');
function renderRooms(){const rooms=snap.rooms||[];if(!selectedRoomId||!rooms.some(r=>r.room_id===selectedRoomId)){const w=new URLSearchParams(location.search).get('room')||'';selectedRoomId=rooms.some(r=>r.room_id===w)?w:(rooms[0]?.room_id||'');}
const sig=selectedRoomId+'::'+rooms.map(r=>[r.room_id,r.title,r.msg_count??'',r.active_task_count??''].join('|')).join('#');if(roomSel.dataset.sig!==sig){roomSel.dataset.sig=sig;roomSel.innerHTML=rooms.length?rooms.map(r=>'<option value="'+esc(r.room_id)+'"'+(r.room_id===selectedRoomId?' selected':'')+'>'+esc(r.title)+' · '+(Number(r.msg_count)||0)+' 条消息 · '+(Number(r.active_task_count)||0)+' 个活跃任务</option>').join(''):'<option value="">暂无群聊</option>';roomSel.value=selectedRoomId;}return rooms;}
function renderFeed(rooms){const msgs=(snap.messages||[]).filter(m=>!INTERNAL.has(m.msg_type)&&roomOf(m,rooms)===selectedRoomId);const sig=selectedRoomId+':'+msgs.map(m=>m.msg_id).join(',');if(feed.dataset.sig!==sig){feed.dataset.sig=sig;feed.innerHTML=msgs.length?msgs.map(m=>'<div class="msg c-'+m.sender+(m.sender==='keith'?' keith':'')+'"><div class="meta"><span class="name">'+(L[m.sender]||m.sender)+'</span><span class="time">'+new Date(m.created_at).toLocaleTimeString()+'</span></div><div class="body">'+esc(m.content)+'</div></div>').join(''):'<div class="meta" style="color:var(--t3)">当前群聊暂无消息</div>';feed.scrollTop=feed.scrollHeight;}}
function switchRoom(id){selectedRoomId=id;try{const u=new URL(location.href);if(id)u.searchParams.set('room',id);else u.searchParams.delete('room');history.replaceState(null,'',u.pathname+u.search+u.hash);}catch(_){}feed.dataset.sig='';renderRooms();renderFeed(snap.rooms||[]);}
async function load(){try{const res=await fetch('/board/state'),d=await res.json();if(!res.ok||!d.ok)return;snap={rooms:d.rooms||[],messages:d.messages||[],tasks:d.tasks||[]};const rooms=renderRooms();renderFeed(rooms);st.textContent='UPDATED '+(d.updatedAt?new Date(d.updatedAt).toLocaleTimeString():'--');}catch(_){st.textContent='OFFLINE';}}
async function send(){const c=inp.value.trim();if(!c)return;if(!selectedRoomId){st.textContent='NO ROOM SELECTED';return;}const roomId=selectedRoomId;inp.value='';try{const r=await fetch('/board/post',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({roomId,content:c})});if(!r.ok){inp.value=c;st.textContent='SEND FAILED '+r.status;return;}}catch(_){inp.value=c;st.textContent='SEND FAILED';return;}setTimeout(load,2500);}
load();setInterval(load,4000);</script></body></html>`
