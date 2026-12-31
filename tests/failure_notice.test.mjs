import test from 'node:test'
import assert from 'node:assert/strict'
import { executeAntigravityTask, formatAgentApiError } from '../adapters/antigravity/adapter.mjs'
import { createStore } from '../core/store.mjs'
import { createRouter } from '../core/router.mjs'
import { createLocalDispatcher, formatFailureNotice } from '../broker/dispatcher.mjs'

const offlineSidecarFetch = async () => { throw new Error('offline test: sidecar disabled') }

test('antigravity send-message failure surfaces LS stdout error without prompt or csrf token', async () => {
  const prompt = 'SECRET_PROMPT_TEXT ' + 'P'.repeat(200)
  const csrf = 'csrf-secret-token-abc123'
  const stdout = JSON.stringify({ error: 'conversation 12c0f7c4 invalid for primary project; csrfToken=' + csrf })
  const raw = Object.assign(
    new Error('Command failed: mock.exe agentapi send-message cid ' + prompt + ' --csrf=' + csrf),
    { code: 1, stdout, stderr: '' },
  )
  let thrown
  await assert.rejects(
    executeAntigravityTask({
      taskId: 't-fail', sessionId: 'cid', prompt,
      runtime: { lsAddress: 'mock.invalid', csrfToken: csrf, agentApiExe: 'mock.exe' },
      pollMs: 5, timeoutMs: 500, readReply: () => null, sidecarFetch: offlineSidecarFetch,
      runFile: async () => { throw raw },
    }),
    (err) => {
      thrown = err
      assert.equal(err.code, 'ANTIGRAVITY_SEND_FAILED')
      assert.match(err.message, /^agentapi send-message failed \(code=1\): /)
      assert.match(err.message, /conversation 12c0f7c4 invalid for primary project/)
      assert.match(err.message, /\[redacted\]/)
      assert.doesNotMatch(err.message, /SECRET_PROMPT_TEXT/)
      assert.ok(!err.message.includes(csrf), 'raw csrf token must not leak')
      assert.ok(err.message.length <= 500, 'message must stay bounded')
      assert.equal(err.cause, raw)
      return true
    },
  )
  assert.ok(thrown)
  assert.ok((thrown.message.match(/\[redacted\]/g) || []).length >= 1)
})

test('formatAgentApiError falls back to stderr, truncates long detail, and never echoes err.message', () => {
  const fromStderr = formatAgentApiError({ code: 2, stdout: '   ', stderr: 'permission denied\nby LS' })
  assert.equal(fromStderr, 'agentapi send-message failed (code=2): permission denied by LS')
  const long = formatAgentApiError({ killed: true, stdout: '', stderr: 'E'.repeat(2000) })
  assert.ok(long.length <= 500)
  assert.ok(long.endsWith('…'))
  assert.match(long, /^agentapi send-message failed \(code=timeout\): /)
  const bare = formatAgentApiError(new Error('Command failed with whole prompt inside'), { prompt: 'whole prompt' })
  assert.doesNotMatch(bare, /Command failed|whole prompt/)
  assert.equal(bare, 'agentapi send-message failed (code=unknown): no error output')
})

test('formatAgentApiError keeps real LS error text for short prompts and strips only prompts of 16+ chars', () => {
  const detail = 'permission_denied: @antigravity rejected task a; rpc error detail'
  for (const prompt of ['a', '@antigravity', 'error']) {
    const out = formatAgentApiError({ code: 1, stdout: JSON.stringify({ error: detail }), stderr: '' }, { prompt, csrfToken: 'csrf-secret-token-123456' })
    assert.equal(out, 'agentapi send-message failed (code=1): ' + detail)
  }
  const short = 'p'.repeat(15)
  assert.match(formatAgentApiError({ code: 1, stdout: 'log ' + short + ' tail', stderr: '' }, { prompt: short }), new RegExp('log ' + short + ' tail'))
  const long = 'p'.repeat(16)
  assert.equal(formatAgentApiError({ code: 1, stdout: 'log ' + long + ' tail', stderr: '' }, { prompt: long }), 'agentapi send-message failed (code=1): log [prompt omitted] tail')
})

test('formatFailureNotice keeps real error text for short prompts and strips only prompts of 16+ chars', () => {
  const detail = 'rpc error: permission_denied for @antigravity; bad parameter a, error detail'
  for (const prompt of ['a', '@antigravity', 'error']) {
    assert.equal(formatFailureNotice(new Error(detail), prompt), '[执行失败] ' + detail)
  }
  const short = 'p'.repeat(15)
  assert.equal(formatFailureNotice(new Error('log ' + short + ' tail'), short), '[执行失败] log ' + short + ' tail')
  const long = 'p'.repeat(16)
  assert.equal(formatFailureNotice(new Error('log ' + long + ' tail'), long), '[执行失败] log [prompt omitted] tail')
})

test('previewContext excludes failure notify in both branches and keeps normal notify and chat', (t) => {
  const store = createStore(':memory:')
  t.after(() => store.close())
  const router = createRouter(store)
  router.postMessage({ roomId: 'r', sender: 'antigravity', content: '[执行失败] agentapi send-message failed (code=1): boom', msgType: 'notify' })
  router.postMessage({ roomId: 'r', sender: 'dsh', content: 'normal notice', msgType: 'notify' })
  router.postMessage({ roomId: 'r', sender: 'dsh', content: '[执行失败] manual chat is ordinary text' })
  router.postMessage({ roomId: 'r', sender: 'dsh', content: 'OK' })
  const last = router.postMessage({ roomId: 'r', sender: 'keith', content: 'OK' })

  const withSource = store.createTask({ roomId: 'r', originAgent: 'keith', targetAgent: 'codex', prompt: 'OK', sourceMsgId: last.msgId })
  assert.deepEqual(store.previewContext(withSource).rows.map((m) => m.content),
    ['normal notice', '[执行失败] manual chat is ordinary text', 'OK'])

  const withoutSource = store.createTask({ roomId: 'r', originAgent: 'keith', targetAgent: 'codex', prompt: 'a fresh prompt' })
  assert.deepEqual(store.previewContext(withoutSource).rows.map((m) => m.content),
    ['normal notice', '[执行失败] manual chat is ordinary text', 'OK', 'OK'])
})

test('dispatcher failure notify is single-line, redacted, truncated and never carries the prompt', async (t) => {
  const store = createStore(':memory:')
  const router = createRouter(store)
  const longPrompt = 'PROMPT_MARKER_' + 'Q'.repeat(1200)
  const noticeErr = new Error(
    'Command failed: agy.exe agentapi send-message old-cid ' + longPrompt +
    '\nANTIGRAVITY_CSRF_TOKEN=super-secret-token\nAuthorization: Bearer abc.def.ghi ' + 'Z'.repeat(800),
  )
  const d = createLocalDispatcher({ store, router, adapters: { antigravity: async () => { throw noticeErr } } })
  t.after(async () => { await d.scheduler.stop(); store.close() })
  d.scheduler.start()
  const { taskId } = router.dispatchTask({ sender: 'keith', roomId: 'r', targetAgent: 'antigravity', prompt: longPrompt })
  await d.runTaskAsync(taskId)
  assert.equal(store.getTask(taskId).exec_status, 'failed')
  const notices = store.all("SELECT content,msg_type FROM messages WHERE room_id='r' AND msg_type='notify' AND content LIKE '[执行失败]%'")
  assert.equal(notices.length, 1)
  const content = notices[0].content
  assert.ok(content.startsWith('[执行失败] '))
  assert.ok(content.length <= 300, 'notice length ' + content.length)
  assert.ok(content.endsWith('…'))
  assert.doesNotMatch(content, /[\r\n]/)
  assert.ok(!content.includes('PROMPT_MARKER_'))
  assert.ok(!content.includes('super-secret-token'))
  assert.ok(!content.includes('abc.def.ghi'))
  assert.match(content, /\[redacted\]/)
  assert.equal(store.get("SELECT count(*) n FROM messages WHERE room_id='r' AND msg_type='chat'").n, 1)
  assert.equal(store.get("SELECT count(*) n FROM messages WHERE room_id='r' AND msg_type='notify'").n, 1)
})

test('dispatcher failure notice for antigravity-style adapter error stays compact and keeps real detail', async (t) => {
  const store = createStore(':memory:')
  const router = createRouter(store)
  const prompt = 'REAL_PROMPT ' + 'W'.repeat(900)
  const csrf = 'csrf-live-token-987654321'
  const raw = Object.assign(new Error('Command failed: mock.exe agentapi send-message cid ' + prompt), {
    code: 1,
    stdout: JSON.stringify({ error: 'SendAgentMessage rejected: project mismatch' }),
    stderr: '',
  })
  const d = createLocalDispatcher({
    store, router,
    adapters: {
      antigravity: async (args) => {
        try {
          await executeAntigravityTask({ ...args, sessionId: 'cid-1', prompt: args.prompt, runtime: { lsAddress: 'mock.invalid', csrfToken: csrf, agentApiExe: 'mock.exe' }, timeoutMs: 500, pollMs: 5, readReply: () => null, sidecarFetch: offlineSidecarFetch, runFile: async () => { throw raw } })
        } catch (err) { throw err }
      },
    },
  })
  t.after(async () => { await d.scheduler.stop(); store.close() })
  d.scheduler.start()
  const { taskId } = router.dispatchTask({ sender: 'keith', roomId: 'r', targetAgent: 'antigravity', prompt })
  await d.runTaskAsync(taskId)
  const task = store.getTask(taskId)
  assert.equal(task.exec_status, 'failed')
  assert.match(task.last_error, /SendAgentMessage rejected: project mismatch/)
  assert.ok(!task.last_error.includes('REAL_PROMPT'))
  const notice = store.get("SELECT content FROM messages WHERE room_id='r' AND msg_type='notify' AND content LIKE '[执行失败]%'")
  assert.match(notice.content, /SendAgentMessage rejected: project mismatch/)
  assert.ok(!notice.content.includes('REAL_PROMPT'))
  assert.ok(!notice.content.includes(csrf))
  assert.ok(notice.content.length < 200)
})
