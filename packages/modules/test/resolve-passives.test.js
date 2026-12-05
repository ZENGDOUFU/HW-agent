'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolvePassives,
  prepareModuleParts,
  prepareModulePartsStandalone,
  compileJsonModule,
  expandPlan,
} = require('../index');

function makeTempCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-passives-test-'));
  return path.join(dir, 'passives.json');
}

test('resolvePassives: 静态表优先命中（0603 10k 电阻 & 0805 22uF 电容）', async () => {
  const cachePath = makeTempCache();
  const res = await resolvePassives({
    driver: null,
    sessionId: null,
    cachePath,
    items: [
      { kind: 'resistor', value: '10k', package: '0603' },
      { kind: 'capacitor', value: '22uF', package: '0805' },
    ],
  });
  assert.equal(res.length, 2);
  assert.equal(res[0].ok, true);
  assert.equal(res[0].lcsc, 'C25804');
  assert.equal(res[0].source, 'static');
  assert.equal(res[1].ok, true);
  assert.equal(res[1].lcsc, 'C45783');
  assert.equal(res[1].source, 'static');
});

test('resolvePassives: 实时搜索按值最接近 -> Basic Part 优先 -> 库存多者优先，并写入缓存', async () => {
  const cachePath = makeTempCache();
  let invokeCount = 0;
  const fakeDriver = {
    async invoke(_sid, { code }) {
      invokeCount++;
      assert.match(code, /batchSearchDevices/);
      return {
        ok: true,
        value: [
          {
            wd: '10k 0402',
            devices: [
              {
                name: 'RC0402FR-0710KL_EXT',
                otherProperty: {
                  'Supplier Part': 'C10001',
                  'JLCPCB Part Class': 'Extended Part',
                  'Supplier Footprint': '0402',
                  Resistance: '10kΩ',
                  Stock: 500000,
                },
              },
              {
                name: '0402WGF1002TCE_LOW_STOCK',
                otherProperty: {
                  'Supplier Part': 'C10002',
                  'JLCPCB Part Class': 'Basic Part',
                  'Supplier Footprint': '0402',
                  Resistance: '10kΩ',
                  Stock: 1000,
                },
              },
              {
                name: '0402WGF1002TCE_HIGH_STOCK',
                otherProperty: {
                  'Supplier Part': 'C25744',
                  'JLCPCB Part Class': 'Basic Part',
                  'Supplier Footprint': '0402',
                  Resistance: '10kΩ',
                  Stock: 200000,
                },
              },
            ],
          },
        ],
      };
    },
  };

  // 第 1 次：走 live，选中 Basic Part 且库存更多的 C25744
  const r1 = await resolvePassives({
    driver: fakeDriver,
    sessionId: 'sess-1',
    cachePath,
    items: [{ kind: 'resistor', value: '10k', package: '0402' }],
  });
  assert.equal(invokeCount, 1);
  assert.equal(r1[0].ok, true);
  assert.equal(r1[0].lcsc, 'C25744');
  assert.equal(r1[0].partClass, 'Basic Part');
  assert.equal(r1[0].source, 'live');
  assert.equal(fs.existsSync(cachePath), true);

  // 第 2 次：无会话也能命中缓存
  const r2 = await resolvePassives({
    driver: null,
    sessionId: null,
    cachePath,
    items: [{ kind: 'resistor', value: '10k', package: '0402' }],
  });
  assert.equal(invokeCount, 1);
  assert.equal(r2[0].ok, true);
  assert.equal(r2[0].lcsc, 'C25744');
  assert.equal(r2[0].source, 'cache');
});

test('resolvePassives: 无会话且静态表/缓存未命中时返回清晰错误', async () => {
  const cachePath = makeTempCache();
  const res = await resolvePassives({
    driver: null,
    sessionId: null,
    cachePath,
    items: [{ kind: 'inductor', value: '4.7uH', package: '0603' }],
  });
  assert.equal(res[0].ok, false);
  assert.match(res[0].error, /无活动 EDA 会话/);
});

test('两阶段 prepareModuleParts + expandPlan：声明式模块含 0402 电阻与 0603 电感', async () => {
  const cachePath = makeTempCache();
  const customBuckJson = {
    format: 'lceda-agent/module@1',
    id: 'test_buck_3v3',
    title: '测试 Buck 3.3V',
    desc: '用于验证两阶段选料与仿真模板透传',
    sim: { template: 'buck', params: { vout: 3.3, efficiency: 0.9, ilimMa: 1000 } },
    pinNames: {
      C999001: { 1: 'VIN', 2: 'GND', 3: 'VOUT' },
    },
    components: [
      { role: 'ic', lcsc: 'C999001', refPrefix: 'U' },
      { role: 'r_fb', kind: 'resistor', value: '10k', package: '0402' },
      { role: 'l_sw', kind: 'inductor', value: '4.7uH', package: '0603' },
    ],
    ports: [
      { name: 'VIN', kind: 'power_in', voltage: 5, pins: ['ic.VIN'] },
      { name: 'VOUT', kind: 'power_out', voltage: 3.3, pins: ['ic.VOUT', 'l_sw.1', 'r_fb.1'] },
      { name: 'GND', kind: 'ground', pins: ['ic.GND', 'l_sw.2', 'r_fb.2'] },
    ],
    nets: [],
  };
  const extraMod = compileJsonModule(customBuckJson);

  const plan = {
    name: 'two-stage-test',
    board: { widthMm: 30, heightMm: 20, layers: 2 },
    modules: [
      { inst: 'usb', id: 'usb_c_power_in' },
      { inst: 'buck', id: 'test_buck_3v3' },
    ],
    connections: [
      { from: 'usb.VBUS', to: 'buck.VIN' },
      { from: 'usb.GND', to: 'buck.GND' },
    ],
  };

  // 无预解析直接 expandPlan 应报错（0402 10k 不在静态表）
  assert.throws(() => expandPlan(plan, { extraModules: [extraMod] }), /选料失败/);

  const fakeDriver = {
    async invoke() {
      return {
        ok: true,
        value: [
          {
            wd: '10k 0402',
            devices: [
              {
                name: '0402WGF1002TCE',
                otherProperty: {
                  'Supplier Part': 'C25744',
                  'JLCPCB Part Class': 'Basic Part',
                  'Supplier Footprint': '0402',
                  Resistance: '10kΩ',
                  Stock: 100000,
                },
              },
            ],
          },
          {
            wd: '4.7uH 0603',
            devices: [
              {
                name: 'MWSA0603-4.7uH',
                otherProperty: {
                  'Supplier Part': 'C19188762',
                  'JLCPCB Part Class': 'Extended Part',
                  'Supplier Footprint': '0603',
                  Inductance: '4.7uH',
                  Stock: 5000,
                },
              },
            ],
          },
        ],
      };
    },
  };

  const prep = await prepareModuleParts(plan, {
    driver: fakeDriver,
    sessionId: 'sess-2',
    cachePath,
    extraModules: [extraMod],
  });
  assert.equal(prep.ok, true);
  assert.equal(prep.items.length, 2);

  const expanded = expandPlan(plan, {
    extraModules: [extraMod],
    resolvedPassives: prep.resolvedPassives,
  });
  assert.equal(expanded.ok, true);
  const lcscs = expanded.ir.components.map((c) => c.lcsc);
  assert.ok(lcscs.includes('C25744'));
  assert.ok(lcscs.includes('C19188762'));
  const buckIc = expanded.ir.components.find((c) => c.lcsc === 'C999001');
  assert.equal(buckIc.sim.template, 'buck');
  assert.equal(buckIc.pinNames['3'], 'VOUT');
});

test('prepareModulePartsStandalone: 需实时搜索时自动开关 headless 会话', async () => {
  const cachePath = makeTempCache();
  let openedOpts = null;
  let closedId = null;
  const fakeDriver = {
    async open(opts) {
      openedOpts = opts;
      return { sessionId: 'headless-99' };
    },
    async close(sid) {
      closedId = sid;
    },
    async invoke() {
      return {
        ok: true,
        value: [
          {
            wd: '1R 1206',
            devices: [
              {
                name: '1206W4F100JT5E',
                otherProperty: {
                  'Supplier Part': 'C4356842',
                  'JLCPCB Part Class': 'Basic Part',
                  'Supplier Footprint': '1206',
                  Resistance: '1Ω',
                  Stock: 50000,
                },
              },
            ],
          },
        ],
      };
    },
  };

  const modJson = {
    format: 'lceda-agent/module@1',
    id: 'test_shunt',
    title: '测试采样电阻',
    desc: '1206 1R',
    components: [{ role: 'r1', kind: 'resistor', value: '1R', package: '1206' }],
    ports: [
      { name: 'A', kind: 'power_in', voltage: 5, pins: ['r1.1'] },
      { name: 'B', kind: 'power_out', voltage: 5, pins: ['r1.2'] },
    ],
  };
  const extraMod = compileJsonModule(modJson);
  const plan = {
    name: 'standalone-test',
    board: { widthMm: 20, heightMm: 20, layers: 2 },
    modules: [{ inst: 's1', id: 'test_shunt' }],
    connections: [],
  };

  const res = await prepareModulePartsStandalone({
    plan,
    driver: fakeDriver,
    cachePath,
    extraModules: [extraMod],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(openedOpts, { headless: true });
  assert.equal(closedId, 'headless-99');
});
