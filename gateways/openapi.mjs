export function buildOpenApiSpec({ serverUrl = 'http://127.0.0.1:18866', version = '4.0.0' } = {}) {
  const json = { 'application/json': { schema: { type: 'object' } } }
  function operation(summary, { body = false, anonymous = false, stream = false } = {}) {
    const content = stream ? { 'text/event-stream': { schema: { type: 'string' } } } : json
    return {
      summary,
      ...(anonymous ? { security: [] } : {}),
      ...(body ? { requestBody: { required: true, content: json } } : {}),
      responses: {
        200: { description: 'Success', content },
        401: { description: 'Unauthorized' },
        403: { description: 'Forbidden' },
      },
    }
  }
  const post = summary => operation(summary, { body: true })
  return {
    openapi: '3.1.0', info: { title: 'Agent Room', version },
    servers: [{ url: serverUrl }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/state': { get: operation('Read room state, messages and tasks') },
      '/api/rooms': { post: post('Create room') },
      '/api/post': { post: post('Post message') },
      '/api/deliveries': { get: operation('List message deliveries') },
      '/api/contracts': { get: operation('List contracts'), post: post('Create contract') },
      '/api/events': { get: operation('Subscribe to events', { stream: true }) },
      '/gateways/pairing/issue': { post: post('Issue pairing code') },
      '/gateways/pairing/redeem': { post: operation('Redeem pairing code', { anonymous: true, body: true }) },
      '/gateways/mcp': { post: post('Call MCP JSON-RPC') },
      '/gateways/webhooks': { get: operation('List webhooks'), post: post('Register webhook') },
      '/gateways/a2a': { post: post('Call A2A') },
      '/.well-known/agent.json': { get: operation('Read agent card', { anonymous: true }) },
    },
  }
}
