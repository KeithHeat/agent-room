import fs from 'node:fs'
import path from 'node:path'
import { scrubSensitiveText, tokenizeIssue } from './collab_workflows.mjs'
import { getMnemonDir, getSkillsDir } from './config.mjs'

const agents = ['codex','antigravity','dsh','muse']
const slug = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const clean = (s,n=600) => scrubSensitiveText(s,n).replace(/https?:\/\/\S+/gi,'[链接]').replace(/[\s\0§]+/g,' ').trim()
function fail(code,status=400) { throw Object.assign(new Error(code), { code,status }) }
function lines(root,file) {
  try {
    const target = fs.realpathSync(path.join(root,file))
    const rel = path.relative(fs.realpathSync(root),target)
    if (rel.startsWith('..') || path.isAbsolute(rel)) return []
    return fs.readFileSync(target,'utf8').split(/\r?\n/)
  } catch { return [] }
}
function ranked(items,keywords,limit) {
  const terms = [...new Set(keywords.map(s => String(s).trim().toLowerCase()).filter(Boolean))]
  return items.map(item => {
    const value = ((item.name ?? '') + ' ' + item.summary).toLowerCase()
    return { item, score: terms.filter(k => value.includes(k)).length }
  }).filter(x => !terms.length || x.score).sort((a,b) => b.score-a.score)
    .slice(0,Math.max(0,Math.min(20,Number(limit)|0))).map(x => x.item)
}

export function readSharedMemoryHints({ projectSlug = 'agent-room', keywords = [], maxItems = 5, mnemonDir = getMnemonDir() } = {}) {
  if (!slug.test(projectSlug) || !mnemonDir) return []
  const results = []
  for (const source of ['memory/topics/' + projectSlug + '.md','mnemon/payload/runtime/MEMORY.md']) {
    for (const raw of lines(mnemonDir,source)) {
      if (raw.trim() && !/^(#|---|\x60{3})/.test(raw)) results.push({ source, summary: clean(raw,240) })
    }
  }
  return ranked(results,keywords,maxItems)
}

export function readSharedSkillHints({ keywords = [], targetAgent, maxItems = 3, skillsDir = getSkillsDir() } = {}) {
  const skills = []
  if (!skillsDir) return { skills, matched: [] }
  for (const line of lines(skillsDir,'README.md')) {
    if (!line.startsWith('|')) continue
    const [,first,desc] = line.split('|')
    const name = first?.trim().match(/^[\[\x60]?([a-z0-9_-]+)(?:[\]\x60]|$)/i)?.[1]
    if (!desc || !name || /^(skill|name|-+)$/i.test(name)) continue
    const summary = clean(desc,200)
    skills.push(targetAgent === 'muse' ? { name, summary: portable(summary) } :
      { name, title:name, description:summary, summary, path: path.join(skillsDir,name,'SKILL.md') })
  }
  return { skills, matched: ranked(skills,keywords,maxItems) }
}
const portable = value => value.replace(/[a-z]:[\\/]\S*/gi,'[本地路径]')
export function knowledgeHints(prompt,targetAgent,options={}) {
  const keywords = tokenizeIssue('',prompt).filter(k => k.length >= 2 && ![...agents,'keith','task','test','tests','agent','room'].includes(k))
  if (!keywords.length) return { memoryHints: [], skillHints: [] }
  return {
    memoryHints: readSharedMemoryHints({ ...options,keywords,maxItems:3 }).map(h =>
      targetAgent === 'muse' ? { ...h, summary:portable(h.summary) } : h),
    skillHints: readSharedSkillHints({ ...options,keywords,targetAgent }).matched,
  }
}

export function exportCandidateToInbox(candidate, { actor, mnemonDir = getMnemonDir(), now = Date.now } = {}) {
  if (!agents.includes(actor)) fail('INVALID_INBOX_ACTOR')
  if (!mnemonDir) fail('MNEMON_NOT_CONFIGURED')
  const { kind, scope = 'project:agent-room', credibility = 'A', topicKey, sourceType, sourceId } = candidate
  if (!['坑','决定','环境事实'].includes(kind) || !['A','B'].includes(credibility) ||
      !(scope === 'global' || (scope.startsWith('project:') && slug.test(scope.slice(8))) ||
        (scope.startsWith('agent:') && agents.includes(scope.slice(6)))) ||
      ![topicKey,sourceType,sourceId,candidate.title,candidate.body].every(x => typeof x === 'string' && x.trim()))
    fail('INVALID_MEMORY_METADATA')
  const topic = topicKey.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff-]+/g,'-').slice(0,64).replace(/^-+|-+$/g,'')
  if (!topic) fail('INVALID_TOPIC')
  const date = new Date(now())
  const pad = n => String(n).padStart(2,'0')
  const day = [date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('-')
  const stamp = day.replaceAll('-','') + '-' + pad(date.getHours()) + pad(date.getMinutes())
  const source = clean(sourceType + '/' + sourceId,120)
  const content = ['类型：'+kind,'作用域：'+scope,'可信度：'+credibility,'状态：permanent','主题键：'+topic,
    '日期：'+day,'来源：'+source,'事实：'+clean(candidate.title,180),'依据：'+clean(candidate.body,1500),''].join('\n')
  const bytes = Buffer.byteLength(content)
  if (bytes > 1500) fail('MEMORY_TOO_LARGE',413)
  let dir = fs.realpathSync(mnemonDir)
  for (const segment of ['inbox',actor]) {
    dir = path.join(dir,segment)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir)
    if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('INVALID_INBOX_PATH')
  }
  const filePath = path.join(dir,stamp + '-' + topic + '.md')
  try { fs.writeFileSync(filePath,content,{ encoding:'utf8',flag:'wx' }) }
  catch (err) { if (err.code === 'EEXIST') fail('INBOX_FILE_EXISTS',409); throw err }
  return { filePath, bytes }
}

export function exportMemoryCandidate(store,id,auth,options={}) {
  if (auth.legacy) fail('FORBIDDEN',403)
  return store.atomic(() => {
    const candidate = store.getMemoryCandidate(id)
    if (!candidate) fail('CANDIDATE_NOT_FOUND',404)
    if (candidate.status !== 'candidate') fail('CANDIDATE_ALREADY_HANDLED',409)
    const actor = auth.agentId === 'keith' ? (agents.includes(candidate.createdBy) ? candidate.createdBy : 'dsh') : auth.agentId
    const result = exportCandidateToInbox(candidate,{ ...options,actor })
    return { ok:true, exported:result, candidate:store.updateMemoryCandidateStatus(id,{ status:'exported',exportedPath:result.filePath }) }
  })
}
