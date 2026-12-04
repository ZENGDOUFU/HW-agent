# MCP 服务使用说明（apps/mcp）

`apps/mcp/server.js` 是零依赖的 stdio MCP 服务（按行分隔 JSON-RPC 2.0），供 Claude Code、Cursor 等支持 MCP 的客户端直接调用嘉立创EDA 自动设计能力。

> 安全边界：本服务**不暴露任何下单、支付或结算相关能力**。

## 支持的协议与方法

- `initialize`（返回 `protocolVersion`、`serverInfo`、`capabilities.tools`）
- `notifications/initialized`
- `ping`
- `tools/list`
- `tools/call`（当客户端在 `params._meta.progressToken` 传入令牌时，长任务期间通过 `notifications/progress` 推送进度）

## 暴露的工具

| 工具名 | 说明 | 主要参数 |
| --- | --- | --- |
| `lceda_doctor` | 检查本机嘉立创EDA专业版路径、版本与 CLI doctor 状态 | `exePath`（可选） |
| `lceda_list_modules` | 列出内置电路模块库（ID、中文名、参数、端口） | 无 |
| `lceda_run_ir` | 跑电路 IR 文件或 IR 对象，返回验收表摘要与报告路径 | `irPath` 或 `ir`（二选一），`outDir`、`cleanup` |
| `lceda_design` | 一句话多角色自动设计（读取 `packages/llm` 环境变量） | `requirement`（必填），`maxRework`、`outDir`、`cleanup` |

## 环境变量（`lceda_design` 使用）

- `LCEDA_LLM_BASE_URL`：OpenAI 兼容接口地址（如 `https://api.deepseek.com/v1`）
- `LCEDA_LLM_API_KEY`：API 密钥
- `LCEDA_LLM_MODEL`：默认模型名
- 可选按角色覆盖：`LCEDA_LLM_<ROLE>_BASE_URL` / `LCEDA_LLM_<ROLE>_API_KEY` / `LCEDA_LLM_<ROLE>_MODEL`（如 `PLANNER`、`SOURCER`、`REVIEWERA`、`REVIEWERB`）

## Claude Code 配置示例

在项目根目录 `.mcp.json` 或 `~/.claude.json` 中添加：

```json
{
  "mcpServers": {
    "lceda-agent": {
      "command": "node",
      "args": ["D:/0.2claude/lceda-agent/apps/mcp/server.js"],
      "env": {
        "LCEDA_LLM_BASE_URL": "https://api.deepseek.com/v1",
        "LCEDA_LLM_API_KEY": "你的密钥",
        "LCEDA_LLM_MODEL": "deepseek-chat"
      }
    }
  }
}
```

## Cursor 配置示例

在 `.cursor/mcp.json`（或全局 MCP 设置）中添加：

```json
{
  "mcpServers": {
    "lceda-agent": {
      "command": "node",
      "args": ["D:/0.2claude/lceda-agent/apps/mcp/server.js"],
      "env": {
        "LCEDA_LLM_BASE_URL": "https://api.deepseek.com/v1",
        "LCEDA_LLM_API_KEY": "你的密钥",
        "LCEDA_LLM_MODEL": "deepseek-chat"
      }
    }
  }
}
```
