'use strict';

/**
 * 电源拨动开关模块（单刀双掷贴片拨动开关，接成单刀单掷串联通断）
 *
 * 实测引脚定义（JLCEDA Pro 4.1.123）：
 * - C128955（韩国韩荣 K3-1296S-E1，SMD 6.6x2.7mm，300mA/4V）：
 *   1, 2(公共端), 3 为电气触点；4, 5, 6, 7 为金属外壳固定脚
 */
module.exports = {
  id: 'power_switch',
  title: '电源拨动开关',
  desc: '贴片单刀双掷拨动开关（串联控制电源通断，额定 300mA，适合低功耗小板主电源开关）。',
  source:
    '韩国韩荣 K3-1296S-E1 规格书 (https://item.szlcsc.com/128955.html)；待确认：该开关额定电流 300mA、额定电压 4V，仅适用于低功耗小电流负载，外壳固定脚 4/5/6/7 当前悬空（noConnect）。',
  params: {},
  ports: [
    { name: 'IN', kind: 'power_in', voltageMin: 3.0, voltageMax: 5.5, currentMa: 300 },
    { name: 'OUT', kind: 'power_out', voltageMin: 3.0, voltageMax: 5.5, currentMa: 300 },
  ],
  build(_params, alloc) {
    const sw = alloc.ref('SW');
    return {
      components: [{ ref: sw, lcsc: 'C128955', value: 'K3-1296S-E1' }],
      nets: [],
      ports: {
        IN: [`${sw}.2`],
        OUT: [`${sw}.1`],
      },
      noConnect: [`${sw}.3`, `${sw}.4`, `${sw}.5`, `${sw}.6`, `${sw}.7`],
      rules: [],
    };
  },
};
