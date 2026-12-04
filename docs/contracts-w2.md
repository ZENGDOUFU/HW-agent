# W2 接口约定（2026-12-04，总调度定，四个并行任务都按这份写）

目标：一句话需求 → AI 成员产出“模块组合方案” → 程序展开成电路 IR → 已跑通的 W1 流水线（原理图 → 网表比对 → PCB → DRC → 导出）→ 两家模型交叉审查 → 报告。
所有核心代码仍是纯 Node CommonJS、零第三方依赖、不依赖 Electron / AI家庭。

## 1. 模块库 `packages/modules/`（任务 A）

```js
// 每个模块一个文件 packages/modules/lib/<id>.js
module.exports = {
  id: 'usb_c_power_in',            // 小写下划线
  title: 'USB-C 5V 供电输入',
  desc: '一句话说明，给 AI 看的',
  source: '电路出处：芯片手册典型应用图链接 / 立创开源工程链接；不确定处写“待确认：…”',
  params: { /* 名称: { type, default, desc, enum? } */ },
  ports: [ // 模块对外接口，供方案里连接
    { name: 'VBUS', kind: 'power_out', voltage: 5 },
    { name: 'GND',  kind: 'ground' },
  ],
  build(params, alloc) {
    // alloc.ref('R') → 'R3' 这样的全局唯一位号
    // 返回模块内部电路；pins 用“位号.引脚号”
    return {
      components: [{ ref, lcsc, group }],        // group 默认用模块实例名
      nets: [{ name, pins: ['R1.1', 'U1.4'] }],  // 内部网络名会被自动加实例前缀，避免冲突
      ports: { VBUS: ['J1.A4', 'J1.B9'], GND: ['J1.A1'] }, // 每个端口对应的引脚
      noConnect: [],
      rules: [/* 给 ERC+ 的模块级检查，可选 */],
    };
  },
};
```

导出：
- `listModules()` → `[{ id, title, desc, params, ports }]`（给 AI 看的目录，不含 build）
- `expandPlan(plan)` → `{ ok, ir, errors }`：把方案展开成 W1 的 IR（格式见 `docs/ir-format.md`）
- `validatePlan(plan)` → `{ ok, errors }`：模块存在、参数合法、连接两端端口存在、kind 兼容（power_out→power_in、ground→ground、电压一致等）

方案（AI 产出、程序校验）格式：
```json
{
  "name": "t1-breathing-light",
  "board": { "widthMm": 50, "heightMm": 40, "layers": 2 },
  "modules": [ { "inst": "usb", "id": "usb_c_power_in", "params": {} } ],
  "connections": [ { "from": "usb.VBUS", "to": "chg.VIN" }, { "from": "usb.GND", "to": "chg.GND" } ],
  "notes": "可选，AI 的设计说明"
}
```
连接 = 把两个端口放进同一个网络（同一网络可多次连接，自动合并）。

## 2. AI 成员与编排 `packages/agents/` + `packages/llm/`（任务 B）

```js
const { runDesign } = require('<coreDir>/packages/agents');
const result = await runDesign({
  requirement: '锂电池供电的 555 呼吸灯板，能 Type-C 充电',
  llm,              // 见下
  roles: {          // 每个角色用哪个执行者 / 模型，由宿主决定，核心只原样传回给 llm
    planner:   { agent, model },   // 需求方案师
    sourcer:   { agent, model },   // 选型组装师
    reviewerA: { agent, model },   // 审查员 A
    reviewerB: { agent, model },   // 审查员 B（应为另一家厂商）
  },
  driver,           // packages/lceda 的 createDriver() 实例；不传则内部创建
  outDir,           // 默认 <repo>/runs
  onProgress,       // (evt) => void
  signal,           // AbortSignal，可取消
  cleanup: false,
});
// result: { ok, runDir, spec, plan, ir, reviews: { a, b, disagreements }, pipeline /* W1 报告对象 */, reportPath, error? }
```

`llm` 由宿主注入：
```js
async function llm({ role, agent, model, system, prompt, timeoutMs }) { return '模型回复的纯文本'; }
```
核心负责：从回复里提取 JSON、按 schema 校验、不合格时把错误信息附上重试（每步最多 3 次）、把每次调用（角色、agent、model、耗时、是否通过校验）记进报告。

`onProgress` 事件：
```js
{ stage, status, message, data? }
// stage: 'requirement' | 'plan' | 'sourcing' | 'schematic' | 'pcb' | 'drc' | 'export' | 'order' | 'review'
// status: 'running' | 'done' | 'failed' | 'skipped'
```
界面的 8 步对应前 8 个 stage；`review` 作为附加事件显示在日志里。W2 不生成下单链接，`order` 一律发 `skipped`。

交叉审查：审查员 A、B 各自独立拿到 需求、方案、IR、W1 验收报告（不看对方结论），输出 `{ verdict: 'pass'|'fail', issues: [{ severity, where, problem, suggestion }] }`；两者结论不同或问题不重合的部分列入 `disagreements`。任一 fail → 报告总结果标“审查未通过”（W2 先不自动返工，W3 再做打回重试）。

独立程序用的 `packages/llm/`：OpenAI 兼容协议最小实现，读环境变量 `LCEDA_LLM_BASE_URL` / `LCEDA_LLM_API_KEY` / `LCEDA_LLM_MODEL`，导出同签名的 `llm`；CLI 加 `node apps/cli/index.js design "<需求>"`。

## 3. AI家庭 适配层（任务 C，只改 claude-studio）

- `hwlab.js` 新增：`listExecutors()`（AI家庭 可用执行者与其模型清单，给界面选）、`startDesign({ requirement, roles })`（异步启动，返回 `{ ok, runId }`）、`stopDesign(runId)`、`listRuns()`、`getRun(runId)`。
- `llm` 注入用 `main.js` 已有的 `runAiText({ agent, model, prompt, timeoutMs })`；`system` 拼到 prompt 开头。
- 进度用事件 `hwlab:progress` 广播 `{ runId, ...evt }`；结束广播 `hwlab:done { runId, ok, reportPath, summary }`。
- 每个角色上次选的执行者 / 模型存在设置 `general.hwlab.roles`。
- 同一时间只允许一个设计在跑（客户端只有一个桥）。

## 4. 「硬件」页界面（任务 D，只改 claude-studio/src/ui）

preload 暴露：`window.studio.hwlab.listExecutors()`、`startDesign({ requirement, roles })`、`stopDesign(runId)`、`listRuns()`、`getRun(runId)`、`onProgress(cb)`、`onDone(cb)`（返回取消订阅函数）。
`listExecutors()` → `{ ok, executors: [{ id, label, kind, models: [string], defaultModel }], roles: { planner, sourcer, reviewerA, reviewerB } /* 上次的选择 */ }`
`getRun(runId)` → `{ ok, run: { runId, requirement, status, startedAt, endedAt, events: [...], result /* runDesign 返回值 */ } }`
