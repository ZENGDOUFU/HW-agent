'use strict';

/**
 * 2P 锂电池接口模块（JST PH2.0 直插 2P 座）
 *
 * 实测引脚定义（JLCEDA Pro 4.1.123）：
 * - C131337（JST B2B-PH-K-S(LF)(SN)，PH2.0 1x2P 直插）：1, 2
 */
module.exports = {
  id: 'battery_connector',
  title: 'PH2.0 2P 锂电池座',
  desc: '2.0mm 间距 JST PH2.0 2P 直插电池接口，用于接入单节 3.7V/4.2V 锂电池。',
  source:
    'JST PH 系列标准 2P 电池座 (https://item.szlcsc.com/131337.html)；待确认：市面 PH2.0 成品锂电池存在两种正负极线序，打样前需按实物电池核对 1=BAT / 2=GND 极性。',
  params: {},
  ports: [
    { name: 'BAT', kind: 'power_io', voltage: 3.7, voltageMin: 3.0, voltageMax: 4.2, currentMa: 500 },
    { name: 'GND', kind: 'ground' },
  ],
  build(_params, alloc) {
    const j = alloc.ref('J');
    return {
      components: [{ ref: j, lcsc: 'C131337', value: 'PH2.0-2P' }],
      nets: [],
      ports: {
        BAT: [`${j}.1`],
        GND: [`${j}.2`],
      },
      noConnect: [],
      rules: [],
    };
  },
};
