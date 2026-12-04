'use strict';

/**
 * SHT40-AD1B I2C 温湿度传感器模块
 *
 * 料号实测（JLCEDA Pro / lib_Device.search）：
 * - C2909890：SHT40-AD1B-R2（DFN-4_L1.5-W1.5-P0.8-TL-EP，Sensirion 瑞士盛思锐，I2C 地址 0x44）
 *   引脚：1=SDA, 2=SCL, 3=VDD, 4=VSS(GND)
 * - C14663：100nF 0603 去耦电容
 * - C23162：4.7kΩ 0603 上拉电阻
 */
module.exports = {
  id: 'sensor_sht40',
  title: 'SHT40 温湿度传感器',
  desc: '基于 Sensirion SHT40-AD1B (I2C 地址 0x44) 的高精度数字温湿度传感器模块，含 100nF 去耦电容及可选 SDA/SCL 4.7kΩ 上拉电阻。',
  source:
    'Sensirion SHT4x Datasheet Typical Application Circuit (https://sensirion.com/products/catalog/SHT40，100nF VDD 去耦 + 4.7kΩ I2C 上拉)；同一 I2C 总线仅需一组上拉电阻。',
  params: {
    pullups: {
      type: 'boolean',
      default: true,
      desc: '是否包含 SDA/SCL 4.7kΩ 上拉电阻到 VDD（同一总线挂载多个 I2C 器件时仅需保留一组）',
    },
  },
  ports: [
    { name: 'VDD', kind: 'power_in', voltage: 3.3, voltageMin: 1.08, voltageMax: 3.6 },
    { name: 'GND', kind: 'ground' },
    { name: 'SDA', kind: 'i2c_sda' },
    { name: 'SCL', kind: 'i2c_scl' },
  ],
  build(params, alloc) {
    const u = alloc.ref('U');
    const cDec = alloc.ref('C');
    const pullups = params.pullups !== false;

    const components = [
      { ref: u, lcsc: 'C2909890', value: 'SHT40-AD1B' },
      { ref: cDec, lcsc: 'C14663', value: '100nF' },
    ];

    const vddPins = [`${u}.3`, `${cDec}.1`];
    const gndPins = [`${u}.4`, `${cDec}.2`];
    const sdaPins = [`${u}.1`];
    const sclPins = [`${u}.2`];

    if (pullups) {
      const rSda = alloc.ref('R');
      const rScl = alloc.ref('R');
      components.push(
        { ref: rSda, lcsc: 'C23162', value: '4.7k' },
        { ref: rScl, lcsc: 'C23162', value: '4.7k' }
      );
      vddPins.push(`${rSda}.1`, `${rScl}.1`);
      sdaPins.push(`${rSda}.2`);
      sclPins.push(`${rScl}.2`);
    }

    return {
      components,
      nets: [],
      ports: {
        VDD: vddPins,
        GND: gndPins,
        SDA: sdaPins,
        SCL: sclPins,
      },
      noConnect: [],
      rules: ['sht40_decoupling_100nf'],
    };
  },
};
