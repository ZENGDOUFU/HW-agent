'use strict';

/**
 * 5V 转 3.3V 低压差线性稳压器模块（ME6211C33M5G-N）
 *
 * 料号实测（JLCEDA Pro / lib_Device.getByLcscIds）：
 * - C82942：ME6211C33M5G-N（SOT-23-5，南京微盟，3.3V / 500mA，立创基础库常用）
 *   引脚：1=VIN, 2=VSS(GND), 3=CE(高电平使能，接 VIN), 4=NC, 5=VOUT
 * - C15849：CL10A105KB8NNNC（0603 1uF 50V 陶瓷电容）
 */
module.exports = {
  id: 'ldo_3v3',
  title: '3.3V 低压差稳压器 (ME6211)',
  desc: '基于 ME6211C33M5G-N (SOT-23-5) 的 5V 转 3.3V 稳压模块（最大输出 500mA），内置输入输出 1μF 陶瓷滤波电容，CE 脚接 VIN 常使能。',
  source:
    '南京微盟 ME6211 系列数据手册典型应用电路 (https://item.szlcsc.com/84671.html，CIN=1uF / COUT=1uF 陶瓷电容)；NC(4) 脚设 noConnect。',
  params: {},
  ports: [
    { name: 'VIN', kind: 'power_in', voltage: 5, voltageMin: 3.6, voltageMax: 6.0, currentMa: 500 },
    { name: 'VOUT', kind: 'power_out', voltage: 3.3, currentMa: 500 },
    { name: 'GND', kind: 'ground' },
  ],
  build(_params, alloc) {
    const u = alloc.ref('U');
    const cIn = alloc.ref('C');
    const cOut = alloc.ref('C');

    return {
      components: [
        { ref: u, lcsc: 'C82942', value: 'ME6211C33M5G-N' },
        { ref: cIn, lcsc: 'C15849', value: '1uF' },
        { ref: cOut, lcsc: 'C15849', value: '1uF' },
      ],
      nets: [],
      ports: {
        VIN: [`${u}.1`, `${u}.3`, `${cIn}.1`],
        VOUT: [`${u}.5`, `${cOut}.1`],
        GND: [`${u}.2`, `${cIn}.2`, `${cOut}.2`],
      },
      noConnect: [`${u}.4`],
      rules: ['ldo_input_output_caps'],
    };
  },
};
