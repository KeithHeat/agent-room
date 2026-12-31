import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SELF = 'tests/opensource_privacy_audit.test.mjs'

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' }).split('\0').filter(Boolean)
}

function textFiles() {
  return trackedFiles().filter((rel) => rel !== SELF).map((rel) => {
    const buffer = fs.readFileSync(path.join(repoRoot, rel))
    if (buffer.includes(0)) return null
    return { rel, content: buffer.toString('utf8') }
  }).filter(Boolean)
}

function hits(regex, { allowLine = () => false } = {}) {
  const found = []
  for (const { rel, content } of textFiles()) {
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      if (allowLine(rel, line)) continue
      const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g')
      if (re.test(line)) found.push(`${rel}:${index + 1}`)
    }
  }
  return found
}

test('privacy audit: no personal username or machine-specific absolute paths in tracked files', () => {
  assert.deepEqual(hits(/Levi Yonge/i), [], 'real local username found')
  assert.deepEqual(hits(/D:[\\/]AgentOne/i), [], 'legacy private workspace path found')
  assert.deepEqual(hits(/C:[\\/]Users[\\/]Levi/i), [], 'personal Windows user path found')
  assert.deepEqual(hits(/\/Users\/Levi\b/i), [], 'personal POSIX user path found')
})

test('privacy audit: no private IPs, personal tunnels or concrete workers.dev URLs in tracked files', () => {
  assert.deepEqual(hits(/\b192\.168\.\d{1,3}\.\d{1,3}\b/), [], 'private LAN IP found')
  assert.deepEqual(hits(/trycloudflare\.com/i), [], 'personal tunnel domain found')
  const found = []
  for (const { rel, content } of textFiles()) {
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      const urls = line.match(/https?:\/\/\S*\.workers\.dev\b/gi) || []
      for (const url of urls) {
        if (/<|your-|example/i.test(url)) continue
        found.push(`${rel}:${index + 1}:${url}`)
      }
    }
  }
  assert.deepEqual(found, [], 'concrete workers.dev URL found')
})

test('privacy audit: no suspected real secret/token literals in tracked files', () => {
  const hexAllow = (rel, line) => /['"][^'"]*\.(?:jpg|jpeg|png|webp|gif)['"]\s*:\s*['"][0-9a-f]{64}['"]/i.test(line)
  assert.deepEqual(hits(/\b[0-9a-f]{64}\b/i, { allowLine: hexAllow }), [], '64-hex literal found')
  assert.deepEqual(hits(/Bearer\s+[A-Za-z0-9_\-.=]{32,}/i), [], 'Bearer secret literal found')
  assert.deepEqual(hits(/-----BEGIN [A-Z ]*PRIVATE KEY-----/), [], 'private key header found')
})

test('privacy audit: no local-only state, credential files or databases are tracked', () => {
  const bad = []
  for (const rel of trackedFiles()) {
    const lower = rel.toLowerCase()
    const name = path.posix.basename(rel)
    if (/\.(db|db-wal|db-shm|key|token|pem)$/i.test(rel)) bad.push(rel)
    else if (/(^|\/)(secrets|data|logs|uploads)\//.test(rel)) bad.push(rel)
    else if (rel === 'config/local.json') bad.push(rel)
    else if (rel === '.env' || (name.startsWith('.env.') && name !== '.env.example')) bad.push(rel)
  }
  assert.deepEqual(bad, [], 'local-only file tracked')
})

test('privacy audit: open-source templates and README exist and are valid', () => {
  for (const required of ['.env.example', 'config/example.json', 'README.md']) {
    assert.ok(fs.existsSync(path.join(repoRoot, required)), required + ' must exist')
  }
  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'example.json'), 'utf8'))
  assert.equal(typeof example.workspaceRoot, 'string')
  assert.ok(example.workspaceRoot.length > 0)
  assert.equal(typeof example.ownerDisplayName, 'string')
  const env = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8')
  for (const key of ['AGENT_ROOM_WORKSPACE', 'AGENT_ROOM_MNEMON_DIR', 'AGENT_ROOM_SKILLS_DIR', 'AGENT_ROOM_PIPE', 'AGENT_ROOM_OWNER_ID']) {
    assert.ok(env.includes(key), '.env.example must document ' + key)
  }
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8')
  assert.ok(readme.includes('broker/server.mjs'), 'README must document startup command')
  assert.ok(readme.includes('Adapter Contract'), 'README must document adapter contract')
  assert.ok(readme.includes('设置中心'), 'README must document settings center')
})

test('privacy audit: core and broker code have no hardcoded personal room titles or private nicknames', () => {
  const hits = []
  const personalRe = /四家工作群|哈基米|大肥鱼|缪大斯|codex娘/i
  for (const rel of trackedFiles()) {
    if (!rel.startsWith('core/') && !rel.startsWith('broker/')) continue
    if (rel.endsWith('.png') || rel.endsWith('.jpg') || rel.endsWith('.ico') || rel.endsWith('.woff2')) continue
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
    if (text && personalRe.test(text)) hits.push(rel)
  }
  assert.deepEqual(hits, [], 'found hardcoded personal seed/nickname in runtime code: ' + hits.join(', '))
})
