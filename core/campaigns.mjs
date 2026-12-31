import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}
const text = s => typeof s === 'string' && s.trim()
const fields = ['title', 'goal', 'coordinatorAgent', 'status', 'currentPhaseKey', 'phases']
const states = ['pending', 'running', 'reviewing', 'changes_requested', 'blocked', 'completed', 'archived']

function normalizePhases(phases, merge) {
  function check(items) {
    if (!Array.isArray(items) || items.some(x => !text(x?.key) || !text(x.title) ||
        (x.status != null && !states.includes(x.status))) ||
        new Set(items.map(x => x.key)).size !== items.length) fail(400, 'INVALID_CAMPAIGN_PLAN')
  }
  check(phases)
  if (merge && !phases.some(p => p.key === merge.phaseKey)) fail(400, 'INVALID_PHASE')
  return phases.map(p => {
    const steps = structuredClone(p.steps ?? [])
    check(steps)
    if (merge && merge.phaseKey === p.key) {
      const index = steps.findIndex(s => s.key === merge.step?.key)
      if (index < 0) steps.push(merge.step)
      else steps[index] = { ...steps[index], ...merge.step }
      check(steps)
    }
    return { ...p, status: p.status ?? 'pending', steps: steps.map(s => ({ ...s, status: s.status ?? 'pending' })) }
  })
}

function changes(before, after, merge) {
  const diff = []
  function compare(path, a, b) {
    if (!isDeepStrictEqual(a, b)) diff.push({ field: path, from: a ?? null, to: b ?? null })
  }
  function plan(path, a, b) {
    const old = new Map(a.map(item => [item.key, item]))
    const next = new Map(b.map(item => [item.key, item]))
    compare(path + '.order', [...old.keys()], [...next.keys()])
    for (const key of new Set([...old.keys(), ...next.keys()])) {
      const x = old.get(key), y = next.get(key), name = path + '.' + key
      if (!x || !y) compare(name, x, y)
      else for (const field of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (field === 'steps') plan(name + '.steps', x.steps, y.steps)
        else compare(name + '.' + field, x[field], y[field])
      }
    }
  }
  for (const field of fields) {
    if (field === 'phases') plan(field, before.phases, after.phases)
    else compare(field, before[field], after[field])
  }
  if (merge) diff.push({ field: 'mergeStep', phaseKey: merge.phaseKey, to: merge.step })
  return diff
}

function taskState(task, gates) {
  const commit = task.delivery_commit?.toLowerCase() ?? gates.find(g => g.status !== 'invalidated')?.commit_hash
  const verdicts = gates.filter(g => g.status !== 'invalidated' && g.commit_hash === commit)
  if (verdicts.some(g => ['failed','changes_requested'].includes(g.status)) ||
      [task.delivery_status,task.collab_state].includes('changes_requested')) return 'changes_requested'
  if (verdicts.length) return ['self_test','independent_review','integration_review','final_approval']
    .every(stage => verdicts.some(g => g.stage === stage && g.status === 'passed')) ? 'completed' : 'reviewing'
  if (task.collab_state === 'blocked' || ['failed','cancelled','unknown'].includes(task.exec_status)) return 'blocked'
  if (task.delivery_status === 'pending_review' || ['reviewing','pending_review'].includes(task.collab_state)) return 'reviewing'
  if (task.exec_status === 'completed' || ['accepted','integrated'].includes(task.collab_state)) return 'completed'
  return task.exec_status === 'queued' ? 'pending' : 'running'
}

function aggregate(items, fallback) {
  const active = items.filter(s => s.status !== 'archived')
  if (!active.length || fallback === 'archived') return fallback
  if (active.every(s => s.status === 'completed')) return 'completed'
  return ['changes_requested','blocked','running','reviewing'].find(state => active.some(s => s.status === state))
    ?? (active.some(s => s.status === 'completed') ? 'running' : 'pending')
}

export function createCampaignService({ store, taskService = null, eventBus = null, now = Date.now } = {}) {
  function syncFromTasks(campaign) {
    if (!campaign) return null
    const rows = store.all('SELECT task_id,phase_key,step_key,exec_status,collab_state,delivery_status,delivery_commit FROM tasks WHERE campaign_id=? AND room_id=? ORDER BY created_at DESC,queue_seq DESC',
      campaign.campaignId, campaign.roomId)
    const gates = store.all('SELECT g.task_id,g.stage,g.status,g.commit_hash FROM review_gates g JOIN tasks t ON t.task_id=g.task_id WHERE t.campaign_id=? AND t.room_id=? ORDER BY g.updated_at DESC,g.rowid DESC',
      campaign.campaignId, campaign.roomId)
    const phases = campaign.phases.map(p => {
      const steps = p.steps.map(s => {
        const linked = rows.filter(t => t.phase_key === p.key && t.step_key === s.key)
        if (!linked.length || s.status === 'archived') return s
        const tasks = linked.map(task => {
          const reviews = gates.filter(g => g.task_id === task.task_id)
          return { taskId: task.task_id, status: taskState(task, reviews),
            reviewGates: reviews.map(g => ({ stage: g.stage, status: g.status, commitHash: g.commit_hash })) }
        })
        return { ...s, ...tasks[0], tasks, status: aggregate(tasks, 'pending') }
      })
      return { ...p, steps, status: aggregate(steps, p.status) }
    })
    const steps = phases.filter(p => p.status !== 'archived').flatMap(p => p.steps).filter(s => s.status !== 'archived')
    const progressPct = steps.length ? Math.round(100 * steps.filter(s => s.status === 'completed').length / steps.length)
      : campaign.status === 'completed' ? 100 : 0
    return { ...campaign, phases, progressPct }
  }

  function dispatch(c, input, diff) {
    if (input.dispatchCommand !== true) return null
    if (!taskService?.submit) fail(503, 'COMMAND_DISPATCH_UNAVAILABLE')
    const targetAgent = input.commandTarget || c.coordinatorAgent
    if (store.getAgent(targetAgent)?.status !== 'active') fail(400, 'INVALID_COMMAND_TARGET')
    const summary = diff ? '变更：' + JSON.stringify(diff) : '目标：' + c.goal + '\n阶段规划：' + JSON.stringify(c.phases)
    const content = ['@' + targetAgent + ' 请执行长任务《' + c.title + '》 ' + c.campaignId + ' v' + c.version,
      summary, input.changeNote].filter(Boolean).join('\n')
    const sent = taskService.submit('room_post', {
      roomId: c.roomId, sender: input.actor, mentions: [targetAgent], content, wake: true,
      idempotencyKey: 'campaign:' + c.campaignId + ':' + c.version,
    }, { actor: input.actor })
    const delivery = sent.dispatched?.find(d => d.agent === targetAgent)
    const taskId = delivery?.taskId ?? sent.taskId ?? null
    if (!sent.msgId || (!taskId && !delivery?.wake)) fail(409, 'COMMAND_NOT_DISPATCHED')
    return { msgId: sent.msgId, taskId, targetAgent, wakeupFeedback: sent.wakeupFeedback ?? [] }
  }

  function write(input, create) {
    const timestamp = now()
    const campaignId = input.campaignId ?? (create ? 'camp-' + timestamp + '-' + randomUUID() : null)
    if (!text(campaignId) || !text(input.actor)) fail(400, 'INVALID_CAMPAIGN')
    const result = store.atomic(() => {
      const old = store.getCampaign(campaignId)
      if (create && old) fail(409, 'CAMPAIGN_EXISTS')
      if (!create && !old) fail(404, 'CAMPAIGN_NOT_FOUND')
      const row = { ...(old ?? { campaignId, roomId: input.roomId, createdBy: input.actor,
        status: 'active', goal: '', phases: [], currentPhaseKey: null }), updatedAt: timestamp, version: (old?.version ?? 0) + 1 }
      for (const field of fields) if (input[field] !== undefined) row[field] = input[field]
      if (!text(row.title) || !text(row.roomId) || typeof row.goal !== 'string' ||
          !['active','paused','completed','archived'].includes(row.status)) fail(400, 'INVALID_CAMPAIGN')
      if (!text(row.coordinatorAgent) || (row.coordinatorAgent !== 'keith' &&
          store.getAgent(row.coordinatorAgent)?.status !== 'active')) fail(400, 'INVALID_COORDINATOR')
      row.phases = normalizePhases(row.phases, input.mergeStep)
      if (row.currentPhaseKey != null && !row.phases.some(p => p.key === row.currentPhaseKey)) fail(400, 'INVALID_PHASE')
      const diff = old ? changes(old, row, input.mergeStep) : null
      const campaign = store.saveCampaign(row)
      if (input.phases !== undefined || input.mergeStep) for (const phase of row.phases) for (const step of phase.steps) {
        if (step.taskId) store.linkTaskToCampaign(step.taskId, { campaignId, phaseKey: phase.key, stepKey: step.key })
      }
      const commandReceipt = dispatch(campaign, input, diff)
      return { ok: true, campaign: syncFromTasks(campaign), diff, commandReceipt }
    })
    const { roomId, version } = result.campaign
    const tenantId = store.get('SELECT tenant_id FROM rooms WHERE room_id=?', roomId)?.tenant_id ?? 'default'
    eventBus?.emit('campaign.changed', { campaignId, roomId, version, action: create ? 'created' : 'updated' }, { roomId, tenantId })
    return result
  }
  return {
    createCampaign: input => write(input, true),
    updateCampaign: input => write(input, false),
    syncFromTasks,
    getCampaign: id => syncFromTasks(store.getCampaign(id)),
    listCampaigns: options => store.listCampaigns(options).map(syncFromTasks),
  }
}
