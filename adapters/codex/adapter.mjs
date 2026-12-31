import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { runJsonlChild } from '../proc.mjs'
import { DEFAULT_WORKSPACE_CWD } from '../../core/workspace_defaults.mjs'
import { defaultDiagnosticLogger, summarizeDiagFailure } from '../../core/diagnostic_log.mjs'

export const CODEX_CAPABILITIES = {
  tray_receive: true, tray_execute: true, lockscreen_execute: true, background_new_session: true,
  no_focus_steal: true, resume_session: true, steer: false, parallel: true, real_completion_event: true,
  auto_return: true, native_desktop_visible: true, model_switch_on_create: true, model_switch_on_followup: true, cancel_task: true,
}

export function resolveCodexExe() {
  const p = process.env.CODEX_CLI_PATH
  if (p && fs.existsSync(p)) return p
  return 'codex.exe'
}

export function parseCodexModelSpec(rawModel) {
  const trimmed = String(rawModel || 'gpt-6.3-astra').trim() || 'gpt-6.3-astra'
  const at = trimmed.lastIndexOf('@')
  if (at > 0 && at < trimmed.length - 1) {
    const model = trimmed.slice(0, at).trim()
    const reasoningEffort = trimmed.slice(at + 1).trim().toLowerCase()
    if (model && /^[a-z0-9_-]+$/i.test(reasoningEffort)) return { model, reasoningEffort }
  }
  return { model: trimmed, reasoningEffort: null }
}

/** Create (or fork from a writer-locked) Desktop-visible thread and run a turn via `codex app-server --stdio`. */
function runAppServerTurn({ taskId, forkFromThreadId = null, model, reasoningEffort, rawModel, prompt, cwd, timeoutMs, signal, spawnImpl, onSessionCreated }) {
  const label = `Codex task ${taskId}`
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`${label} cancelled (pre-aborted)`))
    let child
    try {
      child = spawnImpl(resolveCodexExe(), ['app-server', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (err) { return reject(err) }

    let outBuf = '', errBuf = '', settled = false, stopping = null, stopTimer = null, killTimer = null
    let threadId = null, lastMsg = '', turnDone = false, lastError = null, notified = false, closing = false
    const send = (obj) => { if (!settled && !stopping && !closing) try { child.stdin.write(JSON.stringify(obj) + '\n') } catch {} }
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer); clearTimeout(stopTimer); clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      fn(val)
    }
    const gracefulClose = () => {
      if (settled || stopping || closing) return
      closing = true
      try { child.stdin.end() } catch {}
      killTimer = setTimeout(() => { try { child.kill() } catch {} }, 150)
      killTimer.unref?.()
    }
    const stop = (message) => {
      if (settled || stopping) return
      stopping = new Error(message)
      clearTimeout(timer); clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      stopTimer = setTimeout(() => finish(reject, Object.assign(stopping, { code: 'STOP_UNCONFIRMED' })), 5000)
      stopTimer.unref?.()
      try { child.kill() } catch (err) { stopping.cause = err }
    }
    const parseLine = (line) => {
      const s = line.trim()
      if (!s) return
      let msg
      try { msg = JSON.parse(s) } catch { return }
      if (msg.error) { lastError = msg.error.message || JSON.stringify(msg.error); return gracefulClose() }
      if (msg.id === 1 && msg.result) {
        send({ jsonrpc: '2.0', method: 'initialized', params: {} })
        if (forkFromThreadId) {
          const forkParams = {
            threadId: forkFromThreadId, cwd, model, approvalPolicy: 'never', sandbox: 'danger-full-access',
            ...(reasoningEffort ? { config: { model_reasoning_effort: reasoningEffort } } : {}),
          }
          send({ jsonrpc: '2.0', id: 2, method: 'thread/fork', params: forkParams })
        } else {
          const startParams = { cwd, model, approvalPolicy: 'never', sandbox: 'danger-full-access', ...(reasoningEffort ? { reasoningEffort } : {}) }
          send({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: startParams })
        }
      } else if (msg.id === 2 && msg.result?.thread?.id) {
        threadId = msg.result.thread.id
        if (!notified) { notified = true; try { onSessionCreated?.(threadId) } catch {} }
        send({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: prompt }] } })
      } else if (msg.method === 'item/completed' && msg.params?.item?.type === 'agentMessage' && msg.params.item.text) {
        lastMsg = msg.params.item.text
      } else if (msg.method === 'turn/completed') {
        const turn = msg.params?.turn
        if (!lastMsg && Array.isArray(turn?.items)) {
          const item = [...turn.items].reverse().find((it) => it?.type === 'agentMessage' && it.text)
          if (item) lastMsg = item.text
        }
        if (turn?.status === 'failed' || turn?.error) lastError = turn?.error?.message || 'codex turn failed'
        else turnDone = true
        gracefulClose()
      } else if (msg.method === 'error') {
        lastError = msg.params?.message || msg.params?.error?.message || 'codex error'
        gracefulClose()
      }
    }

    const onAbort = () => stop(`${label} cancelled`)
    const timer = setTimeout(() => stop(`${label} timed out after ${timeoutMs}ms`), timeoutMs)
    timer.unref?.()
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8')
      let nl
      while ((nl = outBuf.indexOf('\n')) !== -1) { parseLine(outBuf.slice(0, nl)); outBuf = outBuf.slice(nl + 1) }
    })
    child.stderr.on('data', (chunk) => { errBuf += chunk.toString('utf8'); if (errBuf.length > 4096) errBuf = errBuf.slice(-2048) })
    child.on('error', (err) => { if (!stopping) finish(reject, err) })
    child.on('close', (code) => {
      if (outBuf.trim()) parseLine(outBuf)
      if (stopping) return finish(reject, stopping)
      if (lastError || (!turnDone && !lastMsg)) {
        return finish(reject, new Error(`Codex failed: ${lastError || errBuf.slice(-300) || `exit=${code}`}`))
      }
      finish(resolve, {
        sessionId: threadId, model: rawModel, resultText: lastMsg,
        evidence: { pid: child.pid, exit_code: code, raw_event_id: `codex:${threadId || taskId}:turn.completed`, timestamp: Date.now() },
      })
    })
    child.stdin.on('error', (err) => { if (!closing) stop(err.message) })
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Codex Desktop', title: 'Codex Desktop', version: '1.0.0' } } })
  })
}

async function executeCodexTaskImpl({
  taskId, sessionId, model = 'gpt-6.3-astra', prompt,
  cwd = DEFAULT_WORKSPACE_CWD,
  timeoutMs = 300000, signal, spawnImpl = spawn, onSessionCreated,
}) {
  const spec = parseCodexModelSpec(model)
  const rawModel = spec.reasoningEffort ? `${spec.model}@${spec.reasoningEffort}` : spec.model
  if (!sessionId) {
    return runAppServerTurn({ taskId, model: spec.model, reasoningEffort: spec.reasoningEffort, rawModel, prompt, cwd, timeoutMs, signal, spawnImpl, onSessionCreated })
  }
  const args = [
    'exec', 'resume', sessionId, '--json', '--skip-git-repo-check',
    '-c', `model="${spec.model}"`,
    '-c', 'sandbox_mode="danger-full-access"',
    ...(spec.reasoningEffort ? ['-c', `model_reasoning_effort="${spec.reasoningEffort}"`] : []),
    '-',
  ]
  let threadId = sessionId, lastMsg = '', turnDone = false, lastError = null

  try {
    return await runJsonlChild({
      cmd: resolveCodexExe(), args, cwd, prompt, timeoutMs, signal, spawnImpl, label: `Codex task ${taskId}`,
      onEvent(ev) {
        if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id
        if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) lastMsg = ev.item.text
        if (ev.type === 'turn.completed') turnDone = true
        if (ev.type === 'error' || ev.type === 'turn.failed') lastError = ev.message || ev.error?.message || 'codex error'
      },
      onResult({ code, pid, stderr }) {
        if (code !== 0 || (!turnDone && !lastMsg)) throw new Error(`Codex failed: ${lastError || stderr.slice(-300) || `exit=${code}`}`)
        return {
          sessionId: threadId, model: rawModel, resultText: lastMsg,
          evidence: { pid, exit_code: code, raw_event_id: `codex:${threadId || taskId}:turn.completed`, timestamp: Date.now() },
        }
      },
    })
  } catch (err) {
    // When Codex Desktop holds the single-writer lock on the bound thread, fork it via app-server
    // so full history is preserved on a fresh writer-owned thread and topic_bindings updates early.
    if (!signal?.aborted && /already has an active writer/i.test(String(err?.message || ''))) {
      return runAppServerTurn({
        taskId, forkFromThreadId: sessionId, model: spec.model, reasoningEffort: spec.reasoningEffort,
        rawModel, prompt, cwd, timeoutMs, signal, spawnImpl, onSessionCreated,
      })
    }
    throw err
  }
}

export const CODEX_ADAPTER = {
  name: 'codex', adapterType: 'local-inproc', capabilities: CODEX_CAPABILITIES,
  executeTask: executeCodexTask, probeSessionState,
}

const threads = new Map()
export async function probeSessionState({ sessionId, taskId }) {
  const entry = threads.get(sessionId)
  const verified = !!entry && (!taskId || entry.taskId === taskId)
  const activeRuns = entry?.children.size ?? 0
  return { verified, authenticated: verified, nativeSessionId: verified ? sessionId : null,
    state: !verified ? 'unknown' : activeRuns ? 'running' : 'idle', activeRuns,
    hasProgress: false, hasUnconfirmedWrites: !verified, hasResult: false }
}

/** Execute Codex and record only a redacted failure summary; errors are rethrown unchanged. */
export async function executeCodexTask(options = {}) {
  const startedAt = Date.now()
  const entry = { taskId: options.taskId, children: new Set() }
  const track = id => {
    if (!id) return
    threads.set(id, entry)
    if (threads.size > 512) {
      for (const [key, old] of threads) {
        if (!old.children.size && old !== entry) { threads.delete(key); break }
      }
    }
  }
  try { return await executeCodexTaskImpl({ ...options,
    spawnImpl(...args) {
      const child = (options.spawnImpl ?? spawn)(...args)
      entry.children.add(child)
      track(options.sessionId)
      child.once('close', () => entry.children.delete(child))
      return child
    },
    onSessionCreated(id) { track(id); options.onSessionCreated?.(id) },
  }) }
  catch (err) {
    try {
      options.diagLog?.error?.('codex_adapter', 'adapter_call_failed', {
        taskId: options.taskId, provider: 'codex', operation: 'codex_task', method: options.sessionId ? 'exec resume' : 'app-server',
        status: typeof err?.httpStatus === 'number' ? err.httpStatus : null, code: String(err?.code || (err?.killed ? 'TIMEOUT' : 'CODEX_FAILED')).slice(0, 80), durationMs: Math.max(0, Date.now() - startedAt),
        error: summarizeDiagFailure(err, 'CODEX_FAILED'),
      })
    } catch {}
    throw err
  }
}
