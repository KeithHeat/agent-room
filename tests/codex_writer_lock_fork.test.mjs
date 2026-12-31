import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { executeCodexTask } from '../adapters/codex/adapter.mjs'

test('executeCodexTask forks via app-server when exec resume hits active writer lock', async () => {
  const spawns = []
  const createdSessions = []
  const forkCalls = []

  const spawnImpl = (cmd, args) => {
    spawns.push({ cmd, args: [...args] })
    const child = new EventEmitter()
    child.pid = 7000 + spawns.length
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => { child.killed = true; child.emit('close', 0, null) }

    if (args[0] === 'exec' && args[1] === 'resume') {
      setImmediate(() => {
        child.stderr.write('Error: thread/resume: thread/resume failed: thread locked-tid-1 already has an active writer (code -32600)\n')
        child.emit('close', 1, null)
      })
      return child
    }

    if (args[0] === 'app-server') {
      let buf = ''
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const msg = JSON.parse(line)
          if (msg.method === 'initialize') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n')
          } else if (msg.method === 'thread/fork') {
            forkCalls.push(msg.params)
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'forked-tid-2' } } }) + '\n')
          } else if (msg.method === 'turn/start') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'agentMessage', text: '在的，已接续上下文' } } }) + '\n')
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n')
          }
        }
      })
      child.stdin.on('end', () => child.emit('close', 0, null))
      return child
    }

    throw new Error('unexpected spawn: ' + args.join(' '))
  }

  const res = await executeCodexTask({
    taskId: 'codex-lock-1',
    sessionId: 'locked-tid-1',
    model: 'gpt-6.3-astra@low',
    prompt: '@codex 在吗',
    cwd: 'C:\\Users\\Example User\\Documents',
    timeoutMs: 10000,
    signal: new AbortController().signal,
    spawnImpl,
    onSessionCreated: (sid) => createdSessions.push(sid),
  })

  assert.equal(spawns.length, 2)
  assert.equal(spawns[0].args[0], 'exec')
  assert.equal(spawns[1].args[0], 'app-server')
  assert.equal(forkCalls.length, 1)
  assert.equal(forkCalls[0].threadId, 'locked-tid-1')
  assert.deepEqual(forkCalls[0].config, { model_reasoning_effort: 'low' })
  assert.deepEqual(createdSessions, ['forked-tid-2'])
  assert.equal(res.sessionId, 'forked-tid-2')
  assert.equal(res.resultText, '在的，已接续上下文')
  assert.equal(res.model, 'gpt-6.3-astra@low')
})

test('executeCodexTask does not fork on unrelated exec resume failures', async () => {
  let spawnCount = 0
  const spawnImpl = () => {
    spawnCount += 1
    const child = new EventEmitter()
    child.pid = 7100
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => {}
    setImmediate(() => {
      child.stderr.write('Error: network unreachable\n')
      child.emit('close', 1, null)
    })
    return child
  }
  await assert.rejects(
    () => executeCodexTask({
      taskId: 'codex-err-1', sessionId: 'tid-1', model: 'gpt-6.3-astra', prompt: 'hi',
      cwd: 'C:\\Users\\Example User\\Documents', timeoutMs: 5000, signal: new AbortController().signal, spawnImpl,
    }),
    /network unreachable/
  )
  assert.equal(spawnCount, 1)
})
