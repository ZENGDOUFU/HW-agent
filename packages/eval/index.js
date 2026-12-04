'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runDesign: defaultRunDesign } = require('../agents');
const { createOpenAiLlm: defaultCreateOpenAiLlm } = require('../llm');
const pkg = require('../../package.json');

/**
 * 格式化评测目录时间戳：<YYYYMMDD-HHmm>
 */
function formatEvalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}` +
    `${pad(date.getMonth() + 1)}` +
    `${pad(date.getDate())}-` +
    `${pad(date.getHours())}` +
    `${pad(date.getMinutes())}`
  );
}

/**
 * 将简单文件名通配符（支持 * 和 ?）转为正则
 */
function wildcardToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = '^' + escaped.replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  return new RegExp(regexStr);
}

/**
 * 加载评测案例：支持目录、单个 JSON 文件或带通配符的路径（如 cases/eval/*.json）
 */
function loadCases(casesSpec, cwd = process.cwd()) {
  if (!casesSpec || typeof casesSpec !== 'string') {
    throw new Error('缺少 --cases 参数');
  }
  const hasWildcard = /[*?]/.test(casesSpec);
  let files = [];

  if (hasWildcard) {
    const dirPart = path.dirname(casesSpec);
    const basePart = path.basename(casesSpec);
    const resolvedDir = path.resolve(cwd, dirPart);
    if (!fs.existsSync(resolvedDir)) {
      throw new Error(`案例目录不存在: ${resolvedDir}`);
    }
    const re = wildcardToRegExp(basePart);
    files = fs
      .readdirSync(resolvedDir)
      .filter((f) => re.test(f) && f.toLowerCase().endsWith('.json'))
      .sort()
      .map((f) => path.join(resolvedDir, f));
  } else {
    const resolved = path.resolve(cwd, casesSpec);
    if (!fs.existsSync(resolved)) {
      throw new Error(`案例路径不存在: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      files = fs
        .readdirSync(resolved)
        .filter((f) => f.toLowerCase().endsWith('.json'))
        .sort()
        .map((f) => path.join(resolved, f));
    } else {
      files = [resolved];
    }
  }

  if (files.length === 0) {
    throw new Error(`未匹配到任何案例 JSON 文件: ${casesSpec}`);
  }

  return files.map((filePath) => {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.requirement !== 'string' || !raw.requirement.trim()) {
      throw new Error(`案例文件格式无效（缺少非空 requirement）: ${filePath}`);
    }
    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : path.basename(filePath, path.extname(filePath));
    return {
      id,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id,
      requirement: raw.requirement.trim(),
      maxRework: typeof raw.maxRework === 'number' && raw.maxRework >= 0 ? Math.floor(raw.maxRework) : undefined,
      filePath,
    };
  });
}

/**
 * 加载厂商配置文件 vendors.json
 */
function loadVendors(vendorsPath, cwd = process.cwd()) {
  if (!vendorsPath || typeof vendorsPath !== 'string') {
    throw new Error('缺少 --vendors 参数');
  }
  const resolved = path.resolve(cwd, vendorsPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`厂商配置文件不存在: ${resolved}`);
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`厂商配置必须是非空数组: ${resolved}`);
  }
  return parsed.map((v, idx) => {
    if (!v || typeof v !== 'object') {
      throw new Error(`vendors[${idx}] 必须是对象`);
    }
    if (!v.name || !v.baseUrl || !v.model || !v.keyEnv) {
      throw new Error(`vendors[${idx}] 必须包含 name、baseUrl、model、keyEnv`);
    }
    return {
      name: String(v.name).trim(),
      baseUrl: String(v.baseUrl).trim(),
      model: String(v.model).trim(),
      keyEnv: String(v.keyEnv).trim(),
      roles: v.roles && typeof v.roles === 'object' ? v.roles : undefined,
    };
  });
}

/**
 * 为单个厂商构造隔离的 LLM 环境变量对象（密钥只从 env[keyEnv] 读取，不写盘、不打印）
 */
function buildVendorEnv(vendor, sourceEnv = process.env) {
  const apiKey = sourceEnv[vendor.keyEnv] ? String(sourceEnv[vendor.keyEnv]).trim() : '';
  const vendorEnv = {
    LCEDA_LLM_BASE_URL: vendor.baseUrl,
    LCEDA_LLM_API_KEY: apiKey,
    LCEDA_LLM_MODEL: vendor.model,
  };

  if (vendor.roles && typeof vendor.roles === 'object') {
    for (const [role, cfg] of Object.entries(vendor.roles)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const roleKey = String(role).replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      if (!roleKey) continue;
      if (cfg.baseUrl) vendorEnv[`LCEDA_LLM_${roleKey}_BASE_URL`] = String(cfg.baseUrl).trim();
      if (cfg.model) vendorEnv[`LCEDA_LLM_${roleKey}_MODEL`] = String(cfg.model).trim();
      if (cfg.keyEnv && sourceEnv[cfg.keyEnv]) {
        vendorEnv[`LCEDA_LLM_${roleKey}_API_KEY`] = String(sourceEnv[cfg.keyEnv]).trim();
      }
    }
  }
  return vendorEnv;
}

/**
 * 统计 runDesign 返回的 calls 中的模型调用次数与重试次数
 */
function countCallsAndRetries(calls) {
  if (!Array.isArray(calls)) return { calls: 0, retries: 0 };
  let retries = 0;
  for (const c of calls) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.retries === 'number' && c.retries > 0) {
      retries += c.retries;
    } else if (typeof c.attempt === 'number' && c.attempt > 1) {
      retries += 1;
    } else if (c.retried === true) {
      retries += 1;
    }
  }
  return { calls: calls.length, retries };
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function escapeMdCell(val) {
  return String(val ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * 渲染可直接贴进 README「模型兼容性」表的中文 Markdown 报告
 */
function renderResultsMarkdown(report) {
  const lines = [];
  lines.push(`# 多厂商模型兼容性评测报告`);
  lines.push('');
  lines.push(`- 评测时间：${report.startedAt}`);
  lines.push(`- 工具版本：${report.version}`);
  lines.push(`- 厂商数：${report.vendors.length}，案例数：${report.cases.length}`);
  lines.push('');
  lines.push('## 模型兼容性表');
  lines.push('');
  lines.push('| 厂商 | 模型 | 案例 | 结论 | 轮数 | 耗时 | 调用次数 | 重试次数 | 备注 |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |');

  for (const r of report.results) {
    const statusLabel =
      r.status === 'passed'
        ? '通过'
        : r.status === 'skipped'
          ? '跳过：未配置密钥'
          : '失败';
    const note = r.status === 'skipped'
      ? `缺少环境变量 ${r.keyEnv}`
      : r.error || r.summary || '-';
    lines.push(
      `| ${escapeMdCell(r.vendor)} | ${escapeMdCell(r.model)} | ${escapeMdCell(r.caseTitle || r.caseId)} | ${statusLabel} | ${r.status === 'skipped' ? '-' : r.rounds} | ${r.status === 'skipped' ? '-' : formatDuration(r.durationMs)} | ${r.status === 'skipped' ? '-' : r.calls} | ${r.status === 'skipped' ? '-' : r.retries} | ${escapeMdCell(note)} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * 顺序执行多厂商多案例跑分，产出 results.json 与 results.md
 */
async function runEval({
  cases,
  vendors,
  outRoot = path.resolve(process.cwd(), 'evals'),
  env = process.env,
  cleanup = false,
  now = new Date(),
  runDesignImpl = defaultRunDesign,
  createLlmImpl = defaultCreateOpenAiLlm,
  onProgress,
} = {}) {
  const startedAt = now.toISOString();
  const evalDir = path.join(path.resolve(outRoot), formatEvalTimestamp(now));
  fs.mkdirSync(evalDir, { recursive: true });

  const results = [];

  for (const vendor of vendors) {
    const rawKey = env[vendor.keyEnv];
    const hasKey = typeof rawKey === 'string' && rawKey.trim() !== '';

    if (!hasKey) {
      for (const c of cases) {
        const entry = {
          vendor: vendor.name,
          model: vendor.model,
          keyEnv: vendor.keyEnv,
          caseId: c.id,
          caseTitle: c.title,
          status: 'skipped',
          passed: false,
          rounds: 0,
          durationMs: 0,
          calls: 0,
          retries: 0,
          summary: '跳过：未配置密钥',
          error: null,
          reportPath: null,
        };
        results.push(entry);
        if (typeof onProgress === 'function') {
          onProgress({ type: 'case_skipped', vendor: vendor.name, caseId: c.id, message: `跳过：未配置密钥 (${vendor.keyEnv})` });
        }
      }
      continue;
    }

    const vendorEnv = buildVendorEnv(vendor, env);
    const vendorLlm = createLlmImpl({ env: vendorEnv });
    const safeVendor = vendor.name.replace(/[^a-zA-Z0-9_-]/g, '_');

    for (const c of cases) {
      if (typeof onProgress === 'function') {
        onProgress({ type: 'case_start', vendor: vendor.name, caseId: c.id, message: `开始跑分: ${vendor.name} / ${c.id}` });
      }
      const t0 = Date.now();
      const caseOutDir = path.join(evalDir, 'runs', safeVendor, c.id);

      try {
        const res = await runDesignImpl({
          requirement: c.requirement,
          ...(c.maxRework !== undefined ? { maxRework: c.maxRework } : {}),
          llm: vendorLlm,
          outDir: caseOutDir,
          cleanup: Boolean(cleanup),
        });
        const durationMs = typeof res.totalDurationMs === 'number' ? res.totalDurationMs : Date.now() - t0;
        const { calls, retries } = countCallsAndRetries(res.calls);
        const entry = {
          vendor: vendor.name,
          model: vendor.model,
          keyEnv: vendor.keyEnv,
          caseId: c.id,
          caseTitle: c.title,
          status: res.ok ? 'passed' : 'failed',
          passed: Boolean(res.ok),
          rounds: Array.isArray(res.rounds) ? res.rounds.length : 0,
          durationMs,
          calls,
          retries,
          summary: res.summary || (res.ok ? '通过' : '失败'),
          error: res.error || null,
          reportPath: res.reportPath || null,
        };
        results.push(entry);
        if (typeof onProgress === 'function') {
          onProgress({ type: 'case_done', vendor: vendor.name, caseId: c.id, passed: entry.passed, message: `${vendor.name} / ${c.id}: ${entry.status}` });
        }
      } catch (err) {
        const durationMs = Date.now() - t0;
        const entry = {
          vendor: vendor.name,
          model: vendor.model,
          keyEnv: vendor.keyEnv,
          caseId: c.id,
          caseTitle: c.title,
          status: 'failed',
          passed: false,
          rounds: 0,
          durationMs,
          calls: 0,
          retries: 0,
          summary: '执行异常',
          error: err && err.message ? err.message : String(err),
          reportPath: null,
        };
        results.push(entry);
        if (typeof onProgress === 'function') {
          onProgress({ type: 'case_error', vendor: vendor.name, caseId: c.id, message: entry.error });
        }
      }
    }
  }

  const report = {
    version: pkg.version || '0.1.0',
    startedAt,
    evalDir,
    vendors: vendors.map((v) => ({ name: v.name, baseUrl: v.baseUrl, model: v.model, keyEnv: v.keyEnv })),
    cases: cases.map((c) => ({ id: c.id, title: c.title, requirement: c.requirement })),
    results,
  };

  const resultsJsonPath = path.join(evalDir, 'results.json');
  const resultsMdPath = path.join(evalDir, 'results.md');
  fs.writeFileSync(resultsJsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(resultsMdPath, renderResultsMarkdown(report), 'utf8');

  return {
    ...report,
    resultsJsonPath,
    resultsMdPath,
  };
}

module.exports = {
  formatEvalTimestamp,
  loadCases,
  loadVendors,
  buildVendorEnv,
  countCallsAndRetries,
  renderResultsMarkdown,
  runEval,
};
