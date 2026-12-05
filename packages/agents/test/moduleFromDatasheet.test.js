'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createModuleFromDatasheet,
  buildTestPlanForDraft,
  approveModuleDraft,
  rejectModuleDraft,
  listModuleDrafts,
  listUserModules,
  removeUserModule,
} = require('..');

function makeTempOutDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-mod-test-'));
}

const SAMPLE_PART = {
  lcsc: 'C14289',
  name: 'MP1584EN-LF-Z',
  manufacturer: 'MPS',
  datasheetUrl: 'https://example.com/MP1584.pdf',
  package: 'SOIC-8',
  partClass: 'Extended',
  description: '3A 1.5MHz 28V Step-Down Converter',
};

const SAMPLE_PIN_TRUTH = {
  pins: [
    { number: '1', name: 'SW', type: 'power' },
    { number: '2', name: 'EN', type: 'input' },
    { number: '3', name: 'COMP', type: 'output' },
    { number: '4', name: 'FB', type: 'input' },
    { number: '5', name: 'GND', type: 'power' },
    { number: '6', name: 'FREQ', type: 'input' },
    { number: '7', name: 'VIN', type: 'power' },
    { number: '8', name: 'BST', type: 'passive' },
  ],
};

const VALID_DRAFT = {
  format: 'lceda-agent/module@1',
  id: 'buck_mp1584',
  title: 'MP1584 降压稳压模块',
  desc: '输入 4.5~28V、输出可调降压模块',
  status: 'draft',
  source: {
    lcsc: 'C14289',
    datasheetUrl: 'https://example.com/MP1584.pdf',
    refs: [
      { claim: '引脚定义见第 3 页', page: 3 },
      { claim: '典型应用电路见第 9 页', page: 9 },
    ],
  },
  params: {
    vout: { type: 'number', default: 3.3, desc: '输出电压 V', min: 0.8, max: 20 },
  },
  components: [
    { role: 'main', lcsc: 'C14289', refPrefix: 'U', desc: 'MP1584 芯片' },
    { role: 'cin', kind: 'capacitor', value: '22uF', package: '0805', refPrefix: 'C', desc: '输入电容' },
  ],
  calc: {
    rTop: '10000 * (vout / 0.8 - 1)',
  },
  nets: [{ name: 'SW', pins: ['main.SW'] }],
  ports: [
    { name: 'VIN', kind: 'power_in', voltageMin: 4.5, voltageMax: 28, currentMa: 3000, pins: ['main.VIN', 'cin.1'] },
    { name: 'VOUT', kind: 'power_out', voltageMin: 0.8, voltageMax: 20, currentMa: 3000, pins: ['main.FB'] },
    { name: 'GND', kind: 'ground', pins: ['main.GND', 'cin.2'] },
  ],
  noConnect: ['main.COMP', 'main.EN', 'main.FREQ', 'main.BST'],
  pinNames: {
    C14289: { 1: 'SW', 2: 'EN', 3: 'COMP', 4: 'FB', 5: 'GND', 6: 'FREQ', 7: 'VIN', 8: 'BST' },
  },
  sim: { model: 'unsupported' },
};

function makeFakeDeps({
  validateModuleJson,
  expandPlan,
  runPipeline,
  saveDraft,
  datasheetOverrides = {},
} = {}) {
  const savedDrafts = [];
  const fakeModules = {
    validateModuleJson:
      validateModuleJson ||
      ((json, { pinTruth }) => {
        const validPinSet = new Set();
        for (const p of pinTruth?.pins || []) {
          validPinSet.add(String(p.number));
          validPinSet.add(String(p.name));
        }
        const errors = [];
        for (const net of json.nets || []) {
          for (const pinRef of net.pins || []) {
            if (pinRef.startsWith('main.')) {
              const pn = pinRef.slice(5);
              if (!validPinSet.has(pn)) {
                errors.push(`引用了不存在的引脚: ${pinRef}`);
              }
            }
          }
        }
        return { ok: errors.length === 0, errors, warnings: [] };
      }),
    expandPlan:
      expandPlan ||
      (() => ({
        ok: true,
        ir: {
          name: '试画_buck_mp1584',
          board: { widthMm: 50, heightMm: 40, layers: 2 },
          components: [
            { ref: 'U1', lcsc: 'C14289', value: 'MP1584' },
            { ref: 'C1', lcsc: 'C45783', value: '22uF' },
          ],
          nets: [
            { name: 'VBUS', pins: ['U1.7', 'C1.1'] },
            { name: 'GND', pins: ['U1.5', 'C1.2'] },
          ],
          noConnect: [],
        },
        errors: [],
        warnings: [],
      })),
    saveDraft:
      saveDraft ||
      ((draft, opts) => {
        savedDrafts.push({ draft, opts });
        return path.join('modules-user', 'drafts', `${draft.id}.json`);
      }),
    getPinFunctionName: () => null,
    listModules: () => [],
  };

  const fakeDatasheet = {
    getPartInfo: async () => SAMPLE_PART,
    fetchDatasheet: async () => ({ ok: true, path: '/tmp/C14289.pdf', bytes: 102400 }),
    extractPdfText: async () => ({
      ok: true,
      pages: [
        {
          page: 1,
          text: 'MP1584 3A 28V Step-Down Converter Absolute Maximum Ratings. Wide 4.5V to 28V Operating Input Range. '.repeat(4),
        },
        {
          page: 3,
          text: 'Pin Description: 1 SW, 2 EN, 3 COMP, 4 FB, 5 GND, 6 FREQ, 7 VIN, 8 BST. Thermal Shutdown and Current Limit Protection. '.repeat(3),
        },
        {
          page: 9,
          text: 'Typical Application: VOUT = 0.8 * (1 + R1/R2). Recommended Operating Conditions and Inductor Selection Guidelines. '.repeat(3),
        },
      ],
      warnings: [],
    }),
    findRelevantPages: (pages) => pages,
    getPinTruth: async () => SAMPLE_PIN_TRUTH,
    ...datasheetOverrides,
  };

  const fakeRunPipeline =
    runPipeline ||
    (async () => ({
      ok: true,
      passed: true,
      acceptance: [
        { item: '原理图编译', status: '通过', evidence: '无错误' },
        { item: '网表等价', status: '通过', evidence: '完全一致' },
        { item: 'PCB DRC', status: '通过', evidence: '0 违规' },
      ],
      steps: [],
    }));

  return {
    deps: { modules: fakeModules, datasheet: fakeDatasheet, runPipeline: fakeRunPipeline },
    savedDrafts,
  };
}

test('createModuleFromDatasheet: 完整成功流程返回 ready 并落盘草稿与中文报告', async () => {
  const outDir = makeTempOutDir();
  const events = [];
  const { deps, savedDrafts } = makeFakeDeps();

  const llm = async ({ role }) => {
    if (role === 'reader') {
      return { text: JSON.stringify(VALID_DRAFT), model: 'mock-reader' };
    }
    return {
      text: JSON.stringify({
        verdict: 'pass',
        summary: '引脚定义与第 3 页一致，试画验收全部通过',
        issues: [],
      }),
      model: `mock-${role}`,
    };
  };

  const res = await createModuleFromDatasheet({
    query: 'C14289',
    llm,
    roles: { reader: { model: 'reader-m' }, reviewerA: { model: 'rev-a' }, reviewerB: { model: 'rev-b' } },
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    onProgress: (ev) => events.push(ev),
    outDir,
    deps,
  });

  assert.equal(res.ok, true);
  assert.equal(res.verdict, 'ready');
  assert.equal(res.cancelled, false);
  assert.equal(res.draft.id, 'buck_mp1584');
  assert.equal(savedDrafts.length, 1);
  assert.ok(res.reportPath && fs.existsSync(res.reportPath));
  const reportText = fs.readFileSync(res.reportPath, 'utf8');
  assert.match(reportText, /芯片信息/);
  assert.match(reportText, /引脚真值表/);
  assert.match(reportText, /试画验收/);
  assert.match(reportText, /双审查员审查/);

  const stages = events.map((e) => `${e.stage}:${e.status}`);
  assert.ok(stages.includes('part:done'));
  assert.ok(stages.includes('datasheet:done'));
  assert.ok(stages.includes('pins:done'));
  assert.ok(stages.includes('extract:done'));
  assert.ok(stages.includes('validate:done'));
  assert.ok(stages.includes('build:done'));
  assert.ok(stages.includes('review:done'));
});

test('createModuleFromDatasheet: 草稿引用不存在引脚时带错误重试后成功', async () => {
  const outDir = makeTempOutDir();
  const { deps } = makeFakeDeps();
  let readerCalls = 0;
  const promptsSeen = [];

  const llm = async ({ role, prompt }) => {
    if (role === 'reader') {
      readerCalls += 1;
      promptsSeen.push(prompt);
      if (readerCalls === 1) {
        const badDraft = {
          ...VALID_DRAFT,
          nets: [{ name: 'BAD', pins: ['main.NON_EXISTENT_PIN'] }],
        };
        return JSON.stringify(badDraft);
      }
      return JSON.stringify(VALID_DRAFT);
    }
    return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
  };

  const res = await createModuleFromDatasheet({
    query: 'C14289',
    llm,
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    outDir,
    deps,
  });

  assert.equal(readerCalls, 2);
  assert.match(promptsSeen[1], /NON_EXISTENT_PIN/);
  assert.equal(res.verdict, 'ready');
  assert.equal(res.ok, true);
});

test('createModuleFromDatasheet: 试画失败时返回 needs_fix 并附问题清单', async () => {
  const outDir = makeTempOutDir();
  const { deps } = makeFakeDeps({
    runPipeline: async () => ({
      ok: false,
      passed: false,
      failedStep: 'drc',
      error: 'PCB DRC 存在 2 处间距违规',
      acceptance: [{ item: 'PCB DRC', status: '失败', evidence: '2 处间距违规' }],
    }),
  });

  const llm = async ({ role }) => {
    if (role === 'reader') return JSON.stringify(VALID_DRAFT);
    return JSON.stringify({ verdict: 'pass', summary: '草稿本身无误', issues: [] });
  };

  const res = await createModuleFromDatasheet({
    query: 'C14289',
    llm,
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    outDir,
    deps,
  });

  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'needs_fix');
  assert.ok(res.fixIssues.some((i) => i.source === 'build'));
});

test('createModuleFromDatasheet: 审查存在 high 问题时返回 needs_fix', async () => {
  const outDir = makeTempOutDir();
  const { deps } = makeFakeDeps();

  const llm = async ({ role }) => {
    if (role === 'reader') return JSON.stringify(VALID_DRAFT);
    if (role === 'reviewerA') {
      return JSON.stringify({
        verdict: 'fail',
        summary: '反馈分压公式错误',
        issues: [
          {
            severity: 'high',
            where: 'main.FB',
            problem: '见手册第 9 页：FB 基准应为 0.8V，外围缺少反馈分压电阻',
            suggestion: '补齐 rfb_top 与 rfb_bot 电阻',
          },
        ],
      });
    }
    return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
  };

  const res = await createModuleFromDatasheet({
    query: 'C14289',
    llm,
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    outDir,
    deps,
  });

  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'needs_fix');
  assert.ok(res.reviews.disagreements.length >= 1);
  assert.ok(res.fixIssues.some((i) => i.source === 'reviewerA' && i.severity === 'high'));
});

test('createModuleFromDatasheet: 支持 AbortSignal 取消', async () => {
  const outDir = makeTempOutDir();
  const controller = new AbortController();
  const { deps } = makeFakeDeps({
    datasheetOverrides: {
      getPinTruth: async () => {
        controller.abort();
        return SAMPLE_PIN_TRUTH;
      },
    },
  });

  const res = await createModuleFromDatasheet({
    query: 'C14289',
    llm: async () => JSON.stringify(VALID_DRAFT),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    signal: controller.signal,
    outDir,
    deps,
  });

  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.verdict, 'failed');
});

test('buildTestPlanForDraft: 按供电电压自动选择 usb_c / ldo_3v3 / 动态排针并引出其他端口', () => {
  // 1) 5V 供电
  const p5 = buildTestPlanForDraft(VALID_DRAFT);
  assert.ok(p5.plan.modules.some((m) => m.id === 'usb_c_power_in'));
  assert.ok(p5.plan.modules.some((m) => m.id === '__test_io_header__'));

  // 2) 3.3V 供电
  const draft3v3 = {
    ...VALID_DRAFT,
    id: 'sensor_demo',
    ports: [
      { name: 'VDD', kind: 'power_in', voltage: 3.3, currentMa: 50, pins: ['main.VIN'] },
      { name: 'GND', kind: 'ground', pins: ['main.GND'] },
      { name: 'SDA', kind: 'i2c_sda', pins: ['main.FB'] },
    ],
  };
  const p3 = buildTestPlanForDraft(draft3v3);
  assert.ok(p3.plan.modules.some((m) => m.id === 'usb_c_power_in'));
  assert.ok(p3.plan.modules.some((m) => m.id === 'ldo_3v3'));
  assert.ok(p3.plan.modules.some((m) => m.id === '__test_io_header__'));

  // 3) 24V 其他电压 -> 动态排针输入模块
  const draft24v = {
    ...VALID_DRAFT,
    id: 'hv_demo',
    ports: [
      { name: 'VIN', kind: 'power_in', voltageMin: 18, voltageMax: 36, currentMa: 500, pins: ['main.VIN'] },
      { name: 'GND', kind: 'ground', pins: ['main.GND'] },
    ],
  };
  const p24 = buildTestPlanForDraft(draft24v);
  assert.ok(p24.plan.modules.some((m) => m.id === '__test_pwr_header__'));
  assert.ok(p24.extraModules.some((m) => m.id === '__test_pwr_header__'));
});

test('草稿与用户模块管理导出正确转调 packages/modules', () => {
  const calls = [];
  const fakeMods = {
    approveModuleDraft: (id) => {
      calls.push(['approve', id]);
      return { ok: true, id };
    },
    rejectModuleDraft: (id, reason) => {
      calls.push(['reject', id, reason]);
      return { ok: true, id, reason };
    },
    listModuleDrafts: () => {
      calls.push(['listDrafts']);
      return [{ id: 'buck_mp1584', status: 'draft' }];
    },
    listUserModules: () => {
      calls.push(['listUser']);
      return [{ id: 'buck_mp1584', status: 'approved' }];
    },
    removeUserModule: (id) => {
      calls.push(['remove', id]);
      return { ok: true, id };
    },
  };

  assert.deepEqual(approveModuleDraft('buck_mp1584', { modules: fakeMods }), { ok: true, id: 'buck_mp1584' });
  assert.deepEqual(rejectModuleDraft('buck_mp1584', '引脚有误', { modules: fakeMods }), {
    ok: true,
    id: 'buck_mp1584',
    reason: '引脚有误',
  });
  assert.equal(listModuleDrafts({ modules: fakeMods }).length, 1);
  assert.equal(listUserModules({ modules: fakeMods }).length, 1);
  assert.deepEqual(removeUserModule('buck_mp1584', { modules: fakeMods }), { ok: true, id: 'buck_mp1584' });
  assert.equal(calls.length, 5);
});

test('createModuleFromDatasheet: 用户提供本地 PDF 时优先使用且不触发网络下载', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-ds-local-'));
  const outDir = path.join(tmpDir, 'runs');
  const localPdfPath = path.join(tmpDir, 'manual.pdf');
  fs.writeFileSync(localPdfPath, Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'latin1'));

  let fetchCalled = false;
  let extractedPath = null;
  const longText = 'Pin Description: 1 VIN 2 GND 3 SW 4 FB. Typical Application Circuit. '.repeat(20);
  const { deps } = makeFakeDeps({
    datasheetOverrides: {
      fetchDatasheet: async () => {
        fetchCalled = true;
        return { ok: false, error: 'should not be called' };
      },
      extractPdfText: async (p) => {
        extractedPath = p;
        return { ok: true, pages: [{ page: 1, text: longText }], totalChars: longText.length, warnings: [] };
      },
    },
  });

  try {
    const res = await createModuleFromDatasheet({
      query: 'C14289',
      datasheet: { path: localPdfPath },
      llm: async ({ role }) => {
        if (role === 'reader') return JSON.stringify(VALID_DRAFT);
        return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
      },
      outDir,
      deps,
    });

    assert.equal(fetchCalled, false);
    assert.equal(extractedPath, localPdfPath);
    assert.equal(res.verdict, 'ready');
    assert.equal(res.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createModuleFromDatasheet: 本地手册非 .pdf 或自动下载失败时返回 failed 并提示提供手册', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-ds-fail-'));
  const outDir = path.join(tmpDir, 'runs');
  const badPath = path.join(tmpDir, 'notes.txt');
  fs.writeFileSync(badPath, 'not a pdf', 'utf8');

  const { deps } = makeFakeDeps({
    datasheetOverrides: {
      fetchDatasheet: async () => ({ ok: false, error: '立创页面未提供可直接下载的 PDF' }),
    },
  });

  try {
    const r1 = await createModuleFromDatasheet({
      query: 'C14289',
      datasheet: { path: badPath },
      llm: async () => '{}',
      outDir,
      deps,
    });
    assert.equal(r1.verdict, 'failed');
    assert.match(r1.error, /只允许 \.pdf/);
    assert.match(r1.error, /请提供手册链接或本地 PDF/);

    const r2 = await createModuleFromDatasheet({
      query: 'C14289',
      llm: async () => '{}',
      outDir,
      deps,
    });
    assert.equal(r2.verdict, 'failed');
    assert.match(r2.error, /请提供手册链接或本地 PDF/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createModuleFromDatasheet: 抽取文本总字数 < 500 判定为可能是扫描件并返回 failed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-ds-scan-'));
  const outDir = path.join(tmpDir, 'runs');

  const { deps } = makeFakeDeps({
    datasheetOverrides: {
      extractPdfText: async () => ({
        ok: true,
        pages: [{ page: 1, text: 'Short scanned text only 30 chars' }],
        totalChars: 32,
        warnings: [],
      }),
    },
  });

  try {
    const res = await createModuleFromDatasheet({
      query: 'C14289',
      llm: async () => '{}',
      outDir,
      deps,
    });

    assert.equal(res.verdict, 'failed');
    assert.equal(res.ok, false);
    assert.match(res.error, /可能是扫描件/);
    assert.match(res.error, /请提供手册链接或本地 PDF/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
