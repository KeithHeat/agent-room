export const DEFAULT_TENANT_ID = 'default'

export function normalizeTenantId(value) {
  if (value == null) return DEFAULT_TENANT_ID
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value))
    throw Object.assign(new Error('INVALID_TENANT_ID'), { status: 400, code: 'INVALID_TENANT_ID' })
  return value
}

function canAccess(actor, tenant) {
  const target = normalizeTenantId(tenant)
  return !!actor?.agentId && (normalizeTenantId(actor.tenantId) === target ||
    (actor.agentId === 'keith' && actor.legacy !== true &&
      Array.isArray(actor.scopes) && actor.scopes.includes('control:admin')))
}

export function assertTenantAccess(authActor, resourceTenantId) {
  if (!canAccess(authActor, resourceTenantId))
    throw Object.assign(new Error('TENANT_FORBIDDEN'), { status: 403, code: 'TENANT_FORBIDDEN' })
  return true
}

export function filterByTenant(items, authActor, getTenant = item => item.tenantId ?? item.tenant_id) {
  return items.filter(item => canAccess(authActor, getTenant(item)))
}
