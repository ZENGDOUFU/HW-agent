'use strict';

/**
 * 独立电压源/电流源波形求值与断点收集
 * 支持：直流数值、dc、pulse、pwl、sine
 */

/**
 * 计算独立源在时刻 t 的值
 * @param {number|object} spec - 源定义
 * @param {number} t - 当前仿真时间（秒）
 * @returns {number}
 */
function evalSource(spec, t) {
  if (typeof spec === 'number') {
    return spec;
  }
  if (!spec || typeof spec !== 'object') {
    return 0;
  }

  const kind = (spec.kind || 'dc').toLowerCase();

  if (kind === 'dc') {
    return typeof spec.value === 'number' ? spec.value : 0;
  }

  if (kind === 'pulse') {
    const v1 = spec.v1 ?? 0;
    const v2 = spec.v2 ?? 0;
    const td = spec.td ?? 0;
    const tr = Math.max(spec.tr ?? 1e-9, 1e-15);
    const tf = Math.max(spec.tf ?? 1e-9, 1e-15);
    const pw = spec.pw ?? 1e-3;
    const per = spec.per ?? 0;

    if (t <= td) return v1;
    let tau = t - td;
    if (per > 0) {
      tau = tau % per;
      if (tau < 0) tau += per;
    }

    if (tau < tr) {
      return v1 + ((v2 - v1) * tau) / tr;
    }
    if (tau < tr + pw) {
      return v2;
    }
    if (tau < tr + pw + tf) {
      return v2 + ((v1 - v2) * (tau - tr - pw)) / tf;
    }
    return v1;
  }

  if (kind === 'pwl') {
    const pts = spec.points;
    if (!Array.isArray(pts) || pts.length === 0) return 0;
    if (t <= pts[0][0]) return pts[0][1];
    const last = pts[pts.length - 1];
    if (t >= last[0]) return last[1];

    // 二分查找区间
    let lo = 0;
    let hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid][0] <= t) lo = mid;
      else hi = mid;
    }
    const [t0, v0] = pts[lo];
    const [t1, v1] = pts[hi];
    if (t1 === t0) return v1;
    return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
  }

  if (kind === 'sine' || kind === 'sin') {
    const vo = spec.vo ?? spec.offset ?? 0;
    const va = spec.va ?? spec.amp ?? 0;
    const freq = spec.freq ?? 0;
    const td = spec.td ?? 0;
    const theta = spec.theta ?? 0; // 阻尼系数
    const phaseDeg = spec.phase ?? 0;
    const phaseRad = (phaseDeg * Math.PI) / 180;

    if (t <= td) {
      return vo + va * Math.sin(phaseRad);
    }
    const dt = t - td;
    const damp = theta !== 0 ? Math.exp(-theta * dt) : 1;
    return vo + va * damp * Math.sin(2 * Math.PI * freq * dt + phaseRad);
  }

  return 0;
}

/**
 * 收集 [tStart, tStop] 范围内所有独立源的关键断点（pulse 边沿、pwl 顶点）
 * @param {Array} elements - 元件列表
 * @param {number} tStart
 * @param {number} tStop
 * @returns {number[]} 升序去重的断点时间数组
 */
function collectBreakpoints(elements, tStart, tStop) {
  const raw = [];
  const maxPointsPerSource = 50000;

  for (const el of elements) {
    if (el.type !== 'V' && el.type !== 'I') continue;
    const spec = el.value;
    if (!spec || typeof spec !== 'object') continue;
    const kind = (spec.kind || 'dc').toLowerCase();

    if (kind === 'pulse') {
      const td = spec.td ?? 0;
      const tr = Math.max(spec.tr ?? 1e-9, 1e-15);
      const tf = Math.max(spec.tf ?? 1e-9, 1e-15);
      const pw = spec.pw ?? 1e-3;
      const per = spec.per ?? 0;

      if (per <= 0) {
        const edges = [td, td + tr, td + tr + pw, td + tr + pw + tf];
        for (const e of edges) {
          if (e > tStart && e <= tStop) raw.push(e);
        }
      } else {
        let count = 0;
        const kStart = Math.max(0, Math.floor((tStart - td) / per));
        for (let k = kStart; count < maxPointsPerSource; k++) {
          const base = td + k * per;
          if (base > tStop) break;
          const edges = [base, base + tr, base + tr + pw, base + tr + pw + tf];
          for (const e of edges) {
            if (e > tStart && e <= tStop) {
              raw.push(e);
              count++;
            }
          }
        }
      }
    } else if (kind === 'pwl' && Array.isArray(spec.points)) {
      for (const pt of spec.points) {
        if (pt[0] > tStart && pt[0] <= tStop) {
          raw.push(pt[0]);
        }
      }
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a - b);

  // 去重（容差 1e-15）
  const out = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] - out[out.length - 1] > 1e-15) {
      out.push(raw[i]);
    }
  }
  return out;
}

module.exports = {
  evalSource,
  collectBreakpoints,
};
