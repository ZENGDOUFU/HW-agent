#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../../packages/lceda');
const { loadIrFile, runPipeline } = require('../../packages/core');

function printUsage() {
  console.log('用法: node apps/cli/index.js run --ir <IR文件路径> [--out <输出根目录，默认 runs>] [--cleanup]');
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  const opts = { cmd, ir: null, out: 'runs', cleanup: false };
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--ir' && args[i + 1]) {
      opts.ir = args[++i];
    } else if (a === '--out' && args[i + 1]) {
      opts.out = args[++i];
    } else if (a === '--cleanup') {
      opts.cleanup = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv);
  if (opts.help || opts.cmd !== 'run' || !opts.ir) {
    printUsage();
    process.exit(opts.help ? 0 : 1);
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
