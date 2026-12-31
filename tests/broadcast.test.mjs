import {boardFetch} from './identity_fixture.mjs'
// Offline coverage for explicit agent broadcasts; no adapters, network peers or real E2E.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createStore } from '../core/store.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createRouter, AGENT_BROADCAST_WAKEUP_LIMIT, AGENT_DIRECT_WAKEUP_LIMIT, MAX_MENTION_HOPS } from '../core/router.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { startBrokerServer } from './identity_fixture.mjs'

const AGENTS = ['muse', 'codex', 'dsh', 'antigravity']

function setup(t) {
  const store = createStore(':memory:')
  t.after(() => store.close())
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const drain = [], flushes = []
  const dispatcher = { scheduler: { requestDrain: (agent) => drain.push(agent) } }
  const outbox = { requestFlush: () => flushes.push(Date.now()) }
  const service = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: true })
  const count = (table, roomId) => store.get(`SELECT count(*) AS n FROM ${table} WHERE room_id=?`, roomId).n
  return { store, leaseMgr, router, service, drain, flushes, count }
}

test('explicit broadcast wakes every other agent, keeps sender/keith out, and records all', (t) => {
  for (const sender of [...AGENTS, 'keith']) {
    const h = setup(t), roomId = `all-${sender}`
    const res = h.router.postMessage({ roomId, sender, content: '请全员知悉', broadcast: true })
    const expected = sender === 'keith' ? AGENTS : AGENTS.filter((agent) => agent !== sender)
    assert.deepEqual(res.wakeups, expected, sender)
    assert.equal(res.wakeups.includes(sender), false, `${sender} must not wake itself`)
    assert.equal(res.wakeups.includes('keith'), false, 'keith must not be woken as an agent')
    const row = h.store.get('SELECT sender, mentions_json, msg_type FROM messages WHERE msg_id=?', res.msgId)
    assert.deepEqual({ ...row }, { sender, mentions_json: '["all"]', msg_type: 'chat' })
    assert.equal(h.store.countWakeupWindow({ roomId, sender, kind: 'broadcast' }), 1)
  }
})

test('broadcast defaults to all only when mentions are omitted and the body names nobody', (t) => {
  const cases = [
    { content: '@所有人 请全员知悉', expected: ['muse', 'codex', 'antigravity'], stored: '["all"]' },
    { content: '@all 请全员知悉', expected: ['muse', 'codex', 'antigravity'], stored: '["all"]' },
    { content: '纯正文，无提及', expected: ['muse', 'codex', 'antigravity'], stored: '["all"]' },
    { content: '纯正文，明确全员', explicitMentions: ['all'], expected: ['muse', 'codex', 'antigravity'], stored: '["all"]' },
    { content: '纯正文，中文名单', explicitMentions: ['所有人'], expected: ['muse', 'codex', 'antigravity'], stored: '["all"]' },
    { content: '@codex 请检查', expected: ['codex'], stored: '["codex"]' },
    { content: '纯正文，仅点一家', explicitMentions: ['codex'], expected: ['codex'], stored: '["codex"]' },
  ]
  for (const item of cases) {
    const h = setup(t), roomId = 'variants'
    const res = h.router.postMessage({ roomId, sender: 'dsh', content: item.content, ...(item.explicitMentions ? { mentions: item.explicitMentions } : {}), broadcast: true })
    assert.deepEqual(res.wakeups, item.expected, item.content)
    const row = h.store.get('SELECT mentions_json FROM messages WHERE msg_id=?', res.msgId)
    assert.equal(row.mentions_json, item.stored, item.content)
  }
  {
    const h = setup(t)
    const res = h.router.postMessage({ roomId: 'variants', sender: 'codex', content: '@muse @dsh 请知悉', broadcast: true })
    assert.deepEqual(res.wakeups, ['muse', 'dsh'])
    assert.equal(h.store.get('SELECT mentions_json FROM messages WHERE msg_id=?', res.msgId).mentions_json, '["muse","dsh"]')
  }
  {
    const h = setup(t)
    const res = h.router.postMessage({ roomId: 'variants', sender: 'dsh', content: '显式空名单', mentions: [], broadcast: true })
    assert.deepEqual(res.wakeups, [])
    assert.equal(h.store.get('SELECT mentions_json FROM messages WHERE msg_id=?', res.msgId).mentions_json, '[]')
    assert.equal(h.store.countWakeupWindow({ roomId: 'variants', sender: 'dsh', kind: 'broadcast' }), 0)
  }
})

test('broadcast must be a non-silent boolean and invalid values leave no residue', (t) => {
  for (const broadcast of ['true', 'false', 1, 0, null, [], {}]) {
    const h = setup(t)
    assert.throws(() => h.router.postMessage({ roomId: 'invalid', sender: 'dsh', content: '通知', broadcast }), /invalid broadcast/)
    assert.equal(h.count('messages', 'invalid'), 0)
    assert.equal(h.store.countWakeupWindow({ roomId: 'invalid', sender: 'dsh' }), 0)
  }
  for (const opts of [
    { msgType: 'notify', broadcast: true },
    { msgType: 'reply', broadcast: true },
    { msgType: 'reply', expectReply: false, broadcast: true },
  ]) {
    const h = setup(t)
    assert.throws(() => h.router.postMessage({ roomId: 'silent', sender: 'keith', content: '通知', ...opts }), /invalid broadcast/)
    assert.equal(h.count('messages', 'silent'), 0)
    assert.equal(h.store.countWakeupWindow({ roomId: 'silent', sender: 'keith' }), 0)
  }
  {
    const h = setup(t)
    assert.deepEqual(h.router.postMessage({ roomId: 'controls', sender: 'dsh', content: '静默通知', msgType: 'notify', broadcast: false }).wakeups, [])
    const reply = h.router.postMessage({ roomId: 'controls', sender: 'dsh', content: '收到请回复', msgType: 'reply', expectReply: true, broadcast: true })
    assert.deepEqual(reply.wakeups, ['muse', 'codex', 'antigravity'])
    assert.equal(h.store.get('SELECT expect_reply FROM messages WHERE msg_id=?', reply.msgId).expect_reply, 1)
  }
})

test('implicit group posts without the flag or with false still require host authorization', (t) => {
  const h = setup(t)
  assert.throws(() => h.router.postMessage({ roomId: 'auth', sender: 'dsh', content: '@所有人 越权群发' }), /forbidden/)
  assert.throws(() => h.router.postMessage({ roomId: 'auth', sender: 'dsh', content: '@所有人 越权群发', broadcast: false }), /forbidden/)
  assert.throws(() => h.router.postMessage({ roomId: 'auth', sender: 'dsh', content: '无标记群发', mentions: ['codex', 'antigravity'] }), /forbidden/)
  assert.equal(h.count('messages', 'auth'), 0)
  assert.equal(h.store.countWakeupWindow({ roomId: 'auth', sender: 'dsh' }), 0)
})

test('room_post forwards broadcast to the Muse outbox and local tasks with idempotent replay', (t) => {
  const h = setup(t), roomId = 'service-broadcast'
  const input = { roomId, sender: 'dsh', content: '请全员知悉', broadcast: true, idempotencyKey: 'dsh-broadcast-1' }
  const res = h.service.submit('room_post', input, { actor: 'dsh' })
  assert.deepEqual(res.wakeups, ['muse', 'codex', 'antigravity'])
  assert.deepEqual(res.dispatched.map((item) => item.agent), ['muse', 'codex', 'antigravity'])
  assert.deepEqual(res.dispatched[0], { agent: 'muse', taskId: null, wake: true })
  for (const local of res.dispatched.slice(1)) {
    assert.equal(typeof local.taskId, 'string')
    assert.equal(local.wake, true)
  }
  const outbox = h.store.all("SELECT * FROM outbox WHERE kind='muse'")
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].dedup_key, `muse:${roomId}:${res.msgId}`)
  assert.deepEqual(JSON.parse(outbox[0].payload_json), { roomId, msgId: res.msgId, source_msg_id: res.msgId, sender: 'dsh', content: input.content })
  const tasks = h.store.all('SELECT target_agent, origin_agent, mode, source_msg_id, exec_status FROM tasks ORDER BY rowid')
  assert.deepEqual(tasks.map((task) => task.target_agent), ['codex', 'antigravity'])
  for (const task of tasks) assert.deepEqual({ ...task }, { target_agent: task.target_agent, origin_agent: 'dsh', mode: 'queue', source_msg_id: res.msgId, exec_status: 'queued' })
  assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'broadcast' }), 1)
  assert.equal(h.store.get('SELECT mentions_json FROM messages WHERE msg_id=?', res.msgId).mentions_json, '["all"]')
  assert.deepEqual(h.drain, ['codex', 'antigravity'])
  assert.equal(h.flushes.length, 1)

  const replay = h.service.submit('room_post', input, { actor: 'dsh' })
  assert.equal(replay.deduplicated, true)
  assert.equal(replay.msgId, res.msgId)
  assert.deepEqual(replay.wakeups, ['muse', 'codex', 'antigravity'])
  assert.equal(h.store.get('SELECT count(*) AS n FROM messages').n, 1)
  assert.equal(h.count('tasks', roomId), 2)
  assert.equal(h.store.get('SELECT count(*) AS n FROM outbox').n, 1)
  assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'broadcast' }), 1)
  assert.deepEqual(h.drain, ['codex', 'antigravity'])
  assert.equal(h.flushes.length, 1)
  assert.throws(() => h.service.submit('room_post', { ...input, broadcast: false }, { actor: 'dsh' }), /key conflict/)
  assert.equal(h.store.get('SELECT count(*) AS n FROM messages').n, 1)
})

test('explicit broadcast bypasses status interception, while invalid values still fail validation', (t) => {
  const h = setup(t), roomId = 'status-broadcast'
  const active = h.store.createTask({ roomId, originAgent: 'keith', targetAgent: 'dsh', prompt: '原始长任务', mode: 'parallel' })
  h.store.run("UPDATE tasks SET exec_status='running', started_at=? WHERE task_id=?", Date.now() - 5000, active.task_id)
  assert.throws(() => h.service.submit('room_post', { roomId, sender: 'keith', content: '进度？', broadcast: 'yes' }, { actor: 'keith' }), /invalid broadcast/)
  assert.equal(h.count('messages', roomId), 0)
  assert.equal(h.store.get('SELECT count(*) AS n FROM tasks').n, 1)

  const res = h.service.submit('room_post', { roomId, sender: 'keith', content: '进度？', broadcast: true }, { actor: 'keith' })
  assert.equal(res.intercepted, undefined)
  assert.equal(res.intent, undefined)
  assert.deepEqual(res.wakeups, AGENTS)
  assert.deepEqual(res.dispatched.map((item) => item.agent), AGENTS)
  assert.equal(h.store.get("SELECT count(*) AS n FROM messages WHERE sender='broker' AND msg_type='status'").n, 0)
  assert.equal(h.store.get('SELECT mentions_json FROM messages WHERE msg_id=?', res.msgId).mentions_json, '["all"]')
  assert.equal(h.count('tasks', roomId), 1 + AGENTS.filter((agent) => agent !== 'muse').length)
  assert.equal(h.store.get('SELECT count(*) AS n FROM outbox').n, 1)
  assert.equal(h.store.countWakeupWindow({ roomId, sender: 'keith', kind: 'broadcast' }), 1)
})

test('broadcast still enforces the per-room broadcast quota and direct wakeup window atomically', (t) => {
  {
    const h = setup(t), roomId = 'broadcast-quota'
    for (let i = 0; i < AGENT_BROADCAST_WAKEUP_LIMIT; i++) {
      const res = h.router.postMessage({ roomId, sender: 'dsh', content: `全员通知 ${i}`, broadcast: true })
      assert.deepEqual(res.wakeups, ['muse', 'codex', 'antigravity'])
    }
    assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'broadcast' }), AGENT_BROADCAST_WAKEUP_LIMIT)
    const beforeMessages = h.count('messages', roomId)
    const throttled = h.router.postMessage({ roomId, sender: 'dsh', content: '超出广播配额', broadcast: true })
    assert.deepEqual(throttled.wakeups, [])
    assert.equal(throttled.throttled.length, 3)
    assert.equal(throttled.throttled[0].reason, 'broadcast_cap')
    assert.equal(h.count('messages', roomId), beforeMessages + 1)
    assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'broadcast' }), AGENT_BROADCAST_WAKEUP_LIMIT)
  }
  {
    const h = setup(t), roomId = 'direct-window'
    for (let i = 0; i < AGENT_DIRECT_WAKEUP_LIMIT; i++) {
      const res = h.router.postMessage({ roomId, sender: 'dsh', content: '单发检查', mentions: ['codex'] })
      assert.deepEqual(res.wakeups, ['codex'])
    }
    assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'direct' }), AGENT_DIRECT_WAKEUP_LIMIT)
    const beforeMessages = h.count('messages', roomId)
    const throttled = h.router.postMessage({ roomId, sender: 'dsh', content: '超出窗口', mentions: ['codex'] })
    assert.deepEqual(throttled.wakeups, [])
    assert.equal(throttled.throttled[0].reason, 'window')
    assert.equal(h.count('messages', roomId), beforeMessages + 1)
    assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'direct' }), AGENT_DIRECT_WAKEUP_LIMIT)
  }
})

test('broadcast still enforces the mention hop limit atomically', (t) => {
  const h = setup(t), roomId = 'hops'
  const root = h.router.postMessage({ roomId, sender: 'codex', content: '单发起链', mentions: ['dsh'] })
  assert.deepEqual(root.wakeups, ['dsh'])
  const chained = h.router.postMessage({ roomId, sender: 'dsh', content: '全员接力', broadcast: true, parentMsgId: root.msgId })
  assert.deepEqual(chained.wakeups, ['muse', 'codex', 'antigravity'])
  assert.equal(MAX_MENTION_HOPS, 2)
  assert.equal(h.store.get('SELECT hops FROM mention_chains JOIN messages USING(msg_id) WHERE msg_id=?', chained.msgId).hops, MAX_MENTION_HOPS)
  const beforeMessages = h.count('messages', roomId)
  const beforeRoom = h.store.ensureRoom(roomId)
  assert.throws(() => h.router.postMessage({ roomId, sender: 'codex', content: '超出跳数', broadcast: true, parentMsgId: chained.msgId }), /hop limit/)
  assert.equal(h.count('messages', roomId), beforeMessages)
  const afterRoom = h.store.ensureRoom(roomId)
  assert.equal(h.store.countWakeupWindow({ roomId, sender: 'codex', kind: 'broadcast' }), 0)
  assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh', kind: 'broadcast' }), 1)
})

test('broadcast cannot bypass paused or archived rooms', (t) => {
  for (const status of ['paused', 'archived']) {
    const h = setup(t), roomId = `room-${status}`
    h.store.ensureRoom(roomId)
    h.store.run('UPDATE rooms SET status=? WHERE room_id=?', status, roomId)
    assert.throws(() => h.router.postMessage({ roomId, sender: 'dsh', content: '全员通知', broadcast: true }), new RegExp(status))
    assert.equal(h.count('messages', roomId), 0)
    assert.equal(h.store.countWakeupWindow({ roomId, sender: 'dsh' }), 0)
  }
})

test('broadcast exemption never relaxes task cancel or inject authorization', (t) => {
  const h = setup(t), roomId = 'task-auth'
  const posted = h.router.postMessage({ roomId, sender: 'dsh', content: '全员通知', broadcast: true })
  assert.deepEqual(posted.wakeups, ['muse', 'codex', 'antigravity'])
  const task = h.router.dispatchTask({ roomId, sender: 'keith', targetAgent: 'codex', prompt: '由 Keith 派发', mode: 'queue' })
  assert.equal(task.wake, true)
  assert.throws(() => h.router.cancelTask({ taskId: task.taskId, sender: 'dsh', reason: '越权取消' }), /forbidden/)
  assert.throws(() => h.router.injectTask({ taskId: task.taskId, sender: 'dsh', content: '越权注入', mode: 'queue' }), /forbidden/)
  assert.equal(h.store.getTask(task.taskId).exec_status, 'queued')
  assert.equal(h.store.get('SELECT count(*) AS n FROM task_events WHERE task_id=?', task.taskId).n, 0)
  assert.equal(h.store.get("SELECT count(*) AS n FROM messages WHERE msg_type='system' AND task_id=?", task.taskId).n, 0)
})


test('Board HTTP forwards explicit broadcast and rejects malformed values without residue', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-broadcast-http-'))
  const pipePath = process.platform === 'win32' ? String.raw`\\.\pipe\LOCAL\agent-broadcast-` + randomUUID() : path.join(dir, 'test.sock')
  const srv = await startBrokerServer({
    baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false,
    pushMuse: async () => Response.json({ ok: true }),
  })
  t.after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const post = async (body) => (await boardFetch(new URL('/api/post', srv.board.url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json()
  const roomId = 'http-broadcast'
  const ok = await post({ roomId, content: '请全员知悉', broadcast: true })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.posted.wakeups, AGENTS)
  assert.deepEqual(ok.dispatched.map((item) => item.agent), AGENTS)
  assert.equal(srv.store.get('SELECT count(*) AS n FROM outbox').n, 1)
  assert.equal(srv.store.get('SELECT count(*) AS n FROM tasks').n, 3)
  const bad = await post({ roomId, content: '非法广播', broadcast: 'yes' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /invalid broadcast/)
  assert.equal(srv.store.get('SELECT count(*) AS n FROM messages').n, 1)
  assert.equal(srv.store.get('SELECT count(*) AS n FROM outbox').n, 1)
  assert.equal(srv.store.get('SELECT count(*) AS n FROM tasks').n, 3)
})
