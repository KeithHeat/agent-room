import { assertTenantAccess } from './tenant.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function createRemoteMcpGateway({
  verifyToken, authorize, tools = [], callAction, assertTenant = assertTenantAccess,
} = {}) {
  async function handleRpcRequest(request, { token, tenantId } = {}) {
    const actor = token && await verifyToken(token)
    if (!actor?.agentId) throw Object.assign(new Error('UNAUTHORIZED'), { status: 401, code: 'UNAUTHORIZED' })
    const envelope = { jsonrpc: '2.0', id: request?.id ?? null }
    const error = (code, message) => ({ ...envelope, error: { code, message } })
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string')
      return error(-32600, 'Invalid Request')
    await assertTenant(actor, tenantId ?? actor.tenantId)
    async function check(name, args) {
      if (await authorize(actor, name, args) === false)
        throw Object.assign(new Error('FORBIDDEN'), { status: 403, code: 'FORBIDDEN' })
    }
    switch (request.method) {
      case 'initialize':
        return { ...envelope, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} },
          serverInfo: { name: 'agent-room', version: '4.0.0' } } }
      case 'tools/list': {
        const visible = []
        for (const tool of tools) {
          try {
            await check(tool.name, {})
            visible.push(tool)
          } catch (err) {
            if (err.status !== 403) throw err
          }
        }
        return { ...envelope, result: { tools: visible } }
      }
      case 'tools/call': {
        const { name, arguments: args = {} } = request.params ?? {}
        if (!object(args) || !tools.some(tool => tool.name === name))
          return error(-32602, 'Invalid tool or arguments')
        await check(name, args)
        if (args.tenantId != null) await assertTenant(actor, args.tenantId)
        const data = await callAction(name, actor, args)
        return { ...envelope, result: { content: [{ type: 'text', text: JSON.stringify(data ?? null) }],
          ...(object(data) ? { structuredContent: data } : {}), isError: data?.ok === false } }
      }
      default: return error(-32601, 'Method not found')
    }
  }
  return { handleRpcRequest }
}
