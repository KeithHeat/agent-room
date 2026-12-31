import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createEventBus } from '../core/event_bus.mjs'
import { createLeaseWorktree } from '../core/lease_worktree.mjs'
import { createCollabCenter } from '../core/collab_center.mjs'
import { createTaskContextService } from '../core/task_context.mjs'
import { createCampaignService } from '../core/campaigns.mjs'
import { createContractService } from '../core/contracts.mjs'
import { DEFAULT_PIPE_PATH, MAX_FRAME_BYTES, ensureBrokerKey, resolveAuthActor, ensureAgentKeys, authorize, deny, mailboxActor } from './auth.mjs'
import { createLocalDispatcher } from './dispatcher.mjs'
import { createAgentHeartbeats } from './scheduler.mjs'
import { createOutbox } from './outbox.mjs'
import { createTaskService } from './task_service.mjs'
import { createControlService } from './control_service.mjs'
import { startBoardHttpServer } from './board_http.mjs'
import { createOutboundClient, signedFetch } from '../cloud/outbound_client.mjs'
import { defaultDiagnosticLogger, installProcessDiagnostics, redactDiagText } from '../core/diagnostic_log.mjs'

export const BOARD_SYNC_LIMITS = Object.freeze({ rooms: 20, messagesPerRoom: 80, tasksPerRoom: 40, messages: 400, tasks: 200 })

const snapCache = new WeakMap()
export function collectBoardSyncSnapshot(store, limits = BOARD_SYNC_LIMITS) {
  const rev = store.revision?.(), key = `${limits.rooms}:${limits.messagesPerRoom}:${limits.tasksPerRoom}:${limits.messages}:${limits.tasks}`
  const prev = rev != null && snapCache.get(store)
  if (prev && prev.rev === rev && prev.key === key) return prev.snap

  const rooms = store.all("SELECT * FROM rooms WHERE status='active' ORDER BY created_at DESC, room_id DESC LIMIT ?", limits.rooms)
  if (!rooms.length) {
    const snap = { rooms, messages: [], tasks: [], bindings: [], pendingApprovals: [] }
    if (rev != null) snapCache.set(store, { rev, key, snap })
    return snap
  }
  let messages = [], tasks = [], bindings = []
  for (const r of rooms) {
    messages.push(...store.all("SELECT * FROM messages WHERE room_id=? AND msg_type NOT IN ('queue','dispatch','steer') ORDER BY msg_id DESC LIMIT ?", r.room_id, limits.messagesPerRoom).reverse())
    tasks.push(...store.all('SELECT * FROM tasks WHERE room_id=? ORDER BY created_at DESC, task_id DESC LIMIT ?', r.room_id, limits.tasksPerRoom))
    bindings.push(...store.all('SELECT room_id,agent,native_session_id,model,updated_at FROM topic_bindings WHERE room_id=?', r.room_id))
  }
  const pendingApprovals = store.all("SELECT approval_id,room_id,agent,action_type,summary,summary_hash,risk_level,risk_categories_json,status,confirm_expires_at,created_at,updated_at FROM approvals WHERE status IN ('pending','awaiting_confirm','escalated') ORDER BY created_at DESC LIMIT 50")
    .map((a) => ({
      approvalId: a.approval_id, roomId: a.room_id, agent: a.agent, actionType: a.action_type,
      summary: a.summary, summaryHash: a.summary_hash, riskLevel: a.risk_level,
      riskCategories: JSON.parse(a.risk_categories_json || '[]'), status: a.status,
      expiresAt: a.confirm_expires_at || null, createdAt: a.created_at, updatedAt: a.updated_at,
    }))
  if (messages.length > limits.messages) messages = messages.sort((a, b) => b.msg_id - a.msg_id).slice(0, limits.messages).sort((a, b) => a.msg_id - b.msg_id)
  if (tasks.length > limits.tasks) tasks = tasks.sort((a, b) => (b.created_at - a.created_at) || String(b.task_id).localeCompare(String(a.task_id))).slice(0, limits.tasks)
  const snap = { rooms, messages, tasks, bindings, pendingApprovals }
  if (rev != null) snapCache.set(store, { rev, key, snap })
  return snap
}

export const boardSyncSignature = (snap) => createHash('sha256').update(JSON.stringify({
  rooms: snap.rooms.map((r) => [r.room_id, r.title, r.status, r.wakeup_count, r.round_count]),
  messages: snap.messages.map((m) => m.msg_id),
  tasks: snap.tasks.map((t) => [t.task_id, t.exec_status, t.reply_status, t.updated_at]),
  bindings: (snap.bindings || []).map((b) => [b.room_id, b.agent, b.native_session_id, b.model, b.updated_at]),
  pendingApprovals: (snap.pendingApprovals || []).map((a) => [a.approvalId, a.status, a.updatedAt]),
})).digest('hex')

import { exportMemoryCandidate } from '../core/shared_knowledge.mjs'
export function startBrokerServer({
  mnemonDir, skillsDir, injectContext = true,
  baseDir = process.env.AGENT_ROOM_BASE_DIR || process.env.KEITH_BROKER_BASE_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  pipePath = DEFAULT_PIPE_PATH,
  authDir, dbPath, enableBoard = false, autoDispatch = true, createDispatcher = createLocalDispatcher, pushMuse,
  boardPort = Number(process.env.AGENT_ROOM_BOARD_PORT || process.env.KEITH_BROKER_BOARD_PORT || 18866), boardSyncIntervalMs = 8000, diagLog = defaultDiagnosticLogger,
  heartbeatIntervalMs, pipeHeartbeatMs, cloudHeartbeatMs, heartbeatNow = Date.now,
} = {}) {
  const dataDir = path.join(baseDir, 'data'), secretsDir = path.join(baseDir, 'secrets'), logsDir = path.join(baseDir, 'logs')
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(logsDir, { recursive: true })

  const { keyPath, key } = ensureBrokerKey(secretsDir)
  const store = createStore(dbPath || path.join(dataDir, 'broker.db'))
  const reconciledCount = store.reconcileOnStartup(store.instanceId)
  const leaseMgr = createLeaseWorktree(store)
  const eventBus = createEventBus()
  const router = createRouter(store, leaseMgr, {}, null, eventBus)
  const diag = (level, component, event, data = {}) => { try { diagLog?.[level]?.(component, event, data) } catch {} }
  const agentHeartbeats = createAgentHeartbeats({ store, now: heartbeatNow, pipeIntervalMs: pipeHeartbeatMs, cloudIntervalMs: cloudHeartbeatMs })
  const withCloudPresence = (push) => async (body) => {
    const res = await push(body)
    if (res?.ok === true && typeof res.clone === 'function') {
      try {
        if ((await res.clone().json())?.ok === true) agentHeartbeats.recordCloud({ force: true })
      } catch (err) { diag('warn', 'cloud_outbound', 'muse_presence_deferred', { code: 'CLOUD_ACK_UNREADABLE', error: redactDiagText(err?.message || err) }) }
    }
    return res
  }
  let cloudPushMuse = typeof pushMuse === 'function' ? withCloudPresence(pushMuse) : pushMuse
  const outbox = createOutbox({ store, router, diagLog, pushMuse: (b) => { if (!cloudPushMuse) throw Error('Muse transport unavailable'); return cloudPushMuse(b) } })
  let collabCenter = null
  const dispatcher = createDispatcher({ store, router, outbox, diagLog, mnemonDir, skillsDir, injectContext, schedulerOptions: { onWakeup: w => triggerCollabWakeup(w), heartbeats: agentHeartbeats, heartbeatIntervalMs }, onTaskCompleted: (id) => collabCenter?.onTaskCompleted(id), eventBus })
  const taskService = createTaskService({ mnemonDir, skillsDir, store, router, leaseMgr, dispatcher, outbox, autoDispatch, eventBus })
  const controlService = createControlService({
    store, diagLog,
    allowHighRiskApprove: process.env.AGENT_BROKER_ALLOW_HIGH_RISK_APPROVE !== '0',
  })
  const triggerCollabWakeup = (w) => {
    try { dispatcher.scheduler?.drainAll?.() } catch {}
    if (!w?.roomId || !w?.targetAgent) return { dispatched: false, reason: 'missing_target' }
    const sender = w.sender || 'keith'
    const posted = taskService.submit('room_post', {
      roomId: w.roomId,
      sender,
      content: w.content,
      mentions: [w.targetAgent],
      idempotencyKey: w.idempotencyKey,
    }, { actor: sender, override: sender === 'keith' })
    return { dispatched: true, msgId: posted.msgId, wakeups: posted.wakeups, taskIds: (posted.dispatched || []).map((d) => d.taskId).filter(Boolean) }
  }
  collabCenter = createCollabCenter({
    router, skillsDir, onReassign: agent => dispatcher.scheduler?.requestDrain(agent),
    postRoomMessage: p => taskService.submit('room_post', p, { actor: p.sender }),
    store, leaseMgr, onWakeup: triggerCollabWakeup, eventBus })
  const taskContextService = createTaskContextService({ store })
  const campaignService = createCampaignService({ store, taskService, eventBus })
  function writeCampaign(method, actor, payload, opts) {
    if (payload.dispatchCommand === true) authorize(opts.authActor, 'room_post', { sender: actor })
    return campaignService[method]({ ...payload, actor })
  }
  const contractService = createContractService({ store })

  const startedAt = Date.now(), logFile = path.join(logsDir, 'broker.log')
  const log = (lvl, msg) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} [${lvl}] ${msg}\n`, 'utf8') } catch {} }
  log('INFO', `Broker starting pid=${process.pid} pipe=${pipePath} reconciled=${reconciledCount}`)

  function authenticate(token, claimed) {
    const dir = authDir || process.env.AGENT_ROOM_AUTH_DIR || process.env.KEITH_BROKER_AUTH_DIR || path.join(process.env.LOCALAPPDATA || process.env.HOME, 'AgentRoom', 'auth')
    const auth = resolveAuthActor(token,claimed,ensureAgentKeys(dir),key)
    if (auth.legacy) diag('warn','broker_pipe','auth.legacy_key_used',{agent:auth.agentId})
    return auth
  }
  const handlers = {
    room_pause: (a,p,opts) => router.pauseRoom({roomId:p.roomId,reason:p.reason,...opts}),
    health: () => ({
      pid: process.pid, startedAt, reconciledCount, metrics: store.healthMetrics(),
      agents: store.all('SELECT agent,adapter_pipe,capabilities_json,last_heartbeat_at FROM agent_capabilities')
        .map((c) => ({ agent: c.agent, adapterPipe: c.adapter_pipe, capabilities: JSON.parse(c.capabilities_json), lastHeartbeatAt: c.last_heartbeat_at })),
    }),
    register_adapter: (a, p) => {
      const target = a, at = Date.now()
      store.run('INSERT INTO agent_capabilities(agent,adapter_pipe,capabilities_json,last_heartbeat_at) VALUES(?,?,?,?) ON CONFLICT(agent) DO UPDATE SET adapter_pipe=excluded.adapter_pipe,capabilities_json=excluded.capabilities_json,last_heartbeat_at=excluded.last_heartbeat_at', target, p.adapterPipe || null, JSON.stringify(p.capabilities || {}), at)
      return { registered: target, at }
    },
    room_post: (a, p, opts) => taskService.submit('room_post', { ...p, sender: a }, opts),
    task_dispatch: (a, p, opts) => taskService.submit('task_dispatch', { ...p, sender: a }, opts),
    room_read: (a, p) => ({ messages: router.readIncrementalMessages({ ...p, agent: a }) }),
    task_inject: (a, p) => router.injectTask({ ...p, sender: a }),
    task_cancel: (a, p) => router.cancelTask({ ...p, sender: a }),
    task_status: (_, p) => ({ task: store.getTask(p.taskId), events: store.all('SELECT * FROM task_events WHERE task_id=? ORDER BY event_id ASC', p.taskId) }),
    record_event: (_, p) => {
      const task = store.atomic(() => {
        const t = store.recordEvent(p.taskId, p.eventType, p.evidence, p.resultText ?? null)
        return p.eventType === 'completed' ? store.queueReply(t.task_id, p.evidence) : t
      })
      if (p.eventType === 'completed') { outbox.requestFlush(); dispatcher.scheduler?.drainAll(); try { collabCenter.onTaskCompleted(p.taskId) } catch {} }
      return task
    },
    add_dependency: (_, p) => { router.addDependency(p.waiterTaskId, p.blockerTaskId); return { ok: true } },
    acquire_lease: (a, p) => ({ acquired: leaseMgr.acquireOrRenewLease({ ...p, agent: a }) }),
    failover_host: (a, p) => ({ acquired: leaseMgr.failoverHost({ ...p, agent: a }) }),
    reserve_worktree: (_, p) => ({ worktreePath: leaseMgr.reserveWorktree(p) }),
    release_worktree: (_, p) => ({ released: leaseMgr.releaseWorktree(p) }),
    bind_session: (a, p) => {
      const target = a
      store.run('INSERT INTO topic_bindings(room_id,agent,native_session_id,model,workspace_cwd,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(room_id,agent) DO UPDATE SET native_session_id=excluded.native_session_id,model=coalesce(excluded.model,topic_bindings.model),workspace_cwd=coalesce(excluded.workspace_cwd,topic_bindings.workspace_cwd),updated_at=excluded.updated_at',
        p.roomId, target, p.nativeSessionId, p.model || null, p.workspaceCwd || null, Date.now())
      return { bound: true, roomId: p.roomId, agent: target, nativeSessionId: p.nativeSessionId }
    },
    collab_overview: (_, p) => collabCenter.getOverview({ now: p?.now ?? undefined, roomId: p?.roomId }),
    campaign_create: (a,p,opts) => writeCampaign('createCampaign', a,p,opts),
    campaign_update: (a,p,opts) => writeCampaign('updateCampaign', a,p,opts),
    campaign_list: (_,p) => ({ campaigns: campaignService.listCampaigns(p) }),
    write_claim: (a, p) => collabCenter.claimWrite({ ...p, actor: a }),
    write_handoff: (a, p) => collabCenter.handoffWrite({ ...p, actor: a }),
    write_release: (a, p) => collabCenter.releaseWrite({ ...p, actor: a }),
    write_list: (_, p) => ({ claims: collabCenter.listClaims(p || {}) }),
    task_deliver: (a, p) => collabCenter.submitDelivery({ ...p, actor: a }),
    task_review: (a, p) => collabCenter.submitReview({ ...p, actor: a }),
    help_request: (a, p) => collabCenter.requestHelp({ ...p, actor: a }),
    help_resolve: (a, p) => collabCenter.resolveHelp({ ...p, actor: a }),
    write_wait: (a, p) => collabCenter.waitForClaim({ ...p, actor: a }),
    decision_submit: (a, p) => collabCenter.submitDecision({ ...p, actor: a }),
    decision_decide: (a, p) => collabCenter.decideDecision({ ...p, actor: a }),
    broadcast_ack: (a, p) => collabCenter.ackBroadcast({ ...p, actor: a }),
    issue_report: (a, p) => collabCenter.reportIssue({ ...p, actor: a }),
    issue_manage: (a, p) => collabCenter.manageIssue({ ...p, actor: a }),
    collab_recommend: (_, p) => collabCenter.recommendAssignee(p || {}),
    collab_profile_update: (a, p) => collabCenter.updateAgentProfile({ ...p, actor: a }),
    collab_takeover: (a, p) => collabCenter.takeoverTask({ ...p, actor: a }),
    approval_decide: (a, p) => controlService.decideApproval(a, p),
    session_list: (_, p) => ({ bindings: p.roomId ? store.all('SELECT * FROM topic_bindings WHERE room_id=?', p.roomId) : store.all('SELECT * FROM topic_bindings ORDER BY updated_at DESC LIMIT 100') }),
    task_context_set: (a, p) => taskContextService.upsertTaskContext({ ...p, actor: a }),
    task_context_get: (_, p) => {
      const context = taskContextService.getTaskContext(p.taskId)
      const injection = taskContextService.buildContextInjection(p.taskId)
      return p.includeInjection === true ? { context, injection, injectionText: injection } : { context, injection }
    },
    contract_create: (a, p) => contractService.createContract({ ...p, owner: a, actor: a }),
    contract_update: (a, p) => contractService.updateContract({ ...p, actor: a }),
    contract_freeze: (a, p) => contractService.freezeContract({ ...p, actor: a }),
    contract_get: (_, p) => ({ contract: contractService.getContract(p.contractId, p.version ?? null) }),
    contract_list: (_, p) => ({ contracts: contractService.listContracts(p || {}) }),
    write_extend: (a, p) => collabCenter.extendClaim({ ...p, actor: a }),
    write_conflicts: (a, p) => ({ conflicts: collabCenter.listConflicts({ ...p, actor: a }) }),
    message_deliveries: (_, p) => ({ deliveries: store.listMessageDeliveries(p || {}) }),
    task_collab_state: (a, p) => collabCenter.setTaskCollabState({ ...p, actor: a }),
    task_intervene: (a,p,opts) => collabCenter.interveneTask({ ...p, actor:a },opts.authActor),
    memory_candidate_list: (_,p) => ({ candidates: store.listMemoryCandidates(p) }),
    memory_candidate_export: (_,p,opts) => exportMemoryCandidate(store,p.candidateId,opts.authActor,{mnemonDir}),
    review_gate_record: (a,p,opts) => collabCenter.recordGateVerdict({ ...p, actor:a },opts.authActor),
    review_gate_list: (_, p) => ({ taskId: p?.taskId, gates: collabCenter.listReviewGates(p?.taskId, { commitHash: p?.commitHash ?? p?.commit ?? null }) }),
    agent_register: (a, p) => {
      if (p?.agentId && p.agentId !== a && a !== 'keith') deny('FORBIDDEN_IMPERSONATION')
      return store.registerAgent({ ...(p || {}), agentId: p?.agentId ?? a })
    },
    agent_list: (_, p) => ({ agents: store.listAgents({ status: p?.status === 'all' ? null : (p?.status ?? 'active'), kind: p?.kind ?? null, tenantId: p?.tenantId ?? null }) }),
  }

  const server = net.createServer((socket) => {
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (Buffer.byteLength(buf, 'utf8') > MAX_FRAME_BYTES) return socket.end('{"ok":false,"error":{"code":"FRAME_TOO_LARGE","message":"Max 4MB"}}\n')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
        if (!line) continue
        let req
        try { req = JSON.parse(line) } catch { socket.write('{"ok":false,"error":{"code":"BAD_JSON","message":"Invalid JSON"}}\n'); continue }
        const id = req.id || null
        const actionStartedAt = Date.now()
        try {
          const auth = authenticate(req.auth,req.agent)
          const payload = req.payload || {}
          const adminCommand = req.action === 'task_intervene' && auth.scopes?.includes('control:admin')
          const opts = authorize(auth,adminCommand ? 'board_admin' : req.action,payload)
          if (['antigravity','codex','dsh','muse'].includes(auth.agentId)) agentHeartbeats.recordPipe(auth.agentId)
          const fn = Object.hasOwn(handlers,req.action) && handlers[req.action]
          if (!fn) throw Object.assign(new Error(`Unknown action: ${req.action}`), { code: 'UNKNOWN_ACTION' })
          socket.write(JSON.stringify({ id, ok: true, data: fn(auth.agentId, payload,opts) }) + '\n')
        } catch (err) {
          const prompts = [req?.payload?.prompt, req?.payload?.content].filter((v) => typeof v === 'string' && v)
          diag('error', 'broker_pipe', err.status===403?'auth.impersonation_blocked':'pipe_action_failed', { operation: req.action || 'unknown', method: 'pipe', route: req.action || 'pipe', status: null, code: err.code || 'ACTION_ERROR', durationMs: Math.max(0, Date.now() - actionStartedAt), error: redactDiagText(err.message || err, { secrets: [key], omit: prompts }) })
          log('ERROR', `Action failed action=${req.action} err=${err.message}`)
          socket.write(JSON.stringify({ id, ok: false, error: { status: err.status, code: err.code || 'ACTION_ERROR', message: err.message } }) + '\n')
        }
      }
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipePath, async () => {
      if (autoDispatch) dispatcher.scheduler?.start()
      log('INFO', `Broker listening on ${pipePath}`)
      let board = null, stopOutbound = null, stopSyncTimer = null
      if (enableBoard) {
        try { board = await startBoardHttpServer({ mnemonDir, skillsDir, authenticate, store, router, dispatcher, taskService, controlService, port: boardPort, diagLog, collabCenter, campaignService, taskContextService, contractService, eventBus }); log('INFO', `Board UI listening on ${board.url}`) }
        catch (err) { diag('error', 'broker_http', 'board_start_failed', { code: err?.code || 'BOARD_START_FAILED', error: redactDiagText(err?.message || err, { secrets: [key] }) }); log('ERROR', `Board UI failed to bind port ${boardPort}: ${err.message}`) }
      }
      const cfgPath = path.join(baseDir, 'cloud', 'config.json'), secPath = path.join(secretsDir, 'cloud-secrets.json')
      if (fs.existsSync(cfgPath) && fs.existsSync(secPath)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')), pcSecret = JSON.parse(fs.readFileSync(secPath, 'utf8'))?.secrets?.['pc-broker']
          if (cfg.mailboxUrl && pcSecret) {
            cloudPushMuse = withCloudPresence((body) => signedFetch({ baseUrl: cfg.mailboxUrl, method: 'POST', path: '/v1/muse/enqueue', body, agent: 'pc-broker', secret: pcSecret, fetchImpl: (req) => fetch(req, { signal: AbortSignal.timeout(10000) }) }))
            let lastSyncRev = -1, lastSyncSig = '', syncInFlight = false
            const syncBoardNow = async () => {
              if (syncInFlight) return
              const curRev = store.revision()
              if (curRev === lastSyncRev) return
              syncInFlight = true
              try {
                const snap = collectBoardSyncSnapshot(store), sig = boardSyncSignature(snap)
                if (sig === lastSyncSig) { lastSyncRev = curRev; return }
                const r = await signedFetch({ baseUrl: cfg.mailboxUrl, method: 'POST', path: '/v1/board/sync', body: snap, agent: 'pc-broker', secret: pcSecret })
                if (r.ok) { lastSyncSig = sig; lastSyncRev = curRev }
              } catch (err) { diag('warn', 'cloud_sync', 'cloud_sync_failed', { code: err?.code || 'SYNC_FAILED', error: redactDiagText(err?.message || err) }); log('WARN', `Board sync error: ${err.message}`) }
              finally { syncInFlight = false }
            }
            if (enableBoard) { stopSyncTimer = setInterval(syncBoardNow, Math.max(50, Number(boardSyncIntervalMs) || 8000)).unref(); syncBoardNow() }
            stopOutbound = createOutboundClient({
              baseUrl: cfg.mailboxUrl, secret: pcSecret, brokerPipe: pipePath, brokerKey: key,
              executePayload: async (item) => {
                const authActor = mailboxActor(cfg.mailboxUrl,item?.owner,diag)
                const opts = authorize(authActor,item.payload?.kind==='control'?'cloud_control':'room_post',item.payload)
                if (item.payload?.action==='recover_session') deny('FORBIDDEN')
                if (item?.payload?.kind === 'control') {
                  const res = await controlService.executeControl({...item,...opts})
                  syncBoardNow().catch(() => {})
                  return res
                }
                const posted = taskService.submitCloud(item,opts)
                if (item.owner === 'muse') {
                  try { agentHeartbeats.recordCloud({ force: true }) } catch (err) { diag('warn', 'cloud_outbound', 'muse_presence_deferred', { code: err?.code || 'HEARTBEAT_FAILED', error: redactDiagText(err?.message || err) }) }
                }
                const dispatchRes = dispatcher.dispatchWakeups(posted), tok = Symbol('t')
                const roomId = item.payload.roomId.trim()
                const settled = await Promise.race([dispatchRes.waitAll(), new Promise((r) => setTimeout(() => r(tok), 50000).unref())])
                const replies = settled === tok ? dispatchRes.dispatched.map((d) => {
                  try { const t = store.getTask(d.taskId); return { agent: d.agent, taskId: d.taskId, status: t.exec_status, text: t.result_text || '(仍在执行中，稍后可查 /board)' } }
                  catch { return { agent: d.agent, taskId: d.taskId, status: 'running', text: '' } }
                }) : settled
                return { status: 'completed', result: { roomId, msgId: posted.msgId, dispatched: dispatchRes.dispatched, replies }, evidence: { pid: process.pid, raw_event_id: `cloud-dispatch:${posted.msgId}`, timestamp: Date.now() } }
              },
            }).startLoop({ intervalMs: cfg.pollIntervalMs || 4000, onPollSuccess: () => { agentHeartbeats.recordCloud() }, onError: (err) => { diag(err?.status >= 500 || err?.httpStatus >= 500 ? 'error' : 'warn', 'cloud_outbound', 'outbound_poll_failed', { status: typeof err?.httpStatus === 'number' ? err.httpStatus : (typeof err?.status === 'number' ? err.status : null), code: err?.code || 'OUTBOUND_POLL_FAILED', error: redactDiagText(err?.message || err) }); log('WARN', `Outbound poll error: ${err.message}`) } })
            log('INFO', `Outbound cloud poller active -> ${cfg.mailboxUrl}`)
          }
        } catch (err) { diag('error', 'cloud_outbound', 'outbound_start_failed', { code: err?.code || 'OUTBOUND_START_FAILED', error: redactDiagText(err?.message || err) }); log('ERROR', `Failed to start outbound poller: ${err.message}`) }
      }
      outbox.start()
      resolve({
        outbox, taskService, controlService, pipePath, keyPath, key, store, router, leaseMgr, collabCenter, dispatcher, board, eventBus, campaignService,
        close: () => new Promise((res) => {
          stopOutbound?.()
          if (stopSyncTimer) clearInterval(stopSyncTimer)
          const done = () => server.close(async () => { await dispatcher.scheduler?.stop(); await outbox.stop(); store.close(); res() })
          board ? board.close().then(done, done) : done()
        }),
      })
    })
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  installProcessDiagnostics()
  startBrokerServer({ enableBoard: true }).catch((err) => {
    try { defaultDiagnosticLogger.error('broker_process', 'fatal_startup', { code: err?.code || 'START_FAILED', error: redactDiagText(err?.message || err) }) } catch {}
    console.error('[Broker Fatal]', err); process.exit(1)
  })
}
