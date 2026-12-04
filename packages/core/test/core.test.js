'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const os = require('node:os');
const { validateIr, parsePinRef } = require('../ir');
const { parseProtel2Netlist, compareNetlist } = require('../netlist');
const { buildAcceptanceTable, cleanupProjectDir } = require('../pipeline');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const PROBE1_NETLIST_PATH = path.join(ROOT, 'probes', 'out', 'probe1-netlist-protel2-verified.net');

describe('packages/core IR 校验', () => {
  it('parsePinRef 正确解析合法与非法引脚格式', () => {
    assert.deepEqual(parsePinRef('R1.2'), { ref: 'R1', pin: '2' });
    assert.deepEqual(parsePinRef(' U1.8 '), { ref: 'U1', pin: '8' });
    assert.equal(parsePinRef('R1'), null);
    assert.equal(parsePinRef('.1'), null);
    assert.equal(parsePinRef('R1.'), null);
    assert.equal(parsePinRef('R1.1.2'), null);
  });

  it('合法 IR 校验通过并补齐默认字段', () => {
    const res = validateIr({
      name: 'demo',
      board: { widthMm: 50, heightMm: 40 },
      components: [
        { ref: 'R1', lcsc: 'c21190' },
        { ref: 'R2', lcsc: 'C25804', group: 'div' },
      ],
      nets: [
        { name: 'VCC', pins: ['R1.1'] },
        { name: 'MID', pins: ['R1.2', 'R2.1'] },
      ],
      noConnect: ['R2.2'],
    });
    assert.equal(res.ok, true);
    assert.equal(res.normalized.board.layers, 2);
    assert.equal(res.normalized.components[0].lcsc, 'C21190');
    assert.equal(res.normalized.components[0].group, 'default');
  });

  it('拦截重复位号、重复网络名、同一引脚在两网络、引用不存在的位号、noConnect 冲突', () => {
    const res = validateIr({
      name: 'bad',
      board: { widthMm: 50, heightMm: 40 },
      components: [
        { ref: 'R1', lcsc: 'C21190' },
        { ref: 'R1', lcsc: 'C25804' },
      ],
      nets: [
        { name: 'N1', pins: ['R1.1', 'R9.1'] },
        { name: 'N1', pins: ['R1.1'] },
      ],
      noConnect: ['R1.1'],
    });
    assert.equal(res.ok, false);
    const joined = res.errors.join('\n');
    assert.match(joined, /器件位号重复: R1/);
    assert.match(joined, /网络名重复: N1/);
    assert.match(joined, /不存在的器件位号: R9/);
    assert.match(joined, /同时出现在两个网络/);
    assert.match(joined, /不能同时标记为 noConnect/);
  });
});

describe('packages/core Protel2 网表解析与比对', () => {
  it('能解析 probes/out/probe1-netlist-protel2-verified.net（含 CRLF 与 4 条网络）', () => {
    const raw = fs.readFileSync(PROBE1_NETLIST_PATH, 'utf8');
    const parsed = parseProtel2Netlist(raw);
    assert.equal(parsed.components.length, 5);
    assert.equal(parsed.nets.length, 4);

    const byName = Object.fromEntries(parsed.nets.map((n) => [n.name, n.pins]));
    assert.deepEqual(byName.VCC, ['R1.2', 'R3.2']);
    assert.deepEqual(byName.NET_WIRE, ['R1.1', 'R2.2']);
    assert.deepEqual(byName.GND, ['R2.1', 'C1.2']);
    assert.deepEqual(byName.NET_LABEL, ['C1.1', 'R4.2']);

    const cmp = compareNetlist(
      {
        nets: [
          { name: 'VCC', pins: ['R3.2', 'R1.2'] },
          { name: 'NET_WIRE', pins: ['R1.1', 'R2.2'] },
          { name: 'GND', pins: ['C1.2', 'R2.1'] },
          { name: 'NET_LABEL', pins: ['C1.1', 'R4.2'] },
        ],
      },
      parsed
    );
    assert.equal(cmp.equal, true);
    assert.equal(cmp.missingNets.length, 0);
    assert.equal(cmp.extraNets.length, 0);
    assert.equal(cmp.pinDiffs.length, 0);
  });

  it('匿名网络（如 $1N2）按引脚集合匹配，不按名字', () => {
    const parsed = {
      nets: [
        { name: 'VCC', pins: ['R1.1', 'U1.8'] },
        { name: '$1N2', pins: ['R1.2', 'R2.1', 'U1.7'] },
      ],
    };
    const ir = {
      nets: [
        { name: 'VCC', pins: ['R1.1', 'U1.8'] },
        { name: 'DISCH', pins: ['U1.7', 'R1.2', 'R2.1'] },
      ],
    };
    const cmp = compareNetlist(ir, parsed);
    assert.equal(cmp.equal, true);
    assert.equal(cmp.matchedAnonymous.length, 1);
    assert.equal(cmp.matchedAnonymous[0].irName, 'DISCH');
    assert.equal(cmp.matchedAnonymous[0].actualName, '$1N2');
  });

  it('能检出缺网络、多网络与多引脚差异', () => {
    const parsed = {
      nets: [
        { name: 'VCC', pins: ['R1.1', 'R2.1', 'C1.1'] },
        { name: 'EXTRA_NET', pins: ['R3.1', 'R4.1'] },
      ],
    };
    const ir = {
      nets: [
        { name: 'VCC', pins: ['R1.1', 'R2.1'] },
        { name: 'MISSING_NET', pins: ['C1.2', 'R2.2'] },
      ],
    };
    const cmp = compareNetlist(ir, parsed);
    assert.equal(cmp.equal, false);
    assert.equal(cmp.missingNets.length, 1);
    assert.equal(cmp.missingNets[0].name, 'MISSING_NET');
    assert.equal(cmp.extraNets.length, 1);
    assert.equal(cmp.extraNets[0].name, 'EXTRA_NET');
    assert.equal(cmp.pinDiffs.length, 1);
    assert.equal(cmp.pinDiffs[0].net, 'VCC');
    assert.deepEqual(cmp.pinDiffs[0].extraPins, ['C1.1']);
  });
});

describe('packages/core 验收表误报防护与清理边界', () => {
  const sampleIr = {
    name: 'mock-case',
    components: [
      { ref: 'R1', lcsc: 'C21190' },
      { ref: 'R2', lcsc: 'C25804' },
    ],
  };
  const okProject = { schematicCount: 1, pcbCount: 1, boardCount: 1, boardBindingOk: true };
  const okSch = { drc: { passed: true, errorCount: 0, warningCount: 0 } };
  const okNet = { equal: true, missingNets: [], extraNets: [], pinDiffs: [] };
  const okParts = { ok: true, totalUnique: 2, missing: [] };

  it('0 器件时即使 pcbDrc 返回 violations=0，PCB DRC 也绝不能标通过', () => {
    const rows = buildAcceptanceTable({
      ir: sampleIr,
      project: okProject,
      schRes: okSch,
      netCmp: okNet,
      partsRes: okParts,
      pcbRes: {
        componentCount: 0,
        importVerified: { ok: false, expectedCount: 2, actualCount: 0 },
        autoRouting: { ok: false, state: 'failed', partial: false },
        pcbDrc: { boolPassed: true, violationCount: 0 },
      },
      exportRes: null,
    });
    const byItem = Object.fromEntries(rows.map((r) => [r.item, r]));
    assert.equal(byItem['PCB DRC'].status, '未执行');
    assert.match(byItem['PCB DRC'].evidence, /器件数不匹配/);
    assert.equal(byItem['导出文件齐全且非空'].status, '未执行');
  });

  it('自动布线 partial=true 或存在未布通网络时，PCB DRC 标未执行', () => {
    const rows = buildAcceptanceTable({
      ir: sampleIr,
      project: okProject,
      schRes: okSch,
      netCmp: okNet,
      partsRes: okParts,
      pcbRes: {
        componentCount: 2,
        importVerified: { ok: true },
        autoRouting: { ok: true, state: 'completed', partial: true, unroutedCount: 1 },
        pcbDrc: { boolPassed: true, violationCount: 0 },
      },
      exportRes: null,
    });
    const byItem = Object.fromEntries(rows.map((r) => [r.item, r]));
    assert.equal(byItem['PCB DRC'].status, '未执行');
    assert.match(byItem['PCB DRC'].evidence, /自动布线未完成/);
  });

  it('前置步骤失败时（如工程含 2 张原理图），后续所有验收项一律标未执行', () => {
    const rows = buildAcceptanceTable({
      ir: sampleIr,
      project: { schematicCount: 2, pcbCount: 1, boardCount: 1, boardBindingOk: false },
      schRes: okSch,
      netCmp: okNet,
      partsRes: okParts,
      pcbRes: {
        componentCount: 2,
        importVerified: { ok: true },
        autoRouting: { ok: true, state: 'completed', partial: false, unroutedCount: 0 },
        pcbDrc: { boolPassed: true, violationCount: 0 },
      },
      exportRes: { ok: true, files: {} },
    });
    const byItem = Object.fromEntries(rows.map((r) => [r.item, r]));
    assert.equal(byItem['工程仅含 1 个原理图'].status, '失败');
    assert.equal(byItem['原理图 DRC'].status, '未执行');
    assert.equal(byItem['网表等价'].status, '未执行');
    assert.equal(byItem['料号检查'].status, '未执行');
    assert.equal(byItem['PCB DRC'].status, '未执行');
    assert.equal(byItem['导出文件齐全且非空'].status, '未执行');
  });

  it('全部正向证据齐全时，验收表 6 项全部通过', () => {
    const rows = buildAcceptanceTable({
      ir: sampleIr,
      project: okProject,
      schRes: okSch,
      netCmp: okNet,
      partsRes: okParts,
      pcbRes: {
        componentCount: 2,
        importVerified: { ok: true },
        autoRouting: { ok: true, state: 'completed', partial: false, unroutedCount: 0 },
        pcbDrc: { boolPassed: true, violationCount: 0 },
      },
      exportRes: {
        ok: true,
        files: {
          gerber: { fileName: 'g.zip', diskSize: 100 },
          bom: { fileName: 'b.csv', diskSize: 50 },
          pickAndPlace: { fileName: 'p.csv', diskSize: 60 },
        },
      },
    });
    assert.equal(rows.length, 6);
    for (const row of rows) {
      assert.equal(row.status, '通过', `${row.item} 应为通过`);
    }
  });

  it('cleanupProjectDir 只删 projectsRoot 之内子目录，拒绝删除根或外部目录', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-clean-test-'));
    const childDir = path.join(tmpRoot, 'proj-1');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(path.join(childDir, 'a.eprj3'), 'x', 'utf8');

    const rejectRoot = cleanupProjectDir({ projectDir: tmpRoot, projectsRoot: tmpRoot });
    assert.equal(rejectRoot.cleaned, false);
    assert.equal(fs.existsSync(tmpRoot), true);

    const rejectOutside = cleanupProjectDir({ projectDir: path.dirname(tmpRoot), projectsRoot: tmpRoot });
    assert.equal(rejectOutside.cleaned, false);

    const okClean = cleanupProjectDir({ projectDir: childDir, projectsRoot: tmpRoot });
    assert.equal(okClean.cleaned, true);
    assert.equal(fs.existsSync(childDir), false);

    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
});
