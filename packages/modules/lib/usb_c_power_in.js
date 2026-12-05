'use strict';

/**
 * USB-C 5V 供电输入模块（仅供电 6P 母座 + CC1/CC2 5.1kΩ 下拉电阻）
 *
 * 实测引脚定义（JLCEDA Pro 4.1.123 / lib_Device.getByLcscIds + getAllPinsByPrimitiveId）：
 * - C456012（SHOU HAN TYPE-C 6P，卧贴 SMD）：
 *   A9=VBUS, B9=VBUS, A12=GND, B12=GND, A5=CC1, B5=CC2, 7=EH(外壳固定脚)
 * - C23186（UNI-ROYAL 0603WAF5101T5E，5.1kΩ ±1% 0603）：1, 2
 */
module.exports = {
  id: 'usb_c_power_in',
  title: 'USB-C 5V 供电输入',
  desc: '6P USB Type-C 母座仅供电接口，内置 CC1/CC2 各 5.1kΩ 下拉电阻（符合 USB Type-C UFP/Sink 5V 取电规范），输出 5V VBUS 与 GND。',
  source:
    'USB Type-C Specification R2.0 Section 4.5.1.2 (Rd=5.1kΩ pull-down on CC1/CC2) & 立创开源平台通用 6P Type-C 供电电路 (https://oshwhub.com/)；外壳固定槽孔 7(EH) 设 noConnect（避免自动布线器在槽孔处打 GND 过孔触发 Hole-to-Hole DRC）。',
  params: {},
  ports: [
    { name: 'VBUS', kind: 'power_out', voltage: 5, currentMa: 500 },
    { name: 'GND', kind: 'ground' },
  ],
  build(_params, alloc) {
    const j = alloc.ref('J');
    const rCc1 = alloc.ref('R');
    const rCc2 = alloc.ref('R');

    return {
      components: [
        { ref: j, lcsc: 'C456012', value: 'TYPE-C-6P' },
        { ref: rCc1, lcsc: 'C23186', value: '5.1k' },
        { ref: rCc2, lcsc: 'C23186', value: '5.1k' },
      ],
      nets: [
        { name: 'CC1', pins: [`${j}.A5`, `${rCc1}.1`] },
        { name: 'CC2', pins: [`${j}.B5`, `${rCc2}.1`] },
      ],
      ports: {
        VBUS: [`${j}.A9`, `${j}.B9`],
        GND: [`${j}.A12`, `${j}.B12`, `${rCc1}.2`, `${rCc2}.2`],
      },
      noConnect: [`${j}.7`],
      rules: ['usb_c_cc_pulldown_5k1'],
    };
  },
};
