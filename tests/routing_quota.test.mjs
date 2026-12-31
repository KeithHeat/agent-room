import test from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../core/store.mjs'
import { createRouter, AGENT_DIRECT_WAKEUP_LIMIT, AGENT_BROADCAST_WAKEUP_LIMIT, MAX_PAIR_PINGPONG_ROUNDS, WAKEUP_WINDOW_MS } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'

function setup(t) {
  const s = createStore(':memory:')
  t.after(() => s.close())
  const l = createLeaseWorktree(s)
  const r = createRouter(s, l)
  const post = (opts) => r.postMessage({ roomId: 'r', content: 'hi', ...opts })
  return { s, r, post }
}
const directEvt = (s, sender, target, n) => {
  for (let i = 0; i < n; i++) s.recordWakeupEvent({ roomId: 'r', sender, targets: [target], kind: 'direct' })
}

test('direct sliding window throttles at AGENT_DIRECT_WAKEUP_LIMIT and still persists message', (t) => {
  const { s, post } = setup(t)
  for (let i = 0; i < AGENT_DIRECT_WAKEUP_LIMIT; i++) {
    const r = post({ sender: 'codex', content: '@muse run' })
    assert.deepEqual(r.wakeups, ['muse'])
    assert.deepEqual(r.throttled, [])
  }
  assert.equal(s.countWakeupWindow({ roomId: 'r', sender: 'codex', kind: 'direct' }), AGENT_DIRECT_WAKEUP_LIMIT)
  const blocked = post({ sender: 'codex', content: '@muse run' })
  assert.deepEqual(blocked.wakeups, [])
  assert.deepEqual(blocked.throttled, [{ agent: 'muse', reason: 'window', retryAfterMs: WAKEUP_WINDOW_MS }])
  assert.equal(s.get("SELECT count(*) AS c FROM messages WHERE room_id='r'").c, AGENT_DIRECT_WAKEUP_LIMIT + 1)
})

test('broadcast quota throttles at AGENT_BROADCAST_WAKEUP_LIMIT and still persists message', (t) => {
  const { s, post } = setup(t)
  for (let i = 0; i < AGENT_BROADCAST_WAKEUP_LIMIT; i++) {
    const r = post({ sender: 'codex', content: '@所有人', broadcast: true })
    assert.equal(r.wakeups.length, 3)
    assert.deepEqual(r.throttled, [])
  }
  assert.equal(s.countWakeupWindow({ roomId: 'r', sender: 'codex', kind: 'broadcast' }), AGENT_BROADCAST_WAKEUP_LIMIT)
  const blocked = post({ sender: 'codex', content: '@所有人', broadcast: true })
  assert.deepEqual(blocked.wakeups, [])
  assert.equal(blocked.throttled.length, 3)
  for (const x of blocked.throttled) assert.deepEqual(x, { agent: x.agent, reason: 'broadcast_cap', retryAfterMs: WAKEUP_WINDOW_MS })
  assert.equal(s.get("SELECT count(*) AS c FROM messages WHERE room_id='r'").c, AGENT_BROADCAST_WAKEUP_LIMIT + 1)
})

test('pair pingpong loop throttles after MAX_PAIR_PINGPONG_ROUNDS and keith breaks the chain', (t) => {
  const { s, post } = setup(t)
  // 4 rounds = 8 alternating direct events (codex->muse, muse->codex x4)
  for (let i = 0; i < MAX_PAIR_PINGPONG_ROUNDS; i++) {
    post({ sender: 'codex', content: '@muse a' })
    post({ sender: 'muse', content: '@codex b' })
  }
  const blocked = post({ sender: 'codex', content: '@muse c' })
  assert.deepEqual(blocked.wakeups, [])
  assert.deepEqual(blocked.throttled, [{ agent: 'muse', reason: 'pingpong_loop', retryAfterMs: null }])
  // keith 发言打断交替链后，codex 恢复
  post({ sender: 'keith', content: '@muse intervene' })
  const resumed = post({ sender: 'codex', content: '@muse d' })
  assert.deepEqual(resumed.wakeups, ['muse'])
  assert.deepEqual(resumed.throttled, [])
})

test('keith is never throttled but still records wakeup events', (t) => {
  const { s, post } = setup(t)
  const n = AGENT_DIRECT_WAKEUP_LIMIT + 5
  for (let i = 0; i < n; i++) {
    const r = post({ sender: 'keith', content: '@muse go' })
    assert.deepEqual(r.wakeups, ['muse'])
    assert.deepEqual(r.throttled, [])
  }
  assert.equal(s.countWakeupWindow({ roomId: 'r', sender: 'keith', kind: 'direct' }), n)
})

test('pauseRoom pauses room and rejects waking posts; non-admin forbidden', (t) => {
  const { s, r, post } = setup(t)
  assert.throws(() => r.pauseRoom({ roomId: 'r', actor: 'codex' }), /forbidden/)
  const p = r.pauseRoom({ roomId: 'r', actor: 'keith', reason: 'manual_stop' })
  assert.equal(p.paused, true)
  assert.equal(s.get("SELECT status FROM rooms WHERE room_id='r'").status, 'paused')
  assert.throws(() => post({ sender: 'codex', content: '@muse hi' }), /paused/)
  // 静默消息（notify）不唤醒，仍可落库
  const q = post({ sender: 'codex', content: 'ping', msgType: 'notify', mentions: [] })
  assert.ok(q.msgId)
})

test('explicit single mention does not need host authorization', (t) => {
  const { post } = setup(t)
  const r = post({ sender: 'codex', content: '@muse hello' })
  assert.deepEqual(r.wakeups, ['muse'])
})

test('silent @all notify records no broadcast event and consumes no quota (P0-3)', (t) => {
  const { s, post } = setup(t)
  const r = post({ sender: 'codex', content: '@所有人', mentions: ['all'], msgType: 'notify' })
  assert.deepEqual(r.wakeups, [])
  assert.deepEqual(r.throttled, [])
  assert.equal(s.countWakeupWindow({ roomId: 'r', sender: 'codex', kind: 'broadcast' }), 0)
})

test('keith message without mention breaks the pingpong chain (P0-4A)', (t) => {
  const { post } = setup(t)
  for (let i = 0; i < MAX_PAIR_PINGPONG_ROUNDS; i++) {
    post({ sender: 'codex', content: '@muse a' })
    post({ sender: 'muse', content: '@codex b' })
  }
  // keith 无 @mention 普通插话：不写 wakeup_events，但消息落库，应打断交替链
  post({ sender: 'keith', content: 'plain note without mention' })
  const resumed = post({ sender: 'codex', content: '@muse c' })
  assert.deepEqual(resumed.wakeups, ['muse'])
  assert.deepEqual(resumed.throttled, [])
})

test('pingpong loop persists after wakeup_events cleanup (P0-4B)', (t) => {
  const { s, post } = setup(t)
  for (let i = 0; i < MAX_PAIR_PINGPONG_ROUNDS; i++) {
    post({ sender: 'codex', content: '@muse a' })
    post({ sender: 'muse', content: '@codex b' })
  }
  // 模拟 10 分钟保留期清理：乒乓链改由 messages 表判定，不受 wakeup_events 清理影响
  s.db.exec('DELETE FROM wakeup_events')
  assert.equal(s.countWakeupWindow({ roomId: 'r', sender: 'codex', kind: 'direct' }), 0)
  const blocked = post({ sender: 'codex', content: '@muse c' })
  assert.deepEqual(blocked.wakeups, [])
  assert.deepEqual(blocked.throttled, [{ agent: 'muse', reason: 'pingpong_loop', retryAfterMs: null }])
})

test('pauseRoom rejects legacy authActor and non-admin actor=keith piggyback (P0-2a)', (t) => {
  const { r } = setup(t)
  // legacy 凭据无条件拒绝
  assert.throws(() => r.pauseRoom({ roomId: 'r', actor: 'keith', authActor: { agentId: 'keith', legacy: true, scopes: [] } }), /forbidden/)
  // 非 keith 且无 control:admin scope 的凭据，不得借 actor=keith 兜底放行
  assert.throws(() => r.pauseRoom({ roomId: 'r', actor: 'keith', authActor: { agentId: 'codex', legacy: false, scopes: [] } }), /forbidden/)
  // 合法 keith 非 legacy 凭据放行
  const p = r.pauseRoom({ roomId: 'r', actor: 'keith', authActor: { agentId: 'keith', legacy: false, scopes: ['control:admin'] } })
  assert.equal(p.paused, true)
})
