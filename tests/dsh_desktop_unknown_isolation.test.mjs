import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createStore } from '../core/store.mjs'

function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-desktop-unknown-'))
  const dbPath = path.join(dir, 'broker.db')
  const store = createStore(dbPath, options)
  const roomId = options.roomId ?? 'r-main'
  store.ensureRoom(roomId, 'Desktop unknown isolation')
  return { dir, dbPath, store, roomId }
}

function bind(store, roomId, nativeId, updatedAt = Date.now()) {
  store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?)',
    roomId, 'dsh', nativeId, 'test/model', null, updatedAt)
}

function enqueue(store, roomId, prompt) {
  return store.createTask({ roomId, originAgent: 'keith', targetAgent: 'dsh', prompt })
}

function markDesktop(store, taskId, attemptId) {
  store.setTaskExecutor(taskId, attemptId, {
    kind: 'dsh-desktop', fingerprint: 'test-fingerprint',
    request: { taskId, model: 'test/model', prompt: '@dsh', cwd: 'C:\\test', timeoutMs: 1000 },
  })
}

function finishUnknown(store, taskId, attemptId, message = 'DSH desktop produced no final assistant message') {
  return store.finishAttempt(taskId, attemptId, 'unknown',
    { pid: process.pid, raw_event_id: 'desktop-unknown:' + taskId, timestamp: Date.now() }, null,
    { code: 'DSH_DESKTOP_UNKNOWN', message })
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(5)
  }
  throw new Error('waitUntil timed out after ' + timeoutMs + 'ms')
}

test('desktop unknown TTL is anchored at first observation across restart and retry, then isolates only the old native task', async () => {
  const ttlMs = 500
  const { store, roomId } = fixture({ desktopUnknownTtlMs: ttlMs, roomId: 'r-anchor' })
  try {
    bind(store, roomId, 'native-old')
    const first = enqueue(store, roomId, '@dsh first')
    const second = enqueue(store, roomId, '@dsh second')
    const firstClaim = store.claimNextTask('dsh')
    assert.equal(firstClaim.taskId, first.task_id)
    markDesktop(store, first.task_id, firstClaim.attemptId)
    const observed = finishUnknown(store, first.task_id, firstClaim.attemptId)
    const anchor = observed.unknown_since
    assert.ok(anchor >= firstClaim.updated_at && anchor <= observed.finished_at, 'first unknown observation is recorded')
    assert.equal(observed.exec_status, 'unknown')
    assert.equal(observed.recovery_needed, 0)
    assert.equal(observed.last_error_code, 'DSH_DESKTOP_UNKNOWN')

    // A fresh terminal unknown is recoverable evidence, not immediately aged out.
    assert.equal(store.reconcileStopUnconfirmed(), 0)
    assert.equal(store.getTask(first.task_id).exec_status, 'unknown')
    assert.equal(store.getTask(second.task_id).exec_status, 'queued')

    // A different Broker owner recovers the same durable desktop task. The grace period does not restart.
    assert.equal(store.reconcileOnStartup('restart-owner'), 1)
    const recovered = store.getTask(first.task_id)
    assert.equal(recovered.exec_status, 'queued')
    assert.equal(recovered.recovery_needed, 1)
    assert.equal(recovered.unknown_since, anchor)
    assert.equal(recovered.finished_at, null)
    assert.equal(store.getTask(second.task_id).exec_status, 'queued')

    const retryClaim = store.claimNextTask('dsh')
    assert.equal(retryClaim.taskId, first.task_id)
    assert.notEqual(retryClaim.attemptId, firstClaim.attemptId)
    assert.equal(retryClaim.recovered, true)
    assert.equal(retryClaim.exec_status, 'claimed')
    assert.equal(retryClaim.target_session_id, 'native-old')
    const observedAgain = finishUnknown(store, first.task_id, retryClaim.attemptId, 'still no final message')
    assert.equal(observedAgain.unknown_since, anchor, 'a later unknown observation keeps the original anchor')
    assert.ok(observedAgain.finished_at >= anchor)
    assert.equal(store.reconcileStopUnconfirmed(), 0, 'fresh retry evidence is still inside the original grace period')
    assert.equal(store.get("SELECT count(*) AS n FROM outbox WHERE kind='reply'").n, 0)

    await waitUntil(() => Date.now() >= anchor + ttlMs + 10)
    const before = store.getTask(first.task_id)
    assert.equal(store.reconcileStopUnconfirmed(), 1)
    const isolated = store.getTask(first.task_id)
    assert.equal(isolated.task_id, first.task_id)
    assert.equal(isolated.exec_status, 'failed')
    assert.equal(isolated.last_error_code, 'DSH_DESKTOP_UNKNOWN_ISOLATED')
    assert.equal(isolated.last_error.includes('still no final message'), true)
    assert.equal(isolated.last_error.includes('desktop outcome unknown beyond TTL'), true)
    assert.equal(isolated.unknown_since, null)
    assert.equal(isolated.current_attempt_id, null)
    assert.equal(isolated.recovery_needed, 0)
    assert.equal(isolated.finished_at, before.finished_at)
    assert.equal(isolated.result_text, null)
    assert.equal(isolated.target_session_id, 'native-old', 'the original failed task remains linked to the old native task for audit')
    assert.equal(store.reconcileStopUnconfirmed(), 0, 'isolation is idempotent')
    assert.equal(store.getTask(first.task_id).last_error, isolated.last_error)

    const types = store.all('SELECT event_type FROM task_events WHERE task_id=? ORDER BY rowid', first.task_id).map((e) => e.event_type)
    assert.deepEqual(types, ['claimed', 'unknown', 'recovered', 'claimed', 'unknown', 'failed'])
    assert.equal(store.all("SELECT kind FROM outbox WHERE kind='reply'").length, 0, 'unknown isolation never emits a successful reply')
    const failedEvent = store.all('SELECT evidence_json FROM task_events WHERE task_id=? AND event_type=?', first.task_id, 'failed')
    assert.equal(failedEvent.length, 1)
    const evidence = JSON.parse(failedEvent[0].evidence_json)
    assert.equal(evidence.raw_event_id, 'isolate-desktop:' + first.task_id)
    assert.equal(evidence.previousErrorCode, 'DSH_DESKTOP_UNKNOWN')
    assert.equal(evidence.isolatedSession, 'native-old')
    assert.equal(evidence.unknownAt, anchor)

    const preserved = store.getBinding(roomId, 'dsh')
    assert.equal(preserved.native_session_id, 'native-old', 'isolation preserves binding instead of silently deleting it')
    assert.equal(preserved.session_state, 'isolated')
    assert.equal(preserved.isolated_reason, 'DSH_DESKTOP_UNKNOWN_ISOLATED')
    assert.equal(store.claimNextTask('dsh'), null, 'isolated session blocks automatic claim until explicit recover or new_session')
    store.resetSessionBinding(roomId, 'dsh')
    assert.equal(store.getTask(second.task_id).target_session_id, null)
    assert.equal(store.getTask(second.task_id).session_key, null)
    const nextClaim = store.claimNextTask('dsh')
    assert.equal(nextClaim.taskId, second.task_id, 'queued successor is admitted after explicit session reset')
    assert.equal(nextClaim.target_session_id, null)
    assert.equal(nextClaim.session_key, 'room:' + roomId)
    store.saveBinding(roomId, 'dsh', 'native-new')
    const third = enqueue(store, roomId, '@dsh third')
    assert.equal(third.target_session_id, 'native-new', 'new work uses the new native session')
  } finally {
    store.close()
  }
})

test('desktop uses its own TTL without changing immediate headless STOP isolation or unrelated unknown recovery', () => {
  const { store } = fixture({ stopUnconfirmedTtlMs: 60000, desktopUnknownTtlMs: 60000, roomId: 'r-stop' })
  try {
    const stop = enqueue(store, 'r-stop', '@dsh headless stop')
    const stopClaim = store.claimNextTask('dsh')
    assert.equal(stopClaim.taskId, stop.task_id)
    const stopped = store.finishAttempt(stop.task_id, stopClaim.attemptId, 'unknown',
      { pid: process.pid, raw_event_id: 'stop-unknown', timestamp: Date.now() }, null,
      { code: 'STOP_UNCONFIRMED', message: 'stop was not confirmed' })
    assert.equal(stopped.exec_status, 'unknown')

    store.ensureRoom('r-generic', 'Generic recovery')
    const generic = enqueue(store, 'r-generic', '@dsh lease recovery')
    const genericClaim = store.claimNextTask('dsh')
    assert.equal(genericClaim.taskId, generic.task_id)
    store.finishAttempt(generic.task_id, genericClaim.attemptId, 'unknown',
      { pid: process.pid, raw_event_id: 'lease-unknown', timestamp: Date.now() }, null,
      { code: 'LEASE_LOST', message: 'lease recovery is still pending' })

    store.ensureRoom('r-desktop', 'Desktop')
    const desktop = enqueue(store, 'r-desktop', '@dsh desktop unknown')
    const desktopClaim = store.claimNextTask('dsh')
    assert.equal(desktopClaim.taskId, desktop.task_id)
    markDesktop(store, desktop.task_id, desktopClaim.attemptId)
    finishUnknown(store, desktop.task_id, desktopClaim.attemptId)

    assert.equal(store.reconcileStopUnconfirmed(0), 1)
    assert.equal(store.getTask(stop.task_id).last_error_code, 'STOP_UNCONFIRMED_ISOLATED')
    assert.equal(store.getTask(desktop.task_id).exec_status, 'unknown')
    assert.equal(store.getTask(generic.task_id).exec_status, 'unknown')
    assert.equal(store.reconcileStopUnconfirmed(0), 0)
    assert.equal(store.reconcileStopUnconfirmed(0, 0), 1)
    const isolated = store.getTask(desktop.task_id)
    assert.equal(isolated.exec_status, 'failed')
    assert.equal(isolated.last_error_code, 'DSH_DESKTOP_UNKNOWN_ISOLATED')
    assert.equal(store.getTask(generic.task_id).exec_status, 'unknown', 'ordinary unknown tasks keep their existing recovery path')
    assert.equal(store.getTask(generic.task_id).last_error_code, 'LEASE_LOST')
    assert.equal(store.get('SELECT count(*) AS n FROM execution_slots').n, 0)
  } finally {
    store.close()
  }
})

test('desktop session created after acceptance is isolated when the task was unbound at claim time', () => {
  const { store, roomId } = fixture({ desktopUnknownTtlMs: 0, roomId: 'r-created' })
  try {
    const first = enqueue(store, roomId, '@dsh first')
    const second = enqueue(store, roomId, '@dsh second')
    const claim = store.claimNextTask('dsh')
    assert.equal(claim.taskId, first.task_id)
    assert.equal(claim.target_session_id, null)
    assert.equal(claim.session_key, 'room:' + roomId)
    markDesktop(store, first.task_id, claim.attemptId)
    // The bridge creates and binds its native session after accepting this task.
    bind(store, roomId, 'native-created')
    const third = enqueue(store, roomId, '@dsh third')
    assert.equal(third.target_session_id, 'native-created')
    const observed = finishUnknown(store, first.task_id, claim.attemptId)

    assert.equal(store.reconcileStopUnconfirmed(), 1)
    assert.equal(store.getTask(first.task_id).exec_status, 'failed')
    assert.equal(store.getTask(first.task_id).last_error_code, 'DSH_DESKTOP_UNKNOWN_ISOLATED')
    assert.equal(store.getTask(first.task_id).target_session_id, null)
    const preserved = store.getBinding(roomId, 'dsh')
    assert.equal(preserved.native_session_id, 'native-created', 'created binding is preserved in isolated state')
    assert.equal(preserved.session_state, 'isolated')
    assert.equal(store.claimNextTask('dsh'), null, 'isolated room waits for explicit recovery or new session')
    store.resetSessionBinding(roomId, 'dsh')
    assert.equal(store.getTask(third.task_id).target_session_id, null, 'queued work bound to the isolated session is reset on explicit new_session')
    assert.equal(store.getTask(third.task_id).exec_status, 'queued')
    const nextClaim = store.claimNextTask('dsh')
    assert.equal(nextClaim.taskId, second.task_id)
    assert.equal(nextClaim.target_session_id, null)
    assert.equal(nextClaim.session_key, 'room:' + roomId)
    assert.ok(observed.finished_at > 0)
  } finally {
    store.close()
  }
})

test('a newer binding written after desktop uncertainty is not removed by old task isolation', () => {
  const { store, roomId } = fixture({ desktopUnknownTtlMs: 0, roomId: 'r-preserve' })
  try {
    const first = enqueue(store, roomId, '@dsh first')
    const second = enqueue(store, roomId, '@dsh second')
    const claim = store.claimNextTask('dsh')
    assert.equal(claim.taskId, first.task_id)
    markDesktop(store, first.task_id, claim.attemptId)
    const observed = finishUnknown(store, first.task_id, claim.attemptId)
    // Someone else binds a newer native session after this task already became unknown.
    bind(store, roomId, 'native-newer', observed.unknown_since + 1)
    assert.equal(store.reconcileStopUnconfirmed(), 1)
    assert.equal(store.getTask(first.task_id).exec_status, 'failed')
    assert.equal(store.getTask(first.task_id).last_error_code, 'DSH_DESKTOP_UNKNOWN_ISOLATED')
    assert.equal(store.get('SELECT native_session_id FROM topic_bindings WHERE room_id=? AND agent=?', roomId, 'dsh').native_session_id, 'native-newer')
    assert.equal(store.getTask(second.task_id).exec_status, 'queued')
    const nextClaim = store.claimNextTask('dsh')
    assert.equal(nextClaim.taskId, second.task_id)
    assert.equal(nextClaim.target_session_id, 'native-newer', 'new work continues on the preserved newer binding')
  } finally {
    store.close()
  }
})

test('opening an older journal backfills the unknown anchor from its recorded failure time', () => {
  const options = { desktopUnknownTtlMs: 60000, roomId: 'r-legacy' }
  let { store, dbPath, roomId } = fixture(options)
  let taskId
  try {
    bind(store, roomId, 'native-legacy')
    const task = enqueue(store, roomId, '@dsh legacy failure')
    taskId = task.task_id
    const claim = store.claimNextTask('dsh')
    markDesktop(store, taskId, claim.attemptId)
    finishUnknown(store, taskId, claim.attemptId)
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  raw.prepare('UPDATE tasks SET unknown_since=NULL, finished_at=1234567890, updated_at=1234567890 WHERE task_id=?').run(taskId)
  raw.close()
  store = createStore(dbPath, options)
  try {
    const migrated = store.getTask(taskId)
    assert.equal(migrated.exec_status, 'unknown')
    assert.equal(migrated.unknown_since, 1234567890)
    assert.equal(store.reconcileStopUnconfirmed(), 1)
    const isolated = store.getTask(taskId)
    assert.equal(isolated.exec_status, 'failed')
    assert.equal(isolated.last_error_code, 'DSH_DESKTOP_UNKNOWN_ISOLATED')
    assert.equal(isolated.finished_at, 1234567890, 'the original failure time is preserved')
    assert.equal(isolated.last_error.includes('DSH desktop produced no final assistant message'), true)
  } finally {
    store.close()
  }
})
