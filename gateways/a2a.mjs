import { assertTenantAccess } from './tenant.mjs'

export function buildAgentCard({ baseUrl = 'http://127.0.0.1:18866', version = '4.0.0', agents = [] } = {}) {
  return {
    name: 'Agent Room', description: 'Dispatch and track tasks for registered agents',
    url: new URL('/gateways/a2a', baseUrl).href, version,
    capabilities: { streaming: true, pushNotifications: true },
    authentication: { schemes: ['bearer'] },
    defaultInputModes: ['text'], defaultOutputModes: ['text'],
    skills: agents.map(agent => {
      const id = agent.agentId ?? agent.agent_id
      const name = agent.displayName ?? agent.display_name ?? id
      return { id, name, description: 'Dispatch a task to ' + name, tags: [id] }
    }),
  }
}

function mapState(value) {
  switch (value) {
    case 'queued': return 'submitted'
    case 'claimed': case 'delivered': case 'accepted': case 'running': case 'cancel_requested': return 'working'
    case 'completed': case 'failed': return value
    case 'cancelled': case 'canceled': return 'canceled'
    default: return 'unknown'
  }
}

const actions = new Map([['tasks/send', 'task_dispatch'], ['tasks/get', 'task_status'], ['tasks/cancel', 'task_cancel']])
const tenant = row => row.tenant_id ?? row.tenantId ?? 'default'
const text = value => typeof value === 'string' && value.trim()
function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

export function createA2AGateway({ taskService, router, store, verifyToken, authorize,
  assertTenant = assertTenantAccess } = {}) {
  async function handleRpcRequest(request, { token } = {}) {
    const actor = token && await verifyToken(token)
    if (!actor?.agentId) fail(401, 'UNAUTHORIZED')
    const envelope = { jsonrpc: '2.0', id: request?.id ?? null }
    const error = (code, message) => ({ ...envelope, error: { code, message } })
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string')
      return error(-32600, 'Invalid Request')
    const action = actions.get(request.method)
    if (!action) return error(-32601, 'Method not found')
    const p = request.params
    if (!p || typeof p !== 'object' || Array.isArray(p)) return error(-32602, 'Invalid params')
    if (await authorize(actor, action, p) === false) fail(403, 'FORBIDDEN')
    if (p.tenantId != null) assertTenant(actor, p.tenantId)
    const sender = actor.agentId
    function result(task, id, roomId) {
      return { ...envelope, result: { id, roomId: task.room_id ?? task.roomId ?? roomId,
        status: { state: mapState(task.exec_status ?? task.execStatus) } } }
    }

    if (action === 'task_dispatch') {
      const roomId = p.roomId ?? p.sessionId
      const targetAgent = p.targetAgent ?? p.metadata?.targetAgent
      const parts = p.message?.parts
      const prompt = p.prompt ?? (Array.isArray(parts) &&
        parts.filter(part => part?.type === 'text' && text(part.text)).map(part => part.text).join('\n'))
      if (![roomId, targetAgent, prompt].every(text)) return error(-32602, 'Invalid dispatch')
      const submit = () => {
        const room = store.getRoom ? store.getRoom(roomId) : store.ensureRoom?.(roomId)
        const tenantId = room ? tenant(room) : p.tenantId ?? actor.tenantId ?? 'default'
        assertTenant(actor, tenantId)
        // This store creates tasks in default. Reject before submit can emit wakeups.
        if (store.ensureRoom && !store.getRoom && tenantId !== 'default')
          fail(403, 'TENANT_FORBIDDEN')
        const input = { sender, targetAgent, prompt, roomId, tenantId, idempotencyKey: p.idempotencyKey ?? p.id }
        const check = task => {
          const id = task.taskId ?? task.task_id
          if (!id) fail(409, 'TASK_NOT_CREATED')
          if (tenant(task) !== tenantId && (task.tenant_id != null || task.tenantId != null))
            fail(403, 'TENANT_FORBIDDEN')
          return result({ execStatus: 'queued', ...task }, id, roomId)
        }
        const task = taskService.submit(action, input, { actor: sender, authActor: actor })
        return task?.then ? task.then(check) : check(task)
      }
      // The local store and task service are synchronous. Roll back mismatched tenant defaults.
      try { return await (store.atomic ? store.atomic(submit) : submit()) }
      catch (err) {
        if (err.message === 'invalid dispatch') return error(-32602, 'Invalid dispatch')
        throw err
      }
    }

    const id = p.id ?? p.taskId
    if (!text(id)) return error(-32602, 'Invalid task ID')
    let task
    try { task = await store.getTask(id) }
    catch (err) { if (err.message !== 'missing task') throw err }
    if (!task) return error(-32001, 'Task not found')
    assertTenant(actor, tenant(task))
    if (action === 'task_cancel') {
      let response
      try { response = await router.cancelTask({ sender, taskId: id, reason: p.reason }) }
      catch (err) {
        if (err.message === 'forbidden') fail(403, 'FORBIDDEN')
        if (err.message === 'terminal task') fail(409, 'TERMINAL_TASK')
        throw err
      }
      const current = response?.exec_status || response?.execStatus ? response : await store.getTask(id)
      task = { ...task, ...current }
      assertTenant(actor, tenant(task))
    }
    return result(task, id)
  }
  return { handleRpcRequest }
}
