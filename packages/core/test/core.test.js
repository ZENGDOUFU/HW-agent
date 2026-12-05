'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const os = require('node:os');
const { validateIr, parsePinRef } = require('../ir');
const { parseProtel2Netlist, compareNetlist } = require('../netlist');
const { buildAcceptanceTable, cleanupProjectDir } = require('../pipeline');
const {
  compilePcb,
  formatLayoutOverflowError,
  classifyEdgeComponent,
  layoutWithTiers,
  resolveGndNetName,
  computePourFillsAreaMil2,
  isPointInPourFills,
  isPadConnectedToPourFills,
  evaluateGndPourAcceptance,
} = require('../compiler-pcb');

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

  it('全部正向证据齐全时，验收表 11 项全部通过（含 GND 铺铜、DFM、载流、电路仿真与电源完整性）', () => {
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
        gndPour: { status: 'passed', stitchViaCount: 4, durationMs: 1200, config: { insetMm: 0.3 } },
        dfmCheck: { status: 'passed', passed: true, summary: '最小线宽=0.254mm(≥0.15mm)' },
        currentCheck: { status: 'passed', passed: true, summary: 'IPC-2221(1oz, ΔT=10℃)：VBUS通过' },
      },
      sim: {
        circuit: {
          ok: true,
          checks: [{ id: 'rail_vbus', title: 'VBUS 电压', status: 'pass', expected: '5V', measured: '4.98V' }],
          waveformFiles: [],
          unsupported: [],
        },
        pi: {
          ok: true,
          nets: [
            {
              net: 'VBUS',
              sourceVoltage: 5.0,
              maxDropMv: 45,
              minV: 4.955,
              tempRiseC: 3.2,
              loads: [{ at: 'U1.4', dropMv: 45 }],
              passed: true,
            },
          ],
        },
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
    assert.equal(rows.length, 11);
    for (const row of rows) {
      assert.equal(row.status, '通过', `${row.item} 应为通过`);
    }
  });

  it('仿真失败或异常时不阻断导出，电路仿真 unsupported 写明且 PI 超阈值标失败', () => {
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
      sim: {
        circuit: {
          ok: false,
          checks: [{ id: 'freq', title: '555 频率', status: 'fail', expected: '1Hz', measured: '0.2Hz' }],
          waveformFiles: [],
          unsupported: ['U9'],
        },
        pi: {
          ok: true,
          nets: [
            {
              net: 'VBUS',
              sourceVoltage: 5.0,
              maxDropMv: 200, // > 3% (150mV)
              minV: 4.8,
              tempRiseC: 12.5, // > 10°C
              loads: [{ at: 'U1.4', dropMv: 200 }],
              passed: false,
            },
          ],
        },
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
    const byItem = Object.fromEntries(rows.map((r) => [r.item, r]));
    assert.equal(byItem['电路仿真'].status, '失败');
    assert.match(byItem['电路仿真'].evidence, /不支持器件: U9/);
    assert.equal(byItem['电源完整性'].status, '失败');
    assert.equal(byItem['导出文件齐全且非空'].status, '通过');
  });

  it('GND 铺铜失败时标失败且写明未铺铜原因，但不阻断后续导出验收项', () => {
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
        gndPour: { status: 'failed', reason: '铺铜后 DRC 出现 1 项违规，已回滚', durationMs: 800 },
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
    const byItem = Object.fromEntries(rows.map((r) => [r.item, r]));
    assert.equal(byItem['PCB DRC'].status, '通过');
    assert.equal(byItem['GND 铺铜'].status, '失败');
    assert.match(byItem['GND 铺铜'].evidence, /未铺铜：/);
    assert.equal(byItem['导出文件齐全且非空'].status, '通过');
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

  it('compilePcb 布局 overflow 时直接抛错且写明板框与所需面积，验收表后续项标未执行', async () => {
    const mockDriver = {
      async invoke() {
        return {
          ok: true,
          value: {
            componentCount: 5,
            importVerified: { ok: true, expectedCount: 5, actualCount: 5 },
            layout: { overflow: true, placedCount: 0, requiredAreaMm2: 120, items: [] },
            autoRouting: null,
            pcbDrc: null,
          },
        };
      },
    };

    const tinyIr = {
      name: 'tiny-board',
      board: { widthMm: 3, heightMm: 3, layers: 2 },
      components: [
        { ref: 'R1', lcsc: 'C21190' },
        { ref: 'R2', lcsc: 'C25804' },
        { ref: 'C1', lcsc: 'C14663' },
        { ref: 'D1', lcsc: 'C2286' },
        { ref: 'J1', lcsc: 'C131337' },
      ],
    };

    await assert.rejects(
      () =>
        compilePcb({
          driver: mockDriver,
          sessionId: 'mock-session',
          ir: tinyIr,
          projectMeta: { schUuid: 'sch-1', pcbUuid: 'pcb-1' },
        }),
      (err) => {
        assert.match(err.message, /板框 3×3 mm 放不下 5 个器件，至少需要约 120mm²/);
        return true;
      }
    );

    assert.equal(
      formatLayoutOverflowError({ board: { widthMm: 3, heightMm: 3 }, componentCount: 5, requiredAreaMm2: 120 }),
      '板框 3×3 mm 放不下 5 个器件，至少需要约 120mm²'
    );

    // 布局步抛错后 pcbRes 为 null，验收表中 PCB DRC 与导出文件均应标“未执行”
    const rows = buildAcceptanceTable({
      ir: tinyIr,
      project: okProject,
      schRes: okSch,
      netCmp: okNet,
      partsRes: okParts,
      pcbRes: null,
      exportRes: null,
    });
    const byItem = Object.fromEntries(rows.map((r) => [r.item, r]));
    assert.equal(byItem['PCB DRC'].status, '未执行');
    assert.equal(byItem['导出文件齐全且非空'].status, '未执行');
  });
});

describe('packages/core 真实 bbox 2D 装箱布局', () => {
  const sample24Comps = [
    { designator: 'J1', group: 'usb', value: 'TYPE-C-6P', lcsc: 'C456012', widthMil: 360, heightMil: 310, cxOffset: 0, cyOffset: 0 },
    { designator: 'R1', group: 'usb', value: '5.1k', lcsc: 'C23186', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'R2', group: 'usb', value: '5.1k', lcsc: 'C23186', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'U1', group: 'chg', value: 'TP4056', lcsc: 'C16581', widthMil: 260, heightMil: 240, cxOffset: 0, cyOffset: 0 },
    { designator: 'C1', group: 'chg', value: '10uF', lcsc: 'C19702', widthMil: 130, heightMil: 90, cxOffset: 0, cyOffset: 0 },
    { designator: 'C2', group: 'chg', value: '10uF', lcsc: 'C19702', widthMil: 130, heightMil: 90, cxOffset: 0, cyOffset: 0 },
    { designator: 'R3', group: 'chg', value: '2k', lcsc: 'C22975', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'R4', group: 'chg', value: '1k', lcsc: 'C21190', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'D1', group: 'chg', value: 'LED Red', lcsc: 'C2286', widthMil: 120, heightMil: 80, cxOffset: 0, cyOffset: 0 },
    { designator: 'R5', group: 'chg', value: '1k', lcsc: 'C21190', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'D2', group: 'chg', value: 'LED Green', lcsc: 'C72043', widthMil: 120, heightMil: 80, cxOffset: 0, cyOffset: 0 },
    { designator: 'J2', group: 'bat', value: 'PH2.0-2P', lcsc: 'C131337', widthMil: 310, heightMil: 260, cxOffset: 0, cyOffset: 0 },
    { designator: 'SW1', group: 'sw', value: 'K3-1296S-E1', lcsc: 'C128955', widthMil: 300, heightMil: 160, cxOffset: 0, cyOffset: 0 },
    { designator: 'U2', group: 'osc', value: 'LMC555', lcsc: 'C90760', widthMil: 250, heightMil: 230, cxOffset: 0, cyOffset: 0 },
    { designator: 'R6', group: 'osc', value: '100k', lcsc: 'C25803', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'R7', group: 'osc', value: '100k', lcsc: 'C25803', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'C3', group: 'osc', value: '10uF', lcsc: 'C19702', widthMil: 130, heightMil: 90, cxOffset: 0, cyOffset: 0 },
    { designator: 'C4', group: 'osc', value: '100nF', lcsc: 'C14663', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'C5', group: 'osc', value: '100nF', lcsc: 'C14663', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'R8', group: 'drv', value: '10k', lcsc: 'C25804', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'C6', group: 'drv', value: '47uF', lcsc: 'C16780', widthMil: 160, heightMil: 110, cxOffset: 0, cyOffset: 0 },
    { designator: 'Q1', group: 'drv', value: 'S8050', lcsc: 'C2146', widthMil: 150, heightMil: 130, cxOffset: 0, cyOffset: 0 },
    { designator: 'R9', group: 'drv', value: '330R', lcsc: 'C23138', widthMil: 110, heightMil: 70, cxOffset: 0, cyOffset: 0 },
    { designator: 'D3', group: 'drv', value: 'LED Red', lcsc: 'C2286', widthMil: 120, heightMil: 80, cxOffset: 0, cyOffset: 0 },
  ];

  it('50×40mm 板框能无碰撞放下 24 颗器件，且 USB-C / 电池座 / 开关正确贴边', () => {
    assert.equal(classifyEdgeComponent(sample24Comps[0]), 'left');
    assert.equal(classifyEdgeComponent(sample24Comps[11]), 'bottom');
    assert.equal(classifyEdgeComponent(sample24Comps[12]), 'top');

    const wMil = Math.round(50 * 39.3701);
    const hMil = Math.round(40 * 39.3701);
    const bounds = { bx0: 1000, by0: 1000, bx1: 1000 + wMil, by1: 1000 + hMil };
    const res = layoutWithTiers(sample24Comps, { widthMm: 50, heightMm: 40 }, bounds);

    assert.equal(res.overflow, false);
    assert.equal(res.placements.length, 24);

    // 校验所有器件都在板框内且两两不重叠
    for (let i = 0; i < res.placements.length; i++) {
      const a = res.placements[i];
      assert.ok(a.left >= bounds.bx0 && a.right <= bounds.bx1, `${a.item.designator} X 越界`);
      assert.ok(a.top >= bounds.by0 && a.bottom <= bounds.by1, `${a.item.designator} Y 越界`);
      for (let j = i + 1; j < res.placements.length; j++) {
        const b = res.placements[j];
        const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        assert.equal(overlap, false, `${a.item.designator} 与 ${b.item.designator} 发生重叠`);
      }
    }

    const byRef = Object.fromEntries(res.placements.map((p) => [p.item.designator, p]));
    assert.equal(byRef.J1.edge, 'left');
    assert.equal(byRef.J2.edge, 'bottom');
    assert.equal(byRef.SW1.edge, 'top');
  });

  it('极小板框溢出时给出的最小尺寸与真实装箱一致', () => {
    const wMil = Math.round(10 * 39.3701);
    const hMil = Math.round(8 * 39.3701);
    const bounds = { bx0: 1000, by0: 1000, bx1: 1000 + wMil, by1: 1000 + hMil };
    const res = layoutWithTiers(sample24Comps, { widthMm: 10, heightMm: 8 }, bounds);

    assert.equal(res.overflow, true);
    assert.ok(res.requiredWidthMm > 10);
    assert.ok(res.requiredHeightMm > 8);
    assert.ok(res.requiredAreaMm2 > 80);

    // 用估算出的最小尺寸再装箱，应能放下
    const retryBounds = {
      bx0: 1000,
      by0: 1000,
      bx1: 1000 + Math.round(res.requiredWidthMm * 39.3701),
      by1: 1000 + Math.round(res.requiredHeightMm * 39.3701),
    };
    const retryRes = layoutWithTiers(
      sample24Comps,
      { widthMm: res.requiredWidthMm, heightMm: res.requiredHeightMm },
      retryBounds
    );
    assert.equal(retryRes.overflow, false);

    const msg = formatLayoutOverflowError({
      board: { widthMm: 10, heightMm: 8 },
      componentCount: 24,
      requiredWidthMm: res.requiredWidthMm,
      requiredHeightMm: res.requiredHeightMm,
      requiredAreaMm2: res.requiredAreaMm2,
    });
    assert.match(msg, /板框 10×8 mm 放不下 24 个器件，至少需要约 \d+×\d+ mm（约 \d+mm²）/);
  });
});

describe('packages/core GND 铺铜网络识别、铜区面积与正向验收', () => {
  it('resolveGndNetName 优先精确匹配 GND，其次识别 ground 角色与常见地网络名', () => {
    assert.equal(resolveGndNetName({ nets: [{ name: 'VCC' }, { name: 'GND' }] }), 'GND');
    assert.equal(resolveGndNetName({ nets: [{ name: 'gnd' }, { name: 'AGND' }] }), 'gnd');
    assert.equal(resolveGndNetName({ nets: [{ name: 'SYS_REF', role: 'ground' }] }), 'SYS_REF');
    assert.equal(resolveGndNetName({ nets: [{ name: 'VCC' }, { name: 'PWR_GND' }] }), 'PWR_GND');
    assert.equal(resolveGndNetName({ nets: [{ name: 'VCC' }, { name: 'VSS' }] }), 'VSS');
    assert.equal(resolveGndNetName({ nets: [{ name: 'VCC' }, { name: 'SIG1' }] }), null);
  });

  it('computePourFillsAreaMil2 与 isPointInPourFills 正确处理外轮廓与挖空洞（单位 mil/10）', () => {
    // 1000..2000 mil 的正方形（path 中为 100..200），中间挖空 1400..1600 mil（path 中为 140..160）
    const fills = [
      {
        path: {
          complexPolygon: [
            [100, 100, 'L', 200, 100, 200, 200, 100, 200, 100, 100],
            [140, 140, 'L', 160, 140, 160, 160, 140, 160, 140, 140],
          ],
        },
      },
    ];
    // 净面积 = (100*100 - 20*20) * 100 = 960000 mil²
    assert.equal(computePourFillsAreaMil2(fills), 960000);
    assert.equal(isPointInPourFills(1200, 1200, fills), true);
    assert.equal(isPointInPourFills(1500, 1500, fills), false); // 在挖空洞内
    assert.equal(isPointInPourFills(500, 500, fills), false); // 在外轮廓外
  });

  it('isPadConnectedToPourFills 兼容热焊盘中心挖空与直连场景', () => {
    // 外轮廓 1000..2000 mil，焊盘中心在 (1500, 1500)，周围 1480..1520 挖空（模拟热焊盘中心）
    const fills = [
      {
        path: {
          complexPolygon: [
            [100, 100, 'L', 200, 100, 200, 200, 100, 200, 100, 100],
            [148, 148, 'L', 152, 148, 152, 152, 148, 152, 148, 148],
          ],
        },
      },
    ];
    assert.equal(isPadConnectedToPourFills({ x: 1500, y: 1500 }, fills), true);
    assert.equal(isPadConnectedToPourFills({ x: 500, y: 500 }, fills), false);
  });

  it('evaluateGndPourAcceptance 要求网络名、双面面积>30%、GND焊盘连通数全部满足', () => {
    const ok = evaluateGndPourAcceptance({
      gndNetName: 'GND',
      topNet: 'GND',
      bottomNet: 'GND',
      topFillsCount: 10,
      bottomFillsCount: 3,
      topAreaRatio: 0.78,
      bottomAreaRatio: 0.91,
      totalGndPadCount: 17,
      connectedGndPadCount: 15,
    });
    assert.equal(ok.passed, true);
    assert.equal(ok.reason, null);

    // 顶层面积不足 30%
    const lowArea = evaluateGndPourAcceptance({
      gndNetName: 'GND',
      topNet: 'GND',
      bottomNet: 'GND',
      topFillsCount: 2,
      bottomFillsCount: 3,
      topAreaRatio: 0.25,
      bottomAreaRatio: 0.85,
      totalGndPadCount: 17,
      connectedGndPadCount: 10,
    });
    assert.equal(lowArea.passed, false);
    assert.match(lowArea.reason, /顶层填充铜面积不足/);

    // 网络名不匹配 + 焊盘连通不足
    const badNet = evaluateGndPourAcceptance({
      gndNetName: 'GND',
      topNet: '',
      bottomNet: 'GND',
      topFillsCount: 10,
      bottomFillsCount: 3,
      topAreaRatio: 0.75,
      bottomAreaRatio: 0.85,
      totalGndPadCount: 17,
      connectedGndPadCount: 1,
    });
    assert.equal(badNet.passed, false);
    assert.match(badNet.reason, /顶层铺铜网络不匹配/);
    assert.match(badNet.reason, /GND 焊盘与铺铜连通数不足/);
  });
});
