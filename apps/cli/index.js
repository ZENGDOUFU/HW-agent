#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../../packages/lceda');
const { loadIrFile, runPipeline } = require('../../packages/core');
const { runDesign } = require('../../packages/agents');
const { llm } = require('../../packages/llm');
const { loadCases, loadVendors, runEval } = require('../../packages/eval');

function printUsage() {
  console.log('用法:');
  console.log('  node apps/cli/index.js run --ir <IR文件路径> [--out <输出根目录，默认 runs>] [--cleanup]');
  console.log('  node apps/cli/index.js design "<需求>" [--out <输出根目录，默认 runs>] [--cleanup]');
  console.log('  node apps/cli/index.js eval --cases <glob或目录> --vendors <json> [--out <输出根目录，默认 evals>] [--cleanup]');
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  const opts = { cmd, ir: null, requirement: null, cases: null, vendors: null, out: null, cleanup: false };
  const positional = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--ir' && args[i + 1]) {
      opts.ir = args[++i];
    } else if (a === '--cases' && args[i + 1]) {
      opts.cases = args[++i];
    } else if (a === '--vendors' && args[i + 1]) {
      opts.vendors = args[++i];
    } else if (a === '--out' && args[i + 1]) {
      opts.out = args[++i];
    } else if (a === '--cleanup') {
      opts.cleanup = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (!a.startsWith('-')) {
      positional.push(a);
    }
  }
  if (!opts.out) {
    opts.out = cmd === 'eval' ? 'evals' : 'runs';
  }
  if (cmd === 'design' && positional.length > 0) {
    opts.requirement = positional.join(' ');
  }
  return opts;
}

async function runDesignCommand(opts) {
  if (!opts.requirement) {
    printUsage();
    process.exit(1);
  }
  console.log(`[cli] 开始自动设计: ${opts.requirement}`);
  const result = await runDesign({
    requirement: opts.requirement,
    llm,
    outDir: path.resolve(process.cwd(), opts.out),
    cleanup: opts.cleanup,
    onProgress: (evt) => {
      console.log(`[cli][${evt.stage}:${evt.status}] ${evt.message}`);
    },
  });

  console.log(`[cli] 设计结束: ${result.summary}`);
  console.log(`[cli] 报告 MD:   ${result.reportPath}`);
  console.log(`[cli] 报告 JSON: ${result.reportJsonPath}`);

  if (!result.ok) {
    if (result.error) {
      console.error(`[cli] 错误: ${result.error}`);
    }
    process.exit(1);
  }
}

async function main() {
  const opts = parseCliArgs(process.argv);
  if (opts.help) {
    printUsage();
    process.exit(0);
  }
  if (opts.cmd === 'design') {
    await runDesignCommand(opts);
    return;
  }
  if (opts.cmd === 'eval') {
    if (!opts.cases || !opts.vendors) {
      printUsage();
      process.exit(1);
    }
    const cases = loadCases(opts.cases, process.cwd());
    const vendors = loadVendors(opts.vendors, process.cwd());
    console.log(`[cli] 开始多厂商跑分：${vendors.length} 个厂商 × ${cases.length} 个案例`);
    const report = await runEval({
      cases,
      vendors,
      outRoot: path.resolve(process.cwd(), opts.out),
      cleanup: opts.cleanup,
      onProgress: (evt) => {
        console.log(`[cli][eval] ${evt.message}`);
      },
    });
    console.log(`[cli] 跑分结束，结果已写入:`);
    console.log(`[cli]   JSON: ${report.resultsJsonPath}`);
    console.log(`[cli]   MD:   ${report.resultsMdPath}`);
    return;
  }
  if (opts.cmd !== 'run' || !opts.ir) {
    printUsage();
    process.exit(1);
  }

  const irPath = path.resolve(process.cwd(), opts.ir);
  if (!fs.existsSync(irPath)) {
    console.error(`[cli] IR 文件不存在: ${irPath}`);
    process.exit(1);
  }

  const loaded = loadIrFile(irPath);
  if (!loaded.ok) {
    console.error('[cli] IR 校验失败:');
    for (const err of loaded.errors) {
      console.error('  -', err);
    }
    process.exit(1);
  }

  const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const safeName = loaded.normalized.name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const runDir = path.resolve(process.cwd(), opts.out, `${ts}_${safeName}`);
  const evidenceDir = path.join(runDir, 'evidence');

  const driver = createDriver({
    evidenceDir,
  });

  console.log(`[cli] 开始运行案例: ${loaded.normalized.name}`);
  console.log(`[cli] 输出目录: ${runDir}`);

  const result = await runPipeline({
    driver,
    ir: loaded.normalized,
    outDir: runDir,
    cleanup: opts.cleanup,
    log: (msg) => console.log(msg),
  });

  console.log(`[cli] 运行结束: ${result.passed ? '通过' : '失败'} (耗时 ${result.totalDurationMs} ms)`);
  console.log(`[cli] 报告 JSON: ${result.reportJsonPath}`);
  console.log(`[cli] 报告 MD:   ${result.reportMdPath}`);

  if (!result.passed) {
    console.error(`[cli] 失败步骤: ${result.failedStep} — ${result.error}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[cli] 未捕获异常:', err && err.stack ? err.stack : err);
  process.exit(1);
});
