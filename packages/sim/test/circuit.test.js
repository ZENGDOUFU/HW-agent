'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Circuit, simulateDC, simulateTransient } = require('../circuit');

/**
 * 线性插值读取波形在指定时刻 tTarget 的值
 */
function sampleAt(tArr, yArr, tTarget) {
  if (tTarget <= tArr[0]) return yArr[0];
  const last = tArr.length - 1;
  if (tTarget >= tArr[last]) return yArr[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tArr[mid] <= tTarget) lo = mid;
    else hi = mid;
  }
  const alpha = (tTarget - tArr[lo]) / (tArr[hi] - tArr[lo]);
  return yArr[lo] + alpha * (yArr[hi] - yArr[lo]);
}

test('RC 充电解析对照：V(tau) = Vs * (1 - e^-1)，容差 < 0.5%', () => {
  const c = new Circuit();
  const Vs = 5;
  const R = 1e3;
  const C = 1e-6;
  const tau = R * C; // 1ms

  c.add({ type: 'V', name: 'V1', nodes: ['in', '0'], value: Vs });
  c.add({ type: 'R', name: 'R1', nodes: ['in', 'out'], value: R });
  c.add({ type: 'C', name: 'C1', nodes: ['out', '0'], value: C, ic: 0 });

  const res = simulateTransient(c, {
    tStop: 5 * tau,
    tStep: tau / 50,
    maxStep: tau / 25,
    method: 'trap',
    record: ['out'],
  });

  assert.equal(res.ok, true, res.error);
  assert.ok(res.t instanceof Float64Array);
  assert.ok(res.signals.out instanceof Float64Array);

  const expectedTau = Vs * (1 - Math.exp(-1));
  const measuredTau = sampleAt(res.t, res.signals.out, tau);
  const relErr = Math.abs(measuredTau - expectedTau) / expectedTau;
  assert.ok(relErr < 0.005, `RC 充电 t=tau 误差过大: measured=${measuredTau}, expected=${expectedTau}, relErr=${relErr}`);
});

test('RL 阶跃响应解析对照：I(tau) = (Vs/R) * (1 - e^-1)，容差 < 0.5%', () => {
  const c = new Circuit();
  const Vs = 5;
  const R = 100;
  const L = 10e-3;
  const tau = L / R; // 0.1ms

  c.add({ type: 'V', name: 'V1', nodes: ['in', '0'], value: Vs });
  c.add({ type: 'R', name: 'R1', nodes: ['in', 'n1'], value: R });
  c.add({ type: 'L', name: 'L1', nodes: ['n1', '0'], value: L, ic: 0 });

  const res = simulateTransient(c, {
    tStop: 5 * tau,
    tStep: tau / 50,
    maxStep: tau / 25,
    method: 'trap',
    record: ['L1'],
  });

  assert.equal(res.ok, true, res.error);
  const expectedTau = (Vs / R) * (1 - Math.exp(-1));
  const measuredTau = sampleAt(res.t, res.signals.L1, tau);
  const relErr = Math.abs(measuredTau - expectedTau) / expectedTau;
  assert.ok(relErr < 0.005, `RL 阶跃 t=tau 误差过大: measured=${measuredTau}, expected=${expectedTau}, relErr=${relErr}`);
});

test('LC 振荡周期解析对照：T = 2*pi*sqrt(LC)，容差 < 1%', () => {
  const c = new Circuit();
  const L = 1e-3;
  const C = 1e-6;
  const T = 2 * Math.PI * Math.sqrt(L * C); // ~198.69us

  c.add({ type: 'C', name: 'C1', nodes: ['n1', '0'], value: C, ic: 5 });
  c.add({ type: 'L', name: 'L1', nodes: ['n1', '0'], value: L, ic: 0 });

  const res = simulateTransient(c, {
    tStop: 3 * T,
    tStep: T / 200,
    maxStep: T / 100,
    method: 'trap',
    adaptive: false,
    record: ['n1'],
  });

  assert.equal(res.ok, true, res.error);

  // 通过向下过零点（正 -> 负）测量周期
  const zeroCrossings = [];
  const t = res.t;
  const v = res.signals.n1;
  for (let i = 1; i < t.length; i++) {
    if (v[i - 1] >= 0 && v[i] < 0) {
      const tCross = t[i - 1] + ((0 - v[i - 1]) / (v[i] - v[i - 1])) * (t[i] - t[i - 1]);
      zeroCrossings.push(tCross);
    }
  }

  assert.ok(zeroCrossings.length >= 2, `未检测到足够过零点: ${zeroCrossings.length}`);
  const measuredT = zeroCrossings[1] - zeroCrossings[0];
  const relErr = Math.abs(measuredT - T) / T;
  assert.ok(relErr < 0.01, `LC 周期误差过大: measured=${measuredT}, expected=${T}, relErr=${relErr}`);
});

test('二极管正向压降解析对照：1mA 下约 0.6~0.7V，与 Shockley 理论值误差 < 1mV', () => {
  const c = new Circuit();
  const Is = 1e-14;
  const n = 1.0;
  const Rs = 1.0;
  const Id = 1e-3;

  c.add({ type: 'I', name: 'I1', nodes: ['0', 'a'], value: Id });
  c.add({ type: 'D', name: 'D1', nodes: ['a', '0'], model: { Is, n, Rs } });

  const dc = simulateDC(c);
  assert.equal(dc.ok, true, dc.error);

  const VT = 0.02585199;
  const expectedVd = n * VT * Math.log(Id / Is + 1) + Id * Rs;
  const measuredVd = dc.v.a;

  assert.ok(measuredVd > 0.6 && measuredVd < 0.7, `正向压降应在 0.6~0.7V: ${measuredVd}`);
  assert.ok(Math.abs(measuredVd - expectedVd) < 1e-3, `二极管压降误差过大: measured=${measuredVd}, expected=${expectedVd}`);
});

test('BJT 放大区解析对照：NPN 与 PNP 均满足 Ic ≈ Bf * Ib，容差 < 1%', () => {
  // NPN
  const cNpn = new Circuit();
  const Bf = 100;
  const Ib = 20e-6;
  cNpn.add({ type: 'V', name: 'VCC', nodes: ['vcc', '0'], value: 5 });
  cNpn.add({ type: 'R', name: 'RC', nodes: ['vcc', 'c'], value: 1e3 });
  cNpn.add({ type: 'I', name: 'IB', nodes: ['0', 'b'], value: Ib });
  cNpn.add({ type: 'Q', name: 'Q1', nodes: ['c', 'b', '0'], model: { polarity: 'npn', Is: 1e-14, Bf, Br: 1 } });

  const dcNpn = simulateDC(cNpn);
  assert.equal(dcNpn.ok, true, dcNpn.error);
  const ratioNpn = dcNpn.i['Q1.c'] / dcNpn.i['Q1.b'];
  assert.ok(Math.abs(ratioNpn - Bf) / Bf < 0.01, `NPN Ic/Ib 偏差过大: ${ratioNpn}`);

  // PNP
  const cPnp = new Circuit();
  cPnp.add({ type: 'V', name: 'VCC', nodes: ['e', '0'], value: 5 });
  cPnp.add({ type: 'R', name: 'RC', nodes: ['c', '0'], value: 1e3 });
  cPnp.add({ type: 'I', name: 'IB', nodes: ['b', '0'], value: Ib }); // 基极流出 Ib
  cPnp.add({ type: 'Q', name: 'Q1', nodes: ['c', 'b', 'e'], model: { polarity: 'pnp', Is: 1e-14, Bf, Br: 1 } });

  const dcPnp = simulateDC(cPnp);
  assert.equal(dcPnp.ok, true, dcPnp.error);
  const ratioPnp = Math.abs(dcPnp.i['Q1.c'] / dcPnp.i['Q1.b']);
  assert.ok(Math.abs(ratioPnp - Bf) / Bf < 0.01, `PNP |Ic/Ib| 偏差过大: ${ratioPnp}`);
});

test('半波整流峰值验证：正半周峰值约 Vp - Vd，负半周接近 0V', () => {
  const c = new Circuit();
  const Vp = 5;
  const freq = 1e3;

  c.add({ type: 'V', name: 'V1', nodes: ['in', '0'], value: { kind: 'sine', vo: 0, va: Vp, freq } });
  c.add({ type: 'D', name: 'D1', nodes: ['in', 'out'], model: { Is: 1e-14, n: 1, Rs: 1 } });
  c.add({ type: 'R', name: 'RL', nodes: ['out', '0'], value: 1e3 });

  const res = simulateTransient(c, {
    tStop: 2 / freq,
    tStep: 1 / (freq * 100),
    maxStep: 1 / (freq * 50),
    method: 'trap',
    record: ['out'],
  });

  assert.equal(res.ok, true, res.error);
  let vMax = -Infinity;
  let vMin = Infinity;
  for (let i = 0; i < res.signals.out.length; i++) {
    const val = res.signals.out[i];
    if (val > vMax) vMax = val;
    if (val < vMin) vMin = val;
  }

  // 约 4.3mA 时 Vd ≈ 0.69V，峰值应在 4.2V ~ 4.4V
  assert.ok(vMax > 4.2 && vMax < 4.4, `半波整流峰值异常: ${vMax}`);
  assert.ok(vMin > -1e-4 && vMin < 1e-3, `半波整流负半周应接近 0V: ${vMin}`);
});

test('行为元件 B 实现简单比较器（含内部状态 commit）', () => {
  const c = new Circuit();
  let highState = false;
  let transitions = 0;

  c.add({ type: 'V', name: 'Vin', nodes: ['in', '0'], value: { kind: 'sine', vo: 2.5, va: 2.5, freq: 1e3 } });
  c.add({ type: 'R', name: 'Rload', nodes: ['out', '0'], value: 10e3 });
  c.add({
    type: 'B',
    name: 'CMP1',
    nodes: ['in', 'out', '0'],
    branches: 1,
    stamp(ctx) {
      const vin = ctx.v('in');
      const nextHigh = vin >= 2.5;
      ctx.addVoltageSource('out', '0', nextHigh ? 5 : 0);
      ctx.onCommit(() => {
        if (nextHigh !== highState) {
          highState = nextHigh;
          transitions++;
        }
      });
    },
  });

  const res = simulateTransient(c, {
    tStop: 2e-3, // 2 个周期
    tStep: 2e-5,
    maxStep: 2e-5,
    method: 'be',
    adaptive: false,
    record: ['in', 'out'],
  });

  assert.equal(res.ok, true, res.error);
  const vAtQuarter = sampleAt(res.t, res.signals.out, 0.25e-3); // sin=1 -> in=5V -> out=5V
  const vAtThreeQuarter = sampleAt(res.t, res.signals.out, 0.75e-3); // sin=-1 -> in=0V -> out=0V
  assert.ok(Math.abs(vAtQuarter - 5) < 1e-3, `比较器高电平异常: ${vAtQuarter}`);
  assert.ok(Math.abs(vAtThreeQuarter - 0) < 1e-3, `比较器低电平异常: ${vAtThreeQuarter}`);
  assert.ok(transitions >= 3, `比较器状态提交翻转次数异常: ${transitions}`);
});

test('受控开关 SW 与脉冲源断点对齐', () => {
  const c = new Circuit();
  c.add({
    type: 'V',
    name: 'V1',
    nodes: ['in', '0'],
    value: { kind: 'pulse', v1: 0, v2: 5, td: 1e-3, tr: 1e-6, tf: 1e-6, pw: 2e-3, per: 5e-3 },
  });
  c.add({
    type: 'SW',
    name: 'S1',
    nodes: ['in', 'out'],
    control: (s) => s.v('in') > 2.5,
    Ron: 1,
    Roff: 1e9,
  });
  c.add({ type: 'R', name: 'R1', nodes: ['out', '0'], value: 1e3 });

  const res = simulateTransient(c, {
    tStop: 4e-3,
    tStep: 2e-4,
    maxStep: 2e-4,
    method: 'be',
    record: ['in', 'out'],
  });

  assert.equal(res.ok, true, res.error);
  assert.ok(sampleAt(res.t, res.signals.out, 0.5e-3) < 1e-3);
  assert.ok(sampleAt(res.t, res.signals.out, 2.0e-3) > 4.95);
});

test('奇异矩阵检测：浮空节点报错包含节点名', () => {
  const c = new Circuit();
  c.add({ type: 'V', name: 'V1', nodes: ['a', '0'], value: 5 });
  c.add({ type: 'R', name: 'R1', nodes: ['a', '0'], value: 1e3 });
  // float1 与 float2 互相连接但与地 '0' 断开
  c.add({ type: 'R', name: 'Rfloat', nodes: ['float1', 'float2'], value: 1e3 });

  const dc = simulateDC(c);
  assert.equal(dc.ok, false);
  assert.match(dc.error, /float1/);
  assert.match(dc.error, /float2/);
});

test('性能基准：100 节点 RC 梯形网络 10,000 步应在数秒内完成', () => {
  const c = new Circuit();
  const N = 100;
  c.add({ type: 'V', name: 'V1', nodes: ['n0', '0'], value: 5 });
  for (let k = 0; k < N - 1; k++) {
    c.add({ type: 'R', name: `R${k}`, nodes: [`n${k}`, `n${k + 1}`], value: 100 });
    c.add({ type: 'C', name: `C${k}`, nodes: [`n${k + 1}`, '0'], value: 1e-9, ic: 0 });
  }

  const t0 = performance.now();
  const res = simulateTransient(c, {
    tStop: 1e-4,
    tStep: 1e-8, // 10,000 步
    maxStep: 1e-8,
    method: 'trap',
    adaptive: false,
    record: [`n${N - 1}`],
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.ok, true, res.error);
  assert.ok(res.stats.steps >= 9999, `步数不足: ${res.stats.steps}`);
  assert.ok(elapsedMs < 8000, `100 节点 10,000 步耗时过长: ${elapsedMs.toFixed(1)} ms`);
});
