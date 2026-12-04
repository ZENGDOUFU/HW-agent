'use strict';

/**
 * CH32V203C8T6 (LQFP-48) 最小系统模块
 *
 * 料号实测（JLCEDA Pro / lib_Device.search & getByLcscIds）：
 * - C3001172：CH32V203C8T6（LQFP-48_L7.0-W7.0-P0.50-LS9.0-BL，WCH 沁恒）
 * - C14663：100nF 0603 去耦电容
 * - C15849：1uF 0603 滤波电容
 * - C25804：10kΩ 0603 电阻（NRST 上拉、BOOT0 下拉）
 * - C115962：X50328MSB2GI（8MHz 晶振，crystal=true 时使用）
 * - C1648：CL10C200JB8NNNC（0603 20pF 负载电容，crystal=true 时使用）
 */

const PIN_NAME_TO_NUMBER = {
  PA0: '10',
  PA1: '11',
  PA2: '12',
  PA3: '13',
  PA4: '14',
  PA5: '15',
  PA6: '16',
  PA7: '17',
  PB0: '18',
  PB1: '19',
  PB2: '20',
  PB10: '21',
  PB11: '22',
  PB12: '25',
  PB13: '26',
  PB14: '27',
  PB15: '28',
  PA8: '29',
  PA9: '30',
  PA10: '31',
  PA11: '32',
  PA12: '33',
  PA15: '38',
  PB3: '39',
  PB4: '40',
  PB5: '41',
  PB8: '45',
  PB9: '46',
  PC13: '2',
  PC14: '3',
  PC15: '4',
};

const DEFAULT_GPIO_SEQUENCE = ['PA0', 'PA1', 'PA2', 'PA3', 'PA4', 'PA5', 'PA6', 'PA7'];

function resolveGpioPins(params) {
  const rawList = typeof params.gpioPins === 'string' ? params.gpioPins.trim() : '';
  if (rawList) {
    return rawList
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => Boolean(PIN_NAME_TO_NUMBER[s]));
  }
  const count = Number.isInteger(params.gpioCount) ? Math.max(0, Math.min(8, params.gpioCount)) : 4;
  return DEFAULT_GPIO_SEQUENCE.slice(0, count);
}

module.exports = {
  id: 'mcu_ch32v203',
  title: 'CH32V203C8T6 最小系统',
  desc: '基于沁恒 RISC-V MCU CH32V203C8T6 (LQFP-48) 的 3.3V 最小系统，包含每组 VDD/VDDA 去耦、NRST 上拉与复位电容、BOOT0 10kΩ 下拉、可选 8MHz 外部晶振、SWD 调试口、I2C1 (PB6/PB7) 与可配 GPIO 端口。',
  source:
    '南京沁恒 WCH CH32V203 数据手册（LQFP48 引脚定义与最小系统参考设计，https://www.wch.cn/products/CH32V203.html）；待确认：外接晶振 C115962 (X50328MSB2GI) 负载电容按通用 20pF 配置，默认 crystal=false 使用内部 8MHz HSI。',
  params: {
    crystal: {
      type: 'boolean',
      default: false,
      desc: '是否外接 8MHz 晶振（false 时使用内部 8MHz HSI）',
    },
    gpioCount: {
      type: 'number',
      default: 4,
      min: 0,
      max: 8,
      desc: '引出的通用 GPIO 端口数量（0~8，默认按 PA0..PA7 顺序分配）',
    },
    gpioPins: {
      type: 'string',
      default: '',
      desc: '可选：逗号分隔的指定 GPIO 引脚名（如 "PA0,PA1,PB0,PB1"），留空时按 gpioCount 自动分配',
    },
  },
  ports: [
    { name: 'VDD', kind: 'power_in', voltage: 3.3, voltageMin: 2.5, voltageMax: 3.6 },
    { name: 'GND', kind: 'ground' },
    { name: 'SWDIO', kind: 'swdio' },
    { name: 'SWCLK', kind: 'swclk' },
    { name: 'I2C_SDA', kind: 'i2c_sda' },
    { name: 'I2C_SCL', kind: 'i2c_scl' },
    { name: 'GPIO1', kind: 'gpio' },
    { name: 'GPIO2', kind: 'gpio' },
    { name: 'GPIO3', kind: 'gpio' },
    { name: 'GPIO4', kind: 'gpio' },
  ],
  resolveGpioPins,
  PIN_NAME_TO_NUMBER,
  build(params, alloc) {
    const u = alloc.ref('U');
    const cVdd1 = alloc.ref('C');
    const cVdd2 = alloc.ref('C');
    const cVdd3 = alloc.ref('C');
    const cVdda1 = alloc.ref('C');
    const cVdda2 = alloc.ref('C');
    const rRst = alloc.ref('R');
    const cRst = alloc.ref('C');
    const rBoot0 = alloc.ref('R');

    const components = [
      { ref: u, lcsc: 'C3001172', value: 'CH32V203C8T6' },
      { ref: cVdd1, lcsc: 'C14663', value: '100nF' },
      { ref: cVdd2, lcsc: 'C14663', value: '100nF' },
      { ref: cVdd3, lcsc: 'C14663', value: '100nF' },
      { ref: cVdda1, lcsc: 'C14663', value: '100nF' },
      { ref: cVdda2, lcsc: 'C15849', value: '1uF' },
      { ref: rRst, lcsc: 'C25804', value: '10k' },
      { ref: cRst, lcsc: 'C14663', value: '100nF' },
      { ref: rBoot0, lcsc: 'C25804', value: '10k' },
    ];

    const nets = [
      { name: 'NRST', pins: [`${u}.7`, `${rRst}.2`, `${cRst}.1`] },
      { name: 'BOOT0', pins: [`${u}.44`, `${rBoot0}.1`] },
    ];

    const vddPins = [
      `${u}.1`,  // VBAT
      `${u}.9`,  // VDDA
      `${u}.24`, // VDD_1
      `${u}.36`, // VDD_2
      `${u}.48`, // VDD_3
      `${cVdd1}.1`,
      `${cVdd2}.1`,
      `${cVdd3}.1`,
      `${cVdda1}.1`,
      `${cVdda2}.1`,
      `${rRst}.1`,
    ];

    const gndPins = [
      `${u}.8`,  // VSSA
      `${u}.23`, // VSS_1
      `${u}.35`, // VSS_2
      `${u}.47`, // VSS_3
      `${cVdd1}.2`,
      `${cVdd2}.2`,
      `${cVdd3}.2`,
      `${cVdda1}.2`,
      `${cVdda2}.2`,
      `${cRst}.2`,
      `${rBoot0}.2`,
    ];

    if (params.crystal === true) {
      const y = alloc.ref('Y');
      const cX1 = alloc.ref('C');
      const cX2 = alloc.ref('C');
      components.push(
        { ref: y, lcsc: 'C115962', value: '8MHz' },
        { ref: cX1, lcsc: 'C1648', value: '20pF' },
        { ref: cX2, lcsc: 'C1648', value: '20pF' }
      );
      nets.push(
        { name: 'OSC_IN', pins: [`${u}.5`, `${y}.1`, `${cX1}.1`] },
        { name: 'OSC_OUT', pins: [`${u}.6`, `${y}.2`, `${cX2}.1`] }
      );
      gndPins.push(`${cX1}.2`, `${cX2}.2`);
    }

    const ports = {
      VDD: vddPins,
      GND: gndPins,
      SWDIO: [`${u}.34`],   // PA13
      SWCLK: [`${u}.37`],   // PA14
      I2C_SCL: [`${u}.42`], // PB6
      I2C_SDA: [`${u}.43`], // PB7
    };

    const gpioList = resolveGpioPins(params);
    gpioList.forEach((pinName, idx) => {
      ports[`GPIO${idx + 1}`] = [`${u}.${PIN_NAME_TO_NUMBER[pinName]}`];
    });

    return {
      components,
      nets,
      ports,
      noConnect: [],
      rules: ['mcu_vdd_decoupling', 'mcu_nrst_rc', 'mcu_boot0_pulldown'],
    };
  },
};
