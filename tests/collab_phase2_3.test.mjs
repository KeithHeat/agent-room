import {boardFetch} from './identity_fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { startBrokerServer } from './identity_fixture.mjs'
import { callBroker } from '../broker/client.mjs'

function makeFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-p23-'))
  const store = createStore(path.join(dir, 'broker.db'))
  const wakeLog = []
  const center = createCollabCenter({
    store,
    staleHeartbeatMs: options.staleHeartbeatMs ?? 60000,
    staleHelpMs: options.staleHelpMs ?? 30000,
    stuckTaskMs: options.stuckTaskMs ?? 60000,
    onWakeup: (w) => { wakeLog.push(w); return { dispatched: true } },
  })
  t.after(() => { try { store.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true }) })
  const repo = path.join(dir, 'repo')
  const wt = (name = 'wt-1') => path.join(dir, 'worktrees', name)
  return { dir, store, center, wakeLog, repo, wt }
}

const rejectsCode = async (fn, code, status) => {
  await assert.rejects(fn, (err) => {
    assert.equal(err.code, code)
    if (status != null) assert.equal(err.status, status)
    return true
  })
}

test('Phase 2: help requests enforce cycle rejection, auto-wakeup on resolve and on linked helper task completion', async (t) => {
  const { store, center, wakeLog } = makeFixture(t)
  store.ensureRoom('r1', 'Room 1')

  // Self wait rejected
  await rejectsCode(
    async () => center.requestHelp({ actor: 'codex', roomId: 'r1', requesterAgent: 'codex', helperAgent: 'codex', reason: 'self' }),
    'COLLAB_CYCLE_DETECTED', 409
  )

  // codex -> dsh -> antigravity; adding antigravity -> codex forms a 3-agent cycle and must be rejected
  const h1 = center.requestHelp({ actor: 'codex', roomId: 'r1', requesterAgent: 'codex', helperAgent: 'dsh', reason: 'need schema detail', wakeHelper: true })
  assert.equal(h1.helpRequest.status, 'open')
  assert.equal(wakeLog.length, 1)
  assert.equal(wakeLog[0].targetAgent, 'dsh')

  const h2 = center.requestHelp({ actor: 'dsh', roomId: 'r1', requesterAgent: 'dsh', helperAgent: 'antigravity', reason: 'need UI slot name' })
  assert.equal(h2.helpRequest.status, 'open')

  await rejectsCode(
    async () => center.requestHelp({ actor: 'antigravity', roomId: 'r1', requesterAgent: 'antigravity', helperAgent: 'codex', reason: 'loop back' }),
    'COLLAB_CYCLE_DETECTED', 409
  )

  // Overview exposes collabGraph edges and stays pure read-only (revision unchanged)
  const revBefore = store.revision()
  const ov = center.getOverview()
  assert.equal(store.revision(), revBefore, 'getOverview must be 100% pure read-only')
  assert.equal(ov.summary.openHelpRequests, 2)
  assert.ok(ov.collabGraph.edges.some((e) => e.kind === 'help_request' && e.fromAgent === 'codex' && e.toAgent === 'dsh'))

  // Unauthorized actor cannot resolve
  await rejectsCode(
    async () => center.resolveHelp({ requestId: h1.helpRequest.requestId, actor: 'muse', resolution: 'nope' }),
    'FORBIDDEN', 403
  )

  // Helper resolves h1 -> automatically wakes requester (codex)
  const res1 = center.resolveHelp({ requestId: h1.helpRequest.requestId, actor: 'dsh', resolution: 'use write_claims table' })
  assert.equal(res1.helpRequest.status, 'resolved')
  assert.equal(res1.wakeups.length, 1)
  assert.equal(res1.wakeups[0].targetAgent, 'codex')
  assert.equal(wakeLog.at(-1).kind, 'help_resolved_wakeup')

  // Linked helperTaskId completion auto-resolves open help request and wakes requester
  const helperTask = store.createTask({ roomId: 'r1', originAgent: 'codex', targetAgent: 'dsh', prompt: 'build helper' })
  const h3 = center.requestHelp({
    actor: 'codex', roomId: 'r1', requesterAgent: 'codex', helperAgent: 'dsh',
    helperTaskId: helperTask.task_id, reason: 'wait for helper task',
  })
  store.run("UPDATE tasks SET exec_status='completed', result_text='helper output ready' WHERE task_id=?", helperTask.task_id)
  const completedRes = center.onTaskCompleted(helperTask.task_id)
  assert.equal(completedRes.resolvedHelps.length, 1)
  assert.equal(completedRes.resolvedHelps[0].requestId, h3.helpRequest.requestId)
  assert.equal(completedRes.wakeups.length, 1)
  assert.equal(completedRes.wakeups[0].targetAgent, 'codex')
  assert.equal(completedRes.wakeups[0].kind, 'dependency_completed_wakeup')
})

test('Phase 2 + ISSUE-009: write_wait auto-wakes on releaseWrite and handoffWrite, and repeated conflicts suggest issue report', async (t) => {
  const { center, wakeLog, repo, wt } = makeFixture(t)
  const c1 = center.claimWrite({ ownerAgent: 'dsh', project: 'agent-room', repoPath: repo, worktreePath: wt('wt-1'), branch: 'feat/x', roomId: 'r-x' })

  // Register codex waiting on dsh's claim
  const w1 = center.waitForClaim({ actor: 'codex', claimId: c1.claim.claimId, waiterAgent: 'codex', roomId: 'r-x', reason: 'wait for core/' })
  assert.equal(w1.waiter.status, 'waiting')
  assert.equal(w1.existing, false)

  // Duplicate wait returns existing
  const wDup = center.waitForClaim({ actor: 'codex', claimId: c1.claim.claimId, waiterAgent: 'codex' })
  assert.equal(wDup.existing, true)

  // dsh trying to help-wait on codex would create cycle codex -> dsh -> codex
  await rejectsCode(
    async () => center.requestHelp({ actor: 'dsh', roomId: 'r-x', requesterAgent: 'dsh', helperAgent: 'codex', reason: 'cycle via claim_wait' }),
    'COLLAB_CYCLE_DETECTED', 409
  )

  // Repeated hard conflicts set suggestIssueReport=true on 2nd conflict
  let err1 = null, err2 = null
  try { center.claimWrite({ ownerAgent: 'codex', project: 'agent-room', repoPath: repo, worktreePath: wt('wt-1'), branch: 'feat/x' }) } catch (e) { err1 = e }
  try { center.claimWrite({ ownerAgent: 'antigravity', project: 'agent-room', repoPath: repo, worktreePath: wt('wt-1'), branch: 'feat/x' }) } catch (e) { err2 = e }
  assert.equal(err1.code, 'WRITE_CONFLICT')
  assert.equal(err1.suggestIssueReport, false)
  assert.equal(err2.code, 'WRITE_CONFLICT')
  assert.equal(err2.suggestIssueReport, true)

  // Handoff to codex resolves codex's wait and wakes codex while keeping top-level claim fields compatible
  const handed = center.handoffWrite({ claimId: c1.claim.claimId, actor: 'dsh', toAgent: 'codex', note: 'your turn' })
  assert.equal(handed.ownerAgent, 'codex')
  assert.equal(handed.wokenWaiters.length, 1)
  assert.equal(handed.wokenWaiters[0].targetAgent, 'codex')

  // Now antigravity waits on codex's claim; releasing wakes antigravity
  center.waitForClaim({ actor: 'antigravity', claimId: c1.claim.claimId, waiterAgent: 'antigravity', roomId: 'r-x', reason: 'need merge' })
  const released = center.releaseWrite({ claimId: c1.claim.claimId, actor: 'codex', dirtyChecked: true, note: 'all committed' })
  assert.equal(released.status, 'released')
  assert.equal(released.wokenWaiters.length, 1)
  assert.equal(released.wokenWaiters[0].targetAgent, 'antigravity')
  assert.equal(wakeLog.at(-1).kind, 'claim_release_wakeup')
})

test('Phase 2: Decision Center enforces Keith-only decision and auto-wakes proposer; Broadcast Receipts track stored/woken/read/acked/failed', async (t) => {
  const { store, center, wakeLog } = makeFixture(t)
  store.ensureRoom('r-dec', 'Decision Room')

  const dec = center.submitDecision({
    actor: 'codex',
    roomId: 'r-dec',
    title: '选择缓存策略',
    context: '内存缓存 vs SQLite 物化视图',
    options: [
      { id: 'mem', label: '内存缓存', summary: '简单快速', recommended: true },
      { id: 'mat', label: '物化表', summary: '跨重启保留' },
    ],
    autoResumeAgent: 'codex',
  })
  assert.equal(dec.status, 'pending')
  assert.equal(dec.recommendedOption, 'mem')

  // Non-keith cannot decide
  await rejectsCode(
    async () => center.decideDecision({ decisionId: dec.decisionId, actor: 'dsh', chosenOption: 'mem' }),
    'FORBIDDEN', 403
  )

  const decided = center.decideDecision({ decisionId: dec.decisionId, actor: 'keith', chosenOption: 'mem', note: '先用内存' })
  assert.equal(decided.decision.status, 'decided')
  assert.equal(decided.decision.chosenOption, 'mem')
  assert.equal(decided.wakeups.length, 1)
  assert.equal(decided.wakeups[0].targetAgent, 'codex')
  assert.equal(wakeLog.at(-1).kind, 'decision_decided_wakeup')

  // Broadcast receipts lifecycle
  const router = createRouter(store)
  const post = router.postMessage({ roomId: 'r-dec', sender: 'antigravity', content: '全员同步新路径', broadcast: true })
  store.enqueueOutbox('muse', `muse:r-dec:${post.msgId}`, { roomId: 'r-dec', msgId: post.msgId })
  const tCodex = store.createTask({ roomId: 'r-dec', originAgent: 'antigravity', targetAgent: 'codex', prompt: 'sync', sourceMsgId: post.msgId })
  store.run("UPDATE tasks SET exec_status='running' WHERE task_id=?", tCodex.task_id)
  store.run('INSERT INTO cursors(room_id,agent,last_read_msg_id) VALUES(?,?,?)', 'r-dec', 'dsh', post.msgId)

  let bc = center.getOverview().broadcastReceipts.find((b) => b.msgId === post.msgId)
  assert.ok(bc)
  const stageOf = (ag) => bc.recipients.find((r) => r.agent === ag).stage
  assert.equal(stageOf('codex'), 'delivered')
  assert.equal(stageOf('dsh'), 'read')
  assert.equal(stageOf('muse'), 'woken')

  center.ackBroadcast({ actor: 'codex', msgId: post.msgId, status: 'acked', note: '已切换' })
  center.ackBroadcast({ actor: 'muse', msgId: post.msgId, status: 'failed', note: '云端超时' })
  bc = center.getOverview().broadcastReceipts.find((b) => b.msgId === post.msgId)
  assert.equal(bc.ackedCount, 1)
  assert.equal(bc.failedCount, 1)
  assert.equal(bc.recipients.find((r) => r.agent === 'codex').stage, 'acked')
  assert.equal(bc.recipients.find((r) => r.agent === 'muse').stage, 'failed')
})

test('Phase 2 (ISSUE-010): Issue Feedback Center redacts secrets, suggests similar without auto-merge, preserves evidence on manual merge, and supports reopen', async (t) => {
  const { store, center, wakeLog } = makeFixture(t)
  store.ensureRoom('r-iss', 'Issue Room')

  const r1 = center.reportIssue({
    actor: 'dsh',
    category: 'workflow',
    module: 'broker/dsh-adapter',
    priority: 'P0',
    title: '进度句被误判为任务完成',
    phenomenon: 'DSH desktop session busy 后误标 completed，附 Bearer secret_token_12345678 与 password=mySuperSecret99',
    reproEvidence: 'api_key=sk-abcdef1234567890 报错日志',
    blockedMs: 120000,
    roomId: 'r-iss',
  })
  assert.equal(r1.issue.issueId, 'CF-001')
  assert.equal(r1.appended, false)
  // Verify secret redaction in persisted report
  const savedReport = store.get('SELECT phenomenon, repro_evidence FROM collab_issue_reports WHERE issue_id=?', 'CF-001')
  assert.equal(savedReport.phenomenon.includes('secret_token_12345678'), false)
  assert.equal(savedReport.phenomenon.includes('mySuperSecret99'), false)
  assert.equal(savedReport.repro_evidence.includes('sk-abcdef1234567890'), false)
  assert.ok(savedReport.phenomenon.includes('[redacted]'))

  // Second similar report MUST NOT auto-merge; creates CF-002 and surfaces CF-001 in similarIssues
  const r2 = center.reportIssue({
    actor: 'codex',
    category: 'workflow',
    module: 'broker/dsh-adapter',
    priority: 'P1',
    title: '进度句误判完成导致 busy 冲突',
    phenomenon: '中途进度句导致 completed 后再派活报 busy',
    reproEvidence: '任务 #762 复现记录',
    blockedMs: 60000,
    roomId: 'r-iss',
  })
  assert.equal(r2.issue.issueId, 'CF-002')
  assert.equal(r2.appended, false)
  assert.ok(r2.similarIssues.some((s) => s.issueId === 'CF-001'), 'must surface similar issue hint')

  // Confirmed manual merge moves CF-002 evidence into CF-001 without losing either reporter's report
  const merged = center.manageIssue({
    actor: 'antigravity',
    issueId: 'CF-002',
    action: 'merge',
    targetIssueId: 'CF-001',
    note: '同一根因人工确认合并',
  })
  assert.equal(merged.sourceIssue.status, 'merged')
  assert.equal(merged.sourceIssue.mergedInto, 'CF-001')
  assert.equal(merged.targetIssue.occurrenceCount, 2)
  assert.equal(merged.targetIssue.reporterCount, 2)
  assert.equal(merged.targetIssue.blockedDurationMs, 180000)
  assert.equal(merged.targetIssue.reports.length, 2)
  assert.deepEqual(merged.targetIssue.reports.map((r) => r.reporterAgent).sort(), ['codex', 'dsh'])

  // Transition to pending_verify notifies original reporters (dsh & codex)
  const verifyRes = center.manageIssue({
    actor: 'antigravity',
    issueId: 'CF-001',
    status: 'pending_verify',
    assigneeAgent: 'antigravity',
    resolution: '已区分中间态与终态交付',
  })
  assert.equal(verifyRes.issue.status, 'pending_verify')
  assert.deepEqual(verifyRes.notifyReporters.sort(), ['codex', 'dsh'])
  assert.equal(wakeLog.filter((w) => w.kind === 'issue_verify_wakeup').length, 2)

  // Close and then reopen when issue recurs
  const closed = center.manageIssue({ actor: 'keith', issueId: 'CF-001', status: 'closed' })
  assert.equal(closed.issue.status, 'closed')
  assert.ok(closed.issue.closedAt > 0)

  const reopened = center.manageIssue({ actor: 'dsh', issueId: 'CF-001', action: 'reopen', note: '再次复现' })
  assert.equal(reopened.issue.status, 'open')
  assert.equal(reopened.issue.reopenedCount, 1)
  assert.equal(reopened.issue.closedAt, null)
})

test('Phase 3: capability recommendation, stale takeover with handover summary, efficiency metrics and anomaly detection', async (t) => {
  const { store, center, wakeLog, repo, wt } = makeFixture(t, { staleHeartbeatMs: 1000, staleHelpMs: 1000, stuckTaskMs: 2000 })
  store.ensureRoom('r3', 'Phase 3 Room')
  const now = Date.now()

  // Register heartbeats: dsh stale, antigravity & codex online idle, muse offline
  store.run('INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES(?,?,?,?)', 'antigravity', 'p', '{}', now - 100)
  store.run('INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES(?,?,?,?)', 'codex', 'p', '{}', now - 100)
  store.run('INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES(?,?,?,?)', 'dsh', 'p', '{}', now - 10000)

  // Create a completed task with real timestamps + a stale running task owned by dsh
  const doneTask = store.createTask({ roomId: 'r3', originAgent: 'keith', targetAgent: 'codex', prompt: 'finish api' })
  store.run("UPDATE tasks SET exec_status='completed', started_at=?, finished_at=?, delivered_at=?, reviewed_at=?, delivery_status='approved', reviewer_agent='antigravity' WHERE task_id=?",
    now - 5000, now - 2000, now - 2000, now - 1000, doneTask.task_id)

  const staleTask = store.createTask({ roomId: 'r3', originAgent: 'keith', targetAgent: 'dsh', prompt: 'backend sqlite fix' })
  store.run("UPDATE tasks SET exec_status='running', started_at=?, updated_at=? WHERE task_id=?", now - 5000, now - 5000, staleTask.task_id)
  const staleClaim = center.claimWrite({ ownerAgent: 'dsh', project: 'agent-room', repoPath: repo, worktreePath: wt('wt-stale'), branch: 'feat/stale', taskId: staleTask.task_id, roomId: 'r3' })
  store.run('UPDATE write_claims SET heartbeat_at=? WHERE claim_id=?', now - 10000, staleClaim.claim.claimId)

  // Smart recommendation: frontend query picks antigravity; stale dsh marked available=false
  const recUi = center.recommendAssignee({ project: 'agent-room', tags: ['frontend', 'css'], prompt: 'board UI dashboard', now })
  assert.equal(recUi.recommendations[0].agent, 'antigravity')
  assert.equal(recUi.recommendations[0].available, true)
  const recDsh = recUi.recommendations.find((r) => r.agent === 'dsh')
  assert.equal(recDsh.available, false)

  // Overview exposes takeoverSuggestions, efficiency metrics and critical STALE_AGENT_WITH_WORK anomaly
  const ov = center.getOverview({ now })
  assert.ok(ov.takeoverSuggestions.length >= 1)
  const tk = ov.takeoverSuggestions.find((x) => x.taskId === staleTask.task_id)
  assert.ok(tk)
  assert.equal(tk.fromAgent, 'dsh')
  assert.ok(tk.recommendedAgent && tk.recommendedAgent !== 'dsh')
  assert.equal(tk.handoverSummary.branch, 'feat/stale')
  assert.ok(ov.metrics.avgExecutionMs === 3000)
  assert.ok(ov.metrics.avgReviewTurnaroundMs === 1000)
  assert.equal(ov.metrics.firstPassApprovalRate, 1)
  assert.ok(ov.anomalies.some((a) => a.code === 'STALE_AGENT_WITH_WORK' && a.agent === 'dsh'))

  // Controlled takeover preserves previous worktree audit trail and wakes target agent
  const taken = center.takeoverTask({
    actor: 'keith',
    taskId: staleTask.task_id,
    claimId: staleClaim.claim.claimId,
    toAgent: 'codex',
    worktreePath: wt('wt-codex-takeover'),
    branch: 'feat/stale-takeover',
    note: 'dsh 掉线超过阈值，由 codex 接管',
    now,
  })
  assert.equal(taken.ok, true)
  assert.equal(taken.claim.ownerAgent, 'codex')
  assert.equal(taken.wakeups.length, 1)
  assert.equal(taken.wakeups[0].targetAgent, 'codex')
  assert.equal(wakeLog.at(-1).kind, 'collab_takeover_wakeup')
  const takeoverEvent = store.get("SELECT * FROM write_claim_events WHERE claim_id=? AND action='takeover'", staleClaim.claim.claimId)
  assert.ok(takeoverEvent)
  const evDetail = JSON.parse(takeoverEvent.detail_json)
  assert.equal(evDetail.previousBranch, 'feat/stale')
  assert.equal(evDetail.nextBranch, 'feat/stale-takeover')
})

test('Phase 2 & 3 HTTP, Named Pipe and MCP integration end-to-end (offline)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-p23-srv-'))
  const pipePath = process.platform === 'win32' ? String.raw`\\.\pipe\LOCAL\collab-p23-` + crypto.randomUUID() : path.join(dir, 'broker.sock')
  const srv = await startBrokerServer({ baseDir: dir, pipePath, enableBoard: true, boardPort: 0, autoDispatch: false })
  t.after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }) })

  const reqHttp = async (method, route, body) => {
    const res = await boardFetch(new URL(route, srv.board.url), {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }

  // /api/state exposes cross-room unread fields
  srv.store.ensureRoom('r-bg', 'Background Room')
  const bgPost = srv.router.postMessage({ roomId: 'r-bg', sender: 'dsh', content: '@keith 检查一下这个结果', mentions: ['keith'] })
  const stateRes = await reqHttp('GET', '/api/state?roomId=main-group')
  assert.equal(stateRes.status, 200)
  const bgRoom = stateRes.body.rooms.find((r) => r.room_id === 'r-bg')
  assert.equal(bgRoom.last_msg_id, bgPost.msgId)
  assert.equal(bgRoom.last_keith_mention_id, bgPost.msgId)

  // HTTP Decision + Approval decide
  const normalApproval = srv.controlService.createApproval({ roomId: 'main-group', agent: 'dsh', actionType: 'config_update', summary: 'update config' })
  const appDec = await reqHttp('POST', '/api/collab/approvals/decide', { approvalId: normalApproval.approvalId, decision: 'approve', reason: 'ok' })
  assert.equal(appDec.status, 200)
  assert.equal(appDec.body.approval.status, 'approved')

  // High-risk approval still enforces 2-step confirmation
  const highApproval = srv.controlService.createApproval({ roomId: 'main-group', agent: 'dsh', actionType: 'delete_file', summary: 'rm -rf temp' })
  const highReject = await reqHttp('POST', '/api/collab/approvals/decide', { approvalId: highApproval.approvalId, decision: 'approve' })
  assert.equal(highReject.status, 400)
  assert.equal(highReject.body.code, 'DOUBLE_CONFIRM_REQUIRED')

  // Pipe & HTTP issue + recommend + help + decision
  const pipeDec = await callBroker({
    pipePath, keyPath: srv.keyPath, agent: 'dsh', action: 'decision_submit',
    payload: { roomId: 'main-group', title: '接口命名', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
  })
  assert.equal(pipeDec.ok, true)
  const httpDecide = await reqHttp('POST', '/api/collab/decisions/decide', { decisionId: pipeDec.data.decisionId, chosenOption: 'a', note: '用 A' })
  assert.equal(httpDecide.status, 200)
  assert.equal(httpDecide.body.decision.chosenOption, 'a')

  const httpRec = await reqHttp('GET', '/api/collab/recommend?prompt=frontend+css')
  assert.equal(httpRec.status, 200)
  assert.equal(httpRec.body.ok, true)
  assert.equal(httpRec.body.recommendations.length, 4)

  // MCP tools call end-to-end for new tools
  const child = spawn(process.execPath, ['mcp/broker-mcp.mjs', '--agent=codex'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, KEITH_BROKER_PIPE: pipePath, KEITH_BROKER_KEY: srv.keyPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => { try { child.kill() } catch {} })
  const pending = new Map(); let buf = ''; let nextId = 1
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8'); let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    }
  })
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++; pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })

  const listed = await rpc('tools/list')
  assert.equal(listed.result.tools.length, 39)
  const mcpIssue = await rpc('tools/call', {
    name: 'issue_report',
    arguments: { module: 'mcp/test', title: 'MCP 端到端反馈', phenomenon: '验证 MCP issue_report' },
  })
  assert.equal(mcpIssue.result.isError, false)
  const parsedIssue = JSON.parse(mcpIssue.result.content[0].text)
  assert.equal(parsedIssue.ok, true)
  assert.equal(parsedIssue.data.issue.issueId, 'CF-001')

  const mcpRec = await rpc('tools/call', { name: 'collab_recommend', arguments: { prompt: 'sqlite backend' } })
  assert.equal(mcpRec.result.isError, false)
  assert.equal(JSON.parse(mcpRec.result.content[0].text).data.recommendations.length, 4)
  child.kill()
})
