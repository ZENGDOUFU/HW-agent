'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

// 默认每条命令的外部进程超时（毫秒）
const DEFAULT_TIMEOUT_MS = 60_000;
// 超过此长度的 inline code 自动落盘改走 --code-file，避免触发 Windows ~32KB 命令行限制
const CODE_FILE_THRESHOLD = 2048;

/**
 * 嘉立创EDA CLI 调用错误，携带结构化 code / message / envelope
 */
class LcedaError extends Error {
  constructor(message, { code = 'LCEDA_ERROR', envelope = null, exitCode = null, stderr = '' } = {}) {
    super(message);
    this.name = 'LcedaError';
    this.code = code;
    this.envelope = envelope;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * 尝试从 --help 输出的首行解析客户端版本号
 * 示例："JLCEDA Pro 4.1.123.e61f456f" 或 "EasyEDA Pro 4.1.123.abcdef01"
 */
function parseVersionFromHelp(helpText) {
  if (!helpText) return null;
  const firstLine = String(helpText).split(/\r?\n/).find((l) => l.trim().length > 0) || '';
  const m = firstLine.match(/(\d+\.\d+\.\d+(?:\.[0-9a-fA-F]+)?)/);
  return m ? m[1] : null;
}

/**
 * 在 PATH 中查找可执行文件
 */
function findInPath(names, envPath = process.env.PATH || '') {
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * 在 Windows 注册表卸载项中查找 InstallLocation（覆盖 HKLM / HKCU 及 WOW6432Node）
 */
function findInWindowsRegistry(execFileSyncImpl = execFileSync) {
  if (process.platform !== 'win32') return null;
  const roots = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const exeNames = ['lceda-pro.exe', 'easyeda-pro.exe'];
  for (const root of roots) {
    let out = '';
    try {
      out = execFileSyncImpl('reg', ['query', root, '/s', '/v', 'InstallLocation'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue;
    }
    const lines = String(out).split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/InstallLocation\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i);
      if (!m) continue;
      const dir = m[1].trim().replace(/^"|"$/g, '');
      if (!dir) continue;
      for (const exeName of exeNames) {
        const candidate = path.join(dir, exeName);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

/**
 * 常见安装目录兜底
 */
function findInCommonDirs() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
          'C:\\Program Files\\easyeda-pro\\easyeda-pro.exe',
          'C:\\Program Files (x86)\\lceda-pro\\lceda-pro.exe',
          'C:\\Program Files (x86)\\easyeda-pro\\easyeda-pro.exe',
          'D:\\Program Files\\lceda-pro\\lceda-pro.exe',
          'D:\\0.1软件\\lceda-pro\\lceda-pro.exe',
          path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'lceda-pro', 'lceda-pro.exe'),
          path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'easyeda-pro', 'easyeda-pro.exe'),
        ]
      : [
          '/Applications/LCEDA-Pro.app/Contents/MacOS/lceda-pro',
          '/Applications/EasyEDA-Pro.app/Contents/MacOS/easyeda-pro',
          '/opt/lceda-pro/lceda-pro',
          '/opt/easyeda-pro/easyeda-pro',
        ];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * 整树杀掉超时子进程（Windows 用 taskkill /T /F）
 */
function killProcessTree(child, spawnImpl = spawn) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawnImpl('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
      if (killer && typeof killer.unref === 'function') killer.unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }
}

/**
 * 从 stdout 解析最后一段合法 JSON 信封（容忍前置非 JSON 日志行）
 */
function parseJsonEnvelope(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(text.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * 构造参数摘要，避免把超大字符串完整塞进证据文件
 */
function summarizeArgs(args) {
  return args.map((a) => {
    const s = String(a);
    return s.length > 300 ? `${s.slice(0, 297)}...(${s.length} chars)` : s;
  });
}

/**
 * 创建嘉立创EDA CLI 驱动实例
 *
 * @param {object} [options]
 * @param {string} [options.exePath] 可执行文件路径（优先使用）
 * @param {string} [options.evidenceDir] 证据落盘目录，默认 <cwd>/probes/out/evidence
 * @param {function} [options.log] 可选日志回调 (event) => void
 * @param {function} [options.spawnImpl] 可选 spawn 实现（单测注入用）
 * @param {function} [options.execFileSyncImpl] 可选 execFileSync 实现（单测注入用）
 */
function createDriver(options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const evidenceDir = options.evidenceDir || path.resolve(process.cwd(), 'probes', 'out', 'evidence');
  const logFn = typeof options.log === 'function' ? options.log : null;

  let resolvedExePath = options.exePath || null;
  let callSeq = 0;

  /**
   * 将每次调用的命令、参数摘要、返回 JSON 落盘到 evidenceDir
   */
  function writeEvidence(tag, record) {
    if (!evidenceDir) return null;
    try {
      fs.mkdirSync(evidenceDir, { recursive: true });
      callSeq += 1;
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const safeTag = String(tag || 'cmd').replace(/[^a-zA-Z0-9_-]/g, '_');
      const fileName = `${String(callSeq).padStart(4, '0')}_${ts}_${safeTag}.json`;
      const fullPath = path.join(evidenceDir, fileName);
      fs.writeFileSync(fullPath, JSON.stringify(record, null, 2), 'utf8');
      return fullPath;
    } catch {
      return null;
    }
  }

  /**
   * 底层执行 CLI 命令，返回 { stdout, stderr, exitCode, durationMs }
   */
  function runRaw(exe, args, { timeoutMs = DEFAULT_TIMEOUT_MS, tag = 'cli' } = {}) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      let settled = false;
      let timedOut = false;
      const stdoutChunks = [];
      const stderrChunks = [];

      let child;
      try {
        child = spawnImpl(exe, args, {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        return reject(new LcedaError(`启动 CLI 失败: ${err.message}`, { code: 'SPAWN_FAILED' }));
      }

      if (child.stdout) child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
      if (child.stderr) child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, spawnImpl);
        if (!settled) {
          settled = true;
          const durationMs = Date.now() - start;
          const stderr = Buffer.concat(stderrChunks).toString('utf8');
          const err = new LcedaError(`CLI 调用超时（>${timeoutMs}ms）`, {
            code: 'PROCESS_TIMEOUT',
            stderr,
          });
          writeEvidence(tag, {
            command: exe,
            args: summarizeArgs(args),
            durationMs,
            timedOut: true,
            error: { code: err.code, message: err.message },
          });
          reject(err);
        }
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(new LcedaError(`CLI 子进程错误: ${err.message}`, { code: 'SPAWN_ERROR' }));
      });

      child.on('close', (exitCode) => {
        clearTimeout(timer);
        if (settled || timedOut) return;
        settled = true;
        const durationMs = Date.now() - start;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        resolve({ stdout, stderr, exitCode, durationMs });
      });
    });
  }

  /**
   * 定位可执行文件并读取版本号
   * 顺序：参数 exePath → PATH 里的 lceda-pro/easyeda-pro → 注册表卸载项 InstallLocation → 常见安装目录
   */
  async function detect() {
    let candidate = resolvedExePath;

    if (!candidate) {
      const pathNames =
        process.platform === 'win32'
          ? ['lceda-pro.exe', 'easyeda-pro.exe', 'lceda-pro', 'easyeda-pro']
          : ['lceda-pro', 'easyeda-pro'];
      candidate = findInPath(pathNames);
    }
    if (!candidate) {
      candidate = findInWindowsRegistry(execFileSyncImpl);
    }
    if (!candidate) {
      candidate = findInCommonDirs();
    }
    if (!candidate) {
      throw new LcedaError('未找到嘉立创EDA专业版可执行文件（lceda-pro / easyeda-pro）', {
        code: 'EXECUTABLE_NOT_FOUND',
      });
    }

    const res = await runRaw(candidate, ['--help'], { timeoutMs: 20_000, tag: 'detect_help' });
    const version = parseVersionFromHelp(res.stdout || res.stderr);
    resolvedExePath = candidate;

    writeEvidence('detect', {
      command: candidate,
      args: ['--help'],
      durationMs: res.durationMs,
      result: { exePath: candidate, version },
    });

    if (logFn) logFn({ type: 'detect', exePath: candidate, version });
    return { exePath: candidate, version };
  }

  async function ensureExe() {
    if (resolvedExePath) return resolvedExePath;
    const info = await detect();
    return info.exePath;
  }

  /**
   * 执行返回标准 JSON 信封的 CLI 命令，落盘证据并在 ok:false 时抛 LcedaError
   */
  async function runJsonCommand(args, { timeoutMs = DEFAULT_TIMEOUT_MS, tag = 'cmd' } = {}) {
    const exe = await ensureExe();
    const raw = await runRaw(exe, args, { timeoutMs, tag });
    const envelope = parseJsonEnvelope(raw.stdout);

    const evidencePath = writeEvidence(tag, {
      command: exe,
      args: summarizeArgs(args),
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      envelope,
      stderr: raw.stderr || undefined,
    });

    if (logFn) {
      logFn({ type: 'command', tag, args: summarizeArgs(args), ok: envelope ? envelope.ok : false, evidencePath });
    }

    if (!envelope || typeof envelope !== 'object') {
      throw new LcedaError(`CLI 未返回合法 JSON 信封 (exitCode=${raw.exitCode}): ${raw.stdout.slice(0, 300)}`, {
        code: 'INVALID_JSON_ENVELOPE',
        exitCode: raw.exitCode,
        stderr: raw.stderr,
      });
    }

    if (envelope.ok === false) {
      const errObj = envelope.error || {};
      throw new LcedaError(errObj.message || 'CLI 返回 ok:false', {
        code: errObj.code || 'CLI_ERROR',
        envelope,
        exitCode: raw.exitCode,
        stderr: raw.stderr,
      });
    }

    return envelope;
  }

  async function doctor() {
    return runJsonCommand(['doctor'], { timeoutMs: 20_000, tag: 'doctor' });
  }

  async function open({ path: projectPath, headless } = {}) {
    const args = ['open'];
    if (projectPath) {
      args.push('--path', String(projectPath));
    }
    if (typeof headless === 'boolean') {
      args.push('--headless', String(headless));
    }
    const envelope = await runJsonCommand(args, { timeoutMs: 60_000, tag: 'open' });
    const val = envelope.value || {};
    return {
      ...val,
      sessionId: val.sessionId,
      envelope,
    };
  }

  async function sessions() {
    const envelope = await runJsonCommand(['session', 'list'], { timeoutMs: 20_000, tag: 'session_list' });
    return Array.isArray(envelope.value) ? envelope.value : [];
  }

  async function close(sessionId, { destroy = true } = {}) {
    if (!sessionId) {
      throw new LcedaError('close 需要提供 sessionId', { code: 'INVALID_ARGS' });
    }
    const args = ['session', 'close', '--session', String(sessionId)];
    if (destroy) args.push('--destroy');
    return runJsonCommand(args, { timeoutMs: 30_000, tag: 'session_close' });
  }

  /**
   * 在指定 session 内执行 JS 代码。
   * 大代码（或含换行）自动写入临时文件改走 --code-file，避免 Windows 32KB 命令行限制。
   * 返回解析后的 JSON 信封；ok:true 仅代表代码执行完毕，业务结果在 value 中。
   */
  async function invoke(sessionId, { code, codeFile, args: callArgs, timeoutMs, fn } = {}) {
    if (!sessionId) {
      throw new LcedaError('invoke 需要提供 sessionId', { code: 'INVALID_ARGS' });
    }
    if (!code && !codeFile) {
      throw new LcedaError('invoke 需要提供 code 或 codeFile', { code: 'INVALID_ARGS' });
    }

    const cliArgs = ['invoke', '--session', String(sessionId)];
    let tempFile = null;

    try {
      if (codeFile) {
        cliArgs.push('--code-file', String(codeFile));
      } else {
        const codeStr = String(code);
        const shouldUseFile = codeStr.length > CODE_FILE_THRESHOLD || /[\r\n]/.test(codeStr);
        if (shouldUseFile) {
          const tmpName = `lceda_invoke_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.js`;
          tempFile = path.join(os.tmpdir(), tmpName);
          fs.writeFileSync(tempFile, codeStr, 'utf8');
          cliArgs.push('--code-file', tempFile);
        } else {
          cliArgs.push('--code', codeStr);
        }
      }

      if (fn) {
        cliArgs.push('--fn', String(fn));
      }
      if (callArgs !== undefined) {
        cliArgs.push('--args', typeof callArgs === 'string' ? callArgs : JSON.stringify(callArgs));
      }
      const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_TIMEOUT_MS;
      if (timeoutMs !== undefined) {
        cliArgs.push('--timeout', String(effectiveTimeout));
      }

      // 外部进程超时比 CLI 内部 --timeout 略宽裕 15 秒，让 CLI 有机会自己返回超时信封
      const procTimeout = effectiveTimeout + 15_000;
      return await runJsonCommand(cliArgs, { timeoutMs: procTimeout, tag: 'invoke' });
    } finally {
      if (tempFile) {
        try {
          fs.unlinkSync(tempFile);
        } catch {}
      }
    }
  }

  async function docApi({ className, methodName, search } = {}) {
    const args = ['doc', 'api'];
    if (className) args.push('--class-name', String(className));
    if (methodName) args.push('--method-name', String(methodName));
    if (search) args.push('--search', String(search));
    const tag = ['doc_api', className, methodName, search].filter(Boolean).join('_');
    return runJsonCommand(args, { timeoutMs: 30_000, tag });
  }

  async function docFormat({ className, search } = {}) {
    const args = ['doc', 'format'];
    if (className) args.push('--class-name', String(className));
    if (search) args.push('--search', String(search));
    const tag = ['doc_format', className, search].filter(Boolean).join('_');
    return runJsonCommand(args, { timeoutMs: 30_000, tag });
  }

  async function formatValidate(file) {
    if (!file) {
      throw new LcedaError('formatValidate 需要提供 file 路径', { code: 'INVALID_ARGS' });
    }
    return runJsonCommand(['format', 'validate', '--file', String(file)], {
      timeoutMs: 30_000,
      tag: 'format_validate',
    });
  }

  return {
    detect,
    doctor,
    open,
    sessions,
    close,
    invoke,
    docApi,
    docFormat,
    formatValidate,
  };
}

module.exports = {
  createDriver,
  LcedaError,
  parseVersionFromHelp,
  parseJsonEnvelope,
};
