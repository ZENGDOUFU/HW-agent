'use strict';

/**
 * 器件仿真模型目录（按 LCSC 料号与标称值映射）
 *
 * 每个模型均注明：
 * - source：参数来源（器件数据手册典型值）
 * - approximation：简化/近似说明
 *
 * 严格遵循零第三方依赖与纯公开物理/手册公式。
 */

const { parseResistance, parseCapacitance, parseInductance } = require('./value-parser');
const { SIM_TEMPLATES } = require('./templates');

/**
 * 常用 LCSC 阻容料号兜底表（当 IR 中未写 value 字段时使用）
 */
const KNOWN_PASSIVES = {
  // 电阻
  C23138: { kind: 'R', value: 330 },
  C21190: { kind: 'R', value: 1e3 },
  C22765: { kind: 'R', value: 1.2e3 },
  C22975: { kind: 'R', value: 2e3 },
  C22978: { kind: 'R', value: 3.3e3 },
  C23162: { kind: 'R', value: 4.7e3 },
  C23186: { kind: 'R', value: 5.1e3 },
  C25804: { kind: 'R', value: 10e3 },
  C31850: { kind: 'R', value: 22e3 },
  C25819: { kind: 'R', value: 47e3 },
  C25803: { kind: 'R', value: 100e3 },
  C23178: { kind: 'R', value: 470e3 },
  // 电容
  C1648: { kind: 'C', value: 20e-12 },
  C14663: { kind: 'C', value: 100e-9 },
  C15849: { kind: 'C', value: 1e-6 },
  C19702: { kind: 'C', value: 10e-6 },
  C59461: { kind: 'C', value: 22e-6 },
  C16780: { kind: 'C', value: 47e-6 },
};

/**
 * 器件模型元数据清单（供文档、单测与报告引用）
 */
const MODEL_CATALOG = {
  resistor: {
    id: 'resistor',
    title: '贴片电阻',
    kind: 'R',
    source: '按 IR value 或立创料号标称阻值解析（E 系列 ±1% 典型值）',
    approximation: '理想线性电阻，忽略寄生电感与温漂',
  },
  capacitor: {
    id: 'capacitor',
    title: '贴片电容',
    kind: 'C',
    source: '按 IR value 或立创料号标称容值解析',
    approximation: '理想线性电容，忽略 ESR、漏电流与直流偏压降容',
  },
  inductor: {
    id: 'inductor',
    title: '电感',
    kind: 'L',
    source: '按 IR value 标称感值解析',
    approximation: '理想线性电感，忽略 DCR 与磁饱和',
  },
  led_red: {
    id: 'led_red',
    title: '红色 LED (KT-0603R)',
    lcsc: ['C2286'],
    pins: { anode: '1', cathode: '2' },
    // Vf ≈ 2.0V @ 20mA -> Shockley: Vf = n*Vt*ln(I/Is) + I*Rs; n=2.0, Vt=0.02585 -> 1.9V => Is ≈ 2e-18
    params: { Is: 2e-18, n: 2.0, Rs: 5.0, maxCurrentA: 0.025, vfTyp: 2.0 },
    source: 'KENTO KT-0603R 手册典型值（Vf=2.0V@20mA，If_max=25mA）',
    approximation: '用 Shockley 二极管方程 + 串联体电阻 Rs 拟合正向压降，忽略结电容与反向击穿',
  },
  led_green: {
    id: 'led_green',
    title: '翠绿色 LED (19-217/GHC)',
    lcsc: ['C72043'],
    pins: { anode: '2', cathode: '1' },
    // Vf ≈ 2.2V @ 20mA -> n=2.1, Rs=6 -> Is ≈ 4e-19
    params: { Is: 4e-19, n: 2.1, Rs: 6.0, maxCurrentA: 0.025, vfTyp: 2.2 },
    source: 'EVERLIGHT 19-217/GHC 手册典型值（Vf≈2.2V@20mA，If_max=25mA）',
    approximation: '用 Shockley 二极管方程 + 串联体电阻 Rs 拟合正向压降，忽略结电容',
  },
  bjt_s8050: {
    id: 'bjt_s8050',
    title: 'NPN 三极管 (S8050 J3Y)',
    lcsc: ['C2146'],
    pins: { b: '1', e: '2', c: '3' },
    params: { polarity: 'npn', Is: 1e-14, Bf: 275, Br: 2.0 },
    source: 'CJ S8050 J3Y 手册典型值（hFE 200~350 取中值 275，Ic_max=500mA）',
    approximation: '简化 Ebers-Moll 模型，忽略 Early 效应、结电容与高频极点',
  },
  timer_lmc555: {
    id: 'timer_lmc555',
    title: 'CMOS 555 定时器 (LMC555)',
    lcsc: ['C90760'],
    pins: { gnd: '1', trig: '2', out: '3', reset: '4', cont: '5', thres: '6', disch: '7', vcc: '8' },
    params: {
      variant: 'cmos',
      rDiv: 100e3,       // 内部三等分电阻 100kΩ（CMOS 低功耗）
      rOutHigh: 60,      // 输出上拉导通电阻 Ω
      rOutLow: 40,       // 输出下拉导通电阻 Ω
      vOutDropHigh: 0.05,// CMOS 轨到轨输出压降极小
      rDischOn: 25,      // 放电管导通电阻 Ω
      rDischOff: 1e8,    // 放电管截止电阻 Ω
      iqA: 50e-6,        // 静态电流 50uA
    },
    source: 'TI LMC555 Datasheet (SNAS558M)：1.5~15V 供电，1/3 & 2/3 VCC 阈值，静态电流 ~50uA',
    approximation: '行为级宏模型（理想比较器 + RS 锁存器 + 开关电阻），忽略 ns 级传播延迟与瞬态直通电流',
  },
  timer_ne555: {
    id: 'timer_ne555',
    title: '双极型 555 定时器 (NE555P)',
    lcsc: ['C46749'],
    pins: { gnd: '1', trig: '2', out: '3', reset: '4', cont: '5', thres: '6', disch: '7', vcc: '8' },
    params: {
      variant: 'bipolar',
      rDiv: 5e3,         // 内部三等分电阻 5kΩ
      rOutHigh: 100,
      rOutLow: 50,
      vOutDropHigh: 1.2, // 双极型达林顿输出高电平比 VCC 低 ~1.2V
      rDischOn: 20,
      rDischOff: 1e8,
      iqA: 3e-3,
    },
    source: 'TI NE555 Datasheet：4.5~15V 供电，内部 5kΩ×3 分压，静态电流 ~3mA',
    approximation: '行为级宏模型（比较器 + RS 锁存 + 压降输出级），忽略传播延迟',
  },
  charger_tp4056: {
    id: 'charger_tp4056',
    title: '单节锂电线性充电 IC (TP4056)',
    lcsc: ['C16581'],
    pins: { temp: '1', prog: '2', gnd: '3', vcc: '4', bat: '5', stdby: '6', chrg: '7', ce: '8', ep: '9' },
    params: {
      vFloat: 4.2,
      vTrickle: 2.9,
      vUvlo: 4.0,
      vCeHigh: 1.2,
      kProg: 1200, // I_BAT(A) = 1200 / R_PROG(Ω)
      rOpenDrainOn: 20,
      rOpenDrainOff: 1e8,
      rCvOut: 0.15,
    },
    source: '南京拓微 TP4056 数据手册：I_BAT=1200/R_PROG，浮充 4.2V±1%，涓流阈值 2.9V',
    approximation: '行为级 CC/CV 模型，暂不模拟热调节降流与充电终止计时器，电池端视为准稳态负载/电池源',
  },
  ldo_me6211: {
    id: 'ldo_me6211',
    title: '3.3V LDO 稳压器 (ME6211C33)',
    lcsc: ['C82942'],
    pins: { vin: '1', gnd: '2', ce: '3', nc: '4', vout: '5' },
    params: {
      vOutNom: 3.3,
      vDropout: 0.1,     // 典型压差 100mV @ 100mA 量级
      iLimitA: 0.5,      // 限流 500mA
      rOut: 0.2,         // 等效输出内阻 Ω
      iqA: 40e-6,        // 静态电流 40uA
      vCeHigh: 1.2,
    },
    source: '南京微盟 ME6211 系列数据手册：Vout=3.3V，压差 ~100mV@100mA，最大输出 500mA，Iq≈40uA',
    approximation: '行为级压控稳压源 + 输出内阻 + 软限流，忽略 PSRR 频响与瞬态过冲',
  },
  usb_c_power: {
    id: 'usb_c_power',
    title: 'USB-C 5V 供电输入座',
    lcsc: ['C456012'],
    pins: { vbus: ['A9', 'B9'], gnd: ['A12', 'B12'], cc1: 'A5', cc2: 'B5' },
    params: { vBus: 5.0, rInternal: 0.05 },
    source: 'USB Type-C R2.0 规范：默认 5V 供电，线缆与接触等效内阻 ~50mΩ',
    approximation: '理想 5V 电压源串联 50mΩ 内阻；CC1/CC2 外接电阻保留原拓扑',
  },
  battery_ph2: {
    id: 'battery_ph2',
    title: 'PH2.0 2P 锂电池座（含电池等效模型）',
    lcsc: ['C131337'],
    pins: { bat: '1', gnd: '2' },
    params: { vOcv: 3.7, rInternal: 0.1 },
    source: '单节三元锂电池标称 OCV 3.7V，典型内阻 ~100mΩ',
    approximation: '恒定 OCV 3.7V 串联 0.1Ω 内阻（秒级仿真内 SOC 变化可忽略）',
  },
  power_switch: {
    id: 'power_switch',
    title: '电源拨动开关 (K3-1296S-E1)',
    lcsc: ['C128955'],
    pins: { out: '1', in: '2' },
    params: { rOn: 0.05, rOff: 1e8 },
    source: '韩国韩荣 K3-1296S-E1 规格书：接触电阻 ≤50mΩ',
    approximation: '默认闭合状态（50mΩ 电阻），可通过 opts.switchClosed=false 设为断开',
  },
  mcu_ch32v203: {
    id: 'mcu_ch32v203',
    title: 'CH32V203C8T6 MCU（电源负载简化模型）',
    lcsc: ['C3001172'],
    pins: { vdd: ['1', '9', '24', '36', '48'], vss: ['8', '23', '35', '47'] },
    params: { iRunA: 0.015, vMin: 2.0, rIoHighZ: 1e8 },
    source: 'WCH CH32V203 数据手册：3.3V 内部时钟运行典型电流 ~15mA',
    approximation: '电源脚简化为平滑恒流负载（15mA），所有 IO 引脚视为高阻（100MΩ）',
  },
  sensor_sht40: {
    id: 'sensor_sht40',
    title: 'SHT40-AD1B 温湿度传感器（电源负载简化模型）',
    lcsc: ['C2909890'],
    pins: { sda: '1', scl: '2', vdd: '3', vss: '4' },
    params: { iTypA: 0.0005, vMin: 1.08, rIoHighZ: 1e8 },
    source: 'Sensirion SHT4x 数据手册：测量态典型电流 ~0.5mA（1.08~3.6V）',
    approximation: '电源脚简化为 0.5mA 平滑恒流负载，I2C 引脚视为高阻（100MΩ）',
  },
  connector_passive: {
    id: 'connector_passive',
    title: '无源排针/连接器 (SWD 等)',
    lcsc: ['C124378'],
    params: { rPinLeak: 1e9 },
    source: '标准 2.54mm 排针（直通接口）',
    approximation: '未外接调试器时各引脚视为开路/高阻',
  },
  crystal_passive: {
    id: 'crystal_passive',
    title: '无源晶振 (8MHz)',
    lcsc: ['C115962'],
    params: { rLeak: 1e8 },
    source: '5032 无源晶振（MCU 已简化为电源负载，晶振不参与低频/直流仿真）',
    approximation: '简化为高阻（100MΩ）',
  },
};

/**
 * 识别单个 IR 器件对应的模型描述
 * @param {object} comp - { ref, lcsc, value, group }
 * @returns {object|null}
 */
function resolveComponentModel(comp) {
  if (!comp || !comp.ref) return null;
  const lcsc = String(comp.lcsc || '').toUpperCase();
  const ref = String(comp.ref || '');
  const valStr = comp.value != null ? String(comp.value) : '';

  // 1. 精确 LCSC 匹配主动/特殊器件
  for (const key of Object.keys(MODEL_CATALOG)) {
    const entry = MODEL_CATALOG[key];
    if (Array.isArray(entry.lcsc) && entry.lcsc.includes(lcsc)) {
      return { ...entry };
    }
  }

  // 2. 电阻（位号 R* 或已知电阻料号）
  if (/^R\d+/i.test(ref) || (KNOWN_PASSIVES[lcsc] && KNOWN_PASSIVES[lcsc].kind === 'R')) {
    const ohm = parseResistance(valStr) ?? (KNOWN_PASSIVES[lcsc] && KNOWN_PASSIVES[lcsc].kind === 'R' ? KNOWN_PASSIVES[lcsc].value : null);
    if (ohm !== null && ohm >= 0) {
      return { ...MODEL_CATALOG.resistor, value: ohm };
    }
    return null;
  }

  // 3. 电容（位号 C* 或已知电容料号）
  if (/^C\d+/i.test(ref) || (KNOWN_PASSIVES[lcsc] && KNOWN_PASSIVES[lcsc].kind === 'C')) {
    const farad = parseCapacitance(valStr) ?? (KNOWN_PASSIVES[lcsc] && KNOWN_PASSIVES[lcsc].kind === 'C' ? KNOWN_PASSIVES[lcsc].value : null);
    if (farad !== null && farad > 0) {
      return { ...MODEL_CATALOG.capacitor, value: farad };
    }
    return null;
  }

  // 4. 电感（位号 L*）
  if (/^L\d+/i.test(ref)) {
    const henry = parseInductance(valStr);
    if (henry !== null && henry > 0) {
      return { ...MODEL_CATALOG.inductor, value: henry };
    }
    return null;
  }

  // 5. 按 value 文本兜底识别红/绿 LED
  if (/^D\d+/i.test(ref)) {
    if (/green|绿/i.test(valStr)) return { ...MODEL_CATALOG.led_green };
    if (/red|红|led/i.test(valStr)) return { ...MODEL_CATALOG.led_red };
  }

  // 6. 通用连接器（J* / H* / P*）
  if (/^(J|H|P)\d+/i.test(ref)) {
    return { ...MODEL_CATALOG.connector_passive };
  }

  // 7. 声明式模块通用行为仿真模板（comp.sim: { template, params }）
  if (comp.sim && typeof comp.sim === 'object') {
    const rawTpl = String(comp.sim.template || 'load_const').trim().toLowerCase();
    const tplMeta = SIM_TEMPLATES[rawTpl] || SIM_TEMPLATES.load_const;
    const isFallback = Boolean(comp.sim._isFallback) || !SIM_TEMPLATES[rawTpl];
    const params = {
      ...(comp.sim.params && typeof comp.sim.params === 'object' ? comp.sim.params : {}),
      ...(isFallback ? { _fallbackNote: '仅供电负载' } : {}),
    };
    return {
      id: 'template',
      template: tplMeta.id,
      title: tplMeta.title,
      params,
      pinNames: comp.pinNames || null,
      isFallback,
      source: tplMeta.source,
      approximation: isFallback ? '仅供电负载（模块未声明 sim，降级为 load_const）' : tplMeta.approximation,
    };
  }

  return null;
}

module.exports = {
  KNOWN_PASSIVES,
  MODEL_CATALOG,
  resolveComponentModel,
};
