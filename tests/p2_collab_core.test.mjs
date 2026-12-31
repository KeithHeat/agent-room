import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../core/store.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createTaskContextService, upsertTaskContext, getTaskContext, buildContextInjection } from '../core/task_context.mjs'
import { createContractService, createContract, updateContract, freezeContract, getContract, listContracts } from '../core/contracts.mjs'

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-collab-core-'))
  const store = createStore(path.join(dir, 'broker.db'))
  const wakeLog = []
  const center = createCollabCenter({
    store,
    staleHeartbeatMs: 60000,
    staleHelpMs: 30000,
    stuckTaskMs: 60000,
    onWakeup: (w) => { wakeLog.push(w); return { dispatched: true } },
  })
  t.after(() => { try { store.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true }) })
  const repo = path.join(dir, 'repo')
  const wt = (name = 'wt-1') => path.join(dir, 'worktrees', name)
  const makeTask = (roomId, targetAgent, originAgent = 'antigravity') => {
    store.ensureRoom(roomId, roomId)
    return store.createTask({ roomId, originAgent, targetAgent, prompt: `task for ${targetAgent}` }).task_id
  }
  return { dir, store, center, wakeLog, repo, wt, makeTask }
}

const rejectsCode = async (fn, code, status) => {
  await assert.rejects(fn, (err) => {
    assert.equal(err.code, code)
    if (status != null) assert.equal(err.status, status)
    return true
  })
}

test('P2-3 task_context: 6-element Execution Packet persists, merges, scrubs secrets and builds re-injection', async (t) => {
  const { store, makeTask } = makeFixture(t)
  const taskId = makeTask('r-ctx', 'dsh')
  const service = createTaskContextService({ store })

  const saved = service.upsertTaskContext({
    taskId,
    roomId: 'r-ctx',
    packet: {
      goal: '实现 task_context 执行包并防压缩失忆；排查 Authorization: Bearer secret_token_12345678 与 password=mySuperSecret99',
      baseCommit: 'a914346',
      branch: 'feat/core-p2-collab-core',
      worktreePath: 'D:\\Workspace\\worktrees\\agent-room-p2-collab-core',
      writeScope: ['core/collab_center.mjs', 'core/task_context.mjs'],
      nonGoals: ['不动协作中心 UI', '不改 core/store.mjs'],
      earlyStopRules: ['同一阻塞三次上报', '冲突立即停止'],
      verifyCommands: ['node --test tests/p2_collab_core.test.mjs'],
      reviewerAgent: 'antigravity',
      stage: 'running',
      contractId: 'C-P2-3',
      contractVersion: 1,
      decisions: ['写域严格不交叉'],
      upstreamCommits: ['a914346'],
      lastTestResult: 'pending',
      blockers: [],
      reviewFeedback: [],
    },
  })
  assert.equal(saved.taskId, taskId)
  assert.equal(saved.roomId, 'r-ctx')
  assert.equal(saved.goal.includes('secret_token_12345678'), false)
  assert.equal(saved.goal.includes('mySuperSecret99'), false)
  assert.equal(saved.goal.includes('[redacted]'), true)
  assert.equal(saved.reviewerAgent, 'antigravity')
  assert.equal(saved.stage, 'running')
  assert.deepEqual(saved.writeScope, ['core/collab_center.mjs', 'core/task_context.mjs'])
  assert.equal(saved.contractId, 'C-P2-3')

  // Partial update keeps prior fields and infers roomId from the task.
  const merged = upsertTaskContext(store, { taskId, packet: { verifyCommands: ['node --test tests/p2_dynamic_claims_dag.test.mjs'] } })
  assert.equal(merged.goal, saved.goal)
  assert.deepEqual(merged.writeScope, saved.writeScope)
  assert.deepEqual(merged.verifyCommands, ['node --test tests/p2_dynamic_claims_dag.test.mjs'])
  assert.equal(getTaskContext(store, taskId).goal, saved.goal)

  // New task without goal is rejected; invalid reviewer is rejected.
  const otherTask = makeTask('r-ctx', 'codex')
  await rejectsCode(async () => service.upsertTaskContext({ taskId: otherTask, roomId: 'r-ctx', packet: { baseCommit: 'a914346' } }), 'VALIDATION_ERROR', 400)
  await rejectsCode(async () => service.upsertTaskContext({ taskId: otherTask, roomId: 'r-ctx', packet: { goal: 'x', reviewerAgent: 'nobody' } }), 'INVALID_AGENT', 400)

  const injection = service.buildContextInjection(taskId)
  for (const expected of [
    '目标与基线', '基线提交：a914346', '精确写域：core/collab_center.mjs', '不做清单：不动协作中心 UI',
    '早停约束：同一阻塞三次上报', '验收命令：node --test tests/p2_dynamic_claims_dag.test.mjs',
    '独立验收人：antigravity', '关联契约：C-P2-3@v1', '已确认决策：写域严格不交叉',
  ]) assert.equal(injection.includes(expected), true, `missing ${expected}`)
  assert.equal(injection.includes('secret_token_12345678'), false)
  assert.equal(injection.includes('mySuperSecret99'), false)
  assert.equal(buildContextInjection(store, 'missing-task'), '')
})

test('P2-3 contracts: draft diff, commit-bound freeze, test gate required and targeted affected tasks', async (t) => {
  const { store, makeTask } = makeFixture(t)
  const service = createContractService({ store })
  const taskA = makeTask('r-con', 'codex')
  const taskB = makeTask('r-con', 'dsh')
  const taskC = makeTask('r-con', 'muse')
  store.run('UPDATE tasks SET contract_id=?,contract_version=? WHERE task_id=?', 'C-1', 2, taskA)
  store.saveTaskContext(taskB, { roomId: 'r-con', goal: 'linked by context', contractId: 'C-1', contractVersion: 2 })

  const v1 = service.createContract({
    contractId: 'C-1', owner: 'antigravity', baseCommit: 'a914346',
    participants: ['codex', 'dsh'], interfaces: ['upsertTaskContext({taskId,roomId,packet})'],
    acceptanceTests: ['node --test tests/p2_collab_core.test.mjs'], summary: 'v1 契约 with api_key=sk-abcdef1234567890',
  })
  assert.equal(v1.version, 1)
  assert.equal(v1.status, 'draft')
  assert.equal(v1.summary.includes('sk-abcdef1234567890'), false)
  assert.equal(v1.summary.includes('[redacted]'), true)

  const v2 = service.createContract({
    contractId: 'C-1', owner: 'antigravity', baseCommit: 'a914346',
    participants: ['codex', 'dsh'], interfaces: ['upsertTaskContext({taskId,roomId,packet})'],
    acceptanceTests: ['node --test tests/p2_collab_core.test.mjs'], summary: 'v2',
  })
  assert.equal(v2.version, 2)
  await rejectsCode(async () => service.createContract({ contractId: 'C-1', version: 2, owner: 'antigravity' }), 'CONTRACT_VERSION_EXISTS', 409)
  await rejectsCode(async () => service.createContract({ contractId: 'C-BAD', owner: 'nobody' }), 'INVALID_AGENT', 400)
  await rejectsCode(async () => service.createContract({ contractId: 'C-BAD', owner: 'antigravity', baseCommit: 'not-a-sha' }), 'INVALID_CONTRACT', 400)

  const updated = service.updateContract({
    contractId: 'C-1', version: 2, actor: 'antigravity',
    summary: 'v2 with task_context', acceptanceTests: ['node --test tests/p2_collab_core.test.mjs', 'node --test tests/p2_dynamic_claims_dag.test.mjs'],
  })
  assert.equal(updated.contract.summary, 'v2 with task_context')
  assert.deepEqual(updated.diff.changedFields.sort(), ['acceptanceTests', 'summary'])
  assert.equal(updated.diff.fields.summary.from, 'v2')
  assert.equal(updated.diff.fields.summary.to, 'v2 with task_context')
  assert.deepEqual(updated.affectedTaskIds.sort(), [taskA, taskB].sort())
  const affectedA = updated.affectedTasks.find((item) => item.taskId === taskA)
  assert.equal(affectedA.targetAgent, 'codex')
  assert.equal(affectedA.contractVersion, 2)
  assert.equal(updated.affectedTaskIds.includes(taskC), false)

  // Contract with no acceptance tests cannot be frozen.
  const bare = service.createContract({ contractId: 'C-BARE', owner: 'antigravity' })
  await rejectsCode(async () => service.freezeContract({ contractId: 'C-BARE', version: bare.version, frozenCommit: 'a914346' }), 'INVALID_CONTRACT_FREEZE', 400)
  await rejectsCode(async () => service.freezeContract({ contractId: 'C-1', version: 2, frozenCommit: 'not-a-sha' }), 'INVALID_CONTRACT_FREEZE', 400)
  await rejectsCode(async () => service.freezeContract({ contractId: 'C-NOPE', frozenCommit: 'a914346' }), 'CONTRACT_NOT_FOUND', 404)

  const frozenV1 = service.freezeContract({ contractId: 'C-1', version: 1, frozenCommit: 'a914346', actor: 'antigravity' })
  assert.equal(frozenV1.status, 'frozen')
  assert.equal(frozenV1.frozenCommit, 'a914346')
  assert.ok(frozenV1.frozenAt)

  const frozenV2 = service.freezeContract({ contractId: 'C-1', version: 2, frozenCommit: 'b1234567', actor: 'antigravity' })
  assert.equal(frozenV2.status, 'frozen')
  assert.equal(frozenV2.frozenCommit, 'b1234567')
  assert.equal(service.getContract('C-1', 1).status, 'superseded')
  assert.equal(service.getContract('C-1').version, 2)
  await rejectsCode(async () => service.freezeContract({ contractId: 'C-1', version: 2, frozenCommit: 'c7654321' }), 'CONTRACT_ALREADY_FROZEN', 409)
  await rejectsCode(async () => service.updateContract({ contractId: 'C-1', version: 2, summary: 'late edit' }), 'CONTRACT_ALREADY_FROZEN', 409)
  assert.equal(listContracts(store, { contractId: 'C-1' }).length, 2)
  assert.equal(getContract(store, 'C-1', 2).status, 'frozen')
  assert.equal(createContract(store, { contractId: 'C-2', owner: 'codex' }).status, 'draft')
  const standaloneUpdated = updateContract(store, { contractId: 'C-2', summary: 'standalone diff' })
  assert.deepEqual(standaloneUpdated.diff.changedFields, ['summary'])
  assert.equal(freezeContract(store, { contractId: 'C-2', frozenCommit: 'deadbeef', acceptanceTests: ['node --test'] }).status, 'frozen')
})

test('P2-3 write claims: 7-tier authority, dynamic extendClaim and listConflicts suggestions', async (t) => {
  const { center, repo, wt } = makeFixture(t)
  const base = { project: 'agent-room', repoPath: repo }

  // Core directory remains L0 with soft warnings across branches/worktrees.
  const core = center.claimWrite({ ...base, ownerAgent: 'dsh', worktreePath: wt('wt-core'), branch: 'feat/core', scope: ['src/x.mjs'], resourceTier: 'core_prod' })
  assert.equal(core.claim.resourceTier, 'core_prod')
  assert.equal(core.claim.decisionLevel, 'L0')
  assert.deepEqual(core.claim.preauthorizedPatterns, [])

  // new_test is L0 for any agent.
  const freshTest = center.claimWrite({ ...base, ownerAgent: 'codex', worktreePath: wt('wt-newtest'), branch: 'feat/newtest', scope: ['tests/fresh.test.mjs'], resourceTier: 'new_test' })
  assert.equal(freshTest.claim.resourceTier, 'new_test')
  assert.equal(freshTest.claim.decisionLevel, 'L0')

  // preauth_legacy_test: scopes must match preauthorizedPatterns, glob ** is supported.
  const legacy = center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-legacy'), branch: 'feat/legacy',
    scope: ['tests/legacy/old.test.mjs'], resourceTier: 'preauth_legacy_test', preauthorizedPatterns: ['tests/legacy/**'],
  })
  assert.equal(legacy.renewed, false)
  assert.equal(legacy.claim.resourceTier, 'preauth_legacy_test')
  assert.equal(legacy.claim.decisionLevel, 'L1')
  assert.deepEqual(legacy.claim.preauthorizedPatterns, ['tests/legacy/**'])
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-legacy2'), branch: 'feat/legacy2',
    scope: ['tests/other/x.test.mjs'], resourceTier: 'preauth_legacy_test', preauthorizedPatterns: ['tests/legacy/**'],
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-legacy3'), branch: 'feat/legacy3',
    scope: ['tests/legacy/old2.test.mjs'], resourceTier: 'preauth_legacy_test', preauthorizedPatterns: [],
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)

  // unclaimed_related: L1 automatic claim of idle related file, conflict when another agent already owns the scope.
  const related = center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-related'), branch: 'feat/related',
    scope: ['docs/guide.md'], resourceTier: 'unclaimed_related',
  })
  assert.equal(related.claim.resourceTier, 'unclaimed_related')
  assert.equal(related.claim.decisionLevel, 'L1')
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'muse', worktreePath: wt('wt-related2'), branch: 'feat/related2',
    scope: ['docs/guide.md'], resourceTier: 'unclaimed_related',
  }), 'WRITE_CONFLICT', 409)

  // claimed_by_other: crossing another active claim in another worktree/branch is blocked with wait/handoff suggestions.
  const conflict = await (async () => {
    try {
      center.claimWrite({
        ...base, ownerAgent: 'codex', worktreePath: wt('wt-other'), branch: 'feat/other',
        scope: ['src/x.mjs'], resourceTier: 'claimed_by_other',
      })
      return null
    } catch (err) { return err }
  })()
  assert.equal(conflict.code, 'WRITE_CONFLICT')
  assert.equal(conflict.status, 409)
  assert.equal(conflict.conflictWith.claim_id, core.claim.claimId)
  assert.equal(conflict.suggestions.some((s) => s.tool === 'waitForClaim'), true)
  assert.equal(conflict.suggestions.some((s) => s.tool === 'handoffWrite'), true)

  // shared_public: L2 required, agent L1 denied; antigravity allowed.
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-shared'), branch: 'feat/shared', scope: ['broker/shared.mjs'], resourceTier: 'shared_public',
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  const shared = center.claimWrite({
    ...base, ownerAgent: 'antigravity', worktreePath: wt('wt-shared'), branch: 'feat/shared', scope: ['broker/shared.mjs'], resourceTier: 'shared_public',
  })
  assert.equal(shared.claim.resourceTier, 'shared_public')
  assert.equal(shared.claim.decisionLevel, 'L2')
  await rejectsCode(async () => center.claimWrite({
    actor: 'keith', ...base, ownerAgent: 'codex', worktreePath: wt('wt-shared2'), branch: 'feat/shared2', scope: ['broker/shared.mjs'], resourceTier: 'shared_public',
  }), 'WRITE_CONFLICT', 409)

  // human_secret_prod: L3 requires keith; parameter downgrade/elevation rejected with 403.
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-secret'), branch: 'feat/secret', scope: ['private/secret.env'], resourceTier: 'human_secret_prod',
  }), 'L3_HUMAN_APPROVAL_REQUIRED', 403)
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'antigravity', worktreePath: wt('wt-shared3'), branch: 'feat/shared3', scope: ['broker/downgrade.mjs'], resourceTier: 'shared_public', decisionLevel: 'L0',
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-elev'), branch: 'feat/elev', scope: ['src/y.mjs'], resourceTier: 'core_prod', decisionLevel: 'L3',
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.claimWrite({
    ...base, ownerAgent: 'dsh', worktreePath: wt('wt-bad'), branch: 'feat/bad', scope: ['src/y.mjs'], resourceTier: 'nonexistent_tier',
  }), 'VALIDATION_ERROR', 400)
  const secret = center.claimWrite({
    actor: 'keith', ...base, ownerAgent: 'antigravity', worktreePath: wt('wt-secret'), branch: 'feat/secret',
    scope: ['private/secret.env'], resourceTier: 'human_secret_prod', decisionLevel: 'L3',
  })
  assert.equal(secret.claim.resourceTier, 'human_secret_prod')
  assert.equal(secret.claim.decisionLevel, 'L3')

  // extendClaim: owner can extend into idle files; cross-owner conflict rejected; non-owner forbidden; antigravity/keith can extend.
  const codexB = center.claimWrite({ ...base, ownerAgent: 'codex', worktreePath: wt('wt-ext'), branch: 'feat/ext', scope: ['src/ext-a.mjs'], resourceTier: 'core_prod' })
  const extended = center.extendClaim({ claimId: codexB.claim.claimId, actor: 'codex', addScope: ['src/ext-b.mjs'], reason: '预授权关联文件' })
  assert.equal(extended.extended, true)
  assert.deepEqual(extended.addedScope, ['src/ext-b.mjs'])
  assert.deepEqual(extended.claim.scope, ['src/ext-a.mjs', 'src/ext-b.mjs'])
  await rejectsCode(async () => center.extendClaim({ claimId: codexB.claim.claimId, actor: 'codex', addScope: ['src/x.mjs'] }), 'WRITE_CONFLICT', 409)
  await rejectsCode(async () => center.extendClaim({ claimId: codexB.claim.claimId, actor: 'dsh', addScope: ['src/ext-c.mjs'] }), 'FORBIDDEN', 403)
  const extendedByCoord = center.extendClaim({ claimId: codexB.claim.claimId, actor: 'antigravity', addScope: ['src/ext-c.mjs'] })
  assert.equal(extendedByCoord.claim.scope.includes('src/ext-c.mjs'), true)
  await rejectsCode(async () => center.extendClaim({ claimId: codexB.claim.claimId, actor: 'codex', addScope: [] }), 'VALIDATION_ERROR', 400)
  const released = center.claimWrite({ ...base, ownerAgent: 'muse', worktreePath: wt('wt-rel'), branch: 'feat/rel', scope: ['docs/rel.md'] })
  center.releaseWrite({ claimId: released.claim.claimId, actor: 'muse' })
  await rejectsCode(async () => center.extendClaim({ claimId: released.claim.claimId, actor: 'muse', addScope: ['docs/rel2.md'] }), 'CLAIM_NOT_FOUND', 404)

  // listConflicts: overlap only, actor filter excludes own claim, includes wait/handoff suggestions.
  const found = center.listConflicts({ project: 'agent-room', scope: ['src/x.mjs'], actor: 'codex' })
  assert.equal(found.length, 1)
  assert.equal(found[0].claimId, core.claim.claimId)
  assert.equal(found[0].ownerAgent, 'dsh')
  assert.equal(found[0].overlappingScope, 'src/x.mjs')
  assert.equal(found[0].suggestions[0].tool, 'waitForClaim')
  assert.equal(found[0].suggestions[1].tool, 'handoffWrite')
  assert.deepEqual(center.listConflicts({ project: 'agent-room', scope: ['src/x.mjs'], actor: 'dsh' }), [])
  assert.deepEqual(center.listConflicts({ project: 'agent-room', scope: ['nope/unrelated.md'] }), [])
  assert.deepEqual(center.listConflicts({ project: 'agent-room', scope: [] }), [])
  const relatedConflicts = center.listConflicts({ project: 'agent-room', scope: ['docs/guide.md'], actor: 'codex' })
  assert.equal(relatedConflicts[0].severity, 'conflict')
  assert.equal(center.listClaims().find((c) => c.claimId === core.claim.claimId).resourceTier, 'core_prod')
})

test('P2-3 dependency graph: cycle rejected, upstream completion auto-unblocks and wakes waiter', async (t) => {
  const { store, center, wakeLog, makeTask } = makeFixture(t)
  const taskA = makeTask('r-dag', 'antigravity')
  const taskB = makeTask('r-dag', 'codex')
  const taskC = makeTask('r-dag', 'dsh')

  // 8-state collab state machine validation.
  assert.equal(center.setTaskCollabState({ taskId: taskB, collabState: 'blocked', actor: 'antigravity', blockedReason: '等待 A', blockedOwner: 'antigravity', unblockCondition: 'A 完成' }).collabState, 'blocked')
  await rejectsCode(async () => center.setTaskCollabState({ taskId: taskB, collabState: 'weird' }), 'INVALID_COLLAB_STATE', 400)
  await rejectsCode(async () => center.setTaskCollabState({ taskId: 'missing', collabState: 'ready' }), 'TASK_NOT_FOUND', 404)

  const dep1 = center.addTaskDependency({ waiterTaskId: taskB, blockerTaskId: taskA, actor: 'antigravity' })
  assert.equal(dep1.created, true)
  const dep2 = center.addTaskDependency({ waiterTaskId: taskB, blockerTaskId: taskA, actor: 'antigravity' })
  assert.equal(dep2.created, false)
  const dep3 = center.addTaskDependency({ waiterTaskId: taskB, blockerTaskId: taskC, actor: 'antigravity' })
  assert.equal(dep3.created, true)

  // Self dependency and cycle rejected.
  await rejectsCode(async () => center.addTaskDependency({ waiterTaskId: taskA, blockerTaskId: taskA }), 'DEPENDENCY_CYCLE', 409)
  await rejectsCode(async () => center.addTaskDependency({ waiterTaskId: taskA, blockerTaskId: taskB }), 'DEPENDENCY_CYCLE', 409)
  await rejectsCode(async () => center.addTaskDependency({ waiterTaskId: 'missing', blockerTaskId: taskA }), 'TASK_NOT_FOUND', 404)

  // Complete A only: B still waits for C and is not unblocked; A itself is not a waiter of the dependency.
  store.run("UPDATE tasks SET exec_status='completed' WHERE task_id=?", taskA)
  const first = center.onTaskCompleted(taskA)
  assert.equal(first.unblockedTasks.length, 0)
  assert.equal(store.getTask(taskB).collab_state, 'blocked')
  assert.equal(store.getTask(taskC).collab_state, 'pending')

  // Complete C: B becomes ready and receives a dependency_completed_wakeup.
  store.run("UPDATE tasks SET exec_status='completed' WHERE task_id=?", taskC)
  const second = center.onTaskCompleted(taskC)
  assert.equal(second.unblockedTasks.length, 1)
  assert.equal(second.unblockedTasks[0].taskId, taskB)
  assert.equal(second.unblockedTasks[0].collabState, 'ready')
  assert.equal(store.getTask(taskB).collab_state, 'ready')
  const wake = wakeLog.find((w) => w.idempotencyKey === `collab:dag-unblock:${taskB}:${taskC}`)
  assert.ok(wake)
  assert.equal(wake.kind, 'dependency_completed_wakeup')
  assert.equal(wake.targetAgent, 'codex')
  assert.equal(wake.sender, 'dsh')
  assert.equal(wake.taskId, taskB)
  assert.equal(wake.completedTaskId, taskC)

  // Idempotent: repeating completion does not re-unblock or duplicate the wakeup.
  const before = wakeLog.length
  const again = center.onTaskCompleted(taskC)
  assert.equal(again.unblockedTasks.length, 0)
  assert.equal(wakeLog.length, before)

  // A pending downstream task with all blockers done is also promoted to ready.
  const taskD = makeTask('r-dag', 'muse')
  const dep4 = center.addTaskDependency({ waiterTaskId: taskD, blockerTaskId: taskA, actor: 'antigravity' })
  assert.equal(dep4.created, true)
  store.run("UPDATE tasks SET exec_status='completed' WHERE task_id=?", taskA)
  const third = center.onTaskCompleted(taskA)
  assert.equal(third.unblockedTasks.some((item) => item.taskId === taskD), true)
  assert.equal(store.getTask(taskD).collab_state, 'ready')
})

test('P2-3 decision levels L0-L3 and automated test gate enforcement', async (t) => {
  const { center } = makeFixture(t)
  const options = [{ id: 'yes', label: '按方案执行', recommended: true }, { id: 'no', label: '暂缓' }]

  // Default stays conservative: L3, pending. Existing decision flow remains decided by keith.
  const general = center.submitDecision({ actor: 'codex', roomId: 'r-dec', title: '普通协作决策', options, autoResumeAgent: 'codex' })
  assert.equal(general.decisionLevel, 'L3')
  assert.deepEqual(general.testGate, [])
  assert.equal(general.status, 'pending')
  await rejectsCode(async () => center.decideDecision({ decisionId: general.decisionId, actor: 'dsh', chosenOption: 'yes' }), 'FORBIDDEN', 403)
  await rejectsCode(async () => center.decideDecision({ decisionId: general.decisionId, actor: 'keith', chosenOption: 'yes', decisionLevel: 'L0' }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  const decided = center.decideDecision({ decisionId: general.decisionId, actor: 'keith', chosenOption: 'yes' })
  assert.equal(decided.decision.status, 'decided')
  assert.equal(decided.decision.decisionLevel, 'L3')
  assert.equal(decided.wakeups.length, 1)

  // Category floor blocks downgrade: contract requires L2, security requires L3.
  await rejectsCode(async () => center.submitDecision({
    actor: 'codex', roomId: 'r-dec', title: '契约降级', category: 'contract', decisionLevel: 'L0', options,
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.submitDecision({
    actor: 'codex', roomId: 'r-dec', title: '安全降级', category: 'security', decisionLevel: 'L2', options,
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)

  // Contract decision without test gate cannot take effect; with test gate it is marked enforced.
  const contractDecision = center.submitDecision({
    actor: 'antigravity', roomId: 'r-dec', title: '冻结 P2-3 技术契约', category: 'contract', options, autoResumeAgent: 'codex',
  })
  assert.equal(contractDecision.decisionLevel, 'L3')
  await rejectsCode(async () => center.decideDecision({
    decisionId: contractDecision.decisionId, actor: 'keith', chosenOption: 'yes',
  }), 'TEST_GATE_REQUIRED', 409)
  const afterFail = center.getOverview().pendingDecisions.find((d) => d.decisionId === contractDecision.decisionId)
  assert.equal(afterFail.status, 'pending')
  const enforced = center.decideDecision({
    decisionId: contractDecision.decisionId, actor: 'keith', chosenOption: 'yes',
    testGate: [{ command: 'node --test tests/p2_collab_core.test.mjs', passed: true }],
  })
  assert.equal(enforced.decision.status, 'enforced')
  assert.equal(enforced.decision.testGate[0].command, 'node --test tests/p2_collab_core.test.mjs')
  assert.equal(enforced.decision.testGate[0].passed, true)
  assert.equal(enforced.wakeups.length, 1)

  // L1 decision may be proposed at L1 (not below floor), decided by L1 agent; downgrade/elevation params rejected 403.
  const l1 = center.submitDecision({
    actor: 'antigravity', proposerAgent: 'dsh', roomId: 'r-dec', title: 'L1 低风险技术决策', category: 'general', decisionLevel: 'L1', options,
  })
  assert.equal(l1.decisionLevel, 'L1')
  await rejectsCode(async () => center.decideDecision({ decisionId: l1.decisionId, actor: 'dsh', chosenOption: 'yes', decisionLevel: 'L0' }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.decideDecision({ decisionId: l1.decisionId, actor: 'dsh', chosenOption: 'yes', decisionLevel: 'L3' }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.decideDecision({ decisionId: l1.decisionId, actor: 'antigravity', chosenOption: 'yes', decisionLevel: 'L0' }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  const l1Decided = center.decideDecision({ decisionId: l1.decisionId, actor: 'dsh', chosenOption: 'yes' })
  assert.equal(l1Decided.decision.status, 'decided')
  assert.equal(l1Decided.decision.decidedBy, 'dsh')
  assert.equal(l1Decided.decision.decisionLevel, 'L1')
  await rejectsCode(async () => center.decideDecision({ decisionId: l1.decisionId, actor: 'keith', chosenOption: 'yes' }), 'DECISION_FINALIZED', 409)

  // L2 decision: L1 agent cannot decide it; antigravity can; enforce:true demands a test gate.
  const l2 = center.submitDecision({
    actor: 'antigravity', roomId: 'r-dec', title: 'L2 契约裁决', category: 'contract', decisionLevel: 'L2', options,
  })
  assert.equal(l2.decisionLevel, 'L2')
  await rejectsCode(async () => center.decideDecision({ decisionId: l2.decisionId, actor: 'codex', chosenOption: 'yes' }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.decideDecision({
    decisionId: l2.decisionId, actor: 'antigravity', chosenOption: 'yes', enforce: true,
  }), 'TEST_GATE_REQUIRED', 409)
  const l2Enforced = center.decideDecision({
    decisionId: l2.decisionId, actor: 'antigravity', chosenOption: 'yes', enforce: true,
    testGate: ['node --test tests/p2_dynamic_claims_dag.test.mjs'],
  })
  assert.equal(l2Enforced.decision.status, 'enforced')
  assert.equal(l2Enforced.decision.decidedBy, 'antigravity')
  assert.equal(l2Enforced.decision.testGate.length, 1)

  // L3 decision stays human-only: antigravity cannot decide it even with explicit L3 parameter.
  const l3 = center.submitDecision({
    actor: 'codex', roomId: 'r-dec', title: 'L3 生产库变更', category: 'security', decisionLevel: 'L3', options,
  })
  await rejectsCode(async () => center.decideDecision({
    decisionId: l3.decisionId, actor: 'antigravity', chosenOption: 'yes', decisionLevel: 'L3',
  }), 'PRIVILEGE_ESCALATION_DENIED', 403)
  await rejectsCode(async () => center.decideDecision({
    decisionId: l3.decisionId, actor: 'antigravity', chosenOption: 'yes',
  }), 'FORBIDDEN', 403)
  await rejectsCode(async () => center.decideDecision({
    decisionId: l3.decisionId, actor: 'codex', chosenOption: 'yes',
  }), 'FORBIDDEN', 403)
  await rejectsCode(async () => center.submitDecision({
    actor: 'codex', roomId: 'r-dec', title: '非法级别', options, decisionLevel: 'L9',
  }), 'INVALID_DECISION_LEVEL', 400)
})
