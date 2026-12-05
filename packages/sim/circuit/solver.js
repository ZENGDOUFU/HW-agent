'use strict';

/**
 * 电路仿真求解器：
 * - simulateDC：直流工作点分析（牛顿-拉夫逊 + gmin 步进 + 源步进后备）
 * - simulateTransient：瞬态仿真（梯形法 / 后向欧拉、自适应步长、断点对齐）
 */

const { luFactorize, luSolve } = require('./linalg');
const { evalSource, collectBreakpoints } = require('./sources');
const { VT, pnjlim, evalDiode, evalBJT } = require('./devices');

const DEFAULT_GMIN = 1e-12;

/**
 * 查找与参考地 '0' 不连通的浮空节点
 */
function findFloatingNodes(compiled) {
  const { numNodes, idxToNode, elements } = compiled;
  if (numNodes === 0) return [];

  // 邻接表：索引 numNodes 代表地节点 '0'
  const GND = numNodes;
  const adj = Array.from({ length: numNodes + 1 }, () => []);
  const connect = (a, b) => {
    const u = a === -1 ? GND : a;
    const v = b === -1 ? GND : b;
    if (u === v) return;
    adj[u].push(v);
    adj[v].push(u);
  };

  for (const el of elements) {
    if (el.type === 'R' || el.type === 'V' || el.type === 'L' || el.type === 'C' || el.type === 'SW' || el.type === 'I') {
      connect(el.n0, el.n1);
    } else if (el.type === 'D') {
      connect(el.nAnode, el.nInt);
      connect(el.nInt, el.nCathode);
    } else if (el.type === 'Q') {
      connect(el.nC, el.nB);
      connect(el.nB, el.nE);
      connect(el.nC, el.nE);
    } else if (el.type === 'B' && Array.isArray(el.nodeIndices)) {
      for (let i = 1; i < el.nodeIndices.length; i++) {
        connect(el.nodeIndices[0], el.nodeIndices[i]);
      }
    }
  }

  const visited = new Uint8Array(numNodes + 1);
  const queue = [GND];
  visited[GND] = 1;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    for (const v of adj[u]) {
      if (!visited[v]) {
        visited[v] = 1;
        queue.push(v);
      }
    }
  }

  const floating = [];
  for (let i = 0; i < numNodes; i++) {
    if (!visited[i] && !compiled.internalNodes.has(idxToNode[i])) {
      floating.push(idxToNode[i]);
    }
  }
  return floating;
}

/**
 * 格式化奇异矩阵错误，尽量指出浮空节点或奇异支路
 */
function formatSingularError(compiled, singularIndex) {
  const floating = findFloatingNodes(compiled);
  if (floating.length > 0) {
    return `矩阵奇异：检测到可能浮空的节点 [${floating.join(', ')}]（未与参考地 '0' 形成直流通路）`;
  }
  if (singularIndex >= 0 && singularIndex < compiled.numNodes) {
    return `矩阵奇异：节点 "${compiled.idxToNode[singularIndex]}" 附近可能浮空或存在病态连接`;
  }
  const bIdx = singularIndex - compiled.numNodes;
  if (bIdx >= 0 && bIdx < compiled.branches.length) {
    return `矩阵奇异：支路 "${compiled.branches[bIdx].elemName}" 可能存在电压源/电感短路环路`;
  }
  return '矩阵奇异：电路可能存在浮空节点或电压源短路环路';
}

/**
 * 读取解向量中的节点电压（节点索引 -1 代表地 '0'，返回 0）
 */
function getV(x, idx) {
  return idx === -1 ? 0 : x[idx];
}

/**
 * 往 MNA 矩阵加电导 g（连接 n0 和 n1）
 */
function stampConductance(A, n, n0, n1, g) {
  if (n0 !== -1) A[n0 * n + n0] += g;
  if (n1 !== -1) A[n1 * n + n1] += g;
  if (n0 !== -1 && n1 !== -1) {
    A[n0 * n + n1] -= g;
    A[n1 * n + n0] -= g;
  }
}

/**
 * 往 MNA 右端向量加独立电流源 I（方向：从 n0 流向 n1）
 */
function stampCurrent(b, n0, n1, I) {
  if (n0 !== -1) b[n0] -= I;
  if (n1 !== -1) b[n1] += I;
}

/**
 * 往 MNA 矩阵加压控电流源 VCCS：I(outP -> outN) = gm * (V(ctrlP) - V(ctrlN))
 */
function stampVCCS(A, n, outP, outN, ctrlP, ctrlN, gm) {
  if (outP !== -1) {
    if (ctrlP !== -1) A[outP * n + ctrlP] += gm;
    if (ctrlN !== -1) A[outP * n + ctrlN] -= gm;
  }
  if (outN !== -1) {
    if (ctrlP !== -1) A[outN * n + ctrlP] -= gm;
    if (ctrlN !== -1) A[outN * n + ctrlN] += gm;
  }
}

/**
 * 往 MNA 矩阵加独立电压源 V（n0 为正，n1 为负，支路索引 mnaBranch）
 */
function stampVoltageSource(A, b, n, n0, n1, mnaBranch, V) {
  if (n0 !== -1) {
    A[n0 * n + mnaBranch] += 1;
    A[mnaBranch * n + n0] += 1;
  }
  if (n1 !== -1) {
    A[n1 * n + mnaBranch] -= 1;
    A[mnaBranch * n + n1] -= 1;
  }
  b[mnaBranch] += V;
}

/**
 * 创建非线性器件结电压限幅状态缓存
 */
function createNonlinearState(compiled) {
  const diodeVd = new Map();
  const bjtVbe = new Map();
  const bjtVbc = new Map();
  for (const el of compiled.elements) {
    if (el.type === 'D') diodeVd.set(el.name, 0);
    if (el.type === 'Q') {
      bjtVbe.set(el.name, 0);
      bjtVbc.set(el.name, 0);
    }
  }
  return { diodeVd, bjtVbe, bjtVbc };
}

/**
 * 组装 MNA 矩阵 A 和右端向量 b
 */
function assembleMNA(compiled, A, b, xGuess, nlState, ctxOpts) {
  const { size: n, elements, nodeToIdx } = compiled;
  const {
    t,
    dt,
    isDC,
    method,
    gmin,
    sourceScale,
    capState,
    indState,
    useICForDC,
    iteration,
    commitHooks,
  } = ctxOpts;

  A.fill(0);
  b.fill(0);

  // 为 B 元件和 SW 元件准备节点电压读取器
  const readNodeV = (nodeName) => {
    const key = String(nodeName);
    if (key === '0' || key.toLowerCase() === 'gnd') return 0;
    const idx = nodeToIdx.get(key);
    return idx === undefined ? 0 : xGuess[idx];
  };

  for (const el of elements) {
    if (el.type === 'R') {
      const g = 1 / el.value;
      stampConductance(A, n, el.n0, el.n1, g);
    } else if (el.type === 'V') {
      const val = evalSource(el.value, t) * sourceScale;
      stampVoltageSource(A, b, n, el.n0, el.n1, el.mnaBranch, val);
    } else if (el.type === 'I') {
      const val = evalSource(el.value, t) * sourceScale;
      stampCurrent(b, el.n0, el.n1, val);
    } else if (el.type === 'C') {
      if (isDC) {
        if (useICForDC && typeof el.ic === 'number') {
          // DC 初值模式：用强诺顿源固定电容电压为 ic
          const gIc = 1e6;
          stampConductance(A, n, el.n0, el.n1, gIc);
          stampCurrent(b, el.n1, el.n0, gIc * el.ic);
        } else {
          // 普通 DC 分析：电容开路，加极小 gmin 避免纯电容节点浮空
          stampConductance(A, n, el.n0, el.n1, gmin);
        }
      } else {
        const st = capState.get(el.name);
        if (method === 'trap') {
          const geq = (2 * el.value) / dt;
          const ieq = geq * st.vPrev + st.iPrev;
          stampConductance(A, n, el.n0, el.n1, geq);
          // 伴随电流源方向与电容电流方向相反（从 n1 流向 n0）
          stampCurrent(b, el.n1, el.n0, ieq);
        } else {
          // 后向欧拉
          const geq = el.value / dt;
          const ieq = geq * st.vPrev;
          stampConductance(A, n, el.n0, el.n1, geq);
          stampCurrent(b, el.n1, el.n0, ieq);
        }
      }
    } else if (el.type === 'L') {
      if (isDC) {
        if (useICForDC && typeof el.ic === 'number') {
          // 固定电感支路电流为 ic
          if (el.n0 !== -1) A[el.n0 * n + el.mnaBranch] += 1;
          if (el.n1 !== -1) A[el.n1 * n + el.mnaBranch] -= 1;
          A[el.mnaBranch * n + el.mnaBranch] += 1;
          b[el.mnaBranch] += el.ic;
        } else {
          // DC 分析：电感短路（0V 电压源）
          stampVoltageSource(A, b, n, el.n0, el.n1, el.mnaBranch, 0);
        }
      } else {
        const st = indState.get(el.name);
        if (el.n0 !== -1) {
          A[el.n0 * n + el.mnaBranch] += 1;
          A[el.mnaBranch * n + el.n0] += 1;
        }
        if (el.n1 !== -1) {
          A[el.n1 * n + el.mnaBranch] -= 1;
          A[el.mnaBranch * n + el.n1] -= 1;
        }
        if (method === 'trap') {
          const req = (2 * el.value) / dt;
          A[el.mnaBranch * n + el.mnaBranch] -= req;
          b[el.mnaBranch] -= st.vPrev + req * st.iPrev;
        } else {
          const req = el.value / dt;
          A[el.mnaBranch * n + el.mnaBranch] -= req;
          b[el.mnaBranch] -= req * st.iPrev;
        }
      }
    } else if (el.type === 'D') {
      const model = el.model;
      if (model.Rs && model.Rs > 0) {
        stampConductance(A, n, el.nAnode, el.nInt, 1 / model.Rs);
      }
      const vdRaw = getV(xGuess, el.nInt) - getV(xGuess, el.nCathode);
      const Is = model.Is ?? 1e-14;
      const nFactor = model.n ?? 1.0;
      const nVt = nFactor * VT;
      const vcrit = nVt * Math.log(nVt / (Math.SQRT2 * Is));
      const vdOld = nlState.diodeVd.get(el.name);
      const vd = iteration === 0 ? vdRaw : pnjlim(vdRaw, vdOld, nVt, vcrit);
      nlState.diodeVd.set(el.name, vd);

      const { id, gd } = evalDiode(vd, model, gmin);
      const ieq = id - gd * vd;
      stampConductance(A, n, el.nInt, el.nCathode, gd);
      stampCurrent(b, el.nInt, el.nCathode, ieq);
    } else if (el.type === 'Q') {
      const model = el.model;
      const sign = (model.polarity || 'npn').toLowerCase() === 'pnp' ? -1 : 1;
      const Is = model.Is ?? 1e-14;
      const nfVt = (model.nf ?? 1.0) * VT;
      const nrVt = (model.nr ?? 1.0) * VT;
      const vcritF = nfVt * Math.log(nfVt / (Math.SQRT2 * Is));
      const vcritR = nrVt * Math.log(nrVt / (Math.SQRT2 * Is));

      const vbeRaw = (getV(xGuess, el.nB) - getV(xGuess, el.nE)) * sign;
      const vbcRaw = (getV(xGuess, el.nB) - getV(xGuess, el.nC)) * sign;
      const vbeOld = nlState.bjtVbe.get(el.name);
      const vbcOld = nlState.bjtVbc.get(el.name);

      const vbeLim = iteration === 0 ? vbeRaw : pnjlim(vbeRaw, vbeOld, nfVt, vcritF);
      const vbcLim = iteration === 0 ? vbcRaw : pnjlim(vbcRaw, vbcOld, nrVt, vcritR);
      nlState.bjtVbe.set(el.name, vbeLim);
      nlState.bjtVbc.set(el.name, vbcLim);

      const res = evalBJT(vbeLim * sign, vbcLim * sign, model, gmin);
      // 线性化伴随模型（以端口电压 Vb-Ve 与 Vb-Vc 为自变量）
      // Ic(v) ≈ Ic0 + dIc_dVbe * (vbe - vbe0) + dIc_dVbc * (vbc - vbc0)
      // 注意：res.dIc_dVbe 是对 NPN 内部 vbe 的偏导，对外部 (Vb-Ve) 的偏导相同（因为 sign*sign = 1）
      const vbeExt = vbeLim * sign;
      const vbcExt = vbcLim * sign;

      const icEq = res.ic - res.dIc_dVbe * vbeExt - res.dIc_dVbc * vbcExt;
      const ibEq = res.ib - res.dIb_dVbe * vbeExt - res.dIb_dVbc * vbcExt;

      // 流入 C、流入 B、流出 E（即从 C->E 注入 Ic，从 B->E 注入 Ib）
      stampVCCS(A, n, el.nC, el.nE, el.nB, el.nE, res.dIc_dVbe);
      stampVCCS(A, n, el.nC, el.nE, el.nB, el.nC, res.dIc_dVbc);
      stampVCCS(A, n, el.nB, el.nE, el.nB, el.nE, res.dIb_dVbe);
      stampVCCS(A, n, el.nB, el.nE, el.nB, el.nC, res.dIb_dVbc);

      stampCurrent(b, el.nC, el.nE, icEq);
      stampCurrent(b, el.nB, el.nE, ibEq);
    } else if (el.type === 'SW') {
      const closed = Boolean(
        el.control({
          t,
          v: readNodeV,
        })
      );
      const Ron = el.Ron ?? 1e-3;
      const Roff = el.Roff ?? 1e9;
      const g = closed ? 1 / Ron : 1 / Roff;
      stampConductance(A, n, el.n0, el.n1, g);
    } else if (el.type === 'B') {
      const resolveIdx = (nodeName) => {
        const key = String(nodeName);
        if (key === '0' || key.toLowerCase() === 'gnd') return -1;
        const idx = nodeToIdx.get(key);
        if (idx === undefined) {
          throw new Error(`行为元件 ${el.name} 引用了未注册的节点 "${nodeName}"`);
        }
        return idx;
      };

      const addConductance = (n1, n2, g) => {
        stampConductance(A, n, resolveIdx(n1), resolveIdx(n2), g);
      };
      const addCurrentSource = (n1, n2, I) => {
        stampCurrent(b, resolveIdx(n1), resolveIdx(n2), I);
      };
      const bCtx = {
        t,
        dt,
        isDC,
        iteration,
        v: readNodeV,
        getV: readNodeV,
        voltage: readNodeV,
        addConductance,
        stampG: addConductance,
        addCurrentSource,
        stampI: addCurrentSource,
        addVCCS: (outP, outN, ctrlP, ctrlN, gm) => {
          stampVCCS(A, n, resolveIdx(outP), resolveIdx(outN), resolveIdx(ctrlP), resolveIdx(ctrlN), gm);
        },
        addVoltageSource: (nP, nN, V, branchOffset = 0) => {
          const iP = resolveIdx(nP);
          const iN = resolveIdx(nN);
          if (el.mnaBranchStart !== undefined && branchOffset < (el.branchCount || 0)) {
            stampVoltageSource(A, b, n, iP, iN, el.mnaBranchStart + branchOffset, V);
          } else {
            // 未预分配 MNA 支路时，使用高电导诺顿等效（内阻 1uΩ）
            const gStrong = 1e6;
            stampConductance(A, n, iP, iN, gStrong);
            stampCurrent(b, iN, iP, gStrong * V);
          }
        },
        onCommit: (fn) => {
          if (commitHooks && typeof fn === 'function') {
            commitHooks.push(fn);
          }
        },
      };
      el.stamp(bCtx);
    }
  }
}

/**
 * 仅组装线性右端向量 b（用于线性电路且步长不变时的 LU 缓存加速）
 */
function assembleLinearRHS(compiled, b, ctxOpts) {
  const { elements } = compiled;
  const { t, dt, method, sourceScale, capState, indState } = ctxOpts;

  b.fill(0);
  for (const el of elements) {
    if (el.type === 'V') {
      b[el.mnaBranch] += evalSource(el.value, t) * sourceScale;
    } else if (el.type === 'I') {
      stampCurrent(b, el.n0, el.n1, evalSource(el.value, t) * sourceScale);
    } else if (el.type === 'C') {
      const st = capState.get(el.name);
      if (method === 'trap') {
        const geq = (2 * el.value) / dt;
        const ieq = geq * st.vPrev + st.iPrev;
        stampCurrent(b, el.n1, el.n0, ieq);
      } else {
        const geq = el.value / dt;
        const ieq = geq * st.vPrev;
        stampCurrent(b, el.n1, el.n0, ieq);
      }
    } else if (el.type === 'L') {
      const st = indState.get(el.name);
      if (method === 'trap') {
        const req = (2 * el.value) / dt;
        b[el.mnaBranch] -= st.vPrev + req * st.iPrev;
      } else {
        const req = el.value / dt;
        b[el.mnaBranch] -= req * st.iPrev;
      }
    }
  }
}

/**
 * 牛顿-拉夫逊求解单步（DC 或瞬态单时间步）
 */
function solveNewton(compiled, buffers, xInit, nlState, ctxOpts, tolOpts) {
  const { size: n, hasNonlinear } = compiled;
  const { A, b, x, xPrev, piv } = buffers;
  const { maxIter = 100, reltol = 1e-4, abstol = 1e-9 } = tolOpts;

  x.set(xInit);

  const limit = hasNonlinear ? maxIter : 1;
  let iter = 0;
  for (; iter < limit; iter++) {
    xPrev.set(x);
    ctxOpts.iteration = iter;
    if (ctxOpts.commitHooks) ctxOpts.commitHooks.length = 0;

    assembleMNA(compiled, A, b, xPrev, nlState, ctxOpts);
    const fac = luFactorize(A, piv, n);
    if (!fac.ok) {
      return { ok: false, iterations: iter + 1, singularIndex: fac.singularIndex, error: formatSingularError(compiled, fac.singularIndex) };
    }
    luSolve(A, piv, b, x, n);

    // 检查 NaN / Infinity
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(x[i])) {
        return { ok: false, iterations: iter + 1, error: '求解结果出现 NaN/Infinity' };
      }
    }

    if (!hasNonlinear) {
      return { ok: true, iterations: 1 };
    }

    // 收敛判据
    let converged = true;
    for (let i = 0; i < n; i++) {
      const diff = Math.abs(x[i] - xPrev[i]);
      const tol = abstol + reltol * Math.max(Math.abs(x[i]), Math.abs(xPrev[i]));
      if (diff > tol) {
        converged = false;
        break;
      }
    }
    if (converged && iter >= 1) {
      return { ok: true, iterations: iter + 1 };
    }
  }

  return { ok: false, iterations: iter, error: `牛顿迭代在 ${limit} 步内未收敛` };
}

/**
 * 计算所有元件的电流（用于 DC 输出与瞬态 record）
 */
function computeElementCurrent(el, x, t, dt, isDC, method, capState, indState, gmin, readNodeV) {
  if (el.type === 'V' || el.type === 'L') {
    return x[el.mnaBranch];
  }
  if (el.type === 'R') {
    return (getV(x, el.n0) - getV(x, el.n1)) / el.value;
  }
  if (el.type === 'I') {
    return evalSource(el.value, t);
  }
  if (el.type === 'C') {
    if (isDC) return 0;
    const st = capState.get(el.name);
    const vNow = getV(x, el.n0) - getV(x, el.n1);
    if (method === 'trap') {
      return ((2 * el.value) / dt) * (vNow - st.vPrev) - st.iPrev;
    }
    return (el.value / dt) * (vNow - st.vPrev);
  }
  if (el.type === 'D') {
    const vd = getV(x, el.nInt) - getV(x, el.nCathode);
    return evalDiode(vd, el.model, gmin).id;
  }
  if (el.type === 'SW') {
    const closed = Boolean(el.control({ t, v: readNodeV }));
    const R = closed ? (el.Ron ?? 1e-3) : (el.Roff ?? 1e9);
    return (getV(x, el.n0) - getV(x, el.n1)) / R;
  }
  if (el.type === 'Q') {
    const vbe = getV(x, el.nB) - getV(x, el.nE);
    const vbc = getV(x, el.nB) - getV(x, el.nC);
    return evalBJT(vbe, vbc, el.model, gmin).ic;
  }
  return 0;
}

/**
 * 直流工作点仿真
 * @param {Circuit} circuit
 * @param {object} [opts]
 * @returns {{ ok: boolean, v: Object, i: Object, iterations: number, error?: string }}
 */
function simulateDC(circuit, opts = {}) {
  const compiled = circuit.compile();
  const { size: n, numNodes, idxToNode, internalNodes, elements } = compiled;

  if (n === 0) {
    return { ok: true, v: { '0': 0 }, i: {}, iterations: 0 };
  }

  const gmin = opts.gmin ?? DEFAULT_GMIN;
  const maxIter = opts.maxIter ?? 100;
  const reltol = opts.reltol ?? 1e-4;
  const abstol = opts.abstol ?? 1e-9;
  const t = opts.t ?? 0;
  const useIC = opts.useIC ?? false;

  const buffers = {
    A: new Float64Array(n * n),
    b: new Float64Array(n),
    x: new Float64Array(n),
    xPrev: new Float64Array(n),
    piv: new Int32Array(n),
  };

  const xInit = new Float64Array(n);
  const nlState = createNonlinearState(compiled);
  const tolOpts = { maxIter, reltol, abstol };

  // 1. 直接牛顿迭代
  let totalIters = 0;
  let res = solveNewton(
    compiled,
    buffers,
    xInit,
    nlState,
    { t, dt: 0, isDC: true, method: 'be', gmin, sourceScale: 1, useICForDC: useIC },
    tolOpts
  );
  totalIters += res.iterations;

  // 2. 不收敛后备策略 A：gmin 步进
  if (!res.ok && compiled.hasNonlinear && res.singularIndex === undefined) {
    const gminSteps = [1e-3, 1e-5, 1e-7, 1e-9, gmin];
    xInit.fill(0);
    let okGmin = true;
    for (const g of gminSteps) {
      res = solveNewton(
        compiled,
        buffers,
        xInit,
        nlState,
        { t, dt: 0, isDC: true, method: 'be', gmin: g, sourceScale: 1, useICForDC: useIC },
        tolOpts
      );
      totalIters += res.iterations;
      if (!res.ok) {
        okGmin = false;
        break;
      }
      xInit.set(buffers.x);
    }
    if (!okGmin) {
      res = { ok: false, error: res.error };
    }
  }

  // 3. 不收敛后备策略 B：源步进
  if (!res.ok && compiled.hasNonlinear && res.singularIndex === undefined) {
    const scaleSteps = [0.05, 0.1, 0.25, 0.5, 0.75, 1.0];
    xInit.fill(0);
    for (const s of scaleSteps) {
      res = solveNewton(
        compiled,
        buffers,
        xInit,
        nlState,
        { t, dt: 0, isDC: true, method: 'be', gmin, sourceScale: s, useICForDC: useIC },
        tolOpts
      );
      totalIters += res.iterations;
      if (!res.ok) break;
      xInit.set(buffers.x);
    }
  }

  if (!res.ok) {
    return { ok: false, v: {}, i: {}, iterations: totalIters, error: res.error };
  }

  const v = { '0': 0 };
  for (let i = 0; i < numNodes; i++) {
    const name = idxToNode[i];
    if (!internalNodes.has(name)) {
      v[name] = buffers.x[i];
    }
  }

  const readNodeV = (name) => {
    const key = String(name);
    if (key === '0' || key.toLowerCase() === 'gnd') return 0;
    const idx = compiled.nodeToIdx.get(key);
    return idx === undefined ? 0 : buffers.x[idx];
  };

  const iMap = {};
  for (const el of elements) {
    iMap[el.name] = computeElementCurrent(el, buffers.x, t, 0, true, 'be', null, null, gmin, readNodeV);
    if (el.type === 'Q') {
      const vbe = getV(buffers.x, el.nB) - getV(buffers.x, el.nE);
      const vbc = getV(buffers.x, el.nB) - getV(buffers.x, el.nC);
      const qRes = evalBJT(vbe, vbc, el.model, gmin);
      iMap[`${el.name}.c`] = qRes.ic;
      iMap[`${el.name}.b`] = qRes.ib;
      iMap[`${el.name}.e`] = qRes.ie;
    }
  }

  return { ok: true, v, i: iMap, iterations: totalIters, _rawX: buffers.x, _compiled: compiled };
}

/**
 * 瞬态仿真
 * @param {Circuit} circuit
 * @param {object} opts - { tStop, tStep, maxStep, minStep, method: 'trap'|'be', record, adaptive, reltol, abstol }
 * @returns {{ ok: boolean, t: Float64Array, signals: Object<string, Float64Array>, stats: { steps: number, rejected: number }, error?: string }}
 */
function simulateTransient(circuit, opts = {}) {
  const tStop = opts.tStop;
  if (!(tStop > 0)) {
    return { ok: false, t: new Float64Array(0), signals: {}, stats: { steps: 0, rejected: 0 }, error: 'tStop 必须大于 0' };
  }

  const baseStep = opts.tStep ?? tStop / 200;
  const maxStep = opts.maxStep ?? baseStep;
  const minStep = opts.minStep ?? Math.min(baseStep * 1e-6, 1e-12);
  const method = (opts.method || 'trap').toLowerCase() === 'be' ? 'be' : 'trap';
  const adaptive = opts.adaptive ?? true;
  const gmin = opts.gmin ?? DEFAULT_GMIN;
  const reltol = opts.reltol ?? 1e-3;
  const abstol = opts.abstol ?? 1e-6;
  const maxSteps = opts.maxSteps ?? 500000;
  const useIC = opts.useIC ?? true;

  // 1. 计算 t = 0 初始工作点
  const dc = simulateDC(circuit, { t: 0, useIC, gmin });
  if (!dc.ok) {
    return { ok: false, t: new Float64Array(0), signals: {}, stats: { steps: 0, rejected: 0 }, error: `初始工作点求解失败: ${dc.error}` };
  }

  const compiled = dc._compiled;
  const { size: n, numNodes, idxToNode, internalNodes, nodeToIdx, elements, hasNonlinear, hasDynamic } = compiled;

  // 初始化电容/电感状态
  const capState = new Map();
  const indState = new Map();
  for (const el of elements) {
    if (el.type === 'C') {
      const v0 = useIC && typeof el.ic === 'number' ? el.ic : getV(dc._rawX, el.n0) - getV(dc._rawX, el.n1);
      capState.set(el.name, { vPrev: v0, iPrev: 0 });
    } else if (el.type === 'L') {
      const i0 = useIC && typeof el.ic === 'number' ? el.ic : dc._rawX[el.mnaBranch];
      indState.set(el.name, { vPrev: 0, iPrev: i0 });
    }
  }

  // 解析 record 列表
  const elemByName = new Map();
  for (const el of elements) elemByName.set(el.name, el);

  let recordList = opts.record;
  if (!Array.isArray(recordList) || recordList.length === 0) {
    recordList = idxToNode.filter((name) => !internalNodes.has(name));
  }

  const recorders = recordList.map((sig) => {
    const raw = String(sig);
    if (raw.startsWith('V(') && raw.endsWith(')')) {
      const node = raw.slice(2, -1);
      return { key: raw, kind: 'v', idx: node === '0' ? -1 : nodeToIdx.get(node) };
    }
    if (raw.startsWith('I(') && raw.endsWith(')')) {
      const elName = raw.slice(2, -1);
      return { key: raw, kind: 'i', el: elemByName.get(elName) };
    }
    if (raw === '0' || nodeToIdx.has(raw)) {
      return { key: raw, kind: 'v', idx: raw === '0' ? -1 : nodeToIdx.get(raw) };
    }
    if (elemByName.has(raw)) {
      return { key: raw, kind: 'i', el: elemByName.get(raw) };
    }
    return { key: raw, kind: 'zero' };
  });

  // 收集断点（pulse 边沿、pwl 顶点）
  const breakpoints = collectBreakpoints(elements, 0, tStop);
  let bpIdx = 0;

  // 缓冲区
  const buffers = {
    A: new Float64Array(n * n),
    b: new Float64Array(n),
    x: new Float64Array(n),
    xPrev: new Float64Array(n),
    piv: new Int32Array(n),
  };
  const xAccepted = new Float64Array(dc._rawX);
  const xPrevAccepted = new Float64Array(dc._rawX);
  let prevDt = 0;

  // 线性电路 LU 缓存
  const linearCache = {
    valid: false,
    dt: -1,
    method: '',
    LU: hasNonlinear ? null : new Float64Array(n * n),
    piv: hasNonlinear ? null : new Int32Array(n),
  };

  const nlState = createNonlinearState(compiled);
  const commitHooks = [];

  const readNodeVFrom = (vec) => (name) => {
    const key = String(name);
    if (key === '0' || key.toLowerCase() === 'gnd') return 0;
    const idx = nodeToIdx.get(key);
    return idx === undefined ? 0 : vec[idx];
  };

  // 动态数组收集轨迹
  const tOut = [0];
  const sigOut = {};
  for (const r of recorders) {
    sigOut[r.key] = [];
  }

  const pushSample = (tNow, vec, dtUsed, stepMethod, isInit) => {
    const reader = readNodeVFrom(vec);
    for (const r of recorders) {
      if (r.kind === 'v') {
        sigOut[r.key].push(r.idx === undefined || r.idx === -1 ? 0 : vec[r.idx]);
      } else if (r.kind === 'i' && r.el) {
        sigOut[r.key].push(computeElementCurrent(r.el, vec, tNow, dtUsed, isInit, stepMethod, capState, indState, gmin, reader));
      } else {
        sigOut[r.key].push(0);
      }
    }
  };

  // 记录 t = 0
  pushSample(0, xAccepted, 0, 'be', true);

  let t = 0;
  let h = Math.min(baseStep, maxStep, tStop);
  let steps = 0;
  let rejected = 0;
  let forceBE = true; // t=0 后第一步和断点后第一步使用 BE，避免梯形法振铃

  while (t < tStop - 1e-15) {
    if (steps >= maxSteps) {
      return {
        ok: false,
        t: Float64Array.from(tOut),
        signals: Object.fromEntries(Object.entries(sigOut).map(([k, arr]) => [k, Float64Array.from(arr)])),
        stats: { steps, rejected },
        error: `超过最大步数限制 (${maxSteps})`,
      };
    }

    // 推进断点索引
    while (bpIdx < breakpoints.length && breakpoints[bpIdx] <= t + 1e-15) {
      bpIdx++;
    }

    let stepH = Math.min(h, maxStep, tStop - t);
    let hitBreakpoint = false;
    if (bpIdx < breakpoints.length && t + stepH >= breakpoints[bpIdx] - 1e-15) {
      stepH = breakpoints[bpIdx] - t;
      hitBreakpoint = true;
    }
    if (stepH < 1e-15) {
      t = hitBreakpoint ? breakpoints[bpIdx] : tStop;
      continue;
    }

    const tNext = t + stepH;
    const stepMethod = forceBE ? 'be' : method;
    let solveOk = false;
    let solveErr = '';

    commitHooks.length = 0;

    if (!hasNonlinear) {
      // 线性电路快速路径：若 dt 与 method 未变，直接复用 LU 分解
      if (linearCache.valid && linearCache.dt === stepH && linearCache.method === stepMethod) {
        assembleLinearRHS(compiled, buffers.b, {
          t: tNext,
          dt: stepH,
          method: stepMethod,
          sourceScale: 1,
          capState,
          indState,
        });
        luSolve(linearCache.LU, linearCache.piv, buffers.b, buffers.x, n);
        solveOk = true;
      } else {
        assembleMNA(compiled, buffers.A, buffers.b, xAccepted, nlState, {
          t: tNext,
          dt: stepH,
          isDC: false,
          method: stepMethod,
          gmin,
          sourceScale: 1,
          capState,
          indState,
          useICForDC: false,
          iteration: 0,
        });
        const fac = luFactorize(buffers.A, buffers.piv, n);
        if (!fac.ok) {
          solveOk = false;
          solveErr = formatSingularError(compiled, fac.singularIndex);
        } else {
          luSolve(buffers.A, buffers.piv, buffers.b, buffers.x, n);
          linearCache.LU.set(buffers.A);
          linearCache.piv.set(buffers.piv);
          linearCache.dt = stepH;
          linearCache.method = stepMethod;
          linearCache.valid = true;
          solveOk = true;
        }
      }
    } else {
      const res = solveNewton(
        compiled,
        buffers,
        xAccepted,
        nlState,
        {
          t: tNext,
          dt: stepH,
          isDC: false,
          method: stepMethod,
          gmin,
          sourceScale: 1,
          capState,
          indState,
          useICForDC: false,
          commitHooks,
        },
        { maxIter: 50, reltol, abstol }
      );
      solveOk = res.ok;
      solveErr = res.error || '';
    }

    // 1. 牛顿不收敛 -> 步长减半重试
    if (!solveOk) {
      rejected++;
      h = stepH * 0.5;
      if (h < minStep) {
        return {
          ok: false,
          t: Float64Array.from(tOut),
          signals: Object.fromEntries(Object.entries(sigOut).map(([k, arr]) => [k, Float64Array.from(arr)])),
          stats: { steps, rejected },
          error: `在 t=${t.toExponential(3)}s 处步长降至最小仍失败: ${solveErr}`,
        };
      }
      continue;
    }

    // 2. 局部截断误差 (LTE) 估计（仅当 adaptive 且有动态元件且已有前一步时）
    let nextH = h;
    if (adaptive && hasDynamic && prevDt > 0 && !hitBreakpoint) {
      // 利用线性外推预测值与实际解的偏差作为二阶曲率/LTE 指标
      let maxErrRatio = 0;
      const ratio = stepH / prevDt;
      for (let i = 0; i < numNodes; i++) {
        const vPred = xAccepted[i] + ratio * (xAccepted[i] - xPrevAccepted[i]);
        const lte = Math.abs(buffers.x[i] - vPred) * (stepMethod === 'trap' ? 1 / 6 : 0.5);
        const tol = abstol + reltol * Math.max(Math.abs(buffers.x[i]), Math.abs(xAccepted[i]), 1e-3);
        const errRatio = lte / tol;
        if (errRatio > maxErrRatio) maxErrRatio = errRatio;
      }

      if (maxErrRatio > 4.0 && stepH > minStep * 2) {
        // 误差过大，拒绝当前步并缩小步长
        rejected++;
        h = Math.max(minStep, stepH * Math.max(0.25, 0.8 / Math.sqrt(maxErrRatio)));
        continue;
      }
      if (maxErrRatio < 0.25) {
        nextH = Math.min(maxStep, stepH * 1.5);
      } else if (maxErrRatio > 1.0) {
        nextH = Math.max(minStep, stepH * 0.8);
      } else {
        nextH = stepH;
      }
    }

    // 3. 接受当前步：更新动态元件状态与行为元件提交
    for (const el of elements) {
      if (el.type === 'C') {
        const st = capState.get(el.name);
        const vNow = getV(buffers.x, el.n0) - getV(buffers.x, el.n1);
        const iNow =
          stepMethod === 'trap'
            ? ((2 * el.value) / stepH) * (vNow - st.vPrev) - st.iPrev
            : (el.value / stepH) * (vNow - st.vPrev);
        st.vPrev = vNow;
        st.iPrev = iNow;
      } else if (el.type === 'L') {
        const st = indState.get(el.name);
        const vNow = getV(buffers.x, el.n0) - getV(buffers.x, el.n1);
        const iNow = buffers.x[el.mnaBranch];
        st.vPrev = vNow;
        st.iPrev = iNow;
      }
    }

    // 调用行为元件状态提交回调
    if (commitHooks.length > 0) {
      for (const fn of commitHooks) fn();
    }
    const reader = readNodeVFrom(buffers.x);
    for (const el of elements) {
      if (el.type === 'B' && typeof el.commit === 'function') {
        el.commit({ t: tNext, dt: stepH, v: reader });
      }
    }

    xPrevAccepted.set(xAccepted);
    xAccepted.set(buffers.x);
    prevDt = stepH;
    t = tNext;
    steps++;
    forceBE = hitBreakpoint;
    if (!hitBreakpoint) {
      h = nextH;
    }

    tOut.push(t);
    pushSample(t, xAccepted, stepH, stepMethod, false);
  }

  const signals = {};
  for (const r of recorders) {
    signals[r.key] = Float64Array.from(sigOut[r.key]);
  }

  return {
    ok: true,
    t: Float64Array.from(tOut),
    signals,
    stats: { steps, rejected },
  };
}

module.exports = {
  simulateDC,
  simulateTransient,
};
