'use strict';

/**
 * 非线性半导体器件与开关模型（基于公开教材公式自研实现）
 * - 结电压对数限幅（pnjlim 思路）
 * - 二极管 Shockley 方程（支持齐纳击穿 Vz）
 * - BJT Ebers-Moll 传输型模型（NPN / PNP）
 */

const VT = 0.02585199; // 300K 热电压 kT/q (V)
const EXP_MAX = 40;    // 防止 exp 溢出的线性外推阈值

/**
 * 安全的指数函数：超过 EXP_MAX 后按一阶泰勒展开线性外推，保持 C1 连续
 * @param {number} x
 * @returns {{ val: number, deriv: number }}
 */
function safeExp(x) {
  if (x <= EXP_MAX) {
    const e = Math.exp(x);
    return { val: e, deriv: e };
  }
  const eMax = Math.exp(EXP_MAX);
  return {
    val: eMax * (1 + (x - EXP_MAX)),
    deriv: eMax,
  };
}

/**
 * PN 结电压限幅（基于经典对数阻尼思想，防止牛顿迭代中指数爆炸）
 * @param {number} vnew - 本次迭代候选结电压
 * @param {number} vold - 上次迭代结电压
 * @param {number} vt - 有效热电压 n * VT
 * @param {number} vcrit - 临界电压 vt * ln(vt / (sqrt(2) * Is))
 * @returns {number} 限幅后的结电压
 */
function pnjlim(vnew, vold, vt, vcrit) {
  if (vnew > vcrit && Math.abs(vnew - vold) > 2 * vt) {
    if (vold > 0) {
      const arg = 1 + (vnew - vold) / vt;
      if (arg > 0) {
        return vold + vt * Math.log(arg);
      }
      return vcrit;
    }
    return vt * Math.log(vnew / vt);
  }
  return vnew;
}

/**
 * 计算二极管 Shockley 电流与微分电导
 * @param {number} vd - 结电压 Va - Vk
 * @param {object} model - { Is, n, Vz, Iz, Rz }
 * @param {number} gmin - 最小并联电导
 * @returns {{ id: number, gd: number }}
 */
function evalDiode(vd, model, gmin) {
  const Is = model.Is ?? 1e-14;
  const n = model.n ?? 1.0;
  const nVt = n * VT;

  const { val: expVal, deriv: expDeriv } = safeExp(vd / nVt);
  let id = Is * (expVal - 1) + gmin * vd;
  let gd = (Is / nVt) * expDeriv + gmin;

  // 可选齐纳反向击穿模型
  if (typeof model.Vz === 'number' && model.Vz > 0) {
    const vz = model.Vz;
    const vr = -vd; // 反向电压
    if (vr > vz - 10 * VT) {
      const iz = model.Iz ?? 1e-3;
      const rz = model.Rz ?? 10;
      const nVz = Math.max(0.02, rz * iz);
      const { val: ez, deriv: ezDeriv } = safeExp((vr - vz) / nVz);
      id -= iz * ez;
      gd += (iz / nVz) * ezDeriv;
    }
  }

  return { id, gd };
}

/**
 * 计算 BJT Ebers-Moll 传输型模型电流与小信号电导
 * 端口：C (collector), B (base), E (emitter)
 * @param {number} vbeRaw - Vb - Ve（NPN）；PNP 会在内部取反
 * @param {number} vbcRaw - Vb - Vc（NPN）；PNP 会在内部取反
 * @param {object} model - { polarity: 'npn'|'pnp', Is, Bf, Br, nf, nr }
 * @param {number} gmin
 * @returns {{ ic: number, ib: number, ie: number, gbe: number, gbc: number, gmf: number, gmr: number, sign: number }}
 */
function evalBJT(vbeRaw, vbcRaw, model, gmin) {
  const sign = (model.polarity || 'npn').toLowerCase() === 'pnp' ? -1 : 1;
  const Is = model.Is ?? 1e-14;
  const Bf = model.Bf ?? 100;
  const Br = model.Br ?? 1;
  const nf = model.nf ?? 1.0;
  const nr = model.nr ?? 1.0;

  const vbe = sign * vbeRaw;
  const vbc = sign * vbcRaw;

  const nfVt = nf * VT;
  const nrVt = nr * VT;

  const ef = safeExp(vbe / nfVt);
  const er = safeExp(vbc / nrVt);

  const If = Is * (ef.val - 1);
  const Ir = Is * (er.val - 1);
  const dIf = (Is / nfVt) * ef.deriv;
  const dIr = (Is / nrVt) * er.deriv;

  // 标准 Ebers-Moll 传输方程（对 NPN 方向：流入 C、流入 B、流出 E）
  const icNpn = If - Ir - Ir / Br + gmin * (vbe - vbc);
  const ibNpn = If / Bf + Ir / Br + gmin * vbe + gmin * vbc;
  const ieNpn = -(icNpn + ibNpn);

  // 偏导数（对 vbe 和 vbc）
  // dIc/dvbe = dIf + gmin
  // dIc/dvbc = -dIr * (1 + 1/Br) - gmin
  // dIb/dvbe = dIf / Bf + gmin
  // dIb/dvbc = dIr / Br + gmin
  return {
    ic: sign * icNpn,
    ib: sign * ibNpn,
    ie: sign * ieNpn,
    dIc_dVbe: dIf + gmin,
    dIc_dVbc: -dIr * (1 + 1 / Br) - gmin,
    dIb_dVbe: dIf / Bf + gmin,
    dIb_dVbc: dIr / Br + gmin,
    sign,
  };
}

module.exports = {
  VT,
  pnjlim,
  evalDiode,
  evalBJT,
};
