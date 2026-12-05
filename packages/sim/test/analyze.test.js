'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sim = require('../index');
const { analyzeDesign, renderWaveformSvg, downsampleWaveform } = require('../analyze');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * 简化假引擎（用于在 S1 尚未就绪时验证 analyzeDesign 完整流程）
 */
function createMockEngine() {
  class MockCircuit {
    constructor() {
      this.elements = [];
    }
    add(e) {
      this.elements.push(e);
      return e;
    }
  }

  function simulateDC() {
    return {
      ok: true,
      iterations: 3,
      v: {
        VBUS: 4.98,
        BAT: 3.72,
        '3V3': 3.295,
        chg_PROG: 0.99,
        chg_CHRG_N: 0.05,
        t555_OUT: 3.65,
      },
      i: {},
    };
  }

  function simulateTransient(_circuit, opts) {
    const tStop = opts.tStop || 8;
    const steps = 2400; // 故意大于 2000 点以测试下采样
    const t = new Float64Array(steps);
    const out = new Float64Array(steps);
    const emitter = new Float64Array(steps);
    const ledA = new Float64Array(steps);

    const freq = 0.481; // 100k + 2*100k + 10uF 理论 0.4809Hz
    const duty = 0.667;
    const period = 1 / freq;

    for (let i = 0; i < steps; i++) {
      const ti = (i / (steps - 1)) * tStop;
      t[i] = ti;
      const phase = (ti % period) / period;
      out[i] = phase < duty ? 3.65 : 0.05;
      // 呼吸灯平滑起伏电流：0.5mA ~ 6.5mA -> R9=330Ω => ΔV = 0.165V ~ 2.145V
      const breath = 0.5 - 0.5 * Math.cos(2 * Math.PI * freq * ti);
      ledA[i] = 1.85 + 0.25 * breath;
      emitter[i] = ledA[i] + (0.0005 + 0.006 * breath) * 330;
    }

    return {
      ok: true,
      t,
      signals: {
        t555_OUT: out,
        led_EMITTER: emitter,
        led_LED_A: ledA,
      },
      stats: { steps, rejected: 0 },
    };
  }

  return { Circuit: MockCircuit, simulateDC, simulateTransient };
}

test('packages/sim/index.js 汇总导出可用且对未就绪子模块容错', () => {
  assert.ok(sim.models && typeof sim.models.buildSimCircuit === 'function');
  assert.ok(sim.analyze && typeof sim.analyze.analyzeDesign === 'function');
  assert.ok(sim.analyze && typeof sim.analyze.renderWaveformSvg === 'function');
});

test('analyzeDesign（假引擎）：t1-breathing 完整检查与波形下采样 ≤2000 点', () => {
  const ir = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't1-breathing.ir.json'), 'utf8'));
  const plan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't1-breathing.plan.json'), 'utf8'));
  const res = analyzeDesign(ir, plan, { engine: createMockEngine() });

  assert.equal(res.ok, true);
  assert.deepEqual(res.unsupported, []);
  assert.ok(res.checks.some((c) => c.id === 'timer555_U2_freq' && c.status === 'pass'));
  assert.ok(res.checks.some((c) => c.id === 'led_breathing_D3' && c.status === 'pass'));
  assert.ok(res.checks.some((c) => c.id === 'charger_U1' && c.status === 'pass'));
  assert.ok(res.waveforms.length >= 2);
  for (const wf of res.waveforms) {
    assert.ok(wf.t.length <= 2000, `波形 ${wf.id} 点数超限: ${wf.t.length}`);
    assert.equal(wf.t.length, wf.y.length);
  }
});

test('analyzeDesign（假引擎）：t2-sensor LDO 与电源轨检查', () => {
  const ir = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't2-sensor.ir.json'), 'utf8'));
  const plan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't2-sensor.plan.json'), 'utf8'));
  const res = analyzeDesign(ir, plan, { engine: createMockEngine() });

  assert.equal(res.ok, true);
  assert.ok(res.checks.some((c) => c.id === 'ldo_U1' && c.status === 'pass'));
  assert.ok(res.checks.some((c) => c.id === 'rail_3V3' && c.status === 'pass'));
});

test('renderWaveformSvg：浅色/深色主题、纯 SVG 无脚本、中文标题与单位', () => {
  const wf = [
    { id: 'v1', title: '555 输出电压', unit: 'V', t: [0, 0.5, 1, 1.5, 2], y: [0, 3.6, 3.6, 0, 0] },
    { id: 'i1', title: '呼吸灯电流', unit: 'mA', t: [0, 0.5, 1, 1.5, 2], y: [0.5, 4.2, 6.1, 2.0, 0.5] },
  ];
  const svgLight = renderWaveformSvg(wf, { width: 720, height: 200, theme: 'light' });
  const svgDark = renderWaveformSvg(wf, { width: 720, height: 200, theme: 'dark' });

  for (const svg of [svgLight, svgDark]) {
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.endsWith('</svg>'));
    assert.ok(!/<script/i.test(svg), 'SVG 不得包含 script 标签');
    assert.ok(!/https?:\/\//i.test(svg.replace('http://www.w3.org/2000/svg', '')), 'SVG 不得包含外链');
    assert.ok(svg.includes('555 输出电压 (V)'));
    assert.ok(svg.includes('呼吸灯电流 (mA)'));
  }
  assert.notEqual(svgLight, svgDark);
});

test('downsampleWaveform：超过上限时压缩到 ≤maxPoints 且保留首尾', () => {
  const t = Array.from({ length: 5000 }, (_, i) => i * 0.001);
  const y = t.map((x) => Math.sin(x * 10));
  const ds = downsampleWaveform(t, y, 500);
  assert.ok(ds.t.length <= 500);
  assert.equal(ds.t[0], t[0]);
  assert.equal(ds.t[ds.t.length - 1], t[t.length - 1]);
});

// 若 S1 真引擎已就绪，自动运行 t1-breathing 真引擎联调测试
if (sim.circuit && typeof sim.circuit.Circuit === 'function' && typeof sim.circuit.simulateTransient === 'function') {
  test('analyzeDesign（S1 真引擎联调）：t1-breathing 555 实测频率误差 ≤15%', () => {
    const ir = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't1-breathing.ir.json'), 'utf8'));
    const plan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't1-breathing.plan.json'), 'utf8'));
    const res = analyzeDesign(ir, plan, { engine: sim.circuit });
    const c555 = res.checks.find((c) => c.id === 'timer555_U2_freq');
    assert.ok(c555, '应产出 555 频率检查项');
    assert.equal(c555.status, 'pass', `555 实测未通过: ${c555.measured}`);
  });
}
