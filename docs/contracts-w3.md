# W3 接口约定（2026-12-04，总调度定）：自动返工、预览图、在 EDA 中打开、下单链接

在 contracts-w2.md 基础上扩展，原有字段不变、只增不改。

## 1. 核心库（任务 A，lceda-agent）

### 1.1 runDesign 新参数与返回
```js
runDesign({ ...w2参数, maxRework = 2 })
// 返回在 w2 基础上新增：
{
  rounds: [ // 每一轮一条，第 1 轮是初稿
    { round: 1, plan, irSummary: { components, nets }, pipelineOk, acceptance, reviews: { a, b }, verdict, reworkReasons: [string] }
  ],
  previews: { schematicPng: '<绝对路径>|null', pcbPng: '<绝对路径>|null' },
  projectPath: '<.eprj3 绝对路径>|null',   // 最终保留的工程（cleanup=false 时）
}
```
返工规则：
- 触发：W1 验收有失败项，或任一审查员 effectiveVerdict === 'fail'（被标 mismatch 的问题不算依据；needs_human 不触发返工，直接结束并标需人工确认）。
- 把失败验收项 + 审查员未被标 mismatch 的 high/medium 问题整理成“返工意见”，连同上一轮方案交给需求方案师出修订方案（只能改模块参数、增删模块、改连接；不得改用户需求），再走 validatePlan → sourcer → expandPlan → 流水线 → 双审。
- 最多 maxRework 轮；每轮新建工程，上一轮工程在报告里保留路径（cleanup=true 时删除）。
- 进度事件新增 stage `'rework'`：`{ stage:'rework', status:'running'|'done'|'failed', message, data:{ round, reasons } }`；每轮开始时其余 8 个阶段从 running 重新开始，事件 data 带 `round`。
- 报告 design-report.md 增加“返工记录”一节：每轮原因、改了什么（方案 diff：模块/参数/连接的增删改）、结果。

### 1.2 预览图
流水线导出生产文件后（同一会话内）导出：原理图整页 PNG（sch_ManufactureData.getPngFile，宽 1600）与 PCB 视图 PNG（打开 PCB 文档 → zoomToBoardOutline → getCurrentRenderedAreaImage），存到 runDir/previews/。失败不影响验收结论，只在报告里记“预览图未生成：原因”。

### 1.3 下单链接（只在用户明确确认后由宿主调用，流水线绝不自动调用）
```js
const { getOrderLinks } = require('<coreDir>/packages/core');
await getOrderLinks({ driver, projectPath, kinds: ['pcb', 'smt'] /* 可选 'components' */ });
// → { ok, links: { pcb?: url, smt?: url, components?: url }, errors: { [kind]: '原因' } }
```
实现：open 该工程 → 打开 PCB 文档并等待就绪 → 调 getPcbOrderUrl / getSmtComponentsOrderUrl / getComponentsOrderUrl → session close --destroy。返回 undefined 视为“当前板子不满足下单条件”。不得调用 place*Order。

## 2. AI家庭 后台（任务 B）
- startDesign 增加 `maxRework`（0～3，默认 2，存设置 general.hwlab.maxRework）。
- 新 IPC：
  - `hwlab:openInEditor(runId)` → 用 driver.open({ path: projectPath }) 打开可见编辑器，会话记入 ownedSessions → `{ ok, sessionId }`
  - `hwlab:orderLinks({ runId, kinds })` → 调 getOrderLinks → `{ ok, links, errors }`；只在界面确认后调用；结果记进该 run（run.orderLinks, run.orderAt）
  - `hwlab:openUrl(url)` → 只允许 https 且域名为 jlc.com / lceda.cn / jlcpcb.com / szlcsc.com 及其子域，用系统浏览器打开
  - `hwlab:previewUrl(path)` → 返回界面可显示的图片地址（复用 AI家庭 现有的本地文件协议，如 studio-file:，只允许 <coreDir>/runs 下的 .png）
- preload 暴露：`openInEditor(runId)`、`orderLinks({ runId, kinds })`、`openUrl(url)`、`previewUrl(path)`。

## 3. 界面（任务 C）
- 新设计卡片：“审查不通过时自动返工 最多 [0|1|2|3] 轮”。
- 流程卡片：阶段条上方显示“第 N 轮”；rework 事件在日志中高亮“返工”并列出原因。
- 结果卡片：
  - 预览：原理图、PCB 两张缩略图，点击放大（弹层）；没有就显示原因。
  - 返工记录：按轮次的时间线（每轮结论、原因、方案改动）。
  - 按钮“在嘉立创中打开”（openInEditor）。
  - “下单”区：按钮“生成下单链接”→ 确认弹窗（写明：会为当前板子生成真实订单数据，打开嘉立创下单页后仍需你自己确认付款；不会自动下单）→ 调 orderLinks → 显示 PCB 打板 / SMT 贴片 链接按钮（openUrl 打开）。阶段条“下单”在拿到链接后显示完成。
