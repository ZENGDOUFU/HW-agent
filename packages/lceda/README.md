# `@lceda-agent/lceda`（嘉立创EDA CLI 驱动层）

纯 Node.js CommonJS（Node 20+），零第三方依赖，不依赖 Electron 或任何 AI家庭 代码。

## 快速上手

```js
const { createDriver } = require('./packages/lceda');

const driver = createDriver({
  // 可选：显式指定可执行文件；不传时按 PATH → 注册表卸载项 → 常见安装目录自动查找
  exePath: 'D:/0.1软件/lceda-pro/lceda-pro.exe',
  // 可选：每次调用的命令/参数摘要/返回 JSON 落盘目录，默认 probes/out/evidence/
  evidenceDir: 'D:/0.2claude/lceda-agent/probes/out/evidence',
});

const info = await driver.detect(); // { exePath, version }
const doc = await driver.doctor();  // 标准 JSON 信封
const { sessionId } = await driver.open({ headless: false });
try {
  const res = await driver.invoke(sessionId, {
    code: 'return eda.sys_Environment.getEditorCurrentVersion();',
  });
  console.log(res.value);
} finally {
  await driver.close(sessionId, { destroy: true });
}
```

## 接口说明

| 方法 | 说明 | 返回值 |
|---|---|---|
| `detect()` | 按「参数 → PATH(`lceda-pro`/`easyeda-pro`) → Windows 注册表卸载项 `InstallLocation` → 常见安装目录」查找可执行文件并跑 `--help` 解析版本号 | `Promise<{ exePath, version }>` |
| `doctor()` | 探测本地 Bridge 状态 | `Promise<Envelope>` |
| `open({ path?, headless? })` | 打开工程或空白编辑器窗口 | `Promise<{ sessionId, renderId, path, headless, envelope }>` |
| `sessions()` | 列出当前所有会话 | `Promise<Session[]>` |
| `close(sessionId, { destroy = true })` | 关闭会话，`destroy: true` 同时关闭窗口 | `Promise<Envelope>` |
| `invoke(sessionId, { code?, codeFile?, args?, timeoutMs?, fn? })` | 在会话内执行 JS；超过 2KB 或含换行的 `code` 自动写临时文件改走 `--code-file`；`ok:false` 抛 `LcedaError`；注意 `ok:true` 仅代表代码跑完，业务结果在 `value` 中 | `Promise<Envelope>` |
| `docApi({ className?, methodName?, search? })` | 查询编辑器 `eda` 命名空间 API 文档 | `Promise<Envelope>` |
| `docFormat({ className?, search? })` | 查询 `.eprj3` 设计文件格式文档 | `Promise<Envelope>` |
| `formatValidate(file)` | 校验 `.esch2`/`.epcb2` 等源文件格式 | `Promise<Envelope>` |

## 特性与约束

- **中文路径与空格路径**：底层通过 `child_process.spawn(exe, args, { shell: false, windowsHide: true })` 直接传参，避免 cmd/shell 转义问题。
- **超时整树杀**：外部进程超时时，Windows 下调用 `taskkill /T /F /PID <pid>` 清理子进程树。
- **证据落盘**：每次调用自动将命令、参数摘要、耗时与返回 JSON 写入 `evidenceDir`。
- **错误处理**：CLI 返回 `ok: false` 或非合法 JSON 时抛出 `LcedaError`，携带 `err.code`、`err.message`、`err.envelope`。
