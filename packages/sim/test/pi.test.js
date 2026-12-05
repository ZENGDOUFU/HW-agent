'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_RHO_CU,
  UM_PER_OZ,
  parseComplexPolygonToMm,
  pointInPolygonWithHoles,
  computeViaResistanceOhm,
  solveDcIrDrop,
  estimateTemperatureRise,
  renderPiHeatmapSvg,
} = require('../pi');

describe('packages/sim/pi 电源完整性仿真', () => {
  it('1. 均匀长条导体压降对照解析解 R□·L/W（误差 < 5%）', () => {
    // 1oz 铜（35μm），长 L = 20mm，宽 W = 2mm，电流 I = 1A
    const L = 20;
    const W = 2;
    const I = 1.0;
    const rSheet = DEFAULT_RHO_CU / (UM_PER_OZ * 1e-6); // Ω/□
    const expectedDropMv = rSheet * (L / W) * I * 1000;

    const geometry = {
      unit: 'mm',
      boardOutline: { minX: 0, minY: 0, maxX: 30, maxY: 10, widthMm: 30, heightMm: 10 },
      layers: [1],
      tracks: [{ net: 'VCC', layer: 1, x1: 5, y1: 5, x2: 25, y2: 5, widthMm: W }],
      vias: [],
      pours: [],
      pads: [
        { net: 'VCC', layer: 1, x: 5, y: 5, widthMm: 0.25, heightMm: W, designator: 'J1', pinNumber: '1', at: 'J1.1' },
        { net: 'VCC', layer: 1, x: 25, y: 5, widthMm: 0.25, heightMm: W, designator: 'U1', pinNumber: '1', at: 'U1.1' },
      ],
    };

    const res = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.25,
      sources: [{ net: 'VCC', at: 'J1.1', voltage: 5.0 }],
      loads: [{ net: 'VCC', at: 'U1.1', currentA: I }],
    });

    assert.equal(res.ok, true, res.error);
    const dropMv = res.perNet.VCC.loads[0].dropMv;
    const relErr = Math.abs(dropMv - expectedDropMv) / expectedDropMv;
    assert.ok(
      relErr < 0.05,
      `均匀长条压降误差超限: measured=${dropMv.toFixed(4)}mV, expected=${expectedDropMv.toFixed(4)}mV, relErr=${(relErr * 100).toFixed(2)}%`
    );
  });

  it('2. 两条不同宽度并联走线的等效压降与电流分配比例', () => {
    // 两条等长并联走线：上路宽 W1 = 2mm，下路宽 W2 = 1mm，长 L = 20mm
    // 总电流 I = 1.5A => 理论分配 I1 = 1.0A, I2 = 0.5A（电流比例 2:1）
    const L = 20;
    const W1 = 2.0;
    const W2 = 1.0;
    const I = 1.5;
    const rSheet = DEFAULT_RHO_CU / (UM_PER_OZ * 1e-6);
    const expectedR = rSheet * (L / (W1 + W2));
    const expectedDropMv = expectedR * I * 1000;

    const geometry = {
      unit: 'mm',
      boardOutline: { minX: 0, minY: 0, maxX: 30, maxY: 20, widthMm: 30, heightMm: 20 },
      layers: [1],
      tracks: [
        // 汇流端（宽 1mm）
        { net: 'V5', layer: 1, x1: 5, y1: 5, x2: 5, y2: 15, widthMm: 2 },
        { net: 'V5', layer: 1, x1: 25, y1: 5, x2: 25, y2: 15, widthMm: 2 },
        // 上路宽 2mm
        { net: 'V5', layer: 1, x1: 5, y1: 15, x2: 25, y2: 15, widthMm: W1 },
        // 下路宽 1mm
        { net: 'V5', layer: 1, x1: 5, y1: 5, x2: 25, y2: 5, widthMm: W2 },
      ],
      vias: [],
      pours: [],
      pads: [
        { net: 'V5', layer: 1, x: 5, y: 10, widthMm: 2, heightMm: 12, designator: 'J1', pinNumber: '1', at: 'J1.1' },
        { net: 'V5', layer: 1, x: 25, y: 10, widthMm: 2, heightMm: 12, designator: 'U1', pinNumber: '1', at: 'U1.1' },
      ],
    };

    const res = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.25,
      sources: [{ net: 'V5', at: 'J1.1', voltage: 5.0 }],
      loads: [{ net: 'V5', at: 'U1.1', currentA: I }],
    });

    assert.equal(res.ok, true, res.error);
    const info = res.perNet.V5;
    // 在 x = 15mm 处分别积分上路与下路的电流
    const field = info._field;
    const tMm = (UM_PER_OZ * 1e-3);
    const ixMid = Math.floor((15 - field.x0) / field.gridMm);
    let iTop = 0;
    let iBot = 0;
    for (let iy = 0; iy < field.ny; iy++) {
      const y = field.y0 + (iy + 0.5) * field.gridMm;
      const idx = iy * field.nx + ixMid;
      if (field.cov[idx] <= 0) continue;
      const cellI = field.density[idx] * (field.gridMm * field.cov[idx] * tMm);
      if (y > 10) iTop += cellI;
      else iBot += cellI;
    }

    const ratio = iTop / Math.max(iBot, 1e-9);
    assert.ok(
      Math.abs(ratio - 2.0) < 0.25,
      `并联走线电流比例应接近 2:1，实测 iTop=${iTop.toFixed(4)}A, iBot=${iBot.toFixed(4)}A, ratio=${ratio.toFixed(3)}`
    );
    const dropMv = info.loads[0].dropMv;
    assert.ok(
      Math.abs(dropMv - expectedDropMv) / expectedDropMv < 0.15,
      `并联走线总压降偏离过大: measured=${dropMv.toFixed(3)}mV, expected=${expectedDropMv.toFixed(3)}mV`
    );
  });

  it('3. 两层通过过孔串联，验证过孔电流与串联压降', () => {
    const I = 0.8;
    const geometry = {
      unit: 'mm',
      boardOutline: { minX: 0, minY: 0, maxX: 30, maxY: 10, widthMm: 30, heightMm: 10 },
      layers: [1, 2],
      tracks: [
        // 顶层 (5,5) -> (15,5)
        { net: 'V3V3', layer: 1, x1: 5, y1: 5, x2: 15, y2: 5, widthMm: 1.0 },
        // 底层 (15,5) -> (25,5)
        { net: 'V3V3', layer: 2, x1: 15, y1: 5, x2: 25, y2: 5, widthMm: 1.0 },
      ],
      vias: [{ net: 'V3V3', x: 15, y: 5, holeMm: 0.3, diameterMm: 0.6, layers: [1, 2] }],
      pours: [],
      pads: [
        { net: 'V3V3', layer: 1, x: 5, y: 5, widthMm: 0.5, heightMm: 1.0, designator: 'J1', pinNumber: '1', at: 'J1.1' },
        { net: 'V3V3', layer: 2, x: 25, y: 5, widthMm: 0.5, heightMm: 1.0, designator: 'U1', pinNumber: '1', at: 'U1.1' },
      ],
    };

    const res = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.25,
      sources: [{ net: 'V3V3', at: 'J1.1', voltage: 3.3 }],
      loads: [{ net: 'V3V3', at: 'U1.1', currentA: I }],
    });

    assert.equal(res.ok, true, res.error);
    const info = res.perNet.V3V3;
    assert.equal(info.vias.length, 1);
    assert.ok(
      Math.abs(info.vias[0].currentA - I) < 0.02,
      `串联过孔电流应等于总电流 ${I}A，实测 ${info.vias[0].currentA}A`
    );

    const rSheet = DEFAULT_RHO_CU / (UM_PER_OZ * 1e-6);
    const rVia = computeViaResistanceOhm(0.3);
    const expectedDropMv = (rSheet * (20 / 1.0) + rVia) * I * 1000;
    const relErr = Math.abs(info.loads[0].dropMv - expectedDropMv) / expectedDropMv;
    assert.ok(
      relErr < 0.08,
      `两层过孔串联压降误差过大: measured=${info.loads[0].dropMv.toFixed(3)}mV, expected=${expectedDropMv.toFixed(3)}mV`
    );
  });

  it('4. 网格收敛性：0.5mm 与 0.25mm 结果差异 < 10%', () => {
    const geometry = {
      unit: 'mm',
      boardOutline: { minX: 0, minY: 0, maxX: 30, maxY: 15, widthMm: 30, heightMm: 15 },
      layers: [1],
      tracks: [
        { net: 'VCC', layer: 1, x1: 5, y1: 7.5, x2: 25, y2: 7.5, widthMm: 1.2 },
      ],
      vias: [],
      pours: [],
      pads: [
        { net: 'VCC', layer: 1, x: 5, y: 7.5, widthMm: 1.0, heightMm: 1.2, designator: 'J1', pinNumber: '1', at: 'J1.1' },
        { net: 'VCC', layer: 1, x: 25, y: 7.5, widthMm: 1.0, heightMm: 1.2, designator: 'U1', pinNumber: '1', at: 'U1.1' },
      ],
    };

    const res05 = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.5,
      sources: [{ net: 'VCC', at: 'J1.1', voltage: 5.0 }],
      loads: [{ net: 'VCC', at: 'U1.1', currentA: 0.5 }],
    });
    const res025 = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.25,
      sources: [{ net: 'VCC', at: 'J1.1', voltage: 5.0 }],
      loads: [{ net: 'VCC', at: 'U1.1', currentA: 0.5 }],
    });

    assert.equal(res05.ok, true);
    assert.equal(res025.ok, true);
    const d05 = res05.perNet.VCC.loads[0].dropMv;
    const d025 = res025.perNet.VCC.loads[0].dropMv;
    const relDiff = Math.abs(d05 - d025) / Math.max(d025, 1e-9);
    assert.ok(
      relDiff < 0.1,
      `0.5mm(${d05.toFixed(3)}mV) 与 0.25mm(${d025.toFixed(3)}mV) 差异 ${(relDiff * 100).toFixed(2)}% >= 10%`
    );
  });

  it('5. 负载与源不连通时明确报错', () => {
    const geometry = {
      unit: 'mm',
      layers: [1],
      tracks: [
        { net: 'VCC', layer: 1, x1: 0, y1: 0, x2: 5, y2: 0, widthMm: 1 },
        { net: 'VCC', layer: 1, x1: 15, y1: 0, x2: 20, y2: 0, widthMm: 1 },
      ],
      vias: [],
      pours: [],
      pads: [
        { net: 'VCC', layer: 1, x: 0, y: 0, widthMm: 1, heightMm: 1, designator: 'J1', pinNumber: '1', at: 'J1.1' },
        { net: 'VCC', layer: 1, x: 20, y: 0, widthMm: 1, heightMm: 1, designator: 'U1', pinNumber: '1', at: 'U1.1' },
      ],
    };

    const res = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.5,
      sources: [{ net: 'VCC', at: 'J1.1', voltage: 5.0 }],
      loads: [{ net: 'VCC', at: 'U1.1', currentA: 0.5 }],
    });

    assert.equal(res.ok, false);
    assert.match(res.error, /不连通/);
  });

  it('6. 铺铜 complexPolygon 挖空洞解析、温升近似估计与热力图 SVG 渲染', () => {
    // 100 单位(mil/10) = 25.4mm
    const poly = parseComplexPolygonToMm([
      [0, 0, 'L', 100, 0, 100, 100, 0, 100],
      [40, 40, 'L', 60, 40, 60, 60, 40, 60],
    ]);
    assert.ok(poly);
    assert.equal(pointInPolygonWithHoles(5, 5, poly), true);
    assert.equal(pointInPolygonWithHoles(12.7, 12.7, poly), false); // 落在挖空洞内

    const geometry = {
      unit: 'mm',
      boardOutline: { minX: 0, minY: 0, maxX: 25.4, maxY: 25.4, widthMm: 25.4, heightMm: 25.4 },
      layers: [1],
      tracks: [],
      vias: [],
      pours: [{ net: 'GND', layer: 1, outer: poly.outer, holes: poly.holes }],
      pads: [
        { net: 'GND', layer: 1, x: 2, y: 2, widthMm: 1, heightMm: 1, designator: 'J1', pinNumber: '2', at: 'J1.2' },
        { net: 'GND', layer: 1, x: 23, y: 23, widthMm: 1, heightMm: 1, designator: 'U1', pinNumber: '2', at: 'U1.2' },
      ],
    };

    const res = solveDcIrDrop(geometry, {
      copperOz: 1,
      gridMm: 0.5,
      sources: [{ net: 'GND', at: 'J1.2', voltage: 0 }],
      loads: [{ net: 'GND', at: 'U1.2', currentA: 1.0 }],
    });
    assert.equal(res.ok, true, res.error);

    const thermal = estimateTemperatureRise(res, { copperOz: 1, ambientC: 25 });
    assert.equal(thermal.approximate, true);
    assert.match(thermal.note, /近似/);
    assert.ok(thermal.perNet.GND.deltaTC > 0);

    const svg = renderPiHeatmapSvg(geometry, res, { net: 'GND', layer: 1, mode: 'drop' });
    assert.ok(svg.startsWith('<svg'));
    assert.ok(svg.includes('电源完整性热力图'));
    assert.ok(svg.includes('mV'));
    assert.equal(svg.includes('<script'), false);
    assert.equal(svg.includes('href="http'), false);

    const svgLight = renderPiHeatmapSvg(geometry, res, { net: 'GND', layer: 1, mode: 'drop', theme: 'light' });
    assert.ok(svgLight.startsWith('<svg'));
    assert.ok(svgLight.includes('fill="#ffffff"'));
    assert.equal(svgLight.includes('<script'), false);
  });

  it('7. 均匀长条电流密度对照解析解 I/(W·t)（含 0.254mm 亚像素窄走线，误差 < 10%）', () => {
    const tMm = UM_PER_OZ * 1e-3; // 0.035 mm (1oz)
    const cases = [
      { label: '宽走线 2.0mm / 1.0A', W: 2.0, I: 1.0, gridMm: 0.25 },
      { label: '窄走线 0.254mm / 0.58A（亚像素覆盖）', W: 0.254, I: 0.58, gridMm: 0.25 },
    ];

    for (const tc of cases) {
      const expectedJ = tc.I / (tc.W * tMm);
      const geometry = {
        unit: 'mm',
        boardOutline: { minX: 0, minY: 0, maxX: 30, maxY: 10, widthMm: 30, heightMm: 10 },
        layers: [1],
        tracks: [{ net: 'VBUS', layer: 1, x1: 5, y1: 5, x2: 25, y2: 5, widthMm: tc.W }],
        vias: [],
        pours: [],
        pads: [
          { net: 'VBUS', layer: 1, x: 5, y: 5, widthMm: 0.25, heightMm: tc.W, designator: 'J1', pinNumber: '1', at: 'J1.1' },
          { net: 'VBUS', layer: 1, x: 25, y: 5, widthMm: 0.25, heightMm: tc.W, designator: 'U1', pinNumber: '1', at: 'U1.1' },
        ],
      };

      const res = solveDcIrDrop(geometry, {
        copperOz: 1,
        gridMm: tc.gridMm,
        sources: [{ net: 'VBUS', at: 'J1.1', voltage: 5.0 }],
        loads: [{ net: 'VBUS', at: 'U1.1', currentA: tc.I }],
      });

      assert.equal(res.ok, true, `${tc.label}: ${res.error}`);
      const measuredJ = res.perNet.VBUS.maxCurrentDensityAmm2;
      const relErr = Math.abs(measuredJ - expectedJ) / expectedJ;
      assert.ok(
        relErr < 0.1,
        `${tc.label} 电流密度误差超限: measured=${measuredJ.toFixed(2)} A/mm², expected=${expectedJ.toFixed(2)} A/mm², relErr=${(relErr * 100).toFixed(2)}%`
      );
    }
  });
});
