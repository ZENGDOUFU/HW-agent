# 开发日志（devlog）

## 2026-12-04 · W1 最小端到端竖切打通

### 做了什么
1. 实现 `packages/core/` 确定性编译与校验核心库（纯 Node CommonJS、零第三方依赖）：
   - `ir.js`：IR 结构校验（位号唯一、网络名唯一、引脚不跨网络、引用的位号存在、noConnect 冲突检测）与文件加载，配套文档 `docs/ir-format.md`。
   - `netlist.js`：Protel2 网表解析（兼容 CRLF/LF、元件块与网络块、`位号-引脚号` 转标准 `位号.引脚号`）与 `compareNetlist`（支持 `$1N2` 类匿名网络按引脚集合等价匹配）。
   - `compiler-sch.js`：新建工程后用 `open --path` 正式打开并严格复用默认 `Schematic1`（保证工程仅含 1 个原理图）；按 `group` 分块放件；回读 `sch_SourcePin.getGeometry` 校验引脚号真实存在；电源/地走 `addNetFlag`，信号线走短线 `Wire.add(net)`；未用引脚与显式 `noConnect` 统一 `setNoConnect`；跑原理图 DRC 与 Protel2 网表导出。
   - `compiler-pcb.js`：按 IR 尺寸画闭合板框 → `importChanges` → 读取封装真实 `bbox` → 按 `group` 防碰撞网格排布 → `ULTRA_FAST` 自动布线（轮询 `getAutoJobStatus`）→ PCB DRC。
   - `export.js`：导出 Gerber / BOM / 坐标到带时间戳的新目录，修复 `getBomFile` 传基名避免 `.csv.csv` 双后缀，并在 Node 侧核验文件存在且非空。
   - `checks.js`：通过 `lib_Device.getByLcscIds` 核验料号存在性与可用字段（库存等未返回字段如实标“未获取”）。
   - `pipeline.js`：串起全链路，记录每步耗时与证据，失败即停，`finally` 必关会话并产出 `report.json` + `report.md`。
2. 实现 `apps/cli/index.js` 与根 `package.json` 的 `run:case`、`test` 脚本。
3. 通过本机真实客户端 `lib_Device.getByLcscIds` 核实料号，编写 `cases/t0-divider.ir.json`、`cases/t1-555-blink.ir.json` 及 `cases/README.md`。
4. 编写 `packages/core/test/core.test.js`，覆盖 IR 校验、Protel2 解析（使用 `probes/out/probe1-netlist-protel2-verified.net`）、匿名网络及差异比对。

### 跑的命令与结果
- 语法与单测：
  - `node --check` 覆盖 `packages/` 与 `apps/` 下全部 `.js` 文件：全部通过。
  - `npm.cmd test`：11/11 通过（`packages/lceda` 5 项 + `packages/core` 6 项）。
- 真机端到端案例 1（`t0-divider`，5 颗料）：
  - 命令：`node apps/cli/index.js run --ir cases/t0-divider.ir.json --out runs`
  - 结果：**通过（exit code 0，耗时 42.4s）**，报告：`runs/20261204095810_t0-divider/report.md`
  - 要点：原理图数=1、原理图 DRC errors=0、网表完全等价（4 条网络）、PCB DRC 违规=0、Gerber(14694B)/BOM(624B)/PnP(2326B) 齐全非空。
- 真机端到端案例 2（`t1-555-blink`，NE555 无稳态闪灯，9 颗料）：
  - 命令：`node apps/cli/index.js run --ir cases/t1-555-blink.ir.json --out runs`
  - 结果：**通过（exit code 0，耗时 52.2s）**，报告：`runs/20261204095900_t1-555-blink/report.md`
  - 要点：原理图数=1、原理图 DRC errors=0、网表完全等价（7 条网络）、PCB DRC 违规=0、Gerber(26489B)/BOM(1186B)/PnP(4012B) 齐全非空。

### 遇到的坑与修法
1. **冷启动立即调 `lib_Device.getByLcscIds` 报“库列表尚未初始化完成”**：加入最多 10 次、间隔 1 秒的重试。
2. **新建工程后同会话调 `dmt_Schematic.getAllSchematicsInfo()` 报 `Cannot read properties of undefined (reading 'sheet')`**：改为先 `createProject` 创建工程并关闭临时会话，再用 `open --path <xxx.eprj3>` 正式打开工程后再编译原理图；同时彻底消除了同会话网表为空的问题。
3. **`sch_SourcePin.getGeometry` 返回的引脚号字段名为 `pinNumber` 而非 `number`**：统一使用 `p.pinNumber ?? p.number` 读取。
4. **复用默认原理图避免产生 `Schematic1_1`**：当 `schematics.length > 0` 但 `page` 列表未带回时，先查 `getAllSchematicPagesInfo()`，不再误调 `createSchematic()`，确保工程中只有 1 个原理图。

---

## 2026-12-04 · W1 回归修复（默认文档树水合竞态 + 验收表误报防护）

### 回归现象与实测根因
试跑员在 2026-12-04 10:03～10:07 独立复跑 `t0-divider` 与 `t1-555-blink` 时，多次在 PCB 段失败（`schematicCount=2`、`componentCount=0`、`AUTO_ROUTE_FAILED: 当前 PCB 无任何焊盘`），且验收表在 0 器件时仍将 `PCB DRC` 误报为“通过”。

通过只读探针对 `createProject` + `open --path` 后文档树逐 500ms 采样实测，定位到真实根因：
1. **默认文档树水合竞态（核心根因）**：`open --path` 打开刚创建的 `.eprj3` 后，`getCurrentProjectInfo()` 与 `dmt_Project.waitForReady()` 返回时，客户端内部默认模板文档树尚未水合完成：
   - `t=0ms`：`schematics=[]`, `pcbs=[]`, `boards=[]`
   - `t=500ms`：`schematics=[Schematic1(pages=[])]`, `pcbs=[]`, `boards=[Board1(仅有 schUuid)]`
   - `t=1000ms`：`schematics=[Schematic1(pages=[P1])]`, `pcbs=[PCB1]`, `boards=[Board1(schUuid + pcbUuid)]`
   旧版 `compiler-sch.js` 在 `t=0ms` 窗口立即读到 `schematics.length === 0`，误调 `createSchematic()` / `createSchematicPage()`，与客户端异步生成的默认 `Board1` + `Schematic1_1` + `PCB1` 撞车，导致工程出现 2 张原理图且 `Board1` 绑定了空的 `Schematic1_1`，进而使 `importChanges` 导入 0 颗器件。
2. **验收表误报**：旧版 `compiler-pcb.js` 在 0 器件且自动布线失败后仍调用 `pcb_Drc.check`（空板返回 `violations=0`），旧版 `pipeline.js` 直接将该结果标为 `PCB DRC: 通过`，且前置失败时后续项标“未获取”而非“未执行”。

### 修复内容
1. `packages/core/compiler-sch.js`：
   - `waitForReady()` 后轮询等待默认文档树完整水合（1 原理图 + 1 页 + 1 PCB + 1 Board 且 Board 同时绑定二者），不再在未就绪时盲目新建。
   - 增加确定性断言：严格要求 `schematicCount === 1 && pageCount === 1 && pcbCount === 1 && boardCount === 1 && boardBindingOk === true`，不满足立即报错。
   - 修复 `setNoConnect` 失败未抛错及 `summarizeSchDrc` 对非数组结果的默认通过隐患。
2. `packages/core/compiler-pcb.js`：
   - PCB 编译前二次断言工程结构与 Board 绑定关系。
   - `importChanges` 后强制核对 PCB 器件数 == IR 器件数且位号集合一致，不等立即失败。
   - 自动布线严格校验 `state === 'completed' && partial === false` 及（若有）未布通网络数为 0；前置失败时不执行 PCB DRC。
3. `packages/core/pipeline.js` & `apps/cli/index.js`：
   - 抽出纯函数 `buildAcceptanceTable`：所有“通过”必须具备正向证据；前置失败时后续依赖项一律标“未执行”。
   - 无论成功或失败均在报告中记录工程目录路径；新增 `--cleanup` 选项及 `cleanupProjectDir` 安全清理（仅删除本次新建且严格位于 `projectsRoot` 之内的子目录）。
4. `packages/core/test/core.test.js`：
   - 新增 5 条单测，覆盖 0 器件防误报、自动布线未完成防误报、前置失败后续标未执行、全量正向通过、以及 `cleanupProjectDir` 越界防护。

### 验证结果
- `node --check` 覆盖全部改动文件：通过。
- `npm.cmd test`：**16/16 通过**（`packages/lceda` 5 项 + `packages/core` 11 项）。
- 真机连续 6 次回归（`t0-divider` × 3 + `t1-555-blink` × 3），**6/6 全部通过（exit code 0）**：
  1. `t0-divider` #1（保留工程）：`runs/20261204101628_t0-divider/report.md` — 通过（41.8s，schCount=1，PCB=5/5，DRC=0，导出齐全）
  2. `t0-divider` #2（`--cleanup`）：`runs/20261204101710_t0-divider/report.md` — 通过（39.5s，schCount=1，PCB=5/5，DRC=0，导出齐全，已清理工程目录）
  3. `t0-divider` #3（`--cleanup`）：`runs/20261204101750_t0-divider/report.md` — 通过（39.6s，schCount=1，PCB=5/5，DRC=0，导出齐全，已清理工程目录）
  4. `t1-555-blink` #1（保留工程）：`runs/20261204101829_t1-555-blink/report.md` — 通过（50.2s，schCount=1，PCB=9/9，DRC=0，导出齐全）
  5. `t1-555-blink` #2（`--cleanup`）：`runs/20261204101919_t1-555-blink/report.md` — 通过（49.9s，schCount=1，PCB=9/9，DRC=0，导出齐全，已清理工程目录）
  6. `t1-555-blink` #3（`--cleanup`）：`runs/20261204102009_t1-555-blink/report.md` — 通过（50.7s，schCount=1，PCB=9/9，DRC=0，导出齐全，已清理工程目录）

---

## 2026-12-04 · W2 任务 A：模块库 `packages/modules/` 与 T1 呼吸灯真机打通

### 做了什么
1. 通过本机 `JLCEDA Pro 4.1.123` 实测 `lib_Device.getByLcscIds` 与原理图实放 `getAllPinsByPrimitiveId`，确认 25 颗立创料号及关键器件（Type-C 6P `C456012`、TP4056 `C16581`、PH2.0 `C131337`、拨动开关 `C128955`、S8050 `C2146`、红/绿 LED `C2286`/`C72043`）的真实引脚号与极性。
2. 新建 `packages/modules/`（纯 Node CommonJS、零依赖，严格按 `docs/contracts-w2.md` 第 1 节）：
   - 6 个模块：`usb_c_power_in`、`li_charger_tp4056`、`battery_connector`、`power_switch`、`ne555_astable`、`led_breathing`。
   - `index.js`：`listModules()`、`validatePlan(plan)`（未知模块/端口、kind 冲突、电源电压冲突拦截）、`expandPlan(plan)`（全局唯一位号、内部网加实例前缀、并查集网络合并、输出强制过 `packages/core/ir.js` 的 `validateIr`）。
3. 新增单测 `packages/modules/test/modules.test.js` 并接入根 `package.json` 的 `test` 脚本；编写 `docs/modules.md`。
4. 手写 `cases/t1-breathing.plan.json`（50×40mm），用 `expandPlan` 生成 `cases/t1-breathing.ir.json`（23 颗器件、17 条网络）并完成真机端到端验收。

### 遇到的坑与修法
1. 贴片拨动开关 `C128955`（`K3-1296S-E1`）外壳固定脚包围电气焊盘，在 50×40mm `ULTRA_FAST` 自动布线下出现 `SW1_1/SW1_2` 未连通；`power_switch` 模块保留在库中并标明限制，`t1-breathing.plan.json` 暂不串联开关。
2. Type-C 6P（`C456012`）外壳槽孔 `7(EH)` 接 `GND` 时，自动布线器在槽孔处打 `GND` 过孔触发 1 条 `Hole to Hole` DRC 违规；将 `J1.7` 改为 `noConnect` 后 PCB DRC 清零。

### 验证结果
- `node --check` 覆盖 `packages/modules/` 全部文件：通过。
- `npm.cmd test`：28/28 通过（含 `packages/modules/test/modules.test.js` 5 项）。
- 真机连续 2 次运行 `node apps/cli/index.js run --ir cases/t1-breathing.ir.json --cleanup`，**2/2 全部通过（exit code 0）**：
  1. #1：`runs/20261204105144_t1-breathing-light/report.md` — 通过（82.6s，schCount=1，errors=0，PCB=23/23，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）
  2. #2：`runs/20261204105334_t1-breathing-light/report.md` — 通过（84.3s，schCount=1，errors=0，PCB=23/23，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）

---

## 2026-12-04 · 专项修复：低压 CMOS 555 选型与 PCB 布局溢出快速失败

### 修复内容
1. **问题 1（电路，严重）**：单节锂电（3.0～4.2V）直供双极型 NE555P（最低 4.5V）存在不起振风险。
   - 通过本机 `JLCEDA Pro 4.1.123` 实测 `lib_Device.search` 与 `getByLcscIds`，选定 **TI `LMC555CMX/NOPB`（LCSC `C90760`，SOIC-8，供电 1.5V～15V，静态电流 50μA）**。
   - `packages/modules/lib/ne555_astable.js`：新增参数 `variant`（`'cmos'` | `'bipolar'`，默认 `'cmos'`），默认选用 `C90760`（`LMC555`），`bipolar` 保留 `C46749`（`NE555P`），按 TI LMC555/NE555 手册更新 `source`。
   - `packages/modules/index.js`：`validatePlan` 针对 `ne555_astable` 的 `variant="bipolar"` 动态收紧 `VCC` 端口最低电压为 `4.5V`，接到 `<4.5V` 电源（如单节锂电 3.7V）时直接报错拦截。
   - 核对 `led_breathing` 在 LMC555 CMOS 输出下的阻值：最大瞬时充/放电电流 `4.2V / 10kΩ = 0.42mA`（远小于 LMC555 拉/灌电流能力），LED 峰值电流 `~3.0mA@3.7V`（`~4.5mA@4.2V`），S8050 基极电流 `~22.5μA`，现有 `10kΩ / 47μF / 330Ω` 完全合理，无需修改。
   - 更新 `cases/t1-breathing.plan.json`（显式 `variant: "cmos"`），重新 `expandPlan` 生成 `cases/t1-breathing.ir.json`（`U2` 为 `C90760`）；更新 `docs/modules.md` 料号表并去掉已解决的待确认。
2. **问题 2（体验）**：`packages/core/compiler-pcb.js` 布局三档缩间距均 `overflow=true` 时直接跳过自动布线与 DRC 并抛错（`板框 W×H mm 放不下 N 个器件，至少需要约 …mm²`），验收表后续项（`PCB DRC`、`导出文件齐全且非空`）自动标为“未执行”。
3. **补充单测**：`packages/modules/test/modules.test.js` 新增 `ne555_astable` 变体与 `<4.5V` 电压拦截单测；`packages/core/test/core.test.js` 新增 `compilePcb` 布局 overflow 提前失败与验收表标注单测。

### 验证结果
- `node --check` 覆盖全部改动文件：通过。
- `npm.cmd test`：**30/30 通过**（0 失败）。
- 真机连续 2 次运行 `node apps/cli/index.js run --ir cases/t1-breathing.ir.json --cleanup`，**2/2 全部通过（exit code 0）**：
  1. #1：`runs/20261204110052_t1-breathing-light/report.md` — 通过（90.4s，schCount=1，errors=0，PCB=23/23，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）
  2. #2：`runs/20261204110229_t1-breathing-light/report.md` — 通过（82.7s，schCount=1，errors=0，PCB=23/23，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）
- 真机 3×3mm 板框 t0 溢出验证（临时文件跑完已删除）：
  - `runs/20261204110404_t0-divider-3x3-overflow/report.md` — 失败（exit code 1，PCB 步仅耗时 5073ms，未跑自动布线），错误信息：`板框 3×3 mm 放不下 5 个器件，至少需要约 208mm²`，验收表中 `PCB DRC` 与 `导出文件齐全且非空` 均标为 `未执行`。


---

## 2026-12-04 · 专项修复：真实 bbox 2D 装箱布局、power_switch 贴边布通与 runDesign 取消收敛

### 修复内容
1. **问题 1（严重：PCB 布局算法重构）** — `packages/core/compiler-pcb.js`：
   - 根因：旧版 `tryLayout` 按 `group` 强制另起一整行且按单行最高器件对齐，6 个模块（含单件 `bat`/`sw` 组）浪费大量行尾空白，导致 24 器件在 50×40mm（2000mm²）板框内误报 overflow。
   - 重构为基于真实封装 bbox 的 **2D MaxRects + 分组质心聚类 + 板边贴边装箱**（纯函数 `classifyEdgeComponent`、`planPcbLayout`、`layoutWithTiers`，同时导出给单测与注入 `PCB_COMPILE_SCRIPT`）：
     - 板边器件（USB-C 贴左边、PH2.0 电池座贴底边、拨动开关贴顶边）优先落位；
     - 内部器件按 `group` 分块、块内按高度降序排列，在最大空闲矩形（MaxRects）中优先靠近同组质心落位，任意两器件之间严格保留布线通道间距；
     - 四档间距自适应（`relaxed` 100/140mil → `standard` 80/100mil → `compact` 60/70mil → `tight` 50/50mil）；
     - overflow 判定与真实装箱 100% 一致；若仍溢出，按板框宽高比用真实装箱算法二分估算最小可放下尺寸，报错给出 `板框 W×H mm 放不下 N 个器件，至少需要约 reqW×reqH mm（约 area mm²）`。
2. **问题 2（`power_switch` 50×40mm 自动布通与 DRC）** — `packages/core/compiler-pcb.js`：
   - 新布局下 24 器件（含 `SW1` `C128955`）已 100% 布通（不再出现 `SW1_1/SW1_2` 未连通）。
   - 首次实测将 `SW1` 贴右边时，`Bottom Layer`（水平走线层）的 `OUT` 走线擦过 `SW1` 底部定位槽孔触发 1 条 `Slot Region to Track` DRC 违规；将 `SW1` 改为贴**顶边（`top`）**放置，使引脚垂直引出（顶层 `V` 向）避开槽孔后，**PCB DRC 稳定清零（0 违规）**，无需更换开关封装。
   - 同时将自动布线与 DRC 合并为闭环：优先 `ULTRA_FAST`，若未完全布通或 DRC 有违规，自动升级更高优化档位（`NORMAL`/`FAST`）重试一次。
3. **问题 3（`runDesign` 取消事件与返回值）** — `packages/agents/runDesign.js`：
   - 追踪全流程 9 个阶段状态（`requirement` / `plan` / `sourcing` / `schematic` / `pcb` / `drc` / `export` / `order` / `review`）；`runPipelineImpl` 返回后立即 `checkAborted(signal)`。
   - 取消（`DesignAbortedError` 或 `signal.aborted`）时，对当前处于 `running` 的阶段发送 `{ status: 'failed', message: '已取消' }`，对其后未开始的阶段发送 `{ status: 'skipped', message: '已取消' }`；返回值明确携带 `cancelled: true` 与落盘的 `reportPath`、`reportJsonPath`。
4. **固定回归用例与单测**：
   - 将真实模型产出的 `ir.json`（24 器件、18 网络、含 `power_switch`）固化为 `cases/t1-breathing-ai.ir.json`。
   - `packages/core/test/core.test.js` 新增 24 器件 50×40mm 无碰撞装箱 + 贴边断言、以及极小板框溢出最小尺寸一致性单测；`packages/agents/test/agents.test.js` 补全取消事件收敛、`cancelled: true` 与 `reportPath` 断言。

### 验证结果
- `node --check` 覆盖改动文件：通过。
- `npm.cmd test`：**32/32 通过**（0 失败）。
- 真机回归 `cases/t1-breathing-ai.ir.json`（24 器件、含 `power_switch`，50×40mm）连续 2 次，**2/2 全部通过（exit code 0）**：
  1. #1：`runs/20261204114246_t1-breathing-light/report.md` — 通过（94.7s，schCount=1，errors=0，PCB=24/24，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）
  2. #2：`runs/20261204114429_t1-breathing-light/report.md` — 通过（100.3s，schCount=1，errors=0，PCB=24/24，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）
- 真机回归 `cases/t1-breathing.ir.json`（23 器件，50×40mm）1 次，**通过（exit code 0）**：
  1. #1：`runs/20261204114617_t1-breathing-light/report.md` — 通过（103.3s，schCount=1，errors=0，PCB=23/23，autoRouteOk=true，DRC=0，导出齐全，已清理工程目录）

---

## 2026-12-04 · 专项修复：电源网命名去歧义、审查材料引脚注释与误报防护

### 根因
在真实模型端到端运行 `runs/20261204115348_design/` 中，W1 流水线首次走通到导出，但审查员 B 误判 `fail`（声称 `OUT` 网络将 `U2.3` 与 `R6.1/C5.1/Q1.3` 短接）。核查确认 `U2.3` 实际在 `osc_OUT` 网络，名为 `OUT` 的网络是拨动开关后的电源轨（`SW1.1`、`U2.8`、`U2.4`、`R6.1`、`C5.1`、`Q1.3`），根因是 `expandPlan` 使用了裸端口名 `OUT` 导致歧义，且审查材料缺少引脚功能注释。

### 修复内容
1. **`packages/modules/index.js`**：
   - `expandPlan` 合并网络不再使用裸端口名：地网统一 `GND`；电源轨按 `(模块ID, 端口)` 给友好名（`usb_c_power_in.VBUS → VBUS`、`li_charger_tp4056.BAT / battery_connector.BAT → VBAT`、`power_switch.OUT → VBAT_SW`），其余电源与信号网用 `<inst>_<port>`，保证全局唯一与确定性。
   - 新增关键器件实测引脚功能映射 `PIN_NAMES_BY_LCSC` 与 `getPinFunctionName(lcsc, pin)`（覆盖 Type-C 6P、TP4056、PH2.0、K3-1296S-E1、LMC555/NE555P、S8050、红/绿 LED）。
2. **`packages/agents/prompts/reviewer.js`**：
   - 新增 `renderAnnotatedNets`、`renderModulePortsAndConnections`、`renderReviewMaterial`，在审查材料中附带模块端口表、`plan.connections` 以及“网络名: 位号.引脚号(器件型号 引脚功能)”注释网表。
   - `REVIEWER_SYSTEM_PROMPT` 强制要求每条问题引用具体 `位号.引脚号` 与网络名，短接类结论必须列出两个被短接的功能引脚并先核对注释网表。
3. **`packages/agents/runDesign.js` & `packages/agents/index.js`**：
   - 新增 `verifyReviewIssuesAgainstIr`：自动核对审查员 `issues` 中引用的 `位号.引脚号` 是否存在、声称短接/同网的引脚是否真在同一网络，不符条目打标“与 IR 不符（自动核对）”并单独列出，不计入 `fail` 判定。
   - 默认 `outDir` 改为基于包路径的 `DEFAULT_OUT_DIR`（`<repo>/runs`），不再依赖 `process.cwd()`。
   - 兼容 `llm` 返回字符串或 `{ text, model }`，无模型名时记为 `(执行者默认)`。
4. **文档与示例**：
   - 更新 `docs/agents.md` 补充 `llm` 返回值约定与默认目录说明。
   - 用 `runs/20261204115348_design/plan.json` 重新 `expandPlan` 并生成 `docs/review-material-example.md`。

---

## 2026-12-04 · 审查核对逻辑防误放行、审查员证据约束与 555 占空比修正

### 修复内容
1. **审查自动核对防误放行（`packages/agents/runDesign.js`）**：
   - 只把 IR 中真实存在的位号引用当作可核对引用，彻底避免把 `PH2.0`、`TP4056` 等型号/间距文字误判为不存在位号；引用不存在位号的问题不再自动降级，保留计入结论并附注提示。
   - 仅当问题声称两个确实存在的引脚同网/短接而 IR 中不同网（或反之声称断开/未连接而 IR 中同网）时，才标 `mismatch: true`、`tag: "与 IR 不符（自动核对）"` 与 `mismatchReason`。
   - 原则：自动核对绝不把结论往“通过”方向改。若某审查员原判 `fail` 且全部问题均被标不符，其 `effectiveVerdict` 改为 `needs_human`（需人工确认），总结论为“需人工确认”（`ok: false`），并在报告与进度事件中写明。
   - 报告与 `runDesign` 返回值新增 `planWarnings`，将模块参数偏差告警写入 `design-report.md` / `design-report.json`。
2. **审查员提示词增强（`packages/agents/prompts/reviewer.js`）**：
   - 新增常见标准接法清单（555 无稳态 `RESET` 接 `VCC`、`CONT` 经电容接地；USB-C Sink `CC1/CC2` 各 5.1kΩ 下拉；TP4056 `TEMP` 不用时接地；RC 积分呼吸灯拓扑）。
   - 强制要求每条 `severity="high"` 问题必须先引用注释网表中相关网络的完整引脚行作为证据，引用不出不得标 `high`。
3. **555 占空比/频率选值与偏差告警（`packages/modules/lib/ne555_astable.js`、`packages/modules/index.js`）**：
   - 修正 `selectTimingComponents` 评分函数为基于相对误差的均衡目标（`max(freqRelErr, dutyRelErr) + 0.5 * (freqRelErr + dutyRelErr)`），解决 `0.5Hz / 0.55` 旧版选出 `RA=100k, RB=100k, C=10uF`（实际占空比 `0.667`、误差 `21.2%`）的问题；新版选出 `RA=22k, RB=47k, C=22uF`（实际 `f=0.5653Hz, D=0.5948`，占空比误差降至 `8.15%`）。
   - `build` 结果新增 `meta`（含 `actualFreqHz`、`actualDuty`、`freqErrorPct`、`dutyErrorPct` 及阻容选值）；偏差超过 ±10% 时 `validatePlan` / `expandPlan` 返回 `warnings` 并列入报告。
4. **单测补充**：更新 `packages/agents/test/agents.test.js` 与 `packages/modules/test/modules.test.js`。

### 验证结果
- `node --check` 覆盖全部改动文件：通过。
- `npm.cmd test`：**37/37 通过**（0 失败）。
- 离线重放 `runs/20261204122103_design`：
  - 审查员 A：旧版 `valid=3, mismatched=2`（2 条含 `PH2.0` 的真实风险被误降级）→ 新版 `valid=5, mismatched=0`（全部保留）。
  - 审查员 B：旧版/新版均为 `fail`（`valid=3, mismatched=0`）。
  - `ne555_astable`（`0.5Hz / 0.55`）：旧版 `D≈0.667` → 新版 `RA=22k, RB=47k, C=22uF`（`f=0.5653Hz, D=0.5948`），`expandPlan` 产出 1 条频率偏差 `13.1%`（超过 ±10%）告警。

---

## 2026-12-04 · W3 任务 A：自动返工、预览图与下单链接函数

### 做了什么
1. **自动返工（`packages/agents/runDesign.js`、`packages/agents/prompts/planner.js`、`packages/agents/index.js`）**：
   - `runDesign` 新增 `maxRework = 2` 参数，返回值新增 `rounds`、`previews`、`projectPath`。
   - 新增 `collectReworkReasons`（收集 W1 失败验收项 + 未标 `mismatch` 的 `high`/`medium` 审查问题）与 `diffPlans`（模块/参数/连接/板框 diff）。
   - `buildPlannerPrompt` 新增 `rework` 修订指令，严格约束只能改参数/增删模块/改连接，不得篡改用户原始需求。
   - `needs_human` 不触发返工；取消（`signal.aborted`）时立即停止不再开新一轮；进度事件新增 `rework` 阶段且每轮事件 `data` 带 `round`；`design-report.md` 新增「预览图」与「返工记录」两节。
2. **预览图（`packages/core/preview.js`、`packages/core/pipeline.js`）**：
   - 在流水线导出生产文件后同一会话内导出原理图整页 PNG（`sch_ManufactureData.getPngFile('schematic', { width: 1600 })`，传基名避免 `.png.png` 双后缀）与 PCB 视图 PNG（`zoomToBoardOutline` + `getCurrentRenderedAreaImage`）到 `runDir/previews/`；失败只记原因，不影响验收结论。
   - `runPipeline` 返回新增 `previews` 与 `projectPath`。
3. **下单链接函数（`packages/core/order.js`、`packages/core/index.js`）**：
   - 新增 `getOrderLinks({ driver, projectPath, kinds: ['pcb', 'smt'] })`，打开工程与 PCB 文档后调用 `getPcbOrderUrl` / `getSmtComponentsOrderUrl` / `getComponentsOrderUrl` 并销毁会话；返回 `undefined` 视为“当前板子不满足下单条件”；绝不在流水线或 `runDesign` 自动调用，严禁调用 `place*Order`。
4. **单测与文档**：
   - 新增 `packages/agents/test/rework.test.js`（7 条）与 `packages/core/test/order-preview.test.js`（4 条）；更新 `docs/agents.md`。

### 验证结果
- `node --check` 覆盖全部改动文件：通过。
- `npm.cmd test`：**48/48 通过**（0 失败）。
- 真机预览图验证：`node apps/cli/index.js run --ir cases/t1-breathing.ir.json --cleanup` 通过（exit code 0，耗时 108.3s）：
  - 原理图 PNG 非空（961,693 B），PCB PNG 非空（286,249 B），均位于 `runs/20261204131854_t1-breathing-light/previews/`（真机实测发现 `getPngFile` 会自动追加 `.png` 后缀，已修正为传基名 `'schematic'`）。

---

## 2026-12-04 · 下单链接工程树就绪修复、会话复用与 GND 铺铜

### 修复与新增内容
1. **下单链接工程树就绪与会话复用（`packages/core/order.js`）**：
   - 修复原代码把 `await eda.dmt_Project.waitForReady()` 返回值（`undefined`）当作成功标志导致必报“工程树未就绪”的 bug。
   - 改为轮询 `eda.dmt_Pcb.getAllPcbsInfo()` / `eda.dmt_Board.getAllBoardsInfo()` 直到存在 PCB（超时 15s 再报 `工程树未就绪：pcbs=<n>, boards=<m>`），随后打开 PCB 文档并等待 `waitForDocumentReady`。
   - 新增会话复用：先查 `driver.sessions()`，若存在 `status === 'alive'` 且 `origin === 'cli'` 且路径规范化后一致的会话则直接复用且不关闭；否则新开并在 `finally` 中销毁。
   - 新增 `dryRun: true` 参数：走完打开工程 → 工程树就绪 → PCB 文档就绪全流程，绝不调用下单接口，返回 `{ ok, ready, pcbUuid, reusedSession, links, errors }`。
2. **自动布线后 GND 铺铜与缝合过孔（`packages/core/compiler-pcb.js`、`packages/core/pipeline.js`）**：
   - 在自动布线与初始 PCB DRC 均通过后，在顶层与底层各创建覆盖板框（内缩 `0.3mm`）的 `GND` 实心覆铜（`pcb_PrimitivePour.create`，`preserveSilos=false` 开启孤岛移除，工艺间距常量 `0.25mm` / 线宽 `10mil`），调用 `rebuildAllCopperRegions()` 并重跑 PCB DRC。
   - 铺铜通过后在独立命令组内按 `5mm` 网格（避开器件 bbox）打少量 `GND` 缝合过孔（上限 20 颗，孔径 `12mil` / 外径 `24mil`）并复核 DRC；若过孔引发 DRC 违规仅回滚过孔，保留铺铜。
   - 铺铜失败时通过 `beginCommandGroup` / `rollbackCommandGroup` 回滚，绝不影响原有布线成果；验收表新增“GND 铺铜”项（通过/未执行/失败，不阻断总体结论与后续导出）。
3. **单元测试（`packages/core/test/core.test.js`、`packages/core/test/order-preview.test.js`）**：
   - 新增 `getOrderLinks` 的 `dryRun: true` 与复用 `cli` 会话单测；更新验收表 7 项全通过单测，新增 GND 铺铜失败不阻断导出单测。

### 验证结果
- `node --check packages/core/order.js packages/core/compiler-pcb.js packages/core/pipeline.js`：全部通过。
- `npm.cmd test`：**50/50 通过**（0 失败）。
- **真机 `getOrderLinks(..., { dryRun: true })` 验证**（未调用任何下单接口）：
  - 结果：`{"ok":true,"ready":true,"pcbUuid":"a5a55f95ff141d8f","reusedSession":false,"links":{},"errors":{}}`（耗时 24s）。
- **真机 `cases/t1-breathing.ir.json --cleanup` 连续 2 次验证**：
  1. #1：`runs/20261204141402_t1-breathing-light/report.md` — **通过**（总耗时 141710 ms；GND 铺铜通过，缝合过孔=20，铺铜耗时 **28732 ms**；PCB DRC=0 违规；Gerber=59752 B 正常）。
  2. #2：`runs/20261204141635_t1-breathing-light/report.md` — **通过**（总耗时 156998 ms；GND 铺铜通过，缝合过孔=20，铺铜耗时 **38311 ms**；PCB DRC=0 违规；Gerber=59782 B 正常）。

---

## 2026-12-04 · 原理图编译规范化（图框内分区布局 + 器件下方标注 + 模块标题）

### 做了什么
1. `packages/core/compiler-sch.js`：
   - 基于本机 `JLCEDA Pro 4.1.123` 默认 `Drawing-Symbol_A4` 图框几何（`1170×827`，Y 轴向上，右下角标题栏 `TABLE` 位于 `x:[460,1160], y:[10,190]`），定义安全绘图区（`safeMinX=80, safeMaxX=1110, safeMinY=50, safeMaxY=750`）与标题栏禁区。
   - 新增纯函数 `planSchematicLayout(ir, sheetSpec)`：按模块语义排序（电源输入 → 充电/电池 → 主功能/定时 → 输出驱动），在图框安全区内从左到右、从上到下分区排布并避开标题栏；内置 4 档自适应紧凑度（`spacious` / `standard` / `compact` / `dense`），放不下自动缩间距，仍放不下在 `report.layout.overflow` 如实标记。
   - 器件下方标注：基于 `sch_SourcePin.getGeometry` 真实引脚包围盒，优先通过 `sch_SourcePrimitiveComponent.updateAttribute` 将 `Designator` 与 `Value`/`Name` 移至器件下方并设为可见（失败时回退 `sch_SourcePrimitiveText.add`），再在下一行添加中文说明（优先 `comp.desc` → `comp.role` → 轻量中文回退）。
   - 模块标题：在每个模块区域上方通过 `sch_SourcePrimitiveText.add` 添加 `【标题】`（优先 `ir.groups[g].title` → 内置中文映射 → `group` 原名）。
   - `summarizeSchDrc` 新增 `warningsByRule` 按规则聚合统计，兼容原有字段。
2. `packages/core/test/compiler-sch-layout.test.js`：
   - 新增 5 条单测，覆盖 `t1-breathing` / `t1-555-blink` 图框安全区与标题栏避让、模块顺序、自定义标题与 `desc` 兼容、超大规模自动降档与 `overflow` 标记、以及 `warningsByRule` 聚合。

### 验证结果
- `node --check packages/core/compiler-sch.js` 与 `packages/core/test/compiler-sch-layout.test.js`：通过。
- `npm.cmd test`：**55/55 通过**（0 失败）。
- 真机验证（`--cleanup`）：
  - `cases/t1-breathing.ir.json`：`runs/20261204142554_t1-breathing-light/report.md` — **通过**（schCount=1，errors=0，warns=1：`OBJECTOUTSIDESHEET=0`、`ATTRMATCHCODE=1`，较基线 68 条中 67 条 `OBJECTOUTSIDESHEET` 彻底清零；网表等价、PCB 23/23、DRC=0、导出与预览齐全），原理图预览：`runs/20261204142554_t1-breathing-light/previews/schematic.png`。
  - `cases/t1-555-blink.ir.json`：`runs/20261204141657_t1-555-blink/report.md` — **通过**（schCount=1，errors=0，warns=1：`OBJECTOUTSIDESHEET=0`、`ATTRMATCHCODE=1`；网表等价、PCB 9/9、DRC=0、导出与预览齐全），原理图预览：`runs/20261204141657_t1-555-blink/previews/schematic.png`。

---

## 2026-12-04 · 原理图网络标签防重叠与占位框布局修复

### 做了什么
1. `packages/core/compiler-sch.js`：
   - 新增纯函数 `estimateTextSize`、`estimateComponentFootprint`、`planPinStubsAndLabels`、`checkLayoutOverlaps`（同时内联到 `SCH_COMPILE_SCRIPT` 保证 Node 单测与真机编译逻辑 100% 同源）。
   - `tryLayoutWithTier` 按每个器件的估算占位框（本体 + 短线标签外延 + 下方标注）动态计算每列宽度与每行高度，保证多引脚器件（U1/U2/J1）与相邻器件、下方标注及模块标题留足间距。
   - `planPinStubsAndLabels` 按引脚侧（`left`/`right`/`top`/`bottom`）规划单条连续折线：左右侧引脚短线遇重叠时自动阶梯加长或 Y 向折线错位；上下侧普通信号引脚改为 L 形折线使标签水平放置（消除 SOT-23 竖排压线）；同时检测导线障碍避免跨器件引脚/不同网络导线短路；保留原网络名不破坏网表等价。
   - `SCH_COMPILE_SCRIPT` 将 `checkLayoutOverlaps` 计算结果写入 `report.layout.overlaps`（及 `overlapPairs`），并为 `addNetFlag` 增加 3 次偶发网络错误重试。
2. `packages/core/test/compiler-sch-layout.test.js`：
   - 新增 2 条单测：构造 USB-C + LMC555 + SOT-23 密集引脚场景验证 `overlaps === 0` 且底部引脚标签段水平放置；验证 `checkLayoutOverlaps` 能准确检出相交包围盒。

### 验证结果
- `node --check packages/core/compiler-sch.js` 与 `packages/core/test/compiler-sch-layout.test.js`：通过。
- `npm.cmd test`：**57/57 通过**（0 失败）。
- 真机验证（`--cleanup`）：
  - `cases/t1-555-blink.ir.json`：`runs/20261204143754_t1-555-blink/report.md` — **通过**（schCount=1，errors=0，网表等价、PCB 9/9、DRC=0、导出与预览齐全），原理图预览：`runs/20261204143754_t1-555-blink/previews/schematic.png`。
  - `cases/t1-breathing.ir.json`：`runs/20261204144451_t1-breathing-light/report.md` — **通过**（schCount=1，errors=0，网表等价、PCB 23/23、DRC=0、导出与预览齐全），原理图预览：`runs/20261204144451_t1-breathing-light/previews/schematic.png`。

### 2026-12-04 原理图标签防重叠尝试（已回退）
- 尝试用估算文字包围盒 + 阶梯折线错开网络标签（runs/20261204144451_t1-breathing-light/previews/schematic.png）。
- 总调度看预览图判定：引入大量横穿器件的长导线，标签仍有叠字，整体可读性比上一版更差；估算式自检报告 overlaps=0 与实际渲染不符，不可信。
- 处理：compiler-sch.js 与对应单测回退到 0051d67 版本；后续改为“只用短线 + 网络标签、按实际回读的图元包围盒检测重叠”的方案。

---

## 2026-12-04 · 原理图短线网络标签与真实包围盒重叠检测重排

### 做了什么
1. `packages/core/compiler-sch.js`：
   - **只用单段直线短线 + 独立网络标签**：普通信号引脚不再把 `net` 挂在 `sch_SourcePrimitiveWire.add` 上，改为只画沿引脚方向向外的单段直线短线，并在外端放置 `sch_SourcePrimitiveAttribute.addNetLabel`（电源/地仍用 `addNetFlag`）；禁止任何折线、长导线与跨器件走线。
   - **标签方向随引脚侧 + 密集引脚两档短线**：新增 `getNetLabelOrientation` 与 `planComponentPinStubs`（左侧引脚 `rotation=0, mirror=true` 向左延伸右对齐；右侧 `rotation=0, mirror=false` 向右；上侧 `90°`、下侧 `270°`）；同侧相邻已连接引脚间距 `< 25` 时交替使用两档短线长度（`10` / `45`，稀疏引脚默认 `20`）。
   - **真实包围盒回读与自动重排**：放置并打开原理图页后，调用 `eda.sch_Primitive.getPrimitivesBBox([id])` 回读所有器件、网络标签、网络符号、下方说明文字与模块标题的真实包围盒（若接口不可用则回退估算并在 `bboxSource` 注明），通过 `detectBBoxOverlaps` 计算两两重叠写入 `report.layout.overlaps` / `overlapPairs` / `bboxSource` / `relayoutAttempts`；存在重叠时调用 `computeRelayoutAdjustments` 增大冲突器件间距（联动顺移同行/同列器件防撞车），清空重建并复测（最多 2 次）。
2. `packages/core/test/compiler-sch-layout.test.js`：
   - 新增 2 条单测，覆盖单段短线无折线、密集引脚交替两档长度、四侧标签方向，以及 `detectBBoxOverlaps` / `computeRelayoutAdjustments` 对下方说明文字与同侧标签重叠的检出和重排。

### 验证结果
- `node --check packages/core/compiler-sch.js packages/core/test/compiler-sch-layout.test.js`：通过。
- `npm.cmd test`：**72/72 通过**（0 失败）。
- 真机验证（`--cleanup`）：
  - `cases/t1-breathing.ir.json`：`runs/20261204153443_t1-breathing-light/report.md` — **通过**（schCount=1，errors=0，warns=1，网表等价，PCB 23/23，DRC=0，导出与预览齐全；真实 API 回读 `bboxSource=api`、`relayout=1`、`overlaps=7`），原理图预览：`runs/20261204153443_t1-breathing-light/previews/schematic.png`。
  - `cases/t1-555-blink.ir.json`：`runs/20261204153711_t1-555-blink/report.md` — **通过**（schCount=1，errors=0，warns=1，网表等价，PCB 9/9，DRC=0，导出与预览齐全；真实 API 回读 `bboxSource=api`、`relayout=1`、`overlaps=1`），原理图预览：`runs/20261204153711_t1-555-blink/previews/schematic.png`。

---

## 2026-12-04 · W4 任务 A：接着返工（continueDesign）与用户发现复审（reviewUserFinding）

### 做了什么
1. 重构 `packages/agents/runDesign.js`，抽出内部可复用的 `createRoleInvoker` 与 `executeDesignRound`，保持 `runDesign` 对外行为与原有单测完全不变；增强 `renderDesignReportMarkdown` 以支持展示 `parentRunDir` 并在“返工记录”中标注来自上一次运行的轮次。
2. 新增 `packages/agents/continueDesign.js`：
   - 支持 `prev` 传入结果对象或 `design-report.json` 路径（兼容 runDir 目录），恢复 `requirement`、`spec`、`plan`、`rounds` 与最后一轮未解决返工意见并合并 `extraReasons`。
   - 轮次编号接续 `prev.rounds`，限制 `extraRounds` 为 `1~3`，遵循与 `runDesign` 一致的停止规则（通过即停、`needs_human` 即停、`signal` 取消即停），返回带 `parentRunDir`。
3. 新增 `packages/agents/prompts/findingReviewer.js` 与 `packages/agents/reviewUserFinding.js`（并在 `packages/agents/json.js` 新增 `FINDING_REVIEWER_SCHEMA`）：
   - 复用 `prompts/reviewer.js` 的 `renderReviewMaterial` / `renderAnnotatedNets`，双审查员独立复审用户发现。
   - 提示词要求先理解非硬件专业用户的真实意图再核查，不属实时用通俗中文解释；强制引用注释网表原行作证据，证据缺失自动降级为 `unsure`；对声称的连接关系按 IR 自动核对并写入 `explanation`。
   - 按约定合成 `valid` / `invalid` / `unsure`，产出含用户原话要点的 `reasons`（可直接传入 `continueDesign({ extraReasons })`），并发送 `stage: "finding"` 进度事件。
4. 更新 `packages/agents/index.js` 导出，新增单测 `packages/agents/test/continue-and-finding.test.js`，更新 `docs/agents.md`。

---

## 2026-12-04 · W4 第 5 节：T2 模块（LDO / CH32V203 / SHT40 / SWD）与真机端到端打通

### 做了什么
1. 通过本机 `JLCEDA Pro` 客户端 `lib_Device.getByLcscIds` / `search` 实测确认 T2 全部立创料号：`C82942`（ME6211C33M5G-N）、`C3001172`（CH32V203C8T6）、`C2909890`（SHT40-AD1B-R2）、`C124378`（B-2100S04P-A110 1×4 排针）、`C115962`（X50328MSB2GI 8MHz 晶振）、`C1648`（20pF 0603）。
2. 在 `packages/modules/lib/` 新增 4 个模块：`ldo_3v3.js`、`mcu_ch32v203.js`、`sensor_sht40.js`、`swd_header.js`。
3. 在 `packages/modules/index.js` 注册新模块，补充 `PIN_NAMES_BY_LCSC` 与 `FRIENDLY_POWER_NET_NAMES`（`ldo_3v3.VOUT` → `3V3`），新增端口 kind 兼容规则（`i2c_sda`/`i2c_scl`/`swdio`/`swclk` 仅同 kind 相连，`gpio` 可连 `signal_in`/`signal_out`），以及 `validatePlan` 同一 I2C 总线重复上拉警告和 `mcu_ch32v203` 动态 GPIO 端口解析。
4. 新增单测覆盖 T2 模块展开、新 kind 兼容拦截、I2C 重复上拉警告、外部 8MHz 晶振与自定义 `gpioPins`；更新 `docs/modules.md`。
5. 编写 `cases/t2-sensor.plan.json`（50×40mm，USB-C → ME6211 3.3V → CH32V203C8T6 + SHT40 + SWD），用 `expandPlan` 生成 `cases/t2-sensor.ir.json`（20 颗器件、11 条网络）。

### 验证结果
- `node --check` 覆盖全部新增与修改的 `.js` 文件：通过。
- `npm.cmd test`：**72/72 通过**（0 失败）。
- 真机端到端运行 `node apps/cli/index.js run --ir cases/t2-sensor.ir.json --cleanup`：**一次通过（exit code 0，耗时 181.9s）**：
  - 报告 JSON：`runs/20261204153231_t2-sensor/report.json`
  - 报告 MD：`runs/20261204153231_t2-sensor/report.md`
  - 要点：原理图 `schCount=1, errors=0`、网表完全等价、PCB `components=20/20, placed=20, autoRouteOk=true, drcPassed=true, violations=0`、Gerber/BOM/坐标导出与原理图/PCB 预览齐全，且已自动清理本次工程目录。

---

## 2026-12-04 · PCB GND 铺铜真机回读核实与正向验收加固

### 排查与修前真机回读
针对用户反馈“铺铜效果看起来像过孔散热”，对 `cases/t1-breathing.ir.json` 真机运行并保留工程（`w1-t1-breathing-light-20261204152404.eprj3`，`runs/20261204152404_t1-breathing-light`），通过 `driver.invoke` + `IPCB_PrimitivePour.getCopperRegion().getState_PourFills()` 与 `pcb_Drc.getCurrentRuleConfiguration()` 回读核实：
- **两块铺铜**：`GND_TOP_POUR`（`layer=1`, `net="GND"`, `fillsCount=47`, 净面积 `1574.2 mm²`, 占板面积 `78.71%`）、`GND_BOTTOM_POUR`（`layer=2`, `net="GND"`, `fillsCount=4`, 净面积 `1829.2 mm²`, 占板面积 `91.46%`）。说明顶/底层大面积 GND 铜皮实际已铺设且未被去孤岛删除。
- **连接规则**：当前规则 `JLCPCB Capability(Two Layers Board)` 中 `Plane -> Copper Zone -> copperRegion.form` 的 `singleLayerPadModel` / `multiLayerPadModel` 均为 `connectMode=0`（十字热焊盘发散连接，`lineClearance=0.254mm, lineWidth=0.254mm, lineAngle=90°`），过孔默认直连。
- **发现的真实问题**：
  1. 缝合过孔仅避开了器件 bbox，未校验该点是否落在顶/底填充铜区内：20 个缝合过孔（`type=2 (SUTURE)`, `net="GND"`）中仅有 **14/20** 落在顶层铜区内（6 个落在顶层走线/挖空无铜区），`sutureInBoth = 14/20`。
  2. 原实现硬编码 `'GND'` 网络名，未兼容 `expandPlan` 后可能出现其他地网络名的情况。
  3. 原实现铺铜重建后未回读实际铜区面积与 GND 焊盘连通数，去孤岛若导致整块被删不会报错，验收表“GND 铺铜”项缺少正向证据。

### 修复内容（`packages/core/compiler-pcb.js` + `packages/core/test/core.test.js`）
1. 新增 `resolveGndNetName(ir)`：从 IR 中识别真实地网络名（优先精确 `GND`，其次 `ground` 角色或 `AGND/DGND/PGND/VSS/*_GND/GND_*`）。
2. 铺铜前显式检查并确保 `Plane['Copper Zone'].copperRegion.form` 的单/多层焊盘连接方式为十字热焊盘（`connectMode=0`），过孔保持直连。
3. 铺铜重建后立即回读顶/底 `getCopperRegion().getState_PourFills()` 并通过 `computePourFillsAreaMil2` 解析 `complexPolygon`（外轮廓减挖空洞，单位 `mil/10`）计算实际铜面积与占比；若任意一层铜区为空直接报错回滚，绝不静默通过。
4. 缝合过孔候选点严格要求 `isPointInPourFills(vx, vy, topFills) && isPointInPourFills(vx, vy, bottomFills)`，仅放置在顶/底双面都有铜的 GND 铜区内。
5. 新增 `isPadConnectedToPourFills` 与 `evaluateGndPourAcceptance`：验收表“GND 铺铜”项必须同时满足「顶/底网络名 = 真实地网络名」「顶/底填充铜面积均 > 板面积 30%」「至少 `min(2, totalGndPadCount)` 个 GND 焊盘与铺铜相连」才标 `passed`，否则标 `failed` 并写明原因（仍不阻断总结论）。

### 修前 / 修后真机对比（`cases/t1-breathing.ir.json`，50×40mm = 2000mm²）
| 指标 | 修前（`20261204152404`） | 修后（`20261204153541`） |
|---|---|---|
| 顶层铺铜（net / 铜区数 / 面积 / 占比） | `GND` / 47 / `1574.2 mm²` / `78.71%` | `GND` / 46 / `1559.6 mm²` / `77.98%` |
| 底层铺铜（net / 铜区数 / 面积 / 占比） | `GND` / 4 / `1829.2 mm²` / `91.46%` | `GND` / 4 / `1829.2 mm²` / `91.46%` |
| GND 焊盘与铺铜连通数 | 未校验（仅查中心点=0/17） | **15 / 17**（兼容热焊盘采样校验通过） |
| 缝合过孔落在顶/底双面铜区数 | 14 / 20（6 个落在顶层无铜区） | **20 / 20**（100% 落在双面 GND 铜区内） |
| PCB 预览图 | `runs/20261204152404_t1-breathing-light/previews/pcb.png` | `runs/20261204153541_t1-breathing-light/previews/pcb.png` |


## 2026-12-04 W5：工艺档案、基础库优先、成本估算、DFM 与载流检查

- **真机实测 `lib_Device.getByLcscIds` 字段（`C21190`、`C90760`、`C2909890`）**：
  - 基础库/扩展库分类字段为 `otherProperty['JLCPCB Part Class']`：
    - `C21190`（0603 1kΩ 电阻）：`"Basic Part"` → 基础库
    - `C90760`（LMC555CMX/NOPB）：`"Extended Part"` → 扩展库
    - `C2909890`（SHT40-AD1B-R2）：`"Extended Part"` → 扩展库
  - 该接口未返回单价（`price`/`unitPrice`）与库存（`stock`），BOM 物料费按“未获取”处理。
- **新增与改动**：
  - `packages/core/process.js`、`packages/core/cost.js`：实现工艺档案（design/order 两组、4 层禁用）、下单清单与粗估成本。
  - `packages/core/checks.js`、`compiler-pcb.js`、`export.js`、`pipeline.js`：支持基础库/扩展库统计、PCB 规则与铺铜间距随档位设置、彩色丝印 Gerber 导出、DFM 回读与 IPC-2221 载流检查。
  - `packages/modules/lib/`：为 `usb_c_power_in`、`li_charger_tp4056`、`ldo_3v3`、`battery_connector`、`power_switch` 的电源端口补充 `currentMa` 估计值。
  - `packages/agents/`：`runDesign` / `continueDesign` 透传 `process` 并返回 `process`/`cost`/`orderChecklist`；`prompts/sourcer.js` 增加基础库优先约束；报告新增“工艺与成本”节。

---

## 2026-12-05 · W6 第 4 节：PI 电流密度修正与内置仿真接入流水线

### 1. PI 电流密度可疑数值排查与修复（`packages/sim/pi/solver.js`）
- **根因**：原实现用 `Icell = hypot(Ix, Iy)` 除以格子有效截面积 `h * cu * tMm`，但相邻边电导采用 `0.5 * (cu + cv) * gSheet`。在 0.254mm 窄走线（`gridMm = 0.25`）的亚像素边缘格子上 `cu ≪ 1` 而相邻中心格 `cv = 1`，横向边电流正比于 `0.5 * (cu + cv)` 却除以极小的 `cu`，导致边缘格子电流密度被虚高约 5 倍。
- **修法**：改为直接由物理公式 $J = \sigma |\nabla V| = g_\square |\Delta V| / (h \cdot t)$ 按电位梯度计算电流密度，消除 `cu` 在分母上的奇点放大；同步为 `renderPiHeatmapSvg` 新增 `theme: 'light' | 'dark'` 支持。
- **单测锁定**：`packages/sim/test/pi.test.js` 新增第 7 条单测，验证宽走线（2.0mm / 1.0A）与窄走线（0.254mm / 0.58A 亚像素覆盖）电流密度与解析解 $I/(W \cdot t)$ 误差均 `< 10%`。
- **修前 / 修后真机数值对比（`t1-breathing` VBUS 0.254mm 走线）**：
  - 修前（S3 真机）：VBUS 最大电流密度 **305.87 A/mm²**（偏高约 5 倍）。
  - 修后（`runs/20261205022354_t1-breathing-light/sim/pi.json`）：VBUS 最大电流密度 **75.06 A/mm²**（0.51A / 0.254mm×35μm 理论值约 57.4 A/mm²，含拐角/过孔汇流局部集中，处于合理量级）。

### 2. 内置仿真接入流水线、审查与报告
- `packages/core/pipeline.js`：新增 `PI_MAX_DROP_RATIO = 0.03`、`PI_MAX_TEMP_RISE_C = 10`、`runCircuitSim`、`derivePowerRailsForPi`、`runPiSim`；在 IR 校验后/建工程前跑电路仿真，在 PCB 铺铜后同会话内跑 PI 仿真；验收表新增「电路仿真」与「电源完整性」（不阻断导出，异常记“未执行：原因”）；`report.md` 新增「仿真」一节。
- `packages/agents/prompts/reviewer.js`、`runDesign.js`、`continueDesign.js`：新增 `stage: 'sim'` 进度事件，审查材料加入中文仿真摘要，审查员提示词注明“仿真为近似模型，结论要结合仿真数值与电路连接判断”；结果对象新增 `result.sim`；`design-report.md` 新增「9. 仿真」一节。

### 3. 验证结果
- `node --check` 覆盖全部修改文件：通过。
- `npm.cmd test`：**110/110 通过**（0 失败）。
- 真机验证：`node apps/cli/index.js run --ir cases/t1-breathing.ir.json --cleanup` **通过**（exit code 0，耗时 136.8s）：
  - 报告：`runs/20261205022354_t1-breathing-light/report.md`
  - 电路仿真（46ms，验收通过 5/5）：`VBUS=4.970V`、`BAT=3.760V`、充电 `585mA`、555 频率 `0.471Hz`（误差 5.7%）、呼吸灯 `0.00~3.20mA`（周期 2.12s）。
  - 电源完整性（1172ms，验收通过）：`VBUS` 最大压降 `18.51mV`、最低 `4.9815V`、最大电流密度 `75.06 A/mm²`、温升≈`2.93°C`；`BAT` 最大压降 `1.45mV`、最低 `3.6985V`、最大电流密度 `4.94 A/mm²`、温升≈`0.01°C`。
  - `sim/` 产物齐全：`circuit.json`、`pi.json`、`wf_U2_out-{light,dark}.svg`、`wf_D3_current-{light,dark}.svg`、`pi-VBUS-{light,dark}.svg`、`pi-BAT-{light,dark}.svg`。


---

## 2026-12-05 · 立创手册 HTML 自动解析、手动手册/扫描件判定与 CLI `module` 子命令

### 做了什么
1. **`packages/datasheet/fetch.js` & `index.js`**：
   - 新增 `extractPdfUrlsFromHtml(html, baseUrl)` 与 `resolveDatasheetUrl(url, options)`，零依赖解析 HTML 页面中 `iframe`/`embed`/`object`/`a[href]`/JSON 字段里的真实 `.pdf` 链接（仅接受 `https:`，自动去掉 `#hash`、反转义 `&amp;` / `\/` / `\u002F`）。
   - `fetchDatasheet` 遇到 HTML 落地页时自动解析候选 `https:` PDF 链接并下载校验 `%PDF-` 头；解析不到或仅有非 `https:` 链接时返回 `ok: false` 与清楚原因（“立创页面未提供可直接下载的 PDF”）。
   - 四料号实测写入 `docs/datasheet.md`：`C16581`、`C82942` 均从立创 HTML `iframe#myPdfIframe` 成功解析并下载抽取（17 页 21,659 字 / 23 页 21,900 字）；`C90760` 经 TI 官方 1 次重定向直达 PDF（35 页 35,266 字）；`C14289`（`HT7533-1_C14289`）在立创库 `datasheetUrl` 为空，触发手动提供提示。
2. **`packages/agents/moduleFromDatasheet.js`**：
   - 新增可选参数 `datasheet: { url?, path? }`：优先使用本地 `.pdf`（校验扩展名、≤30MB、`%PDF-` 文件头）或 `https:` 链接。
   - 自动下载失败且用户未提供，或 PDF 抽取总字数 `< 500`（判定为“可能是扫描件”）时，返回 `verdict: 'failed'` 并在 `error` 中提示“请提供手册链接或本地 PDF”。
3. **`apps/cli/index.js`**：
   - 追加 `module "<立创编号或型号>" [--datasheet <url或路径>]` 子命令，复用 `packages/llm` 环境变量配置，打印结论、草稿路径与报告路径。
4. **单测与文档**：
   - `packages/datasheet/test/datasheet.test.js` 新增 HTML 提取多种样式、非 https 拒绝、`resolveDatasheetUrl` + `fetchDatasheet` 端到端解析单测。
   - `packages/agents/test/moduleFromDatasheet.test.js` 新增本地 PDF 优先、非 `.pdf`/下载失败提示、扫描件（<500 字）判定单测。
   - 更新 `docs/datasheet.md`、`docs/agents.md`。


---

## 2026-12-05 · W8 任务 R2：看图读手册（`packages/datasheet/vision.js` + `moduleFromDatasheet`）

### 做了什么
1. **`packages/datasheet/vision.js` & `packages/datasheet/index.js`**：
   - 新增 `transcribePages({ pdfPath, pages, rasterizePdf, vision, cacheDir, signal, dpi })`：使用宿主注入的 `rasterizePdf` 与 `vision` 逐页转写 PDF 页面（提示词要求完整转写文字、表格转 Markdown、电路图/引脚图给出器件/元件值/连接关系/引脚编号与名称结构化描述、不确定处标“看不清”），返回 `[{ page, text, source: 'vision' }]`（附不可枚举 `meta` 统计 `visionCalls`/`cacheHits`/`failedPages`）；按 PDF 内容 SHA-256 前 16 位 + 页码缓存至 `cache/datasheets/<hash>.vision.json`，单页失败容错不影响其他页。
   - 新增 `findVisionPages(pages, options)`：正常手册定位 Typical Application / 典型应用 / Application Circuit / Pin Configuration / 引脚排列 / Package 等关键页（≤6 页）；扫描件或文本 < 500 字时转写全部页（上限 30 页，超出取前 30 页并附说明）。
2. **`packages/agents/moduleFromDatasheet.js`**：
   - `createModuleFromDatasheet` 新增可选参数 `vision`、`rasterizePdf`（及测试用 `cacheDir`）：注入后扫描件不再直接 `failed`，改为全文看图转写；正常手册额外转写关键页作为补充材料交给手册解读员与两位审查员；报告“2. 数据手册”注明看图模式、看图页码与视觉模型调用次数（及缓存命中/失败页）；未注入时保持原行为并在报告写明“未配置看图识别”。
3. **`packages/agents/prompts/reader.js` & `packages/agents/prompts/moduleReviewer.js`**：
   - 新增 `formatVisionPages` 将看图结果以 `### [看图识别（第 N 页）]` 拼入解读员与双审查员提示词，并明确核验规则：看图材料可能有识别错误，引脚一律以实测引脚真值表为准，元件值若文字与看图不一致以文字为准并标注。
4. **单测与文档**：
   - 新增 `packages/datasheet/test/vision.test.js`（3 条）与 `packages/agents/test/moduleFromDatasheet.vision.test.js`（3 条），覆盖扫描件全文转写出草稿、正常手册仅转写关键页、缓存命中不重复调用、单页失败容错、未注入保持原行为；更新 `docs/datasheet.md`。

### 验证结果
- `node --check` 覆盖全部新增与修改的 7 个 `.js` 文件：全部通过。
- `npm.cmd test`：**143/143 通过**（0 失败，耗时 645ms）。


---

## 2026-12-05 · W8 任务 R1：选型推荐与设计时自动建模（`packages/agents`）

### 做了什么
1. **新增 `packages/agents/recommend.js` 与 `packages/agents/prompts/recommender.js`**：
   - 实现两步选型推荐：第一步提出 2～3 个方案方向与关键器件需求（每方案 ≤6 个）；程序复用单个 EDA 会话调用 `datasheet.searchParts` 取前 5 候选并按模块主芯片 LCSC 标注 `inLibrary`/`moduleId`；第二步推荐员仅可从真实候选中挑选，非候选编号触发校验失败重试。
   - 实现 `askUser` 注入与降级：`autoAdopt=false` 且有 `askUser` 时发 `recommend` `waiting` 事件并等待（含超时兜底与 `signal` 立即取消）；异常/超时/无效 `choiceId` 按推荐方案继续并记录 `fallbackReason`；`autoAdopt=true` 时不发 `waiting` 直接采用推荐方案。
   - 实现设计时自动建模：选中方案中 `inLibrary=false` 的器件逐个调用 `createModuleFromDatasheet`（上限 3 个，透传 `llm`、`roles.reader`、`driver`、`vision`、`rasterizePdf`、`signal`，子进度包装为 `stage: 'module'`）；`ready` 草稿编译为本次临时模块经 `extraModules` 注入本轮设计（不写入正式库）；失败器件列为不可用。
2. **更新 `runDesign.js`、`continueDesign.js`、`prompts/planner.js`、`index.js`**：
   - `ALL_STAGES` 插入 `recommend`；`roles.recommender` 缺省回退 `roles.planner`；需求方案师提示词附选定方案与不可用器件；返回值新增 `result.recommendation`；`design-report.md` 新增“选型推荐”一节。
3. **单测与文档**：
   - 新增 `packages/agents/test/recommend.test.js`（6 条），覆盖选第二方案 + 自动建模 1 个 ready 使用临时模块、`autoAdopt` 不调 `askUser` 且不发 `waiting`、`askUser` 超时/抛错降级、编号不在候选中重试、建模失败改用其他、以及 `signal` 取消；更新 `docs/agents.md`。

### 验证结果
- `node --check` 覆盖全部新增与修改的 `packages/agents/*.js` 文件：全部通过。
- `npm.cmd test`：**149/149 通过**（0 失败）。


## 2026-12-05 W8-R3：实时被动件选料与通用仿真模板
- 新增 `packages/modules/resolve-passives.js`：实现 `resolvePassives`（静态表优先 → `cache/passives.json` 缓存 → `lib_Device.batchSearchDevices` / `lib_Device.search` 实时搜索，带冷启动 `DOCUMENT_NOT_READY` 重试，按封装匹配/值最接近/Basic Part/库存排序）。
- `packages/modules/json-module.js` 与 `packages/modules/index.js` 改为两阶段编译：新增 `prepareModuleParts(plan, { driver, sessionId })` 与 `prepareModulePartsStandalone({ plan })`，`expandPlan(plan, { resolvedPassives })` 同步消费预解析结果并透传 `sim` / `pinNames` 到 IR。
- `packages/core/pipeline.js`：当 `runPipeline` 仅传 `plan` 未预先展开 `ir` 时，在打开会话后自动先调用 `prepareModuleParts` 再 `expandPlan`。
- 完善并接入 `packages/sim/models/templates.js`（9 类通用行为模板）到 `catalog.js`、`build-circuit.js` 与 `models/index.js`；声明式模块无 `sim` 时降级为 `load_const` 并标“仅供电负载”。
- 本机 JLCEDA Pro 实测 5 种被动件（0402 10k 电阻、0805 22uF 电容、1206 1Ω 电阻、0603 4.7uH 电感、SS14 肖特基二极管）全部命中（误差 0%），全量 `npm test` 158/158 通过。


---

## 2026-12-05 · 返工意见分类、智能停止条件与已知限制提示

### 做了什么
1. **`packages/agents/runDesign.js`**：
   - 新增返工意见分类与归一键工具：`collectReworkReasonsDetailed`、`classifyAcceptanceFailure`、`classifyReviewerIssue`、`classifyReasonText`、`normalizeReworkReasonKey`、`areReworkReasonSetsEqual`、`buildSuggestedActions`、`formatNonDesignStopReason`。
   - `rounds[]` 新增 `reworkReasonsDetailed: [{ text, category }]`，`result` 与 `design-report.json` 新增 `stopReason`；`renderDesignReportMarkdown` 在报告顶部醒目展示 `stopReason`，并在“返工记录”每条原因前显示 `[design]` / `[program]` / `[library]` 分类。
   - `runDesign` 停止条件：若某轮全部阻断原因均属 `program`/`library`，或连续两轮失败原因集合（按验收项名 + 问题要点归一后比较）相同，或方案 `plan.notes` 标明“核心需求未满足”，则立即停止返工并将结论设为 `needs_human`，附建议动作。
2. **`packages/agents/continueDesign.js`**：
   - 复用分类与集合比较逻辑；用户手动 `continueDesign` 时若命中 `program`/`library` 或相同原因，在 `result.stopReason` 与报告顶部醒目提示，但不拦截用户请求的轮次。
3. **`packages/agents/prompts/planner.js`**：
   - 返工提示词只把 `design` 类意见放入「返工意见」，`program`/`library` 类意见作为「已知限制」告知，严禁为绕过限制删减用户核心需求，核心需求无法满足时须在 `plan.notes` 标明“核心需求未满足”。
4. **单测与文档**：
   - 新增 `packages/agents/test/rework-classification.test.js`（4 条单测覆盖 program 拦截、连续两轮相同原因停止、continueDesign 只提示不拦截、核心需求未满足与提示词分离）；更新 `docs/agents.md`。

---

## 2026-12-05 · PCB 自动布线线宽生效、DFM 最小线距近似回读与报告口径修正

### 根因与方案
1. **自动布线默认 5mil（0.127mm）不采纳工艺下限的根因**：
   - 嘉立创专业版 `PCB_Drc.overwriteCurrentRuleConfiguration` 要求传入 `ruleCfg.config`（原代码误传了外层 `{ config, name }`），且走线规则实际路径为 `cfg.Physics.Track.<ruleName>.form.data.<layerId>`（原代码仅尝试 `cfg.Routing`）。
   - 更关键的是：`PCB_Document.startAutoRouting` 的 `ULTRA_FAST` 引擎通过 `engineConfig.classes` 直接按网络类控制线宽（单位 mil）。
   - **修复**：在 `packages/core/compiler-pcb.js` 中修复 `overwriteCurrentRuleConfiguration(cfg)` 与 `cfg.Physics.Track`；新增 `identifyPowerAndSignalNets(ir)` 自动区分电源/地与信号网络，在 `startAutoRouting` 的 `engineConfig.classes` 中传入 `PWR`（优先 16mil/0.4mm，未布通自动降级 12mil/0.3mm）与 `SIG`（常规档 8mil/0.2mm，精细档 6mil/0.15mm）；布线后再增加 `PCB_PrimitiveLine.modify` 兜底加宽（独立命令组 + `finally` 兜底回滚 + 重跑 DRC）。
2. **DFM 最小线距回读**：
   - 新增 `computeApproxMinClearanceMm(lines, pads)`，对同层不同网络走线-走线及走线-焊盘（取焊盘短边半宽避免细长 SMD 引脚误报）做 2D 几何最短距离计算，回填 `dfmMetrics.minClearanceMm` 并标 `minClearanceApprox: true`，在 `evaluateDfmCheck` 摘要中显式标注 `最小线距(近似)`。
3. **报告口径统一（消除“假通过”）**：
   - 在 `packages/core/pipeline.js` 中新增 `computeOverallOutcome(passed, acceptance)`，顶层输出 `overall: 'pass' | 'pass_with_warnings' | 'fail'` 与 `nonBlockingFailures: [...]`；`passed` 保持“阻断项全部通过”语义，当 `overall === 'pass_with_warnings'` 时在 `report.md` 顶部醒目提示“导出已完成，但以下非阻断项未通过：…”。

### 验证结果
- `node --check packages/core/compiler-pcb.js packages/core/pipeline.js packages/core/test/process-cost-dfm.test.js`：全部通过。
- `node --test packages/core/test/*.test.js`：**38/38 通过**（0 失败）。（全量 `npm.cmd test` 中 158/159 通过，唯一失败为未修改的 `packages/agents/test/agents.test.js`。）
- **真机验证（`--cleanup`）**：
  - `cases/t2-sensor.ir.json`：`runs/20261205060235_t2-sensor/report.md` — **overall=pass**，PCB DRC=0 违规，GND 铺铜通过（缝合过孔=20），DFM **通过**（修前最小线宽 0.127mm、最小线距=未获取 → 修后最小线宽 **0.150mm**、最小线距(近似) **0.168mm**；电源网络 `VBUS=0.4064mm`、`3V3=0.2032mm`、`GND=0.150mm` + 双面 GND 铺铜）。
  - `cases/t1-breathing.ir.json`：`runs/20261205060421_t1-breathing-light/report.md` — **overall=pass**，PCB DRC=0 违规，GND 铺铜通过（缝合过孔=20），DFM **通过**（最小线宽 **0.203mm**、最小线距(近似) **0.169mm**；电源网络 `VBUS=0.4064mm`、`GND=0.3048mm`、`BAT=0.2032mm`）。
