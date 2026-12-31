// Current model selection shared by the dispatcher and explicit live E2E runs.
// This module only reads configuration / persisted binding metadata. It never reads credentials
// and never contacts an Agent or the desktop bridge.

export const CURRENT_MODEL_AGENTS = Object.freeze(['antigravity', 'codex', 'dsh'])

// Live tests create real native sessions. They run only with this explicit opt-in.
export const LIVE_E2E_ENV = 'AGENT_BROKER_LIVE_E2E'
export function isLiveE2EEnabled(env = process.env) {
  return env?.[LIVE_E2E_ENV] === '1'
}

// Broker-wide last-resort selections for a brand-new installation with no persisted binding.
// They are valid current models only; obsolete providers (for example nth) must never be listed.
export const CURRENT_MODEL_FALLBACKS = Object.freeze({
  antigravity: 'gemini-4-neon-high',
  codex: 'gpt-6.3-astra@low',
  dsh: 'qwenwork/deepseek-flash@high',
})

export const CURRENT_MODEL_ENV = Object.freeze({
  antigravity: 'AGENT_BROKER_MODEL_ANTIGRAVITY',
  codex: 'AGENT_BROKER_MODEL_CODEX',
  dsh: 'AGENT_BROKER_MODEL_DSH',
})

const selectionError = (code, message) => Object.assign(new Error(message), { code })

function normalizeModel(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200 || /[\s\x00-\x1f\x7f]/.test(trimmed)) return null
  return trimmed
}

// True when a persisted/configured value can be used for a NEW request on this agent.
// DSH requires an explicit live provider. nth and its old unqualified aliases were removed.
export function isUsableCurrentModel(agent, raw) {
  const model = normalizeModel(raw)
  if (!model) return false
  if (agent !== 'dsh') return true
  const at = model.lastIndexOf('@')
  const base = at > 0 ? model.slice(0, at) : model
  const slash = base.indexOf('/')
  if (slash <= 0 || slash === base.length - 1) return false
  const provider = base.slice(0, slash).trim().toLowerCase()
  return provider !== 'nth'
}

/**
 * Resolve the current selection: explicit environment override, then the most recently
 * persisted usable topic binding, then the broker-wide fallback for a brand-new install.
 * `allowFallback: false` is for live runs: a missing selection is an explicit error.
 */
export function resolveCurrentModelSelection({ agent, store = null, env = process.env, allowFallback = true } = {}) {
  if (!CURRENT_MODEL_AGENTS.includes(agent)) {
    throw selectionError('MODEL_AGENT_UNKNOWN', `Unknown Agent for model selection: ${String(agent)}`)
  }
  const envKey = CURRENT_MODEL_ENV[agent]
  const override = env?.[envKey]
  if (override !== undefined && override !== null && String(override).trim() !== '') {
    if (!isUsableCurrentModel(agent, override)) {
      throw selectionError('MODEL_SELECTION_INVALID', `Invalid or removed current ${agent} model in ${envKey}`)
    }
    return normalizeModel(override)
  }
  if (store && typeof store.all === 'function') {
    // Most recent first. Skip obsolete/deleted selections and keep looking for a valid one.
    const rows = store.all(
      "SELECT model FROM topic_bindings WHERE agent=? AND model IS NOT NULL AND trim(model) <> '' ORDER BY updated_at DESC, rowid DESC LIMIT 50",
      agent,
    ) || []
    for (const row of rows) {
      if (isUsableCurrentModel(agent, row?.model)) return normalizeModel(row.model)
    }
  }
  if (!allowFallback) {
    throw selectionError('MODEL_SELECTION_REQUIRED', `No current ${agent} model selection is persisted or configured; refusing to fall back to an implicit default`)
  }
  const fallback = CURRENT_MODEL_FALLBACKS[agent]
  if (!isUsableCurrentModel(agent, fallback)) {
    throw selectionError('MODEL_SELECTION_INVALID', `No usable current ${agent} model selection`)
  }
  return fallback
}
