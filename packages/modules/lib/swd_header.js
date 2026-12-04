'use strict';

/**
 * 1×4 2.54mm SWD 调试排针模块
 *
 * 料号实测（JLCEDA Pro / lib_Device.getByLcscIds）：
 * - C124378：B-2100S04P-A110（1×4P 2.54mm 直插排针）
 *   线序：1=3V3, 2=SWDIO, 3=SWCLK, 4=GND
 */
module.exports = {
  id: 'swd_header',
  title: 'SWD 4P 调试排针',
  desc: '标准 1×4P 2.54mm 直插排针，引出 3V3、SWDIO、SWCLK、GND 用于 WCH-Link / ST-Link 烧录与调试。',
  source:
    '通用 4 线 SWD 调试接口规范（1=3V3, 2=SWDIO, 3=SWCLK, 4=GND）与立创开源平台 CH32/STM32 开发板常用 2.54mm 4P 排针。',
  params: {},
  ports: [
    { name: '3V3', kind: 'power_in', voltage: 3.3, voltageMin: 1.8, voltageMax: 5.0 },
    { name: 'SWDIO', kind: 'swdio' },
    { name: 'SWCLK', kind: 'swclk' },
    { name: 'GND', kind: 'ground' },
  ],
  build(_params, alloc) {
    const j = alloc.ref('J');

    return {
      components: [
        { ref: j, lcsc: 'C124378', value: 'SWD-1x4P' },
      ],
      nets: [],
      ports: {
        '3V3': [`${j}.1`],
        SWDIO: [`${j}.2`],
        SWCLK: [`${j}.3`],
        GND: [`${j}.4`],
      },
      noConnect: [],
      rules: [],
    };
  },
};
