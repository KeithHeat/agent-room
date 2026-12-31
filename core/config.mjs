import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let cached = { mtimeMs: -1, data: {} }

function localConfig() {
  const file = path.join(REPO_ROOT, 'config', 'local.json')
  try {
    const stat = fs.statSync(file)
    if (stat.mtimeMs !== cached.mtimeMs) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      cached = { mtimeMs: stat.mtimeMs, data: data && typeof data === 'object' && !Array.isArray(data) ? data : {} }
    }
    return cached.data
  } catch { return {} }
}

function first(...values) {
  for (const value of values) if (value !== undefined && value !== null && value !== '') return value
  return undefined
}

export function getWorkspaceRoot() {
  return first(process.env.AGENT_ROOM_WORKSPACE, localConfig().workspaceRoot, process.cwd())
}

export function getMnemonDir() {
  return first(process.env.AGENT_ROOM_MNEMON_DIR, localConfig().mnemonDir, null)
}

export function getSkillsDir() {
  return first(process.env.AGENT_ROOM_SKILLS_DIR, localConfig().skillsDir, path.join(getWorkspaceRoot(), 'skills'))
}

export function getPipeName() {
  return first(process.env.AGENT_ROOM_PIPE, process.env.KEITH_BROKER_PIPE, localConfig().pipeName, '\\\\.\\pipe\\LOCAL\\agent-room-broker-v1')
}

export function getOwnerId() {
  return String(first(process.env.AGENT_ROOM_OWNER_ID, localConfig().ownerId, 'keith'))
}

export function getOwnerDisplayName() {
  return String(first(process.env.AGENT_ROOM_OWNER_NAME, localConfig().ownerDisplayName, 'Owner'))
}
