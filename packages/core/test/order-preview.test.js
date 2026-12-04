'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getOrderLinks, exportPreviews } = require('../index');

test('getOrderLinks 参数校验：缺 driver / projectPath / kinds 或非法 kind', async () => {
  const r1 = await getOrderLinks({ projectPath: 'D:\\a.eprj3' });
  assert.equal(r1.ok, false);
  assert.ok(r1.errors._input);

  const fakeDriver = {
    open: async () => ({ sessionId: 's1' }),
    invoke: async () => ({ value: {} }),
    close: async () => {},
  };

  const r2 = await getOrderLinks({ driver: fakeDriver, projectPath: '' });
  assert.equal(r2.ok, false);
  assert.ok(r2.errors._input);

  const r3 = await getOrderLinks({ driver: fakeDriver, projectPath: 'D:\\a.eprj3', kinds: [] });
  assert.equal(r3.ok, false);
  assert.ok(r3.errors._input);

  let opened = false;
  const r4 = await getOrderLinks({
    driver: {
      ...fakeDriver,
      open: async () => {
        opened = true;
        return { sessionId: 's1' };
      },
    },
    projectPath: 'D:\\a.eprj3',
    kinds: ['invalid_kind'],
  });
  assert.equal(r4.ok, false);
  assert.equal(opened, false);
  assert.ok(r4.errors.invalid_kind);
});

test('getOrderLinks 正常返回链接并关闭会话，绝不调用 place*Order', async () => {
  let closed = false;
  let invokedCode = '';
  const fakeDriver = {
    open: async ({ path: p }) => {
      assert.equal(p, 'D:\\fake\\board.eprj3');
      return { sessionId: 'sess-order-1' };
    },
    invoke: async (sid, { code, args }) => {
      assert.equal(sid, 'sess-order-1');
      invokedCode = code;
      assert.deepEqual(args.kinds, ['pcb', 'smt', 'components']);
      return {
        value: {
          links: {
            pcb: 'https://www.jlc.com/pcb/order/123',
            smt: 'https://www.jlc.com/smt/order/456',
            components: 'https://www.szlcsc.com/order/789',
          },
          errors: {},
        },
      };
    },
    close: async (sid, opts) => {
      assert.equal(sid, 'sess-order-1');
      assert.equal(opts.destroy, true);
      closed = true;
    },
  };

  const res = await getOrderLinks({
    driver: fakeDriver,
    projectPath: 'D:\\fake\\board.eprj3',
    kinds: ['pcb', 'smt', 'components'],
  });

  assert.equal(res.ok, true);
  assert.equal(closed, true);
  assert.equal(res.links.pcb, 'https://www.jlc.com/pcb/order/123');
  assert.equal(res.links.smt, 'https://www.jlc.com/smt/order/456');
  assert.equal(res.links.components, 'https://www.szlcsc.com/order/789');
  assert.deepEqual(res.errors, {});
  assert.equal(/place(Pcb|SmtComponents|Components)Order/.test(invokedCode), false);
});

test('getOrderLinks 返回 undefined/空时视为不满足下单条件并仍关闭会话', async () => {
  let closed = false;
  const fakeDriver = {
    open: async () => ({ sessionId: 'sess-order-2' }),
    invoke: async () => ({
      value: {
        links: { pcb: 'https://www.jlc.com/pcb/order/123' },
        errors: {},
      },
    }),
    close: async () => {
      closed = true;
    },
  };

  const res = await getOrderLinks({
    driver: fakeDriver,
    projectPath: 'D:\\fake\\board.eprj3',
    kinds: ['pcb', 'smt'],
  });

  assert.equal(res.ok, false);
  assert.equal(closed, true);
  assert.equal(res.links.pcb, 'https://www.jlc.com/pcb/order/123');
  assert.equal(res.errors.smt, '当前板子不满足下单条件');
});

test('getOrderLinks dryRun=true 与复用已打开的 cli 会话（不关闭复用的会话）', async () => {
  let opened = false;
  let closed = false;
  let receivedArgs = null;
  const fakeDriver = {
    sessions: async () => [
      {
        sessionId: 'sess-existing-cli',
        status: 'alive',
        origin: 'cli',
        path: 'D:/fake/board.eprj3',
      },
    ],
    open: async () => {
      opened = true;
      return { sessionId: 'sess-new' };
    },
    invoke: async (sid, { args }) => {
      assert.equal(sid, 'sess-existing-cli');
      receivedArgs = args;
      return {
        value: {
          ready: true,
          pcbUuid: 'pcb-uuid-001',
          links: {},
          errors: {},
        },
      };
    },
    close: async () => {
      closed = true;
    },
  };

  const res = await getOrderLinks({
    driver: fakeDriver,
    projectPath: 'D:\\fake\\board.eprj3',
    dryRun: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.ready, true);
  assert.equal(res.pcbUuid, 'pcb-uuid-001');
  assert.equal(res.reusedSession, true);
  assert.equal(opened, false);
  assert.equal(closed, false);
  assert.equal(receivedArgs.dryRun, true);
});

test('exportPreviews 正常导出非空 PNG 与失败不抛异常', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-w3-prev-'));
  const okDriver = {
    invoke: async () => {
      fs.writeFileSync(path.join(dir, 'schematic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.writeFileSync(path.join(dir, 'pcb.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return {
        value: {
          schematic: { ok: true, fileName: 'schematic.png' },
          pcb: { ok: true, fileName: 'pcb.png' },
        },
      };
    },
  };

  const resOk = await exportPreviews({ driver: okDriver, sessionId: 's1', previewDir: dir });
  assert.equal(resOk.schematicPng, path.join(dir, 'schematic.png'));
  assert.equal(resOk.pcbPng, path.join(dir, 'pcb.png'));
  assert.deepEqual(resOk.errors, {});

  const failDriver = {
    invoke: async () => {
      throw new Error('模拟渲染失败');
    },
  };
  const resFail = await exportPreviews({ driver: failDriver, sessionId: 's1', previewDir: dir });
  assert.equal(resFail.schematicPng, null);
  assert.equal(resFail.pcbPng, null);
  assert.equal(resFail.errors.schematic, '模拟渲染失败');
  assert.equal(resFail.errors.pcb, '模拟渲染失败');
});
