# W4 接口约定（2026-12-04，总调度定）：接着返工、用户发现复审、T2 模块、MCP、多厂商跑分

在 contracts-w2/w3 基础上扩展，只增不改。

## 1. 接着返工（packages/agents）
```js
const { continueDesign } = require('<coreDir>/packages/agents');
await continueDesign({
  prev,            // 上一次的 runDesign/continueDesign 结果对象，或其 design-report.json 路径
  extraRounds,     // 1～3，本次最多再跑几轮
  extraReasons,    // 可选 string[]：额外返工意见（如用户发现经复审确认的问题）
  llm, roles, driver, outDir, onProgress, signal, cleanup,
});
// 返回与 runDesign 相同结构；rounds 接在 prev.rounds 之后、轮次编号连续；
// 起点 = prev 最后一轮的方案；返工意见 = prev 最后一轮未解决的意见 + extraReasons；
// 结果里带 parentRunDir 指向上一次运行目录。
```
规则同 runDesign：needs_human 停止；任一轮通过即结束；取消立即停止。

## 2. 用户发现复审（packages/agents）
```js
const { reviewUserFinding } = require('<coreDir>/packages/agents');
await reviewUserFinding({ prev, finding /* 用户原话 */, llm, roles /* 用 reviewerA、reviewerB */, onProgress, signal });
// → {
//   verdict: 'valid' | 'invalid' | 'unsure',   // 两位都判属实 → valid；都判不属实 → invalid；其余 → unsure
//   reviews: { a: { verdict, explanation, evidence: [网络行] }, b: {...} },
//   summary: '一句中文结论',
//   reasons: [string],   // verdict 为 valid/unsure 时给出可直接用作 extraReasons 的返工意见
// }
```
审查员拿到：需求、最后一轮方案、带引脚功能注释的网表、验收表、用户发现原文；必须引用注释网表原行作证据；声称的连接关系按 IR 自动核对（同 W3 规则，只会让结论更严，不会把“属实”改成“不属实”的依据只能是 IR 核对结果，并写明）。
事件：stage 'finding'，status running/done/failed。

## 3. AI家庭 后台
- `hwlab:continueDesign({ runId, extraRounds, extraReasons? })` → 新建一条 run（parentRunId = runId），调 continueDesign；与 startDesign 同样的并发锁、进度广播、持久化。返回 `{ ok, runId }`。
- `hwlab:reviewFinding({ runId, finding })` → 调 reviewUserFinding；结果追加到该 run 的 `findings: [{ id, finding, at, result }]` 并持久化；进行中也走并发锁（与设计互斥）。返回 `{ ok, findingId, result }`。
- preload：`continueDesign(payload)`、`reviewFinding(payload)`。

## 4. 界面
- 结论区：未通过或用户想继续时，“接着返工 [1|2|3] 轮”按钮 → continueDesign；新 run 在历史里显示为“接着 #父运行”。
- 结论区下方“我发现了问题”：多行输入 → 提交复审 → 显示两位审查员判断与证据（用中文、引用的网络行可折叠）→ 若 valid/unsure 显示“按这条意见返工 N 轮”→ continueDesign({ extraReasons: result.reasons })。历史发现列表可回看。
- 所有卡片面向用户的文字不出现代码内容：模块用中文标题（listModules 的 title）而不是 id；参数用中文名+单位；不显示原始 JSON（如需要，收进“技术细节”折叠区）；文件路径只在“下单与产出”区显示，并以“打开/复制”按钮为主。

## 5. T2 模块（packages/modules，新增文件）
ldo_3v3（如 ME6211 / AMS1117 低压差，输入 5V 输出 3.3V）、mcu_ch32v203（CH32V203C8T6 最小系统：去耦、复位、BOOT0 下拉、晶振可选、SWD 引出端口、若干 GPIO 与 I2C 端口）、sensor_sht40（I2C 温湿度，含上拉与去耦）、swd_header（1×4 排针 SWDIO/SWCLK/3V3/GND）。端口 kind 新增 'i2c_sda' / 'i2c_scl' / 'gpio' / 'swdio' / 'swclk'（同 kind 才能连）。cases/t2-sensor.plan.json + ir + 真机通过。

## 6. MCP（apps/mcp）
`node apps/mcp/server.js`（stdio，零依赖手写 JSON-RPC 2.0 + MCP 最小子集：initialize、tools/list、tools/call）。工具：`lceda_run_ir`（跑 IR 文件）、`lceda_design`（一句话设计，使用 packages/llm 的环境变量配置）、`lceda_list_modules`、`lceda_doctor`。下单相关不暴露。

## 7. 多厂商跑分（packages/eval + CLI）
`node apps/cli/index.js eval --cases cases/eval/*.json --vendors evals/vendors.json`：vendors.json 列出 [{ name, baseUrl, model, keyEnv }]（密钥只从环境变量读）；每个厂商用同一版本同一组案例跑 design，汇总到 evals/<日期>/results.json 与 results.md（厂商、模型、案例、是否通过、轮数、耗时、调用次数），README 兼容性表可直接引用。
