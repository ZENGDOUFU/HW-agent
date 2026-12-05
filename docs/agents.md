# 多 AI 成员编排与模型适配说明（W2）

本文档说明 `packages/agents/` 与 `packages/llm/` 的架构、接口、环境变量配置及报告产出。

## 1. 角色与编排流程

`runDesign` 按以下状态机推进，纯 Node CommonJS、零第三方依赖：

1. **需求接收（`requirement`）**：加载 `packages/modules` 的 `listModules()` 目录。
2. **需求方案师（`planner` → `plan`）**：只能从模块目录选模块并写端口级连接（`实例.端口`），不许发明模块或引脚级连线；输出经 `PLANNER_SCHEMA` + `validatePlan(plan)` 校验，不通过时带错误信息自动重试（最多 3 次）。
3. **选型组装师（`sourcer` → `sourcing`）**：复核并调整模块参数（如充电电流、闪烁频率），通过 `SOURCER_SCHEMA` + `validatePlan(plan)` 后调用 `expandPlan(plan)` 展开电路 IR。
4. **W1 确定性流水线（`schematic` / `pcb` / `drc` / `export`）**：调用 `packages/core` 的 `runPipeline` 完成原理图、网表等价比对、料号检查、PCB 布局布线、DRC 与生产文件导出。
5. **下单阶段（`order`）**：W2 不生成下单链接，一律发送 `status: "skipped"`。
6. **双审查员交叉审查（`reviewerA` + `reviewerB` → `review`）**：两位审查员并行独立审查（不看对方结论），输出 `{ verdict, issues[] }`；程序自动计算 `disagreements`（结论不一致及不重合问题）。任一 `fail` 时报告总结论标“审查未通过”。
7. **报告落盘**：写入 `runDir/design-report.json` 与 `runDir/design-report.md`。

## 2. 进度事件序列（`onProgress`）

```json
[
  { "stage": "requirement", "status": "running", "message": "正在解析需求与加载模块目录" },
  { "stage": "requirement", "status": "done", "message": "已加载 N 个已验证模块" },
  { "stage": "plan", "status": "running", "message": "需求方案师正在生成 Spec 与模块方案" },
  { "stage": "plan", "status": "done", "message": "方案已通过校验：..." },
  { "stage": "sourcing", "status": "running", "message": "选型组装师正在核对模块参数并展开电路 IR" },
  { "stage": "sourcing", "status": "done", "message": "IR 展开完成：..." },
  { "stage": "schematic", "status": "running", "message": "正在运行 W1 确定性流水线..." },
  { "stage": "schematic", "status": "done", "message": "原理图编译、DRC 与网表等价校验通过" },
  { "stage": "pcb", "status": "done", "message": "PCB 布局与自动布线完成" },
  { "stage": "drc", "status": "done", "message": "PCB DRC 清零通过" },
  { "stage": "export", "status": "done", "message": "Gerber / BOM / 坐标导出完成" },
  { "stage": "order", "status": "skipped", "message": "W2 阶段不生成下单链接" },
  { "stage": "review", "status": "running", "message": "两位审查员正在并行独立审查设计结果" },
  { "stage": "review", "status": "done", "message": "双审查员一致通过（分歧 0 项）" }
]
```

## 3. 独立 CLI 与 `packages/llm` 环境变量

独立命令行用法：

```bash
node apps/cli/index.js design "锂电池供电的 555 呼吸灯板，能 Type-C 充电" --cleanup
```

环境变量配置（OpenAI 兼容协议，密钥绝不写入日志）：

- 默认配置：`LCEDA_LLM_BASE_URL`、`LCEDA_LLM_API_KEY`、`LCEDA_LLM_MODEL`
- 按角色覆盖（便于交叉审查使用不同厂商）：`LCEDA_LLM_<ROLE>_BASE_URL`、`LCEDA_LLM_<ROLE>_API_KEY`、`LCEDA_LLM_<ROLE>_MODEL`
  - 例如给审查员 B 单独配置另一家厂商：`LCEDA_LLM_REVIEWERB_BASE_URL`、`LCEDA_LLM_REVIEWERB_API_KEY`、`LCEDA_LLM_REVIEWERB_MODEL`。

## 4. `llm` 调用函数约定与默认输出目录

- **`llm({ role, agent, model, system, prompt, timeoutMs, signal })` 返回值**：
  - 支持直接返回文本字符串（`string`），也支持返回对象 `{ text: string, model?: string }`。
  - 报告中记录每次调用的 `model` 时：优先取返回对象中的 `model`；其次取 `roles[role].model`；若仍为空则记为 `(执行者默认)`。
- **默认输出目录（`outDir`）**：
  - `runDesign` 未传 `outDir` 时，默认落盘到基于仓库路径的 `<repo>/runs/<timestamp>_design/`（不再依赖进程当前工作目录 `process.cwd()`）。
- **审查误报自动核对**：
  - 审查材料自动附带模块端口表、`plan.connections` 以及带器件型号与引脚功能注释的网表（示例见 `docs/review-material-example.md`）。
  - 审查员返回的 `issues` 会自动与电路 IR 核对（原则：绝不把结论往“通过”方向改）：
    - 只把“在 IR 中真实存在的位号”的引用当作可核对引用（`PH2.0`、`TP4056` 等型号文字不触发）；引用了不存在位号的问题不自动降级，保留计入结论并附注提示；
    - 仅当问题声称两个确实存在的引脚同网/短接而 IR 中它们不同网（或反之声称断开而 IR 中它们同网）时，才标记 `mismatch: true`、`tag: "与 IR 不符（自动核对）"` 与 `mismatchReason`；
    - 若某审查员原判 `fail` 且全部问题均被标不符，该审查员结论改为 `needs_human`（需人工确认），总结论不能是“通过”；
    - `reviewer` 提示词内置常见标准接法清单（555 无稳态 RESET 接 VCC、CONT 经电容接地；USB-C CC 各 5.1k 下拉；TP4056 TEMP 不用时接地等），并要求每条 `high` 问题必须先引用注释网表中相关网络的完整引脚行作为证据。

## 5. W3 扩展：自动返工、预览图与下单链接

- **自动返工（`maxRework`）**：
  - `runDesign({ ..., maxRework = 2 })` 支持在 W1 验收有失败项或任一审查员 `effectiveVerdict === 'fail'` 时自动进入下一轮返工（最多 `maxRework` 轮返工，即总计最多 `1 + maxRework` 轮）。
  - `needs_human` 不触发返工，直接结束并标“需人工确认”；被自动核对标为 `mismatch` 的问题不作为返工依据。
  - 返工时把失败验收项 + 未标 `mismatch` 的 `high`/`medium` 审查问题整理为返工意见，连同上一轮方案交给需求方案师修订（严格约束只能改模块参数、增删模块或改连接，不得改用户需求），再走 `validatePlan` → `sourcer` → `expandPlan` → 流水线 → 双审。
  - 进度事件新增 `stage: "rework"`（`status: "running" | "done" | "failed"`，`data: { round, reasons }`），每轮所有事件的 `data` 均带 `round`；取消时立即停止，不再开新一轮。
  - 返回值新增 `rounds`、`previews`、`projectPath`；`design-report.md` 新增“预览图”与“返工记录”（含每轮方案 diff）两节。
- **预览图（`packages/core/preview.js`）**：
  - 流水线在导出生产文件后（同一会话内）导出原理图整页 PNG（`sch_ManufactureData.getPngFile`，宽 1600）与 PCB 视图 PNG（`zoomToBoardOutline` + `getCurrentRenderedAreaImage`）到 `runDir/previews/`；失败只记原因，不影响验收结论。
- **下单链接（`packages/core/order.js`）**：
  - 导出 `getOrderLinks({ driver, projectPath, kinds: ['pcb', 'smt'] })`，打开工程与 PCB 文档后调用 `getPcbOrderUrl` / `getSmtComponentsOrderUrl` / `getComponentsOrderUrl` 并销毁会话。绝不在流水线或 `runDesign` 里自动调用，严禁调用 `place*Order`。

## 6. W4 扩展：接着返工与用户发现复审

- **接着返工（`continueDesign`）**：
  - 入口：`continueDesign({ prev, extraRounds = 1, extraReasons = [], llm, roles, driver, outDir, onProgress, signal, cleanup })`。
  - `prev` 支持传入上一次 `runDesign` / `continueDesign` 的结果对象，或 `design-report.json` 文件路径（亦兼容 `runDir` 目录路径）。
  - 起点为 `prev` 最后一轮方案，返工意见为“上一轮未解决的意见 + `extraReasons`”（自动去重）；轮次编号接续在 `prev.rounds` 之后，最多再跑 `1～3` 轮。
  - 返回结构与 `runDesign` 一致，额外附带 `parentRunDir` 指向上一次运行目录；`design-report.md` 的“返工记录”完整保留之前轮次并标注“来自上一次运行”。
  - 停止规则同 `runDesign`：任一轮通过即结束，`needs_human` 立即停止，`signal` 取消立即停止并清理会话。
- **用户发现复审（`reviewUserFinding`）**：
  - 入口：`reviewUserFinding({ prev, finding, llm, roles, onProgress, signal })`。
  - 两位审查员（`reviewerA`、`reviewerB`）并行独立拿到需求、最后一轮方案、带引脚功能注释的网表（复用 `renderReviewMaterial`）、验收表及用户原话；提示词明确要求先理解非硬件专业用户的真实意图再核查，不属实时用通俗中文解释原因。
  - 强制要求在 `evidence` 中引用带引脚功能注释网表的原行；缺失有效证据时自动降级为 `unsure`；对声称的引脚连接关系按 IR 自动核对并将核对结果写入 `explanation`。
  - 结论合成：两位均 `valid` → `valid`；均 `invalid` → `invalid`；其余 → `unsure`。`valid` / `unsure` 时产出可直接作为 `continueDesign({ extraReasons })` 输入的中文 `reasons`（含用户原话要点）。
  - 进度事件：`stage: "finding"`，`status: "running" | "done" | "failed"`。


## 7. W5 扩展：工艺档案、基础库优先、成本估算、DFM 与载流检查

- **工艺档案（`packages/core/process.js`）**：提供 `listProcessOptions()`、`normalizeProcess(input)`、`orderChecklist(process)`；分为 `design`（层数、铜厚、线宽线距档位、彩色丝印；4 层列出但禁用并标“暂不支持自动布线”）与 `order`（板厚、阻焊色、字符色、表面处理、数量）两组。
- **工艺生效与导出**：`compilePcb` 按 `traceTier`/`copperOz` 尝试通过 `pcb_Drc.getCurrentRuleConfiguration` 设定 PCB 规则并使铺铜间距/过孔随档位调整；`exportManufactureFiles` 在 `colorSilkscreen=true` 时向 `getGerberFile` 透传 `colorSilkscreen: true`。
- **基础库统计与成本估算（`packages/core/checks.js`、`packages/core/cost.js`）**：按真机实测字段 `otherProperty['JLCPCB Part Class']` 区分基础库/扩展库/未知；`estimateCost` 输出粗估 PCB 打样区间、扩展库换料费（每类 ¥20 粗估，待确认）与 BOM 物料费（无单价时标“未获取”）。
- **DFM 与走线载流**：验收表新增“工艺匹配（DFM）”与“走线载流”（IPC-2221 外层近似公式 ΔT=10°C，电流取电源模块端口 `currentMa` 估计值），两项失败不阻断导出，但计入审查材料。
- **编排与报告**：`runDesign` / `continueDesign` 新增 `process` 参数，结果返回 `process`、`cost`、`orderChecklist`，`design-report.md` 新增“工艺与成本”一节；`sourcer` 提示词要求同功能优先基础库。

## 8. W6 扩展：内置仿真接入（电路仿真 + 电源完整性）

- **阶段与进度**：`ALL_STAGES` 新增 `'sim'`（位于 `'sourcing'` 之后、`'schematic'` 之前）；`expandPlan` 之后先执行电路仿真（写 `runDir/sim/circuit.json` 与 `*-light.svg`/`-dark.svg`），PCB 铺铜之后同一会话内执行电源完整性仿真（写 `runDir/sim/pi.json` 与 `pi-<网络>-light.svg`/`-dark.svg`）。
- **审查材料与提示词**：`renderReviewMaterial` 自动附带「仿真检查摘要」（中文），`REVIEWER_SYSTEM_PROMPT` 明确说明仿真为近似模型，结论需结合仿真数值与电路连接综合判断。
- **返回结构与报告**：`runDesign` / `continueDesign` 结果新增 `sim: { circuit: { checks, waveformFiles, unsupported }, pi: { nets: [{ net, maxDropMv, minV, tempRiseC, heatmap: { light, dark } }] } }`；`design-report.md` 新增「9. 仿真」一节。验收表新增「电路仿真」「电源完整性」两项，初期不阻断导出，失败项进入返工意见，仿真异常仅记“未执行：原因”。

## 9. W7 扩展：从芯片数据手册生成声明式模块（`createModuleFromDatasheet`）

- **入口与导出**：`packages/agents/index.js` 导出 `createModuleFromDatasheet`、`buildTestPlanForDraft`、`createDynamicHeaderModule`、`renderModuleReportMarkdown`、`MODULE_STAGES`，以及转调 `packages/modules` 的 `approveModuleDraft`、`rejectModuleDraft`、`listModuleDrafts`、`listUserModules`、`removeUserModule`。
- **依赖注入**：`createModuleFromDatasheet` 接受可选 `deps: { modules, datasheet, runPipeline }`，便于离线单元测试与并行开发。
- **角色**：新增 `roles.reader`（手册解读员，未配置时回退到 `roles.planner`），配合 `reviewerA`、`reviewerB` 双独立审查。
- **阶段与事件序列（`onProgress`）**：`part` → `datasheet` → `pins` → `extract`（校验失败带错误重试 ≤3）→ `validate` → `build`（自动生成试画方案：5V 用 `usb_c_power_in`、3.3V 用 `usb_c_power_in + ldo_3v3`、其他电压用动态排针输入模块，其余端口引出到排针，调 `expandPlan` + `runPipeline({ cleanup: true })`）→ `review`（双审独立核对手册页码、引脚真值与试画验收表，沿用 W3 IR 自动核对规则）。
- **手动手册与扫描件判定**：
  - 支持可选参数 `datasheet: { url?, path? }`：优先使用用户提供的本地 `.pdf`（校验扩展名、≤30MB 与 `%PDF-` 文件头）或 `https:` 链接。
  - 自动下载失败且用户未提供，或抽取文本总字数 `< 500`（判定为“可能是扫描件”）时，返回 `verdict: 'failed'` 并在 `error` 中提示“请提供手册链接或本地 PDF”。
- **CLI 子命令**：`node apps/cli/index.js module "<立创编号或型号>" [--datasheet <url或路径>] [--out <输出根目录>]`，读取 `packages/llm` 环境变量配置，打印结论、草稿路径与报告路径。
- **结论与落盘**：`verdict` 为 `'ready' | 'needs_fix' | 'failed'`，绝不自动批准；草稿经 `modules.saveDraft` 落盘，中文报告写入 `runs/<ts>_module/report.md`。

## 10. W8 扩展：选型推荐与设计时自动建模（`recommend` / `module`）

- **新增参数**：`runDesign` / `continueDesign` 新增 `askUser`、`autoAdopt`（默认 `false`）、`autoImportModules`（默认 `true`）、`vision`、`rasterizePdf`（以及测试注入项 `searchPartsImpl`、`createModuleFromDatasheetImpl`、`skipRecommend`）。
- **新增角色与阶段**：
  - 角色 `roles.recommender`（选型推荐员，未配置时回退到 `roles.planner`）。
  - `ALL_STAGES` 在 `requirement` 之后、`plan` 之前插入 `'recommend'`。
- **两步推荐流程（`packages/agents/recommend.js`、`prompts/recommender.js`）**：
  1. 第一步：推荐员提出 2～3 个方案方向及关键器件需求（每方案 ≤ 6 个）。
  2. 实时检索：程序只开一个 EDA 会话调用 `datasheet.searchParts` 为每个需求取前 5 个候选，查完立即关闭会话；按已有模块主芯片 LCSC（含声明式 `source.lcsc`/主芯片 `U` 与内置模块提示表）标注 `inLibrary` 与 `moduleId`。
  3. 第二步：推荐员只能从真实候选中挑选器件并输出 `options`、`recommendedId`、`reason`；任何不在候选列表中的 `lcsc` 均触发校验失败并自动重试。
- **用户选择（`askUser`）**：
  - 当 `autoAdopt=false` 且注入了 `askUser` 时，发 `{ stage: 'recommend', status: 'waiting', data: { options, recommendedId, reason } }` 并等待返回 `{ choiceId }`（支持 `askTimeoutMs` 超时兜底，默认 30 分钟）；`autoAdopt=true` 或未注入 `askUser` 时不发 `waiting`、直接采用推荐方案。
  - `askUser` 抛错、超时或返回无效 `choiceId` 时，按推荐方案继续并在 `recommendation.fallbackReason` 与 `done` 事件中记录；`signal` 取消时立即停止。
- **设计时自动建模（`stage: 'module'`）**：
  - 当 `autoImportModules !== false` 时，对选中方案中 `inLibrary=false` 的器件逐个调用 `createModuleFromDatasheet`（最多 3 个，透传 `llm`、`roles.reader`、`driver`、`vision`、`rasterizePdf`、`signal`，子进度包装为 `stage: 'module'`）。
  - `verdict === 'ready'` 的草稿经 `compileJsonModule` 编译为本次临时模块，通过 `loadModules` / `validatePlan` / `expandPlan` 的 `extraModules` 注入本轮设计（不写入正式库），并在报告与结果中标注“临时模块（未入库）”。
  - `needs_fix` / `failed` 或超出上限的器件在需求方案师提示词中列为“不可用”，要求改用其他可用模块。
- **输出与报告**：
  - 返回值新增 `result.recommendation = { options, recommendedId, reason, choiceId, adoptedBy, fallbackReason?, importedModules, skippedParts? }`。
  - `design-report.md` 新增「选型推荐」一节，展示候选方案对比、器件表（含模块库状态）与自动建模结论。


## 返工意见分类与智能停止（runDesign / continueDesign）

- 每条返工意见均归类为三类之一（写入 `rounds[].reworkReasonsDetailed = [{ text, category }]`）：
  - `design`：AI 改方案可解决（模块选择、参数、连接、元件值，或拿不准时的默认兜底）；
  - `program`：程序/工具层面（W1 验收的工艺匹配/DFM、走线载流中线宽类、PCB 布线失败、导出失败、建模失败、仿真未执行等）；
  - `library`：需求功能在模块库中无可用模块且自动建模不可用（如命中 `unavailableParts` 或审查员指出模块库缺失）。
- 停止条件：
  - `runDesign` 中若某轮所有阻断性原因均属于 `program`/`library`，或连续两轮失败原因集合（按验收项名 + 问题要点归一后比较）相同，或方案 `plan.notes` 标明“核心需求未满足”，则不再继续返工，将本轮结论设为 `needs_human`、写入 `result.stopReason` 与建议动作；
  - `continueDesign`（用户手动接着返工）命中同类原因时仅在 `result.stopReason` 与报告顶部醒目提示，不拦截用户请求的轮次；
  - `buildPlannerPrompt` 仅把 `design` 类意见放入「返工意见」，`program`/`library` 类意见放入「已知限制」，明确要求不得为绕过限制而删减用户核心需求。
