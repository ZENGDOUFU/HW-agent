'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDriver, LcedaError, parseVersionFromHelp } = require('../index');

/**
 * 构造一个可控的假 spawn，记录每次调用参数并按回调输出 stdout/exitCode
 */
function createMockSpawn(handler) {
  const calls = [];
  function mockSpawn(exe, args, opts) {
    calls.push({ exe, args: [...args], opts });
    const child = new EventEmitter();
    child.pid = 12345;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};

    if (exe === 'taskkill') {
      child.unref = () => {};
      return child;
    }

    const plan = handler(exe, args, calls.length);
    if (plan && plan.hang) {
      return child;
    }
    setImmediate(() => {
      if (plan && plan.stdout) child.stdout.emit('data', Buffer.from(plan.stdout, 'utf8'));
      if (plan && plan.stderr) child.stderr.emit('data', Buffer.from(plan.stderr, 'utf8'));
      child.emit('close', plan && typeof plan.exitCode === 'number' ? plan.exitCode : 0);
    });
    return child;
  }
  return { mockSpawn, calls };
}

describe('packages/lceda 驱动层单测', () => {
  it('parseVersionFromHelp 能解析国内外版本号', () => {
    assert.equal(parseVersionFromHelp('JLCEDA Pro 4.1.123.e61f456f\n\nUsage:'), '4.1.123.e61f456f');
    assert.equal(parseVersionFromHelp('EasyEDA Pro 4.1.99\n'), '4.1.99');
  });

  it('detect / doctor / open / sessions / close 参数拼装与信封解析', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-test-'));
    try {
      const { mockSpawn, calls } = createMockSpawn((exe, args) => {
        if (args[0] === '--help') return { stdout: 'JLCEDA Pro 4.1.123.e61f456f\n' };
        if (args[0] === 'doctor') return { stdout: JSON.stringify({ ok: true, value: { connected: true } }) };
        if (args[0] === 'open') return { stdout: JSON.stringify({ ok: true, value: { sessionId: 'sess-1', headless: true } }) };
        if (args[0] === 'session' && args[1] === 'list') {
          return { stdout: JSON.stringify({ ok: true, value: [{ sessionId: 'sess-1', origin: 'cli' }] }) };
        }
        if (args[0] === 'session' && args[1] === 'close') {
          return { stdout: JSON.stringify({ ok: true, value: { closed: true } }) };
        }
        return { stdout: JSON.stringify({ ok: true, value: null }) };
      });

      const driver = createDriver({
        exePath: 'D:/带 空格/中文目录/lceda-pro.exe',
        evidenceDir: tmpDir,
        spawnImpl: mockSpawn,
      });

      const det = await driver.detect();
      assert.equal(det.exePath, 'D:/带 空格/中文目录/lceda-pro.exe');
      assert.equal(det.version, '4.1.123.e61f456f');

      const doc = await driver.doctor();
      assert.equal(doc.ok, true);
      assert.equal(doc.value.connected, true);

      const opened = await driver.open({ path: 'C:/项目/测试.eprj3', headless: true });
      assert.equal(opened.sessionId, 'sess-1');
      assert.deepEqual(calls[2].args, ['open', '--path', 'C:/项目/测试.eprj3', '--headless', 'true']);

      const list = await driver.sessions();
      assert.equal(list.length, 1);
      assert.equal(list[0].sessionId, 'sess-1');

      await driver.close('sess-1', { destroy: true });
      assert.deepEqual(calls[4].args, ['session', 'close', '--session', 'sess-1', '--destroy']);

      // 确认每次调用都落盘了证据文件
      const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.json'));
      assert.ok(files.length >= 5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('invoke 大代码自动写临时文件走 --code-file，并在结束后清理', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-test-'));
    let capturedCodeFile = null;
    let capturedContent = null;
    try {
      const { mockSpawn, calls } = createMockSpawn((exe, args) => {
        const idx = args.indexOf('--code-file');
        if (idx >= 0) {
          capturedCodeFile = args[idx + 1];
          capturedContent = fs.readFileSync(capturedCodeFile, 'utf8');
        }
        return { stdout: JSON.stringify({ ok: true, value: { sum: 42 } }) };
      });

      const driver = createDriver({
        exePath: 'fake-lceda.exe',
        evidenceDir: tmpDir,
        spawnImpl: mockSpawn,
      });

      const bigCode = `// ${'x'.repeat(3000)}\nreturn { sum: __CLI__.args.a + __CLI__.args.b };`;
      const res = await driver.invoke('s-1', { code: bigCode, args: { a: 20, b: 22 }, timeoutMs: 900000 });
      assert.equal(res.ok, true);
      assert.equal(res.value.sum, 42);
      assert.ok(capturedCodeFile, '应使用 --code-file');
      assert.equal(capturedContent, bigCode);
      assert.equal(fs.existsSync(capturedCodeFile), false, '临时文件应在调用结束后清理');
      assert.ok(calls[0].args.includes('--timeout'));
      assert.ok(calls[0].args.includes('900000'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ok:false 时抛出带 code/message 的 LcedaError', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-test-'));
    try {
      const { mockSpawn } = createMockSpawn(() => ({
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'EXECUTION_ERROR', message: 'ReferenceError: foo is not defined' },
        }),
      }));

      const driver = createDriver({
        exePath: 'fake-lceda.exe',
        evidenceDir: tmpDir,
        spawnImpl: mockSpawn,
      });

      await assert.rejects(
        () => driver.invoke('s-1', { code: 'return foo;' }),
        (err) => {
          assert.ok(err instanceof LcedaError);
          assert.equal(err.code, 'EXECUTION_ERROR');
          assert.match(err.message, /foo is not defined/);
          return true;
        }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('docApi / docFormat / formatValidate 参数拼装正确', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-test-'));
    try {
      const { mockSpawn, calls } = createMockSpawn(() => ({
        stdout: JSON.stringify({ ok: true, value: { ok: true } }),
      }));

      const driver = createDriver({
        exePath: 'fake-lceda.exe',
        evidenceDir: tmpDir,
        spawnImpl: mockSpawn,
      });

      await driver.docApi({ className: 'PCB_ManufactureData', methodName: 'getGerberFile' });
      await driver.docFormat({ search: 'stroke' });
      await driver.formatValidate('C:/test/page.esch2');

      assert.deepEqual(calls[0].args, ['doc', 'api', '--class-name', 'PCB_ManufactureData', '--method-name', 'getGerberFile']);
      assert.deepEqual(calls[1].args, ['doc', 'format', '--search', 'stroke']);
      assert.deepEqual(calls[2].args, ['format', 'validate', '--file', 'C:/test/page.esch2']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
