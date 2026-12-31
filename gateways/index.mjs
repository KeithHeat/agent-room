import { createPairingService } from './pairing.mjs'
import { createRemoteMcpGateway } from './remote_mcp.mjs'
import { createWebhookGateway } from './webhook.mjs'
import { buildOpenApiSpec } from './openapi.mjs'
import { buildAgentCard, createA2AGateway } from './a2a.mjs'
import { assertTenantAccess } from './tenant.mjs'

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

export function createGatewaysRuntime({ store, router, taskService, eventBus, authenticate, authorize,
  baseUrl, tools, callAction, fetchImpl } = {}) {
  const pairing = createPairingService()
  const verifyToken = pairing.verifyGatewayToken
  const remoteMcp = createRemoteMcpGateway({ verifyToken, authorize, tools, callAction })
  const webhooks = createWebhookGateway({ eventBus, fetchImpl })
  const a2a = createA2AGateway({ taskService, router, store, verifyToken, authorize })

  async function handleGatewayHttp({ method, pathname, headers = {}, readBody, json }) {
    const route = method + ' ' + pathname
    const header = headers.get?.('authorization') ?? headers.authorization ?? headers.Authorization
    const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1]
    async function respond(value) {
      await json(200, value)
      return true
    }
    async function handle() {
      switch (route) {
        case 'GET /.well-known/agent.json':
          return respond(buildAgentCard({ baseUrl, agents: await store.listAgents() }))
        case 'GET /gateways/openapi.json':
          return respond(buildOpenApiSpec({ serverUrl: baseUrl }))
        case 'POST /gateways/pairing/issue': {
          const admin = token && await authenticate(token)
          if (!admin?.agentId) fail(401, 'UNAUTHORIZED')
          if (admin.legacy || !Array.isArray(admin.scopes) || !admin.scopes.includes('control:admin') ||
              await authorize(admin, 'board_admin', {}) === false) fail(403, 'FORBIDDEN')
          const body = await readBody()
          const tenantId = body.tenantId ?? admin.tenantId ?? 'default'
          assertTenantAccess(admin, tenantId)
          return respond({ ok: true, ...pairing.issuePairingCode({ ...body, tenantId, issuedBy: admin.agentId }) })
        }
        case 'POST /gateways/pairing/redeem': {
          const { code, deviceLabel } = await readBody()
          return respond({ ok: true, ...pairing.redeemPairingCode(code, { deviceLabel }) })
        }
        case 'POST /gateways/mcp':
        case 'POST /gateways/a2a': {
          const gateway = pathname === '/gateways/mcp' ? remoteMcp : a2a
          if (!token) fail(401, 'UNAUTHORIZED')
          return respond(await gateway.handleRpcRequest(await readBody(), { token }))
        }
      }

      const remove = /^DELETE \/gateways\/webhooks\/([^/]+)$/.exec(route)
      if (!remove && !['GET /gateways/webhooks', 'POST /gateways/webhooks',
        'GET /gateways/webhooks/dead-letters'].includes(route)) return false
      const authActor = verifyToken(token)
      if (!authActor) fail(401, 'UNAUTHORIZED')
      const action = method === 'GET' ? 'room_read' : 'webhook_write'
      if (await authorize(authActor, action, {}) === false) fail(403, 'FORBIDDEN')
      const options = { authActor, tenantId: authActor.tenantId }
      if (remove) return respond({ ok: true, removed: webhooks.removeWebhook(remove[1], options) })
      if (method === 'POST') {
        const body = await readBody()
        const webhook = webhooks.registerWebhook({ ...body, tenantId: body.tenantId ?? authActor.tenantId,
          actor: authActor })
        return respond({ ok: true, webhook })
      }
      if (pathname.endsWith('/dead-letters'))
        return respond({ ok: true, deadLetters: webhooks.listDeadLetters(options) })
      return respond({ ok: true, webhooks: webhooks.listWebhooks(options) })
    }
    try { return await handle() }
    catch (err) {
      if (!Number.isInteger(err.status) || err.status < 400 || err.status > 599) throw err
      const code = err.code ?? 'GATEWAY_ERROR'
      await json(err.status, { ok: false, code, error: code })
      return true
    }
  }
  return { pairing, remoteMcp, webhooks, a2a, handleGatewayHttp, close: webhooks.close }
}
