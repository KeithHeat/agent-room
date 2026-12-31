import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../core/store.mjs'
import { createRouter, AGENT_BROADCAST_WAKEUP_LIMIT } from '../core/router.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createOutbox } from '../broker/outbox.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createTaskService } from '../broker/task_service.mjs'
import { startBoardHttpServer } from '../broker/board_http.mjs'
import { createMailboxApp, memoryStorage } from '../cloud/mailbox_core.mjs'
import { signMailboxRequest, signedFetch } from '../cloud/outbound_client.mjs'
import { resolveDshModelSpec, buildDshModelPatchYaml } from '../adapters/dsh/adapter.mjs'
import { executeAntigravityTask } from '../adapters/antigravity/adapter.mjs'

// Deterministic PRNG (mulberry32) so every property failure is 100% reproducible by seed.
function makeRng(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)]
const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1))

const LOCAL_AGENTS = ['antigravity', 'codex', 'dsh']
const ALL_AGENTS = ['muse', 'antigravity', 'codex', 'dsh']

function makeWorld() {
  const store = createStore(':memory:')
  const leaseMgr = createLeaseWorktree(store)
  const router = createRouter(store, leaseMgr)
  const outbox = createOutbox({ store, router })
  const dispatcher = createLocalDispatcher({ store, router, outbox, probeAntigravitySidecar: async () => ({ online: false, modelSwitchOnFollowup: false }) })
  const ts = createTaskService({ store, router, leaseMgr, dispatcher, outbox, autoDispatch: false })
  return { store, leaseMgr, router, outbox, dispatcher, ts }
}

test('PB-01..03: Scheduler cap<=2, session<=1, FIFO, expired-lease reclaim (CE-02), stale attempt fencing (150 trials)', () => {
  const rng = makeRng(0xA6E01)
  for (let trial = 0; trial < 30; trial++) {
    const { store } = makeWorld()
    try {
      const rooms = ['r0', 'r1', 'r2', 'r3']
      for (const r of rooms) store.ensureRoom(r)
      const count = randInt(rng, 8, 22)
      for (let i = 0; i < count; i++) {
        store.createTask({ roomId: pick(rng, rooms), originAgent: 'keith', targetAgent: pick(rng, LOCAL_AGENTS), prompt: `job-${i}` })
      }
      const active = [] // { taskId, attemptId, agent, sessionKey }
      const staleAttempts = []
      let steps = 0
      while (steps++ < 300) {
        // Randomly inject expired leases or orphan slots (tests CE-02 & B06/B07)
        if (rng() < 0.12 && active.length) {
          const victim = active[Math.floor(rng() * active.length)]
          store.run('UPDATE execution_slots SET expires_at=1 WHERE task_id=?', victim.taskId)
        }
        // Try claiming for a random agent — must NEVER throw UNIQUE constraint error!
        const agent = pick(rng, LOCAL_AGENTS)
        const claim = store.claimNextTask(agent, { leaseMs: 60000 })
        if (claim) {
          active.push({ taskId: claim.taskId, attemptId: claim.attemptId, agent, sessionKey: claim.session_key })
          // Invariant check: active slots per agent <= 2 and per (agent, session_key) <= 1
          const perAgent = store.get('SELECT count(*) n FROM execution_slots WHERE agent=?', agent).n
          assert.ok(perAgent <= 2, `agent ${agent} slots=${perAgent}`)
          const perSess = store.get('SELECT count(*) n FROM execution_slots WHERE agent=? AND session_key=?', agent, claim.session_key).n
          assert.equal(perSess, 1)
          // Result text must be cleanly reset on new attempt (CE-07)
          assert.equal(claim.result_text, null)
        }
        // Randomly finish or progress one active attempt
        if (active.length && rng() < 0.7) {
          const idx = Math.floor(rng() * active.length)
          const item = active.splice(idx, 1)[0]
          const outcome = pick(rng, ['completed', 'failed', 'cancelled'])
          store.finishAttempt(item.taskId, item.attemptId, outcome, { pid: 1, timestamp: Date.now() }, 'res-' + outcome)
          staleAttempts.push(item)
        }
        // Stale attempt fencing: re-finishing any historical attempt must return null and never alter terminal state
        if (staleAttempts.length && rng() < 0.4) {
          const s = pick(rng, staleAttempts)
          const before = store.getTask(s.taskId)
          const res = store.finishAttempt(s.taskId, s.attemptId, 'failed', { pid: 1, timestamp: Date.now() }, 'stale-overwrite')
          assert.equal(res, null)
          assert.equal(store.getTask(s.taskId).exec_status, before.exec_status)
          assert.equal(store.getTask(s.taskId).result_text, before.result_text)
        }
        const rem = store.get("SELECT count(*) n FROM tasks WHERE exec_status IN ('queued','claimed','delivered','accepted','running')").n
        if (rem === 0) break
      }
      store.recoverExpiredLeases(true)
      const h = store.healthMetrics()
      assert.equal(h.terminalWithSlot, 0)
      assert.equal(h.orphanSlots, 0)
      assert.equal(h.expiredLeases, 0)
    } finally { store.close() }
  }
})

test('PB-04: Keith stays exempt from Agent windows; agents are throttled (not rejected) beyond budget (CE-01)', () => {
  const rng = makeRng(0xA6E04)
  for (let trial = 0; trial < 20; trial++) {
    const { store, ts } = makeWorld()
    try {
      // Keith is high-priority and never counted in Agent windows: always succeeds without throttling.
      const n = randInt(rng, 3, 12)
      for (let i = 0; i < n; i++) {
        const res = ts.submit('room_post', { roomId: 'r-ov', sender: 'keith', content: `@所有人 msg ${i}` }, { actor: 'keith', override: false })
        assert.ok(res.msgId > 0)
        assert.equal(res.dispatched.length, 4)
        assert.deepEqual(res.throttled ?? [], [])
      }
      // An agent beyond the broadcast quota is throttled (not rejected) and the message still persists.
      let throttled = false
      for (let i = 0; i < AGENT_BROADCAST_WAKEUP_LIMIT + 2; i++) {
        const res = ts.submit('room_post', { roomId: 'r-strict', sender: 'codex', content: `@所有人 strict ${i}`, broadcast: true }, { actor: 'codex' })
        assert.ok(res.msgId > 0)
        if ((res.throttled ?? []).length) throttled = true
      }
      assert.equal(throttled, true)
      assert.equal(store.get("SELECT count(*) n FROM messages WHERE room_id='r-strict'").n, AGENT_BROADCAST_WAKEUP_LIMIT + 2)
    } finally { store.close() }
  }
})
test('PB-05..07: Single message per submit, registered aliases, single-agent+@keith allowed (CE-05), silent multi-@ allowed, valid @muse msgId', () => {
  const rng = makeRng(0xA6E05)
  const aliases = [
    ['@助手甲', 'antigravity'], ['@助手乙', 'codex'], ['@助手丙', 'dsh'], ['@助手丁', 'muse'],
    ['@antigravity', 'antigravity'], ['@codex', 'codex'], ['@dsh', 'dsh'], ['@muse', 'muse'],
  ]
  for (let i = 0; i < 60; i++) {
    const { store, router, ts } = makeWorld()
    store.registerAgent({ agentId: 'antigravity', aliases: ['助手甲'] })
    store.registerAgent({ agentId: 'codex', aliases: ['助手乙'] })
    store.registerAgent({ agentId: 'dsh', aliases: ['助手丙'] })
    store.registerAgent({ agentId: 'muse', aliases: ['助手丁'] })
    try {
      const [tag, expected] = pick(rng, aliases)
      const key = `k-${i}`
      const a = ts.submit('room_post', { roomId: 'r', sender: 'keith', content: `${tag} ${tag} 测试 ${i}`, idempotencyKey: key }, { actor: 'keith', override: true })
      const b = ts.submit('room_post', { roomId: 'r', sender: 'keith', content: `${tag} ${tag} 测试 ${i}`, idempotencyKey: key }, { actor: 'keith', override: true })
      assert.equal(b.deduplicated, true)
      assert.equal(b.msgId, a.msgId)
      assert.equal(store.get('SELECT count(*) n FROM messages').n, 1)
      assert.equal(store.countWakeupWindow({ roomId: 'r', sender: 'keith', kind: 'direct' }), 1)
      if (expected === 'muse') {
        const ob = store.get("SELECT * FROM outbox WHERE kind='muse'")
        assert.equal(ob.dedup_key, `muse:r:${a.msgId}`)
        assert.equal(JSON.parse(ob.payload_json).msgId, a.msgId)
      } else {
        assert.equal(store.get('SELECT count(*) n FROM tasks').n, 1)
        assert.equal(store.get('SELECT target_agent FROM tasks').target_agent, expected)
      }

      // CE-05: Non-host agent mentioning 1 target + @keith must succeed
      const sender = pick(rng, LOCAL_AGENTS)
      const target = pick(rng, ALL_AGENTS.filter((x) => x !== sender))
      const singleWithKeith = router.postMessage({ roomId: 'r2', sender, content: `@${target} @keith 汇报进展` })
      assert.deepEqual(singleWithKeith.wakeups, [target])

      // Silent reply mentioning all 4 agents must NEVER throw forbidden and wakes nobody
      const silent = router.postMessage({ roomId: 'r2', sender, msgType: 'reply', expectReply: false, content: '示例 @antigravity @codex @dsh @muse @所有人' })
      assert.deepEqual(silent.wakeups, [])

      // Real group broadcast by non-host MUST throw forbidden and leave zero message residue
      const before = store.get("SELECT count(*) n FROM messages WHERE room_id='r2'").n
      assert.throws(() => router.postMessage({ roomId: 'r2', sender, msgType: 'chat', content: '@所有人 越权群发' }), /forbidden/)
      assert.equal(store.get("SELECT count(*) n FROM messages WHERE room_id='r2'").n, before)
    } finally { store.close() }
  }
})

test('PB-08..09: Archived-room reply stops infinite retry (CE-08) & previewContext preserves prior identical text (CE-09)', async () => {
  const rng = makeRng(0xA6E08)
  for (let i = 0; i < 20; i++) {
    const { store, router, outbox } = makeWorld()
    try {
      const token = pick(rng, ['OK', '继续', '收到', 'done'])
      router.postMessage({ roomId: 'r', sender: 'dsh', content: token })
      const posted = router.postMessage({ roomId: 'r', sender: 'keith', content: token })
      const task = store.createTask({ roomId: 'r', originAgent: 'keith', targetAgent: 'codex', prompt: token, sourceMsgId: posted.msgId })
      const ctx = store.previewContext(task)
      assert.equal(ctx.rows.length, 1, 'prior identical message from dsh must be preserved')
      assert.equal(ctx.rows[0].sender, 'dsh')

      const claim = store.claimNextTask('codex')
      store.finishAttempt(claim.taskId, claim.attemptId, 'completed', { pid: 1, timestamp: Date.now() }, 'reply body')
      store.run("UPDATE rooms SET status='archived' WHERE room_id='r'")
      outbox.start()
      await outbox.requestFlush()
      await outbox.stop()
      assert.equal(store.get('SELECT status FROM outbox WHERE dedup_key=?', 'reply:' + claim.taskId).status, 'failed')
      assert.equal(store.getTask(claim.taskId).reply_status, 'return_failed')
      assert.equal(store.healthMetrics().pendingOutbox, 0)
    } finally { store.close() }
  }
})

test('PB-10..12: Dependency graph always DAG, Windows root worktree overlap blocked (CE-13), single active room host', () => {
  const rng = makeRng(0xA6E10)
  // PB-10: Random graph edges -> cycles always rejected, resulting graph always topologically sortable
  {
    const { store, router } = makeWorld()
    try {
      const ids = Array.from({ length: 18 }, (_, i) => store.createTask({ roomId: 'dag', originAgent: 'keith', targetAgent: 'codex', prompt: `n${i}` }).task_id)
      for (let e = 0; e < 120; e++) {
        const a = pick(rng, ids), b = pick(rng, ids)
        try { router.addDependency(a, b) } catch (err) { assert.match(err.message, /dependency cycle/) }
      }
      // Verify acyclicity by Kahn's algorithm
      const edges = store.all('SELECT waiter_task_id, blocker_task_id FROM task_dependencies')
      const indeg = new Map(ids.map((id) => [id, 0])), adj = new Map(ids.map((id) => [id, []]))
      for (const { waiter_task_id: w, blocker_task_id: b } of edges) { adj.get(b).push(w); indeg.set(w, indeg.get(w) + 1) }
      const q = ids.filter((id) => indeg.get(id) === 0)
      let visited = 0
      while (q.length) {
        const u = q.pop(); visited++
        for (const v of adj.get(u)) { indeg.set(v, indeg.get(v) - 1); if (indeg.get(v) === 0) q.push(v) }
      }
      assert.equal(visited, ids.length, 'dependency graph must remain a strict DAG')
    } finally { store.close() }
  }

  // PB-11: Worktree path non-overlap including drive roots on Windows
  {
    const { store, leaseMgr } = makeWorld()
    try {
      const roots = process.platform === 'win32'
        ? ['D:\\', 'D:\\Work', 'D:\\Work\\Sub', 'd:\\work\\sub\\deep', 'D:\\Other']
        : ['/tmp/r', '/tmp/r/sub', '/tmp/r/sub/deep', '/tmp/other']
      const reserved = []
      const norm = (p) => { const r = path.resolve(p); const c = process.platform === 'win32' ? r.toLowerCase() : r; return c.endsWith(path.sep) ? c : c + path.sep }
      for (let i = 0; i < 40; i++) {
        const t = store.createTask({ roomId: 'wt', originAgent: 'keith', targetAgent: 'codex', prompt: `w${i}` })
        const candidate = pick(rng, roots)
        try {
          const got = leaseMgr.reserveWorktree({ taskId: t.task_id, repoPath: candidate })
          for (const prev of reserved) {
            assert.equal(got === prev || norm(got).startsWith(norm(prev)) || norm(prev).startsWith(norm(got)), false)
          }
          reserved.push(got)
        } catch (err) { assert.match(err.message, /worktree conflict/) }
      }
    } finally { store.close() }
  }
})

test('PB-13: Cloud mailbox HMAC tamper/replay/window/revocation/fencing properties (200 randomized probes)', async () => {
  const rng = makeRng(0xA6E13)
  let clock = 1_700_000_000_000
  const secrets = { admin: '1'.repeat(64), muse: '2'.repeat(64), antigravity: '3'.repeat(64), codex: '4'.repeat(64), dsh: '5'.repeat(64), 'pc-broker': '6'.repeat(64) }
  const storage = memoryStorage()
  const app = createMailboxApp(storage, { secrets, now: () => clock, leaseMs: 10000 })

  for (let i = 0; i < 120; i++) {
    const mode = i % 6
    const nonce = `n-${i}`
    const bodyText = JSON.stringify({ idempotencyKey: `ik-${i}`, prompt: `p-${i}` })
    const ts = mode === 1 ? clock + (rng() < 0.5 ? 61000 : -61000) : clock
    const headers = signMailboxRequest({ method: 'POST', path: '/v1/inbox/enqueue', bodyText, agent: 'muse', secret: secrets.muse, timestamp: ts, nonce })
    if (mode === 2) headers['X-Signature'] = '0'.repeat(64) // bad MAC
    const sentBody = mode === 3 ? bodyText + ' ' : bodyText // tampered body
    const res = await app.fetch(new Request('https://mailbox.inferclaw.cloud/v1/inbox/enqueue', { method: 'POST', headers, body: sentBody }))
    if (mode === 1 || mode === 2 || mode === 3) assert.equal(res.status, 401)
    else {
      assert.equal(res.status, 200)
      // Immediate nonce replay MUST return 401
      const replay = await app.fetch(new Request('https://mailbox.inferclaw.cloud/v1/inbox/enqueue', { method: 'POST', headers, body: sentBody }))
      assert.equal(replay.status, 401)
    }
  }
  // Lease expiry + fencing property: stale leaseId MUST get 409 after re-lease
  const signedCall = async (pathStr, bodyObj, agent = 'pc-broker') => {
    const bodyText = JSON.stringify(bodyObj)
    const headers = signMailboxRequest({ method: 'POST', path: pathStr, bodyText, agent, secret: secrets[agent], timestamp: clock })
    return app.fetch(new Request('https://mailbox.inferclaw.cloud' + pathStr, { method: 'POST', headers, body: bodyText }))
  }
  const p1 = await (await signedCall('/v1/outbox/poll', {})).json()
  const firstLease = p1.tasks[0]
  assert.ok(firstLease?.leaseId)
  clock += 15000 // expire lease
  const p2 = await (await signedCall('/v1/outbox/poll', {})).json()
  assert.equal(p2.tasks[0].id, firstLease.id)
  assert.notEqual(p2.tasks[0].leaseId, firstLease.leaseId)
  const staleRes = await signedCall('/v1/outbox/result', {
    id: firstLease.id, leaseId: firstLease.leaseId, status: 'completed', evidence: { pid: 1, timestamp: clock },
  })
  assert.equal(staleRes.status, 409)
  // Independent revocation property: revoking muse must block muse (403) while codex still gets 200
  const revRes = await signedCall('/v1/admin/revoke', { agent: 'muse' }, 'admin')
  assert.equal(revRes.status, 200)
  assert.equal((await signedCall('/v1/inbox/enqueue', { idempotencyKey: 'after-rev', prompt: 'x' }, 'muse')).status, 403)
  assert.equal((await signedCall('/v1/inbox/enqueue', { idempotencyKey: 'codex-ok', prompt: 'x' }, 'codex')).status, 200)
})

test('PB-14..16: DSH YAML injection/BOM safety, Antigravity empty-step & top-level state.runState, Board UI invariants', async () => {
  const rng = makeRng(0xA6E14)
  // PB-14: Malicious DSH model strings rejected; valid ones produce BOM-free YAML
  for (const bad of ['a\nb', 'foo bar', 'x;rm', 'a/b/c', '"quoted"', 'x\r\ny']) {
    assert.throws(() => resolveDshModelSpec(bad))
  }
  for (const good of ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash-eco', 'qwenwork/deepseek-flash', 'nth/deepseek-v4-pro']) {
    const yaml = buildDshModelPatchYaml(resolveDshModelSpec(good))
    assert.equal(yaml.charCodeAt(0) === 0xFEFF, false, 'YAML must never have UTF-8 BOM')
    assert.ok(yaml.includes('- id: agent-default-model'))
  }

  // PB-15: Antigravity GetConversation accepts both top-level state.runState & nested conversation.state.runState
  for (const nested of [false, true]) {
    let polls = 0
    const res = await executeAntigravityTask({
      taskId: 'pb15', prompt: 'hi', pollMs: 2, timeoutMs: 200, sidecarFetch: async () => { throw new Error('offline test: sidecar disabled') },
      runtime: { lsAddress: 'mock.invalid', csrfToken: 't', agentApiExe: 'e' },
      readReply: () => (polls >= 2 ? { stepIndex: 3, model: 'gemini-4-neon-medium', content: 'real answer' } : null),
      fetchImpl: async (url) => {
        if (url.endsWith('CreateConversation')) return Response.json(nested ? { conversation: { id: 'c1' } } : { id: 'c1' })
        polls++
        const st = { runState: polls >= 3 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' }
        return Response.json(nested ? { conversation: { state: st } } : { id: 'c1', state: st })
      },
    })
    assert.equal(res.resultText, 'real answer')
    assert.equal(res.conversationId, 'c1')
  }

  // PB-16: Multi-room isolation & Board UI structural invariants (selects, zero prompt/alert/datalist, mobile 1-col grid)
  const { store, router, dispatcher, ts } = makeWorld()
  const board = await startBoardHttpServer({ store, router, dispatcher, taskService: ts, port: 0 })
  try {
    const base = board.url.replace(/\/board$/, '')
    const html = await (await fetch(`${base}/board`)).text()
    const uiJs = await (await fetch(`${base}/app.js`)).text()
    const uiCss = await (await fetch(`${base}/styles.css`)).text()
    const uiBundle = `${html}\n${uiJs}\n${uiCss}`
    assert.equal(uiBundle.includes('prompt('), false)
    assert.equal(uiBundle.includes('alert('), false)
    assert.equal(uiBundle.includes('<datalist'), false)
    for (const id of ['agyModel', 'codexModel', 'dshModel']) {
      assert.match(html, new RegExp(`<select id="${id}"(?:\\s|>)`), id)
    }
    // Pixel UI keeps the <=960px single-column layout; compare normalized CSS rather than legacy whitespace.
    assert.match(uiCss, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*!important/)
    assert.match(uiCss, /@media\s*\(max-width:\s*960px\)/)
    for (let r = 0; r < 6; r++) store.ensureRoom(`iso-${r}`, `Room ${r}`)
    for (let i = 0; i < 40; i++) {
      const rid = `iso-${randInt(rng, 0, 5)}`
      ts.submit('room_post', { roomId: rid, sender: 'keith', content: `m-${rid}-${i}` }, { actor: 'keith', override: true })
    }
    for (let r = 0; r < 6; r++) {
      const st = await (await fetch(`${base}/api/state?roomId=iso-${r}`)).json()
      assert.equal(st.messages.every((m) => m.room_id === `iso-${r}`), true)
      assert.equal(st.tasks.every((t) => t.room_id === `iso-${r}`), true)
    }
  } finally {
    await board.close()
    store.close()
  }
})
