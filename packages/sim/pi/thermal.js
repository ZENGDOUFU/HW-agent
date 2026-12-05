'use strict';

const MM2_TO_MIL2 = 1550.0031;
const UM_PER_OZ = 35;

/**
 * 基于 IPC-2221 经验公式估算单条走线温升（°C）
 * I = k * (ΔT)^0.44 * (A_mil2)^0.725
 * 外层 k = 0.048，内层 k = 0.024
 */
function estimateTraceTempRiseC({
  currentA,
  widthMm,
  copperOz = 1,
  copperThicknessUm = null,
  isInternal = false,
}) {
  if (!Number.isFinite(currentA) || currentA <= 0) return 0;
  const tUm = copperThicknessUm || copperOz * UM_PER_OZ;
  const areaMm2 = Math.max(widthMm || 0.25, 0.05) * (tUm * 1e-3);
  const areaMil2 = areaMm2 * MM2_TO_MIL2;
  const k = isInternal ? 0.024 : 0.048;
  const denom = k * Math.pow(areaMil2, 0.725);
  if (denom <= 0) return 0;
  return Math.pow(currentA / denom, 1 / 0.44);
}

/**
 * 对 solveDcIrDrop 的求解结果进行温升近似估计（基于 IPC-2152 / IPC-2221 近似）
 */
function estimateTemperatureRise(result, options = {}) {
  const {
    copperOz = 1,
    copperThicknessUm = null,
    ambientC = 25,
    traceWidthMm = null,
    isInternal = false,
  } = options;

  const tUm = copperThicknessUm || copperOz * UM_PER_OZ;
  const tMm = tUm * 1e-3;
  const perNet = {};

  if (!result || !result.perNet) {
    return {
      approximate: true,
      note: '近似（基于 IPC-2221/IPC-2152 经验公式，实际温升受铺铜散热与风道影响）',
      perNet,
    };
  }

  for (const [net, info] of Object.entries(result.perNet)) {
    const totalCurrentA = (info.loads || []).reduce((acc, l) => acc + Math.abs(l.currentA || 0), 0);
    const maxJ = info.maxCurrentDensityAmm2 || 0;
    const gridMm = info.stats?.gridMm || 0.25;

    // 若未显式指定走线宽度，则按热点最大电流密度反推等效窄走线宽度，保守估计热点温升
    let effWidthMm = traceWidthMm;
    if (!effWidthMm) {
      if (maxJ > 0 && totalCurrentA > 0) {
        effWidthMm = Math.max(gridMm, totalCurrentA / (maxJ * tMm));
      } else {
        effWidthMm = 0.5;
      }
    }

    const deltaTC = estimateTraceTempRiseC({
      currentA: totalCurrentA,
      widthMm: effWidthMm,
      copperOz,
      copperThicknessUm: tUm,
      isInternal,
    });

    perNet[net] = {
      approximate: true,
      method: 'IPC-2221 近似（偏保守，未计入大面积铺铜散热）',
      totalCurrentA: +totalCurrentA.toFixed(4),
      effectiveWidthMm: +effWidthMm.toFixed(3),
      copperThicknessUm: tUm,
      deltaTC: +deltaTC.toFixed(2),
      estimatedTempC: +(ambientC + deltaTC).toFixed(2),
      ambientC,
    };
  }

  return {
    approximate: true,
    note: '近似（基于 IPC-2221/IPC-2152 经验公式，实际温升受铺铜散热与风道影响）',
    perNet,
  };
}

module.exports = {
  estimateTraceTempRiseC,
  estimateTemperatureRise,
};
