'use strict';

/**
 * 稠密线性代数求解器（带部分主元的 LU 分解）
 * 适用于节点数 <= 300 的电路 MNA 矩阵求解。
 * 采用扁平 Float64Array 存储，支持缓冲区复用以减少 GC 开销。
 */

const PIVOT_EPS = 1e-18;

/**
 * 对 n x n 扁平矩阵 A 执行原地带部分主元的 LU 分解。
 * @param {Float64Array} A - 长度为 n*n 的行主序矩阵（原地被覆写为 L/U）
 * @param {Int32Array} piv - 长度为 n 的主元行置换索引
 * @param {number} n - 矩阵维度
 * @returns {{ ok: boolean, singularIndex: number }}
 */
function luFactorize(A, piv, n) {
  for (let i = 0; i < n; i++) {
    piv[i] = i;
  }

  for (let k = 0; k < n; k++) {
    // 1. 在第 k 列的 [k..n-1] 行中寻找绝对值最大的主元
    let maxRow = k;
    let maxVal = Math.abs(A[k * n + k]);
    for (let i = k + 1; i < n; i++) {
      const val = Math.abs(A[i * n + k]);
      if (val > maxVal) {
        maxVal = val;
        maxRow = i;
      }
    }

    if (maxVal < PIVOT_EPS || !Number.isFinite(maxVal)) {
      return { ok: false, singularIndex: k };
    }

    // 2. 交换行 k 与 maxRow
    if (maxRow !== k) {
      const tmpP = piv[k];
      piv[k] = piv[maxRow];
      piv[maxRow] = tmpP;

      const rowK = k * n;
      const rowM = maxRow * n;
      for (let j = 0; j < n; j++) {
        const tmp = A[rowK + j];
        A[rowK + j] = A[rowM + j];
        A[rowM + j] = tmp;
      }
    }

    // 3. 高斯消元
    const rowK = k * n;
    const invPivot = 1.0 / A[rowK + k];
    for (let i = k + 1; i < n; i++) {
      const rowI = i * n;
      const factor = A[rowI + k] * invPivot;
      A[rowI + k] = factor;
      if (factor !== 0) {
        for (let j = k + 1; j < n; j++) {
          A[rowI + j] -= factor * A[rowK + j];
        }
      }
    }
  }

  return { ok: true, singularIndex: -1 };
}

/**
 * 利用 luFactorize 的结果求解 Ax = b。
 * @param {Float64Array} LU - luFactorize 产生的原地 LU 矩阵
 * @param {Int32Array} piv - 主元置换数组
 * @param {Float64Array} b - 右端向量（长度 n，不被修改）
 * @param {Float64Array} x - 解向量输出缓冲区（长度 n）
 * @param {number} n - 维度
 */
function luSolve(LU, piv, b, x, n) {
  // 前代：Ly = Pb
  for (let i = 0; i < n; i++) {
    let sum = b[piv[i]];
    const rowI = i * n;
    for (let j = 0; j < i; j++) {
      sum -= LU[rowI + j] * x[j];
    }
    x[i] = sum;
  }

  // 回代：Ux = y
  for (let i = n - 1; i >= 0; i--) {
    let sum = x[i];
    const rowI = i * n;
    for (let j = i + 1; j < n; j++) {
      sum -= LU[rowI + j] * x[j];
    }
    x[i] = sum / LU[rowI + i];
  }
}

/**
 * 一步求解 Ax = b（会原地修改 A）
 */
function solveDense(A, b, x, piv, n) {
  const res = luFactorize(A, piv, n);
  if (!res.ok) return res;
  luSolve(A, piv, b, x, n);
  return res;
}

module.exports = {
  PIVOT_EPS,
  luFactorize,
  luSolve,
  solveDense,
};
