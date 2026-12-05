'use strict';

const { pointInPolygonWithHoles } = require('./geometry');

const DEFAULT_RHO_CU = 1.72e-8; // 铜电阻率 Ω·m (20°C)
const UM_PER_OZ = 35; // 1 oz 铜厚 ≈ 35 μm

/**
 * 稀疏矩阵构造器，最终压缩为 CSR 格式
 */
class SparseMatrixBuilder {
  constructor(n) {
    this.n = n;
    this.rows = Array.from({ length: n }, () => new Map());
  }

  add(i, j, val) {
    if (val === 0) return;
    const row = this.rows[i];
    row.set(j, (row.get(j) || 0) + val);
  }

  toCSR() {
    const n = this.n;
    const rowPtr = new Int32Array(n + 1);
    let nnz = 0;
    for (let i = 0; i < n; i++) {
      rowPtr[i] = nnz;
      nnz += this.rows[i].size;
    }
    rowPtr[n] = nnz;

    const colIdx = new Int32Array(nnz);
    const values = new Float64Array(nnz);
    const diag = new Float64Array(n);

    let k = 0;
    for (let i = 0; i < n; i++) {
      const entries = Array.from(this.rows[i].entries()).sort((a, b) => a[0] - b[0]);
      for (const [j, v] of entries) {
        colIdx[k] = j;
        values[k] = v;
        if (i === j) diag[i] = v;
        k += 1;
      }
    }
    return { n, rowPtr, colIdx, values, diag };
  }
}

/**
 * CSR 矩阵向量乘：y = A * x
 */
function csrMatVec(csr, x, y) {
  const { n, rowPtr, colIdx, values } = csr;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const start = rowPtr[i];
    const end = rowPtr[i + 1];
    for (let k = start; k < end; k++) {
      sum += values[k] * x[colIdx[k]];
    }
    y[i] = sum;
  }
}

/**
 * Jacobi 预条件共轭梯度法（PCG）求解对称正定稀疏线性系统 A * x = b
 */
function solvePcg(csr, b, { tol = 1e-10, maxIter = 50000 } = {}) {
  const n = csr.n;
  const x = new Float64Array(n);
  if (n === 0) {
    return { x, iterations: 0, residual: 0, converged: true };
  }

  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const Ap = new Float64Array(n);
  const invDiag = new Float64Array(n);

  let bNorm2 = 0;
  for (let i = 0; i < n; i++) {
    r[i] = b[i];
    bNorm2 += b[i] * b[i];
    invDiag[i] = Math.abs(csr.diag[i]) > 1e-30 ? 1 / csr.diag[i] : 1;
  }

  const bNorm = Math.sqrt(bNorm2);
  if (bNorm === 0) {
    return { x, iterations: 0, residual: 0, converged: true };
  }
  const absTol = tol * Math.max(1, bNorm);

  let rzOld = 0;
  for (let i = 0; i < n; i++) {
    z[i] = invDiag[i] * r[i];
    p[i] = z[i];
    rzOld += r[i] * z[i];
  }

  let iterations = 0;
  let residual = bNorm;
  let converged = false;

  for (let iter = 1; iter <= maxIter; iter++) {
    iterations = iter;
    csrMatVec(csr, p, Ap);

    let pAp = 0;
    for (let i = 0; i < n; i++) pAp += p[i] * Ap[i];
    if (pAp <= 1e-30) break;

    const alpha = rzOld / pAp;
    let rNorm2 = 0;
    for (let i = 0; i < n; i++) {
      x[i] += alpha * p[i];
      r[i] -= alpha * Ap[i];
      rNorm2 += r[i] * r[i];
    }

    residual = Math.sqrt(rNorm2);
    if (residual <= absTol) {
      converged = true;
      break;
    }

    let rzNew = 0;
    for (let i = 0; i < n; i++) {
      z[i] = invDiag[i] * r[i];
      rzNew += r[i] * z[i];
    }

    const beta = rzNew / (rzOld + 1e-30);
    for (let i = 0; i < n; i++) {
      p[i] = z[i] + beta * p[i];
    }
    rzOld = rzNew;
  }

  return { x, iterations, residual, converged };
}

/**
 * 计算点到线段的距离及投影参数 t
 */
function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) {
    return { dist: Math.hypot(px - x1, py - y1), t: 0, len: 0 };
  }
  const tRaw = ((px - x1) * dx + (py - y1) * dy) / len2;
  const tClamped = Math.max(0, Math.min(1, tRaw));
  const projX = x1 + tClamped * dx;
  const projY = y1 + tClamped * dy;
  return { dist: Math.hypot(px - projX, py - projY), t: tRaw, len: Math.sqrt(len2) };
}

/**
 * 解析源/负载终端位置，返回匹配的坐标列表 [{ x, y, layers }]
 */
function resolveTerminalLocations(geometry, net, at, defaultLayers) {
  if (at && typeof at === 'object' && Number.isFinite(at.x) && Number.isFinite(at.y)) {
    const layers = Array.isArray(at.layers)
      ? at.layers
      : Number.isFinite(at.layer)
        ? [at.layer]
        : defaultLayers;
    return [{ x: at.x, y: at.y, layers }];
  }

  const atStr = String(at || '').trim();
  if (!atStr) return [];
  const pads = Array.isArray(geometry.pads) ? geometry.pads : [];

  const padLayers = (pd) => {
    if (pd.layer === 11 || (pd.holeMm && pd.holeMm > 0)) return defaultLayers;
    if (Number.isFinite(pd.layer)) return [pd.layer];
    return defaultLayers;
  };

  // 1. 精确匹配 at（如 'J1.1' 或 'U1.8'）
  let matched = pads.filter((pd) => pd.at === atStr && (!net || pd.net === net));
  if (matched.length === 0) {
    matched = pads.filter((pd) => pd.at === atStr);
  }

  // 2. 按 '位号.引脚名/网络名' 兜底匹配（如 'J1.VBUS' 或 'U1.VCC'）
  if (matched.length === 0 && atStr.includes('.')) {
    const [desig] = atStr.split('.');
    matched = pads.filter((pd) => pd.designator === desig && pd.net === net);
  }

  return matched.map((pd) => ({
    x: pd.x,
    y: pd.y,
    widthMm: pd.widthMm || 0,
    heightMm: pd.heightMm || 0,
    layers: padLayers(pd),
  }));
}

/**
 * 计算单个过孔的直流电阻（Ω），按孔壁镀铜圆筒近似
 */
function computeViaResistanceOhm(holeMm, { rho = DEFAULT_RHO_CU, platingUm = 25, boardThicknessMm = 1.6 } = {}) {
  const holeM = Math.max(holeMm || 0.3, 0.1) * 1e-3;
  const tM = Math.max(platingUm, 5) * 1e-6;
  const lenM = Math.max(boardThicknessMm, 0.4) * 1e-3;
  const effDia = Math.max(holeM - tM, holeM * 0.5);
  const areaM2 = Math.PI * effDia * tM;
  return (rho * lenM) / areaM2;
}

/**
 * 对单个网络执行栅格化与 DC IR Drop 求解
 */
function solveSingleNet(geometry, net, netSources, netLoads, opts) {
  const h = opts.gridMm;
  const tUm = opts.copperThicknessUm || opts.copperOz * UM_PER_OZ;
  const tMeters = tUm * 1e-6;
  const tMm = tUm * 1e-3;
  const rho = opts.rho;
  const rSheet = rho / tMeters; // Ω/□
  const gSheet = 1 / rSheet; // S·□

  const tracks = (geometry.tracks || []).filter((t) => t.net === net);
  const pours = (geometry.pours || []).filter((p) => p.net === net);
  const vias = (geometry.vias || []).filter((v) => v.net === net);
  const pads = (geometry.pads || []).filter((p) => p.net === net);

  // 确定该网络涉及的铜层
  const layerSet = new Set();
  for (const t of tracks) layerSet.add(t.layer);
  for (const p of pours) layerSet.add(p.layer);
  for (const v of vias) {
    for (const ly of v.layers || [1, 2]) layerSet.add(ly);
  }
  for (const pd of pads) {
    if (pd.layer === 11 || (pd.holeMm && pd.holeMm > 0)) {
      layerSet.add(1);
      layerSet.add(2);
    } else if (Number.isFinite(pd.layer)) {
      layerSet.add(pd.layer);
    }
  }
  if (layerSet.size === 0) {
    layerSet.add(1);
  }
  const layers = Array.from(layerSet).sort((a, b) => a - b);
  const layerToIdx = new Map(layers.map((ly, idx) => [ly, idx]));

  // 解析源与负载坐标
  const resolvedSources = netSources.map((s) => ({
    ...s,
    locs: resolveTerminalLocations(geometry, net, s.at, layers),
  }));
  const resolvedLoads = netLoads.map((l) => ({
    ...l,
    locs: resolveTerminalLocations(geometry, net, l.at, layers),
  }));

  for (const s of resolvedSources) {
    if (s.locs.length === 0) {
      return { ok: false, error: `网络 ${net} 找不到电源端 ${JSON.stringify(s.at)} 的焊盘或坐标` };
    }
  }
  for (const l of resolvedLoads) {
    if (l.locs.length === 0) {
      return { ok: false, error: `网络 ${net} 找不到负载端 ${JSON.stringify(l.at)} 的焊盘或坐标` };
    }
  }

  // 计算该网络的坐标包围盒
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x, y, pad = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (y - pad < minY) minY = y - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  for (const t of tracks) {
    const r = (t.widthMm || 0.25) / 2;
    expand(t.x1, t.y1, r);
    expand(t.x2, t.y2, r);
  }
  for (const p of pours) {
    for (const [px, py] of p.outer || []) expand(px, py, 0);
  }
  for (const v of vias) expand(v.x, v.y, (v.diameterMm || 0.6) / 2);
  for (const pd of pads) expand(pd.x, pd.y, Math.max(pd.widthMm || 0.5, pd.heightMm || 0.5) / 2);
  for (const s of resolvedSources) for (const loc of s.locs) expand(loc.x, loc.y, h);
  for (const l of resolvedLoads) for (const loc of l.locs) expand(loc.x, loc.y, h);

  if (!Number.isFinite(minX)) {
    return { ok: false, error: `网络 ${net} 没有任何铜几何元素` };
  }

  const margin = h * 2;
  const x0 = minX - margin;
  const y0 = minY - margin;
  const nx = Math.max(1, Math.ceil((maxX - minX + margin * 2) / h));
  const ny = Math.max(1, Math.ceil((maxY - minY + margin * 2) / h));
  const nLayer = layers.length;
  const totalCells = nLayer * nx * ny;

  const cellIndex = (li, ix, iy) => (li * ny + iy) * nx + ix;
  const toIx = (x) => Math.max(0, Math.min(nx - 1, Math.floor((x - x0) / h)));
  const toIy = (y) => Math.max(0, Math.min(ny - 1, Math.floor((y - y0) / h)));

  // 每个格子的铜覆盖权重 [0, 1]
  const cov = new Float64Array(totalCells);

  // 1. 栅格化铺铜
  for (const p of pours) {
    const li = layerToIdx.get(p.layer);
    if (li === undefined || !Array.isArray(p.outer) || p.outer.length < 3) continue;
    let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
    for (const [px, py] of p.outer) {
      if (px < pMinX) pMinX = px;
      if (py < pMinY) pMinY = py;
      if (px > pMaxX) pMaxX = px;
      if (py > pMaxY) pMaxY = py;
    }
    const ix0 = toIx(pMinX);
    const ix1 = toIx(pMaxX);
    const iy0 = toIy(pMinY);
    const iy1 = toIy(pMaxY);
    for (let iy = iy0; iy <= iy1; iy++) {
      const cy = y0 + (iy + 0.5) * h;
      for (let ix = ix0; ix <= ix1; ix++) {
        const cx = x0 + (ix + 0.5) * h;
        if (pointInPolygonWithHoles(cx, cy, p)) {
          cov[cellIndex(li, ix, iy)] = 1;
        }
      }
    }
  }

  // 2. 栅格化走线（带亚像素宽度覆盖率）
  for (const t of tracks) {
    const li = layerToIdx.get(t.layer);
    if (li === undefined) continue;
    const halfW = (t.widthMm || 0.25) / 2;
    const pad = halfW + h;
    const ix0 = toIx(Math.min(t.x1, t.x2) - pad);
    const ix1 = toIx(Math.max(t.x1, t.x2) + pad);
    const iy0 = toIy(Math.min(t.y1, t.y2) - pad);
    const iy1 = toIy(Math.max(t.y1, t.y2) + pad);
    for (let iy = iy0; iy <= iy1; iy++) {
      const cy = y0 + (iy + 0.5) * h;
      for (let ix = ix0; ix <= ix1; ix++) {
        const cx = x0 + (ix + 0.5) * h;
        const { dist } = pointToSegmentDist(cx, cy, t.x1, t.y1, t.x2, t.y2);
        const overlap = Math.max(0, Math.min(halfW, dist + h / 2) - Math.max(-halfW, dist - h / 2));
        const cVal = Math.min(1, overlap / h);
        if (cVal > 1e-6) {
          const idx = cellIndex(li, ix, iy);
          if (cVal > cov[idx]) cov[idx] = cVal;
        }
      }
    }
  }

  // 3. 栅格化焊盘（通孔焊盘同时建层间过孔连接）
  const viaLinks = [];
  for (const pd of pads) {
    const pdLayers =
      pd.layer === 11 || (pd.holeMm && pd.holeMm > 0)
        ? layers
        : layerToIdx.has(pd.layer)
          ? [pd.layer]
          : [];
    const hw = Math.max((pd.widthMm || h) / 2, h * 0.45);
    const hh = Math.max((pd.heightMm || h) / 2, h * 0.45);
    const ix0 = toIx(pd.x - hw);
    const ix1 = toIx(pd.x + hw);
    const iy0 = toIy(pd.y - hh);
    const iy1 = toIy(pd.y + hh);
    for (const ly of pdLayers) {
      const li = layerToIdx.get(ly);
      if (li === undefined) continue;
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          cov[cellIndex(li, ix, iy)] = 1;
        }
      }
    }
    if (pdLayers.length > 1 && pd.holeMm && pd.holeMm > 0) {
      const ix = toIx(pd.x);
      const iy = toIy(pd.y);
      const rVia = computeViaResistanceOhm(pd.holeMm, opts);
      const gVia = 1 / rVia;
      for (let k = 0; k < pdLayers.length - 1; k++) {
        const u = cellIndex(layerToIdx.get(pdLayers[k]), ix, iy);
        const v = cellIndex(layerToIdx.get(pdLayers[k + 1]), ix, iy);
        viaLinks.push({ x: pd.x, y: pd.y, u, v, g: gVia, isPad: true });
      }
    }
  }

  // 4. 栅格化过孔并建立层间连接
  for (const v of vias) {
    const vLayers = (v.layers || [1, 2]).filter((ly) => layerToIdx.has(ly));
    if (vLayers.length === 0) continue;
    const ix = toIx(v.x);
    const iy = toIy(v.y);
    for (const ly of vLayers) {
      const li = layerToIdx.get(ly);
      cov[cellIndex(li, ix, iy)] = 1;
    }
    if (vLayers.length >= 2) {
      const rVia = computeViaResistanceOhm(v.holeMm, opts);
      const gVia = 1 / rVia;
      for (let k = 0; k < vLayers.length - 1; k++) {
        const u = cellIndex(layerToIdx.get(vLayers[k]), ix, iy);
        const vIdx = cellIndex(layerToIdx.get(vLayers[k + 1]), ix, iy);
        viaLinks.push({ x: v.x, y: v.y, u, v: vIdx, g: gVia, isPad: false });
      }
    }
  }

  // 5. 收集源格子（Dirichlet 边界）与负载格子（覆盖整个焊盘区域，避免单点接触扩展电阻）
  const collectLocCells = (loc) => {
    const hw = loc.widthMm > 0 ? loc.widthMm / 2 : 0;
    const hh = loc.heightMm > 0 ? loc.heightMm / 2 : 0;
    const ix0 = hw > 0 ? toIx(loc.x - hw + h * 0.1) : toIx(loc.x);
    const ix1 = hw > 0 ? toIx(loc.x + hw - h * 0.1) : toIx(loc.x);
    const iy0 = hh > 0 ? toIy(loc.y - hh + h * 0.1) : toIy(loc.y);
    const iy1 = hh > 0 ? toIy(loc.y + hh - h * 0.1) : toIy(loc.y);
    const out = [];
    for (const ly of loc.layers) {
      const li = layerToIdx.get(ly);
      if (li === undefined) continue;
      for (let iy = Math.min(iy0, iy1); iy <= Math.max(iy0, iy1); iy++) {
        for (let ix = Math.min(ix0, ix1); ix <= Math.max(ix0, ix1); ix++) {
          out.push(cellIndex(li, ix, iy));
        }
      }
    }
    return out;
  };

  const sourceVoltage = new Map(); // cellIdx -> voltage
  let refSourceVoltage = 0;
  for (const s of resolvedSources) {
    refSourceVoltage = s.voltage;
    for (const loc of s.locs) {
      for (const idx of collectLocCells(loc)) {
        if (cov[idx] <= 0) cov[idx] = 1;
        sourceVoltage.set(idx, s.voltage);
      }
    }
  }

  const loadCellsList = [];
  for (const l of resolvedLoads) {
    const cellSet = new Set();
    for (const loc of l.locs) {
      for (const idx of collectLocCells(loc)) {
        if (cov[idx] > 0) cellSet.add(idx);
      }
    }
    loadCellsList.push({ load: l, cells: Array.from(cellSet) });
  }

  // 6. 构建邻接边列表（同层 4 邻域 + 过孔层间边）
  const adj = new Map();
  const addEdge = (u, v, g) => {
    if (g <= 0 || u === v) return;
    if (!adj.has(u)) adj.set(u, []);
    if (!adj.has(v)) adj.set(v, []);
    adj.get(u).push([v, g]);
    adj.get(v).push([u, g]);
  };

  for (let li = 0; li < nLayer; li++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const u = cellIndex(li, ix, iy);
        const cu = cov[u];
        if (cu <= 0) continue;
        if (ix + 1 < nx) {
          const v = cellIndex(li, ix + 1, iy);
          const cv = cov[v];
          if (cv > 0) {
            const g = gSheet * 0.5 * (cu + cv);
            addEdge(u, v, g);
          }
        }
        if (iy + 1 < ny) {
          const v = cellIndex(li, ix, iy + 1);
          const cv = cov[v];
          if (cv > 0) {
            const g = gSheet * 0.5 * (cu + cv);
            addEdge(u, v, g);
          }
        }
      }
    }
  }

  for (const vl of viaLinks) {
    addEdge(vl.u, vl.v, vl.g);
  }

  // 7. 连通性 BFS 检查
  const reachable = new Uint8Array(totalCells);
  const queue = [];
  for (const sIdx of sourceVoltage.keys()) {
    reachable[sIdx] = 1;
    queue.push(sIdx);
  }
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    const neighbors = adj.get(u);
    if (!neighbors) continue;
    for (const [v] of neighbors) {
      if (!reachable[v]) {
        reachable[v] = 1;
        queue.push(v);
      }
    }
  }

  for (const item of loadCellsList) {
    const okCells = item.cells.filter((c) => reachable[c]);
    if (okCells.length === 0) {
      const srcDesc = netSources.map((s) => (typeof s.at === 'string' ? s.at : `(${s.at.x},${s.at.y})`)).join(',');
      const loadDesc = typeof item.load.at === 'string' ? item.load.at : `(${item.load.at.x},${item.load.at.y})`;
      return {
        ok: false,
        error: `网络 ${net} 不连通：负载 ${loadDesc} 与电源 ${srcDesc} 不在同一连通铜区内`,
      };
    }
    item.reachableCells = okCells;
  }

  // 8. 组装稀疏线性系统 A * V = b（仅针对可达且非源的未知格子）
  const unknownId = new Int32Array(totalCells).fill(-1);
  let numUnknown = 0;
  for (let idx = 0; idx < totalCells; idx++) {
    if (reachable[idx] && !sourceVoltage.has(idx)) {
      unknownId[idx] = numUnknown++;
    }
  }

  const builder = new SparseMatrixBuilder(numUnknown);
  const b = new Float64Array(numUnknown);

  for (const [u, neighbors] of adj.entries()) {
    if (!reachable[u]) continue;
    const iu = unknownId[u];
    if (iu === -1) continue; // 源节点不建方程
    for (const [v, g] of neighbors) {
      if (!reachable[v]) continue;
      const iv = unknownId[v];
      builder.add(iu, iu, g);
      if (iv !== -1) {
        builder.add(iu, iv, -g);
      } else {
        b[iu] += g * sourceVoltage.get(v);
      }
    }
  }

  // 注入负载电流（流出为负）
  for (const item of loadCellsList) {
    const iPerCell = item.load.currentA / item.reachableCells.length;
    for (const c of item.reachableCells) {
      const ic = unknownId[c];
      if (ic !== -1) {
        b[ic] -= iPerCell;
      }
    }
  }

  const csr = builder.toCSR();
  const pcg = solvePcg(csr, b, { tol: opts.tol || 1e-10, maxIter: opts.maxIter || 50000 });
  if (!pcg.converged && numUnknown > 0) {
    return {
      ok: false,
      error: `网络 ${net} PCG 求解未收敛（iterations=${pcg.iterations}, residual=${pcg.residual.toExponential(2)}）`,
    };
  }

  // 9. 还原全网格电压
  const voltage = new Float64Array(totalCells).fill(NaN);
  for (const [sIdx, vVal] of sourceVoltage.entries()) {
    voltage[sIdx] = vVal;
  }
  for (let idx = 0; idx < totalCells; idx++) {
    const iu = unknownId[idx];
    if (iu !== -1) voltage[idx] = pcg.x[iu];
  }

  // 10. 统计负载压降、最小电压
  let minV = refSourceVoltage;
  const loadResults = [];
  for (const item of loadCellsList) {
    let sumV = 0;
    for (const c of item.reachableCells) sumV += voltage[c];
    const vAvg = sumV / item.reachableCells.length;
    const dropMv = (refSourceVoltage - vAvg) * 1000;
    if (vAvg < minV) minV = vAvg;
    loadResults.push({
      at: item.load.at,
      currentA: item.load.currentA,
      voltage: +vAvg.toFixed(6),
      dropMv: +dropMv.toFixed(4),
    });
  }

  for (let idx = 0; idx < totalCells; idx++) {
    if (Number.isFinite(voltage[idx]) && voltage[idx] < minV) {
      minV = voltage[idx];
    }
  }
  const maxDropMv = (refSourceVoltage - minV) * 1000;

  // 11. 计算电流密度与热点
  // 由 J = σ·E = -(1/ρ)·∇V 得 J [A/mm²] = gSheet · ΔV / (h · tMm)
  // 直接按电位梯度计算，避免亚像素边缘格子 (cov << 1) 除以 cu 时被横向边电流放大数倍
  const density = new Float64Array(totalCells);
  let maxDensity = 0;
  const hotspotCandidates = [];
  const jScale = h * tMm > 0 ? gSheet / (h * tMm) : 0;

  for (let li = 0; li < nLayer; li++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const u = cellIndex(li, ix, iy);
        if (!Number.isFinite(voltage[u]) || cov[u] <= 0) continue;
        const vu = voltage[u];

        let dvxSum = 0;
        let dvxCnt = 0;
        if (ix + 1 < nx) {
          const vr = cellIndex(li, ix + 1, iy);
          if (Number.isFinite(voltage[vr]) && cov[vr] > 0) {
            dvxSum += vu - voltage[vr];
            dvxCnt += 1;
          }
        }
        if (ix - 1 >= 0) {
          const vl = cellIndex(li, ix - 1, iy);
          if (Number.isFinite(voltage[vl]) && cov[vl] > 0) {
            dvxSum += voltage[vl] - vu;
            dvxCnt += 1;
          }
        }

        let dvySum = 0;
        let dvyCnt = 0;
        if (iy + 1 < ny) {
          const vd = cellIndex(li, ix, iy + 1);
          if (Number.isFinite(voltage[vd]) && cov[vd] > 0) {
            dvySum += vu - voltage[vd];
            dvyCnt += 1;
          }
        }
        if (iy - 1 >= 0) {
          const vt = cellIndex(li, ix, iy - 1);
          if (Number.isFinite(voltage[vt]) && cov[vt] > 0) {
            dvySum += voltage[vt] - vu;
            dvyCnt += 1;
          }
        }

        const dVx = dvxCnt > 0 ? dvxSum / dvxCnt : 0;
        const dVy = dvyCnt > 0 ? dvySum / dvyCnt : 0;
        const jVal = Math.hypot(dVx, dVy) * jScale;
        density[u] = jVal;
        if (jVal > maxDensity) maxDensity = jVal;
        if (jVal > 0) {
          hotspotCandidates.push({
            x: +(x0 + (ix + 0.5) * h).toFixed(3),
            y: +(y0 + (iy + 0.5) * h).toFixed(3),
            layer: layers[li],
            density: +jVal.toFixed(4),
          });
        }
      }
    }
  }

  hotspotCandidates.sort((a, b) => b.density - a.density);
  const hotspots = hotspotCandidates.slice(0, 10);

  // 12. 统计过孔电流
  const viaResults = [];
  for (const vl of viaLinks) {
    if (vl.isPad) continue;
    if (Number.isFinite(voltage[vl.u]) && Number.isFinite(voltage[vl.v])) {
      const iVia = vl.g * (voltage[vl.u] - voltage[vl.v]);
      viaResults.push({
        x: +vl.x.toFixed(3),
        y: +vl.y.toFixed(3),
        currentA: +Math.abs(iVia).toFixed(6),
      });
    }
  }

  return {
    ok: true,
    data: {
      sourceVoltage: refSourceVoltage,
      minV: +minV.toFixed(6),
      maxDropMv: +maxDropMv.toFixed(4),
      loads: loadResults,
      maxCurrentDensityAmm2: +maxDensity.toFixed(4),
      hotspots,
      vias: viaResults,
      stats: {
        gridMm: h,
        nx,
        ny,
        layers,
        unknowns: numUnknown,
        iterations: pcg.iterations,
        residual: pcg.residual,
      },
      _field: {
        x0,
        y0,
        gridMm: h,
        nx,
        ny,
        layers,
        sourceVoltage: refSourceVoltage,
        voltage,
        density,
        cov,
        sources: resolvedSources.flatMap((s) => s.locs.map((loc) => ({ ...loc, label: String(s.at) }))),
        loads: resolvedLoads.flatMap((l) => l.locs.map((loc) => ({ ...loc, label: String(l.at) }))),
      },
    },
  };
}

/**
 * 求解 PCB 直流压降（DC IR Drop）与电流密度分布
 */
function solveDcIrDrop(geometry, options = {}) {
  const {
    copperOz = 1,
    copperThicknessUm = null,
    rho = DEFAULT_RHO_CU,
    gridMm = 0.25,
    viaPlatingUm = 25,
    boardThicknessMm = 1.6,
    sources = [],
    loads = [],
    tol = 1e-10,
    maxIter = 50000,
  } = options;

  if (!geometry || typeof geometry !== 'object') {
    return { ok: false, error: 'solveDcIrDrop 需要有效的 geometry 对象', perNet: {} };
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    return { ok: false, error: 'solveDcIrDrop 至少需要一个电源源端 (sources)', perNet: {} };
  }
  if (!Array.isArray(loads) || loads.length === 0) {
    return { ok: false, error: 'solveDcIrDrop 至少需要一个负载端 (loads)', perNet: {} };
  }

  // 按网络分组
  const nets = new Set();
  for (const s of sources) if (s.net) nets.add(s.net);
  for (const l of loads) if (l.net) nets.add(l.net);

  const perNet = {};
  const errors = [];

  for (const net of nets) {
    const netSources = sources.filter((s) => s.net === net);
    const netLoads = loads.filter((l) => l.net === net);
    if (netSources.length === 0) {
      errors.push(`网络 ${net} 缺少电源源端`);
      continue;
    }
    if (netLoads.length === 0) {
      errors.push(`网络 ${net} 缺少负载端`);
      continue;
    }
    const res = solveSingleNet(geometry, net, netSources, netLoads, {
      copperOz,
      copperThicknessUm,
      rho,
      gridMm,
      viaPlatingUm,
      boardThicknessMm,
      tol,
      maxIter,
    });
    if (!res.ok) {
      errors.push(res.error);
    } else {
      perNet[net] = res.data;
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join('；'), perNet };
  }
  return { ok: true, perNet };
}

module.exports = {
  DEFAULT_RHO_CU,
  UM_PER_OZ,
  SparseMatrixBuilder,
  solvePcg,
  computeViaResistanceOhm,
  solveDcIrDrop,
};
