import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createControlService } from '../broker/control_service.mjs'
import { createLocalDispatcher } from '../broker/dispatcher.mjs'
import { createDiagnosticLogger } from '../core/diagnostic_log.mjs'

function tmpDir(t, prefix = 'p1c-session-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('P1C-01 STOP_UNCONFIRMED_ISOLATED preserves binding, bumps version, blocks isolated room but drains unrelated rooms', (t) => {
  const store = createStore(':memory:', { stopUnconfirmedTtlMs: 0 })
  t.after(() => store.close())
  store.ensureRoom('r-bad', 'Bad')
  store.ensureRoom('r-good', 'Good')
  store.saveBinding('r-bad', 'antigravity', 'agy-old-1', { model: 'flash_lite' })
  const before = store.getBinding('r-bad', 'antigravity')
  assert.equal(before.binding_version, 1)

  const t1 = store.createTask({ roomId: 'r-bad', originAgent: 'keith', targetAgent: 'antigravity', prompt: 'first' })
  const t2 = store.createTask({ roomId: 'r-bad', originAgent: 'keith', targetAgent: 'antigravity', prompt: 'second' })
  const tOther = store.createTask({ roomId: 'r-good', originAgent: 'keith', targetAgent: 'antigravity', prompt: 'other room' })

  const c1 = store.claimNextTask('antigravity')
  assert.equal(c1.taskId, t1.task_id)
  assert.equal(store.getBinding('r-bad', 'antigravity').session_state, 'running')
  store.finishAttempt(t1.task_id, c1.attemptId, 'unknown', { pid: 1, timestamp: Date.now() }, null, { code: 'STOP_UNCONFIRMED', message: 'unconfirmed stop' })

  assert.equal(store.reconcileStopUnconfirmed(0), 1)
  assert.equal(store.getTask(t1.task_id).last_error_code, 'STOP_UNCONFIRMED_ISOLATED')
  const after = store.getBinding('r-bad', 'antigravity')
  assert.equal(after.native_session_id, 'agy-old-1', 'binding must NOT be deleted')
  assert.equal(after.session_state, 'isolated')
  assert.equal(after.isolated_reason, 'STOP_UNCONFIRMED_ISOLATED')
  assert.ok(after.isolated_at > 0)
  assert.equal(after.binding_version, 2)
  assert.equal(store.get('SELECT count(*) AS n FROM execution_slots').n, 0, 'slot is released')

  // Unrelated room still drains, while r-bad stays paused in isolated state
  const cOther = store.claimNextTask('antigravity')
  assert.equal(cOther.taskId, tOther.task_id)
  store.finishAttempt(tOther.task_id, cOther.attemptId, 'completed', { pid: 1, timestamp: Date.now() }, 'ok')
  assert.equal(store.claimNextTask('antigravity'), null, 'queued task in isolated room is not auto-claimed')
  assert.equal(store.getTask(t2.task_id).exec_status, 'queued')
})

test('P1C-02 recover_session supports manual recovery, version conflict guard, and three-gate auto recovery', async (t) => {
  const dir = tmpDir(t)
  const diagFile = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file: diagFile })
  const store = createStore(':memory:')
  t.after(() => store.close())
  store.ensureRoom('r1', 'R1')
  store.saveBinding('r1', 'codex', 'codex-sid-1', { model: 'gpt-6.3-astra' })
  store.isolateSessionBinding('r1', 'codex', 'codex-sid-1', { reason: 'STOP_UNCONFIRMED_ISOLATED' })
  const iso = store.getBinding('r1', 'codex')
  assert.equal(iso.session_state, 'isolated')
  assert.equal(iso.binding_version, 2)

  // Control service WITHOUT trusted adapter verifier must reject all auto recovery attempts
  const ctrlUntrusted = createControlService({ store, diagLog, fetchDshModels: () => [] })
  const callUntrusted = (payload) => ctrlUntrusted.executeControl({ owner: 'keith', payload: { kind: 'control', roomId: 'r1', agent: 'codex', ...payload } })

  // Missing expectedVersion -> 400 MISSING_EXPECTED_VERSION (both manual and auto; both layers)
  const missingManual = await callUntrusted({ action: 'recover_session', mode: 'manual' })
  assert.equal(missingManual.result.ok, false)
  assert.equal(missingManual.result.status, 400)
  assert.equal(missingManual.result.code, 'MISSING_EXPECTED_VERSION')
  assert.equal(store.recoverSessionBinding('r1', 'codex', { mode: 'manual' }).code, 'MISSING_EXPECTED_VERSION')
  assert.equal(store.recoverSessionBinding('r1', 'codex', { mode: 'auto', evidence: { authenticated: true, sameNativeSessionId: true, terminalConfirmed: true, nativeSessionId: 'codex-sid-1' } }).code, 'MISSING_EXPECTED_VERSION')

  // Unknown mode (typo) -> 400 INVALID_RECOVERY_MODE in both control_service and store
  const typoCtrl = await callUntrusted({ action: 'recover_session', expectedVersion: 2, mode: 'typo' })
  assert.equal(typoCtrl.result.ok, false)
  assert.equal(typoCtrl.result.status, 400)
  assert.equal(typoCtrl.result.code, 'INVALID_RECOVERY_MODE')
  assert.equal(store.recoverSessionBinding('r1', 'codex', { expectedVersion: 2, mode: 'typo' }).code, 'INVALID_RECOVERY_MODE')

  // Untrusted caller self-asserted auto evidence without adapter verifier -> 409 SESSION_RECOVERY_DENIED
  const selfAssertedAuto = await callUntrusted({
    action: 'recover_session', expectedVersion: 2, mode: 'auto',
    evidence: { authenticated: true, sameNativeSessionId: true, terminalConfirmed: true, nativeSessionId: 'codex-sid-1' },
  })
  assert.equal(selfAssertedAuto.result.ok, false)
  assert.equal(selfAssertedAuto.result.status, 409)
  assert.equal(selfAssertedAuto.result.code, 'SESSION_RECOVERY_DENIED')

  // Verify failed attempts never mutated state or version
  assert.equal(store.getBinding('r1', 'codex').session_state, 'isolated')
  assert.equal(store.getBinding('r1', 'codex').binding_version, 2)

  // Control service WITH trusted adapter verifier
  let nextAdapterEvidence = null
  const ctrl = createControlService({
    store, diagLog, fetchDshModels: () => [],
    verifyAutoRecovery: async () => nextAdapterEvidence,
  })
  const call = (payload) => ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', roomId: 'r1', agent: 'codex', ...payload } })

  // Wrong expectedVersion -> 409 BINDING_VERSION_CONFLICT
  const conflict = await call({ action: 'recover_session', expectedVersion: 99, mode: 'manual' })
  assert.equal(conflict.result.ok, false)
  assert.equal(conflict.result.status, 409)
  assert.equal(conflict.result.code, 'BINDING_VERSION_CONFLICT')

  // Auto recovery fails on missing nativeSessionId, single idle check, unauthenticated, unconfirmed writes, wrong version, or changed nativeSessionId
  for (const badEvidence of [
    { terminalConfirmed: true, authenticated: true, sameNativeSessionId: true },
    { consecutiveIdleChecks: 1, activeRuns: 0, authenticated: true, sameNativeSessionId: true, nativeSessionId: 'codex-sid-1' },
    { consecutiveIdleChecks: 2, activeRuns: 0, authenticated: false, sameNativeSessionId: true, nativeSessionId: 'codex-sid-1' },
    { consecutiveIdleChecks: 2, activeRuns: 0, authenticated: true, sameNativeSessionId: true, nativeSessionId: 'codex-sid-1', hasUnconfirmedWrites: true },
    { terminalConfirmed: true, authenticated: true, sameNativeSessionId: true, nativeSessionId: 'different-sid' },
    { terminalConfirmed: true, authenticated: true, sameNativeSessionId: true, nativeSessionId: 'codex-sid-1', bindingVersion: 99 },
  ]) {
    nextAdapterEvidence = badEvidence
    const denied = await call({ action: 'recover_session', expectedVersion: 2, mode: 'auto' })
    assert.equal(denied.result.ok, false)
    assert.equal(denied.result.status, 409)
    assert.equal(denied.result.code, 'SESSION_RECOVERY_DENIED')
    assert.equal(store.getBinding('r1', 'codex').session_state, 'isolated')
    assert.equal(store.getBinding('r1', 'codex').binding_version, 2)
  }

  // Valid three-gate trusted adapter auto recovery succeeds and bumps bindingVersion
  nextAdapterEvidence = {
    consecutiveIdleChecks: 2, activeRuns: 0, authenticated: true, sameNativeSessionId: true,
    nativeSessionId: 'codex-sid-1', bindingVersion: 2, hasUnconfirmedWrites: false,
  }
  const autoOk = await call({ action: 'recover_session', expectedVersion: 2, mode: 'auto' })
  assert.equal(autoOk.result.ok, true)
  assert.equal(autoOk.result.recovered, true)
  assert.equal(autoOk.result.previousState, 'isolated')
  assert.equal(autoOk.result.sessionState, 'idle')
  assert.equal(autoOk.result.bindingVersion, 3)

  // Manual recovery on isolated binding also works and writes session.state_changed diag
  store.isolateSessionBinding('r1', 'codex', 'codex-sid-1', { reason: 'DSH_DESKTOP_UNKNOWN_ISOLATED' })
  const manualOk = await call({ action: 'recover_session', expectedVersion: 4, mode: 'manual' })
  assert.equal(manualOk.result.ok, true)
  assert.equal(manualOk.result.bindingVersion, 5)
  const diagEntries = fs.readFileSync(diagFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(diagEntries.some((e) => e.event === 'session.state_changed' && e.reason === 'manual_recovered'))
})

test('P1C-03 stale late callback with older binding_version never overwrites a newer binding', async (t) => {
  const dir = tmpDir(t)
  const diagFile = path.join(dir, 'diag.jsonl')
  const diagLog = createDiagnosticLogger({ file: diagFile })
  const store = createStore(':memory:')
  t.after(() => store.close())
  store.ensureRoom('r-race', 'Race')
  store.saveBinding('r-race', 'codex', 'old-sid', { model: 'gpt-6.3-astra' })
  const router = createRouter(store)

  let releaseAdapter
  const gate = new Promise((resolve) => { releaseAdapter = resolve })
  const dispatcher = createLocalDispatcher({
    store, router, diagLog, schedulerOptions: { scanMs: 20 },
    adapters: {
      codex: async () => {
        await gate
        return { sessionId: 'old-sid-late', model: 'gpt-6.3-astra', resultText: 'late done', evidence: { pid: 1, timestamp: Date.now() } }
      },
    },
  })
  dispatcher.scheduler.start()
  t.after(() => dispatcher.scheduler.stop())

  const task = store.createTask({ roomId: 'r-race', originAgent: 'keith', targetAgent: 'codex', prompt: 'slow turn' })
  const runPromise = dispatcher.runTaskAsync(task.task_id)
  await new Promise((r) => setTimeout(r, 40))

  // While the slow task is running, simulate user explicitly creating a newer binding (version bumps)
  store.resetSessionBinding('r-race', 'codex', { model: 'gpt-6.3-astra' })
  store.saveBinding('r-race', 'codex', 'brand-new-sid', { model: 'gpt-6.3-astra' })
  const newer = store.getBinding('r-race', 'codex')
  assert.equal(newer.native_session_id, 'brand-new-sid')

  releaseAdapter()
  const settled = await runPromise
  assert.equal(settled.exec_status, 'completed')
  assert.equal(store.getBinding('r-race', 'codex').native_session_id, 'brand-new-sid', 'late callback must not overwrite newer binding')
  const diagEntries = fs.readFileSync(diagFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(diagEntries.some((e) => e.event === 'session.stale_callback_ignored' && e.code === 'BINDING_VERSION_CONFLICT'))
})

test('P1C-04 legacy broker.db migration preserves active/cancelling/unknown states, creates wakeup_events, and supports backup rollback', (t) => {
  const dir = tmpDir(t)
  const dbPath = path.join(dir, 'legacy-broker.db')
  const backupPath = path.join(dir, 'legacy-broker.db.bak')

  // Build a legacy DB without session_state/binding_version/wakeup_events
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE rooms(room_id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',host_agent TEXT NOT NULL DEFAULT 'muse',host_lease_until INTEGER NOT NULL DEFAULT 0,round_count INTEGER NOT NULL DEFAULT 0,wakeup_count INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
    CREATE TABLE topic_bindings(room_id TEXT NOT NULL,agent TEXT NOT NULL,native_session_id TEXT NOT NULL,model TEXT,workspace_cwd TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(room_id,agent));
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY,parent_task_id TEXT,root_task_id TEXT NOT NULL,room_id TEXT NOT NULL,origin_agent TEXT NOT NULL,target_agent TEXT NOT NULL,target_session_id TEXT,model TEXT,mode TEXT NOT NULL DEFAULT 'queue',depth INTEGER NOT NULL DEFAULT 0,hop_count INTEGER NOT NULL DEFAULT 0,followup_count INTEGER NOT NULL DEFAULT 0,exec_status TEXT NOT NULL DEFAULT 'queued',reply_status TEXT NOT NULL DEFAULT 'none',idempotency_key TEXT UNIQUE,prompt TEXT NOT NULL,result_text TEXT,worktree_path TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    INSERT INTO rooms(room_id,title,created_at) VALUES ('r-run','R',100),('r-can','C',100),('r-unk','U',100),('r-idle','I',100);
    INSERT INTO topic_bindings VALUES
      ('r-run','codex','sid-run','m',NULL,100),
      ('r-can','antigravity','sid-can','m',NULL,100),
      ('r-unk','dsh','sid-unk','m',NULL,100),
      ('r-idle','codex','sid-idle','m',NULL,100);
    INSERT INTO tasks(task_id,root_task_id,room_id,origin_agent,target_agent,exec_status,prompt,created_at,updated_at) VALUES
      ('t-run','t-run','r-run','keith','codex','running','p',100,100),
      ('t-can','t-can','r-can','keith','antigravity','cancel_requested','p',100,100),
      ('t-unk','t-unk','r-unk','keith','dsh','unknown','p',100,100);
  `)
  legacy.close()
  fs.copyFileSync(dbPath, backupPath)

  // Upgrade via createStore
  const upgraded = createStore(dbPath)
  assert.equal(upgraded.getBinding('r-run', 'codex').session_state, 'running', 'active running session must not be misclassified as idle')
  assert.equal(upgraded.getBinding('r-can', 'antigravity').session_state, 'cancelling')
  assert.equal(upgraded.getBinding('r-unk', 'dsh').session_state, 'isolated')
  assert.equal(upgraded.getBinding('r-unk', 'dsh').isolated_reason, 'LEGACY_UNKNOWN_MIGRATED')
  assert.equal(upgraded.getBinding('r-idle', 'codex').session_state, 'idle')
  assert.equal(upgraded.getBinding('r-idle', 'codex').binding_version, 1)
  // Verify wakeup_events table is created by Phase 1-C migration
  assert.ok(upgraded.get("SELECT name FROM sqlite_master WHERE type='table' AND name='wakeup_events'"))
  upgraded.close()

  // Verify rollback from backup restores exact pre-migration schema
  fs.copyFileSync(backupPath, dbPath)
  const restored = new DatabaseSync(dbPath, { readOnly: true })
  const cols = restored.prepare('PRAGMA table_info(topic_bindings)').all().map((c) => c.name)
  assert.equal(cols.includes('session_state'), false)
  restored.close()
})

test('P1C-05 wakeup_events methods, binding-scoped migration, and restart regression', (t) => {
  const dir = tmpDir(t)
  const dbPath = path.join(dir, 'restart.db')

  // Seed a legacy DB with an unknown task for sid-old (on r1) and an already-replaced sid-new (on r2)
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE rooms(room_id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',host_agent TEXT NOT NULL DEFAULT 'muse',host_lease_until INTEGER NOT NULL DEFAULT 0,round_count INTEGER NOT NULL DEFAULT 0,wakeup_count INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
    CREATE TABLE topic_bindings(room_id TEXT NOT NULL,agent TEXT NOT NULL,native_session_id TEXT NOT NULL,model TEXT,workspace_cwd TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(room_id,agent));
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY,parent_task_id TEXT,root_task_id TEXT NOT NULL,room_id TEXT NOT NULL,origin_agent TEXT NOT NULL,target_agent TEXT NOT NULL,target_session_id TEXT,model TEXT,mode TEXT NOT NULL DEFAULT 'queue',depth INTEGER NOT NULL DEFAULT 0,hop_count INTEGER NOT NULL DEFAULT 0,followup_count INTEGER NOT NULL DEFAULT 0,exec_status TEXT NOT NULL DEFAULT 'queued',reply_status TEXT NOT NULL DEFAULT 'none',idempotency_key TEXT UNIQUE,prompt TEXT NOT NULL,result_text TEXT,worktree_path TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    INSERT INTO rooms(room_id,title,created_at) VALUES ('r1','R1',100),('r2','R2',100);
    INSERT INTO topic_bindings VALUES
      ('r1','codex','sid-old','m',NULL,100),
      ('r2','codex','sid-new','m',NULL,200);
    INSERT INTO tasks(task_id,root_task_id,room_id,origin_agent,target_agent,target_session_id,exec_status,prompt,created_at,updated_at) VALUES
      ('t-unk-1','t-unk-1','r1','keith','codex','sid-old','unknown','p',100,100),
      ('t-unk-2','t-unk-2','r2','keith','codex','sid-old','unknown','p',100,100);
  `)
  legacy.close()

  // First open: r1 (same sid-old) migrates to isolated; r2 (already on sid-new) stays idle
  const store1 = createStore(dbPath)
  try {
    assert.equal(store1.getBinding('r1', 'codex').session_state, 'isolated')
    assert.equal(store1.getBinding('r1', 'codex').isolated_reason, 'LEGACY_UNKNOWN_MIGRATED')
    assert.equal(store1.getBinding('r2', 'codex').session_state, 'idle', 'old unknown task for sid-old must not isolate sid-new')

    // Reset r1 and bind sid-new -> idle v3
    store1.resetSessionBinding('r1', 'codex')
    store1.saveBinding('r1', 'codex', 'sid-new')
    const beforeReopen = store1.getBinding('r1', 'codex')
    assert.equal(beforeReopen.session_state, 'idle')
    assert.equal(beforeReopen.binding_version, 3)

    // Exercise recordWakeupEvent and countWakeupWindow (including window pruning & kind filter)
    const t0 = 1_000_000
    store1.recordWakeupEvent({ roomId: 'r1', sender: 'codex', targets: ['dsh'], kind: 'direct', now: t0 - 700_000 })
    store1.recordWakeupEvent({ roomId: 'r1', sender: 'codex', targets: ['dsh'], kind: 'direct', now: t0 - 1_000 })
    store1.recordWakeupEvent({ roomId: 'r1', sender: 'codex', targets: ['dsh', 'antigravity'], kind: 'broadcast', now: t0 })
    assert.equal(store1.countWakeupWindow({ roomId: 'r1', sender: 'codex', kind: 'direct', windowMs: 600_000, now: t0 }), 1)
    assert.equal(store1.countWakeupWindow({ roomId: 'r1', sender: 'codex', windowMs: 600_000, now: t0 }), 2)
  } finally {
    store1.close()
  }

  // Reopen: one-time migration must NOT re-isolate r1 even though t-unk-1 remains in tasks
  const store2 = createStore(dbPath)
  try {
    const afterReopen = store2.getBinding('r1', 'codex')
    assert.equal(afterReopen.session_state, 'idle', 'reopened reset binding must remain idle, not regress to isolated')
    assert.equal(afterReopen.binding_version, 3)
    assert.equal(afterReopen.isolated_reason, null)
    assert.equal(afterReopen.native_session_id, 'sid-new')
    assert.equal(store2.countWakeupWindow({ roomId: 'r1', sender: 'codex', kind: 'direct', windowMs: 600_000, now: 1_000_000 }), 1)
  } finally {
    store2.close()
  }
})

test('P1C-06 countWakeupWindow is read-only and preserves other rooms/senders across mixed windowMs queries', (t) => {
  const dir = tmpDir(t)
  const store = createStore(path.join(dir, 'wakeup_window_isolation.db'))
  try {
    const t0 = 2_000_000
    const twoMinLater = t0 + 120_000
    store.recordWakeupEvent({ roomId: 'room-a', sender: 'codex', targets: ['dsh'], kind: 'direct', now: t0 })
    store.recordWakeupEvent({ roomId: 'room-b', sender: 'codex', targets: ['dsh'], kind: 'direct', now: t0 })
    store.recordWakeupEvent({ roomId: 'room-b', sender: 'dsh', targets: ['codex'], kind: 'broadcast', now: t0 })

    // Query room-b with 10m window -> 1
    assert.equal(store.countWakeupWindow({ roomId: 'room-b', sender: 'codex', kind: 'direct', windowMs: 600_000, now: twoMinLater }), 1)
    // Query room-a with shorter 1m window -> 0 (must NOT delete room-b or room-a 10m records)
    assert.equal(store.countWakeupWindow({ roomId: 'room-a', sender: 'codex', kind: 'direct', windowMs: 60_000, now: twoMinLater }), 0)
    // Re-query room-b and room-a with 10m window -> both still 1, and other sender unaffected
    assert.equal(store.countWakeupWindow({ roomId: 'room-b', sender: 'codex', kind: 'direct', windowMs: 600_000, now: twoMinLater }), 1)
    assert.equal(store.countWakeupWindow({ roomId: 'room-a', sender: 'codex', kind: 'direct', windowMs: 600_000, now: twoMinLater }), 1)
    assert.equal(store.countWakeupWindow({ roomId: 'room-b', sender: 'dsh', kind: 'broadcast', windowMs: 600_000, now: twoMinLater }), 1)
  } finally {
    store.close()
  }
})
