'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  runDesign,
  computeDisagreements,
  verifyReviewIssuesAgainstIr,
  renderDesignReportMarkdown,
  DEFAULT_OUT_DIR,
  DEFAULT_MODEL_LABEL,
  extractJson,
  validateSchema,
  PLANNER_SCHEMA,
  REVIEWER_SCHEMA,
} = require('../index');

function createFakeModules() {
  const catalog = [
    {
      id: 'usb_c_power_in',
      title: 'USB-C 5V 供电输入',
      desc: 'Type-C 5V 输入含 CC 5.1k 下拉',
      params: {},
      ports: [
        { name: 'VBUS', kind: 'power_out', voltage: 5 },
        { name: 'GND', kind: 'ground' },
      ],
    },
    {
      id: 'lipo_charger',
      title: '锂电池充电管理',
      desc: 'TP4056 单节锂电池充电',
      params: { chargeCurrentMa: { type: 'number', default: 500, desc: '充电电流(mA)' } },
      ports: [
        { name: 'VIN', kind: 'power_in', voltage: 5 },
        { name: 'GND', kind: 'ground' },
        { name: 'VBAT', kind: 'power_out', voltage: 3.7 },
      ],
    },
  ];

  return {
    listModules: () => catalog,
    validatePlan: (plan) => {
      const errors = [];
      const known = new Set(catalog.map((m) => m.id));
      for (const m of plan.modules || []) {
        if (!known.has(m.id)) errors.push(`未知模块: ${m.id}`);
      }
      return { ok: errors.length === 0, errors };
    },
    expandPlan: (plan) => ({
      ok: true,
      errors: [],
      ir: {
        name: plan.name,
        board: plan.board,
        components: [
          { ref: 'J1', lcsc: 'C165948', group: 'usb' },
          { ref: 'U1', lcsc: 'C16581', group: 'chg' },
        ],
        nets: [
          { name: 'VBUS', pins: ['J1.A4', 'U1.4'] },
          { name: 'GND', pins: ['J1.A1', 'U1.3'] },
        ],
        noConnect: [],
      },
    }),
  };
}

function createFakePipeline(passed = true) {
  return async ({ ir, outDir }) => {
    fs.mkdirSync(outDir, { recursive: true });
    return {
      irName: ir.name,
      runDir: outDir,
      passed,
      failedStep: passed ? null : 'PCB 布局、自动布线与 DRC',
      error: passed ? null : '自动布线未完成',
      acceptance: [
        { item: '工程仅含 1 个原理图', status: '通过', evidence: 'schematicCount=1' },
        { item: '原理图 DRC', status: '通过', evidence: 'errors=0, warnings=0' },
        { item: '网表等价', status: '通过', evidence: 'equal=true' },
        { item: '料号检查', status: '通过', evidence: '2 种料号全部存在' },
        { item: 'PCB DRC', status: passed ? '通过' : '失败', evidence: passed ? 'violations=0' : 'violations=2' },
        { item: '导出文件齐全且非空', status: passed ? '通过' : '未执行', evidence: passed ? 'Gerber/BOM/PnP OK' : '前置失败' },
      ],
      steps: [{ name: '原理图编译与 DRC', status: '通过', durationMs: 100, summary: 'ok' }],
      totalDurationMs: 250,
    };
  };
}

test('extractJson 支持代码块、前后说明文字与尾逗号，validateSchema 校验准确', () => {
  const raw = `好的，以下是方案：
\`\`\`json
{
  "verdict": "pass",
  "summary": "全部通过",
  "issues": [
    { "severity": "low", "where": "usb.VBUS", "problem": "建议加测试点", "suggestion": "增加 TP1", },
  ],
}
\`\`\`
请查收。`;
  const extracted = extractJson(raw);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.data.verdict, 'pass');
  assert.equal(extracted.data.issues.length, 1);

  const valid = validateSchema(extracted.data, REVIEWER_SCHEMA);
  assert.equal(valid.ok, true);

  const invalid = validateSchema({ verdict: 'maybe', issues: [] }, REVIEWER_SCHEMA);
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes('verdict')));

  const badPlanner = validateSchema({ spec: { summary: 'x' }, plan: { name: 'a', board: { widthMm: 50, heightMm: 40 }, modules: [], connections: [] } }, PLANNER_SCHEMA);
  assert.equal(badPlanner.ok, false);
});

test('runDesign 跑通全流程：含一次格式错误重试、order skipped、双审一致通过与报告落盘', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-agents-test-'));
  const events = [];
  let plannerAttempts = 0;

  const fakeLlm = async ({ role }) => {
    if (role === 'planner') {
      plannerAttempts += 1;
      if (plannerAttempts === 1) {
        return '不好意思，我忘了输出 JSON';
      }
      return JSON.stringify({
        spec: { summary: 'USB-C 锂电充电小板', power: 'USB-C 5V', features: ['充电'] },
        plan: {
          name: 'usb-charger',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'chg', id: 'lipo_charger', params: { chargeCurrentMa: 500 } },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'chg.VIN' },
            { from: 'usb.GND', to: 'chg.GND' },
          ],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'usb-charger',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'chg', id: 'lipo_charger', params: { chargeCurrentMa: 300 } },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'chg.VIN' },
            { from: 'usb.GND', to: 'chg.GND' },
          ],
        },
        adjustments: [
          { inst: 'chg', param: 'chargeCurrentMa', from: 500, to: 300, reason: '适配小容量电池' },
        ],
      });
    }
    if (role === 'reviewerA' || role === 'reviewerB') {
      return JSON.stringify({
        verdict: 'pass',
        summary: `${role} 审查通过`,
        issues: [],
      });
    }
    throw new Error(`未知角色: ${role}`);
  };

  const result = await runDesign({
    requirement: '做一个 Type-C 锂电池充电小板',
    llm: fakeLlm,
    roles: {
      planner: { agent: 'vendor-a', model: 'model-1' },
      sourcer: { agent: 'vendor-a', model: 'model-1' },
      reviewerA: { agent: 'vendor-a', model: 'model-1' },
      reviewerB: { agent: 'vendor-b', model: 'model-2' },
    },
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    modules: createFakeModules(),
    runPipelineImpl: createFakePipeline(true),
    outDir: tmpOut,
    onProgress: (evt) => events.push(evt),
  });

  assert.equal(result.ok, true);
  assert.equal(result.summary, '通过');
  assert.equal(plannerAttempts, 2, 'planner 应因首次格式错误触发一次重试');
  assert.equal(result.reviews.disagreements.length, 0);
  assert.ok(fs.existsSync(result.reportPath));
  assert.ok(fs.existsSync(result.reportJsonPath));

  const md = fs.readFileSync(result.reportPath, 'utf8');
  assert.match(md, /USB-C 锂电充电小板/);
  assert.match(md, /模型调用记录/);
  assert.match(md, /W1 确定性流水线验收表/);
  assert.match(md, /双审查员交叉审查/);

  // 校验关键事件
  assert.ok(events.some((e) => e.stage === 'order' && e.status === 'skipped'));
  assert.ok(events.some((e) => e.stage === 'review' && e.status === 'done'));
  assert.ok(events.some((e) => e.stage === 'export' && e.status === 'done'));

  fs.rmSync(tmpOut, { recursive: true, force: true });
});


test('computeDisagreements 识别结论不一致与不重合问题，且任一 fail 时总结果标“审查未通过”', async () => {
  const revA = {
    verdict: 'pass',
    issues: [{ severity: 'low', where: 'usb.VBUS', problem: '缺少滤波电容', suggestion: '加 10uF' }],
  };
  const revB = {
    verdict: 'fail',
    issues: [
      { severity: 'low', where: 'usb.VBUS', problem: '缺少滤波电容', suggestion: '加 10uF' },
      { severity: 'high', where: 'chg.VBAT', problem: '缺少电池保护电路', suggestion: '增加 DW01' },
    ],
  };

  const dis = computeDisagreements(revA, revB);
  assert.equal(dis.length, 2);
  assert.equal(dis[0].type, 'verdict_mismatch');
  assert.equal(dis[1].type, 'only_in_b');
  assert.equal(dis[1].issue.where, 'chg.VBAT');

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-agents-dis-'));
  const fakeLlm = async ({ role }) => {
    if (role === 'planner') {
      return JSON.stringify({
        spec: { summary: '测试' },
        plan: {
          name: 'test-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [{ inst: 'usb', id: 'usb_c_power_in', params: {} }],
          connections: [],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'test-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [{ inst: 'usb', id: 'usb_c_power_in', params: {} }],
          connections: [],
        },
      });
    }
    if (role === 'reviewerA') return JSON.stringify(revA);
    if (role === 'reviewerB') return JSON.stringify(revB);
    throw new Error(role);
  };

  const res = await runDesign({
    requirement: '测试分歧',
    llm: fakeLlm,
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    modules: createFakeModules(),
    runPipelineImpl: createFakePipeline(true),
    outDir: tmpOut,
    maxRework: 0,
  });

  assert.equal(res.ok, false);
  assert.equal(res.summary, '审查未通过');
  assert.equal(res.reviews.disagreements.length, 2);

  fs.rmSync(tmpOut, { recursive: true, force: true });
});


test('signal 取消时尽快停止并关闭本次打开的 EDA 会话', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-agents-abort-'));
  const controller = new AbortController();
  const closedSessions = [];

  const fakeDriver = {
    open: async () => ({ sessionId: 'sess-abort-1' }),
    close: async (sid) => {
      closedSessions.push(sid);
    },
  };

  const fakeLlm = async ({ role }) => {
    if (role === 'planner') {
      return JSON.stringify({
        spec: { summary: '测试取消' },
        plan: {
          name: 'abort-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [{ inst: 'usb', id: 'usb_c_power_in', params: {} }],
          connections: [],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'abort-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [{ inst: 'usb', id: 'usb_c_power_in', params: {} }],
          connections: [],
        },
      });
    }
    return JSON.stringify({ verdict: 'pass', issues: [] });
  };

  const fakePipelineWithOpen = async ({ driver }) => {
    await driver.open();
    controller.abort();
    return createFakePipeline(true)({ ir: { name: 'abort-board' }, outDir: path.join(tmpOut, 'p') });
  };

  const events = [];
  const res = await runDesign({
    requirement: '测试取消',
    llm: fakeLlm,
    driver: fakeDriver,
    modules: createFakeModules(),
    runPipelineImpl: fakePipelineWithOpen,
    outDir: tmpOut,
    onProgress: (evt) => events.push(evt),
    signal: controller.signal,
  });

  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.summary, '已取消');
  assert.ok(res.reportPath && fs.existsSync(res.reportPath), '取消时返回值应带 reportPath 且报告已落盘');
  assert.ok(closedSessions.includes('sess-abort-1'), '取消时应自动关闭本次打开的 EDA 会话');

  // 正在进行的 schematic 阶段应发 failed('已取消')，其后未开始阶段应发 skipped
  assert.ok(
    events.some((e) => e.stage === 'schematic' && e.status === 'failed' && e.message === '已取消'),
    '取消时当前阶段应发 failed/已取消'
  );
  for (const st of ['pcb', 'drc', 'export', 'order', 'review']) {
    assert.ok(
      events.some((e) => e.stage === st && e.status === 'skipped'),
      `取消时未开始阶段 ${st} 应发 skipped`
    );
  }

  fs.rmSync(tmpOut, { recursive: true, force: true });
});

test('verifyReviewIssuesAgainstIr：型号文字不触发、仅核对真实位号同网/断开声称、全不符改 needs_human', async () => {
  const ir = {
    name: 't1-check',
    board: { widthMm: 50, heightMm: 40, layers: 2 },
    components: [
      { ref: 'SW1', lcsc: 'C128955', value: 'K3-1296S-E1' },
      { ref: 'U2', lcsc: 'C90760', value: 'LMC555' },
      { ref: 'R6', lcsc: 'C25803', value: '100k' },
      { ref: 'R8', lcsc: 'C25804', value: '10k' },
      { ref: 'C5', lcsc: 'C14663', value: '100nF' },
      { ref: 'Q1', lcsc: 'C2146', value: 'S8050' },
      { ref: 'J2', lcsc: 'C131337', value: 'PH2.0-2P' },
    ],
    nets: [
      { name: 'VBAT_SW', pins: ['SW1.1', 'U2.8', 'U2.4', 'R6.1', 'C5.1', 'Q1.3'] },
      { name: 'osc_OUT', pins: ['U2.3', 'R8.1'] },
      { name: 'VBAT', pins: ['J2.1', 'SW1.2'] },
    ],
    noConnect: ['SW1.3'],
  };

  // 1. PH2.0、TP4056 等型号文字不得触发与 IR 不符，真实风险必须保留计入结论
  const reviewWithModelNames = {
    verdict: 'pass',
    summary: '存在锂电池保护缺失风险',
    issues: [
      {
        severity: 'medium',
        where: 'VBAT (J2.1 PH2.0-2P BAT(+))',
        problem: 'PH2.0 电池接口无反接保护，TP4056 也无过放保护',
        suggestion: '增加防反接与保护电路',
      },
      {
        severity: 'medium',
        where: 'U9.1',
        problem: 'U9.1 未接去耦电容',
        suggestion: '在 U9.1 增加 100nF 电容',
      },
    ],
  };
  const checkedModels = verifyReviewIssuesAgainstIr(reviewWithModelNames, ir);
  assert.equal(checkedModels.mismatchedIssues.length, 0, 'PH2.0/TP4056 与不存在位号均不得被自动降级为不符');
  assert.equal(checkedModels.validIssues.length, 2);
  assert.equal(checkedModels.validIssues[0].note, undefined, 'PH2.0 不应触发未知位号附注');
  assert.match(checkedModels.validIssues[1].note, /引用位号未在 IR 中找到/);

  // 2. 真实位号跨网误报短接 & 同网误报断开 -> 标 mismatch: true；全部 fail 依据被标不符时改为 needs_human
  const falsePositiveReview = {
    verdict: 'fail',
    summary: '存在严重短接与断开',
    issues: [
      {
        severity: 'high',
        where: 'VBAT_SW',
        problem: 'OUT 网络把 U2.3 输出与 R6.1、C5.1、Q1.3 短接导致振荡器被钳位',
        suggestion: '断开 U2.3 与电源轨连接',
      },
      {
        severity: 'high',
        where: 'VBAT_SW',
        problem: 'SW1.1 与 U2.8 断开未连接',
        suggestion: '连接 SW1.1 与 U2.8',
      },
    ],
  };

  const checked = verifyReviewIssuesAgainstIr(falsePositiveReview, ir);
  assert.equal(checked.validIssues.length, 0);
  assert.equal(checked.mismatchedIssues.length, 2);
  assert.equal(checked.mismatchedIssues[0].mismatch, true);
  assert.equal(checked.mismatchedIssues[0].tag, '与 IR 不符（自动核对）');
  assert.match(checked.mismatchedIssues[0].mismatchReason, /分布在不同网络/);
  assert.equal(checked.mismatchedIssues[1].mismatch, true);
  assert.match(checked.mismatchedIssues[1].mismatchReason, /实际同在网络 VBAT_SW/);
  assert.equal(checked.effectiveVerdict, 'needs_human', '全部 fail 依据被标不符时应改为 needs_human，绝不能改为 pass');

  // 报告应体现需人工确认
  const md = renderDesignReportMarkdown({
    startedAt: '2026-12-04T00:00:00.000Z',
    totalDurationMs: 100,
    summary: '需人工确认',
    requirement: '测试',
    plan: { name: 't1-check', board: ir.board, modules: [], connections: [] },
    calls: [],
    pipeline: null,
    reviews: { a: { verdict: 'pass', summary: 'ok', issues: [] }, b: checked, disagreements: [] },
  });
  assert.match(md, /需人工确认（needs_human/);
  assert.match(md, /与 IR 不符（自动核对）/);
  assert.match(md, /U2\.3 输出与 R6\.1/);

  // 3. 端到端 runDesign：审查员 B 全部 fail 依据被标不符时，总结论不是“通过”，而是“需人工确认”
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-agents-human-'));
  const events = [];
  const fakeLlm = async ({ role }) => {
    if (role === 'planner') {
      return JSON.stringify({
        spec: { summary: '测试人工确认' },
        plan: {
          name: 'human-check',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'chg', id: 'lipo_charger', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'chg.VIN' },
            { from: 'usb.GND', to: 'chg.GND' },
          ],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'human-check',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'chg', id: 'lipo_charger', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'chg.VIN' },
            { from: 'usb.GND', to: 'chg.GND' },
          ],
        },
      });
    }
    if (role === 'reviewerA') {
      return JSON.stringify({ verdict: 'pass', summary: 'A 通过', issues: [] });
    }
    if (role === 'reviewerB') {
      return JSON.stringify({
        verdict: 'fail',
        summary: 'B 误报短接',
        issues: [
          {
            severity: 'high',
            where: 'VBUS',
            problem: 'J1.A4 与 U1.3 短接了',
            suggestion: '断开短接',
          },
        ],
      });
    }
    throw new Error(role);
  };

  const res = await runDesign({
    requirement: '测试人工确认',
    llm: fakeLlm,
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    modules: createFakeModules(),
    runPipelineImpl: createFakePipeline(true),
    outDir: tmpOut,
    onProgress: (evt) => events.push(evt),
  });

  assert.equal(res.ok, false, '存在 needs_human 时总结论不能是通过');
  assert.equal(res.summary, '需人工确认');
  assert.equal(res.reviews.b.effectiveVerdict, 'needs_human');
  assert.ok(events.some((e) => e.stage === 'review' && e.status === 'failed' && e.message.includes('需人工确认')));

  fs.rmSync(tmpOut, { recursive: true, force: true });
});

test('runDesign 支持 llm 返回 { text, model } 与默认模型标签，且 DEFAULT_OUT_DIR 指向仓库 runs 目录', async () => {
  const expectedRepoRuns = path.resolve(__dirname, '..', '..', '..', 'runs');
  assert.equal(DEFAULT_OUT_DIR, expectedRepoRuns);
  assert.equal(DEFAULT_MODEL_LABEL, '(执行者默认)');

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-agents-model-'));
  const fakeLlm = async ({ role }) => {
    if (role === 'planner') {
      return {
        text: JSON.stringify({
          spec: { summary: '模型记录测试' },
          plan: {
            name: 'model-test',
            board: { widthMm: 40, heightMm: 30, layers: 2 },
            modules: [{ inst: 'usb', id: 'usb_c_power_in', params: {} }],
            connections: [],
          },
        }),
        model: 'actual-planner-model',
      };
    }
    if (role === 'sourcer') {
      // 返回纯字符串且 roles 未指定 model，应记为 (执行者默认)
      return JSON.stringify({
        plan: {
          name: 'model-test',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [{ inst: 'usb', id: 'usb_c_power_in', params: {} }],
          connections: [],
        },
        adjustments: [],
      });
    }
    return {
      text: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }),
      model: `${role}-real-model`,
    };
  };

  const res = await runDesign({
    requirement: '测试模型记录',
    llm: fakeLlm,
    roles: {},
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    modules: createFakeModules(),
    runPipelineImpl: createFakePipeline(true),
    outDir: tmpOut,
  });

  assert.equal(res.ok, true);
  const plannerCall = res.calls.find((c) => c.role === 'planner');
  const sourcerCall = res.calls.find((c) => c.role === 'sourcer');
  const revACall = res.calls.find((c) => c.role === 'reviewerA');
  assert.equal(plannerCall.model, 'actual-planner-model');
  assert.equal(sourcerCall.model, '(执行者默认)');
  assert.equal(revACall.model, 'reviewerA-real-model');

  const md = fs.readFileSync(res.reportPath, 'utf8');
  assert.match(md, /actual-planner-model/);
  assert.match(md, /\(执行者默认\)/);

  fs.rmSync(tmpOut, { recursive: true, force: true });
});
