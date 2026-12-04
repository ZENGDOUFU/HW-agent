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
