'use strict';

/**
 * 555 方波驱动的呼吸灯模块（RC 积分 + NPN 三极管射极跟随 + LED + 限流电阻）
 *
 * 工作原理：
 *   IN 接入 555 输出方波（或低频 PWM），经 R_int(10kΩ) + C_int(47uF) 积分成缓升缓降的三角/指数波形
 *   （时间常数 τ = R * C = 10k * 47uF = 0.47s），送入 NPN 三极管 Q(S8050) 基极做射极跟随驱动：
 *   VCC -> Q.C(3), Q.E(2) -> R_lim(330Ω) -> LED.A(1) -> LED.K(2) -> GND
 *
 * 实测引脚定义（JLCEDA Pro 4.1.123）：
 * - C2146（CJ S8050 J3Y SOT-23）：1=B(基极), 2=E(发射极), 3=C(集电极)
 * - C2286（KT-0603R 红灯）：1=A(阳极), 2=K(阴极)
 * - C72043（EVERLIGHT 19-217/GHC 绿灯）：2=A(阳极), 1=C(阴极)
 */
const LED_MAP = {
  red: { lcsc: 'C2286', value: 'LED Red', anodePin: '1', cathodePin: '2' },
  green: { lcsc: 'C72043', value: 'LED Green', anodePin: '2', cathodePin: '1' },
};

module.exports = {
  id: 'led_breathing',
  title: 'RC 积分呼吸灯驱动',
  desc: '将低频方波经 RC 积分滤波后，通过 NPN 三极管（S8050）射极跟随平滑驱动 LED 实现渐亮渐暗呼吸效果。',
  source:
    '经典 555 呼吸灯 RC 积分 + NPN 射极跟随驱动电路（立创开源平台通用 555 呼吸灯工程 https://oshwhub.com/）；时间常数 τ=10kΩ×47μF≈0.47s。',
  params: {
    color: {
      type: 'string',
      default: 'red',
      enum: ['red', 'green'],
      desc: '呼吸灯 LED 颜色（red 或 green）',
    },
  },
  ports: [
    { name: 'IN', kind: 'signal_in' },
    { name: 'VCC', kind: 'power_in', voltageMin: 3.0, voltageMax: 5.5 },
    { name: 'GND', kind: 'ground' },
  ],
  build(params, alloc) {
    const led = LED_MAP[params.color] || LED_MAP.red;

    const rInt = alloc.ref('R');
    const cInt = alloc.ref('C');
    const q = alloc.ref('Q');
    const rLim = alloc.ref('R');
    const d = alloc.ref('D');

    return {
      components: [
        { ref: rInt, lcsc: 'C25804', value: '10k' },
        { ref: cInt, lcsc: 'C16780', value: '47uF' },
        { ref: q, lcsc: 'C2146', value: 'S8050' },
        { ref: rLim, lcsc: 'C23138', value: '330R' },
        { ref: d, lcsc: led.lcsc, value: led.value },
      ],
      nets: [
        { name: 'RAMP_B', pins: [`${rInt}.2`, `${cInt}.1`, `${q}.1`] },
        { name: 'EMITTER', pins: [`${q}.2`, `${rLim}.1`] },
        { name: 'LED_A', pins: [`${rLim}.2`, `${d}.${led.anodePin}`] },
      ],
      ports: {
        IN: [`${rInt}.1`],
        VCC: [`${q}.3`],
        GND: [`${cInt}.2`, `${d}.${led.cathodePin}`],
      },
      noConnect: [],
      rules: [],
    };
  },
};
