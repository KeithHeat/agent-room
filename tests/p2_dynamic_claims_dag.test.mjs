import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../core/store.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-claims-dag-'))
  const store = createStore(path.join(dir, 'broker.db'))
  const wakeLog = []
  const center = createCollabCenter({ store, staleHeartbeatMs: 60000, staleHelpMs: 30000, stuckTaskMs: 60000, onWakeup: (w) => { wakeLog.push(w); return { dispatched: true } } })
  t.after(() => { try { store.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true }) })
  const repo = path.join(dir, 'repo')
  const wt = (name) => path.join(dir, 'worktrees', name)
  const makeTask = (roomId, targetAgent, originAgent = 'antigravity') => {
    store.ensureRoom(roomId, roomId)
    return store.createTask({ roomId, originAgent, targetAgent, prompt: `task for ${targetAgent}` }).task_id
  }
  return { store, center, wakeLog, repo, wt, makeTask }
}

const rejectsCode = async (fn, code, status) => {
  await assert.rejects(fn, (err) => {
    assert.equal(err.code, code)
    if (status != null) assert.equal(err.status, status)
    return true
  })
}

test('dynamic claims: preauthorized legacy test globs auto-claim L1, other tests require new_test or higher', async (t) => {
  const { center, repo, wt } = makeFixture(t)
  const base = { project: 'agent-room', repoPath: repo }
  const ok = center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('a'), branch: 'feat/a',
    scope: ['tests/legacy/deep/old.test.mjs'], resourceTier: 'preauth_legacy_test', preauthorizedPatterns: ['tests/legacy/**'],
  })
  assert.equal(ok.claim.resourceTier, 'preauth_legacy_test')
  assert.equal(ok.claim.decisionLevel, 'L1')
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('b'), branch: 'feat/b',
    scope: ['tests/legacy/not-authorized.test.mjs'], resourceTier: 'preauth_legacy_test', preauthorizedPatterns: ['tests/legacy/other/**'],
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  const fresh = center.claimWrite({
    ...base, ownerAgent: 'muse', worktreePath: wt('c'), branch: 'feat/c',
    scope: ['tests/brand-new.test.mjs'], resourceTier: 'new_test',
  })
  assert.equal(fresh.claim.decisionLevel, 'L0')
})

test('dynamic claims: extendClaim + listConflicts for idle related files and occupied files', async (t) => {
  const { center, repo, wt } = makeFixture(t)
  const base = { project: 'agent-room', repoPath: repo }
  const core = center.claimWrite({
    ...base, ownerAgent: 'codex', worktreePath: wt('codex-a'), branch: 'feat/codex-a',
    scope: ['src/core.mjs'], resourceTier: 'core_prod',
  })
  assert.equal(core.renewed, false)
  const idle = center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('dsh-a'), branch: 'feat/dsh-a',
    scope: ['src/idle-helper.mjs'], resourceTier: 'unclaimed_related',
  })
  assert.equal(idle.claim.decisionLevel, 'L1')
  const extended = center.extendClaim({ claimId: idle.claim.claimId, actor: 'dsh', addScope: ['src/idle-extra.mjs'] })
  assert.deepEqual(extended.addedScope, ['src/idle-extra.mjs'])
  assert.equal(extended.claim.scope.length, 2)
  await rejectsCode(async () => center.extendClaim({ claimId: idle.claim.claimId, actor: 'dsh', addScope: ['src/core.mjs'] }), 'WRITE_CONFLICT', 409)
  await rejectsCode(async () => center.extendClaim({ claimId: idle.claim.claimId, actor: 'muse', addScope: ['src/other.mjs'] }), 'FORBIDDEN', 403)

  const conflicts = center.listConflicts({ project: 'agent-room', scope: ['src/core.mjs'], actor: 'dsh' })
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].claimId, core.claim.claimId)
  assert.equal(conflicts[0].suggestions[0].tool, 'waitForClaim')
  assert.equal(conflicts[0].suggestions[1].tool, 'handoffWrite')
  assert.deepEqual(center.listConflicts({ project: 'agent-room', scope: ['src/core.mjs'], actor: 'codex' }), [])
  assert.deepEqual(center.listConflicts({ project: 'agent-room', scope: [] }), [])
})

test('dynamic claims: shared_public L2 and human_secret_prod L3 cannot be bypassed', async (t) => {
  const { center, repo, wt } = makeFixture(t)
  const base = { project: 'agent-room', repoPath: repo }
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('a'), branch: 'feat/a', scope: ['broker/public.mjs'], resourceTier: 'shared_public',
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('b'), branch: 'feat/b', scope: ['private/secret.env'], resourceTier: 'human_secret_prod',
  }), 'L3_HUMAN_APPROVAL_REQUIRED', 403)
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'antigravity', worktreePath: wt('c'), branch: 'feat/c', scope: ['broker/public.mjs'], resourceTier: 'shared_public', decisionLevel: 'L1',
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  const shared = center.claimWrite({
    ...base, ownerAgent: 'antigravity', worktreePath: wt('d'), branch: 'feat/d', scope: ['broker/public.mjs'], resourceTier: 'shared_public',
  })
  assert.equal(shared.claim.decisionLevel, 'L2')
  const human = center.claimWrite({
    actor: 'keith', ...base, ownerAgent: 'antigravity', worktreePath: wt('e'), branch: 'feat/e', scope: ['private/secret.env'], resourceTier: 'human_secret_prod',
  })
  assert.equal(human.claim.decisionLevel, 'L3')
})

test('DAG: chain dependency cycle detection and automatic ready + wakeup on completion', async (t) => {
  const { store, center, wakeLog, makeTask } = makeFixture(t)
  const a = makeTask('r-dag2', 'codex')
  const b = makeTask('r-dag2', 'dsh')
  const c = makeTask('r-dag2', 'muse')
  center.setTaskCollabState({ taskId: b, collabState: 'blocked', actor: 'antigravity' })
  center.setTaskCollabState({ taskId: c, collabState: 'blocked', actor: 'antigravity' })
  assert.equal(center.addTaskDependency({ waiterTaskId: b, blockerTaskId: a }).created, true)
  assert.equal(center.addTaskDependency({ waiterTaskId: c, blockerTaskId: b }).created, true)
  await rejectsCode(async () => center.addTaskDependency({ waiterTaskId: a, blockerTaskId: c }), 'DEPENDENCY_CYCLE', 409)
  await rejectsCode(async () => center.addTaskDependency({ waiterTaskId: a, blockerTaskId: a }), 'DEPENDENCY_CYCLE', 409)

  store.run("UPDATE tasks SET exec_status='completed' WHERE task_id=?", a)
  const first = center.onTaskCompleted(a)
  assert.equal(first.unblockedTasks.length, 1)
  assert.equal(first.unblockedTasks[0].taskId, b)
  assert.equal(store.getTask(b).collab_state, 'ready')
  assert.equal(store.getTask(c).collab_state, 'blocked')
  const wakeB = wakeLog.find((w) => w.idempotencyKey === `collab:dag-unblock:${b}:${a}`)
  assert.equal(wakeB.kind, 'dependency_completed_wakeup')
  assert.equal(wakeB.targetAgent, 'dsh')
  assert.equal(wakeB.completedTaskId, a)

  // Accepting upstream (collab_state accepted) also counts as done for downstream waiters.
  center.setTaskCollabState({ taskId: b, collabState: 'accepted', actor: 'antigravity' })
  const second = center.onTaskCompleted(b)
  assert.equal(second.unblockedTasks.length, 1)
  assert.equal(second.unblockedTasks[0].taskId, c)
  assert.equal(store.getTask(c).collab_state, 'ready')
  assert.ok(wakeLog.find((w) => w.idempotencyKey === `collab:dag-unblock:${c}:${b}`))

  const again = center.onTaskCompleted(b)
  assert.equal(again.unblockedTasks.length, 0)
})
