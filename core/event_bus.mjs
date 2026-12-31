export const CORE_EVENTS = Object.freeze([
  'message.created', 'delivery.updated', 'task.changed', 'session.state_changed',
  'room.status_changed', 'quota.throttled', 'contract.updated', 'claim.changed',
  'campaign.changed',
])

function filterFor({ types = null, roomId = null, tenantId = null } = {}) {
  const allowed = types == null ? null : new Set(typeof types === 'string' ? [types] : types)
  return event => (!allowed || allowed.has(event.type)) &&
    (roomId == null || roomId === event.roomId) && (tenantId == null || tenantId === event.tenantId)
}

export function createEventBus({ maxHistory = 500, now = Date.now } = {}) {
  if (!Number.isSafeInteger(maxHistory) || maxHistory < 0) throw new RangeError('invalid maxHistory')
  const history = new Array(maxHistory)
  const subscribers = new Set()
  let latest = 0, lastTime = -1

  function emit(type, payload = {}, meta = {}) {
    if (!CORE_EVENTS.includes(type)) throw Object.assign(new Error('Invalid event type'), {
      status: 400, code: 'INVALID_EVENT_TYPE',
    })
    const event = structuredClone({
      type, payload, meta, roomId: meta.roomId ?? payload?.roomId ?? null,
      tenantId: meta.tenantId ?? payload?.tenantId ?? 'default',
      eventId: latest + 1, ts: Math.max(lastTime + 1, now()),
    })
    if (maxHistory) history[latest % maxHistory] = event
    latest = event.eventId
    lastTime = event.ts
    for (const { listener, matches } of [...subscribers]) {
      if (!matches(event)) continue
      try {
        const result = listener(structuredClone(event))
        if (result?.then) Promise.resolve(result).catch(() => {})
      } catch { /* Isolate subscriber failures from publication and replay. */ }
    }
    return structuredClone(event)
  }

  function subscribe(listener, options) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    const entry = { listener, matches: filterFor(options) }
    subscribers.add(entry)
    return () => subscribers.delete(entry)
  }

  function since(lastEventId = 0, { limit = 100, ...options } = {}) {
    const cursor = Number(lastEventId)
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 0)
      throw new RangeError('invalid replay cursor or limit')
    const matches = filterFor(options), events = []
    for (let i = Math.max(cursor, latest - maxHistory); i < latest && events.length < limit; i++) {
      const event = history[i % maxHistory]
      if (matches(event)) events.push(structuredClone(event))
    }
    return events
  }

  return { emit, subscribe, since, latestEventId: () => latest }
}
