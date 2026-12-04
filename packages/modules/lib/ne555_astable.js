'use strict';

/**
 * NE555 无稳态多谐振荡器模块（复用 cases/t1-555-blink.ir.json 已真机跑通接法）
 *
 * 频率与占空比计算公式（TI NE555 数据手册 Astable Operation）：
 *   f = 1 / (ln(2) * (RA + 2 * RB) * C) ≈ 1.4427 / ((RA + 2 * RB) * C)
 *   D = (RA + RB) / (RA + 2 * RB)   （理论范围 0.5 < D < 1.0）
 *
 * 参数化选值算法：
 *   在已本机实测确认存在的 E 系列电阻/电容库中枚举 (RA, RB, C) 组合，
 *   以对数频率误差 + 占空比误差最小化选出最接近目标 (freqHz, duty) 的标准件。
 *
 * 实测引脚定义（JLCEDA Pro 4.1.123）：
 * - C90760（TI LMC555CMX/NOPB SOIC-8，CMOS 低压版，1.5V~15V，默认）：
 *   1=GND, 2=TRIG, 3=OUT, 4=RESET, 5=CONT, 6=THRES, 7=DISCH, 8=VCC
 * - C46749（TI NE555P DIP-8，双极型，4.5V~15V，cases/t1-555-blink.ir.json 已验证）：
 *   1=GND, 2=TRIG, 3=OUT, 4=RESET, 5=CONT, 6=THRES, 7=DISCH, 8=VCC
 */
const VARIANT_MAP = {
  cmos: { lcsc: 'C90760', value: 'LMC555', voltageMin: 1.5, voltageMax: 15.0 },
  bipolar: { lcsc: 'C46749', value: 'NE555P', voltageMin: 4.5, voltageMax: 15.0 },
};
const RESISTOR_SERIES = [
  { ohm: 1000, lcsc: 'C21190', value: '1k' },
  { ohm: 2000, lcsc: 'C22975', value: '2k' },
  { ohm: 3300, lcsc: 'C22978', value: '3.3k' },
  { ohm: 4700, lcsc: 'C23162', value: '4.7k' },
  { ohm: 10000, lcsc: 'C25804', value: '10k' },
  { ohm: 22000, lcsc: 'C31850', value: '22k' },
  { ohm: 47000, lcsc: 'C25819', value: '47k' },
  { ohm: 100000, lcsc: 'C25803', value: '100k' },
  { ohm: 470000, lcsc: 'C23178', value: '470k' },
];

const CAP_SERIES = [
  { farad: 1e-6, lcsc: 'C15849', value: '1uF' },
  { farad: 10e-6, lcsc: 'C19702', value: '10uF' },
  { farad: 22e-6, lcsc: 'C59461', value: '22uF' },
  { farad: 47e-6, lcsc: 'C16780', value: '47uF' },
];

const DEVIATION_WARN_THRESHOLD = 0.1; // 频率或占空比相对偏差超过 ±10% 报警告

function selectTimingComponents(targetFreqHz, targetDuty) {
  const fTarget = Math.max(0.05, Number(targetFreqHz) || 0.5);
  // 555 标准无稳态拓扑受 D = (RA + RB) / (RA + 2*RB) 限制，理论占空比恒大于 0.5
  const dTarget = Math.min(0.95, Math.max(0.51, Number(targetDuty) || 0.55));

  let best = null;
  let bestScore = Infinity;

  for (const c of CAP_SERIES) {
    for (const ra of RESISTOR_SERIES) {
      for (const rb of RESISTOR_SERIES) {
        const f = 1 / (Math.LN2 * (ra.ohm + 2 * rb.ohm) * c.farad);
        const d = (ra.ohm + rb.ohm) / (ra.ohm + 2 * rb.ohm);
        const freqRelErr = Math.abs(f - fTarget) / fTarget;
        const dutyRelErr = Math.abs(d - dTarget) / dTarget;
        // 均衡最小化最大相对误差与平均相对误差，避免为保频率而牺牲占空比
        const score = Math.max(freqRelErr, dutyRelErr) + 0.5 * (freqRelErr + dutyRelErr);
        if (score < bestScore) {
          bestScore = score;
          best = {
            ra,
            rb,
            c,
            targetFreqHz: fTarget,
            targetDuty: dTarget,
            actualFreqHz: f,
            actualDuty: d,
            freqRelErr,
            dutyRelErr,
          };
        }
      }
    }
  }
  return best;
}

function getTimingWarnings(params, instLabel = 'ne555_astable') {
  const picked = selectTimingComponents(params?.freqHz, params?.duty);
  const warnings = [];
  if (picked.freqRelErr > DEVIATION_WARN_THRESHOLD) {
    warnings.push(
      `模块 ${instLabel}（ne555_astable）实际频率 ${picked.actualFreqHz.toFixed(3)}Hz 与目标 ${picked.targetFreqHz}Hz 偏差 ${(picked.freqRelErr * 100).toFixed(1)}%（超过 ±10%；选值 RA=${picked.ra.value}, RB=${picked.rb.value}, C=${picked.c.value}）`
    );
  }
  if (picked.dutyRelErr > DEVIATION_WARN_THRESHOLD) {
    warnings.push(
      `模块 ${instLabel}（ne555_astable）实际占空比 ${(picked.actualDuty * 100).toFixed(1)}% 与目标 ${(picked.targetDuty * 100).toFixed(1)}% 偏差 ${(picked.dutyRelErr * 100).toFixed(1)}%（超过 ±10%；选值 RA=${picked.ra.value}, RB=${picked.rb.value}, C=${picked.c.value}）`
    );
  }
  return warnings;
}

module.exports = {
  id: 'ne555_astable',
  title: '555 无稳态振荡器',
  desc: '基于 555 定时器的无稳态方波振荡器，默认采用低压 CMOS 版 TI LMC555（1.5V~15V，适配单节锂电），可选双极型 NE555P（≥4.5V）；支持按 freqHz 与 duty 自动匹配标准 E 系列定时阻容。',
  source:
    'TI LMC555 Datasheet (SNAS558M, https://www.ti.com/cn/lit/gpn/lmc555, 1.5V~15V CMOS 555 Astable Operation) & TI NE555 Datasheet Section 9.2.2 (https://www.ti.com/lit/ds/symlink/ne555.pdf, 4.5V~15V) & 本仓库已真机验证案例 cases/t1-555-blink.ir.json。',
  params: {
    variant: {
      type: 'string',
      default: 'cmos',
      enum: ['cmos', 'bipolar'],
      desc: '555 芯片工艺变体：cmos（TI LMC555CMX/NOPB，C90760，1.5~15V，默认，适用于锂电/低压）或 bipolar（TI NE555P，C46749，4.5~15V）',
    },
    freqHz: {
      type: 'number',
      default: 0.5,
      min: 0.05,
      max: 1000,
      desc: '目标振荡频率（Hz），呼吸灯建议 0.3~1.0 Hz',
    },
    duty: {
      type: 'number',
      default: 0.55,
      min: 0.51,
      max: 0.95,
      desc: '目标占空比（0.51~0.95），呼吸灯建议接近 0.55',
    },
  },
  ports: [
    { name: 'VCC', kind: 'power_in', voltageMin: 1.5, voltageMax: 15.0 },
    { name: 'OUT', kind: 'signal_out' },
    { name: 'GND', kind: 'ground' },
  ],
  build(params, alloc) {
    const variantKey = params.variant === 'bipolar' ? 'bipolar' : 'cmos';
    const chip = VARIANT_MAP[variantKey];
    const picked = selectTimingComponents(params.freqHz, params.duty);

    const u = alloc.ref('U');
    const rA = alloc.ref('R');
    const rB = alloc.ref('R');
    const cT = alloc.ref('C');
    const cCtrl = alloc.ref('C');
    const cDec = alloc.ref('C');

    return {
      components: [
        { ref: u, lcsc: chip.lcsc, value: chip.value },
        { ref: rA, lcsc: picked.ra.lcsc, value: picked.ra.value },
        { ref: rB, lcsc: picked.rb.lcsc, value: picked.rb.value },
        { ref: cT, lcsc: picked.c.lcsc, value: picked.c.value },
        { ref: cCtrl, lcsc: 'C14663', value: '100nF' },
        { ref: cDec, lcsc: 'C14663', value: '100nF' },
      ],
      nets: [
        { name: 'DISCH', pins: [`${u}.7`, `${rA}.2`, `${rB}.1`] },
        { name: 'TRIG_THRES', pins: [`${u}.2`, `${u}.6`, `${rB}.2`, `${cT}.1`] },
        { name: 'CONT_V', pins: [`${u}.5`, `${cCtrl}.1`] },
      ],
      ports: {
        VCC: [`${u}.8`, `${u}.4`, `${rA}.1`, `${cDec}.1`],
        OUT: [`${u}.3`],
        GND: [`${u}.1`, `${cT}.2`, `${cCtrl}.2`, `${cDec}.2`],
      },
      noConnect: [],
      rules: ['ic_decoupling_cap'],
      meta: {
        targetFreqHz: picked.targetFreqHz,
        targetDuty: picked.targetDuty,
        actualFreqHz: Number(picked.actualFreqHz.toFixed(4)),
        actualDuty: Number(picked.actualDuty.toFixed(4)),
        freqErrorPct: Number((picked.freqRelErr * 100).toFixed(2)),
        dutyErrorPct: Number((picked.dutyRelErr * 100).toFixed(2)),
        ra: picked.ra.value,
        rb: picked.rb.value,
        c: picked.c.value,
      },
    };
  },
  selectTimingComponents,
  getWarnings: getTimingWarnings,
};
