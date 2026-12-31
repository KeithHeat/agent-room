import { EventEmitter } from 'node:events'
import { getAgentAliases } from './config.mjs'

export const WAKEUP_WINDOW_MS = 10 * 60 * 1000, AGENT_DIRECT_WAKEUP_LIMIT = 12,
  AGENT_BROADCAST_WAKEUP_LIMIT = 2, MAX_PAIR_PINGPONG_ROUNDS = 4,
  MAX_DELEGATE_DEPTH = 3, MAX_MENTION_HOPS = 2, MAX_AUTO_FOLLOWUPS = 5
// Legacy broadcast order and fallback for callers without a registry.
const configuredAliases = getAgentAliases()
const fallback = [
  { agentId: 'muse', aliases: configuredAliases.muse || [], adapterType: 'cloud-mailbox' },
  { agentId: 'codex', aliases: configuredAliases.codex || [] },
  { agentId: 'dsh', aliases: configuredAliases.dsh || [] },
  { agentId: 'antigravity', aliases: configuredAliases.antigravity || [] },
]
const active = store => store?.listAgents?.({ status: 'active' }) ?? fallback
const order = new Map(fallback.map((a, i) => [a.agentId, i]))

const QUOTED = /^[ \t]*>[^\n]*|```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*`|"[^"\n]*"|'[^'\n]*'|“[^”\n]*”|「[^」\n]*」/gm
const separator = /^[\s,，、:：;；.!！。?？]*$/
const silentMessage = (type, expect) => type === 'notify' || (type === 'reply' && !expect)

export function resolveMentions({content, sender, msgType, expectReply, mentions, explicit, store}, registry = store) {
  const rows = active(registry)
  const namesByKey = new Map()
  for (const row of rows) {
    for (const alias of row.aliases ?? []) namesByKey.set(alias.toLowerCase(), row.agentId)
  }
  for (const { agentId } of rows) namesByKey.set(agentId.toLowerCase(), agentId)
  for (const key of ['所有人', 'all', 'keith']) namesByKey.set(key, key === '所有人' ? 'all' : key)
  const normName = x => {
    const key = String(x).toLowerCase().replace(/^@/, '')
    return registry?.resolveAgentAlias?.(key) ?? namesByKey.get(key) ?? key
  }
  if (mentions !== undefined) {
    if (!Array.isArray(mentions)) throw Error('invalid mentions')
    return [...new Set(mentions.map(normName))]
  }
  if (explicit || silentMessage(msgType, expectReply)) return []
  // A quote must not turn a later broadcast into a leading mention.
  const body = content.replace(QUOTED, '#')
  const names = new Set()
  let end = 0, leading = true
  const alternatives = [...namesByKey.keys()].sort((a, b) => b.length - a.length)
    .map(key => key.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&') + (/[a-z0-9_-]$/i.test(key) ? '(?![a-z0-9_/-])' : ''))
  const pattern = new RegExp('(?<![a-z0-9._/])@(' + alternatives.join('|') + ')', 'gi')
  for (const match of body.matchAll(pattern)) {
    leading &&= separator.test(body.slice(end, match.index))
    if (!leading && sender !== 'keith') break
    const name = normName(match[1])
    if (leading || name !== 'all') names.add(name)
    end = match.index + match[0].length
  }
  return [...names]
}
export function createRouter(store, leaseMgr, limits = {}, diagLog = null, eventBus = null) {
  const { atomic, get, run, all, getTask, ensureRoom, recordWakeupEvent, countWakeupWindow } = store
  const upsertDelivery = typeof store.upsertMessageDelivery === 'function'
    ? (delivery) => store.upsertMessageDelivery(delivery) : () => {}
  const lookup = name => active(store).find(a => a.agentId === name)
  const member = name => { if (name !== 'keith' && !lookup(name)) throw Error('invalid member') }
  const publish = (type, roomId, payload) => {
    if (!eventBus) return
    try {
      const tenantId = get('SELECT tenant_id FROM rooms WHERE room_id=?', roomId)?.tenant_id ?? 'default'
      eventBus.emit(type, { roomId, ...payload }, { roomId, tenantId })
    } catch { diag('warn', 'router.event_failed', { roomId, action: type }) }
  }
  // P2-2: a target is blocked when its session binding is isolated or it still has an unknown task.
  const targetBlocked = (roomId, agent) => {
    const binding = get('SELECT session_state FROM topic_bindings WHERE room_id=? AND agent=?', roomId, agent)
    if (binding?.session_state === 'isolated') return 'isolated_blocked'
    const unknown = get("SELECT 1 AS x FROM tasks WHERE room_id=? AND target_agent=? AND exec_status='unknown' LIMIT 1", roomId, agent)
    return unknown ? 'isolated_blocked' : null
  }
  const L = {
    WAKEUP_WINDOW_MS, AGENT_DIRECT_WAKEUP_LIMIT, AGENT_BROADCAST_WAKEUP_LIMIT, MAX_PAIR_PINGPONG_ROUNDS,
    MAX_MENTION_HOPS, MAX_DELEGATE_DEPTH, MAX_AUTO_FOLLOWUPS, ...limits,
  }
  const diag = (level, event, data = {}) => { try { diagLog?.[level]?.('router', event, data) } catch {} }
  const signals = new EventEmitter()
  const authorize = (sender, roomId, owner) => {
    member(sender)
    if (sender !== owner && sender !== 'keith' && !leaseMgr.isHost(roomId, sender)) throw Error('forbidden')
  }
  const limit = (input, value, max, name) => {
    if (value > max && !(input.sender === 'keith' && input.override === true)) throw Error(name)
  }
  const save = (room, sender, mentions, type, content, reply = false, id = null) =>
    run('INSERT INTO messages(room_id,sender,mentions_json,msg_type,content,expect_reply,task_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
      room, sender, JSON.stringify(mentions), type, content, Number(!!reply), id, Date.now()).lastInsertRowid

  // 只读：统计同一 pair 的连续往返轮数（1 轮 = target→sender→target 两条定向消息）。
  // 扫持久化 messages 表（不受 wakeup_events 10 分钟清理影响）：首条是本次 save-first 刚落库的当前消息，跳过；
  // 其后遇任意 keith 消息（无论是否 @）或广播消息（mentions 含 all 或 >1）即打断交替链，
  // 其他 pair 的定向消息因方向不匹配同样打断，实现「keith 发言 / 新消息链重置」且不会随窗口复活。
  const pingpongRounds = (roomId, sender, target) => {
    const rows = all(
      "SELECT sender, mentions_json FROM messages WHERE room_id=? ORDER BY msg_id DESC LIMIT ?",
      roomId, L.MAX_PAIR_PINGPONG_ROUNDS * 2 + 1,
    )
    let events = 0, expectedSender = target, expectedTarget = sender, first = true
    for (const row of rows) {
      if (first) { first = false; continue }
      if (row.sender === 'keith') break
      let mentions = []
      try { mentions = JSON.parse(row.mentions_json || '[]') } catch { break }
      if (mentions.includes('all') || mentions.length > 1) break
      if (row.sender !== expectedSender || !mentions.includes(expectedTarget)) break
      events++
      ;[expectedSender, expectedTarget] = [expectedTarget, expectedSender]
    }
    return Math.floor(events / 2)
  }

  // 配额核算（仅限流，不 throw 阻断落库）：direct 逐目标独立事件；broadcast 一次广播 = 一条事件（targets 存全部目标）。
  // 放行目标写 wakeup_events；受限目标记 throttled（仅诊断，不写投递意图）。keith 独立高优先配额不计入窗口，但照记事件以断乒乓链。
  const throttleWakeups = (input, room, targets, kind) => {
    if (!targets.length) return { wakeups: [], throttled: [] }
    const now = Date.now(), isKeith = input.sender === 'keith'
    const diagThrottled = (reason, throttled) => {
      const data = { roomId: room.room_id, sender: input.sender, kind, code: reason, throttled }
      diag('warn', 'quota.throttled', data)
      publish('quota.throttled', room.room_id, data)
    }
    if (kind === 'broadcast') {
      if (!isKeith && countWakeupWindow({ roomId: room.room_id, sender: input.sender, kind, windowMs: L.WAKEUP_WINDOW_MS, now }) >= L.AGENT_BROADCAST_WAKEUP_LIMIT) {
        const throttled = targets.map((agent) => ({ agent, reason: 'broadcast_cap', retryAfterMs: L.WAKEUP_WINDOW_MS }))
        diagThrottled('broadcast_cap', throttled)
        return { wakeups: [], throttled }
      }
      recordWakeupEvent({ roomId: room.room_id, sender: input.sender, targets, kind, now })
      return { wakeups: targets, throttled: [] }
    }
    const wakeups = [], throttled = []
    for (const target of targets) {
      let reason = null, retryAfterMs = L.WAKEUP_WINDOW_MS
      if (!isKeith) {
        if (pingpongRounds(room.room_id, input.sender, target) >= L.MAX_PAIR_PINGPONG_ROUNDS) {
          reason = 'pingpong_loop'; retryAfterMs = null
        } else if (countWakeupWindow({ roomId: room.room_id, sender: input.sender, kind: 'direct', windowMs: L.WAKEUP_WINDOW_MS, now }) >= L.AGENT_DIRECT_WAKEUP_LIMIT) {
          reason = 'window'
        }
      }
      if (reason) throttled.push({ agent: target, reason, retryAfterMs })
      else { wakeups.push(target); recordWakeupEvent({ roomId: room.room_id, sender: input.sender, targets: [target], kind: 'direct', now }) }
    }
    if (throttled.length) diagThrottled(throttled[0].reason, throttled)
    return { wakeups, throttled }
  }

  function postMessage(input, { defer = false, explicit = false, cloud = false, authActor = null } = {}) {
    const { roomId, sender, content, msgType = 'chat', expectReply = false, mentions, parentMsgId, broadcast, deliverNotice } = input
    member(sender)
    if (broadcast !== undefined && typeof broadcast !== 'boolean') throw Error('invalid broadcast')
    if (deliverNotice !== undefined && typeof deliverNotice !== 'boolean') throw Error('invalid deliverNotice')
    const silent = silentMessage(msgType, expectReply)
    // ISSUE-011: notify stays one-way (expect_reply=0) but deliverNotice:true still delivers the notice.
    const noticeDelivery = msgType === 'notify' && deliverNotice === true
    if (broadcast === true && silent && !noticeDelivery) throw Error('invalid broadcast')
    const coordinator = authActor?.legacy !== true && authActor?.agentId === sender && authActor?.scopes?.includes?.('collab:coordinate')
    const result = atomic(() => {
      const room = ensureRoom(roomId)
      if (room.status === 'archived') throw Error('archived')
      let names = resolveMentions({content, sender, msgType, expectReply, mentions, explicit}, store)
      if (broadcast === true && mentions === undefined && names.length === 0) names = ['all']
      for (const n of names) if (n !== 'all') member(n)
      const deliverable = !silent || noticeDelivery
      const agents = new Map(active(store).map(row => [row.agentId, row]))
      const targets = (names.includes('all') ? [...agents.keys()].sort((a,b) =>
        (order.get(a) ?? order.size) - (order.get(b) ?? order.size)) : names)
        .filter(a => agents.has(a) && (explicit || a !== sender ||
          (cloud && agents.get(a).adapterType === 'cloud-mailbox' && names.includes(a))))
      const wakeCandidates = deliverable ? targets : []
      // CE-05 fix: classify group broadcast by actual wakeups (e.g. @antigravity @keith only wakes 1 agent)
      const group = names.includes('all') || wakeCandidates.length > 1
      // ISSUE-011: L2 coordinators carrying collab:coordinate may send multi-target one-way notices.
      if (group && deliverable && broadcast !== true && !coordinator) authorize(sender, roomId)
      let hops = 0
      if (parentMsgId != null) {
        const parent = get('SELECT hops FROM mention_chains JOIN messages USING(msg_id) WHERE msg_id=? AND room_id=?', parentMsgId, roomId)
        if (!parent) throw Error('missing parent message')
        hops = parent.hops
      }
      if (wakeCandidates.length) {
        limit(input, ++hops, L.MAX_MENTION_HOPS, 'hop limit')
        if (room.status !== 'active') throw Error(room.status)
      }
      const msgId = save(roomId, sender, names, msgType, content, !silent && expectReply)
      run('INSERT INTO mention_chains VALUES(?,?)', msgId, hops)
      const { wakeups, throttled } = deliverable
        ? throttleWakeups(input, room, wakeCandidates, group ? 'broadcast' : 'direct')
        : { wakeups: [], throttled: [] }
      // P2-2: delivery ledger rows share the postMessage atomic transaction.
      const at = Date.now()
      if (deliverable) {
        for (const agent of wakeups) {
          const blocked = targetBlocked(roomId, agent)
          upsertDelivery({
            msgId, roomId, agent, deliveryStatus: 'queued',
            wakeupStatus: blocked ? 'failed' : 'pending',
            reason: blocked, now: at,
          })
        }
        for (const t of throttled) {
          upsertDelivery({ msgId, roomId, agent: t.agent, deliveryStatus: 'queued', wakeupStatus: 'throttled', reason: t.reason, now: at })
        }
      } else {
        for (const agent of targets) {
          upsertDelivery({ msgId, roomId, agent, deliveryStatus: 'queued', wakeupStatus: 'skipped', reason: 'silent', now: at })
        }
      }
      return { msgId, wakeups, throttled }
    })
    publish('message.created', roomId, { msgId: result.msgId, sender, msgType })
    return result
  }

  function readIncrementalMessages({ roomId, agent, sinceMsgId, limit: lim = 100 }) {
    member(agent)
    if (!Number.isSafeInteger(lim) || lim < 1) throw Error('invalid limit')
    return atomic(() => {
      const cur = get('SELECT last_read_msg_id FROM cursors WHERE room_id=? AND agent=?', roomId, agent)
      const rows = all('SELECT * FROM messages WHERE room_id=? AND msg_id>? ORDER BY msg_id LIMIT ?', roomId, sinceMsgId ?? cur?.last_read_msg_id ?? 0, lim)
      if (rows.length) run('INSERT INTO cursors VALUES(?,?,?) ON CONFLICT DO UPDATE SET last_read_msg_id=max(last_read_msg_id,excluded.last_read_msg_id)', roomId, agent, rows.at(-1).msg_id)
      return rows
    })
  }

  function injectTask(input) {
    return atomic(() => {
      const { taskId, sender, content, mode = 'steer', expectReply = false } = input
      const t = getTask(taskId)
      authorize(sender, t.room_id, t.origin_agent)
      member(t.target_agent)
      if (!['steer', 'queue'].includes(mode) || ['failed', 'completed', 'cancelled', 'unknown'].includes(t.exec_status))
        throw Error('invalid injection')
      const caps = JSON.parse(get('SELECT capabilities_json FROM agent_capabilities WHERE agent=?', t.target_agent)?.capabilities_json ?? '{}')
      const downgraded = mode === 'steer' && !(caps.steer === true || (Array.isArray(caps) && caps.includes('steer')))
      const actual = downgraded ? 'queue' : mode
      if (sender !== 'keith') {
        const root = getTask(t.root_task_id)
        limit(input, root.followup_count + 1, L.MAX_AUTO_FOLLOWUPS, 'followup limit')
        run('UPDATE tasks SET followup_count=followup_count+1 WHERE task_id=?', root.task_id)
      }
      const room = ensureRoom(t.room_id)
      if (room.status !== 'active') throw Error(room.status)
      const msgId = save(t.room_id, sender, [t.target_agent], actual, content, expectReply, taskId)
      let wake = actual === 'steer', throttled = []
      if (wake) {
        const r = throttleWakeups(input, room, [t.target_agent], 'direct')
        wake = r.wakeups.length > 0
        throttled = r.throttled
      }
      return { taskId, msgId, mode: actual, downgraded, wake, throttled }
    })
  }

  function dispatchTask(input, sourceMsgId = null) {
    return atomic(() => {
      const { roomId, sender, targetAgent, prompt, parentTaskId, mode = 'queue' } = input
      member(sender)
      const target = lookup(targetAgent)
      if (!target || !['queue', 'parallel', 'notify', 'steer'].includes(mode)) throw Error('invalid dispatch')
      if (mode === 'notify') return { ...postMessage({ roomId, sender, content: prompt, mentions: [targetAgent], msgType: 'notify', deliverNotice: input.deliverNotice === true }, { authActor: input.authActor ?? null }), mode, wake: false }
      if (mode === 'steer' && input.taskId) {
        const task = getTask(input.taskId)
        if (task.target_agent !== targetAgent || task.room_id !== roomId) throw Error('wrong task')
        return injectTask({ ...input, content: prompt })
      }
      const args = { ...input, originAgent: sender, hopCount: 0 }
      const old = store.duplicate(args)
      if (old) return { ...old, taskId: old.task_id, deduplicated: true, wake: false }
      if (parentTaskId != null) {
        let p = getTask(parentTaskId)
        if (p.room_id !== roomId || p.target_agent !== sender) throw Error('invalid parent')
        limit(input, p.depth + 1, L.MAX_DELEGATE_DEPTH, 'depth limit')
        while (p) {
          if ([p.origin_agent, p.target_agent].includes(targetAgent)) throw Error('delegation loop')
          p = p.parent_task_id ? getTask(p.parent_task_id) : null
        }
      }
      const hints = get(`SELECT count(*) AS pending, max(mode='parallel' AND exec_status!='unknown') AS parallel
        FROM tasks WHERE target_agent=? AND (exec_status IN ('queued','claimed','delivered','accepted','running','cancel_requested')
          OR (exec_status='unknown' AND room_id=?))`, targetAgent, roomId)
      const busy = target.adapterType === 'cloud-mailbox' ? 0 : Number(hints.pending > 0) + Number(hints.parallel)
      const wouldWake = !busy || (mode === 'parallel' && busy < 2)
      const room = sourceMsgId == null ? ensureRoom(roomId) : null
      if (sourceMsgId == null && room.status !== 'active') throw Error(room.status)
      // 先落消息、再核算唤醒（铁律）：sourceMsgId 为空（新派发）才限流，提交路径已在 postMessage 核过、不重复计。
      const msgId = sourceMsgId ?? save(roomId, sender, [targetAgent], 'chat', prompt)
      let wake = wouldWake, throttled = []
      if (sourceMsgId == null && wouldWake) {
        const r = throttleWakeups(input, room, [targetAgent], 'direct')
        wake = r.wakeups.length > 0
        throttled = r.throttled
        if (!wake) return { msgId, taskId: null, wake: false, throttled, mode: 'queue', downgraded: mode === 'parallel' }
      }
      const actual = busy && wake ? 'parallel' : 'queue'
      const task = store.createTask({ ...args, sourceMsgId: msgId, mode: actual })
      if (sourceMsgId == null && wake) signals.emit('queued', targetAgent)
      return { ...task, msgId, taskId: task.task_id, wake, downgraded: mode === 'steer' || (mode === 'parallel' && !wake), throttled }
    })
  }

  function cancelTask({ sender, taskId, reason }) {
    const action = atomic(() => {
      const t = getTask(taskId)
      authorize(sender, t.room_id, t.origin_agent)
      if (['completed', 'failed', 'cancelled'].includes(t.exec_status)) throw Error('terminal task')
      save(t.room_id, sender, [], 'system', reason || 'cancel_task', false, taskId)
      return { taskId, agent: t.target_agent, reason }
    })
    signals.emit('cancel_task', action)
    return action
  }

  // 显式暂停（替代旧正文关键词误冻结）：统一权限校验，原子置 paused、查待取消任务、落系统消息，
  // 提交后异步触发 cancel_task 信号；无 authActor 的离线单测用 actor==='keith' 放行。
  function pauseRoom({ roomId, actor, authActor, reason = 'manual_stop' }) {
    const allowed = authActor
      ? authActor.legacy !== true && (authActor.agentId === 'keith' || authActor.scopes?.includes('control:admin'))
      : actor === 'keith'
    if (!allowed) throw Error('forbidden')
    const result = atomic(() => {
      const room = ensureRoom(roomId)
      if (room.status === 'archived') throw Error('archived')
      run("UPDATE rooms SET status='paused' WHERE room_id=?", roomId)
      const cancel = all("SELECT task_id AS taskId, target_agent AS agent FROM tasks WHERE room_id=? AND exec_status IN ('queued','claimed','delivered','accepted','running','unknown')", roomId)
      const msgId = save(roomId, actor ?? authActor?.agentId ?? 'keith', [], 'system', reason, false)
      return { paused: true, roomId, msgId, cancel }
    })
    diag('info', 'room.paused', { roomId, agent: actor ?? authActor?.agentId, reason, state: 'paused' })
    publish('room.status_changed', roomId, { status: 'paused', reason })
    for (const action of result.cancel) signals.emit('cancel_task', action)
    return result
  }

  // A Broker-authored status reply is a real, visible room message, but never a model reply:
  // it wakes nobody, creates no task, and leaves both read and execution cursors untouched.
  function recordBrokerStatusReply({ roomId, sender, agent, content, reply }) {
    return atomic(() => {
      const room = ensureRoom(roomId)
      if (room.status === 'archived') throw Error('archived')
      const msgId = save(roomId, sender, [agent], 'chat', content, false)
      run('INSERT INTO mention_chains VALUES(?,?)', msgId, 0)
      const replyMsgId = save(roomId, 'broker', [], 'status', reply, false)
      return { msgId, wakeups: [], replyMsgId }
    })
  }

  function addDependency(waiter, blocker) {
    return atomic(() => {
      getTask(waiter); getTask(blocker)
      const stack = [blocker], seen = new Set()
      while (stack.length) {
        const id = stack.pop()
        if (id === waiter) throw Error('dependency cycle')
        if (seen.has(id)) continue
        seen.add(id)
        for (const row of all('SELECT blocker_task_id FROM task_dependencies WHERE waiter_task_id=?', id))
          stack.push(row.blocker_task_id)
      }
      run('INSERT OR IGNORE INTO task_dependencies VALUES(?,?)', waiter, blocker)
    })
  }

  return { signals, resolveMentions: input => resolveMentions(input, store), postMessage, readIncrementalMessages, dispatchTask, injectTask, cancelTask, addDependency, recordBrokerStatusReply, pauseRoom }
}
