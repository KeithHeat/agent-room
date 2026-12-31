import crypto from 'node:crypto'
import { callBroker } from '../broker/client.mjs'

export function signMailboxRequest({ method, path, bodyText = '', agent, secret, timestamp = Date.now(), nonce = crypto.randomUUID() }) {
  const stamp = String(timestamp)
  const sig = crypto.createHmac('sha256', secret).update(`${method}\n${path}\n${stamp}\n${nonce}\n${bodyText}`, 'utf8').digest('hex')
  return { 'Content-Type': 'application/json', 'X-Agent': agent, 'X-Timestamp': stamp, 'X-Nonce': nonce, 'X-Signature': sig }
}

export function signedFetch({ baseUrl, method, path, body, agent, secret, fetchImpl = fetch, extraHeaders = {} }) {
  const bodyText = body === undefined ? '' : JSON.stringify(body)
  const headers = { ...signMailboxRequest({ method, path, bodyText, agent, secret }), ...extraHeaders }
  return fetchImpl(new Request(`${baseUrl.replace(/\/$/, '')}${path}`, { method, headers, body: method === 'GET' ? undefined : bodyText }))
}

export function createOutboundClient({ baseUrl, secret, brokerPipe, brokerKey, fetchImpl = fetch, executePayload, extraHeaders = {}, enableWs = false, wsImpl = null, wsReconnectMs = 1000, wsReconnectMaxMs = 15000 }) {
  const call = (path, body) => signedFetch({ baseUrl, method: 'POST', path, body, agent: 'pc-broker', secret, fetchImpl, extraHeaders })
  async function pollOnce() {
    const res = await call('/v1/outbox/poll', {})
    if (!res.ok) throw new Error(`Mailbox poll HTTP ${res.status}`)
    const processed = []
    for (const item of (await res.json()).tasks || []) {
      let ackBody
      try {
        let execResult
        if (executePayload) execResult = await executePayload(item)
        else {
          const p = item.payload || {}
          const roomId = typeof p.roomId === 'string' ? p.roomId.trim() : ''
          if (!roomId) throw new Error('missing roomId in cloud payload')
          const disp = await callBroker({
            pipePath: brokerPipe, auth: brokerKey, agent: item.owner || 'muse', action: 'task_dispatch',
            payload: { roomId, targetAgent: p.targetAgent || 'antigravity', prompt: p.prompt || '', model: p.model, mode: p.mode || 'parallel', idempotencyKey: `cloud:${item.id}` },
          })
          if (!disp.ok) throw new Error(disp.error?.message || 'Local dispatch failed')
          execResult = { status: 'completed', result: disp.data, evidence: { pid: process.pid, raw_event_id: `local:${disp.data.taskId}`, timestamp: Date.now() } }
        }
        ackBody = { id: item.id, leaseId: item.leaseId, status: execResult.status || 'completed', evidence: execResult.evidence, result: execResult.result ?? null }
      } catch (err) {
        ackBody = { id: item.id, leaseId: item.leaseId, status: 'failed', evidence: { pid: process.pid, exit_code: 1, timestamp: Date.now() }, result: { error: err.message } }
        const ack = await call('/v1/outbox/result', ackBody)
        processed.push({ id: item.id, ackStatus: ack.status, error: err.message })
        continue
      }
      const ack = await call('/v1/outbox/result', ackBody)
      processed.push({ id: item.id, ackStatus: ack.status })
    }
    return processed
  }

  function startLoop({ intervalMs = 3000, onError = () => {}, onPollSuccess = null } = {}) {
    let stopped = false, timer = null, polling = false, pendingPollAgain = false, hintTimer = null
    let socket = null, wsRetryTimer = null, wsDelay = Math.max(50, Number(wsReconnectMs) || 1000)
    const schedulePollSoon = () => {
      if (stopped || hintTimer) return
      hintTimer = setTimeout(() => {
        hintTimer = null
        runPoll().then(() => { if (pendingPollAgain && !stopped) schedulePollSoon() })
      }, 15)
      hintTimer.unref?.()
    }
    const runPoll = async () => {
      if (stopped) return
      if (polling) { pendingPollAgain = true; return }
      polling = true
      let processed, succeeded = false
      try { processed = await pollOnce(); succeeded = true } catch (err) { onError(err) }
      polling = false
      if (pendingPollAgain) { pendingPollAgain = false; schedulePollSoon() }
      if (succeeded && !stopped && onPollSuccess) {
        try { await onPollSuccess(processed) } catch (err) { onError(err) }
      }
    }
    const tick = async () => {
      if (stopped) return
      await runPoll()
      if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref?.() }
    }
    const scheduleWsReconnect = (immediate = false) => {
      if (stopped || !enableWs || wsRetryTimer) return
      const delay = immediate ? 50 : wsDelay
      wsDelay = Math.min(Math.max(50, Number(wsReconnectMaxMs) || 15000), wsDelay * 2)
      wsRetryTimer = setTimeout(() => { wsRetryTimer = null; openWs() }, delay)
      wsRetryTimer.unref?.()
    }
    const openWs = () => {
      if (stopped || !enableWs) return
      const WsCtor = wsImpl || globalThis.WebSocket
      if (typeof WsCtor !== 'function') return
      const wsUrl = String(baseUrl).replace(/^http/i, 'ws').replace(/\/$/, '') + '/v1/ws'
      const headers = { ...signMailboxRequest({ method: 'GET', path: '/v1/ws', bodyText: '', agent: 'pc-broker', secret }), ...extraHeaders }
      let s
      try { s = new WsCtor(wsUrl, { headers }) } catch { scheduleWsReconnect(true); return }
      socket = s
      const attach = (name, fn) => {
        if (typeof s.addEventListener === 'function') s.addEventListener(name, fn)
        else s['on' + name] = fn
      }
      attach('open', () => { wsDelay = Math.max(50, Number(wsReconnectMs) || 1000); schedulePollSoon() })
      attach('message', (event) => {
        // Any push hint means the mailbox has new work: drain through the same pollOnce path (idempotent lease).
        schedulePollSoon()
      })
      attach('error', () => { try { s.close?.() } catch {} })
      attach('close', () => {
        if (socket === s) socket = null
        scheduleWsReconnect()
      })
    }
    tick()
    if (enableWs) openWs()
    return () => {
      stopped = true
      clearTimeout(timer); clearTimeout(hintTimer); clearTimeout(wsRetryTimer)
      try { socket?.close?.() } catch {}
      socket = null
    }
  }

  return { pollOnce, startLoop }
}
