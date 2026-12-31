import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../core/store.mjs'
import { createControlService, classifyApprovalRisk, redactSummary } from '../broker/control_service.mjs'
import { collectBoardSyncSnapshot } from '../broker/server.mjs'

const mockDshModels = () => [
  { id: 'nth/deepseek-v4.1-flash', provider: 'nth', model: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
  { id: 'qwenwork/deepseek-flash', provider: 'qwenwork', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', efforts: [] },
]

function makeEnv({ allowHighRiskApprove = false, clock } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-api-'))
  const store = createStore(join(dir, 'broker.db'))
  store.ensureRoom('main-group', '主群')
  const nowFn = clock ? () => clock.now : () => Date.now()
  const ctrl = createControlService({ store, fetchDshModels: mockDshModels, allowHighRiskApprove, nowFn, probeAntigravitySidecar: async () => ({ online: false, modelSwitchOnFollowup: false }) })
  const cleanup = () => { store.close(); try { rmSync(dir, { recursive: true, force: true }) } catch {} }
  return { store, ctrl, cleanup }
}

test('C1 get_capabilities returns catalogUpdatedAt, models, bindings with busy flag and audit evidence', async () => {
  const { store, ctrl, cleanup } = makeEnv()
  try {
    store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','codex','codex-s1','gpt-6.3-astra@high','C:\\\\docs',1000)")
    store.createTask({ roomId: 'main-group', originAgent: 'keith', targetAgent: 'codex', prompt: 'working' })
    const t = store.get("SELECT task_id FROM tasks WHERE target_agent='codex'")
    store.run("UPDATE tasks SET exec_status='running' WHERE task_id=?", t.task_id)

    const out = await ctrl.executeControl({
      id: 'item-1', owner: 'muse',
      payload: { kind: 'control', action: 'get_capabilities', roomId: 'main-group', requestId: 'req-cap-1', idempotencyKey: 'idem-cap-1' },
    })
    assert.equal(out.status, 'completed')
    assert.equal(out.result.ok, true)
    assert.equal(typeof out.result.catalogUpdatedAt, 'number')
    assert.ok(Array.isArray(out.result.models.antigravity) && out.result.models.antigravity.length === 10)
    assert.equal(out.result.bindings.codex.sessionId, 'codex-s1')
    assert.equal(out.result.bindings.codex.model, 'gpt-6.3-astra')
    assert.equal(out.result.bindings.codex.reasoningEffort, 'high')
    assert.equal(out.result.bindings.codex.busy, true)
    assert.equal(out.result.bindings.codex.activeTaskId, t.task_id)
    assert.equal(out.result.bindings.dsh.busy, false)
    assert.equal(out.evidence.actor, 'muse')
    assert.equal(out.evidence.action, 'get_capabilities')
    assert.equal(out.evidence.requestId, 'req-cap-1')
  } finally { cleanup() }
})

test('C2 switch_model enforces busy check, enum validation, and Antigravity cross-family double confirmation', async () => {
  const { store, ctrl, cleanup } = makeEnv()
  try {
    store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','antigravity','agy-s1','gemini-4-neon-medium','d:\\\\ws',1000)")
    store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','dsh','dsh-s1','nth/deepseek-v4.1-flash','C:\\\\dsh',1000)")

    // Invalid enum returns 400 with allowedValues
    const badAgent = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'bad-bot', model: 'x' } })
    assert.equal(badAgent.result.status, 400)
    assert.deepEqual(badAgent.result.allowedValues, ['antigravity', 'codex', 'dsh'])

    // DSH unsupported reasoningEffort rejected with 400 + allowedValues
    const badDshEffort = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'dsh', model: 'qwenwork/deepseek-flash', reasoningEffort: 'medium' } })
    assert.equal(badDshEffort.result.status, 400)
    assert.equal(badDshEffort.result.code, 'INVALID_REASONING_EFFORT')
    assert.deepEqual(badDshEffort.result.allowedValues, [])

    // Antigravity same-family effort switch keeps sessionId
    const sameFam = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' } })
    assert.equal(sameFam.result.ok, true)
    assert.equal(sameFam.result.applied, true)
    assert.equal(sameFam.result.model, 'gemini-4-neon-high')
    assert.equal(sameFam.result.sessionId, 'agy-s1')
    assert.equal(sameFam.result.willStartNewSession, false)

    // Antigravity cross-family without confirmNewSession: dry-run warning, does NOT mutate binding
    const crossDry = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high' } })
    assert.equal(crossDry.result.ok, true)
    assert.equal(crossDry.result.applied, false)
    assert.equal(crossDry.result.willStartNewSession, true)
    assert.equal(crossDry.result.requiresConfirmNewSession, true)
    assert.equal(store.get("SELECT native_session_id, model FROM topic_bindings WHERE room_id='main-group' AND agent='antigravity'").native_session_id, 'agy-s1')

    // Antigravity cross-family WITH confirmNewSession: applies and resets sessionId
    const crossGo = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high', confirmNewSession: true } })
    assert.equal(crossGo.result.ok, true)
    assert.equal(crossGo.result.applied, true)
    assert.equal(crossGo.result.model, 'claude-opus-5-5-high')
    assert.equal(crossGo.result.sessionId, null)
    assert.equal(crossGo.result.previousSessionId, 'agy-s1')

    // Busy session returns 409 SESSION_BUSY
    const task = store.createTask({ roomId: 'main-group', originAgent: 'keith', targetAgent: 'dsh', prompt: 'busy' })
    store.run("UPDATE tasks SET exec_status='running' WHERE task_id=?", task.task_id)
    const busyRes = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'dsh', model: 'nth/deepseek-v4.1-flash', reasoningEffort: 'high' } })
    assert.equal(busyRes.result.status, 409)
    assert.equal(busyRes.result.code, 'SESSION_BUSY')
  } finally { cleanup() }
})

test('C3 new_session blocks on busy and clears binding when idle', async () => {
  const { store, ctrl, cleanup } = makeEnv()
  try {
    store.run("INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES('main-group','codex','codex-old','gpt-6.3-astra','C:\\\\docs',1000)")
    const task = store.createTask({ roomId: 'main-group', originAgent: 'keith', targetAgent: 'codex', prompt: 'run' })
    store.run("UPDATE tasks SET exec_status='running' WHERE task_id=?", task.task_id)

    const busy = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'new_session', roomId: 'main-group', agent: 'codex' } })
    assert.equal(busy.result.status, 409)
    assert.equal(busy.result.code, 'SESSION_BUSY')

    store.run("UPDATE tasks SET exec_status='completed' WHERE task_id=?", task.task_id)
    const ok = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'new_session', roomId: 'main-group', agent: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' } })
    assert.equal(ok.result.ok, true)
    assert.equal(ok.result.previousSessionId, 'codex-old')
    assert.equal(ok.result.sessionId, null)
    assert.equal(ok.result.model, 'gpt-6.3-astra@high')
    assert.equal(ok.result.readyForNewSession, true)
  } finally { cleanup() }
})

test('C4 high-risk approval rules, redaction, Muse self-approve block, and Keith two-step confirmation', async () => {
  const clock = { now: 1_700_000_000_000 }
  // 1. Default mode: allowHighRiskApprove=false
  {
    const { ctrl, cleanup } = makeEnv({ allowHighRiskApprove: false, clock })
    try {
      assert.deepEqual(classifyApprovalRisk({ summary: 'rm -rf temp' }).riskCategories, ['delete_file'])
      assert.deepEqual(classifyApprovalRisk({ summary: '修改系统设置注册表' }).riskCategories, ['system_settings'])
      assert.deepEqual(classifyApprovalRisk({ summary: 'open --remote-debugging-port=9222' }).riskCategories, ['debug_port'])
      assert.ok(!redactSummary('Bearer abcdef123456 C:\\Users\\Example\\secrets\\key.txt').includes('abcdef123456'))
      assert.ok(!redactSummary('C:\\Users\\Example\\secrets\\key.txt').includes('C:\\Users\\Example'))

      const ap = ctrl.createApproval({ roomId: 'main-group', agent: 'codex', actionType: 'shell', summary: 'Remove-Item C:\\Users\\Example\\secrets\\token.txt Bearer secret12345678' })
      assert.equal(ap.riskLevel, 'high')
      assert.deepEqual(ap.riskCategories, ['delete_file'])
      assert.ok(!ap.summary.includes('secret12345678'))

      const listRes = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'approval_list', roomId: 'main-group' } })
      assert.equal(listRes.result.approvals.length, 1)
      assert.equal(listRes.result.approvals[0].summaryHash, ap.summaryHash)

      // Disabled by default even for keith until enabled
      const blocked = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_step1' } })
      assert.equal(blocked.result.status, 403)
      assert.equal(blocked.result.code, 'HIGH_RISK_APPROVE_DISABLED')

      // Muse can escalate or reject
      const esc = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'escalate', reason: '需要老大确认' } })
      assert.equal(esc.result.ok, true)
      assert.equal(esc.result.approval.status, 'escalated')
    } finally { cleanup() }
  }

  // 2. Enabled mode: Muse still cannot approve high-risk; Keith must do two-step with TTL & one-time token
  {
    const { store, ctrl, cleanup } = makeEnv({ allowHighRiskApprove: true, clock })
    try {
      const ap = ctrl.createApproval({ roomId: 'main-group', agent: 'codex', actionType: 'debug', summary: '开启调试端口 9222' })
      const snap = collectBoardSyncSnapshot(store)
      assert.equal(snap.pendingApprovals.length, 1)

      // Muse without keithConfirmation cannot self-approve high-risk
      const museDeny = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_step1' } })
      assert.equal(museDeny.result.status, 403)
      assert.equal(museDeny.result.code, 'KEITH_CONFIRMATION_REQUIRED')

      // Muse with stale keithConfirmation rejected
      const staleKc = { channel: 'private_chat', messageId: 'dm-100', confirmedAt: clock.now - 700000, quote: '同意' }
      const museStale = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_step1', keithConfirmation: staleKc } })
      assert.equal(museStale.result.status, 400)
      assert.equal(museStale.result.code, 'KEITH_CONFIRMATION_EXPIRED')

      // Muse with valid keithConfirmation still cannot one-click approve
      const validKc = { channel: 'private_chat', messageId: 'dm-101', confirmedAt: clock.now - 5000, quote: 'Keith 私聊确认放行调试端口' }
      const museOneClick = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve', keithConfirmation: validKc } })
      assert.equal(museOneClick.result.status, 400)
      assert.equal(museOneClick.result.code, 'DOUBLE_CONFIRM_REQUIRED')

      // Muse relays Keith confirmation via two-step; tampering messageId in step2 is rejected
      const ms1 = await ctrl.executeControl({ owner: 'muse', payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_step1', keithConfirmation: validKc } })
      assert.equal(ms1.result.ok, true)
      assert.equal(ms1.result.approval.status, 'awaiting_confirm')
      const tampered = await ctrl.executeControl({
        owner: 'muse',
        payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_confirm', confirmToken: ms1.result.confirmToken, confirmAck: true, keithConfirmation: { ...validKc, messageId: 'dm-999' } },
      })
      assert.equal(tampered.result.status, 403)
      assert.equal(tampered.result.code, 'INVALID_CONFIRM_TOKEN')

      // Matching token & keithConfirmation completes approval with audit evidence
      const ms2 = await ctrl.executeControl({
        owner: 'muse',
        payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_confirm', confirmToken: ms1.result.confirmToken, confirmAck: true, keithConfirmation: validKc },
      })
      assert.equal(ms2.result.ok, true)
      assert.equal(ms2.result.approval.status, 'approved')
      assert.equal(ms2.evidence.keithConfirmation.messageId, 'dm-101')

      // Replay rejected
      const replay = await ctrl.executeControl({
        owner: 'muse',
        payload: { kind: 'control', action: 'approval_decide', approvalId: ap.approvalId, decision: 'approve_confirm', confirmToken: ms1.result.confirmToken, confirmAck: true, keithConfirmation: validKc },
      })
      assert.equal(replay.result.status, 409)
      assert.equal(replay.result.code, 'APPROVAL_FINALIZED')

      // Second high-risk approval: Keith direct two-step + expiry check
      const ap2 = ctrl.createApproval({ roomId: 'main-group', agent: 'codex', actionType: 'shell', summary: 'rm -rf old' })
      const oneClick = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap2.approvalId, decision: 'approve' } })
      assert.equal(oneClick.result.status, 400)
      assert.equal(oneClick.result.code, 'DOUBLE_CONFIRM_REQUIRED')

      const s1 = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap2.approvalId, decision: 'approve_step1' } })
      assert.equal(s1.result.ok, true)
      const wrongTok = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap2.approvalId, decision: 'approve_confirm', confirmToken: 'wrong', confirmAck: true } })
      assert.equal(wrongTok.result.status, 403)
      clock.now += 121000
      const expiredTok = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap2.approvalId, decision: 'approve_confirm', confirmToken: s1.result.confirmToken, confirmAck: true } })
      assert.equal(expiredTok.result.status, 410)
      assert.equal(expiredTok.result.code, 'CONFIRM_TOKEN_EXPIRED')

      const s1b = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap2.approvalId, decision: 'approve_step1' } })
      const s2 = await ctrl.executeControl({ owner: 'keith', payload: { kind: 'control', action: 'approval_decide', approvalId: ap2.approvalId, decision: 'approve_confirm', confirmToken: s1b.result.confirmToken, confirmAck: true } })
      assert.equal(s2.result.ok, true)
      assert.equal(s2.result.approval.status, 'approved')
    } finally { cleanup() }
  }
})

test('C5 idempotencyKey deduplicates replay, rejects conflict, and expiresAt rejects stale envelopes', async () => {
  const clock = { now: 1_700_000_000_000 }
  const { ctrl, cleanup } = makeEnv({ clock })
  try {
    const expired = await ctrl.executeControl({
      owner: 'muse',
      payload: { kind: 'control', action: 'approval_list', roomId: 'main-group', expiresAt: clock.now - 1000 },
    })
    assert.equal(expired.result.status, 400)
    assert.equal(expired.result.code, 'REQUEST_EXPIRED')

    const req = {
      owner: 'muse',
      payload: { kind: 'control', action: 'switch_model', roomId: 'main-group', agent: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high', idempotencyKey: 'idem-sw-1', requestId: 'r-1', expiresAt: clock.now + 60000 },
    }
    const r1 = await ctrl.executeControl(req)
    assert.equal(r1.result.ok, true)
    assert.equal(r1.result.deduplicated, undefined)

    const r2 = await ctrl.executeControl(req)
    assert.equal(r2.result.ok, true)
    assert.equal(r2.result.deduplicated, true)
    assert.equal(r2.result.model, 'gpt-6.3-astra@high')

    const conflict = await ctrl.executeControl({
      owner: 'muse',
      payload: { ...req.payload, reasoningEffort: 'low' },
    })
    assert.equal(conflict.result.status, 409)
    assert.equal(conflict.result.code, 'KEY_CONFLICT')
  } finally { cleanup() }
})
