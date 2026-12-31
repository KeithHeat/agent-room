import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../core/store.mjs'
import { CORE_EVENTS, createEventBus } from '../core/event_bus.mjs'

function memory(t) {
  const store = createStore(':memory:')
  t.after(() => store.close())
  return store
}

test('registry resolves seeded and dynamic aliases and keeps grants server-owned', t => {
  const s = memory(t)
  assert.equal(s.listAgents().length, 4)
  s.registerAgent({ agentId: 'antigravity', aliases: ['agy-alias'] })
  s.registerAgent({ agentId: 'codex', aliases: ['cdx-alias'] })
  s.registerAgent({ agentId: 'dsh', aliases: ['dsh-alias'] })
  s.registerAgent({ agentId: 'muse', aliases: ['muse-alias'] })
  for (const [alias, id] of Object.entries({
    'agy-alias': 'antigravity', 'CDX-ALIAS': 'codex', 'dsh-alias': 'dsh', 'muse-alias': 'muse',
    所有人: 'all', ALL: 'all', keith: 'keith',
  })) assert.equal(s.resolveAgentAlias(alias), id)
  assert.equal(s.getAgent('muse').adapterType, 'cloud-mailbox')
  const agentId = 'external-1'
  s.registerAgent({ agentId, kind: 'external', adapterType: 'remote-mcp', tenantId: 'studio',
    aliases: ['访客', 'guest'], grantedCapabilities: { read: true }, now: 1 })
  assert.equal(s.resolveAgentAlias('GUEST'), agentId)
  assert.equal(s.resolveAgentAlias(agentId), agentId)
  const updated = s.registerAgent({ agentId, declaredCapabilities: { write: true } })
  assert.deepEqual(updated.grantedCapabilities, { read: true })
  s.grantAgentCapabilities(agentId, { read: false })
  const reported = s.registerAgent({ agentId, declareOnly: true, tenantId: 'other',
    grantedCapabilities: { write: true }, declaredCapabilities: { stream: true }, now: 5 })
  assert.deepEqual(reported.grantedCapabilities, { read: false })
  assert.deepEqual(reported.declaredCapabilities, { stream: true })
  assert.equal(reported.createdAt, 1)
  assert.deepEqual(s.listAgents({ tenantId: 'studio', kind: 'external' }), [reported])
  s.registerAgent({ agentId, status: 'disabled' })
  assert.equal(s.resolveAgentAlias('访客'), null)
  assert.equal(s.listAgents({ status: 'disabled' }).length, 1)
  assert.deepEqual(s.registerAgent({ agentId: 'new', declareOnly: true,
    grantedCapabilities: { write: true } }).grantedCapabilities, {})
})

test('migration preserves pre-P3 data and manual grants across repeated startup', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'p3-registry-')), 'test.db')
  const old = createStore(file)
  try {
    old.ensureRoom('r', 'existing')
    old.createTask({ roomId: 'r', targetAgent: 'dsh', originAgent: 'codex', prompt: 'keep' })
    old.saveContract({ contractId: 'c', version: 1, owner: 'codex', baseCommit: 'abcdef0' })
    old.db.exec(`DROP TABLE agents; DROP TABLE review_gates;
      ALTER TABLE tasks DROP COLUMN source_room_id;
      ALTER TABLE tasks DROP COLUMN tenant_id;
      ALTER TABLE rooms DROP COLUMN tenant_id;
      ALTER TABLE contracts DROP COLUMN tenant_id;`)
  } finally { old.close() }
  for (let i = 0; i < 2; i++) {
    const s = createStore(file)
    try {
      assert.equal(s.get("SELECT tenant_id FROM rooms WHERE room_id='r'").tenant_id, 'default')
      assert.equal(s.getContract('c').tenantId, 'default')
      const task = s.get('SELECT * FROM tasks')
      assert.equal(task.prompt, 'keep')
      assert.equal(task.source_room_id, null)
      assert.equal(task.tenant_id, 'default')
      assert.ok(s.get("SELECT 1 FROM sqlite_master WHERE name='idx_review_gates_task'"))
      assert.equal(s.listAgents().length, 4)
      if (!i) s.grantAgentCapabilities('codex', { custom: true })
      assert.deepEqual(s.getAgent('codex').grantedCapabilities, { custom: true })
    } finally { s.close() }
  }
})

test('four gates are unique per task, commit and stage, invalidation only affects old passes', t => {
  const s = memory(t)
  const base = { taskId: 'a', commitHash: 'ABCDEF0', reviewerAgent: 'dsh', status: 'passed', stage: 'self_test' }
  for (const stage of ['self_test','independent_review','integration_review','final_approval']) {
    const first = s.recordReviewGate({ ...base, stage, status: 'pending' })
    const last = s.recordReviewGate({ ...base, stage, evidence: { ok: true } })
    assert.equal(last.gateId, first.gateId)
    assert.equal(last.evidence.ok, true)
  }
  assert.throws(() => s.recordReviewGate({ ...base, stage: 'bad' }), { status: 400, code: 'INVALID_GATE_STAGE' })
  assert.throws(() => s.recordReviewGate({ ...base, commitHash: 'bad' }), { status: 400 })
  s.recordReviewGate({ ...base, taskId: 'b' })
  s.recordReviewGate({ ...base, commitHash: '1234567' })
  s.recordReviewGate({ ...base, commitHash: '3333333', status: 'changes_requested' })
  assert.equal(s.invalidateReviewGatesForNewCommit('a', '1234567'), 4)
  assert.equal(s.invalidateReviewGatesForNewCommit('a', '1234567'), 0)
  assert.equal(s.listReviewGates('a').length, 6)
  assert.ok(s.listReviewGates('a', { commitHash: 'abcdef0' }).every(g => g.status === 'invalidated'))
  assert.equal(s.listReviewGates('a', { commitHash: '1234567' })[0].status, 'passed')
  assert.equal(s.listReviewGates('b')[0].status, 'passed')
})

test('all eight event types, independent listeners, monotonic IDs and bounded replay', () => {
  const bus = createEventBus({ maxHistory: 3, now: () => 10 })
  const seen = []
  bus.subscribe(() => { throw Error('listener failure') })
  bus.subscribe(async () => { throw Error('async failure') })
  bus.subscribe(e => { e.payload.value = -1 })
  const stop = bus.subscribe(e => seen.push(e))
  assert.equal(new Set(CORE_EVENTS).size, 9)
  for (const type of CORE_EVENTS) bus.emit(type, { value: 1 })
  stop()
  assert.deepEqual(seen.map(e => e.type), CORE_EVENTS)
  assert.ok(seen.every((e, i) => e.payload.value === 1 && e.ts === 10 + i && e.eventId === i + 1))
  assert.throws(() => bus.emit('bad'), { status: 400, code: 'INVALID_EVENT_TYPE' })
  assert.equal(bus.latestEventId(), 9)
  assert.deepEqual(bus.since().map(e => e.eventId), [7,8,9])
  assert.deepEqual(bus.since('7', { limit: 1 }), [seen[7]])
  bus.emit('task.changed')
  assert.equal(seen.length, 9)
})

test('live and replay enforce identical event, room and tenant filters', () => {
  const bus = createEventBus()
  const filter = { types: ['task.changed'], roomId: 'r', tenantId: 'a' }
  const seen = []
  bus.subscribe(e => seen.push(e), filter)
  bus.emit('task.changed', { roomId: 'r', tenantId: 'a' }, { tenantId: 'b' })
  bus.emit('task.changed', { roomId: 'other', tenantId: 'a' })
  bus.emit('claim.changed', { roomId: 'r', tenantId: 'a' })
  bus.emit('task.changed', {}, { roomId: 'r', tenantId: 'a' })
  assert.deepEqual(seen.map(e => e.eventId), [4])
  assert.deepEqual(bus.since(0, filter), seen)
  assert.deepEqual(bus.since(4, filter), [])
})
