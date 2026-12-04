'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  runDesign,
  continueDesign,
  reviewUserFinding,
  renderAnnotatedNets,
} = require('../index');

function makeTempOutDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-w4-agents-'));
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
    getPinFunctionName: (lcsc, pin) => {
      if (lcsc === 'C165948' && pin === '1') return 'VBUS';
      if (lcsc === 'C165948' && pin === '2') return 'GND';
      if (lcsc === 'C16581' && pin === '4') return 'VCC';
      if (lcsc === 'C16581' && pin === '3') return 'GND';
      return null;
    },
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
          { ref: 'J1', lcsc: 'C165948', value: 'TYPE-C', group: 'usb' },
          { ref: 'U1', lcsc: 'C16581', value: 'TP4056', group: 'chg' },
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
      name: 'w4-continue-case',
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

function makePassingPipeline(tag = 'r1') {
  return {
    passed: true,
    project: { eprj3Path: `D:\\fake\\proj-${tag}.eprj3` },
    previews: {
      schematicPng: `D:\\fake\\${tag}\\previews\\schematic.png`,
      pcbPng: `D:\\fake\\${tag}\\previews\\pcb.png`,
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

test('W4 continueDesign：接续轮次编号、带 parentRunDir、报告返工记录标注来自上一次运行', async () => {
  const outDir = makeTempOutDir();
  const fakeModules = makeFakeModules();

  // 先跑一次 maxRework=0 且审查未通过的 runDesign
  const prevRes = await runDesign({
    requirement: '做一个 Type-C 锂电池充电板',
    llm: async ({ role }) => {
      if (role === 'planner') return JSON.stringify(makePlan(500));
      if (role === 'sourcer') return JSON.stringify({ plan: makePlan(500).plan, adjustments: [] });
      if (role === 'reviewerA') {
        return JSON.stringify({
          verdict: 'fail',
          summary: '充电电流偏大',
          issues: [
            {
              severity: 'high',
              where: 'chg.chargeCurrentMa',
              problem: '当前 500mA 对小电池偏大',
              suggestion: '改为 300mA',
            },
          ],
        });
      }
      return JSON.stringify({ verdict: 'pass', summary: '无问题', issues: [] });
    },
    driver: { close: async () => {} },
    modules: fakeModules,
    runPipelineImpl: async () => makePassingPipeline('r1'),
    outDir,
    maxRework: 0,
  });

  assert.equal(prevRes.ok, false);
  assert.equal(prevRes.rounds.length, 1);
  assert.equal(prevRes.rounds[0].round, 1);

  // 接着跑 2 轮，第 2 轮即通过
  const events = [];
  let plannerPromptSeen = '';
  const contRes = await continueDesign({
    prev: prevRes,
    extraRounds: 2,
    extraReasons: ['用户发现（复审属实）：建议同时把充电电流降到 250mA'],
    llm: async ({ role, prompt }) => {
      if (role === 'planner') {
        plannerPromptSeen = prompt;
        return JSON.stringify(makePlan(250));
      }
      if (role === 'sourcer') return JSON.stringify({ plan: makePlan(250).plan, adjustments: [] });
      return JSON.stringify({ verdict: 'pass', summary: '已修正', issues: [] });
    },
    driver: { close: async () => {} },
    modules: fakeModules,
    runPipelineImpl: async () => makePassingPipeline('r2'),
    outDir,
    onProgress: (e) => events.push(e),
  });

  assert.equal(contRes.ok, true);
  assert.equal(contRes.parentRunDir, prevRes.runDir);
  assert.equal(contRes.rounds.length, 2);
  assert.equal(contRes.rounds[0].round, 1);
  assert.equal(contRes.rounds[0].fromParent, true);
  assert.equal(contRes.rounds[1].round, 2);
  assert.equal(contRes.rounds[1].verdict, 'pass');
  assert.ok(plannerPromptSeen.includes('改为 300mA'));
  assert.ok(plannerPromptSeen.includes('降到 250mA'));

  // 报告返工记录包含之前的轮次并标注来自上一次运行
  const md = fs.readFileSync(contRes.reportPath, 'utf8');
  assert.ok(md.includes('父运行目录'));
  assert.ok(md.includes('第 1 轮（来自上一次运行·初稿）'));
  assert.ok(md.includes('第 2 轮（返工修订）'));

  // 事件包含 rework running -> done 且 round=2
  assert.ok(events.some((e) => e.stage === 'rework' && e.status === 'running' && e.data?.round === 2));
  assert.ok(events.some((e) => e.stage === 'rework' && e.status === 'done' && e.data?.round === 2));
});

test('W4 continueDesign：needs_human 时立即停止，不再继续跑后续轮次', async () => {
  const outDir = makeTempOutDir();
  const fakeModules = makeFakeModules();
  let plannerCalls = 0;

  const prevStub = {
    requirement: '做一个 Type-C 充电板',
    runDir: path.join(outDir, 'parent-run'),
    spec: makePlan(500).spec,
    plan: makePlan(500).plan,
    rounds: [
      {
        round: 1,
        plan: makePlan(500).plan,
        verdict: 'fail',
        reworkReasons: ['上一轮未通过'],
      },
    ],
  };

  const res = await continueDesign({
    prev: prevStub,
    extraRounds: 3,
    llm: async ({ role }) => {
      if (role === 'planner') {
        plannerCalls += 1;
        return JSON.stringify(makePlan(400));
      }
      if (role === 'sourcer') return JSON.stringify({ plan: makePlan(400).plan, adjustments: [] });
      if (role === 'reviewerA') {
        // 声称 J1.1 与 J1.2 短接（实际分别在 VBUS 与 GND），全不符 -> needs_human
        return JSON.stringify({
          verdict: 'fail',
          summary: '疑似短接',
          issues: [
            {
              severity: 'high',
              where: 'J1.1 / J1.2',
              problem: 'J1.1 与 J1.2 短接在一起',
              suggestion: '断开短接',
            },
          ],
        });
      }
      return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
    },
    driver: { close: async () => {} },
    modules: fakeModules,
    runPipelineImpl: async () => makePassingPipeline('r2'),
    outDir,
  });

  assert.equal(plannerCalls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.summary, '需人工确认');
  assert.equal(res.rounds.length, 2);
  assert.equal(res.rounds[1].verdict, 'needs_human');
});

test('W4 continueDesign：从 design-report.json 路径恢复并接续运行', async () => {
  const outDir = makeTempOutDir();
  const fakeModules = makeFakeModules();

  const prevRes = await runDesign({
    requirement: '做一个 Type-C 充电板',
    llm: async ({ role }) => {
      if (role === 'planner') return JSON.stringify(makePlan(500));
      if (role === 'sourcer') return JSON.stringify({ plan: makePlan(500).plan, adjustments: [] });
      return JSON.stringify({
        verdict: 'fail',
        summary: '需要调整',
        issues: [
          { severity: 'medium', where: 'chg', problem: '电流偏高', suggestion: '调小电流' },
        ],
      });
    },
    driver: { close: async () => {} },
    modules: fakeModules,
    runPipelineImpl: async () => makePassingPipeline('r1'),
    outDir,
    maxRework: 0,
  });

  assert.ok(fs.existsSync(prevRes.reportJsonPath));

  const contRes = await continueDesign({
    prev: prevRes.reportJsonPath,
    extraRounds: 1,
    llm: async ({ role }) => {
      if (role === 'planner') return JSON.stringify(makePlan(300));
      if (role === 'sourcer') return JSON.stringify({ plan: makePlan(300).plan, adjustments: [] });
      return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
    },
    driver: { close: async () => {} },
    modules: fakeModules,
    runPipelineImpl: async () => makePassingPipeline('r2'),
    outDir,
  });

  assert.equal(contRes.ok, true);
  assert.equal(contRes.parentRunDir, prevRes.runDir);
  assert.equal(contRes.rounds.length, 2);
  assert.equal(contRes.rounds[0].round, 1);
  assert.equal(contRes.rounds[1].round, 2);
});

test('W4 reviewUserFinding：valid / invalid / unsure 合成与 finding 进度事件', async () => {
  const fakeModules = makeFakeModules();
  const planObj = makePlan(500);
  const ir = fakeModules.expandPlan(planObj.plan).ir;
  const annotatedLines = renderAnnotatedNets(ir, fakeModules).split('\n');
  const gndLine = annotatedLines.find((l) => l.includes('**GND**'));
  assert.ok(gndLine);

  const prevObj = {
    requirement: '做一个 Type-C 充电板',
    spec: planObj.spec,
    plan: planObj.plan,
    ir,
    pipeline: makePassingPipeline('r1'),
  };

  // 1) 两位都判 valid -> valid，且 reasons 含用户原话要点
  const eventsValid = [];
  const resValid = await reviewUserFinding({
    prev: prevObj,
    finding: '充电电流 500mA 太大了，怕把小电池充坏',
    modules: fakeModules,
    onProgress: (e) => eventsValid.push(e),
    llm: async () =>
      JSON.stringify({
        verdict: 'valid',
        explanation: '核查方案参数确实设置为 500mA，对小容量电池偏大。',
        evidence: [gndLine],
        suggestion: '将 chargeCurrentMa 调整为 200mA',
      }),
  });
  assert.equal(resValid.verdict, 'valid');
  assert.ok(resValid.reasons.length >= 2);
  assert.ok(resValid.reasons[0].includes('500mA'));
  assert.equal(eventsValid[0].stage, 'finding');
  assert.equal(eventsValid[0].status, 'running');
  assert.equal(eventsValid[eventsValid.length - 1].stage, 'finding');
  assert.equal(eventsValid[eventsValid.length - 1].status, 'done');

  // 2) 两位都判 invalid -> invalid，reasons 为空
  const resInvalid = await reviewUserFinding({
    prev: prevObj,
    finding: '铺铜只是过孔，是不是没接地',
    modules: fakeModules,
    llm: async () =>
      JSON.stringify({
        verdict: 'invalid',
        explanation: '网表显示所有地引脚都在 GND 网络中，过孔用于上下层地平面互联，属于正常设计。',
        evidence: [gndLine],
      }),
  });
  assert.equal(resInvalid.verdict, 'invalid');
  assert.deepEqual(resInvalid.reasons, []);

  // 3) 一位 valid 一位 invalid -> unsure，reasons 非空
  const resUnsure = await reviewUserFinding({
    prev: prevObj,
    finding: '感觉输入端好像缺保护',
    modules: fakeModules,
    llm: async ({ role }) =>
      JSON.stringify({
        verdict: role === 'reviewerA' ? 'valid' : 'invalid',
        explanation: role === 'reviewerA' ? '建议增加保护器件' : '当前基础设计可正常工作',
        evidence: [gndLine],
      }),
  });
  assert.equal(resUnsure.verdict, 'unsure');
  assert.ok(resUnsure.reasons.length >= 2);
});

test('W4 reviewUserFinding：证据缺失降级为 unsure', async () => {
  const fakeModules = makeFakeModules();
  const planObj = makePlan(500);
  const ir = fakeModules.expandPlan(planObj.plan).ir;
  const prevObj = {
    requirement: '做一个 Type-C 充电板',
    spec: planObj.spec,
    plan: planObj.plan,
    ir,
    pipeline: makePassingPipeline('r1'),
  };

  const res = await reviewUserFinding({
    prev: prevObj,
    finding: '这根线是不是没接上',
    modules: fakeModules,
    llm: async () =>
      JSON.stringify({
        verdict: 'valid',
        explanation: '看起来可能没接上。',
        evidence: [],
      }),
  });

  assert.equal(res.verdict, 'unsure');
  assert.equal(res.reviews.a.verdict, 'unsure');
  assert.equal(res.reviews.b.verdict, 'unsure');
  assert.ok(res.reviews.a.explanation.includes('未引用有效的带引脚功能注释网表原行'));
});

test('W4 reviewUserFinding：声称的连接关系按 IR 自动核对并写入 explanation', async () => {
  const fakeModules = makeFakeModules();
  const planObj = makePlan(500);
  const ir = fakeModules.expandPlan(planObj.plan).ir;
  const annotatedLines = renderAnnotatedNets(ir, fakeModules).split('\n');
  const vbusLine = annotatedLines.find((l) => l.includes('**VBUS**'));

  const prevObj = {
    requirement: '做一个 Type-C 充电板',
    spec: planObj.spec,
    plan: planObj.plan,
    ir,
    pipeline: makePassingPipeline('r1'),
  };

  // 审查员 A 声称 J1.1 与 U1.4 断开（但 IR 中二者同在 VBUS 网）
  const res = await reviewUserFinding({
    prev: prevObj,
    finding: 'USB 供电好像没接到充电芯片',
    modules: fakeModules,
    llm: async ({ role }) => {
      if (role === 'reviewerA') {
        return JSON.stringify({
          verdict: 'valid',
          explanation: '经查 J1.1 与 U1.4 断开，未连接在一起。',
          evidence: [vbusLine],
        });
      }
      return JSON.stringify({
        verdict: 'invalid',
        explanation: 'J1.1 和 U1.4 都在 VBUS 网上，连接正常。',
        evidence: [vbusLine],
      });
    },
  });

  assert.equal(res.reviews.a.verdict, 'unsure');
  assert.equal(res.reviews.a.irMismatch, true);
  assert.ok(res.reviews.a.explanation.includes('IR 自动核对'));
  assert.ok(res.reviews.a.explanation.includes('实际同在网络 VBUS'));
  assert.equal(res.verdict, 'unsure');
});
