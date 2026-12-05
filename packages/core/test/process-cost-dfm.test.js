'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  listProcessOptions,
  normalizeProcess,
  orderChecklist,
  estimateCost,
  classifyLibraryType,
  summarizeDevice,
  calcIpc2221OuterCurrentA,
  evaluateDfmCheck,
  evaluateCurrentCapacity,
  buildAcceptanceTable,
} = require('..');

test('listProcessOptions 返回 design 与 order 两组，且 4 层已禁用', () => {
  const opts = listProcessOptions();
  assert.ok(opts.some((o) => o.group === 'design'));
  assert.ok(opts.some((o) => o.group === 'order'));
  const layers = opts.find((o) => o.key === 'layers');
  assert.ok(layers);
  const four = layers.options.find((o) => o.value === 4);
  assert.equal(four.disabled, true);
  assert.match(four.note, /暂不支持自动布线/);
});

test('normalizeProcess 拦截禁用项 4 层并回退默认，同时提示白油+白字', () => {
  const res = normalizeProcess({
    layers: 4,
    copperOz: 2,
    traceTier: 'fine',
    colorSilkscreen: true,
    solderMaskColor: 'white',
    silkscreenColor: 'white',
  });
  assert.equal(res.ok, true);
  assert.equal(res.process.layers, 2);
  assert.equal(res.process.copperOz, 2);
  assert.equal(res.process.traceTier, 'fine');
  assert.equal(res.process.colorSilkscreen, true);
  assert.ok(res.warnings.some((w) => w.includes('4 层')));
  assert.ok(res.warnings.some((w) => w.includes('白色')));

  const checklist = orderChecklist(res.process);
  assert.ok(checklist.some((c) => c.label === '阻焊颜色' && c.value === '白色'));
});

test('checks 正确区分基础库与扩展库', () => {
  assert.equal(classifyLibraryType('Basic Part').libraryType, 'basic');
  assert.equal(classifyLibraryType('Extended Part').libraryType, 'extended');
  assert.equal(classifyLibraryType('').libraryType, 'unknown');

  const d1 = summarizeDevice('C21190', {
    name: '0603WAF1001T5E',
    otherProperty: { 'JLCPCB Part Class': 'Basic Part' },
  });
  assert.equal(d1.libraryType, 'basic');
  assert.equal(d1.libraryLabel, '基础库');
  assert.equal(d1.unitPriceCny, null);

  const d2 = summarizeDevice('C90760', {
    name: 'LMC555CMX/NOPB',
    otherProperty: { 'JLCPCB Part Class': 'Extended Part' },
  });
  assert.equal(d2.libraryType, 'extended');
  assert.equal(d2.libraryLabel, '扩展库');
});

test('estimateCost 正确计算扩展库换料费并标注粗估', () => {
  const cost = estimateCost({
    process: { layers: 2, copperOz: 1, quantity: 5 },
    ir: { board: { widthMm: 50, heightMm: 40 }, components: [{ lcsc: 'C21190' }, { lcsc: 'C90760' }] },
    parts: {
      items: [
        { lcsc: 'C21190', libraryType: 'basic', unitPriceCny: null },
        { lcsc: 'C90760', libraryType: 'extended', unitPriceCny: null },
      ],
    },
  });
  assert.equal(cost.isRoughEstimate, true);
  assert.match(cost.pcb.rangeText, /粗估/);
  assert.equal(cost.smtExtended.basicCount, 1);
  assert.equal(cost.smtExtended.extendedCount, 1);
  assert.equal(cost.smtExtended.totalCny, 20);
  assert.equal(cost.bom.available, false);
  assert.match(cost.bom.text, /未获取/);
});

test('DFM 与 IPC-2221 载流检查及验收表集成', () => {
  const dfmOk = evaluateDfmCheck({
    metrics: { minTraceWidthMm: 0.254, minClearanceMm: 0.2, minViaHoleMm: 0.305, minViaDiameterMm: 0.61 },
    process: { traceTier: 'standard' },
  });
  assert.equal(dfmOk.passed, true);

  const dfmFail = evaluateDfmCheck({
    metrics: { minTraceWidthMm: 0.12, minClearanceMm: 0.2, minViaHoleMm: 0.3, minViaDiameterMm: 0.6 },
    process: { traceTier: 'standard' },
  });
  assert.equal(dfmFail.passed, false);

  const cur1oz = calcIpc2221OuterCurrentA(0.254, 1, 10);
  assert.ok(cur1oz > 0.5 && cur1oz < 1.2);

  const capPass = evaluateCurrentCapacity({
    netMinWidthMm: { VBUS: 0.254 },
    powerNetCurrentsMa: { VBUS: 500 },
    copperOz: 1,
  });
  assert.equal(capPass.passed, true);

  const capFail = evaluateCurrentCapacity({
    netMinWidthMm: { VBUS: 0.15 },
    powerNetCurrentsMa: { VBUS: 1000 },
    copperOz: 1,
  });
  assert.equal(capFail.passed, false);

  const rows = buildAcceptanceTable({
    ir: { components: [{ ref: 'R1' }] },
    project: { schematicCount: 1, pcbCount: 1, boardCount: 1, boardBindingOk: true },
    schRes: { drc: { passed: true, errorCount: 0, warningCount: 0 } },
    netCmp: { equal: true, missingNets: [], extraNets: [], pinDiffs: [] },
    partsRes: { ok: true, totalUnique: 1, missing: [] },
    pcbRes: {
      componentCount: 1,
      importVerified: { ok: true },
      autoRouting: { ok: true, state: 'completed', partial: false, unroutedCount: 0 },
      pcbDrc: { boolPassed: true, violationCount: 0 },
      dfmCheck: dfmOk,
      currentCheck: capPass,
    },
    exportRes: { ok: true, files: {} },
  });
  assert.ok(rows.some((r) => r.item === '工艺匹配（DFM）' && r.status === '通过'));
  assert.ok(rows.some((r) => r.item === '走线载流' && r.status === '通过'));
});
