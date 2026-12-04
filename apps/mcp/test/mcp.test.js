'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createMcpHandler } = require('../server');

const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');

/**
 * 启动 MCP 子进程并提供按行发收 JSON-RPC 辅助方法
 */
function spawnMcpServer() {
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const pending = new Map();
  let buf = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  function request(method, params, id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function notify(method, params) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  function close() {
    return new Promise((resolve) => {
      child.once('close', () => resolve());
      child.stdin.end();
    });
  }

  return { child, request, notify, close };
}

test('MCP 子进程 stdio 端到端：initialize、notifications/initialized、ping、tools/list、lceda_list_modules', async () => {
  const client = spawnMcpServer();
  try {
    // 1. initialize
    const initRes = await client.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
      1
    );
    assert.equal(initRes.jsonrpc, '2.0');
    assert.equal(initRes.id, 1);
    assert.equal(typeof initRes.result.protocolVersion, 'string');
    assert.equal(initRes.result.serverInfo.name, 'lceda-agent');
    assert.ok(initRes.result.capabilities && initRes.result.capabilities.tools);

    // 2. notifications/initialized（无返回）
    client.notify('notifications/initialized', {});

    // 3. ping
    const pingRes = await client.request('ping', {}, 2);
    assert.equal(pingRes.id, 2);
    assert.deepEqual(pingRes.result, {});

    // 4. tools/list
    const listRes = await client.request('tools/list', {}, 3);
    const names = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'lceda_doctor',
      'lceda_list_modules',
      'lceda_run_ir',
      'lceda_design',
    ]);
    // 确认不暴露任何下单相关工具
    assert.equal(names.some((n) => /order|buy|pay|checkout/i.test(n)), false);

    // 5. tools/call lceda_list_modules（真实 packages/modules）
    const modRes = await client.request(
      'tools/call',
      { name: 'lceda_list_modules', arguments: {} },
      4
    );
    assert.equal(modRes.id, 4);
    assert.equal(modRes.result.isError, undefined);
    assert.equal(modRes.result.content[0].type, 'text');
    const parsed = JSON.parse(modRes.result.content[0].text);
    assert.ok(parsed.count >= 6);
    assert.ok(parsed.modules.some((m) => m.id === 'usb_c_power_in'));
  } finally {
    await client.close();
  }
});

test('MCP progress 通知：长任务提供 progressToken 时推送 notifications/progress', async () => {
  const notifications = [];
  const { handleMessage } = createMcpHandler({
    sendNotification: (n) => notifications.push(n),
    deps: {
      runDesign: async ({ onProgress }) => {
        onProgress({ stage: 'plan', status: 'running', message: '规划中' });
        onProgress({ stage: 'plan', status: 'done', message: '规划完成' });
        return {
          ok: true,
          summary: '通过',
          rounds: [{}],
          calls: [{}, {}],
          runDir: '/tmp/run',
          reportPath: '/tmp/run/design-report.md',
          reportJsonPath: '/tmp/run/design-report.json',
          pipeline: { acceptance: [{ item: '原理图 DRC', status: '通过', evidence: 'errors=0' }] },
        };
      },
    },
  });

  const res = await handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'lceda_design',
      arguments: { requirement: '点亮一颗 LED', maxRework: 1 },
      _meta: { progressToken: 'tok-1' },
    },
  });

  assert.equal(res.id, 10);
  assert.equal(res.result.isError, undefined);
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.rounds, 1);
  assert.ok(notifications.length >= 3);
  assert.equal(notifications[0].method, 'notifications/progress');
  assert.equal(notifications[0].params.progressToken, 'tok-1');
});
