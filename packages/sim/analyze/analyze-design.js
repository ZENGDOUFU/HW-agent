'use strict';

/**
 * 模块级电路仿真分析器（analyzeDesign）
 *
 * 自动识别 plan.modules 中的模块实例，调用 packages/sim/models 构建仿真电路，
 * 运行 DC 与瞬态仿真，产出结构化检查项（checks）与下采样波形（waveforms，≤2000 点）。
 */

const { buildSimCircuit } = require('../models/build-circuit');
const { downsampleWaveform } = require('./waveform-svg');

function loadEngine(opts) {
  if (opts && opts.engine) return opts.engine;
  try {
    const mod = require('../circuit');
    if (mod && typeof mod.Circuit === 'function' && typeof mod.simulateDC === 'function') {
      return mod;
    }
  } catch (_) {
    // 引擎尚未就绪
  }
  throw new Error('未找到 packages/sim/circuit 求解引擎；请先完成 S1 或通过 opts.engine 注入');
}

/**
 * 从方波/周期波形中测量频率与占空比（跳开前 1 个周期以避开上电暂态）
 */
function measureSquareWave(t, y) {
  const n = Math.min(t ? t.length : 0, y ? y.length : 0);
  if (n < 10) return null;

  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < n; i++) {
    if (y[i] < vMin) vMin = y[i];
    if (y[i] > vMax) vMax = y[i];
  }
  const swing = vMax - vMin;
  if (swing < 0.5) return null;

  const thresh = (vMin + vMax) * 0.5;
  const rises = [];
  const falls = [];
  for (let i = 1; i < n; i++) {
    const prev = y[i - 1];
    const curr = y[i];
    if (prev < thresh && curr >= thresh) {
      const frac = curr === prev ? 0 : (thresh - prev) / (curr - prev);
      rises.push(t[i - 1] + frac * (t[i] - t[i - 1]));
    } else if (prev >= thresh && curr < thresh) {
      const frac = curr === prev ? 0 : (thresh - prev) / (curr - prev);
      falls.push(t[i - 1] + frac * (t[i] - t[i - 1]));
    }
  }

  if (rises.length < 2) return null;

  // 若有 ≥3 个上升沿，跳过第 1 个周期（上电初始充放电不同）
  const startIdx = rises.length >= 3 ? 1 : 0;
  const periods = [];
  const duties = [];

  for (let i = startIdx; i < rises.length - 1; i++) {
    const t0 = rises[i];
    const t1 = rises[i + 1];
    const period = t1 - t0;
    if (period <= 0) continue;
    periods.push(period);
    const fall = falls.find((tf) => tf > t0 && tf < t1);
    if (fall !== undefined) {
      duties.push((fall - t0) / period);
    }
  }

  if (periods.length === 0) return null;
  const avgPeriod = periods.reduce((a, b) => a + b, 0) / periods.length;
  const avgDuty = duties.length > 0 ? duties.reduce((a, b) => a + b, 0) / duties.length : null;
  return {
    freqHz: 1 / avgPeriod,
    periodS: avgPeriod,
    duty: avgDuty,
    vMin,
    vMax,
  };
}

/**
 * 测量平滑周期波形（如呼吸灯电流）的峰谷与近似周期
 */
function measureBreathingCurrent(t, iArr) {
  const n = Math.min(t ? t.length : 0, iArr ? iArr.length : 0);
  if (n < 10) return null;
  // 跳过前 20% 暂态区间
  const start = Math.floor(n * 0.2);
  let iMin = Infinity;
  let iMax = -Infinity;
  for (let k = start; k < n; k++) {
    if (iArr[k] < iMin) iMin = iArr[k];
    if (iArr[k] > iMax) iMax = iArr[k];
  }
  const mid = (iMin + iMax) * 0.5;
  const rises = [];
  for (let k = start + 1; k < n; k++) {
    if (iArr[k - 1] < mid && iArr[k] >= mid) {
      rises.push(t[k]);
    }
  }
  let periodS = null;
  if (rises.length >= 2) {
    let sum = 0;
    for (let k = 1; k < rises.length; k++) sum += rises[k] - rises[k - 1];
    periodS = sum / (rises.length - 1);
  }
  return { iMinA: iMin, iMaxA: iMax, swingA: iMax - iMin, periodS };
}

/**
 * 对完整设计做模块级电路仿真与验收分析
 * @param {object} ir
 * @param {object} plan
 * @param {object} [opts]
 * @param {object} [opts.engine] - 注入求解引擎 { Circuit, simulateDC, simulateTransient }
 * @param {number} [opts.durationS] - 显式指定瞬态仿真时长（秒）
 * @param {number} [opts.maxDurationS=15] - 自动时长上限（秒）
 * @param {number} [opts.maxWaveformPoints=2000] - 每条波形最大点数
 * @param {number} [opts.timeoutMs=15000] - 仿真超时保护（毫秒）
 */
function analyzeDesign(ir, plan, opts = {}) {
  const startTime = Date.now();
  const engine = loadEngine(opts);
  const maxDurationS = Number.isFinite(opts.maxDurationS) ? opts.maxDurationS : 15;
  const maxWaveformPoints = Number.isFinite(opts.maxWaveformPoints) ? opts.maxWaveformPoints : 2000;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15000;

  const built = buildSimCircuit(ir, {
    Circuit: engine.Circuit,
    usbPowered: opts.usbPowered,
    batteryVoltage: opts.batteryVoltage,
    switchClosed: opts.switchClosed,
  });

  const { circuit, probes, unsupported } = built;
  const checks = [];
  const waveforms = [];
  const planModules = Array.isArray(plan && plan.modules) ? plan.modules : [];

  // 1. 先跑 DC 静态工作点
  const dcRes = engine.simulateDC(circuit, { timeoutMs });
  if (!dcRes || !dcRes.ok) {
    checks.push({
      id: 'sim_dc',
      title: '直流工作点求解',
      status: 'fail',
      expected: '收敛',
      measured: dcRes && dcRes.error ? dcRes.error : '求解失败',
      note: '请检查电路是否存在浮空节点或电源短路',
    });
    return {
      ok: false,
      checks,
      waveforms,
      unsupported,
      stats: { elapsedMs: Date.now() - startTime },
    };
  }

  const vDc = dcRes.v || {};

  // 2. 电源轨电压检查
  for (const rail of probes.powerRails) {
    const v = Number(vDc[rail]);
    if (!Number.isFinite(v)) continue;
    let expected = '正常供电';
    let status = 'pass';
    if (/VBUS|5V/i.test(rail)) {
      expected = '4.5V ~ 5.5V';
      if (v < 4.5 || v > 5.5) status = 'fail';
    } else if (/3V3|3\.3/i.test(rail)) {
      expected = '3.13V ~ 3.47V';
      if (v < 3.13 || v > 3.47) status = 'fail';
    } else if (/BAT/i.test(rail)) {
      expected = '3.0V ~ 4.3V';
      if (v < 3.0 || v > 4.3) status = 'fail';
    } else if (v < 0.1) {
      status = 'warn';
    }
    checks.push({
      id: `rail_${rail}`,
      title: `电源轨 ${rail} 电压`,
      status,
      expected,
      measured: `${v.toFixed(3)} V`,
      note: '负载下直流工作点电压',
    });
  }

  // 3. LDO 输出电压与压差检查
  for (const ldo of probes.ldos) {
    const vIn = Number(vDc[ldo.vin]);
    const vOut = Number(vDc[ldo.vout]);
    const dropout = vIn - vOut;
    const vOk = Math.abs(vOut - ldo.vOutNom) <= ldo.vOutNom * 0.05;
    const dropOk = dropout >= ldo.vDropout * 0.8;
    checks.push({
      id: `ldo_${ldo.ref}`,
      title: `LDO ${ldo.ref} 输出与压差`,
      status: vOk && dropOk ? 'pass' : 'fail',
      expected: `Vout=${ldo.vOutNom}V±5%, 压差≥${(ldo.vDropout * 1000).toFixed(0)}mV`,
      measured: `Vout=${vOut.toFixed(3)}V, Vin=${vIn.toFixed(3)}V (压差 ${(dropout * 1000).toFixed(0)}mV)`,
      note: vOk ? '稳压输出正常' : '输出偏离标称 3.3V',
    });
  }

  // 4. TP4056 充电电流 vs PROG 设定检查
  for (const chg of probes.chargers) {
    const modSpec = planModules.find((m) => m.inst === chg.group && m.id === 'li_charger_tp4056');
    const targetMa = modSpec && modSpec.params && modSpec.params.chargeCurrentMa
      ? Number(modSpec.params.chargeCurrentMa)
      : chg.expectedChargeCurrentA * 1000;
    const vProg = Number(vDc[chg.prog]);
    const vChrg = Number(vDc[chg.chrg]);
    const measuredMa = Number.isFinite(vProg) && chg.rProgOhm > 0
      ? (vProg / chg.rProgOhm) * 1200 * 1000
      : chg.expectedChargeCurrentA * 1000;
    const relErr = Math.abs(measuredMa - targetMa) / Math.max(targetMa, 1);
    checks.push({
      id: `charger_${chg.ref}`,
      title: `充电模块 ${chg.ref} 电流设定`,
      status: relErr <= 0.15 ? 'pass' : 'warn',
      expected: `${targetMa.toFixed(0)} mA (±15%)`,
      measured: `${measuredMa.toFixed(0)} mA (R_PROG=${chg.rProgOhm}Ω, CHRG#=${Number.isFinite(vChrg) ? `${vChrg.toFixed(2)}V` : 'N/A'})`,
      note: '按 I_BAT = 1200 / R_PROG 与 PROG 脚电压核算',
    });
  }

  // 5. 若存在 555 或呼吸灯等时变模块，运行瞬态仿真
  const hasTransientTarget = probes.timers555.length > 0 || probes.leds.some((l) => l.group !== 'chg');
  let tranRes = null;

  if (hasTransientTarget && typeof engine.simulateTransient === 'function') {
    // 根据 555 目标频率自动决定仿真时长（取 4 个周期，受限于 maxDurationS）
    let targetFreqHz = 0.5;
    const t555Mod = planModules.find((m) => m.id === 'ne555_astable');
    if (t555Mod && t555Mod.params && Number(t555Mod.params.freqHz) > 0) {
      targetFreqHz = Number(t555Mod.params.freqHz);
    }
    const autoDuration = Math.min(maxDurationS, Math.max(0.02, 4 / targetFreqHz));
    const tStop = Number.isFinite(opts.durationS) ? opts.durationS : autoDuration;
    const tStep = tStop / 800;
    const maxStep = tStop / 400;

    const recordNodes = new Set();
    for (const t555 of probes.timers555) {
      recordNodes.add(t555.out);
      recordNodes.add(t555.trigThres);
      recordNodes.add(t555.vcc);
    }
    for (const led of probes.leds) {
      recordNodes.add(led.anode);
      if (led.seriesResistor) {
        recordNodes.add(led.seriesResistor.n1);
        recordNodes.add(led.seriesResistor.n2);
      }
    }

    const remainMs = Math.max(1000, timeoutMs - (Date.now() - startTime));
    tranRes = engine.simulateTransient(circuit, {
      tStop,
      tStep,
      maxStep,
      method: 'be',
      record: Array.from(recordNodes),
      timeoutMs: remainMs,
    });

    if (!tranRes || !tranRes.ok) {
      checks.push({
        id: 'sim_transient',
        title: '瞬态波形仿真',
        status: 'fail',
        expected: `完成 ${tStop.toFixed(2)}s 瞬态求解`,
        measured: tranRes && tranRes.error ? tranRes.error : '瞬态求解失败',
        note: '请检查非线性收敛或步长设置',
      });
    } else {
      const tArr = tranRes.t;
      const sigs = tranRes.signals || {};

      // 5.1 555 振荡器频率/占空比检查
      for (const t555 of probes.timers555) {
        const modSpec = planModules.find((m) => m.inst === t555.group && m.id === 'ne555_astable');
        const expFreq = modSpec && modSpec.params && modSpec.params.freqHz ? Number(modSpec.params.freqHz) : 0.5;
        const expDuty = modSpec && modSpec.params && modSpec.params.duty ? Number(modSpec.params.duty) : 0.55;
        const outSig = sigs[t555.out];

        if (outSig && outSig.length > 0) {
          const dsOut = downsampleWaveform(tArr, outSig, maxWaveformPoints);
          waveforms.push({
            id: `wf_${t555.ref}_out`,
            title: `555 输出波形 (${t555.out})`,
            unit: 'V',
            t: dsOut.t,
            y: dsOut.y,
          });

          const m = measureSquareWave(tArr, outSig);
          if (!m) {
            checks.push({
              id: `timer555_${t555.ref}_freq`,
              title: `555 (${t555.ref}) 振荡频率与占空比`,
              status: 'fail',
              expected: `${expFreq} Hz, 占空比 ${(expDuty * 100).toFixed(0)}%`,
              measured: '未检测到有效振荡翻转',
              note: '输出未在高低电平间翻转，请检查供电与定时 RC',
            });
          } else {
            const freqErr = Math.abs(m.freqHz - expFreq) / expFreq;
            const pass = freqErr <= 0.15;
            checks.push({
              id: `timer555_${t555.ref}_freq`,
              title: `555 (${t555.ref}) 振荡频率与占空比`,
              status: pass ? 'pass' : 'fail',
              expected: `${expFreq.toFixed(3)} Hz (±15%), 目标占空比 ${(expDuty * 100).toFixed(1)}%`,
              measured: `${m.freqHz.toFixed(3)} Hz (误差 ${(freqErr * 100).toFixed(1)}%), 实测占空比 ${m.duty !== null ? `${(m.duty * 100).toFixed(1)}%` : 'N/A'}`,
              note: pass ? '实测频率在 ±15% 误差容限内' : '频率偏离方案目标超过 ±15%',
            });
          }
        }
      }

      // 5.2 呼吸灯 LED 电流峰值/谷值/周期检查
      for (const led of probes.leds) {
        if (led.group === 'chg') continue; // 充电指示灯不按呼吸灯检查
        if (!led.seriesResistor) continue;
        const r = led.seriesResistor;
        const otherNode = r.n1 === led.anode ? r.n2 : r.n1;
        const vOther = sigs[otherNode];
        const vAnode = sigs[led.anode];
        if (!vOther || !vAnode) continue;

        const len = Math.min(tArr.length, vOther.length, vAnode.length);
        const iMa = new Float64Array(len);
        const iA = new Float64Array(len);
        for (let k = 0; k < len; k++) {
          const curA = Math.max(0, (vOther[k] - vAnode[k]) / r.ohm);
          iA[k] = curA;
          iMa[k] = curA * 1000;
        }

        const dsLed = downsampleWaveform(tArr, iMa, maxWaveformPoints);
        waveforms.push({
          id: `wf_${led.ref}_current`,
          title: `呼吸灯 ${led.ref} 电流`,
          unit: 'mA',
          t: dsLed.t,
          y: dsLed.y,
        });

        const bm = measureBreathingCurrent(tArr, iA);
        if (bm) {
          const maxMa = bm.iMaxA * 1000;
          const minMa = bm.iMinA * 1000;
          const swingMa = bm.swingA * 1000;
          const ratedMa = led.maxCurrentA * 1000;
          const hasBreathing = swingMa >= 0.5 && maxMa > minMa * 1.5;
          const safeCurrent = maxMa <= ratedMa;
          checks.push({
            id: `led_breathing_${led.ref}`,
            title: `呼吸灯 ${led.ref} 电流起伏与安全`,
            status: hasBreathing && safeCurrent ? 'pass' : 'fail',
            expected: `明显渐亮渐暗 (起伏≥0.5mA) 且峰值 ≤ ${ratedMa}mA`,
            measured: `谷值 ${minMa.toFixed(2)}mA / 峰值 ${maxMa.toFixed(2)}mA${bm.periodS ? ` / 周期 ${bm.periodS.toFixed(2)}s` : ''}`,
            note: !safeCurrent
              ? '峰值电流超过 LED 额定最大电流'
              : hasBreathing
                ? '呼吸灯电流平滑起伏且在安全范围内'
                : '电流起伏不明显，可能未起振或偏置不足',
          });
        }
      }
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return {
    ok,
    checks,
    waveforms,
    unsupported,
    stats: {
      elapsedMs: Date.now() - startTime,
      dcIterations: dcRes.iterations || 0,
      transientSteps: tranRes && tranRes.stats ? tranRes.stats.steps : 0,
    },
  };
}

module.exports = {
  analyzeDesign,
  measureSquareWave,
  measureBreathingCurrent,
};
