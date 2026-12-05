# W7 接口约定（2026-12-05，总调度定）：芯片手册 → 新模块

原则：AI 只“读懂手册、提出模块草稿”；引脚真值来自嘉立创器件库；模块是声明式 JSON（不是 AI 写的代码）；入库前过 程序校验 → 试画 → 双审 → 用户批准。纯 Node CommonJS、零依赖。

## 1. 声明式模块格式 packages/modules（任务 M1）
用户模块目录：`<repo>/modules-user/<id>.json`（已批准）与 `<repo>/modules-user/drafts/<id>.json`（草稿）。
```json
{
  "format": "lceda-agent/module@1",
  "id": "buck_mp1584", "title": "中文标题", "desc": "给 AI 看的一句话",
  "status": "draft | approved",
  "source": { "lcsc": "C14289", "datasheetUrl": "https://...", "refs": [{ "claim": "典型应用电路", "page": 9 }] },
  "params": { "vout": { "type": "number", "default": 3.3, "desc": "输出电压 V", "min": 0.8, "max": 20 } },
  "components": [
    { "role": "main", "lcsc": "C14289", "refPrefix": "U", "desc": "降压芯片" },
    { "role": "rfb_top", "kind": "resistor", "value": "{{ calc.rTop }}", "package": "0603", "refPrefix": "R", "desc": "反馈上电阻" }
  ],
  "calc": { "rTop": "rBottom * (vout / 0.8 - 1)" },
  "nets": [ { "name": "FB", "pins": ["main.FB", "rfb_top.2", "rfb_bot.1"] } ],
  "ports": [ { "name": "VIN", "kind": "power_in", "voltageMin": 4.5, "voltageMax": 28, "currentMa": 3000, "pins": ["main.VIN", "cin.1"] } ],
  "noConnect": ["main.NC"],
  "pinNames": { "C14289": { "1": "SW", "2": "EN" } },
  "sim": { "model": "unsupported" }
}
```
- 引脚引用写 `<role>.<引脚名或引脚号>`；引脚名按 pinNames 映射到引脚号。
- calc 表达式只允许数字、参数名、+ - * / ( )、Math.min/max/sqrt（自写安全求值器，禁止 eval/Function）。
- `kind: resistor|capacitor|inductor` 的被动件可不写 lcsc，由程序按 value + package 从“基础库被动件表”选料（packages/modules/passives.js：常用 E 系列 0603/0805 电阻电容的基础库料号表，标注来源；找不到时报错让上游选型）。
- loadModules() 合并内置 JS 模块与 modules-user/*.json（approved）；listModules 标注 origin: builtin|user；drafts 只在显式 includeDrafts 时加载。
- validateModuleJson(json, { pinTruth? }) → { ok, errors, warnings }：结构、引用、calc 安全、端口 kind、pinTruth（真实引脚清单）比对。

## 2. 手册与引脚真值 packages/datasheet（任务 M2）
- `getPartInfo({ driver, sessionId, lcsc })` → { lcsc, name, manufacturer, datasheetUrl, package, partClass, description }（lib_Device.getByLcscIds 返回字段，实测为准）
- `getPinTruth({ driver, sessionId, lcsc })` → { pins: [{ number, name, type? }] }：用临时工程放置该器件后 sch_SourcePin.getGeometry 回读（或更直接的 LIB_Symbol API，若存在），用完删除临时工程。
- `fetchDatasheet(url, { cacheDir, maxBytes: 30MB })` → { ok, path, bytes }：只允许 https；跟随重定向（次数上限）；缓存到 <repo>/cache/datasheets/<lcsc>.pdf。
- `extractPdfText(path)` → { ok, pages: [{ page, text }], warnings }：零依赖 PDF 文本抽取（解析 xref/对象流、FlateDecode 用 zlib、处理 Tj/TJ/'/" 与 ToUnicode CMap、按页输出）；抽不出（扫描件）时 ok:false 并说明。
- `findRelevantPages(pages, keywords)`：按“Pin Description/引脚、Typical Application/典型应用、Absolute Maximum/极限参数、Recommended/推荐工作条件、Electrical Characteristics”等关键词排序，供 AI 只读相关页（控制长度）。

## 3. 编排 packages/agents/moduleFromDatasheet（任务 M3）
```js
const { createModuleFromDatasheet } = require('<coreDir>/packages/agents');
await createModuleFromDatasheet({ query /* 立创编号如 C14289，或型号关键词 */, llm, roles /* reader, reviewerA, reviewerB */, driver, onProgress, signal, outDir })
// → { ok, draftPath, draft, part, pinTruth, validation, buildTest /* W1 流水线试画结果 */, reviews: { a, b, disagreements }, verdict: 'ready'|'needs_fix'|'failed', reportPath, error? }
```
- 步骤与事件 stage：'part'（查料、关键词时取最匹配并列出候选）→ 'datasheet'（下载+抽文本+选页）→ 'pins'（引脚真值）→ 'extract'（手册解读员按 schema 出模块 JSON，提示词附相关页原文与引脚真值，要求每个关键结论带手册页码；不合格带错误重试 ≤3）→ 'validate'（validateModuleJson + 被动件选料）→ 'build'（自动生成“试画方案”：该模块 + 满足其 power_in 的理想电源模块/接口排针引出全部端口 → expandPlan → core.runPipeline cleanup=true）→ 'review'（两位审查员各自拿手册相关页原文 + 草稿 + 引脚真值 + 试画验收表独立核对，issues 要带手册页码；IR/引脚核对规则沿用 W3）→ 写 drafts/<id>.json 与报告 runs/<ts>_module/report.md。
- roles 新增 reader（手册解读员）；没有就用 planner。
- 不自动批准；verdict=ready 仅表示可交给用户批准。
- `approveModuleDraft(id)` / `rejectModuleDraft(id, reason)` / `listModuleDrafts()` / `listUserModules()` / `removeUserModule(id)`：放在 packages/modules 或 agents 均可，统一从 packages/agents 导出。

## 4. AI家庭 后台（任务 M4）
IPC：hwlab:createModule({ query, roles? })（与设计互斥、进度用 hwlab:progress 带 kind:'module'、结束 hwlab:moduleDone）、hwlab:listModules（内置+用户，含 origin/status）、hwlab:listModuleDrafts、hwlab:getModuleDraft(id)（含报告摘要）、hwlab:approveModule(id)、hwlab:rejectModule({ id, reason })、hwlab:removeUserModule(id)。roles 中 reader 存设置 general.hwlab.roles.reader。preload 同名暴露。

## 5. 界面（任务 M5）
硬件页右栏顶部加分段切换：“设计” | “模块库”。模块库页：
- 列表：内置模块与“我的模块”，草稿区（待批准，带结论徽标）。
- “从芯片手册新建”：输入立创编号或型号 → 开始；手册解读员角色卡（同设计页角色卡风格）；进度流水线（查料、手册、引脚、解读、校验、试画、审查）。
- 草稿详情：芯片信息与手册链接、引脚表（真值 vs 草稿用途，对不上标红）、外围元件表（含基础库/扩展库）、端口表、计算公式、每条关键结论的手册页码、校验结果、试画结果（原理图/PCB 预览缩略图）、两位审查员意见与分歧；按钮“批准入库”（确认弹窗）/“驳回”（填原因）/“打开报告”。
- 全部中文、去代码化（JSON 只在“技术细节”折叠区）。
