# W8 接口约定（2026-12-05，总调度定）：选型推荐、设计时自动建模、看图读手册、实时被动件选料、通用仿真模板

## 1. 选型推荐与设计时自动建模（packages/agents，任务 R1）
runDesign / continueDesign 新增参数：
```js
{
  askUser,          // async ({ kind: 'recommend', title, options, recommendedId, timeoutMs }) => { choiceId } —— 宿主注入；缺省时自动采用推荐
  autoAdopt,        // true 时不询问，直接用推荐方案
  autoImportModules,// 默认 true：选定方案里模块库没有的芯片，自动走 createModuleFromDatasheet
  vision, rasterizePdf, // 透传给建模（见第 2 节）
}
```
新阶段 stage 'recommend'（位于 requirement 之后、plan 之前）：
1. 选型推荐员（role: recommender，缺省用 planner）读需求，提出 2～3 个方案方向，每个方案列关键器件需求（功能、关键参数，如“3.3V 500mA LDO”“带 Wi-Fi 的 MCU”）。
2. 程序为每个关键器件用 datasheet.searchParts 在嘉立创器件库实时搜索候选（名称、编号、封装、基础库/扩展库、库存/价格若有），推荐员只能从真实候选里选（不许编号）；同时标注“模块库已有 / 需要建模”。
3. 输出 options: [{ id, title, summary, pros: [], cons: [], parts: [{ need, lcsc, name, package, partClass, inLibrary: bool, moduleId? }], estCost?, difficulty }]，recommendedId 与推荐理由。
4. 事件 { stage:'recommend', status:'waiting', data:{ options, recommendedId } } → askUser → status done（data.choiceId）。
5. 对选中方案中 inLibrary=false 的器件：事件 stage 'module'（status running/done/failed，data:{ lcsc, verdict, draftId }）逐个调用 createModuleFromDatasheet；verdict=ready 的草稿作为“本次临时模块”加入可用模块（loadModules extraModules），并在报告与结果中标注“临时模块（未入库）”；needs_fix/failed 的告知需求方案师不可用、改用其他方案或候选。
6. 需求方案师提示词附上选定方案与可用模块（含临时模块），要求按选定方案出方案。
结果新增 result.recommendation = { options, recommendedId, choiceId, importedModules: [{ lcsc, draftId, verdict }] }。

## 2. 看图读手册（packages/datasheet + agents，任务 R2）
宿主注入：
```js
rasterizePdf: async ({ path, pages: [页码], dpi: 150 }) => [{ page, imagePath }]
vision: async ({ imagePath, prompt }) => '文本回复'
```
- datasheet 新增 `transcribePages({ pdfPath, pages, rasterizePdf, vision })`：逐页渲染为图片后让识别模型转写（保留表格为 Markdown 表格、标注图表/电路图的文字描述），结果缓存 cache/datasheets/<lcsc>.vision.json。
- createModuleFromDatasheet：文本抽取不足（< 500 字或判定扫描件）时，对全部页（上限 30 页）走 transcribePages；文本正常时，额外对“典型应用/应用电路/Typical Application”所在页与引脚图页做看图转写，并把转写结果作为补充材料（标注来源“看图识别”）交给手册解读员。
- 没有 vision/rasterizePdf（独立程序未配置）时保持原逻辑，并在报告说明。
- 审查员同样拿到看图转写材料。

## 3. 实时被动件选料与通用仿真模板（packages/modules + packages/sim，任务 R3）
- `resolvePassives({ driver, sessionId, items: [{ kind, value, package, tolerance? }] })` → 每项 { lcsc, name, partClass, errorPct }：先查静态表，再 lib_Device 按属性/关键词实时搜索（电阻、电容、电感、二极管常见封装 0402/0603/0805/1206），优先 Basic Part、库存充足；结果缓存 cache/passives.json。
- 声明式模块编译改为两阶段：`prepareModuleParts(plan, { driver, sessionId })` 异步预解析所有被动件 → expandPlan 使用预解析结果（同步）。流水线在 expandPlan 前调用 prepare（会话已打开时）。
- packages/sim/models/templates.js：通用行为模板 ldo、buck、boost、charger_linear、load_const、opamp_ideal、switch、diode_generic、mosfet_switch；参数来自模块 JSON 的 `sim: { template, params }`。buildSimCircuit 对声明式模块的主芯片使用模板。
- 手册解读员提示词：按芯片类别填写 sim.template 与参数（来自手册，带页码），无法归类时 load_const（静态电流）。

## 4. AI家庭（任务 R4）
- askUser 桥：runDesign 调 askUser 时，hwlab 把运行状态置 'waiting'，广播 `hwlab:ask { runId, askId, kind, title, options, recommendedId }`；IPC `hwlab:answer({ runId, askId, choiceId })` 回填；超时（默认 30 分钟）按推荐方案继续；停止时取消等待。listRuns/getRun 返回 pendingAsk。
- 设置 general.hwlab.autoAdopt（默认 false）、autoImportModules（默认 true），startDesign 透传；saveProcess 同级新增 `hwlab:saveDesignOptions`。
- vision 注入：复用 main.js 的 visionAnalyze（图像识别模型取设置 general.visionAgent/visionModel；未配置时不注入并提示）。
- rasterizePdf 注入：在隐藏 BrowserWindow（沙盒、断网）中用 pdf.js（pdfjs-dist，Apache-2.0，放 vendor/ 并在 THIRD_PARTY_NOTICES.md 登记）渲染指定页为 PNG，写到 <coreDir>/cache/datasheets/pages/<hash>/p<N>.png。
- roles 新增 recommender。preload：answer、onAsk、saveDesignOptions。

## 5. 界面（任务 R5）
- 流水线在“需求”后插入“选型”推荐节点（现有“选型”改名“选料”以区分；共 10 节点：需求、推荐、方案、选料、仿真、原理图、PCB、DRC、生产文件、下单），“建模”子进度显示在“推荐”节点下方。
- 等待选择时右栏出现“方案推荐”卡：2～3 张方案卡（标题、一句话、优缺点、关键器件列表[型号、编号、封装、基础库/扩展库徽标、模块库已有/需建模徽标]、粗估成本与难度），推荐方案高亮“推荐”，按钮“用这个方案”；左栏开关“自动采用推荐方案”“缺模块时自动建模”。
- 自动建模时在过程时间线显示“正在为 XX 读手册建模（第 n/m 个）”，完成后显示结论与“临时模块（未入库）· 去模块库批准”链接。
- 模块库草稿详情：标注哪些内容来自“看图识别”；设置里未配置图像识别模型时在模块库页提示。
- roles 卡新增“选型推荐员”。
