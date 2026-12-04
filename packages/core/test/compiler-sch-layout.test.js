'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_A4_SHEET,
  STUB_LENGTHS,
  planSchematicLayout,
  resolveGroupTitle,
  resolveComponentDesc,
  summarizeSchDrc,
  getNetLabelOrientation,
  planComponentPinStubs,
  detectBBoxOverlaps,
  computeRelayoutAdjustments,
} = require('../compiler-sch');

function loadCase(name) {
  const p = path.resolve(__dirname, '../../../cases', name);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function inTitleBlock(x, y, tb) {
  return x >= tb.minX && x <= tb.maxX && y >= tb.minY && y <= tb.maxY;
}

test('planSchematicLayout: t1-breathing 全部器件与标题落在 A4 安全区内且避开标题栏', () => {
  const ir = loadCase('t1-breathing.ir.json');
  const plan = planSchematicLayout(ir);
  assert.equal(plan.overflow, false, '23 颗器件应能完整放入 A4 图框');
  assert.equal(Object.keys(plan.placements).length, ir.components.length);

  // 验证模块顺序：usb -> chg/bat -> t555 -> led
  const groupOrder = plan.blocks.map((b) => b.group);
  assert.equal(groupOrder[0], 'usb');
  assert.ok(groupOrder.indexOf('chg') < groupOrder.indexOf('t555'));
  assert.ok(groupOrder.indexOf('t555') < groupOrder.indexOf('led'));

  const s = plan.sheet;
  for (const [ref, pos] of Object.entries(plan.placements)) {
    assert.ok(pos.x >= s.safeMinX && pos.x <= s.safeMaxX, `${ref} X=${pos.x} 应在安全区内`);
    assert.ok(pos.y >= s.safeMinY && pos.y <= s.safeMaxY, `${ref} Y=${pos.y} 应在安全区内`);
    assert.equal(inTitleBlock(pos.x, pos.y, s.titleBlock), false, `${ref} 不应落入右下角标题栏`);
    assert.ok(pos.desc && pos.desc.length > 0, `${ref} 应有中文说明`);
  }
  for (const blk of plan.blocks) {
    assert.ok(blk.title && blk.title.length > 0);
    assert.ok(blk.titleX >= s.safeMinX && blk.titleX <= s.safeMaxX);
    assert.ok(blk.titleY >= s.safeMinY && blk.titleY <= s.safeMaxY);
  }
});

test('planSchematicLayout: t1-555-blink 全部落在 A4 安全区内', () => {
  const ir = loadCase('t1-555-blink.ir.json');
  const plan = planSchematicLayout(ir);
  assert.equal(plan.overflow, false);
  assert.equal(plan.blocks.map((b) => b.group).join(','), 'power,timer,led');
  for (const pos of Object.values(plan.placements)) {
    assert.ok(pos.x >= DEFAULT_A4_SHEET.safeMinX && pos.x <= DEFAULT_A4_SHEET.safeMaxX);
    assert.ok(pos.y >= DEFAULT_A4_SHEET.safeMinY && pos.y <= DEFAULT_A4_SHEET.safeMaxY);
    assert.equal(inTitleBlock(pos.x, pos.y, DEFAULT_A4_SHEET.titleBlock), false);
  }
});

test('resolveGroupTitle 与 resolveComponentDesc 优先使用 IR 自定义字段并兼容缺省', () => {
  const irGroups = {
    usb: { title: 'USB-C 供电输入' },
    chg: '锂电池充电 TP4056',
  };
  assert.equal(resolveGroupTitle('usb', irGroups), 'USB-C 供电输入');
  assert.equal(resolveGroupTitle('chg', irGroups), '锂电池充电 TP4056');
  assert.equal(resolveGroupTitle('led', irGroups), 'LED 输出驱动');
  assert.equal(resolveGroupTitle('custom_mod', irGroups), 'custom_mod');

  assert.equal(resolveComponentDesc({ ref: 'R3', value: '10k', desc: '定时电阻' }), '定时电阻');
  assert.equal(resolveComponentDesc({ ref: 'U1', value: 'TP4056', role: '充电管理' }), '充电管理');
  assert.equal(resolveComponentDesc({ ref: 'Q1', value: 'S8050' }), '三极管');
});

test('planSchematicLayout: 超大规模器件时自动降档并如实标记 overflow=true', () => {
  const components = [];
  for (let i = 1; i <= 80; i++) {
    components.push({ ref: `R${i}`, lcsc: 'C21190', group: `g${Math.ceil(i / 8)}`, value: '1k' });
  }
  const plan = planSchematicLayout({ name: 'huge', components });
  assert.equal(plan.tier, 'dense');
  assert.equal(plan.overflow, true);
  assert.equal(Object.keys(plan.placements).length, 80);
});

test('summarizeSchDrc 按规则聚合 warningsByRule', () => {
  const summary = summarizeSchDrc({
    boolPassed: true,
    violations: [
      { type: 'warn', rule: 'OBJECTOUTSIDESHEET' },
      { type: 'warn', rule: 'ATTRMATCHCODE' },
      { type: 'warn', rule: 'OBJECTOUTSIDESHEET' },
    ],
  });
  assert.equal(summary.passed, true);
  assert.equal(summary.errorCount, 0);
  assert.equal(summary.warningCount, 3);
  assert.deepEqual(summary.warningsByRule, { OBJECTOUTSIDESHEET: 2, ATTRMATCHCODE: 1 });
});

test('planComponentPinStubs: 严格单段短线无折线、密集引脚交替两档长度、标签方向随引脚侧', () => {
  const pins = [
    { pinNumber: '1', side: 'left', x: 100, y: 220 },
    { pinNumber: '2', side: 'left', x: 100, y: 210 },
    { pinNumber: '3', side: 'left', x: 100, y: 200 },
    { pinNumber: '4', side: 'right', x: 160, y: 220 },
    { pinNumber: '5', side: 'top', x: 130, y: 250 },
    { pinNumber: '6', side: 'bottom', x: 130, y: 170 },
  ];
  const pinNetMap = {
    '1': { netName: 'VBUS', flagType: 'Power' },
    '2': { netName: 'USB_CC1', flagType: null },
    '3': { netName: 'USB_CC2', flagType: null },
    '4': { netName: 'OUT_SIG', flagType: null },
    '5': { netName: 'TOP_SIG', flagType: null },
    '6': { netName: 'BOT_SIG', flagType: null },
  };

  const stubs = planComponentPinStubs(pins, pinNetMap);
  assert.equal(stubs.length, 6);

  // 所有短线严格为单段直线（4 个数，水平或垂直）
  for (const s of stubs) {
    assert.equal(s.line.length, 4);
    assert.ok(s.x1 === s.endX || s.y1 === s.endY, `引脚 ${s.pinNumber} 不得出现折线`);
  }

  // 左侧 3 个密集引脚（间距 10 < 25）应交替使用 short(15) / long(45)，且向左镜像右对齐
  const leftStubs = stubs.filter((s) => s.side === 'left');
  assert.deepEqual(leftStubs.map((s) => s.stubLen), [STUB_LENGTHS.short, STUB_LENGTHS.long, STUB_LENGTHS.short]);
  assert.equal(leftStubs[0].labelRotation, 0);
  assert.equal(leftStubs[0].labelMirror, true);

  // 右侧仅 1 个引脚使用默认长度 20，方向 0°
  const rightStub = stubs.find((s) => s.side === 'right');
  assert.equal(rightStub.stubLen, STUB_LENGTHS.default);
  assert.equal(rightStub.labelRotation, 0);

  // 上下侧引脚标签旋转 90° / 270°
  assert.equal(getNetLabelOrientation('top').rotation, 90);
  assert.equal(getNetLabelOrientation('bottom').rotation, 270);
});

test('detectBBoxOverlaps 与 computeRelayoutAdjustments: 检出重叠（含下方说明与相邻器件）并增大间距重排', () => {
  const items = [
    { id: 'c1', kind: 'component', ref: 'U1', text: 'U1', bbox: { minX: 200, minY: 500, maxX: 280, maxY: 620 } },
    { id: 'd1', kind: 'desc', ref: 'U1', text: '充电芯片', bbox: { minX: 200, minY: 470, maxX: 250, maxY: 485 } },
    { id: 'c2', kind: 'component', ref: 'R4', text: 'R4', bbox: { minX: 210, minY: 460, maxX: 260, maxY: 480 } },
    { id: 'l1', kind: 'netLabel', ref: 'J1', text: 'USB_CC1', bbox: { minX: 50, minY: 600, maxX: 100, maxY: 612 } },
    { id: 'l2', kind: 'netLabel', ref: 'J1', text: 'USB_CC2', bbox: { minX: 55, minY: 604, maxX: 105, maxY: 616 } },
  ];
  const res = detectBBoxOverlaps(items);
  assert.equal(res.count, 2, '应检出 U1 下方说明压 R4 以及 J1 同侧标签重叠');

  const placements = {
    U1: { ref: 'U1', x: 240, y: 560 },
    R4: { ref: 'R4', x: 240, y: 470 },
  };
  const adj = computeRelayoutAdjustments(placements, res.pairs, DEFAULT_A4_SHEET);
  assert.equal(adj.changed, true);
  assert.ok(adj.placements.R4.y < placements.R4.y, 'R4 应向下移以拉开与 U1 说明文字的间距');
});
