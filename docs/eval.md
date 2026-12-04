# 多厂商模型兼容性跑分说明（packages/eval）

用于在同一版本、同一组评测案例下，对多个 OpenAI 兼容模型厂商顺序执行 `runDesign`，汇总通过率、轮数、耗时、模型调用次数与重试次数，并输出可直接贴进 README「模型兼容性」表的 Markdown 报告。

## 快速开始

1. 复制示例厂商配置并按需增删：
   - 模板文件：[evals/vendors.example.json](../evals/vendors.example.json)（内置 DeepSeek、通义千问、Kimi、智谱 GLM、豆包、MiniMax、OpenAI、Anthropic 兼容层、Gemini 兼容层、硅基流动示例，**请按各厂商官方文档核对 `baseUrl` 与模型名**）。
   - 复制为 `evals/vendors.json`（建议不要把真实密钥写进文件，只写环境变量名 `keyEnv`）。

2. 在终端设置对应厂商的环境变量（密钥仅从 `keyEnv` 指定的环境变量读取；未配置的厂商会自动标为“跳过：未配置密钥”）：

```powershell
# PowerShell 示例
$env:DEEPSEEK_API_KEY = "sk-..."
$env:DASHSCOPE_API_KEY = "sk-..."
```

```bash
# Bash / Zsh 示例
export DEEPSEEK_API_KEY="sk-..."
export DASHSCOPE_API_KEY="sk-..."
```

3. 运行评测命令：

```bash
# 传目录
node apps/cli/index.js eval --cases cases/eval --vendors evals/vendors.json --out evals

# 或传通配符
node apps/cli/index.js eval --cases "cases/eval/*.json" --vendors evals/vendors.json --out evals
```

可选参数：
- `--out <目录>`：结果输出根目录，默认 `evals`
- `--cleanup`：每个案例运行结束后清理临时嘉立创工程目录

## 配置文件格式

### 厂商配置（`vendors.json`）

```json
[
  {
    "name": "DeepSeek",
    "baseUrl": "https://api.deepseek.com/v1",
    "model": "deepseek-chat",
    "keyEnv": "DEEPSEEK_API_KEY",
    "roles": {
      "reviewerA": { "model": "deepseek-reasoner" }
    }
  }
]
```

- `name`：厂商显示名
- `baseUrl`：OpenAI 兼容接口地址
- `model`：默认模型名
- `keyEnv`：存放 API 密钥的环境变量名（不会落盘到报告）
- `roles`（可选）：按角色覆盖 `model` / `baseUrl` / `keyEnv`

### 案例配置（`cases/eval/*.json`）

内置 2 个默认案例：
- `cases/eval/t0-usb-led.json`：T0 简单需求（USB 供电点亮一颗 LED 带限流电阻）
- `cases/eval/t1-breathing-led.json`：T1 呼吸灯需求（USB-C 锂电池充电 + 电源开关 + NE555 呼吸灯）

## 输出产物

每次运行会在 `<out>/<YYYYMMDD-HHmm>/` 下生成：
- `results.json`：完整结构化评测结果（含厂商、模型、案例、状态、轮数、耗时、调用次数、重试次数、报告路径）
- `results.md`：中文 Markdown 表格，可直接复制粘贴到 README 的“模型兼容性”章节
