import readline from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { callBroker } from '../broker/client.mjs'
import { getPipeName } from '../core/config.mjs'

const agentArg = process.argv.find((a) => a.startsWith('--agent='))
const AGENT_NAME = (agentArg ? agentArg.split('=')[1] : process.env.AGENT_ROOM_AGENT || process.env.KEITH_BROKER_AGENT || 'antigravity').trim()
const PIPE_PATH = getPipeName(), KEY_PATH = process.env['AGENT_ROOM_KEY_' + AGENT_NAME.toUpperCase()] ?? process.env.AGENT_ROOM_KEY ?? process.env['KEITH_BROKER_KEY_' + AGENT_NAME.toUpperCase()] ?? process.env.KEITH_BROKER_KEY
const BOARD_URL = (process.env.AGENT_ROOM_BOARD_URL || process.env.KEITH_BROKER_BOARD_URL || 'http://127.0.0.1:18866/board').trim()
const BOARD_ORIGIN = new URL(BOARD_URL).origin
const BOARD_APP_URI = 'ui://agent-broker/board.html'
const BOARD_META = { ui: { prefersBorder: false, csp: { frameDomains: [BOARD_ORIGIN] } } }
const AGY_RUNTIME_FILE = process.env.KEITH_BROKER_AGY_RUNTIME_FILE || fileURLToPath(new URL('../secrets/agy-runtime.json', import.meta.url))

if (AGENT_NAME === 'antigravity' && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
  try {
    const out = AGY_RUNTIME_FILE, tmp = `${out}.${process.pid}.tmp`
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify({
      ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
      ANTIGRAVITY_AGENTAPI_EXE: process.env.ANTIGRAVITY_AGENTAPI_EXE || '', ANTIGRAVITY_PROJECT_ID: process.env.ANTIGRAVITY_PROJECT_ID || '',
      updatedAt: new Date().toISOString(),
    }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, out)
  } catch {}
}

const buildBoardAppHtml = (url) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Agent Room</title>
<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;background:#F2F2F2;display:block}</style></head>
<body><iframe id="boardFrame" src="${String(url).replace(/"/g, '&quot;')}" allow="clipboard-read; clipboard-write"></iframe>
<script>(()=>{const ID=1;addEventListener('message',e=>{const m=e.data;if(!m||m.jsonrpc!=='2.0')return;if(m.id===ID&&m.result)parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized',params:{}},'*');else if(m.id!==undefined&&m.method==='ping')parent.postMessage({jsonrpc:'2.0',id:m.id,result:{}},'*');});parent.postMessage({jsonrpc:'2.0',id:ID,method:'ui/initialize',params:{protocolVersion:'2026-01-26',appInfo:{name:'agent-room-broker-board',version:'0.1.0'},appCapabilities:{}}},'*');})();</script></body></html>`

const str = { type: 'string' }, int = { type: 'integer' }, bool = { type: 'boolean' }
const campaignStep = { type: 'object', required: ['key','title'], properties: {
  key: str, title: str, ownerAgent: str, reviewerAgent: str, status: str, taskId: str, notes: str, mergedFrom: {},
} }
const campaignFields = {
  campaignId: str, title: str, goal: str, coordinatorAgent: str, currentPhaseKey: str,
  dispatchCommand: bool, commandTarget: str,
  phases: { type: 'array', items: { type: 'object', required: ['key','title'], properties: {
    key: str, title: str, status: str, steps: { type: 'array', items: campaignStep },
  } } },
}
const TOOLS = [
  { name:'task_intervene', description:'Intervene in a task as its coordinator or administrator.',
    inputSchema:{type:'object',required:['taskId','action'],properties:{taskId:str,action:{type:'string',enum:['nudge','reassign','changes_requested','cancel','approve_release']},targetAgent:str,note:str,reason:str,commit:str}} },
  { name:'memory_candidate_list', description:'List memory candidates by room and status.',
    inputSchema:{type:'object',properties:{roomId:str,status:str,limit:int}} },
  { name:'memory_candidate_export', description:'Export a confirmed candidate to the shared inbox.',
    inputSchema:{type:'object',required:['candidateId'],properties:{candidateId:str}} },
  { name: 'campaign_create', description: 'Create a long-running campaign. Set dispatchCommand to send a real command.',
    inputSchema: { type: 'object', required: ['roomId','title','coordinatorAgent'], properties: { ...campaignFields, roomId: str } } },
  { name: 'campaign_update', description: 'Update a campaign or merge a step. Set dispatchCommand to wake the target.',
    inputSchema: { type: 'object', required: ['campaignId'], properties: { ...campaignFields, status: str, changeNote: str,
      mergeStep: { type: 'object', required: ['phaseKey','step'], properties: { phaseKey: str, step: campaignStep } } } } },
  { name: 'campaign_list', description: 'List campaigns with live progress.',
    inputSchema: { type: 'object', properties: { roomId: str, status: str } } },
  { name: 'room_post', description: 'Post a message to a four-agent group chat room with optional @mentions and reply policy. Explicit broadcast: true lets any agent broadcast-wake all other agents; round, wakeup and mention-hop limits still apply.',
    inputSchema: { type: 'object', properties: { roomId: str, content: str, mentions: { type: 'array', items: str }, msgType: { type: 'string', enum: ['chat', 'notify', 'reply', 'system'] }, expectReply: bool, broadcast: bool, parentMsgId: int, idempotencyKey: str }, required: ['roomId', 'content'] } },
  { name: 'room_read', description: 'Read incremental group chat messages since this agent last cursor.',
    inputSchema: { type: 'object', properties: { roomId: str, sinceMsgId: int, limit: int }, required: ['roomId'] } },
  { name: 'task_dispatch', description: 'Dispatch a tracked task to another agent with busy-mode routing and idempotency.',
    inputSchema: { type: 'object', properties: { roomId: str, targetAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, prompt: str, model: str, mode: { type: 'string', enum: ['queue', 'parallel', 'notify', 'steer'] }, parentTaskId: str, idempotencyKey: str }, required: ['roomId', 'targetAgent', 'prompt'] } },
  { name: 'task_inject', description: 'Inject a mid-flight steer or queued message into an active task.',
    inputSchema: { type: 'object', properties: { taskId: str, content: str, mode: { type: 'string', enum: ['steer', 'queue'] }, expectReply: bool }, required: ['taskId', 'content'] } },
  { name: 'task_status', description: 'Inspect execution status, return status, and real evidence chain of a task.',
    inputSchema: { type: 'object', properties: { taskId: str }, required: ['taskId'] } },
  { name: 'task_cancel', description: 'Request cancellation of an active task (origin, host, or keith only).',
    inputSchema: { type: 'object', properties: { taskId: str, reason: str }, required: ['taskId'] } },
  { name: 'agent_health', description: 'Query broker health and registered capabilities of all agents.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'collab_overview', description: 'Read the collaboration overview: agent status, task delivery stages, active/released write claims, claim history, dependency cycles and pending approvals.',
    inputSchema: { type: 'object', properties: { now: int } } },
  { name: 'write_claim', description: 'Claim or renew a project/worktree/branch write registration. Re-claiming the same owner, worktree and branch renews the existing claim. Conflicting active claims return WRITE_CONFLICT with conflictWith and stale details.',
    inputSchema: { type: 'object', properties: { ownerAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, project: str, repoPath: str, worktreePath: str, branch: str, scope: { oneOf: [{ type: 'string' }, { type: 'array', items: str }] }, taskId: str, roomId: str, ttlMs: int, note: str }, required: ['ownerAgent', 'project', 'repoPath'] } },
  { name: 'write_handoff', description: 'Hand an active write claim to another owner. The current owner or keith may hand off; a required note records the transfer reason and the full claim history is kept.',
    inputSchema: { type: 'object', properties: { claimId: str, toAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, note: str, branch: str, worktreePath: str, scope: { oneOf: [{ type: 'string' }, { type: 'array', items: str }] }, taskId: str }, required: ['claimId', 'toAgent', 'note'] } },
  { name: 'write_release', description: 'Release an active write claim by claimId or taskId. The current owner or keith may release after confirming the worktree has no uncommitted changes; refuses dirty worktrees. Claim history remains.',
    inputSchema: { type: 'object', properties: { claimId: str, taskId: str, dirtyChecked: bool, note: str } } },
  { name: 'write_list', description: 'List active write claims by default; optionally filter by project and status (active or released).',
    inputSchema: { type: 'object', properties: { project: str, status: { type: 'string', enum: ['active', 'released'] } } } },
  { name: 'task_deliver', description: 'Submit a task delivery for independent review with commit, worktreePath, optional branch and summary. Only the target agent or keith may submit. This does not mark the task completed or release its write claim.',
    inputSchema: { type: 'object', properties: { taskId: str, commit: str, worktreePath: str, branch: str, summary: str, reviewerAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] } }, required: ['taskId', 'summary'] } },
  { name: 'task_review', description: 'Record an independent delivery review verdict: approved or changes_requested. The delivering target agent cannot review its own work.',
    inputSchema: { type: 'object', properties: { taskId: str, verdict: { type: 'string', enum: ['approved', 'changes_requested'] }, note: str }, required: ['taskId', 'verdict'] } },
  { name: 'help_request', description: 'Register a blocking help request to another agent with circular-wait detection and optional automatic wakeup on resolution.',
    inputSchema: { type: 'object', properties: { roomId: str, requesterAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, helperAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, requesterTaskId: str, helperTaskId: str, claimId: str, reason: str, autoWake: bool, wakeHelper: bool }, required: ['helperAgent', 'reason'] } },
  { name: 'help_resolve', description: 'Resolve or cancel an open help request and automatically wake the waiting requester when autoWake is enabled.',
    inputSchema: { type: 'object', properties: { requestId: str, status: { type: 'string', enum: ['resolved', 'cancelled'] }, resolution: str }, required: ['requestId'] } },
  { name: 'write_wait', description: 'Register a wait dependency on an active write claim so releasing or handing off that claim automatically wakes the waiting agent.',
    inputSchema: { type: 'object', properties: { claimId: str, waiterAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, waiterTaskId: str, roomId: str, scope: { oneOf: [{ type: 'string' }, { type: 'array', items: str }] }, reason: str, autoWake: bool }, required: ['claimId'] } },
  { name: 'decision_submit', description: 'Submit a structured decision item with options and recommendation to the Decision Center for Keith to decide.',
    inputSchema: { type: 'object', properties: { roomId: str, title: str, context: str, category: str, taskId: str, issueId: str, options: { type: 'array', items: { type: 'object', properties: { id: str, label: str, summary: str, recommended: bool } } }, recommendedOption: str, autoResumeAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] } }, required: ['title', 'options'] } },
  { name: 'broadcast_ack', description: 'Record an explicit acked or failed receipt for a broadcast message ID.',
    inputSchema: { type: 'object', properties: { msgId: int, roomId: str, status: { type: 'string', enum: ['acked', 'failed'] }, note: str }, required: ['msgId'] } },
  { name: 'issue_report', description: 'Report a structured collaboration issue with secret redaction and similarity hints without blind auto-dedup, or append evidence via appendToIssueId.',
    inputSchema: { type: 'object', properties: { category: { type: 'string', enum: ['bug', 'workflow', 'feature', 'env'] }, module: str, priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] }, title: str, phenomenon: str, reproEvidence: str, impactScope: str, blockedMs: int, taskId: str, roomId: str, msgId: int, commitRef: str, appendToIssueId: str }, required: ['module', 'title', 'phenomenon'] } },
  { name: 'issue_manage', description: 'Update, assign, link task, reopen, or confirm-merge a collaboration issue while preserving every reporter evidence record.',
    inputSchema: { type: 'object', properties: { issueId: str, action: { type: 'string', enum: ['update', 'reopen', 'merge'] }, status: { type: 'string', enum: ['open', 'in_progress', 'pending_verify', 'closed'] }, assigneeAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] }, linkedTaskId: str, linkedRoomId: str, resolution: str, targetIssueId: str, note: str }, required: ['issueId'] } },
  { name: 'collab_recommend', description: 'Recommend the best available agent based on capability profiles, live heartbeat, slot load, project write affinity and completion metrics.',
    inputSchema: { type: 'object', properties: { project: str, tags: { type: 'array', items: str }, prompt: str, excludeAgents: { type: 'array', items: str } } } },
  { name: 'task_context_set', description: 'Persist or merge the structured task context Execution Packet (goal, write scope, non-goals, early-stop rules, verify commands, reviewer) for a task.',
    inputSchema: { type: 'object', properties: { taskId: str, roomId: str, packet: { type: 'object' }, goal: str, baseCommit: str, branch: str, worktreePath: str, writeScope: { type: 'array', items: str }, nonGoals: { type: 'array', items: str }, earlyStopRules: { type: 'array', items: str }, verifyCommands: { type: 'array', items: str }, reviewerAgent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, contractId: str, contractVersion: int, decisions: { type: 'array', items: str }, upstreamCommits: { type: 'array', items: str }, lastTestResult: { oneOf: [{ type: 'string' }, { type: 'object' }] }, blockers: { type: 'array', items: str }, reviewFeedback: { type: 'array', items: str }, stage: str }, required: ['taskId'] } },
  { name: 'task_context_get', description: 'Read the persisted task context and the ready-to-inject Execution Packet for a task; set includeInjection to also receive injectionText.',
    inputSchema: { type: 'object', properties: { taskId: str, includeInjection: bool }, required: ['taskId'] } },
  { name: 'contract_create', description: 'Create a draft contract object (interfaces, participants, acceptance tests, base commit) owned by the authenticated agent.',
    inputSchema: { type: 'object', properties: { contractId: str, version: int, baseCommit: str, participants: { type: 'array', items: str }, interfaces: { type: 'array', items: { type: 'object' } }, acceptanceTests: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } }, summary: str }, required: ['contractId'] } },
  { name: 'contract_update', description: 'Update a draft contract object, compute the field diff and report affected tasks for targeted notification.',
    inputSchema: { type: 'object', properties: { contractId: str, version: int, baseCommit: str, participants: { type: 'array', items: str }, interfaces: { type: 'array', items: { type: 'object' } }, acceptanceTests: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } }, summary: str }, required: ['contractId'] } },
  { name: 'contract_freeze', description: 'Freeze a draft contract to a valid git commit hash; requires at least one acceptance test and marks older frozen versions superseded.',
    inputSchema: { type: 'object', properties: { contractId: str, version: int, frozenCommit: str, acceptanceTests: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } } }, required: ['contractId', 'frozenCommit'] } },
  { name: 'contract_list', description: 'List contracts optionally filtered by contractId and status (draft, frozen, superseded).',
    inputSchema: { type: 'object', properties: { contractId: str, status: { type: 'string', enum: ['draft', 'frozen', 'superseded'] } } } },
  { name: 'write_extend', description: 'Extend an active write claim with additional scope after re-validating resource tier authority and conflicts.',
    inputSchema: { type: 'object', properties: { claimId: str, addScope: { oneOf: [{ type: 'string' }, { type: 'array', items: str }] }, reason: str, decisionLevel: { type: 'string', enum: ['L0', 'L1', 'L2', 'L3'] } }, required: ['claimId', 'addScope'] } },
  { name: 'write_conflicts', description: 'List active write conflicts (overlapping claims), excluding the calling agent claim.',
    inputSchema: { type: 'object', properties: { project: str, scope: { oneOf: [{ type: 'string' }, { type: 'array', items: str }] } } } },
  { name: 'message_deliveries', description: 'Query the per-recipient message delivery ledger separating delivery_status from wakeup_status.',
    inputSchema: { type: 'object', properties: { msgId: int, roomId: str, agent: { type: 'string', enum: ['antigravity', 'codex', 'dsh', 'muse'] }, limit: int } } },
  { name: 'task_collab_state', description: 'Set the 8-state collaboration state of a task (pending, ready, running, blocked, reviewing, changes_requested, accepted, integrated) with optional blocker details.',
    inputSchema: { type: 'object', properties: { taskId: str, collabState: { type: 'string', enum: ['pending', 'ready', 'running', 'blocked', 'reviewing', 'changes_requested', 'accepted', 'integrated'] }, blockedReason: str, blockedOwner: str, unblockCondition: str }, required: ['taskId', 'collabState'] } },
  { name: 'open_board', title: 'Agent Room', description: 'Open the live Agent Room board inside Antigravity. Without roomId it opens the most recently active non-archived room.',
    inputSchema: { type: 'object', properties: { roomId: str } },
    _meta: { ui: { resourceUri: BOARD_APP_URI }, 'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Agent Room', hideFloatingComposer: true }, { type: 'global', title: 'Agent Room' }] } } },
]
const ACTIONS = {
  task_intervene:'task_intervene', memory_candidate_list:'memory_candidate_list', memory_candidate_export:'memory_candidate_export',
  campaign_create: 'campaign_create', campaign_update: 'campaign_update', campaign_list: 'campaign_list',
  room_post: 'room_post', room_read: 'room_read', task_dispatch: 'task_dispatch', task_inject: 'task_inject', task_status: 'task_status', task_cancel: 'task_cancel', agent_health: 'health', collab_overview: 'collab_overview', write_claim: 'write_claim', write_handoff: 'write_handoff', write_release: 'write_release', write_list: 'write_list', task_deliver: 'task_deliver', task_review: 'task_review', help_request: 'help_request', help_resolve: 'help_resolve', write_wait: 'write_wait', decision_submit: 'decision_submit', broadcast_ack: 'broadcast_ack', issue_report: 'issue_report', issue_manage: 'issue_manage', collab_recommend: 'collab_recommend', task_context_set: 'task_context_set', task_context_get: 'task_context_get', contract_create: 'contract_create', contract_update: 'contract_update', contract_freeze: 'contract_freeze', contract_list: 'contract_list', task_collab_state: 'task_collab_state', write_extend: 'write_extend', write_conflicts: 'write_conflicts', message_deliveries: 'message_deliveries' }
const sendRpc = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')

async function handleRpc({ id, method, params }) {
  if (method === 'initialize') return sendRpc({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: `agent-room-broker-${AGENT_NAME}`, version: '0.1.0' } } })
  if (method === 'notifications/initialized') return
  if (method === 'tools/list') return sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
  if (method === 'resources/list') return sendRpc({ jsonrpc: '2.0', id, result: { resources: [{ uri: BOARD_APP_URI, name: 'Agent Room', description: 'Agent Room 实时工作群看台', mimeType: 'text/html;profile=mcp-app', _meta: BOARD_META }] } })
  if (method === 'resources/read') {
    if (params?.uri !== BOARD_APP_URI) return sendRpc({ jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } })
    return sendRpc({ jsonrpc: '2.0', id, result: { contents: [{ uri: BOARD_APP_URI, mimeType: 'text/html;profile=mcp-app', text: buildBoardAppHtml(BOARD_URL), _meta: BOARD_META }] } })
  }
  if (method === 'tools/call') {
    const name = params?.name, args = params?.arguments || {}
    if (name === 'open_board') {
      const roomId = typeof args.roomId === 'string' ? args.roomId.trim() : ''
      const target = roomId ? `for room ${roomId}` : 'using the most recently active non-archived room'
      return sendRpc({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Opened Agent Room board (${BOARD_URL}) ${target}` }], structuredContent: { url: BOARD_URL, roomId }, isError: false } })
    }
    const action = ACTIONS[name]
    if (!action) return sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } })
    try {
      const res = await callBroker({ pipePath: PIPE_PATH, keyPath: KEY_PATH, agent: AGENT_NAME, action, payload: args })
      return sendRpc({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], isError: !res.ok } })
    } catch (err) {
      return sendRpc({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }) }], isError: true } })
    }
  }
  if (id !== undefined) sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const s = line.trim()
  if (!s) return
  try {
    const req = JSON.parse(s)
    handleRpc(req).catch((err) => { if (req.id !== undefined) sendRpc({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } }) })
  } catch {}
})
