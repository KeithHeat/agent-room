import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { startBrokerServer } from '../broker/server.mjs';

test('Unified stdio MCP Server: initialize, tools/list, room_post, room_read', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keith-mcp-test-'));
  const pipePath = `\\\\.\\pipe\\LOCAL\\keith-mcp-test-${crypto.randomBytes(6).toString('hex')}`;
  const srv = await startBrokerServer({ autoDispatch: false, baseDir: tmpDir, pipePath });

  const child = spawn(process.execPath, ['mcp/broker-mcp.mjs', '--agent=dsh'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, KEITH_BROKER_PIPE: pipePath, KEITH_BROKER_KEY: srv.keyPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', {});
    assert.equal(init.result.serverInfo.name, 'agent-room-broker-dsh');
    assert.ok(init.result.capabilities.resources);

    const list = await rpc(2, 'tools/list', {});
    assert.equal(list.result.tools.length, 39);
    const openBoardTool = list.result.tools.find((t) => t.name === 'open_board');
    assert.equal(openBoardTool.title, 'Agent Room');
    assert.ok(openBoardTool.description.includes('Agent Room'));
    assert.equal(openBoardTool._meta.ui.resourceUri, 'ui://agent-broker/board.html');
    const roomPostTool = list.result.tools.find((t) => t.name === 'room_post');
    assert.equal(roomPostTool.inputSchema.properties.broadcast.type, 'boolean');
    assert.ok(roomPostTool.description.includes('broadcast: true'));
    assert.ok(roomPostTool.description.includes('all other agents'));
    assert.ok(roomPostTool.description.includes('limits still apply'));
    assert.equal(roomPostTool.inputSchema.required.includes('broadcast'), false);
    const entrypoints = openBoardTool._meta['com.google.antigravity/ui'].entrypoints;
    assert.equal(entrypoints.length, 2);
    assert.deepEqual(entrypoints.map((e) => [e.type, e.title]), [['aux_pane', 'Agent Room'], ['global', 'Agent Room']]);
    assert.equal(JSON.stringify(list.result).includes('四家群聊'), false);

    const resList = await rpc(21, 'resources/list', {});
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].name, 'Agent Room');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(JSON.stringify(resList.result).includes('四家群聊'), false);

    const resRead = await rpc(22, 'resources/read', { uri: 'ui://agent-broker/board.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    const appHtml = resRead.result.contents[0].text;
    assert.ok(appHtml.includes('<title>Agent Room</title>'));
    assert.ok(appHtml.includes('http://127.0.0.1:18866/board'));
    assert.equal(appHtml.includes('四家群聊'), false);
    assert.deepEqual(resRead.result.contents[0]._meta.ui.csp.frameDomains, ['http://127.0.0.1:18866']);

    const openRes = await rpc(23, 'tools/call', { name: 'open_board', arguments: {} });
    assert.equal(openRes.result.isError, false);
    assert.equal(openRes.result.structuredContent.roomId, '', 'omitted roomId must not be hardcoded to main-group');
    assert.equal(openRes.result.structuredContent.url, 'http://127.0.0.1:18866/board');
    const openedText = openRes.result.content[0].text;
    assert.ok(openedText.includes('Opened Agent Room board'));
    assert.ok(openedText.includes('most recently active non-archived room'));
    assert.equal(openedText.includes('main-group'), false);
    assert.equal(JSON.stringify(openRes.result.structuredContent).includes('main-group'), false);
    assert.equal(openedText.includes('四家群聊'), false);

    const explicitOpen = await rpc(24, 'tools/call', { name: 'open_board', arguments: { roomId: 'mcp-room' } });
    assert.equal(explicitOpen.result.isError, false);
    assert.equal(explicitOpen.result.structuredContent.roomId, 'mcp-room');
    assert.equal(explicitOpen.result.structuredContent.url, 'http://127.0.0.1:18866/board');
    assert.ok(explicitOpen.result.content[0].text.includes('for room mcp-room'));

    const post = await rpc(3, 'tools/call', {
      name: 'room_post',
      arguments: { roomId: 'mcp-room', content: '@codex 校验 MCP 群聊写入' },
    });
    assert.equal(post.result.isError, false);
    const parsedPost = JSON.parse(post.result.content[0].text);
    assert.equal(parsedPost.ok, true);
    assert.deepEqual(parsedPost.data.wakeups, ['codex']);

    const read = await rpc(4, 'tools/call', {
      name: 'room_read',
      arguments: { roomId: 'mcp-room' },
    });
    const parsedRead = JSON.parse(read.result.content[0].text);
    assert.equal(parsedRead.data.messages.length, 1);

    const broadcastPost = await rpc(5, 'tools/call', {
      name: 'room_post',
      arguments: { roomId: 'mcp-broadcast-room', content: '请全员知悉', broadcast: true },
    });
    assert.equal(broadcastPost.result.isError, false);
    const parsedBroadcast = JSON.parse(broadcastPost.result.content[0].text);
    assert.equal(parsedBroadcast.ok, true);
    const broadcast = parsedBroadcast.data;
    assert.deepEqual(broadcast.wakeups, ['muse', 'codex', 'antigravity']);
    assert.deepEqual(broadcast.dispatched.map((item) => item.agent), broadcast.wakeups);
    assert.deepEqual(broadcast.dispatched[0], { agent: 'muse', taskId: null, wake: true });
    for (const local of broadcast.dispatched.slice(1)) {
      assert.equal(typeof local.taskId, 'string');
      assert.equal(local.wake, true);
    }
    const outbox = srv.store.get('SELECT * FROM outbox WHERE dedup_key=?', 'muse:mcp-broadcast-room:' + broadcast.msgId);
    assert.ok(outbox);
    assert.equal(outbox.kind, 'muse');
    assert.deepEqual(JSON.parse(outbox.payload_json), {
      roomId: 'mcp-broadcast-room', msgId: broadcast.msgId, source_msg_id: broadcast.msgId,
      sender: 'dsh', content: '请全员知悉',
    });
    const localTasks = srv.store.all('SELECT target_agent, origin_agent, exec_status FROM tasks WHERE source_msg_id=? ORDER BY rowid', broadcast.msgId);
    assert.deepEqual(localTasks.map((task) => ({ ...task })), [
      { target_agent: 'codex', origin_agent: 'dsh', exec_status: 'queued' },
      { target_agent: 'antigravity', origin_agent: 'dsh', exec_status: 'queued' },
    ]);
    assert.equal(srv.store.get('SELECT mentions_json FROM messages WHERE msg_id=?', broadcast.msgId).mentions_json, '["all"]');
  } finally {
    child.kill();
    await srv.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
