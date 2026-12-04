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
