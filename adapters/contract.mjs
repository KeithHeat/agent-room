export const ADAPTER_CONTRACT_VERSION = '1.0'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim().length > 0

function requireFields(value, checks, prefix = '') {
  const fields = Object.keys(checks).filter(key => !checks[key](value?.[key])).map(key => prefix + key)
  if (fields.length) throw Object.assign(new Error('Invalid adapter contract: ' + fields.join(', ')), {
    status: 400, code: 'INVALID_ADAPTER_CONTRACT', fields,
  })
}

export function validateAdapter(adapter) {
  requireFields(adapter, {
    name: text, adapterType: text, capabilities: object,
    executeTask: fn => typeof fn === 'function', probeSessionState: fn => typeof fn === 'function',
  })
  return adapter
}

export async function runAdapterContractSuite(adapter, { sampleTask = {}, sampleProbe = {} } = {}) {
  validateAdapter(adapter)
  const result = await adapter.executeTask(sampleTask)
  requireFields(result, { resultText: value => typeof value === 'string', evidence: object }, 'executeTask.')
  const probe = await adapter.probeSessionState(sampleProbe)
  const boolean = value => typeof value === 'boolean'
  requireFields(probe, {
    verified: boolean, authenticated: boolean, state: state => ['idle', 'running', 'unknown'].includes(state),
  }, 'probeSessionState.')
  return { ok: true, result, probe }
}
