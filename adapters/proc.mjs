import { spawn } from 'node:child_process'

/** Shared JSONL child-process runner with pre-abort check, final-line flush, cleanup, and stop confirmation. */
export function runJsonlChild({
  cmd, args, cwd, prompt, timeoutMs = 300000, signal, label,
  spawnImpl = spawn, onEvent, onResult, onCleanup,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { onCleanup?.(); return reject(new Error(`${label} cancelled (pre-aborted)`)) }
    let child
    try {
      child = spawnImpl(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (err) { onCleanup?.(); return reject(err) }

    let outBuf = '', errBuf = '', settled = false, stopping = null, stopTimer = null
    const parseLine = (line) => {
      const s = line.trim()
      if (!s) return
      try { onEvent(JSON.parse(s)) } catch {}
    }
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer); clearTimeout(stopTimer)
      signal?.removeEventListener('abort', onAbort)
      onCleanup?.()
      fn(val)
    }
    const stop = (message) => {
      if (settled || stopping) return
      stopping = new Error(message)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      onCleanup?.()
      stopTimer = setTimeout(() => finish(reject, Object.assign(stopping, { code: 'STOP_UNCONFIRMED' })), 5000)
      stopTimer.unref?.()
      try { child.kill() } catch (err) { stopping.cause = err }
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
      try { finish(resolve, onResult({ code, pid: child.pid, stderr: errBuf })) }
      catch (err) { finish(reject, err) }
    })
    child.stdin.on('error', (err) => stop(err.message))
    child.stdin.write(prompt, 'utf8')
    child.stdin.end()
  })
}
