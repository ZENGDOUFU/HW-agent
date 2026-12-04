'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDesign, collectReworkReasons, diffPlans } = require('../runDesign');

function makeTempOutDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-w3-rework-'));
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

function makePlan(chargeCurrentMa = 500) {
  return {
    spec: {
      summary: 'Type-C 锂电池充电板',
      power: 'USB-C 5V -> 3.7V',
      features: ['Type-C 充电'],
      constraints: {},
      locked: {},
    },
    plan: {
      name: 'w3-rework-case',
      board: { widthMm: 50, heightMm: 40, layers: 2 },
      modules: [
        { inst: 'usb', id: 'usb_c_power_in', params: {} },
        { inst: 'chg', id: 'lipo_charger', params: { chargeCurrentMa } },
      ],
      connections: [
        { from: 'usb.VBUS', to: 'chg.VIN' },
        { from: 'usb.GND', to: 'chg.GND' },
      ],
      notes: '测试方案',
    },
  };
}

function makePassingPipeline(roundIdx) {
  return {
    passed: true,
    project: { eprj3Path: `D:\\fake\\proj-r${roundIdx}.eprj3` },
    previews: {
      schematicPng: `D:\\fake\\r${roundIdx}\\previews\\schematic.png`,
      pcbPng: `D:\\fake\\r${roundIdx}\\previews\\pcb.png`,
      errors: {},
    },
    acceptance: [
      { item: '工程仅含 1 个原理图', status: '通过', evidence: 'ok' },
      { item: '原理图 DRC', status: '通过', evidence: 'errors=0' },
      { item: '网表等价', status: '通过', evidence: 'equal=true' },
      { item: '料号检查', status: '通过', evidence: 'ok' },
      { item: 'PCB DRC', status: '通过', evidence: 'violations=0' },
      { item: '导出文件齐全且非空', status: '通过', evidence: 'ok' },
    ],
  };
}

test('W3 自动返工：一轮通过时不触发返工，返回 rounds/previews/projectPath', async () => {
  const outDir = makeTempOutDir();
  const events = [];
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan(500));
    if (role === 'sourcer') {
      return JSON.stringify({ plan: makePlan(500).plan, adjustments: [] });
    }
    return JSON.stringify({ verdict: 'pass', summary: '无问题', issues: [] });
  };

  const res = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePassingPipeline(pipelineCalls);
    },
    outDir,
    onProgress: (e) => events.push(e),
    maxRework: 2,
  });

  assert.equal(res.ok, true);
  assert.equal(res.rounds.length, 1);
  assert.equal(pipelineCalls, 1);
  assert.equal(events.some((e) => e.stage === 'rework'), false);
  assert.equal(res.previews.schematicPng, 'D:\\fake\\r1\\previews\\schematic.png');
  assert.equal(res.previews.pcbPng, 'D:\\fake\\r1\\previews\\pcb.png');
  assert.equal(res.projectPath, 'D:\\fake\\proj-r1.eprj3');
});

test('W3 自动返工：首轮审查 fail → 第 2 轮修订并通过，报告含返工记录与方案 diff', async () => {
  const outDir = makeTempOutDir();
  const events = [];
  let plannerCalls = 0;
  let reviewCalls = 0;
  let secondPlannerPrompt = '';
  let pipelineCalls = 0;

  const llm = async ({ role, prompt }) => {
    if (role === 'planner') {
      plannerCalls += 1;
      if (plannerCalls === 1) return JSON.stringify(makePlan(1000));
      secondPlannerPrompt = prompt;
      return JSON.stringify(makePlan(500));
    }
    if (role === 'sourcer') {
      const ma = plannerCalls === 1 ? 1000 : 500;
      return JSON.stringify({ plan: makePlan(ma).plan, adjustments: [] });
    }
    reviewCalls += 1;
    // 第 1 轮（前两次审查调用）：审查员 A 报 medium 问题判 fail
    if (reviewCalls <= 2) {
      if (role === 'reviewerA') {
        return JSON.stringify({
          verdict: 'fail',
          summary: '充电电流偏大',
          issues: [
            {
              severity: 'medium',
              where: 'chg.chargeCurrentMa',
              problem: '1000mA 对小容量电池过大',
              suggestion: '改为 500mA',
            },
          ],
        });
      }
      return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
    }
    return JSON.stringify({ verdict: 'pass', summary: '修订后通过', issues: [] });
  };

  const res = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePassingPipeline(pipelineCalls);
    },
    outDir,
    onProgress: (e) => events.push(e),
    maxRework: 2,
  });

  assert.equal(res.ok, true);
  assert.equal(res.rounds.length, 2);
  assert.equal(res.rounds[0].verdict, 'fail');
  assert.equal(res.rounds[1].verdict, 'pass');
  assert.ok(secondPlannerPrompt.includes('第 2 轮返工修订指令'));
  assert.ok(secondPlannerPrompt.includes('1000mA 对小容量电池过大'));
  assert.ok(secondPlannerPrompt.includes('严禁修改、删减或曲解用户的原始需求'));

  const reworkEvents = events.filter((e) => e.stage === 'rework');
  assert.equal(reworkEvents.length, 2);
  assert.equal(reworkEvents[0].status, 'running');
  assert.equal(reworkEvents[0].data.round, 2);
  assert.equal(reworkEvents[1].status, 'done');

  const reportMd = fs.readFileSync(res.reportPath, 'utf8');
  assert.ok(reportMd.includes('## 7. 返工记录'));
  assert.ok(reportMd.includes('修改参数：chg'));
  assert.equal(res.projectPath, 'D:\\fake\\proj-r2.eprj3');
});

test('W3 自动返工：达到 maxRework 上限仍失败', async () => {
  const outDir = makeTempOutDir();
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan(500));
    if (role === 'sourcer') return JSON.stringify({ plan: makePlan(500).plan, adjustments: [] });
    return JSON.stringify({
      verdict: 'fail',
      summary: '仍有风险',
      issues: [
        { severity: 'high', where: 'chg', problem: '缺少保护', suggestion: '增加保护' },
      ],
    });
  };

  const res = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePassingPipeline(pipelineCalls);
    },
    outDir,
    maxRework: 1,
  });

  assert.equal(res.ok, false);
  assert.equal(res.rounds.length, 2);
  assert.equal(pipelineCalls, 2);
  assert.equal(res.summary, '审查未通过');
});

test('W3 自动返工：needs_human 不触发返工', async () => {
  const outDir = makeTempOutDir();
  const events = [];
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan(500));
    if (role === 'sourcer') return JSON.stringify({ plan: makePlan(500).plan, adjustments: [] });
    if (role === 'reviewerA') {
      // 声称 J1.1 和 J1.2 短接，但 IR 中它们分别在 VBUS 和 GND，会被标 mismatch → needs_human
      return JSON.stringify({
        verdict: 'fail',
        summary: '误报短接',
        issues: [
          {
            severity: 'high',
            where: 'J1.1 / J1.2',
            problem: 'J1.1 与 J1.2 短接在同一网络',
            suggestion: '分开',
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
      return makePassingPipeline(pipelineCalls);
    },
    outDir,
    onProgress: (e) => events.push(e),
    maxRework: 2,
  });

  assert.equal(res.ok, false);
  assert.equal(res.summary, '需人工确认');
  assert.equal(res.rounds.length, 1);
  assert.equal(pipelineCalls, 1);
  assert.equal(events.some((e) => e.stage === 'rework'), false);
});

test('W3 自动返工：mismatch 问题不作为返工依据', () => {
  const reasons = collectReworkReasons(
    { passed: true, acceptance: [] },
    {
      verdict: 'fail',
      effectiveVerdict: 'fail',
      validIssues: [
        { severity: 'high', where: 'U1', problem: '真实问题', suggestion: '修复' },
      ],
      mismatchedIssues: [
        { severity: 'high', where: 'J1.1', problem: '假问题', mismatch: true },
      ],
    },
    { verdict: 'pass', effectiveVerdict: 'pass', validIssues: [], mismatchedIssues: [] }
  );

  assert.equal(reasons.length, 1);
  assert.ok(reasons[0].includes('真实问题'));
  assert.ok(!reasons.some((r) => r.includes('假问题')));
});

test('W3 自动返工：取消时立即停止，不再开新一轮', async () => {
  const outDir = makeTempOutDir();
  const ac = new AbortController();
  let pipelineCalls = 0;

  const llm = async ({ role }) => {
    if (role === 'planner') return JSON.stringify(makePlan(500));
    if (role === 'sourcer') return JSON.stringify({ plan: makePlan(500).plan, adjustments: [] });
    return JSON.stringify({
      verdict: 'fail',
      summary: '需要返工',
      issues: [{ severity: 'high', where: 'chg', problem: '问题', suggestion: '修' }],
    });
  };

  const res = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm,
    modules: makeFakeModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    runPipelineImpl: async () => {
      pipelineCalls += 1;
      return makePassingPipeline(pipelineCalls);
    },
    outDir,
    onProgress: (evt) => {
      if (evt.stage === 'review' && evt.status === 'failed') {
        ac.abort();
      }
    },
    signal: ac.signal,
    maxRework: 2,
  });

  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.rounds.length, 1);
  assert.equal(pipelineCalls, 1);
});

test('diffPlans 能准确识别模块、参数与连接变更', () => {
  const p1 = makePlan(1000).plan;
  const p2 = makePlan(500).plan;
  const diffs = diffPlans(p1, p2);
  assert.equal(diffs.length, 1);
  assert.ok(diffs[0].includes('修改参数：chg'));
});
