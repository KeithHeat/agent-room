import { createMailboxApp, memoryStorage } from './mailbox_core.mjs'

const WS_AGENTS = ['muse', 'antigravity', 'codex', 'dsh', 'pc-broker', 'admin']
const wsClients = new Set()
const wsEnc = new TextEncoder()

const wsHexToBytes = (hex) => {
  const out = new Uint8Array(hex.length >> 1)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function wsNotify(agents, event) {
  const data = JSON.stringify(event)
  for (const entry of wsClients) {
    if (!agents.includes(entry.agent)) continue
    try { entry.socket.send(data) } catch {
      wsClients.delete(entry)
      try { entry.socket.close?.() } catch {}
    }
  }
}

function wsCloseAgent(agent) {
  for (const entry of wsClients) {
    if (entry.agent !== agent) continue
    wsClients.delete(entry)
    try { entry.socket.close?.(4403, 'revoked') } catch {}
  }
}

function wsRegister(agent, socket) {
  const entry = { agent, socket }
  wsClients.add(entry)
  const onMessage = (event) => {
    let msg = event && event.data !== undefined ? event.data : event
    if (typeof msg === 'string') { try { msg = JSON.parse(msg) } catch { return } }
    if (msg && typeof msg === 'object' && msg.type === 'ping') {
      try { socket.send(JSON.stringify({ type: 'pong', at: Date.now() })) } catch {}
    }
  }
  const onClose = () => wsClients.delete(entry)
  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onClose)
  } else {
    socket.onmessage = onMessage
    socket.onclose = onClose
    socket.onerror = onClose
  }
  try { socket.accept?.() } catch {}
  try { socket.send(JSON.stringify({ type: 'ready', agent, at: Date.now() })) } catch {}
  return entry
}

const wsJson = (status, payload) => Response.json(payload, { status, headers: { 'Cache-Control': 'no-store' } })

async function wsAuthenticate(request, rawStorage, secRaw) {
  let secrets
  try { secrets = JSON.parse(secRaw || '{}') } catch { return { status: 401 } }
  const headers = request.headers
  const agent = headers.get('X-Agent'), stamp = headers.get('X-Timestamp') ?? ''
  const nonce = headers.get('X-Nonce'), sig = headers.get('X-Signature') ?? ''
  const secret = agent ? secrets[agent] : undefined
  if (!WS_AGENTS.includes(agent) || typeof secret !== 'string' || !secret || !nonce || nonce.length > 256 ||
    !/^(?:\d{10}|\d{13})$/.test(stamp) || !/^[a-f\d]{64}$/i.test(sig)) return { status: 401 }
  const time = Number(stamp) * (stamp.length === 10 ? 1000 : 1), at = Date.now()
  if (Math.abs(at - time) > 60000) return { status: 401 }
  const path = new URL(request.url).pathname
  const prefix = wsEnc.encode(`${request.method}\n${path}\n${stamp}\n${nonce}\n`)
  const raw = new Uint8Array(await request.arrayBuffer())
  const signed = new Uint8Array(prefix.length + raw.length)
  signed.set(prefix); signed.set(raw, prefix.length)
  let ok = false
  try {
    const key = await crypto.subtle.importKey('raw', wsEnc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    ok = await crypto.subtle.verify('HMAC', key, wsHexToBytes(sig), signed)
  } catch { ok = false }
  if (!ok) return { status: 401 }
  const auth = await rawStorage.authorize(agent, `${agent}:${nonce}`, time + 60000, at, { volatile: false })
  return auth === 200 ? { agent } : { status: auth }
}

function wsUpgradeResponse(pair) {
  const client = pair[0] ?? pair.client
  const server = pair[1] ?? pair.server
  try {
    const response = new Response(null, { status: 101, webSocket: client })
    return { response, client, server }
  } catch {
    // Node's undici Response rejects status 101; offline callers get a Response-like upgrade object.
    return { response: { status: 101, ok: false, headers: new Headers({ Upgrade: 'websocket', Connection: 'Upgrade' }), webSocket: client }, client, server }
  }
}

async function handleWsUpgrade(request, rawStorage, secRaw) {
  const auth = await wsAuthenticate(request, rawStorage, secRaw)
  if (auth.status) return wsJson(auth.status, { ok: false, error: auth.status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED' })
  const upgrade = (request.headers.get('Upgrade') || '').toLowerCase()
  if (upgrade !== 'websocket') return wsJson(426, { ok: false, error: 'UPGRADE_REQUIRED' })
  const Pair = globalThis.WebSocketPair
  if (typeof Pair !== 'function') return wsJson(503, { ok: false, error: 'WEBSOCKET_UNAVAILABLE' })
  let pair
  try { pair = new Pair() } catch { return wsJson(503, { ok: false, error: 'WEBSOCKET_UNAVAILABLE' }) }
  const { response, server } = wsUpgradeResponse(pair)
  wsRegister(auth.agent, server)
  return response
}

export async function d1Storage(db, kv) {
  const sql = (q, ...args) => db.prepare(q).bind(...args)
  await db.batch([
    'CREATE TABLE IF NOT EXISTS revoked(agent TEXT PRIMARY KEY)',
    'CREATE TABLE IF NOT EXISTS nonces(token TEXT PRIMARY KEY, expiry INTEGER)',
    'CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, owner TEXT, idem TEXT, doc TEXT, UNIQUE(owner,idem))',
    'CREATE TABLE IF NOT EXISTS muse_inbox(id TEXT PRIMARY KEY, idem TEXT UNIQUE, status TEXT, created_at INTEGER, doc TEXT)',
    'CREATE TABLE IF NOT EXISTS board_state(key TEXT PRIMARY KEY, doc TEXT)',
  ].map((q) => db.prepare(q)))
  await db.prepare('DROP INDEX IF EXISTS nonce_expiry').run()
  const REVOKED_TTL_MS = 15000, NONCE_SWEEP_MS = 60000, NONCE_PRUNE_MS = 300000
  const revokedCache = new Map(), revokedEpoch = new Map(), memNonces = new Map()
  let nextMemSweepAt = 0, nextNoncePruneAt = 0
  async function isRevoked(agent, now) {
    const cached = revokedCache.get(agent)
    if (cached && cached.expiresAt > now) return cached.revoked
    for (;;) {
      const epoch = revokedEpoch.get(agent) || 0
      const revoked = !!(await sql('SELECT agent FROM revoked WHERE agent=?', agent).first())
      if ((revokedEpoch.get(agent) || 0) !== epoch) continue
      revokedCache.set(agent, { revoked, expiresAt: now + REVOKED_TTL_MS })
      return revoked
    }
  }
  const read = async (st) => JSON.parse((await st.first())?.doc ?? 'null')
  const get = async (id) => (await kv?.get('task:' + id, 'json')) || read(sql('SELECT doc FROM tasks WHERE id=?', id))
  return {
    async revoke(agent) {
      const result = await sql('INSERT OR IGNORE INTO revoked VALUES(?)', agent).run()
      revokedEpoch.set(agent, (revokedEpoch.get(agent) || 0) + 1)
      revokedCache.delete(agent)
      return result
    },
    async authorize(agent, token, expiry, now, opts) {
      if (opts?.volatile === true) {
        if (await isRevoked(agent, now)) return 403
        if (now >= nextMemSweepAt) {
          nextMemSweepAt = now + NONCE_SWEEP_MS
          for (const [key, exp] of memNonces) if (exp < now) memNonces.delete(key)
        }
        const prev = memNonces.get(token)
        if (prev !== undefined && prev >= now) return 401
        memNonces.set(token, expiry)
        return 200
      }
      const statements = [
        sql('SELECT agent FROM revoked WHERE agent=?', agent),
        sql('INSERT OR IGNORE INTO nonces SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM revoked WHERE agent=?)', token, expiry, agent),
      ]
      if (now >= nextNoncePruneAt) {
        nextNoncePruneAt = now + NONCE_PRUNE_MS
        statements.unshift(sql('DELETE FROM nonces WHERE expiry < ?', now))
      }
      const results = await db.batch(statements)
      const check = results.at(-2), insert = results.at(-1)
      return check.results.length ? 403 : insert.meta.changes ? 200 : 401
    },
    get,
    enqueue: (t) => read(sql('INSERT INTO tasks VALUES(?,?,?,?) ON CONFLICT(owner,idem) DO UPDATE SET idem=excluded.idem RETURNING doc', t.id, t.owner, t.idempotencyKey, JSON.stringify(t))),
    poll: (now, lease) => read(sql(`UPDATE tasks SET doc=json_patch(doc,?) WHERE rowid=(SELECT rowid FROM tasks WHERE json_extract(doc,'$.status')='queued' OR (json_extract(doc,'$.status')='leased' AND json_extract(doc,'$.leaseUntil')<=?) ORDER BY rowid LIMIT 1) RETURNING doc`, JSON.stringify(lease), now)),
    async finish(id, leaseId, { status, evidence, result }) {
      const task = await read(sql(`UPDATE tasks SET doc=json_set(doc,'$.status',?,'$.evidence',json(?),'$.result',json(?)) WHERE id=? AND json_extract(doc,'$.status')='leased' AND json_extract(doc,'$.leaseId')=? RETURNING doc`, status, JSON.stringify(evidence), JSON.stringify(result), id, leaseId))
      if (!task) return get(id)
      if (kv) await kv.put('task:' + id, JSON.stringify(task)).catch(() => {})
      return task
    },
    museEnqueue: (item) => read(sql('INSERT INTO muse_inbox VALUES(?,?,?,?,?) ON CONFLICT(idem) DO UPDATE SET idem=excluded.idem RETURNING doc', item.id, item.idempotencyKey, item.status, item.createdAt, JSON.stringify(item))),
    async museListPending() {
      const res = await sql("SELECT doc FROM muse_inbox WHERE status='pending' ORDER BY created_at ASC LIMIT 50").all()
      return (res.results || []).map((r) => JSON.parse(r.doc))
    },
    async museAck(ids) {
      const list = ids.filter((x) => typeof x === 'string' && x)
      if (!list.length) return 0
      const ph = list.map(() => '?').join(',')
      const r = await sql(`UPDATE muse_inbox SET status='acked',doc=json_set(doc,'$.status','acked') WHERE status='pending' AND id IN (${ph})`, ...list).run()
      return r.meta?.changes || 0
    },
    saveBoardSnapshot: async (snap) => {
      await sql("INSERT INTO board_state VALUES('latest',?) ON CONFLICT(key) DO UPDATE SET doc=excluded.doc", JSON.stringify(snap)).run()
      return { ok: true, updatedAt: snap.updatedAt }
    },
    getBoardSnapshot: () => read(sql("SELECT doc FROM board_state WHERE key='latest'")),
  }
}

const local = memoryStorage()
let database, ready, cachedSecRaw = null, cachedStorage = null, cachedApp = null
let wrappedBase = null, wrappedStorage = null
function wrapStorage(base) {
  if (wrappedBase === base) return wrappedStorage
  wrappedBase = base
  const wrapped = {
    ...base,
    async enqueue(task) {
      const result = await base.enqueue(task)
      const t = result || task
      wsNotify([...new Set(['pc-broker', t?.owner].filter(Boolean))], {
        type: 'enqueued', channel: 'task', taskId: t?.id ?? null, owner: t?.owner ?? null, status: t?.status ?? null, at: Date.now(),
      })
      return result
    },
    async museEnqueue(item) {
      const result = await base.museEnqueue(item)
      const m = result || item
      wsNotify(['pc-broker', 'muse'], {
        type: 'enqueued', channel: 'muse', id: m?.id ?? null, roomId: m?.roomId ?? null, status: m?.status ?? null, at: Date.now(),
      })
      return result
    },
    async finish(id, leaseId, payload) {
      const result = await base.finish(id, leaseId, payload)
      if (result && (result.status === 'completed' || result.status === 'failed')) {
        wsNotify([...new Set(['pc-broker', result.owner].filter(Boolean))], {
          type: 'task_finished', channel: 'task', taskId: id, owner: result.owner ?? null, status: result.status, at: Date.now(),
        })
      }
      return result
    },
    async revoke(agent) {
      const result = await base.revoke(agent)
      wsCloseAgent(agent)
      return result
    },
  }
  wrappedStorage = wrapped
  return wrapped
}
export default {
  async fetch(request, env) {
    if (!env.DB && env.ALLOW_MEMORY !== 'true') return new Response(null, { status: 503 })
    if (env.DB && database !== env.DB) {
      database = env.DB
      ready = d1Storage(database, env.KV).catch((e) => { database = undefined; throw e })
    }
    const storage = env.DB ? await ready : local
    const secRaw = env.MAILBOX_SECRETS || '{}'
    const pathname = new URL(request.url).pathname
    if (pathname === '/v1/ws') return handleWsUpgrade(request, storage, secRaw)
    const wrapped = wrapStorage(storage)
    if (!cachedApp || cachedSecRaw !== secRaw || cachedStorage !== wrapped) {
      cachedSecRaw = secRaw; cachedStorage = wrapped
      cachedApp = createMailboxApp(wrapped, { secrets: JSON.parse(secRaw) })
    }
    return cachedApp.fetch(request)
  },
}
