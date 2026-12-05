'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  evalSafeExpr,
  evalCalcMap,
  PASSIVE_TABLE,
  pickPassive,
  validateModuleJson,
  compileJsonModule,
  loadModules,
  listModules,
  expandPlan,
  getPinFunctionName,
  saveDraft,
  approveDraft,
  rejectDraft,
  removeUserModule,
  listModuleDrafts,
  listUserModules,
} = require('..');

/**
 * 手写示例声明式 JSON 模块：AMS1117-3.3 LDO（C6186 经本机 JLCEDA Pro 实测确认为 Basic Part）
 */
function makeAms1117Json(overrides = {}) {
  return {
    format: 'lceda-agent/module@1',
    id: 'ldo_ams1117_3v3',
    title: 'AMS1117-3.3 线性稳压器',
    desc: '基于 AMS1117-3.3 (C6186, SOT-223) 的 5V 转 3.3V 稳压模块，带输入 10uF 与输出 22uF 滤波电容及电源指示限流电阻。',
    status: 'draft',
    source: {
      lcsc: 'C6186',
      datasheetUrl: 'https://www.advanced-monolithic.com/pdf/ds1117.pdf',
      refs: [{ claim: '典型应用电路：输出推荐 22uF 电容', page: 4 }],
    },
    params: {
      vinNom: { type: 'number', default: 5, desc: '标称输入电压 V', min: 4.5, max: 12 },
      cinUf: { type: 'number', default: 10, desc: '输入电容 uF', min: 1, max: 22 },
    },
    calc: {
      rBias: 'Math.round((vinNom - 1.8) / 0.003)',
      cinFarad: 'cinUf * 1e-6',
    },
    components: [
      { role: 'main', lcsc: 'C6186', refPrefix: 'U', desc: 'AMS1117-3.3 LDO' },
      { role: 'cin', kind: 'capacitor', value: '{{ calc.cinFarad }}', package: '0603', refPrefix: 'C', desc: '输入滤波电容' },
      { role: 'cout', kind: 'capacitor', value: '22uF', package: '0805', refPrefix: 'C', desc: '输出滤波电容' },
      { role: 'rload', kind: 'resistor', value: '{{ calc.rBias }}', package: '0603', refPrefix: 'R', desc: '最小负载电阻' },
    ],
    nets: [
      { name: 'VOUT_LOAD', pins: ['main.VOUT', 'cout.1', 'rload.1'] },
    ],
    ports: [
      { name: 'VIN', kind: 'power_in', voltage: 5, voltageMin: 4.5, voltageMax: 12, currentMa: 800, pins: ['main.VIN', 'cin.1'] },
      { name: 'VOUT', kind: 'power_out', voltage: 3.3, currentMa: 800, pins: ['main.VOUT', 'cout.1'] },
      { name: 'GND', kind: 'ground', pins: ['main.GND', 'cin.2', 'cout.2', 'rload.2'] },
    ],
    noConnect: [],
    pinNames: {
      C6186: {
        1: 'GND',
        2: 'VOUT',
        3: 'VIN',
      },
    },
    sim: { model: 'unsupported' },
    ...overrides,
  };
}

test('safe-expr：正常数学运算、白名单函数与拓扑 calc 求值', () => {
  assert.equal(evalSafeExpr('1 + 2 * 3 - 4 / 2'), 5);
  assert.equal(evalSafeExpr('-(3 + 2) * 2'), -10);
  assert.equal(evalSafeExpr('Math.max(1, Math.min(10, Math.round(Math.sqrt(17))))'), 4);

  const calc = evalCalcMap(
    {
      rTop: 'rBottom * (vout / 0.8 - 1)',
      rBottom: '10000',
    },
    { vout: 3.3 }
  );
  assert.equal(calc.rBottom, 10000);
  assert.ok(Math.abs(calc.rTop - 31250) < 1e-6);
});

test('safe-expr：拒绝攻击输入、非白名单调用、循环依赖与未知变量', () => {
  const attacks = [
    'constructor',
    'process.exit(1)',
    'a.b',
    '__proto__',
    'globalThis',
    'eval("1")',
    'Function("return 1")()',
    'Math.pow(2, 3)',
    'Math.random()',
    'foo(1)',
    '1 / 0',
    'unknownVar + 1',
  ];
  for (const expr of attacks) {
    assert.throws(() => evalSafeExpr(expr, { a: 1 }), `应当拒绝表达式: ${expr}`);
  }

  assert.throws(
    () => evalCalcMap({ a: 'b + 1', b: 'a + 1' }, {}),
    /循环依赖/
  );
});

test('passives：基础库表规模与 pickPassive 选料及误差计算', () => {
  const resistors = PASSIVE_TABLE.filter((x) => x.kind === 'resistor');
  const caps = PASSIVE_TABLE.filter((x) => x.kind === 'capacitor');
  assert.ok(resistors.length >= 20, `电阻至少 20 个，实际 ${resistors.length}`);
  assert.ok(caps.length >= 12, `电容至少 12 个，实际 ${caps.length}`);

  const rExact = pickPassive({ kind: 'resistor', value: '10k', package: '0603' });
  assert.equal(rExact.ok, true);
  assert.equal(rExact.lcsc, 'C25804');
  assert.equal(rExact.errorPct, 0);

  const rApprox = pickPassive({ kind: 'resistor', value: 1050, package: '0603' });
  assert.equal(rApprox.ok, true);
  assert.equal(rApprox.lcsc, 'C21190'); // 1kΩ 最接近 1050Ω
  assert.ok(rApprox.errorPct > 4 && rApprox.errorPct < 5);

  const cPick = pickPassive({ kind: 'capacitor', value: '22uF', package: '0805' });
  assert.equal(cPick.ok, true);
  assert.equal(cPick.lcsc, 'C45783');

  const noInductor = pickPassive({ kind: 'inductor', value: '10uH', package: '0603' });
  assert.equal(noInductor.ok, false);
});

test('json-module：validate -> 编译 -> 与内置模块混合 expandPlan 及 pinNames 查询', () => {
  const json = makeAms1117Json();
  const pinTruth = {
    pins: [
      { number: '1', name: 'GND' },
      { number: '2', name: 'VOUT' },
      { number: '3', name: 'VIN' },
    ],
  };

  const valid = validateModuleJson(json, { pinTruth });
  assert.equal(valid.ok, true, `预期通过校验，实际错误: ${valid.errors.join('; ')}`);

  // pinTruth 不匹配时报错
  const badTruth = {
    pins: [
      { number: '1', name: 'GND' },
      { number: '2', name: 'VIN' }, // 故意写反
      { number: '3', name: 'VOUT' },
    ],
  };
  const invalidTruth = validateModuleJson(json, { pinTruth: badTruth });
  assert.equal(invalidTruth.ok, false);
  assert.ok(invalidTruth.errors.some((e) => e.includes('名称不匹配')));

  // 与内置模块重名报错
  const dupId = validateModuleJson(makeAms1117Json({ id: 'ldo_3v3' }));
  assert.equal(dupId.ok, false);
  assert.ok(dupId.errors.some((e) => e.includes('重名')));

  // 编译并与内置 usb_c_power_in 混合展开
  const compiled = compileJsonModule(json, { origin: 'user' });
  const plan = {
    name: 'ams1117-mix-test',
    board: { widthMm: 40, heightMm: 30, layers: 2 },
    modules: [
      { inst: 'usb', id: 'usb_c_power_in', params: {} },
      { inst: 'reg', id: 'ldo_ams1117_3v3', params: { vinNom: 5 } },
    ],
    connections: [
      { from: 'usb.VBUS', to: 'reg.VIN' },
      { from: 'usb.GND', to: 'reg.GND' },
    ],
  };

  const expanded = expandPlan(plan, { extraModules: [compiled] });
  assert.equal(expanded.ok, true, `expandPlan 失败: ${expanded.errors.join('; ')}`);
  const u1 = expanded.ir.components.find((c) => c.lcsc === 'C6186');
  assert.ok(u1, 'IR 中应包含 AMS1117-3.3 (C6186)');
  assert.equal(u1.group, 'reg');

  // 被动件已自动选料为 Basic Part
  assert.ok(expanded.ir.components.some((c) => c.lcsc === 'C19702'), '输入 10uF 0603 应选 C19702');
  assert.ok(expanded.ir.components.some((c) => c.lcsc === 'C45783'), '输出 22uF 0805 应选 C45783');

  // pinNames 映射生效：getPinFunctionName 可查到 C6186 的引脚名
  assert.equal(getPinFunctionName('C6186', '2', { extraModules: [compiled] }), 'VOUT');
});

test('user-library：草稿保存、驳回、批准入库、加载与删除全流程', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-user-mods-'));
  try {
    const json = makeAms1117Json();

    // 1. 保存草稿
    const saved = saveDraft(json, { userDir: tmpDir });
    assert.equal(saved.ok, true);
    assert.ok(fs.existsSync(saved.path));

    // 默认 listModules 不包含草稿；includeDrafts=true 包含
    const beforeApprove = listModules({ userDir: tmpDir });
    assert.equal(beforeApprove.some((m) => m.id === 'ldo_ams1117_3v3'), false);
    assert.ok(beforeApprove.every((m) => m.origin === 'builtin'));

    const withDrafts = listModules({ userDir: tmpDir, includeDrafts: true });
    const draftItem = withDrafts.find((m) => m.id === 'ldo_ams1117_3v3');
    assert.ok(draftItem);
    assert.equal(draftItem.origin, 'user');
    assert.equal(draftItem.status, 'draft');

    // 2. 驳回草稿：写 rejected 原因，留在 drafts
    const rejected = rejectDraft('ldo_ams1117_3v3', '缺少输入 TVS 保护', { userDir: tmpDir });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.status, 'rejected');
    const draftsList = listModuleDrafts({ userDir: tmpDir });
    assert.equal(draftsList.length, 1);
    assert.equal(draftsList[0].status, 'rejected');
    assert.equal(draftsList[0].rejectedReason, '缺少输入 TVS 保护');

    // 3. 批准入库：drafts -> 正式目录，status 改 approved，记录 approvedAt
    const approved = approveDraft('ldo_ams1117_3v3', { userDir: tmpDir });
    assert.equal(approved.ok, true);
    assert.equal(fs.existsSync(saved.path), false, '批准后草稿文件应移出 drafts');
    assert.equal(fs.existsSync(approved.path), true, '批准后应写入正式目录');

    const approvedJson = JSON.parse(fs.readFileSync(approved.path, 'utf8'));
    assert.equal(approvedJson.status, 'approved');
    assert.ok(approvedJson.approvedAt, '应记录 approvedAt');
    assert.equal(approvedJson.rejectedReason, undefined);

    // 4. loadModules / listModules / listUserModules 可见
    const afterApprove = listModules({ userDir: tmpDir });
    const userItem = afterApprove.find((m) => m.id === 'ldo_ams1117_3v3');
    assert.ok(userItem);
    assert.equal(userItem.origin, 'user');
    assert.equal(userItem.status, 'approved');
    assert.equal(listUserModules({ userDir: tmpDir }).length, 1);
    assert.ok(loadModules({ userDir: tmpDir }).some((m) => m.id === 'ldo_ams1117_3v3'));

    // 5. 删除用户模块
    const removed = removeUserModule('ldo_ams1117_3v3', { userDir: tmpDir });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(listUserModules({ userDir: tmpDir }).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
