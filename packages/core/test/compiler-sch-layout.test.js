'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_A4_SHEET,
  planSchematicLayout,
  resolveGroupTitle,
  resolveComponentDesc,
  summarizeSchDrc,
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
