# 嘉立创EDA CLI 探针实测结论（W0）

- **测试时间**：2026-12-04
- **客户端版本**：`JLCEDA Pro 4.1.123.e61f456f`（可执行文件 `D:\0.1软件\lceda-pro\lceda-pro.exe`）
- **运行模式**：`HALF_OFFLINE`（`config.json` 中 `APP_PROJECT_DIR` 为 `C:\Users\Zeng\Documents\LCEDA-Pro\projects`）
- **驱动层**：`packages/lceda/index.js`（纯 Node CommonJS，Node v26.13.1，零第三方依赖）
- **API 签名存档**：`docs/ref/api/classes.json`（728 项）及 23 个核心类 JSON（`docs/ref/api/<ClassName>.json`）

---

## 探针 1：原理图 Source API 探针（入网方式、No-Connect、DRC 与网表）

### 1. 做了什么
脚本：`probes/probe1-schematic.js`（并在 `probes/probe2-pcb.js` 重新打开 `.eprj3` 后做了二次复核）。
在 `APP_PROJECT_DIR` 中新建工程 `probe-sch-20261204090952`，通过 `lib_Device.getByLcscIds` 精确查询并放置 5 颗基础料（`R1`/`R3`: C21190 1kΩ、`R2`/`R4`: C25804 10kΩ、`C1`: C14663 100nF），用 `sch_SourcePin.getGeometry` 读取每颗料的精确引脚坐标与 `side`，分别测试 4 种操作：
1. **方式 ①（引脚短线 + `sch_SourcePrimitiveWire.add` 带 `net`）**：`R1` 与 `R2` 各拉 20mil 短线并指定 `net: 'NET_WIRE'`。
2. **方式 ②（引脚短线 + `sch_SourcePrimitiveAttribute.addNetLabel`）**：`C1` 与 `R4` 各拉 20mil 短线（不带 `net`），在短线端点放置 `NET_LABEL` 网络标签。
3. **方式 ③（电源/地 `sch_SourcePrimitiveComponent.addNetFlag`）**：`R1`/`R3` 拉短线接 `Power`（`VCC`），`R2`/`C1` 拉短线接 `Ground`（`GND`）。
4. **未用引脚 `sch_SourcePin.setNoConnect`**：`R3`、`R4` 的另一端设置 `noConnect: true`。

随后等待落盘（`waitForPersistReady`）、打开原理图页并等待画布一致（`waitForAllDocsConsistent`），执行 `sch_Drc.check` 与 `sch_Netlist.getNetlist('Protel2')`。

### 2. 结果与证据
- **三种入网方式全部生效**：Protel2 网表（4,682 字节）完整输出了 4 个网络，所有引脚连接关系与设计 100% 一致：
  - `VCC`: `R1-2`, `R3-2`（方式 ③ `addNetFlag`）
  - `GND`: `R2-1`, `C1-2`（方式 ③ `addNetFlag`）
  - `NET_WIRE`: `R1-1`, `R2-2`（方式 ① `Wire.add` 带 `net`）
  - `NET_LABEL`: `C1-1`, `R4-2`（方式 ② `addNetLabel`）
- **No-Connect 生效**：未出现 `CHECKFLOATPIN`（悬空引脚）警告。
- **原理图 DRC**：**零 error / 零电气违规**；仅有 1 条 `warn`（`ATTRMATCHCODE`，来自 `C1` 库属性模板本身，非连线或电气错误）。
- **网表引脚格式确认**：Protel2 网表按 **位号-引脚号** 输出（如 `R1-2`、`C1-1`），而非引脚名。
- **证据文件**：
  - `probes/out/probe1-result.json`（器件放置、引脚几何与各 Source 调用返回）
  - `probes/out/probe1-netlist-protel2-verified.net`（4,682 字节完整 Protel2 网表）
  - `probes/out/probe1-netlist-jlceda.json`（JLCEDA JSON 格式网表对照）
  - `probes/out/evidence/probe1/*.json`（CLI 调用信封落盘）

### 3. 能用的做法
- **推荐原理图入网方案**：
  - 普通信号网络：优先使用 **方式 ①（引脚短线 + `sch_SourcePrimitiveWire.add` 带 `net`）**，一次 API 调用即可完成引出线与入网，减少图元数量且避免标签坐标偏移；若需要显式网络标签样式，**方式 ②（短线 + `addNetLabel`）** 同样完全可用。
  - 电源/地网络：使用 **方式 ③（短线 + `addNetFlag`）**，符合原理图阅读习惯。
  - 悬空引脚：统一调用 `sch_SourcePin.setNoConnect({ ..., noConnect: true })` 消除 `CHECKFLOATPIN`。
- 始终先调 `sch_SourcePin.getGeometry` 取真实引脚坐标和 `side`，绝不手算坐标。
- 原理图 DRC 门禁应使用详细模式 `sch_Drc.check(true, false, true)` 按 `type` 过滤 `fatalError` / `error`（不要只看布尔模式，因为库属性类 `warn` 也会让布尔模式返回 `false`）。

### 4. 踩的坑
1. **`createProject` 默认已自带原理图与 PCB**：新建工程后，客户端会自动生成 `Schematic1`（含 `P1`）、`pcb1` 和 `Board1`。若不检查直接再调 `createSchematic()` / `createPcb()`，会产生多余的 `Schematic1_1` / `pcb2`，容易导致写入页与激活页错位。
2. **新建工程后同会话立即读网表可能为空**：首次在 `createProject` 后的同一会话里写完 Source 并 `openDocument`、`waitForAllDocsConsistent()` 后，`getNetlist('Protel2')` 曾返回空头（20 字节）；但用 `open --path <xxx.eprj3>` 重新打开已落盘的工程并轮询 `getCurrentProjectInfo()` 就绪后，立即读到了完整 4,682 字节网表。后续编译器在 Source 写入落盘后，若发现网表为空应支持重开文档或重开工程兜底。

### 5. 对 `PLAN.md` 的影响
- **确认可行**：`PLAN.md` 第 2 节的「确定性编译器：放件 + 引脚短线入网 + 电源/地 net flag + 悬空脚 setNoConnect + Protel2 按位号-引脚号比对」路线完全成立。
- **细化建议**：将普通信号入网默认定为「引脚短线 + `sch_SourcePrimitiveWire.add` 带 `net`」（比额外挂 `addNetLabel` 更简洁稳定）；DRC 验收规则需区分 `error`/`fatalError` 与库属性 `warn`（如 `ATTRMATCHCODE`）。

---

## 探针 2：PCB 布局、自动布线、DRC 与制造文件导出探针

### 1. 做了什么
脚本：`probes/probe2-pcb.js`。
复用探针 1 的工程 `probe-sch-20261204090952`：
1. 用 `driver.open({ path: eprj3Path })` 打开工程，轮询等待 `getCurrentProjectInfo()` 就绪，打开关联 PCB 文档。
2. 在 `BOARD_OUTLINE` 层绘制 50×40mm（1969×1575 mil）闭合板框。
3. 调用 `pcb_Document.importChanges(realSchUuid, true)`（`force: true` 跳过弹窗）导入全部 5 颗器件与网络。
4. 遍历 `pcb_PrimitiveComponent.getAll()`，调用 `pcb_Primitive.getPrimitivesBBox([id])` 读取每颗器件的封装包围盒尺寸。
5. 按 3×2 网格（间距 400×450 mil）用 `pcb_PrimitiveComponent.modify` 把 5 颗器件摆入板框内。
6. 调用 `pcb_Document.startAutoRouting`（`ULTRA_FAST` 极速引擎，2 层板：Top=V, Bottom=H，invoke `timeoutMs: 900000`），轮询 `getAutoJobStatus` 至终态。
7. 执行 `pcb_Drc.check(true, false, true)` 与 `check(true, false, false)`。
8. 导出 Gerber、BOM、坐标文件到带时间戳的新目录 `exports_20261204091509/`。

### 2. 结果与证据
- **板框绘制**：成功（`outlineId` 有效）。
- **`importChanges`**：成功（`imported: true`，导入 5 颗器件）。
- **封装外形尺寸**：成功通过 `pcb_Primitive.getPrimitivesBBox([id])` 拿到所有器件真实包围盒（0603 封装约 `119.45 × 65.91 mil`）。此外通过 `doc api` 确认 `LIB_Footprint.getGeometry(footprintUuid, libraryUuid)` 也能在放置前直接获取封装几何。
- **自动布线**：**成功**，`state: "completed", progress: 100, partial: false`，耗时仅 **1,002 ms**。
- **PCB DRC**：**完全通过**，`boolPassed: true, violations: 0`。
- **制造文件导出**：全部成功落盘至 `%USERPROFILE%/Documents/LCEDA-Pro/projects/probe-sch-20261204090952/exports_20261204091509/`：
  - Gerber：`probe2_gerber.zip`（14,917 字节，`ok: true`）
  - BOM：`probe2_bom.csv.csv`（624 字节，`ok: true`）
  - 坐标文件：`probe2_pnp.csv`（2,278 字节，`ok: true`）
- **证据文件**：
  - `probes/out/probe2-result.json`
  - `probes/out/evidence/probe2/*.json`

### 3. 能用的做法
- **画板框**：使用 `eda.pcb_PrimitivePolyline.create('', EPCB_LayerId.BOARD_OUTLINE, eda.pcb_MathPolygon.createPolygon([x0, y0, 'L', x1, y0, x1, y1, x0, y1, x0, y0]), 10, false)`，能被自动布线器正确识别为闭合板框。
- **读取封装尺寸**：布局前可用 `LIB_Footprint.getGeometry`，布局后/导入后可直接用 `PCB_Primitive.getPrimitivesBBox([primitiveId])`（单位 mil）。
- **自动布线**：使用作业模型 `startAutoRouting` + `EPCB_AutoRoutingOptimization.ULTRA_FAST` + 轮询 `getAutoJobStatus(jobId)`，不阻塞且有明确终态与错误码。
- **文件导出**：导出前先由 Node 侧 `fs.mkdirSync(exportDir, { recursive: true })` 创建好带时间戳的目标目录，再调 `saveFileToFileSystem(exportDir, fileObj, fileName)`。

### 4. 踩的坑
1. **不能用 `pcb_PrimitiveLine.create` 画板框**：在 `BOARD_OUTLINE` 层调用 `pcb_PrimitiveLine.create` 会抛出 `Cannot read properties of undefined (reading 'primitiveId')`，导致无板框、自动布线直接报 `AUTO_ROUTE_FAILED: 未读到板框`。必须改用 `pcb_PrimitivePolyline.create` + `pcb_MathPolygon.createPolygon`。
2. **`saveFileToFileSystem` 不会自动创建不存在的子目录**：目标子目录 `exports_<ts>/` 未提前创建时，`saveFileToFileSystem` 返回 `false`；提前 `mkdirSync` 后即返回 `true`。
3. **`getBomFile('probe2_bom.csv', 'csv')` 会自动追加扩展名**：传入带 `.csv` 的文件名会生成 `probe2_bom.csv.csv`，调用时应传不带后缀的基名（如 `'probe2_bom'`）。
4. **`projInfo.name` 带前导斜杠**：`getCurrentProjectInfo().name` 返回 `"/probe-sch-..."`，拼接磁盘路径时需先去掉前导 `/`。
5. **`open --path <eprj3>` 后需轮询等待工程加载**：窗口刚打开时直接调 `openDocument` 可能返回 `undefined`（此时处于起始页 `doctype=-1`），轮询等待 `dmt_Project.getCurrentProjectInfo()` 非空后再操作即可稳定。

### 5. 对 `PLAN.md` 的影响
- **极大降低 W1 风险**：PCB 最难链路（板框 → `importChanges` → 读真实封装 bbox → 布局 → `ULTRA_FAST` 自动布线 → PCB DRC=0 → Gerber/BOM/坐标导出）已全线实测跑通，且 5 颗料布线仅耗时 ~1 秒。
- **布局算法可直接依赖真实 bbox**：`PCB_Primitive.getPrimitivesBBox`（mil 单位）和 `LIB_Footprint.getGeometry` 均可用，W3 碰撞检测与板边贴边布局有了可靠数据源。

---

## 探针 3：下单接口探针（只查不调）

### 1. 做了什么
脚本：`probes/probe3-order-api.js`。
仅通过 `doc api` 查询 `PCB_ManufactureData`（41 个方法）与 `SCH_ManufactureData`（17 个方法）的完整签名与说明，**未调用任何 `get*OrderUrl` 或 `place*Order` 方法**，不会产生真实订单数据。同时将 `doc api` 全量类清单（728 项）及 23 个核心类签名存档至 `docs/ref/api/*.json`。

### 2. 结果与证据
- **`PCB_ManufactureData` 下单相关方法**：
  - 获取下单链接（只返回 URL，适合 Agent 返回给用户确认后打开）：
    - `getPcbOrderUrl()` → `Promise<string | undefined>`（获取 PCB 下单页 URL）
    - `getSmtComponentsOrderUrl()` → `Promise<string | undefined>`（获取 SMT 元件下单页 URL）
    - `getComponentsOrderUrl()` → `Promise<string | undefined>`（获取元件下单页 URL）
    - `getLayoutOrderUrl()` → `Promise<string | undefined>`（获取 Layout 下单页 URL）
    - `get3DShellOrderUrl()` → `Promise<string | undefined>`（获取 3D 外壳下单页 URL）
  - 直接触发下单（带 `interactive: boolean, ignoreWarning: boolean`）：
    - `placePcbOrder`、`placeSmtComponentsOrder`、`placeComponentsOrder`、`place3DShellOrder`
- **`SCH_ManufactureData` 下单相关方法**：
  - `getComponentsOrderUrl()`、`getSmtComponentsOrderUrl()`
  - `placeComponentsOrder(interactive, ignoreWarning)`、`placeSmtComponentsOrder(interactive, ignoreWarning)`
- **证据文件**：
  - `probes/out/probe3-order-api.json`
  - `docs/ref/api/PCB_ManufactureData.json`
  - `docs/ref/api/SCH_ManufactureData.json`
  - `docs/ref/api/classes.json`

### 3. 对 `PLAN.md` 的影响
- **完全匹配安全策略**：`PCB_ManufactureData` 提供了无参的 `getPcbOrderUrl()` / `getSmtComponentsOrderUrl()` / `getComponentsOrderUrl()`，与 `PLAN.md` 第 8 节「默认只返回链接，用户确认后才打开」的设计完全契合。生产流程中应严禁自动调用 `place*Order`，仅在用户明确触发“生成下单链接”时调用 `get*OrderUrl`。
