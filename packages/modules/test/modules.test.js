'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { listModules, getModule, validatePlan, expandPlan, getPinFunctionName } = require('../index');
const { validateIr } = require('../../core/ir');

test('listModules 返回全部 6 个模块目录且不含 build 函数', () => {
  const list = listModules();
  assert.equal(list.length, 6);
  const ids = list.map((m) => m.id);
  for (const expected of [
    'usb_c_power_in',
    'li_charger_tp4056',
    'battery_connector',
    'power_switch',
    'ne555_astable',
    'led_breathing',
  ]) {
    assert.ok(ids.includes(expected), `缺少模块 ${expected}`);
  }
  for (const m of list) {
    assert.equal(m.build, undefined);
    assert.ok(typeof m.title === 'string' && m.title.length > 0);
    assert.ok(typeof m.source === 'string' && m.source.length > 0);
    assert.ok(Array.isArray(m.ports) && m.ports.length >= 2);
  }
});

test('每个模块单独 build 出的电路结构正确（引脚、网络数、LCSC 格式）', () => {
  for (const meta of listModules()) {
    const mod = getModule(meta.id);
    const counters = {};
    const alloc = {
      ref(p) {
        counters[p] = (counters[p] || 0) + 1;
        return `${p}${counters[p]}`;
      },
    };
    const defaults = {};
    for (const [k, def] of Object.entries(mod.params || {})) {
      defaults[k] = def.default;
    }
    const built = mod.build(defaults, alloc);
    assert.ok(Array.isArray(built.components) && built.components.length >= 1, `${meta.id} 器件为空`);
    for (const c of built.components) {
      assert.match(c.lcsc, /^C\d+$/, `${meta.id} 器件 ${c.ref} 的 LCSC 非法: ${c.lcsc}`);
    }
    for (const portDef of mod.ports) {
      const pins = built.ports[portDef.name];
      assert.ok(Array.isArray(pins) && pins.length >= 1, `${meta.id} 端口 ${portDef.name} 缺少引脚`);
    }
  }
});

test('li_charger_tp4056 参数化充电电流与 withLed=false', () => {
  const mod = getModule('li_charger_tp4056');
  const makeAlloc = () => {
    const c = {};
    return { ref: (p) => `${p}${(c[p] = (c[p] || 0) + 1)}` };
  };
  const b1000 = mod.build({ chargeCurrentMa: 1000, withLed: true }, makeAlloc());
  assert.ok(b1000.components.some((x) => x.lcsc === 'C22765' && x.value === '1.2k'));
  assert.equal(b1000.components.length, 8);

  const bNoLed = mod.build({ chargeCurrentMa: 250, withLed: false }, makeAlloc());
  assert.ok(bNoLed.components.some((x) => x.lcsc === 'C23162' && x.value === '4.7k'));
  assert.equal(bNoLed.components.length, 4);
  assert.equal(bNoLed.noConnect.length, 2);
});

test('validatePlan 拦截未知模块、未知端口、kind 不兼容、电压冲突', () => {
  const baseBoard = { widthMm: 50, heightMm: 40, layers: 2 };

  // 1. 未知模块
  const rUnknownMod = validatePlan({
    name: 'bad-mod',
    board: baseBoard,
    modules: [{ inst: 'm1', id: 'no_such_module', params: {} }],
    connections: [],
  });
  assert.equal(rUnknownMod.ok, false);
  assert.ok(rUnknownMod.errors.some((e) => e.includes('未知模块')));

  // 2. 未知端口
  const rUnknownPort = validatePlan({
    name: 'bad-port',
    board: baseBoard,
    modules: [
      { inst: 'usb', id: 'usb_c_power_in', params: {} },
      { inst: 'bat', id: 'battery_connector', params: {} },
    ],
    connections: [{ from: 'usb.NON_EXIST', to: 'bat.GND' }],
  });
  assert.equal(rUnknownPort.ok, false);
  assert.ok(rUnknownPort.errors.some((e) => e.includes('未知端口')));

  // 3. kind 不兼容（power 直连 ground）
  const rKindBad = validatePlan({
    name: 'bad-kind',
    board: baseBoard,
    modules: [
      { inst: 'usb', id: 'usb_c_power_in', params: {} },
      { inst: 'bat', id: 'battery_connector', params: {} },
    ],
    connections: [{ from: 'usb.VBUS', to: 'bat.GND' }],
  });
  assert.equal(rKindBad.ok, false);
  assert.ok(rKindBad.errors.some((e) => e.includes('端口类型不兼容')));

  // 4. 电压冲突（5V VBUS 直连 3.7V BAT）
  const rVoltBad = validatePlan({
    name: 'bad-voltage',
    board: baseBoard,
    modules: [
      { inst: 'usb', id: 'usb_c_power_in', params: {} },
      { inst: 'bat', id: 'battery_connector', params: {} },
    ],
    connections: [{ from: 'usb.VBUS', to: 'bat.BAT' }],
  });
  assert.equal(rVoltBad.ok, false);
  assert.ok(rVoltBad.errors.some((e) => e.includes('电压')));
});

test('expandPlan 生成全局唯一位号、正确合并网络并通过 packages/core 的 validateIr', () => {
  const plan = {
    name: 't1-breathing-test',
    board: { widthMm: 50, heightMm: 40, layers: 2 },
    modules: [
      { inst: 'usb', id: 'usb_c_power_in', params: {} },
      { inst: 'chg', id: 'li_charger_tp4056', params: { chargeCurrentMa: 580, withLed: true } },
      { inst: 'bat', id: 'battery_connector', params: {} },
      { inst: 'sw', id: 'power_switch', params: {} },
      { inst: 't555', id: 'ne555_astable', params: { freqHz: 0.5, duty: 0.55 } },
      { inst: 'led', id: 'led_breathing', params: { color: 'red' } },
    ],
    connections: [
      { from: 'usb.VBUS', to: 'chg.VIN' },
      { from: 'chg.BAT', to: 'bat.BAT' },
      { from: 'bat.BAT', to: 'sw.IN' },
      { from: 'sw.OUT', to: 't555.VCC' },
      { from: 'sw.OUT', to: 'led.VCC' },
      { from: 't555.OUT', to: 'led.IN' },
      { from: 'usb.GND', to: 'chg.GND' },
      { from: 'chg.GND', to: 'bat.GND' },
      { from: 'bat.GND', to: 't555.GND' },
      { from: 't555.GND', to: 'led.GND' },
    ],
  };

  const res = expandPlan(plan);
  assert.equal(res.ok, true, `expandPlan 失败: ${res.errors.join('; ')}`);
  assert.ok(res.ir);

  // 位号全局唯一
  const refs = res.ir.components.map((c) => c.ref);
  assert.equal(new Set(refs).size, refs.length, '存在重复位号');

  // GND 网络已合并所有模块的地引脚
  const gndNet = res.ir.nets.find((n) => n.name === 'GND');
  assert.ok(gndNet && gndNet.pins.length >= 12, 'GND 网络未正确合并');

  // 内部网络带实例前缀
  assert.ok(res.ir.nets.some((n) => n.name === 'usb_CC1'));
  assert.ok(res.ir.nets.some((n) => n.name === 't555_DISCH'));

  // 必须通过 core validateIr
  const irCheck = validateIr(res.ir);
  assert.equal(irCheck.ok, true, `validateIr 失败: ${irCheck.errors.join('; ')}`);
});

test('ne555_astable 支持 cmos(默认)/bipolar 变体，且 bipolar 接 <4.5V 电源时 validatePlan 报错', () => {
  const mod = getModule('ne555_astable');
  const makeAlloc = () => {
    const c = {};
    return { ref: (p) => `${p}${(c[p] = (c[p] || 0) + 1)}` };
  };

  // 默认 cmos 选用 C90760 (LMC555)
  const builtCmos = mod.build({ variant: 'cmos', freqHz: 0.5, duty: 0.55 }, makeAlloc());
  assert.ok(builtCmos.components.some((x) => x.lcsc === 'C90760' && x.value === 'LMC555'));

  // bipolar 选用 C46749 (NE555P)
  const builtBipolar = mod.build({ variant: 'bipolar', freqHz: 0.5, duty: 0.55 }, makeAlloc());
  assert.ok(builtBipolar.components.some((x) => x.lcsc === 'C46749' && x.value === 'NE555P'));

  const baseBoard = { widthMm: 50, heightMm: 40, layers: 2 };

  // bipolar 接 3.7V 单节锂电（<4.5V）必须报错
  const rBadBipolar = validatePlan({
    name: 'bad-bipolar-3v7',
    board: baseBoard,
    modules: [
      { inst: 'bat', id: 'battery_connector', params: {} },
      { inst: 't555', id: 'ne555_astable', params: { variant: 'bipolar', freqHz: 0.5, duty: 0.55 } },
    ],
    connections: [
      { from: 'bat.BAT', to: 't555.VCC' },
      { from: 'bat.GND', to: 't555.GND' },
    ],
  });
  assert.equal(rBadBipolar.ok, false);
  assert.ok(rBadBipolar.errors.some((e) => e.includes('4.5V') && e.includes('电压')));

  // cmos 接 3.7V 单节锂电必须通过
  const rOkCmos = validatePlan({
    name: 'ok-cmos-3v7',
    board: baseBoard,
    modules: [
      { inst: 'bat', id: 'battery_connector', params: {} },
      { inst: 't555', id: 'ne555_astable', params: { variant: 'cmos', freqHz: 0.5, duty: 0.55 } },
    ],
    connections: [
      { from: 'bat.BAT', to: 't555.VCC' },
      { from: 'bat.GND', to: 't555.GND' },
    ],
  });
  assert.equal(rOkCmos.ok, true, `cmos 接 3.7V 应通过: ${rOkCmos.errors.join('; ')}`);

  // bipolar 接 5V USB-C 必须通过
  const rOkBipolar5V = validatePlan({
    name: 'ok-bipolar-5v',
    board: baseBoard,
    modules: [
      { inst: 'usb', id: 'usb_c_power_in', params: {} },
      { inst: 't555', id: 'ne555_astable', params: { variant: 'bipolar', freqHz: 0.5, duty: 0.55 } },
    ],
    connections: [
      { from: 'usb.VBUS', to: 't555.VCC' },
      { from: 'usb.GND', to: 't555.GND' },
    ],
  });
  assert.equal(rOkBipolar5V.ok, true, `bipolar 接 5V 应通过: ${rOkBipolar5V.errors.join('; ')}`);
});

test('expandPlan 合并网络不使用裸端口名（参考 plan.json 展开后无 OUT 电源网，且命名确定）', () => {
  const planPath = path.resolve(__dirname, '..', '..', '..', 'runs', '20261204115348_design', 'plan.json');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));

  const res1 = expandPlan(plan);
  const res2 = expandPlan(plan);
  assert.equal(res1.ok, true, `expandPlan 失败: ${res1.errors.join('; ')}`);
  assert.equal(res2.ok, true);

  const names1 = res1.ir.nets.map((n) => n.name);
  const names2 = res2.ir.nets.map((n) => n.name);
  assert.deepEqual(names1, names2, '同一方案每次展开网名应完全一致');

  // 不再出现裸端口名 OUT 或 BAT
  assert.equal(names1.includes('OUT'), false, '不应出现有歧义的裸端口名 OUT');
  assert.ok(names1.includes('GND'), '应包含 GND');
  assert.ok(names1.includes('VBUS'), '应包含 VBUS');
  assert.ok(names1.includes('VBAT'), '应包含 VBAT');
  assert.ok(names1.includes('VBAT_SW'), '开关后电源轨应命名为 VBAT_SW');
  assert.ok(names1.includes('osc_OUT'), '555 信号输出网络应命名为 osc_OUT');

  // 确认 VBAT_SW 与 osc_OUT 引脚分离
  const vbatSw = res1.ir.nets.find((n) => n.name === 'VBAT_SW');
  const oscOut = res1.ir.nets.find((n) => n.name === 'osc_OUT');
  assert.ok(vbatSw.pins.includes('SW1.1') && vbatSw.pins.includes('U2.8') && vbatSw.pins.includes('Q1.3'));
  assert.ok(!vbatSw.pins.includes('U2.3'));
  assert.ok(oscOut.pins.includes('U2.3') && oscOut.pins.includes('R8.1'));
});

test('getPinFunctionName 为关键器件返回准确的引脚功能名', () => {
  assert.equal(getPinFunctionName('C90760', '3'), 'OUT');
  assert.equal(getPinFunctionName('C90760', '8'), 'VCC');
  assert.equal(getPinFunctionName('C2146', '1'), 'B(基极)');
  assert.equal(getPinFunctionName('C2146', '3'), 'C(集电极)');
  assert.equal(getPinFunctionName('C16581', '5'), 'BAT');
  assert.equal(getPinFunctionName('C2286', '1'), 'A(阳极)');
  assert.equal(getPinFunctionName('C72043', '2'), 'A(阳极)');
});

test('ne555_astable 占空比/频率选值反算写入 meta，且偏差超 ±10% 时 validatePlan/expandPlan 报警告', () => {
  const mod = getModule('ne555_astable');
  const makeAlloc = () => {
    const c = {};
    return { ref: (p) => `${p}${(c[p] = (c[p] || 0) + 1)}` };
  };

  // 1. 0.5Hz / 0.55：不再出现旧版 D≈0.67（偏差 21.2%）的问题，占空比误差控制在 10% 以内
  const built = mod.build({ variant: 'cmos', freqHz: 0.5, duty: 0.55 }, makeAlloc());
  assert.ok(built.meta, 'build 结果应包含 meta');
  assert.equal(built.meta.targetFreqHz, 0.5);
  assert.equal(built.meta.targetDuty, 0.55);
  assert.ok(built.meta.actualDuty > 0.5 && built.meta.actualDuty < 0.61, `实际占空比应接近 0.55，实际为 ${built.meta.actualDuty}`);
  assert.ok(built.meta.dutyErrorPct <= 10, `占空比偏差应在 10% 以内，实际为 ${built.meta.dutyErrorPct}%`);

  // 2. 0.5Hz / 0.55 频率偏差超过 10%，validatePlan 与 expandPlan 应返回 warnings 但不阻断 ok
  const baseBoard = { widthMm: 50, heightMm: 40, layers: 2 };
  const planWithWarn = {
    name: 't555-warn-test',
    board: baseBoard,
    modules: [
      { inst: 'bat', id: 'battery_connector', params: {} },
      { inst: 'osc', id: 'ne555_astable', params: { variant: 'cmos', freqHz: 0.5, duty: 0.55 } },
    ],
    connections: [
      { from: 'bat.BAT', to: 'osc.VCC' },
      { from: 'bat.GND', to: 'osc.GND' },
    ],
  };
  const vRes = validatePlan(planWithWarn);
  assert.equal(vRes.ok, true);
  assert.ok(Array.isArray(vRes.warnings) && vRes.warnings.length >= 1, '偏差超 ±10% 时 validatePlan 应报警告');
  assert.match(vRes.warnings[0], /超过 ±10%/);

  const eRes = expandPlan(planWithWarn);
  assert.equal(eRes.ok, true);
  assert.ok(Array.isArray(eRes.warnings) && eRes.warnings.length >= 1, '偏差超 ±10% 时 expandPlan 应报警告');

  // 3. 精准匹配的参数（如 0.65Hz / 0.55，对应 RA=22k, RB=100k, C=10uF -> f=0.650Hz, D=0.550）不应有警告
  const planExact = {
    ...planWithWarn,
    name: 't555-exact-test',
    modules: [
      { inst: 'bat', id: 'battery_connector', params: {} },
      { inst: 'osc', id: 'ne555_astable', params: { variant: 'cmos', freqHz: 0.65, duty: 0.55 } },
    ],
  };
  const vExact = validatePlan(planExact);
  assert.equal(vExact.ok, true);
  assert.equal(vExact.warnings.length, 0, `精准匹配不应有警告，实际: ${vExact.warnings.join('; ')}`);
});
