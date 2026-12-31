import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { assertTenantAccess, filterByTenant, normalizeTenantId } from './tenant.mjs'

export function signWebhookPayload(rawBody, secret) {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
}

export function verifyWebhookSignature(rawBody, secret, signatureHeader) {
  if (typeof signatureHeader !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader)) return false
  return timingSafeEqual(Buffer.from(signWebhookPayload(rawBody, secret)), Buffer.from(signatureHeader.toLowerCase()))
}

export function createWebhookGateway({
  eventBus, fetchImpl = fetch, maxAttempts = 3, baseBackoffMs = 50, sleepImpl = sleep,
} = {}) {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isFinite(baseBackoffMs) || baseBackoffMs < 0) throw new RangeError('Invalid retry settings')
  const hooks = new Map()
  const deadLetters = []
  const pending = new Set()

  function registerWebhook({ url, secret, events = ['*'], tenantId = 'default', actor }) {
    tenantId = normalizeTenantId(tenantId)
    // Bare agent IDs carry no tenant or administrator grants.
    assertTenantAccess(typeof actor === 'string' ? { agentId: actor } : actor, tenantId)
    const endpoint = URL.canParse(url) && new URL(url)
    if (!endpoint || endpoint.username || endpoint.password ||
        !(endpoint.protocol === 'https:' ||
          (endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname))) ||
        typeof secret !== 'string' || !secret.trim() || !Array.isArray(events) ||
        !events.length || !events.every(e => typeof e === 'string' && e.length))
      throw Object.assign(new Error('INVALID_WEBHOOK'), { status: 400, code: 'INVALID_WEBHOOK' })
    const hook = Object.freeze({ id: randomUUID(), url: endpoint.href,
      tenantId, events: Object.freeze([...events]) })
    hooks.set(hook.id, { hook, secret })
    return hook
  }

  function list(items, { tenantId, authActor }) {
    if (tenantId == null) return filterByTenant(items, authActor)
    assertTenantAccess(authActor, tenantId)
    return items.filter(item => item.tenantId === tenantId)
  }

  function removeWebhook(id, { authActor }) {
    const entry = hooks.get(id)
    if (!entry) return false
    assertTenantAccess(authActor, entry.hook.tenantId)
    return hooks.delete(id)
  }

  async function deliver({ hook, secret }, event) {
    const body = JSON.stringify(event)
    const headers = {
      'Content-Type': 'application/json',
      'X-AgentRoom-Signature': signWebhookPayload(body, secret),
      'X-AgentRoom-Event-Id': String(event.eventId),
      'X-AgentRoom-Event-Type': event.type,
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!hooks.has(hook.id)) return
      try {
        const response = await fetchImpl(hook.url, { method: 'POST', headers, body,
          redirect: 'error', signal: AbortSignal.timeout(10000) })
        response.body?.cancel?.().catch(() => {})
        if (response.ok) return
      } catch { /* Do not persist transport errors containing sensitive data. */ }
      if (attempt < maxAttempts) await sleepImpl(baseBackoffMs * 2 ** (attempt - 1))
    }
    deadLetters.push(Object.freeze({ webhookId: hook.id, tenantId: hook.tenantId,
      eventId: event.eventId, type: event.type, attempts: maxAttempts }))
  }

  const unsubscribe = eventBus.subscribe(event => {
    for (const entry of hooks.values()) {
      const { tenantId, events } = entry.hook
      if (tenantId !== event.tenantId || !(events.includes('*') || events.includes(event.type))) continue
      const job = deliver(entry, event)
      pending.add(job)
      job.then(() => pending.delete(job), () => pending.delete(job))
    }
  })
  async function flush() {
    while (pending.size) await Promise.all([...pending])
  }
  return {
    registerWebhook, removeWebhook, flush,
    listWebhooks: options => list(Array.from(hooks.values(), entry => entry.hook), options),
    listDeadLetters: options => list(deadLetters, options),
    close() { unsubscribe(); return flush() },
  }
}
