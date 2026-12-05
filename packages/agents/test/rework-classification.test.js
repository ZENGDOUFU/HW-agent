'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  runDesign,
  collectReworkReasonsDetailed,
  areReworkReasonSetsEqual,
} = require('../runDesign');
const { continueDesign } = require('../continueDesign');
const { buildPlannerPrompt } = require('../prompts/planner');

function makeTempOutDir(prefix = 'lceda-rework-cls-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeModules() {
  const catalog = [
    {
      id: 'usb_c_power_in',
      title: 'USB-C 5V 供电输入',
      desc: 'Type-C 5V 输入',
      params: {},
      ports: [
        { name: 'VBUS', kind: 'power_out', voltage: 5 },
        { name: 'GND', kind: 'ground' },
      ],
    },
    {
      id: 'lipo_charger',
      title: '锂电池充电管理',
      desc: 'TP4056 充电',
      params: { chargeCurrentMa: { type: 'number', default: 500 } },
      ports: [
        { name: 'VIN', kind: 'power_in', voltage: 5 },
        { name: 'VBAT', kind: 'power_out', voltage: 3.7 },
        { name: 'GND', kind: 'ground' },
      ],
    },
  ];
  return {
    listModules: () => catalog,
    validatePlan: (plan) => {
      if (!plan || !Array.isArray(plan.modules) || plan.modules.length === 0) {
        return { ok: false, errors: ['modules 不能为空'] };
      }
      return { ok: true, errors: [] };
    },
    expandPlan: (plan) => ({
      ok: true,
      warnings: [],
      ir: {
        name: plan.name,
        board: plan.board,
        components: [
          { ref: 'J1', lcsc: 'C165948', group: 'usb' },
          { ref: 'U1', lcsc: 'C16581', group: 'chg' },
        ],
        nets: [
          { name: 'VBUS', pins: ['J1.1', 'U1.4'] },
          { name: 'GND', pins: ['J1.2', 'U1.3'] },
        ],
      },
    }),
  };
}

function makePlan({ chargeCurrentMa = 500, notes = '测试方案' } = {}) {
  return {
    spec: {
      summary: 'Type-C 锂电池充电板',
      power: 'USB-C 5V -> 3.7V',
      features: ['Type-C 充电'],
      constraints: {},
      locked: {},
    },
    plan: {
      name: 'rework-cls-case',
      board: { widthMm: 50, heightMm: 40, layers: 2 },
      modules: [
        { inst: 'usb', id: 'usb_c_power_in', params: {} },
        { inst: 'chg', id: 'lipo_charger', params: { chargeCurrentMa } },
      ],
      connections: [
        { from: 'usb.VBUS', to: 'chg.VIN' },
        { from: 'usb.GND', to: 'chg.GND' },
      ],
      notes,
    },
  };
}

function makePipeline({ passed = true, acceptance } = {}) {
  return {
    passed,
    project: { eprj3Path: 'D:\\fake\\proj.eprj3' },
    previews: {
      schematicPng: 'D:\\fake\\schematic.png',
      pcbPng: 'D:\\fake\\pcb.png',
      errors: {},
    },
    acceptance: acceptance || [
      { item: '原理图 DRC', status: '通过', evidence: 'errors=0' },
      { item: '网表等价', status: '通过', evidence: 'equal=true' },
      { item: 'PCB DRC', status: '通过', evidence: 'violations=0' },
      { item: '导出文件齐全且非空', status: '通过', evidence: 'ok' },
    ],
  };
}

test('返工分类：program 类原因不触发返工，结论直接为 needs_human 并附建议动作', async () => {
  const outDir = makeTempOutDir();
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan());
    if (role === 'sourcer') return JSON.stringify({ plan: makePlan().plan, adjustments: [] });
    return JSON.stringify({ verdict: 'pass', summary: '电路逻辑无问题', issues: [] });
  };

  const res = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePipeline({
        passed: false,
        acceptance: [
          { item: '原理图 DRC', status: '通过', evidence: 'errors=0' },
          { item: '工艺匹配（DFM）', status: '失败', evidence: '最小线宽 0.12mm 小于工艺要求 0.15mm' },
          { item: '走线载流', status: '失败', evidence: 'VBUS 走线线宽不足 0.25mm' },
        ],
      });
    },
    outDir,
    maxRework: 2,
  });

  assert.equal(pipelineCalls, 1);
  assert.equal(res.rounds.length, 1);
  assert.equal(res.ok, false);
  assert.equal(res.summary, '需人工确认');
  assert.equal(res.rounds[0].verdict, 'needs_human');
  assert.ok(Array.isArray(res.rounds[0].reworkReasonsDetailed));
  assert.equal(res.rounds[0].reworkReasonsDetailed.length, 2);
  assert.ok(res.rounds[0].reworkReasonsDetailed.every((r) => r.category === 'program'));
  assert.ok(res.stopReason && res.stopReason.includes('继续让 AI 返工无法解决'));
  assert.ok(res.stopReason.includes('DFM 线宽需修复布线规则'));

  const reportMd = fs.readFileSync(res.reportPath, 'utf8');
  assert.ok(reportMd.includes('[program]'));
  assert.ok(reportMd.includes('返工停止 / 人工介入提示'));
});

test('返工停止条件：连续两轮相同 design 原因时停止返工，不再跑第 3 轮，结论设为 needs_human', async () => {
  const outDir = makeTempOutDir();
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan());
    if (role === 'sourcer') return JSON.stringify({ plan: makePlan().plan, adjustments: [] });
    if (role === 'reviewerA') {
      return JSON.stringify({
        verdict: 'fail',
        summary: '充电电流过大',
        issues: [
          {
            severity: 'medium',
            where: 'chg.chargeCurrentMa',
            problem: '充电电流设置偏大',
            suggestion: '调低到 300mA',
          },
        ],
      });
    }
    return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
  };

  const res = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePipeline({ passed: true });
    },
    outDir,
    maxRework: 2, // 最多 3 轮；第 1、2 轮失败原因相同，应在第 2 轮后停止
  });

  assert.equal(pipelineCalls, 2);
  assert.equal(res.rounds.length, 2);
  assert.equal(res.ok, false);
  assert.equal(res.summary, '需人工确认');
  assert.equal(res.rounds[1].verdict, 'needs_human');
  assert.ok(res.stopReason && res.stopReason.includes('连续两轮失败原因相同'));
  assert.equal(res.rounds[0].reworkReasonsDetailed[0].category, 'design');
});

test('continueDesign：用户手动接着返工时命中 program 原因只提示不拦截，按请求轮次跑完', async () => {
  const outDir = makeTempOutDir();
  let pipelineCalls = 0;

  const prev = {
    requirement: '做一个 Type-C 锂电池充电板',
    runDir: path.join(outDir, 'parent_run'),
    spec: makePlan().spec,
    plan: makePlan().plan,
    rounds: [
      {
        round: 1,
        plan: makePlan().plan,
        verdict: 'needs_human',
        reworkReasons: ['W1 验收失败：工艺匹配（DFM）（最小线宽不足）'],
        reworkReasonsDetailed: [
          { text: 'W1 验收失败：工艺匹配（DFM）（最小线宽不足）', category: 'program' },
        ],
      },
    ],
  };

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan());
    if (role === 'sourcer') return JSON.stringify({ plan: makePlan().plan, adjustments: [] });
    return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
  };

  const res = await continueDesign({
    prev,
    extraRounds: 2,
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePipeline({
        passed: false,
        acceptance: [
          { item: '工艺匹配（DFM）', status: '失败', evidence: '最小线宽不足' },
        ],
      });
    },
    outDir,
  });

  // 用户手动要求 extraRounds=2，不得拦截，应跑满 2 轮（总轮次 1+2=3）
  assert.equal(pipelineCalls, 2);
  assert.equal(res.rounds.length, 3);
  assert.ok(res.stopReason && res.stopReason.includes('继续让 AI 返工无法解决'));
  const reportMd = fs.readFileSync(res.reportPath, 'utf8');
  assert.ok(reportMd.includes('返工停止 / 人工介入提示'));
});

test('核心需求未满足：方案 notes 标明核心需求未满足时结论为 needs_human，且提示词将已知限制与设计意见分离', async () => {
  const outDir = makeTempOutDir();
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') {
      return JSON.stringify(
        makePlan({ notes: '核心需求未满足：模块库缺少 Wi-Fi 模块，无法实现联网功能' })
      );
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: makePlan({ notes: '核心需求未满足：模块库缺少 Wi-Fi 模块，无法实现联网功能' }).plan,
        adjustments: [],
      });
    }
    return JSON.stringify({ verdict: 'pass', summary: '现有供电电路本身无错', issues: [] });
  };

  const res = await runDesign({
    requirement: '做一个带 Wi-Fi 的 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePipeline({ passed: true });
    },
    outDir,
    maxRework: 2,
  });

  assert.equal(pipelineCalls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.summary, '需人工确认');
  assert.equal(res.rounds[0].verdict, 'needs_human');
  assert.ok(res.stopReason && res.stopReason.includes('核心需求未满足'));

  // 验证 buildPlannerPrompt 只把 designReasons 放入返工意见，program/library 放入已知限制
  const prompt = buildPlannerPrompt({
    requirement: '带 Wi-Fi 的充电板',
    moduleCatalog: makeFakeModules().listModules(),
    rework: {
      round: 2,
      previousPlan: makePlan().plan,
      designReasons: ['充电电流改为 300mA'],
      knownLimitations: [
        { text: 'W1 验收失败：工艺匹配（DFM）（线宽不足）', category: 'program' },
        { text: '审查员 A [high] 系统：模块库缺少 Wi-Fi 模块', category: 'library' },
      ],
    },
  });
  assert.ok(prompt.includes('### 返工意见\n1. 充电电流改为 300mA'));
  assert.ok(prompt.includes('### 已知限制（程序或模块库层面，AI 改方案无法解决）'));
  assert.ok(prompt.includes('严禁为了绕过这些限制而删减或弱化用户的核心需求'));
  assert.ok(prompt.includes('[program] W1 验收失败：工艺匹配（DFM）（线宽不足）'));
  assert.ok(prompt.includes('[library] 审查员 A [high] 系统：模块库缺少 Wi-Fi 模块'));

  // 验证 library 分类与跨轮集合比较工具函数
  const detailed = collectReworkReasonsDetailed(
    makePipeline({ passed: true }),
    {
      verdict: 'fail',
      effectiveVerdict: 'fail',
      validIssues: [
        { severity: 'high', where: '系统', problem: '核心功能缺失：缺少 Wi-Fi', suggestion: '补充 ESP32-C3' },
      ],
    },
    { verdict: 'pass', effectiveVerdict: 'pass', validIssues: [] },
    { recommendationContext: { unavailableParts: [{ name: 'ESP32-C3', lcsc: 'C2838502' }] } }
  );
  assert.equal(detailed.length, 1);
  assert.equal(detailed[0].category, 'library');
  assert.equal(areReworkReasonSetsEqual(detailed, [...detailed]), true);
});
