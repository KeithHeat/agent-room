// Conservative routing for short status/progress questions in the public message layer.
// This module only inspects text and Broker task rows. It never calls a model or a native executor.

import { getAgentAliases } from '../core/config.mjs'

const AGENTS = new Set(['muse', 'codex', 'dsh', 'antigravity'])
const configuredAliases = getAgentAliases()
const ALIASES = {
  muse: [...(configuredAliases.muse || []), 'muse'],
  codex: [...(configuredAliases.codex || []), 'codex'],
  dsh: [...(configuredAliases.dsh || []), 'dsh'],
  antigravity: [...(configuredAliases.antigravity || []), 'antigravity'],
}
const ACTIVE_STATES = new Set(['accepted', 'running', 'claimed', 'delivered', 'cancel_requested'])
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Never route a stop/cancel/control instruction through the status responder.
// The message continues down the existing room/cancellation path instead.
const CONTROL_INTENT = /停|取消|中止|终止|暂停|中断|放弃|撤销|撤回|别做|别干|别跑|别执行|别再|不要做|不要继续|不用继续|不做了|算了|\b(?:stop|cancel|abort|pause|terminate|kill|halt|quit|resume|continue|restart|retry)\b/iu

// A small possessive lead-in. Every pattern below is still anchored to the whole message.
const LEAD = '(?:请问|问一下|问下|想问一下|想问下)?(?:现在|目前|当前|如今|这会儿|此时|最新)?的?(?:你|任务|这个任务|手头任务|手头上任务|当前任务)?的?'
const VERB = '(?:帮我|给我)?(?:汇报|报告|说说|讲一下|讲下|说一下|说下|报一下|报下|查一下|查下|查查|看看|看下|同步一下|同步下|告诉我)(?:一下|下)?'
const CN_PATTERNS = [
  // Liveness and presence. These are questions about the addressee, not new work.
  /^(?:你)?还活着(?:吗|么|没|没有|不)?$/u,
  /^(?:你)?活着(?:吗|么|没|没有|不)$/u,
  /^(?:你)?(?:死没死|死了(?:没|没有|吗|么|啦|了没)?|死啦(?:没|没有|吗|么)?)$/u,
  /^(?:你)?没(?:死|挂)(?:吧|吗|么|嘛)?$/u,
  /^(?:你)?还在(?:吗|么|嘛|不|没|没有|不在了)?$/u,
  /^(?:你)?在(?:吗|么)$/u,
  /^(?:你)?还在不在(?:了)?$/u,
  /^(?:你)?在不在(?:了)?$/u,

  // Still running / still working.
  /^(?:你)?还在(?:跑|干|做|忙|处理|执行|工作|运行|弄|搞|写|改|继续)(?:着|着呢)?(?:吗|么|没|没有|嘛|不|吧)?$/u,
  /^(?:你)?还在继续(?:吗|么|没|嘛|不)?$/u,
  /^(?:你)?还(?:在)?(?:跑|干|做|忙|处理|执行|运行|工作)(?:着|着呢)(?:吗|么|没|没有|嘛|不|吧)?$/u,
  /^(?:你)?(?:跑|干|做|忙|处理|执行|运行|工作)(?:着|着呢)(?:吗|么|没|没有|嘛|不|吧)?$/u,

  // Progress / state / health words. Bare nouns such as "进度" and "状态" are intentional.
  new RegExp('^(?:' + VERB + ')?' + LEAD + '(?:进度|进展|状态|情况|状况)(?:是什么|是啥|怎么样|怎样|如何|咋样|咋地)?(?:了|啦)?(?:吗|么|呢|嘛)?$', 'u'),
  /^(?:现在|目前|当前)?(?:是)?(?:什么|啥|哪种)(?:状态|进度|进展|情况|状况)(?:了|啦)?(?:呢|吗)?$/u,
  /^(?:现在|目前|当前)?(?:你|任务|进度|进展|情况)?(?:怎么样了|怎样了|咋样了|如何了|咋地了)(?:呢|吗)?$/u,

  // Where is it now?
  /^(?:你)?(?:现在|目前|当前|最新)?的?(?:工作|任务)?的?(?:进度|进展)?(?:做到|干到|弄到|搞到|进行到|进展到|走到|到了?|到)(?:哪儿|哪里|哪一步骤|哪一步|哪一阶段|哪一|哪|什么地步|什么程度|啥地步|啥程度|啥阶段)(?:了|啦)?(?:呢|吗)?$/u,
  /^(?:现在|目前|当前)?(?:你)?(?:工作|任务|进度|进展)?(?:干|做|弄|搞|写|改|进行|跑|完成)(?:得|的)(?:怎么样|怎样|咋样|如何|咋地)(?:了|啦|吗|呢)?$/u,

  // Health / errors.
  /^(?:你)?(?:现在|目前)?还(?:好|行|正常)(?:吗|么|嘛|吧|不)$/u,
  /^(?:你|运行|工作|执行|任务)?(?:现在|目前)?(?:还)?正常(?:吗|么|嘛|吧|不)$/u,
  /^(?:你|工作|任务|进展|进度)?(?:还)?顺利(?:吗|么|嘛|不)$/u,
  /^(?:你)?(?:现在|目前)?(?:是不是)?(?:出|有)(?:了)?(?:问题|故障|异常|毛病|报错|错误|bug)(?:了|啦)?(?:吗|么|嘛|没|没有|不|吧)$/iu,
  /^(?:你)?(?:现在|目前)?是不是(?:出|有)(?:了)?(?:问题|故障|异常|毛病|报错|错误|bug)(?:了|啦)?$/iu,
  /^(?:你)?(?:现在|目前)?(?:报错|出错|异常|死机|崩溃|崩)了(?:吗|么|嘛|没|没有|不|吧)$/u,
  /^(?:你)?(?:现在|目前)?有没有(?:卡住|卡死|卡着|挂掉|挂|崩溃|崩|出错|报错|异常|问题|故障)(?:了|啦)?(?:吗|么|嘛)?$/u,
  /^(?:你)?(?:现在|目前)?(?:是不是)?(?:卡(?:住|死|着)?了?(?:吗|么|嘛|没|没有|不|吧)|卡没卡|挂(?:了|啦)?(?:吗|么|嘛|没|没有|不|吧)|死机(?:了|啦)?(?:吗|么|嘛|没|没有|不|吧)|崩溃?(?:了|啦)?(?:吗|么|嘛|没|没有|不|吧))$/u,

  // Completion questions. A bare order such as "做完" or "检查" is not included.
  /^(?:你|任务|进度)?(?:现在|已经|都)?(?:做完|干完|弄完|搞完|跑完|写完|完成|完事|搞定|弄好|做好|结束)(?:了|啦)(?:没|没有|吗|么|嘛|不|吧)?$/u,
  /^(?:你|任务|进度)?(?:现在|已经|都)?(?:做完|干完|弄完|搞完|跑完|写完|完成|完事|搞定|弄好|做好|结束)(?:没|没有|吗|么|嘛|不|吧)$/u,
  /^(?:现在|已经|都)?好(?:了|啦)(?:没|没有|吗|么|嘛|不|吧)$/u,
  /^好没好$/u,
  /^(?:现在|已经|都)?(?:行了|行啦)(?:吗|么|没|没有|嘛)$/u,
  /^(?:现在|已经|都)?成(?:了吗|了没|了没有|没|没成)$/u,
]
const EN_PATTERNS = [
  /^(?:hey\s+|hi\s+)?(?:are\s+you\s+|you\s+)?(?:still\s+)?(?:alive|there|running|working|awake)(?:\s+yet|\s+now|\s+or\s+not)?$/,
  /^(?:(?:what(?:'s| is)\s+)?(?:your|the)\s+)?(?:current\s+)?(?:status|progress)(?:\s+(?:now|yet))?$/,
  /^(?:are\s+you\s+)?(?:done|finished)(?:\s+yet|\s+now)?$/,
]

export function normalizeStatusQuery(content, agent) {
  if (typeof content !== 'string' || !ALIASES[agent]) return ''
  const address = new RegExp('@(?:' + ALIASES[agent].map(escapeRegExp).join('|') + ')(?![a-z0-9_/-])', 'giu')
  return content.normalize('NFKC').replace(address, ' ').trim().toLowerCase().replace(/\s+/gu, ' ')
    .replace(/^[\s,，、:：;；]+|[\s,，。.!！?？~～…:：;；]+$/gu, '').replace(/[啊呀哇哦哈嘛]+$/gu, '').trim()
}

// Returns true only for a short, whole-message status/progress question addressed to an agent.
// Anything with new work, a conjunction, a stop/cancel intent, or an unknown shape returns false.
export function isPureStatusQuery(content, agent) {
  if (!AGENTS.has(agent)) return false
  const text = normalizeStatusQuery(content, agent)
  if (!text || [...text].length > 36 || CONTROL_INTENT.test(text)) return false
  if (/^[\x20-\x7e]+$/.test(text)) return EN_PATTERNS.some((re) => re.test(text))
  const compact = text.replace(/\s+/gu, '')
  return CN_PATTERNS.some((re) => re.test(compact))
}

// Broker task rows that mean work is in flight for this agent in this room.
// Freshly queued work is not yet accepted; unknown and all terminal states are excluded.
export function activeTaskState(task) {
  const status = task?.exec_status
  if (status === 'recovering') return 'recovering'
  if (status === 'queued') return Number(task.recovery_needed) === 1 ? 'recovering' : null
  return ACTIVE_STATES.has(status) ? status : null
}

export function findActiveAgentTasks(store, { roomId, agent, observedAt }) {
  const rows = store.all(
    `SELECT * FROM tasks WHERE room_id=? AND target_agent=? AND (
       exec_status IN ('accepted','running','claimed','delivered','cancel_requested','recovering')
       OR (exec_status='queued' AND recovery_needed=1)
     ) ORDER BY created_at ASC, task_id ASC`, roomId, agent)
  return rows.flatMap((task) => {
    const state = activeTaskState(task)
    if (!state) return []
    const startedAt = Number.isFinite(task.started_at) && task.started_at > 0 ? task.started_at : null
    const base = startedAt ?? (Number.isFinite(task.created_at) ? task.created_at : observedAt)
    return [{
      taskId: task.task_id, agent: task.target_agent, state, rawState: task.exec_status,
      recoveryNeeded: Number(task.recovery_needed) === 1, startedAt,
      createdAt: task.created_at, elapsedMs: Math.max(0, observedAt - base),
    }]
  })
}

// Only used to resolve a message with no @mention. An implicit target is safe only when
// exactly one agent has in-flight work in this room; with zero or several, pass through.
export function findActiveAgents(store, roomId) {
  return store.all(
    `SELECT DISTINCT target_agent AS agent FROM tasks WHERE room_id=? AND (
       exec_status IN ('accepted','running','claimed','delivered','cancel_requested','recovering')
       OR (exec_status='queued' AND recovery_needed=1)
     ) ORDER BY target_agent ASC`, roomId).map((row) => row.agent).filter((agent) => AGENTS.has(agent))
}

export function formatDuration(ms) {
  const seconds = Math.floor(Math.max(0, Number(ms) || 0) / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60), rest = seconds % 60
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`
  const hours = Math.floor(minutes / 60), mins = minutes % 60
  if (hours < 24) return mins ? `${hours} 小时 ${mins} 分` : `${hours} 小时`
  const days = Math.floor(hours / 24), hrs = hours % 24
  return hrs ? `${days} 天 ${hrs} 小时` : `${days} 天`
}

export function formatBrokerStatusReply(agent, tasks, observedAt) {
  const lines = [`Broker 自动状态（未调用模型）：${agent} 在本房间有 ${tasks.length} 个在途任务。`]
  for (const task of tasks) {
    const verb = task.state === 'running' ? '已运行' : task.state === 'accepted' ? '已等待' : task.startedAt ? '已运行' : '已等待'
    lines.push(`- ${task.taskId}：${task.state}，${verb} ${formatDuration(task.elapsedMs)}`)
  }
  lines.push(`查询时间：${new Date(observedAt).toISOString()}`)
  return lines.join('\n')
}
