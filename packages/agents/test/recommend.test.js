'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDesign } = require('../index');

function createMockModules() {
  const baseCatalog = [
    {
      id: 'usb_c_power_in',
      title: 'USB-C 5V 供电输入',
      desc: 'Type-C 5V 输入',
      source: { lcsc: 'C456012' },
      params: {},
      ports: [
        { name: 'VBUS', kind: 'power_out', voltage: 5 },
        { name: 'GND', kind: 'ground' },
      ],
    },
    {
      id: 'ldo_3v3',
      title: '3.3V LDO 稳压',
      desc: 'ME6211 3.3V 稳压',
      source: { lcsc: 'C82942' },
      params: {},
      ports: [
        { name: 'VIN', kind: 'power_in', voltage: 5 },
        { name: 'VOUT', kind: 'power_out', voltage: 3.3 },
        { name: 'GND', kind: 'ground' },
      ],
    },
  ];

  const getAll = (opt) => {
    const extra = Array.isArray(opt?.extraModules) ? opt.extraModules : [];
    const seen = new Set(baseCatalog.map((m) => m.id));
    const all = [...baseCatalog];
    for (const m of extra) {
      if (m && m.id && !seen.has(m.id)) {
        seen.add(m.id);
        all.push(m);
      }
    }
    return all;
  };

  return {
    loadModules: (opt) => getAll(opt),
    listModules: (opt) => getAll(opt),
    getModule: (id, opt) => getAll(opt).find((m) => m.id === id) || null,
    compileJsonModule: (draft) => ({
      ...draft,
      compiled: true,
    }),
    validatePlan: (plan, opt) => {
      const known = new Set(getAll(opt).map((m) => m.id));
      const errors = [];
      for (const m of plan.modules || []) {
        if (!known.has(m.id)) {
          errors.push(`未知模块: ${m.id}`);
        }
      }
      return { ok: errors.length === 0, errors };
    },
    expandPlan: (plan) => ({
      ok: true,
      errors: [],
      ir: {
        name: plan.name,
        board: plan.board,
        components: (plan.modules || []).map((m, idx) => ({
          ref: `U${idx + 1}`,
          lcsc: m.id === 'temp_esp32c3' ? 'C2934560' : 'C82942',
          group: m.inst,
        })),
        nets: [{ name: 'GND', pins: ['U1.1', 'U2.1'] }],
        noConnect: [],
      },
    }),
  };
}

function createFakePipeline() {
  return async ({ ir, outDir }) => {
    fs.mkdirSync(outDir, { recursive: true });
    return {
      irName: ir.name,
      runDir: outDir,
      passed: true,
      failedStep: null,
      error: null,
      acceptance: [
        { item: '工程仅含 1 个原理图', status: '通过', evidence: 'schematicCount=1' },
        { item: '原理图 DRC', status: '通过', evidence: 'errors=0' },
        { item: '网表等价', status: '通过', evidence: 'equal=true' },
        { item: '料号检查', status: '通过', evidence: 'OK' },
        { item: 'PCB DRC', status: '通过', evidence: 'violations=0' },
        { item: '导出文件齐全且非空', status: '通过', evidence: 'OK' },
      ],
      steps: [],
      totalDurationMs: 10,
    };
  };
}

function createFakeSearchParts() {
  return async ({ query }) => {
    const q = String(query || '').toLowerCase();
    if (q.includes('ldo') || q.includes('me6211') || q.includes('3.3')) {
      return [
        { lcsc: 'C82942', name: 'ME6211C33M5G', package: 'SOT-23-5', partClass: 'Basic Part' },
        { lcsc: 'C6186', name: 'AMS1117-3.3', package: 'SOT-223', partClass: 'Basic Part' },
      ];
    }
    if (q.includes('esp32')) {
      return [
        { lcsc: 'C2934560', name: 'ESP32-C3-MINI-1', package: 'SMD', partClass: 'Extended Part' },
      ];
    }
    if (q.includes('ch32')) {
      return [
        { lcsc: 'C3001172', name: 'CH32V203C8T6', package: 'LQFP-48', partClass: 'Extended Part' },
      ];
    }
    if (q.includes('chip')) {
      const idx = q.replace(/\D/g, '') || '1';
      return [
        { lcsc: `C99000${idx}`, name: `NEW_CHIP_${idx}`, package: 'QFN-16', partClass: 'Extended Part' },
      ];
    }
    return [{ lcsc: 'C456012', name: 'TYPE-C-16P', package: 'USB-C', partClass: 'Basic Part' }];
  };
}

const STEP1_TWO_OPTIONS = {
  directions: [
    {
      id: 'opt_1',
      title: '纯 3.3V 稳压基础方案',
      summary: '使用模块库已有 LDO，无需额外建模',
      pros: ['模块库已有', '成本低'],
      cons: ['无 Wi-Fi'],
      difficulty: '简单',
      estCost: '约 ¥10',
      needs: [{ need: '3.3V LDO', query: 'ME6211 3.3V LDO' }],
    },
    {
      id: 'opt_2',
      title: 'ESP32-C3 联网方案',
      summary: '带 Wi-Fi/BLE，需为 ESP32-C3 自动建模',
      pros: ['支持 Wi-Fi'],
      cons: ['需要新建模块'],
      difficulty: '中等',
      estCost: '约 ¥25',
      needs: [
        { need: '3.3V LDO', query: 'ME6211 3.3V LDO' },
        { need: 'Wi-Fi MCU', query: 'ESP32-C3' },
      ],
    },
  ],
};

const STEP2_TWO_OPTIONS = {
  options: [
    {
      id: 'opt_1',
      title: '纯 3.3V 稳压基础方案',
      summary: '使用模块库已有 LDO，无需额外建模',
      pros: ['模块库已有'],
      cons: ['无 Wi-Fi'],
      difficulty: '简单',
      estCost: '约 ¥10',
      parts: [{ need: '3.3V LDO', lcsc: 'C82942', name: 'ME6211C33M5G' }],
    },
    {
      id: 'opt_2',
      title: 'ESP32-C3 联网方案',
      summary: '带 Wi-Fi/BLE，需为 ESP32-C3 自动建模',
      pros: ['支持 Wi-Fi'],
      cons: ['需要新建模块'],
      difficulty: '中等',
      estCost: '约 ¥25',
      parts: [
        { need: '3.3V LDO', lcsc: 'C82942', name: 'ME6211C33M5G' },
        { need: 'Wi-Fi MCU', lcsc: 'C2934560', name: 'ESP32-C3-MINI-1' },
      ],
    },
  ],
  recommendedId: 'opt_1',
  reason: 'opt_1 模块库已齐全，最稳妥',
};

test('W8 推荐 → 用户选第二方案 → 自动建模 1 个 ready → 方案使用临时模块', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-rec-test-'));
  const events = [];
  let recommenderCalls = 0;
  let capturedPlannerPrompt = '';
  let capturedVision = null;
  let capturedRasterize = null;

  const fakeVision = async () => 'vision-ok';
  const fakeRasterize = async () => [];

  const fakeLlm = async ({ role, prompt }) => {
    if (role === 'recommender') {
      recommenderCalls += 1;
      return JSON.stringify(recommenderCalls === 1 ? STEP1_TWO_OPTIONS : STEP2_TWO_OPTIONS);
    }
    if (role === 'planner') {
      capturedPlannerPrompt = prompt;
      return JSON.stringify({
        spec: { summary: 'ESP32-C3 联网板', power: 'USB-C 5V -> 3.3V', features: ['Wi-Fi'] },
        plan: {
          name: 'esp32c3-board',
          board: { widthMm: 50, heightMm: 40, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'ldo', id: 'ldo_3v3', params: {} },
            { inst: 'mcu', id: 'temp_esp32c3', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'ldo.VIN' },
            { from: 'ldo.VOUT', to: 'mcu.VDD' },
            { from: 'usb.GND', to: 'ldo.GND' },
            { from: 'ldo.GND', to: 'mcu.GND' },
          ],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'esp32c3-board',
          board: { widthMm: 50, heightMm: 40, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'ldo', id: 'ldo_3v3', params: {} },
            { inst: 'mcu', id: 'temp_esp32c3', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'ldo.VIN' },
            { from: 'ldo.VOUT', to: 'mcu.VDD' },
            { from: 'usb.GND', to: 'ldo.GND' },
            { from: 'ldo.GND', to: 'mcu.GND' },
          ],
        },
      });
    }
    return JSON.stringify({ verdict: 'pass', summary: '通过', issues: [] });
  };

  const fakeCreateModule = async ({ lcsc, vision, rasterizePdf, onProgress }) => {
    capturedVision = vision;
    capturedRasterize = rasterizePdf;
    if (typeof onProgress === 'function') {
      onProgress({ stage: 'extract', status: 'running', message: '正在解析手册' });
    }
    return {
      verdict: 'ready',
      draft: {
        id: 'temp_esp32c3',
        title: 'ESP32-C3 临时模块',
        desc: '自动建模生成',
        source: { lcsc },
        params: {},
        ports: [
          { name: 'VDD', kind: 'power_in', voltage: 3.3 },
          { name: 'GND', kind: 'ground' },
        ],
      },
    };
  };

  const mockModules = createMockModules();
  const result = await runDesign({
    requirement: '做一个带 Wi-Fi 的 3.3V 开发板',
    llm: fakeLlm,
    modules: mockModules,
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    searchPartsImpl: createFakeSearchParts(),
    createModuleFromDatasheetImpl: fakeCreateModule,
    runPipelineImpl: createFakePipeline(),
    askUser: async ({ kind, options, recommendedId }) => {
      assert.equal(kind, 'recommend');
      assert.equal(options.length, 2);
      assert.equal(recommendedId, 'opt_1');
      // 校验 inLibrary 标注
      const opt2 = options.find((o) => o.id === 'opt_2');
      assert.equal(opt2.parts[0].inLibrary, true);
      assert.equal(opt2.parts[0].moduleId, 'ldo_3v3');
      assert.equal(opt2.parts[1].inLibrary, false);
      return { choiceId: 'opt_2' };
    },
    vision: fakeVision,
    rasterizePdf: fakeRasterize,
    outDir: tmpOut,
    onProgress: (evt) => events.push(evt),
  });

  assert.equal(result.ok, true);
  assert.equal(result.recommendation.choiceId, 'opt_2');
  assert.equal(result.recommendation.adoptedBy, 'user');
  assert.equal(result.recommendation.importedModules.length, 1);
  assert.equal(result.recommendation.importedModules[0].lcsc, 'C2934560');
  assert.equal(result.recommendation.importedModules[0].verdict, 'ready');
  assert.equal(result.recommendation.importedModules[0].tempModule, true);
  assert.equal(capturedVision, fakeVision);
  assert.equal(capturedRasterize, fakeRasterize);

  // 临时模块未写入正式库
  assert.equal(mockModules.getModule('temp_esp32c3'), null);
  // planner 提示词包含选定方案与临时模块
  assert.match(capturedPlannerPrompt, /ESP32-C3 联网方案/);
  assert.match(capturedPlannerPrompt, /temp_esp32c3/);
  assert.match(capturedPlannerPrompt, /临时模块/);

  // 关键事件顺序
  assert.ok(events.some((e) => e.stage === 'recommend' && e.status === 'waiting'));
  assert.ok(events.some((e) => e.stage === 'recommend' && e.status === 'done' && e.data.choiceId === 'opt_2'));
  assert.ok(events.some((e) => e.stage === 'module' && e.status === 'running' && e.data.lcsc === 'C2934560'));
  assert.ok(events.some((e) => e.stage === 'module' && e.status === 'done' && e.data.verdict === 'ready'));

  // 报告包含“选型推荐”与“临时模块（未入库）”
  const md = fs.readFileSync(result.reportPath, 'utf8');
  assert.match(md, /## 选型推荐/);
  assert.match(md, /自动建模结论/);
  assert.match(md, /临时模块/);
});

test('W8 autoAdopt=true 时不调用 askUser，直接采用推荐方案', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-rec-auto-'));
  let askCalled = false;
  let recommenderCalls = 0;

  const fakeLlm = async ({ role }) => {
    if (role === 'recommender') {
      recommenderCalls += 1;
      return JSON.stringify(recommenderCalls === 1 ? STEP1_TWO_OPTIONS : STEP2_TWO_OPTIONS);
    }
    if (role === 'planner') {
      return JSON.stringify({
        spec: { summary: '3.3V 电源板' },
        plan: {
          name: 'ldo-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'ldo', id: 'ldo_3v3', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'ldo.VIN' },
            { from: 'usb.GND', to: 'ldo.GND' },
          ],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'ldo-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'ldo', id: 'ldo_3v3', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'ldo.VIN' },
            { from: 'usb.GND', to: 'ldo.GND' },
          ],
        },
      });
    }
    return JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] });
  };

  const events = [];
  const result = await runDesign({
    requirement: '做一个 3.3V 稳压板',
    llm: fakeLlm,
    modules: createMockModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    searchPartsImpl: createFakeSearchParts(),
    runPipelineImpl: createFakePipeline(),
    autoAdopt: true,
    askUser: async () => {
      askCalled = true;
      return { choiceId: 'opt_2' };
    },
    outDir: tmpOut,
    onProgress: (evt) => events.push(evt),
  });

  assert.equal(result.ok, true);
  assert.equal(askCalled, false);
  assert.equal(result.recommendation.choiceId, 'opt_1');
  assert.equal(result.recommendation.adoptedBy, 'autoAdopt');
  assert.equal(
    events.some((e) => e.stage === 'recommend' && e.status === 'waiting'),
    false,
    'autoAdopt=true 时不应触发 waiting 事件'
  );
});

test('W8 askUser 超时/抛错时按推荐方案继续并记录 fallbackReason', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-rec-timeout-'));
  let recommenderCalls = 0;

  const fakeLlm = async ({ role }) => {
    if (role === 'recommender') {
      recommenderCalls += 1;
      return JSON.stringify(recommenderCalls === 1 ? STEP1_TWO_OPTIONS : STEP2_TWO_OPTIONS);
    }
    if (role === 'planner' || role === 'sourcer') {
      const plan = {
        name: 'ldo-board',
        board: { widthMm: 40, heightMm: 30, layers: 2 },
        modules: [
          { inst: 'usb', id: 'usb_c_power_in', params: {} },
          { inst: 'ldo', id: 'ldo_3v3', params: {} },
        ],
        connections: [
          { from: 'usb.VBUS', to: 'ldo.VIN' },
          { from: 'usb.GND', to: 'ldo.GND' },
        ],
      };
      return JSON.stringify(role === 'planner' ? { spec: { summary: '3.3V 电源板' }, plan } : { plan });
    }
    return JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] });
  };

  const result = await runDesign({
    requirement: '做一个 3.3V 稳压板',
    llm: fakeLlm,
    modules: createMockModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    searchPartsImpl: createFakeSearchParts(),
    runPipelineImpl: createFakePipeline(),
    askUser: async () => {
      throw new Error('等待用户选择超时');
    },
    outDir: tmpOut,
  });

  assert.equal(result.ok, true);
  assert.equal(result.recommendation.choiceId, 'opt_1');
  assert.equal(result.recommendation.adoptedBy, 'fallback');
  assert.match(result.recommendation.fallbackReason, /超时/);
});

test('W8 推荐员第二步编号不在候选中时校验失败并自动重试', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-rec-retry-'));
  let recommenderCalls = 0;

  const fakeLlm = async ({ role }) => {
    if (role === 'recommender') {
      recommenderCalls += 1;
      if (recommenderCalls === 1) {
        return JSON.stringify(STEP1_TWO_OPTIONS);
      }
      if (recommenderCalls === 2) {
        // 编造一个不在候选中的编号 C888888
        return JSON.stringify({
          ...STEP2_TWO_OPTIONS,
          options: [
            {
              ...STEP2_TWO_OPTIONS.options[0],
              parts: [{ need: '3.3V LDO', lcsc: 'C888888', name: 'FAKE_LDO' }],
            },
          ],
        });
      }
      return JSON.stringify(STEP2_TWO_OPTIONS);
    }
    if (role === 'planner' || role === 'sourcer') {
      const plan = {
        name: 'ldo-board',
        board: { widthMm: 40, heightMm: 30, layers: 2 },
        modules: [
          { inst: 'usb', id: 'usb_c_power_in', params: {} },
          { inst: 'ldo', id: 'ldo_3v3', params: {} },
        ],
        connections: [
          { from: 'usb.VBUS', to: 'ldo.VIN' },
          { from: 'usb.GND', to: 'ldo.GND' },
        ],
      };
      return JSON.stringify(role === 'planner' ? { spec: { summary: '3.3V 电源板' }, plan } : { plan });
    }
    return JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] });
  };

  const result = await runDesign({
    requirement: '做一个 3.3V 稳压板',
    llm: fakeLlm,
    modules: createMockModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    searchPartsImpl: createFakeSearchParts(),
    runPipelineImpl: createFakePipeline(),
    autoAdopt: true,
    outDir: tmpOut,
  });

  assert.equal(result.ok, true);
  assert.equal(recommenderCalls, 3, '第二步编号不在候选中应触发 1 次重试');
});

test('W8 自动建模失败时在 planner 提示词列为不可用，方案改用其他模块', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-rec-modfail-'));
  let recommenderCalls = 0;
  let capturedPlannerPrompt = '';

  const fakeLlm = async ({ role, prompt }) => {
    if (role === 'recommender') {
      recommenderCalls += 1;
      return JSON.stringify(recommenderCalls === 1 ? STEP1_TWO_OPTIONS : STEP2_TWO_OPTIONS);
    }
    if (role === 'planner') {
      capturedPlannerPrompt = prompt;
      // 建模失败，planner 改用已有模块
      return JSON.stringify({
        spec: { summary: '降级为 3.3V 基础板' },
        plan: {
          name: 'fallback-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'ldo', id: 'ldo_3v3', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'ldo.VIN' },
            { from: 'usb.GND', to: 'ldo.GND' },
          ],
        },
      });
    }
    if (role === 'sourcer') {
      return JSON.stringify({
        plan: {
          name: 'fallback-board',
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          modules: [
            { inst: 'usb', id: 'usb_c_power_in', params: {} },
            { inst: 'ldo', id: 'ldo_3v3', params: {} },
          ],
          connections: [
            { from: 'usb.VBUS', to: 'ldo.VIN' },
            { from: 'usb.GND', to: 'ldo.GND' },
          ],
        },
      });
    }
    return JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] });
  };

  const result = await runDesign({
    requirement: '做一个带 Wi-Fi 的板子',
    llm: fakeLlm,
    modules: createMockModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    searchPartsImpl: createFakeSearchParts(),
    createModuleFromDatasheetImpl: async () => ({
      verdict: 'needs_fix',
      draft: { id: 'bad_esp32' },
      error: '手册为扫描件无法解析',
    }),
    runPipelineImpl: createFakePipeline(),
    askUser: async () => ({ choiceId: 'opt_2' }),
    outDir: tmpOut,
  });

  assert.equal(result.ok, true);
  assert.equal(result.recommendation.importedModules[0].verdict, 'needs_fix');
  assert.match(capturedPlannerPrompt, /不可用/);
  assert.match(capturedPlannerPrompt, /C2934560/);
});

test('W8 signal 取消在 askUser 等待中立即停止', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-rec-abort-'));
  const ac = new AbortController();
  let recommenderCalls = 0;

  const fakeLlm = async ({ role }) => {
    if (role === 'recommender') {
      recommenderCalls += 1;
      return JSON.stringify(recommenderCalls === 1 ? STEP1_TWO_OPTIONS : STEP2_TWO_OPTIONS);
    }
    throw new Error('取消后不应继续调用后续角色');
  };

  const result = await runDesign({
    requirement: '做一个 3.3V 稳压板',
    llm: fakeLlm,
    modules: createMockModules(),
    driver: { open: async () => ({ sessionId: 's1' }), close: async () => {} },
    searchPartsImpl: createFakeSearchParts(),
    runPipelineImpl: createFakePipeline(),
    signal: ac.signal,
    askUser: async () => {
      setTimeout(() => ac.abort(), 15);
      return new Promise(() => {}); // 永不 resolve，等待 abort 打断
    },
    outDir: tmpOut,
  });

  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.summary, '已取消');
});
