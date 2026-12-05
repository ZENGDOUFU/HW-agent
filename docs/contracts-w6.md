# W6 接口约定（2026-12-04，总调度定）：内置仿真模块 packages/sim

用户要求：不外接 ngspice / KiPI 等工具，在项目内自研仿真；开源项目只做学习参考。
**许可证红线**：KiPI（https://github.com/drewsum/KiPI）为 GPL-3.0，只允许阅读其公开文档（README、Solver Guide、教程）理解原理，**禁止阅读、复制或改写其源码**；ngspice 等同理。全部实现基于公开的物理公式与数值方法（教材级 MNA、牛顿迭代、后向欧拉/梯形积分、有限差分网格、共轭梯度），在 docs/sim.md 写明参考了哪些公开资料。
纯 Node CommonJS、零第三方依赖。

## 1. 电路仿真引擎 packages/sim/circuit（任务 S1）
```js
const { Circuit, simulateDC, simulateTransient } = require('<coreDir>/packages/sim/circuit');
const c = new Circuit();
c.add({ type: 'R', name: 'R1', nodes: ['a', 'b'], value: 1e3 });
c.add({ type: 'C', name: 'C1', nodes: ['b', '0'], value: 1e-6, ic: 0 });
c.add({ type: 'L', ... value });
c.add({ type: 'V', name: 'V1', nodes: ['a', '0'], value: 5 | { kind: 'pulse'|'pwl'|'sine', ... } });
c.add({ type: 'I', ... });
c.add({ type: 'D', name, nodes: [anode, cathode], model: { Is, n, Rs, Vz? } });    // LED 用更大 n 与 Is
c.add({ type: 'Q', name, nodes: [c, b, e], model: { polarity: 'npn'|'pnp', Is, Bf, Br } }); // Ebers-Moll
c.add({ type: 'SW', name, nodes: [a, b], control: (state) => boolean, Ron, Roff });          // 受控开关
c.add({ type: 'B', name, ... , stamp(ctx) });  // 行为元件接口：每步可读节点电压/内部状态，往 MNA 写受控源/电导
simulateDC(c, opts) → { ok, v: { node: volts }, i: { elem: amps }, iterations, error? }
simulateTransient(c, { tStop, tStep, maxStep, method: 'trap'|'be', record: [node|elem] }) →
  { ok, t: Float64Array, signals: { name: Float64Array }, stats: { steps, rejected }, error? }
```
要求：节点 '0' 为地；稀疏或稠密 LU（规模 ≤ 300 节点，稠密带部分主元即可）；非线性用牛顿迭代 + 结电压限幅；自适应步长（截断误差估计或牛顿不收敛时减步）；奇异矩阵给出清楚错误（浮空节点名）。
单测对照解析解：RC 充电、RL、LC 振荡周期、二极管正向压降、BJT 放大区 Ic≈Bf·Ib、半波整流。

## 2. 器件模型库与模块级分析 packages/sim/models + packages/sim/analyze（任务 S2）
- `buildSimCircuit(ir, { modules, process? })` → { circuit, probes, unsupported: [位号] }：按 IR 器件的 lcsc / value 把每个器件映射成仿真模型（电阻电容按 value 解析 E 系列与单位；LED 红/绿、S8050、LMC555（行为模型：阈值 1/3、2/3 VCC 比较器 + RS 锁存 + 放电管 + 输出电阻）、TP4056（行为：CC/CV 充电 + CHRG/STDBY 状态）、ME6211（行为 LDO：压差、限流）、USB-C 供电源（5V + 内阻）、锂电池（OCV + 内阻）、拨动开关（闭合）、连接器（直通）；MCU、传感器先用“电源脚恒流负载 + IO 高阻”简化模型）。映射不了的器件放进 unsupported，不得静默忽略。
- `analyzeDesign(ir, plan, { modules, durationS? })` → `{ ok, checks: [{ id, title, status: 'pass'|'fail'|'warn'|'skip', expected, measured, note }], waveforms: [{ id, title, unit, t, y }], unsupported }`
  模块级检查至少：555 实测频率/占空比 vs 方案参数（误差 ±15% 内 pass）；呼吸灯 LED 电流峰值/谷值/周期（应有明显渐亮渐暗，最大电流不超 LED 额定）；LDO 输出电压与压差；充电电流 vs PROG 设定；电源轨在负载下的电压。
- `renderWaveformSvg(waveforms, { width, height, theme })` → SVG 字符串（坐标轴、单位、中文标题，无脚本）。
- 依赖任务 S1 的接口；S1 未完成前用接口约定写代码，单测可用简化的假 Circuit。

## 3. PCB 电源完整性 packages/sim/pi（任务 S3）
- `readPcbGeometry({ driver, sessionId })`（在已打开的 PCB 会话内回读：走线（层、宽、两端坐标、网络）、过孔（坐标、孔径、网络）、铺铜填充多边形（层、网络）、焊盘（坐标、尺寸、层、网络、位号.引脚））—— 回读 API 以 docs/ref/api 与本机 doc api 为准。
- `solveDcIrDrop(geometry, { copperOz, sources: [{ net, at: '位号.引脚', voltage }], loads: [{ net, at, currentA }], gridMm: 0.25 })` → { ok, perNet: { [net]: { minV, maxDropMv, loads: [{ at, voltage, dropMv }], maxCurrentDensityAmm2, hotspots: [{ x, y, density }], vias: [{ x, y, currentA }] } } }
  方法：每层每个网络的铜（走线 + 铺铜）栅格化成方格，相邻同网格子之间按 薄层电阻 R□=ρ/t（铜 ρ=1.72e-8 Ω·m，t 按铜厚）建电导；过孔连接上下层对应格子（电阻按孔壁镀铜近似）；源节点固定电压、负载注入电流，稀疏对称正定方程用预条件共轭梯度求解。
- `estimateTemperatureRise(result, ...)`：按 IPC-2152/IPC-2221 近似给出走线与热点温升估计，并标“近似”。
- `renderPiHeatmapSvg(geometry, result, { net, layer })`：压降/电流密度热力图 SVG。
- 单测：均匀长条导体压降对照 R=R□·L/W；两条并联走线电流分配；过孔连接两层；网格收敛（0.5mm 与 0.25mm 结果相近）。

## 4. 接入（第二批，等 S1～S3 完成后再派）
流水线新增 stage 'sim'：电路仿真在 expandPlan 之后、建工程之前（早失败省时间）；电源完整性在 PCB 铺铜之后。结果进验收表（“电路仿真”“电源完整性”，初期不阻断）、审查材料、报告与界面波形/热力图。
