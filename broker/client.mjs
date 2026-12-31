import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MAX_FRAME_BYTES } from './auth.mjs'
import { getPipeName } from '../core/config.mjs'

const DEFAULT_BROKER_KEY_PATH = fileURLToPath(new URL('../secrets/broker.key', import.meta.url))

export const readBrokerKey = (keyPath = DEFAULT_BROKER_KEY_PATH) =>
  fs.readFileSync(keyPath, 'utf8').trim()

export function callBroker({
  pipePath = getPipeName(),
  auth,
  keyPath = process.env.KEITH_BROKER_KEY || DEFAULT_BROKER_KEY_PATH,
  agent, action, payload = {}, timeoutMs = 15000,
}) {
  const frame = JSON.stringify({ id: crypto.randomUUID(), auth: auth ?? readBrokerKey(process.env['KEITH_BROKER_KEY_' + String(agent).toUpperCase()] ?? keyPath), agent, action, payload }) + '\n'
  if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME_BYTES) return Promise.reject(new Error('Frame exceeds MAX_FRAME_BYTES (4MB)'))

  return new Promise((resolve, reject) => {
    let settled = false, buf = ''
    const sock = net.createConnection(pipePath)
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val) } }
    const timer = setTimeout(() => { sock.destroy(); done(reject, new Error(`Broker call timeout (${timeoutMs}ms): ${action}`)) }, timeoutMs)
    sock.on('connect', () => sock.write(frame, 'utf8'))
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      sock.end()
      try { done(resolve, JSON.parse(buf.slice(0, nl))) }
      catch (err) { done(reject, new Error(`Invalid JSON from broker: ${err.message}`)) }
    })
    sock.on('error', (err) => done(reject, err))
  })
}
