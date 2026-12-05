'use strict';

/**
 * TP4056 单节锂电池线性充电模块
 *
 * 充电电流公式（南京拓微 TP4056 数据手册）：
 *   I_BAT = 1200 / R_PROG （单位：I_BAT 为 A，R_PROG 为 Ω）
 *   常用挡位（均选用本机实测存在的 0603 电阻）：
 *   - 1000mA -> 1.2kΩ (C22765)
 *   - 580mA  -> 2.0kΩ (C22975)
 *   - 360mA  -> 3.3kΩ (C22978)
 *   - 250mA  -> 4.7kΩ (C23162)
 *   - 130mA  -> 10kΩ  (C25804)
 *
 * 实测引脚定义（JLCEDA Pro 4.1.123）：
 * - C16581（TOPPOWER TP4056-42-ESOP8）：
 *   1=TEMP(不用NTC时接GND), 2=PROG, 3=GND, 4=VCC, 5=BAT, 6=STDBY#, 7=CHRG#, 8=CE(接VCC), 9=EP(散热焊盘接GND)
 * - C2286（KT-0603R 红灯）：1=A(阳极), 2=K(阴极)
 * - C72043（EVERLIGHT 19-217/GHC 绿灯）：2=A(阳极), 1=C(阴极)
 */
const PROG_RESISTOR_TABLE = [
  { currentMa: 130, lcsc: 'C25804', value: '10k' },
  { currentMa: 250, lcsc: 'C23162', value: '4.7k' },
  { currentMa: 360, lcsc: 'C22978', value: '3.3k' },
  { currentMa: 580, lcsc: 'C22975', value: '2k' },
  { currentMa: 1000, lcsc: 'C22765', value: '1.2k' },
];

function pickProgResistor(targetMa) {
  const ma = Number(targetMa) || 580;
  let best = PROG_RESISTOR_TABLE[0];
  let bestDiff = Math.abs(best.currentMa - ma);
  for (const item of PROG_RESISTOR_TABLE) {
    const diff = Math.abs(item.currentMa - ma);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return best;
}

module.exports = {
  id: 'li_charger_tp4056',
  title: 'TP4056 单节锂电充电',
  desc: '基于 TP4056 的 5V 输入单节 4.2V 锂电池线性充电模块，支持通过 chargeCurrentMa 参数选择充电电流，可选充电/充满双指示 LED。',
  source:
    '南京拓微 TOPPOWER TP4056 数据手册典型应用电路 (https://item.szlcsc.com/16581.html)；TEMP 脚未接 NTC 直接接地（禁能温度检测）。',
  params: {
    chargeCurrentMa: {
      type: 'number',
      default: 580,
      min: 100,
      max: 1000,
      desc: '目标充电电流（mA），就近匹配标准 PROG 电阻挡位（130/250/360/580/1000mA）',
    },
    withLed: {
      type: 'boolean',
      default: true,
      desc: '是否包含充电中（红灯）与充满（绿灯）指示 LED',
    },
  },
  ports: [
    { name: 'VIN', kind: 'power_in', voltage: 5, currentMa: 580 },
    { name: 'BAT', kind: 'power_out', voltage: 3.7, voltageMin: 3.0, voltageMax: 4.2, currentMa: 580 },
    { name: 'GND', kind: 'ground' },
  ],
  build(params, alloc) {
    const prog = pickProgResistor(params.chargeCurrentMa);
    const withLed = params.withLed !== false;

    const u = alloc.ref('U');
    const cIn = alloc.ref('C');
    const cBat = alloc.ref('C');
    const rProg = alloc.ref('R');

    const components = [
      { ref: u, lcsc: 'C16581', value: 'TP4056' },
      { ref: cIn, lcsc: 'C19702', value: '10uF' },
      { ref: cBat, lcsc: 'C19702', value: '10uF' },
      { ref: rProg, lcsc: prog.lcsc, value: prog.value },
    ];

    const nets = [
      { name: 'PROG', pins: [`${u}.2`, `${rProg}.1`] },
    ];

    const vinPins = [`${u}.4`, `${u}.8`, `${cIn}.1`];
    const batPins = [`${u}.5`, `${cBat}.1`];
    const gndPins = [`${u}.1`, `${u}.3`, `${u}.9`, `${cIn}.2`, `${cBat}.2`, `${rProg}.2`];
    const noConnect = [];

    if (withLed) {
      const rChrg = alloc.ref('R');
      const dChrg = alloc.ref('D');
      const rStdby = alloc.ref('R');
      const dStdby = alloc.ref('D');

      components.push(
        { ref: rChrg, lcsc: 'C21190', value: '1k' },
        { ref: dChrg, lcsc: 'C2286', value: 'LED Red (CHRG)' },
        { ref: rStdby, lcsc: 'C21190', value: '1k' },
        { ref: dStdby, lcsc: 'C72043', value: 'LED Green (STDBY)' }
      );

      // VIN -> R -> LED阳极 -> LED阴极 -> CHRG#(7) / STDBY#(6)
      // 实测极性：C2286(红) 1=A, 2=K；C72043(绿) 2=A, 1=C
      vinPins.push(`${rChrg}.1`, `${rStdby}.1`);
      nets.push(
        { name: 'CHRG_LED_A', pins: [`${rChrg}.2`, `${dChrg}.1`] },
        { name: 'CHRG_N', pins: [`${dChrg}.2`, `${u}.7`] },
        { name: 'STDBY_LED_A', pins: [`${rStdby}.2`, `${dStdby}.2`] },
        { name: 'STDBY_N', pins: [`${dStdby}.1`, `${u}.6`] }
      );
    } else {
      noConnect.push(`${u}.6`, `${u}.7`);
    }

    return {
      components,
      nets,
      ports: {
        VIN: vinPins,
        BAT: batPins,
        GND: gndPins,
      },
      noConnect,
      rules: ['tp4056_input_bat_caps', 'tp4056_prog_resistor'],
    };
  },
};
