# 内置仿真模块（packages/sim）

本项目内置的仿真模块采用纯 Node.js CommonJS、零第三方依赖自研实现，不外接 ngspice 或 KiPI 等外部二进制或 GPL 源码。

## 1. 电路仿真引擎（packages/sim/circuit）

### 1.1 数值方法与模型

- **改进节点分析法（MNA）**：以参考地 `'0'` 为基准，将节点电压与电压源/电感支路电流统一装入增广线性方程组 $Ax = b$。
- **线性求解器**：采用扁平 `Float64Array` 存储的稠密 LU 分解（带部分主元选主元），复用矩阵与向量缓冲区；对线性电路在步长与积分方法不变时复用 LU 分解以加速瞬态仿真。发生奇异时通过从地节点 `'0'` 出发的图连通性扫描（BFS）定位并报出可能浮空的节点名。
- **非线性直流与瞬态迭代**：采用牛顿-拉夫逊法（Newton-Raphson）线性化非线性器件；对 PN 结电压实施对数阻尼限幅（pnjlim 思路）与指数线性外推防止数值溢出。直流分析不收敛时自动依次启用 `gmin` 步进与源步进后备策略。
- **半导体与行为器件**：
  - 二极管 `D`：Shockley 方程 + 可选串联电阻 `Rs`（自动插入内部节点）+ 可选齐纳反向击穿 `Vz`。
  - 双极结型晶体管 `Q`：Ebers-Moll 传输型模型，支持 `npn` 与 `pnp`。
  - 受控开关 `SW`：按用户回调 `control(state)` 在 `Ron`/`Roff` 间切换。
  - 行为元件 `B`：提供 `stamp(ctx)` 接口（`t`、`dt`、`isDC`、`v(node)`、`addConductance`、`addCurrentSource`、`addVCCS`、`addVoltageSource`、`onCommit`），并支持在每个被接受的时间步结束后提交内部状态（`commit` / `onCommit`）。
- **瞬态积分与步长控制**：
  - 支持梯形法（`trap`，默认）与后向欧拉法（`be`）；在 `t = 0` 后第一步及断点后第一步自动使用一次后向欧拉以抑制梯形法数值振铃。
  - 支持基于牛顿失败减半与二阶差分局部截断误差（LTE）估计的自适应步长，以及 `pulse` 边沿与 `pwl` 顶点的断点对齐。

### 1.2 参考的公开资料

本引擎全部公式与算法均基于公开教材与经典文献自主推导实现，未阅读或引用任何 GPL 仿真器源码：

1. Ho, C.-W., Ruehli, A. E., & Brennan, P. A. (1975). *The Modified Nodal Approach to Network Analysis*. IEEE Transactions on Circuits and Systems.
2. Nagel, L. W. (1975). *SPICE2: A Computer Program to Simulate Semiconductor Circuits*. University of California, Berkeley (ERL-M520) — 公开的伴随模型、牛顿迭代、PN 结对数限幅思想与梯形积分原理。
3. Najm, F. N. (2010). *Circuit Simulation*. Wiley-IEEE Press — MNA 建阵、直流收敛辅助（gmin/源步进）与瞬态步长控制教材方法。
4. Sedra, A. S., & Smith, K. C. *Microelectronic Circuits* — 二极管 Shockley 方程与 BJT Ebers-Moll 传输型模型。

### 1.3 已知限制

- **规模定位**：当前采用稠密 LU 分解，面向中小规模电路（≤ 300 节点）；超大规模网表（数千节点以上）需后续替换为稀疏 LU。
- **器件二级效应**：二极管与 BJT 目前未包含结电容（Cjo/Cje/Cjc）、厄利效应（Early voltage）及温度漂移，主要用于功能级与模块级波形验证。
- **行为元件电压源**：若 `B` 元件未声明 `branches` 数量而直接调用 `ctx.addVoltageSource`，将退化为大电导（$10^6\text{ S}$）诺顿等效源；需要理想零内阻电压源时应在元件配置中显式声明 `branches: N`。


## 2. 器件模型与模块分析（packages/sim/models + packages/sim/analyze）

### 2.1 器件模型库（`packages/sim/models/`）

`buildSimCircuit(ir, opts)` 按 IR 中器件的 LCSC 料号与 `value` 字段将网表映射为 `packages/sim/circuit` 的 `Circuit` 对象，并输出 `probes`（关键节点/电阻探针）与 `unsupported`（无法映射的位号列表，绝不静默忽略）：

| 模型 ID | 适用器件 / LCSC | 参数来源（手册典型值） | 近似说明 |
|---|---|---|---|
| `resistor` / `capacitor` / `inductor` | 阻容感（含 `value` 解析 `10k`、`4.7kΩ`、`330R`、`4R7`、`100nF`、`47μF` 等） | IR 标称值 / E 系列料号表 | 理想线性元件，忽略寄生与温漂 |
| `led_red` / `led_green` | `C2286` (KT-0603R)、`C72043` (19-217/GHC) | 红灯 $V_f\approx2.0\text{V}@20\text{mA}$、绿灯 $V_f\approx2.2\text{V}@20\text{mA}$，$I_{f,\max}=25\text{mA}$ | Shockley 二极管 + 串联体电阻 $R_s$ 拟合 |
| `bjt_s8050` | `C2146` (CJ S8050 J3Y) | $h_{FE}=200\sim350$ 取中值 275 | 简化 Ebers-Moll 模型，忽略结电容与 Early 效应 |
| `timer_lmc555` / `timer_ne555` | `C90760` (LMC555)、`C46749` (NE555P) | TI 手册 1/3 & 2/3 $V_{CC}$ 阈值、内部 3×分压（CMOS 100kΩ / Bipolar 5kΩ） | 行为级比较器 + RS 锁存器（`onCommit` 翻转）+ 输出/放电管电阻 |
| `charger_tp4056` | `C16581` (TP4056-42) | 南京拓微手册 $I_{BAT}=1200/R_{PROG}$、浮充 4.2V、涓流 2.9V | 行为级 CC/CV + 开漏 `CHRG#`/`STDBY#`，不模拟热调节与计时器 |
| `ldo_me6211` | `C82942` (ME6211C33M5G-N) | 南京微盟手册 $V_{out}=3.3\text{V}$、压差 ~100mV@100mA、限流 500mA | 行为级压控稳压源 + 输出内阻，忽略 PSRR 频响 |
| `usb_c_power` / `battery_ph2` | `C456012` (Type-C 6P)、`C131337` (PH2.0) | USB 5.0V + 50mΩ 内阻；锂电池 OCV 3.7V + 100mΩ 内阻 | 恒定电压源串联内阻，CC 下拉电阻按原拓扑保留 |
| `power_switch` | `C128955` (K3-1296S-E1) | 接触电阻 ≤50mΩ | 默认闭合（50mΩ），可配置断开 |
| `mcu_ch32v203` / `sensor_sht40` | `C3001172` (CH32V203)、`C2909890` (SHT40) | CH32V203 典型 15mA；SHT40 典型 0.5mA | 电源脚简化为平滑恒流负载，IO 视为高阻 |
| `connector_passive` / `crystal_passive` | `C124378` (SWD 排针)、`C115962` (晶振) | 标准无源直通/高阻 | 不阻塞直流与低频瞬态求解 |

### 2.2 模块级分析与波形 SVG（`packages/sim/analyze/`）

- `analyzeDesign(ir, plan, opts)`：自动识别 `plan.modules`，执行直流工作点与瞬态仿真（555 场景自动按 `4 / freqHz` 选取时长，支持 `durationS` / `maxDurationS` / `timeoutMs` 保护），产出：
  - 电源轨电压（`VBUS`、`BAT`、`3V3`）
  - LDO 输出电压（3.3V ±5%）与压差
  - TP4056 充电电流 vs `R_PROG` 设定值与 `CHRG#` 状态
  - 555 实测频率与占空比（频率相对误差 ≤15% 为 `pass`）
  - 呼吸灯 LED 电流峰谷值、起伏幅度与周期（且峰值不超过 25mA 额定值）
- `renderWaveformSvg(waveforms, { width, height, theme })`：纯 SVG 输出（无 `<script>`、无外链），内置保极值下采样（≤2000 点），支持 `light` / `dark` 两套主题与中文标题/单位。


## 3. 电源完整性（packages/sim/pi）

### 3.1 模块结构与接口

- `readPcbGeometry({ driver, sessionId })`（`packages/sim/pi/geometry.js`）：在已打开的嘉立创 EDA PCB 会话内通过 `driver.invoke` 回读板框、铜层走线（层、宽、两端坐标、网络）、过孔（坐标、孔径、外径、网络）、铺铜填充多边形（`getCopperRegion().getState_PourFills()` 的 `complexPolygon`，自动解析外轮廓与挖空洞并换算为 mm）、焊盘（坐标、尺寸、层、网络、所属器件位号与引脚号）。
- `solveDcIrDrop(geometry, opts)`（`packages/sim/pi/solver.js`）：
  - 按网络在各铜层上建立规则网格（默认 `gridMm = 0.25`，可调），对铺铜多边形、走线（带亚像素横向覆盖率以消除离散宽度跳变）、焊盘与过孔进行栅格化。
  - 同层相邻铜格之间按铜薄层电阻 $R_\square = \rho / t$（默认 $\rho = 1.72\times 10^{-8}\ \Omega\cdot\text{m}$，$1\text{ oz} \approx 35\ \mu\text{m}$）建立电导；过孔与通孔焊盘按孔壁镀铜圆筒（默认镀铜厚 $25\ \mu\text{m}$、板厚 $1.6\ \text{mm}$）近似电阻连接上下层对应格子。
  - 源端焊盘格子施加 Dirichlet 固定电压，负载端焊盘格子均匀注入负载电流；求解前执行 BFS 连通性检查，若负载与源不在同一连通铜区则明确报错。
  - 自研 CSR 稀疏矩阵与 Jacobi 预条件共轭梯度法（PCG）求解对称正定线性方程组，输出每个负载点的电压与压降（mV）、全网最低电压与最大压降、最大电流密度（A/mm²）及热点坐标、各过孔电流（A）。
- `estimateTemperatureRise(result, opts)`（`packages/sim/pi/thermal.js`）：基于 IPC-2221 经验公式 $I = k \cdot \Delta T^{0.44} \cdot A^{0.725}$ 估算温升（标明“近似”，未计入大面积铺铜散热，结果偏保守）。
- `renderPiHeatmapSvg(geometry, result, { net, layer, mode, width, height, title })`（`packages/sim/pi/heatmap.js`）：生成纯 SVG 热力图（无 `<script>`、无外部资源链接），支持直流压降（`mV`）与电流密度（`A/mm²`）两种着色模式，含板框、源/负载/过孔标记、色标图例与中文标题。

### 3.2 参考的公开资料

本模块全部数值方法与物理公式均基于公开教材与标准公式自主实现，未阅读或引用任何 GPL 仿真器源码：

1. KiPI 公开文档 *Solver Guide*（https://drewsum.github.io/KiPI/solver-guide.html）— 仅用于理解有限差分网格法与直流压降建模思路。
2. Saad, Y. (2003). *Iterative Methods for Sparse Linear Systems* — CSR 稀疏矩阵存储与 Jacobi 预条件共轭梯度法（PCG）。
3. IPC-2221A / IPC-2152 公开经验公式 — 印制板走线载流与温升近似估算。

## 4. 设计流水线接入（W6 第 4 节）

- **阶段与时机**：流水线与编排层新增 `stage: 'sim'` 进度事件（`status: 'running' | 'done' | 'failed'`，`data` 带摘要）：
  - **电路仿真**：在 `expandPlan` 之后、建工程之前执行 `runCircuitSim({ ir, plan, runDir })`，落盘 `runDir/sim/circuit.json` 及各波形浅/深色 SVG（`*-light.svg` / `*-dark.svg`）。
  - **电源完整性（PI）**：在 PCB 铺铜之后同一会话内执行 `runPiSim`，回读 PCB 几何并求解各电源轨（`VBUS`/`BAT`/`3V3` 等）压降与温升估计，落盘 `runDir/sim/pi.json` 与 `runDir/sim/pi-<网络>-light.svg` / `-dark.svg`。
- **验收表与阈值**：
  - 「电路仿真」：所有 `checks` 为 `pass` 才通过，有 `fail` 则失败，`unsupported` 非空时写明。
  - 「电源完整性」：每个负载压降 `< 电源电压 × PI_MAX_DROP_RATIO`（`0.03`，即 3%）且温升估计 `< PI_MAX_TEMP_RISE_C`（`10°C`）为通过。
  - 初期均**不阻断导出**；仿真异常（求解失败/超时）只记“未执行：原因”，不得导致整个设计失败；失败项自动进入审查材料与返工意见。
- **电流密度计算说明**：`solveDcIrDrop` 直接基于电位梯度 $J = \sigma |\nabla V| = g_\square |\Delta V| / (h \cdot t)$ 计算格子电流密度，避免亚像素边缘格子（`cov << 1`）除以 `cov` 导致的数值放大。


### 2.3 声明式模块通用仿真模板（W8，`packages/sim/models/templates.js`）

`buildSimCircuit` 与 `catalog.js` 现已接入通用行为仿真模板，用于对声明式 JSON 模块（`format: "lceda-agent/module@1"`）的主芯片执行直流/瞬态行为级仿真：

- **模板清单（9 类）**：
  - `ldo`：低压差线性稳压器（支持 `vout`、`dropoutMv`、`iqUa`、`ilimMa`、`vCeHigh`）
  - `buck` / `boost`：降压/升压开关稳压器理想平均模型（满足功率守恒 $I_{in} = P_{out} / (\eta \cdot V_{in}) + I_q$，支持 `vout`、`efficiency`、`ilimMa`、`iqUa`）
  - `charger_linear`：线性锂电充电 IC（支持 `vFloat`、`kProg` / `ichargeMa`、`vTrickle`、CC/CV 切换与 `PROG` 接地电阻自动反查）
  - `load_const`：恒流供电负载（支持 `iqMa` / `iqUa` / `vMin`）
  - `opamp_ideal`：理想运放（高阻输入 + 轨到轨输出钳位）
  - `switch`：二态电阻开关（`rOn` / `rOff` / `closed`）
  - `diode_generic`：通用二极管（由 `vf@ifMa` 反推 Shockley 参数 `Is`）
  - `mosfet_switch`：MOSFET 开关（支持 `nmos` / `pmos`、`rdson`、`vth` 平滑切换）
- **无 `sim` 降级策略**：若声明式模块未提供 `sim` 字段，编译与建图时自动降级为 `load_const` 并在 `warnings` 与 `probes.loads` 中标注“仅供电负载”。
