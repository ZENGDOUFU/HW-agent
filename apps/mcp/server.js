#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../../packages/lceda');
const { loadIrFile, validateIr, runPipeline } = require('../../packages/core');
const { listModules } = require('../../packages/modules');
const { runDesign } = require('../../packages/agents');
const { llm } = require('../../packages/llm');
const pkg = require('../../package.json');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'lceda-agent',
  version: pkg.version || '0.1.0',
};

/**
 * MCP 工具定义清单（严禁暴露任何下单相关能力）
 */
const TOOLS = [
  {
    name: 'lceda_doctor',
    description: '检查本机嘉立创EDA专业版客户端安装路径、版本号以及 CLI doctor 环境状态。',
    inputSchema: {
      type: 'object',
      properties: {
        exePath: {
          type: 'string',
          description: '可选：手动指定 lceda-pro / easyeda-pro 可执行文件路径。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lceda_list_modules',
    description: '列出当前内置电路模块库目录（模块 ID、中文名、描述、参数定义与端口定义）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'lceda_run_ir',
    description: '运行指定电路 IR（传 irPath 文件路径或直接传 ir 对象），执行原理图/PCB 编译与校验，返回验收表摘要与报告路径。',
    inputSchema: {
      type: 'object',
      properties: {
        irPath: {
          type: 'string',
          description: '电路 IR JSON 文件路径（与 ir 二选一）。',
        },
        ir: {
          type: 'object',
          description: '电路 IR 对象（与 irPath 二选一）。',
        },
        outDir: {
          type: 'string',
          description: '可选：输出根目录，默认 runs。',
        },
        cleanup: {
          type: 'boolean',
          description: '可选：运行结束后是否清理新建的临时工程目录，默认 false。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lceda_design',
    description: '根据一句话硬件需求运行多角色自动设计（使用 packages/llm 环境变量配置的模型），返回设计结论、轮数与报告路径。',
    inputSchema: {
      type: 'object',
      properties: {
        requirement: {
          type: 'string',
          description: '一句话硬件设计需求。',
        },
        maxRework: {
          type: 'number',
          description: '可选：最大返工轮数（非负整数）。',
        },
        outDir: {
          type: 'string',
          description: '可选：输出根目录，默认 runs。',
        },
        cleanup: {
          type: 'boolean',
          description: '可选：运行结束后是否清理临时工程目录，默认 false。',
        },
      },
      required: ['requirement'],
      additionalProperties: false,
    },
  },
];

function makeTimestamp() {
  return new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
}

function makeToolResult(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 创建 MCP 请求处理器（支持依赖注入，便于单测）
 */
function createMcpHandler({
  sendNotification = () => {},
  deps = {},
} = {}) {
  const _createDriver = deps.createDriver || createDriver;
  const _loadIrFile = deps.loadIrFile || loadIrFile;
  const _validateIr = deps.validateIr || validateIr;
  const _runPipeline = deps.runPipeline || runPipeline;
  const _listModules = deps.listModules || listModules;
  const _runDesign = deps.runDesign || runDesign;
  const _llm = deps.llm || llm;

  function emitProgress(progressToken, progress, total, message) {
    if (progressToken === undefined || progressToken === null) return;
    const params = {
      progressToken,
      progress,
    };
    if (typeof total === 'number') params.total = total;
    if (message) params.message = String(message);
    sendNotification({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params,
    });
  }

  async function callTool(name, args = {}, progressToken) {
    if (name === 'lceda_list_modules') {
      const modules = _listModules();
      return makeToolResult({
        count: modules.length,
        modules,
      });
    }

    if (name === 'lceda_doctor') {
      emitProgress(progressToken, 0, 2, '正在检测嘉立创EDA专业版客户端...');
      const driver = _createDriver(args && args.exePath ? { exePath: String(args.exePath) } : {});
      const detected = await driver.detect();
      emitProgress(progressToken, 1, 2, '正在执行 CLI doctor 检查...');
      const doctorEnvelope = await driver.doctor();
      emitProgress(progressToken, 2, 2, 'doctor 检查完成');
      return makeToolResult({
        ok: true,
        exePath: detected.exePath,
        version: detected.version,
        doctor: doctorEnvelope,
      });
    }

    if (name === 'lceda_run_ir') {
      const hasPath = typeof args.irPath === 'string' && args.irPath.trim() !== '';
      const hasObj = args.ir && typeof args.ir === 'object' && !Array.isArray(args.ir);
      if (!hasPath && !hasObj) {
        return makeToolResult({ ok: false, error: '参数错误：必须提供 irPath 或 ir 对象' }, true);
      }

      emitProgress(progressToken, 0, 3, '正在加载并校验电路 IR...');
      let loaded;
      if (hasPath) {
        const resolvedPath = path.resolve(process.cwd(), args.irPath);
        if (!fs.existsSync(resolvedPath)) {
          return makeToolResult({ ok: false, error: `IR 文件不存在: ${resolvedPath}` }, true);
        }
        loaded = _loadIrFile(resolvedPath);
      } else {
        loaded = _validateIr(args.ir);
      }

      if (!loaded.ok) {
        return makeToolResult({
          ok: false,
          error: 'IR 校验失败',
          errors: loaded.errors || [],
        }, true);
      }

      const outRoot = path.resolve(process.cwd(), args.outDir || 'runs');
      const safeName = String(loaded.normalized.name || 'ir').replace(/[^a-zA-Z0-9_-]/g, '_');
      const runDir = path.join(outRoot, `${makeTimestamp()}_${safeName}`);
      const evidenceDir = path.join(runDir, 'evidence');
      const driver = _createDriver({ evidenceDir });

      emitProgress(progressToken, 1, 3, `开始运行 IR 流水线: ${loaded.normalized.name}`);
      let stepSeq = 1;
      const res = await _runPipeline({
        driver,
        ir: loaded.normalized,
        outDir: runDir,
        cleanup: Boolean(args.cleanup),
        log: (msg) => {
          stepSeq += 1;
          emitProgress(progressToken, stepSeq, undefined, msg);
        },
      });
      emitProgress(progressToken, stepSeq + 1, stepSeq + 1, `流水线结束: ${res.passed ? '通过' : '失败'}`);

      return makeToolResult({
        ok: Boolean(res.passed),
        passed: Boolean(res.passed),
        name: loaded.normalized.name,
        totalDurationMs: res.totalDurationMs,
        failedStep: res.failedStep || null,
        error: res.error || null,
        acceptance: Array.isArray(res.acceptance) ? res.acceptance : [],
        reportMdPath: res.reportMdPath || null,
        reportJsonPath: res.reportJsonPath || null,
        projectPath: res.projectPath || null,
      }, !res.passed);
    }

    if (name === 'lceda_design') {
      const requirement = typeof args.requirement === 'string' ? args.requirement.trim() : '';
      if (!requirement) {
        return makeToolResult({ ok: false, error: '参数错误：requirement 必须为非空字符串' }, true);
      }

      const outDir = path.resolve(process.cwd(), args.outDir || 'runs');
      const designOpts = {
        requirement,
        llm: _llm,
        outDir,
        cleanup: Boolean(args.cleanup),
        onProgress: (evt) => {
          progressStep += 1;
          const stage = evt?.stage ? `[${evt.stage}:${evt.status || ''}] ` : '';
          emitProgress(progressToken, progressStep, undefined, `${stage}${evt?.message || ''}`.trim());
        },
      };
      if (typeof args.maxRework === 'number' && Number.isFinite(args.maxRework) && args.maxRework >= 0) {
        designOpts.maxRework = Math.floor(args.maxRework);
      }

      let progressStep = 0;
      emitProgress(progressToken, 0, undefined, `开始自动设计: ${requirement}`);
      const res = await _runDesign(designOpts);
      emitProgress(progressToken, progressStep + 1, progressStep + 1, `设计结束: ${res.summary || ''}`);

      return makeToolResult({
        ok: Boolean(res.ok),
        summary: res.summary || null,
        rounds: Array.isArray(res.rounds) ? res.rounds.length : 0,
        calls: Array.isArray(res.calls) ? res.calls.length : 0,
        runDir: res.runDir || null,
        reportPath: res.reportPath || null,
        reportJsonPath: res.reportJsonPath || null,
        projectPath: res.projectPath || null,
        previews: res.previews || null,
        acceptance: Array.isArray(res.pipeline?.acceptance) ? res.pipeline.acceptance : [],
        error: res.error || null,
      }, !res.ok);
    }

    return null;
  }

  /**
   * 处理单条 JSON-RPC 2.0 消息；通知类消息返回 null（无需回复）
   */
  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
          capabilities: {
            tools: {},
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOLS,
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = params && typeof params.name === 'string' ? params.name : '';
      const toolArgs = params && params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const progressToken = params && params._meta ? params._meta.progressToken : undefined;

      if (!TOOLS.some((t) => t.name === toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `未知工具: ${toolName}` },
        };
      }

      try {
        const result = await callTool(toolName, toolArgs, progressToken);
        return {
          jsonrpc: '2.0',
          id,
          result,
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: makeToolResult(
            {
              ok: false,
              error: err && err.message ? err.message : String(err),
            },
            true
          ),
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { handleMessage };
}

/**
 * 启动 stdio 按行分隔 JSON-RPC 2.0 服务
 */
function startStdioServer() {
  const writeJsonLine = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const { handleMessage } = createMcpHandler({
    sendNotification: writeJsonLine,
  });

  let buffer = '';
  // 串行队列避免并发写入交错
  let chain = Promise.resolve();

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const rawLine = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!rawLine) continue;

      chain = chain.then(async () => {
        let parsed;
        try {
          parsed = JSON.parse(rawLine);
        } catch {
          writeJsonLine({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          });
          return;
        }
        const response = await handleMessage(parsed);
        if (response) {
          writeJsonLine(response);
        }
      });
    }
  });

  process.stdin.on('end', () => {
    chain.finally(() => {
      process.exit(0);
    });
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = {
  TOOLS,
  PROTOCOL_VERSION,
  SERVER_INFO,
  createMcpHandler,
  startStdioServer,
};
