'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createModuleFromDatasheet } = require('..');
const { transcribePages, findVisionPages } = require('../../datasheet');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-mod-vision-test-'));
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
      { claim: '引脚定义见第 1 页', page: 1 },
      { claim: '典型应用电路见第 2 页', page: 2 },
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

function makeFakeDeps({ pdfPath, extractResult }) {
  return {
    modules: {
      validateModuleJson: () => ({ ok: true, errors: [], warnings: [] }),
      expandPlan: () => ({
        ok: true,
        ir: {
          name: '试画_buck_mp1584',
          board: { widthMm: 50, heightMm: 40, layers: 2 },
          components: [{ ref: 'U1', lcsc: 'C14289', name: 'MP1584' }],
          nets: [{ name: 'GND', pins: ['U1.5'] }],
        },
      }),
      saveDraft: (draft) => ({ path: `/tmp/drafts/${draft.id}.json` }),
    },
    datasheet: {
      getPartInfo: async () => SAMPLE_PART,
      fetchDatasheet: async () => ({ ok: true, path: pdfPath, bytes: 1024 }),
      extractPdfText: async () => extractResult,
      findRelevantPages: (pages) => pages,
      getPinTruth: async () => SAMPLE_PIN_TRUTH,
      transcribePages,
      findVisionPages,
    },
    runPipeline: async () => ({
      ok: true,
      passed: true,
      acceptance: [{ item: 'DRC', status: '通过', evidence: '0 errors' }],
    }),
  };
}

function makeFakeLlm(capturedPrompts = []) {
  return async ({ role, prompt }) => {
    capturedPrompts.push({ role, prompt });
    if (role === 'reader') {
      return { text: JSON.stringify(VALID_DRAFT), model: 'fake-reader' };
    }
    return {
      text: JSON.stringify({ verdict: 'pass', summary: '核对无误', issues: [] }),
      model: `fake-${role}`,
    };
  };
}

test('看图读手册：扫描件走全文转写并能出草稿，且缓存命中不重复调用', async () => {
  const tmp = makeTempDir();
  const pdfPath = path.join(tmp, 'scanned.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\nscanned-datasheet-content\n', 'utf8');
  const cacheDir = path.join(tmp, 'cache');

  let visionCalls = 0;
  const rasterizePdf = async ({ pages }) =>
    pages.map((p) => ({ page: p, imagePath: path.join(tmp, `scan_p${p}.png`) }));
  const vision = async ({ page }) => {
    visionCalls += 1;
    return `扫描件第 ${page} 页：MP1584 Typical Application，VIN=4.5~28V，FB=0.8V`;
  };

  const deps = makeFakeDeps({
    pdfPath,
    extractResult: {
      ok: false,
      pages: [
        { page: 1, text: '' },
        { page: 2, text: '' },
      ],
      totalChars: 0,
      warnings: [],
      error: '扫描件图片型 PDF',
    },
  });

  const captured = [];
  const res1 = await createModuleFromDatasheet({
    query: 'C14289',
    llm: makeFakeLlm(captured),
    vision,
    rasterizePdf,
    outDir: path.join(tmp, 'out1'),
    cacheDir,
    deps,
  });

  assert.equal(res1.verdict, 'ready');
  assert.equal(res1.visionInfo.configured, true);
  assert.equal(res1.visionInfo.mode, 'full');
  assert.deepStrictEqual(res1.visionInfo.pages, [1, 2]);
  assert.equal(res1.visionInfo.visionCalls, 2);
  assert.equal(visionCalls, 2);

  // 解读员与两位审查员都收到了“看图识别（第 N 页）”材料
  for (const role of ['reader', 'reviewerA', 'reviewerB']) {
    const item = captured.find((c) => c.role === role);
    assert.ok(item, `缺少 ${role} 调用`);
    assert.ok(item.prompt.includes('看图识别（第 1 页）'));
    assert.ok(item.prompt.includes('看图识别（第 2 页）'));
  }

  const report1 = fs.readFileSync(res1.reportPath, 'utf8');
  assert.ok(report1.includes('扫描件全文转写'));
  assert.ok(report1.includes('1, 2'));

  // 第二次运行同一份 PDF：命中缓存，不重复调用 vision
  const res2 = await createModuleFromDatasheet({
    query: 'C14289',
    llm: makeFakeLlm(),
    vision,
    rasterizePdf,
    outDir: path.join(tmp, 'out2'),
    cacheDir,
    deps,
  });
  assert.equal(res2.verdict, 'ready');
  assert.equal(visionCalls, 2);
  assert.equal(res2.visionInfo.visionCalls, 0);
  assert.equal(res2.visionInfo.cacheHits, 2);
});

test('看图读手册：正常手册只转写关键页，且单页失败容错', async () => {
  const tmp = makeTempDir();
  const pdfPath = path.join(tmp, 'normal.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\nnormal-datasheet-content\n', 'utf8');
  const cacheDir = path.join(tmp, 'cache');

  const requestedPages = [];
  const rasterizePdf = async ({ pages }) => {
    requestedPages.push(...pages);
    return pages.map((p) => ({ page: p, imagePath: path.join(tmp, `norm_p${p}.png`) }));
  };
  const vision = async ({ page }) => {
    if (page === 3) throw new Error('模拟单页识别失败');
    return `关键页第 ${page} 页电路图：Cin=22uF 接 VIN 与 GND`;
  };

  const filler = '常规文字介绍，不含关键图表词。'.repeat(20);
  const deps = makeFakeDeps({
    pdfPath,
    extractResult: {
      ok: true,
      pages: [
        { page: 1, text: filler },
        { page: 2, text: `${filler} Typical Application 典型应用电路` },
        { page: 3, text: `${filler} Pin Configuration 引脚排列` },
        { page: 4, text: filler },
      ],
      totalChars: 1200,
      warnings: [],
    },
  });

  const captured = [];
  const res = await createModuleFromDatasheet({
    query: 'C14289',
    llm: makeFakeLlm(captured),
    vision,
    rasterizePdf,
    outDir: path.join(tmp, 'out'),
    cacheDir,
    deps,
  });

  assert.equal(res.verdict, 'ready');
  assert.deepStrictEqual(requestedPages, [2, 3]);
  assert.equal(res.visionInfo.mode, 'key');
  assert.deepStrictEqual(res.visionInfo.pages, [2]);
  assert.equal(res.visionInfo.failedPages.length, 1);
  assert.equal(res.visionInfo.failedPages[0].page, 3);

  const readerPrompt = captured.find((c) => c.role === 'reader').prompt;
  assert.ok(readerPrompt.includes('看图识别（第 2 页）'));
  assert.ok(!readerPrompt.includes('看图识别（第 1 页）'));
});

test('看图读手册：未注入 vision/rasterizePdf 时保持原行为并在报告写明未配置', async () => {
  const tmp = makeTempDir();
  const pdfPath = path.join(tmp, 'no-vision.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\nno-vision-test\n', 'utf8');

  // 1) 扫描件直接 failed，报告写明“未配置看图识别”
  const scanRes = await createModuleFromDatasheet({
    query: 'C14289',
    llm: makeFakeLlm(),
    outDir: path.join(tmp, 'out-scan'),
    deps: makeFakeDeps({
      pdfPath,
      extractResult: {
        ok: false,
        pages: [{ page: 1, text: '' }],
        totalChars: 0,
        warnings: [],
        error: '扫描件',
      },
    }),
  });
  assert.equal(scanRes.verdict, 'failed');
  assert.equal(scanRes.visionInfo.configured, false);
  const scanReport = fs.readFileSync(scanRes.reportPath, 'utf8');
  assert.ok(scanReport.includes('未配置看图识别'));

  // 2) 正常手册仍能正常产出草稿，报告写明“未配置看图识别”
  const normalRes = await createModuleFromDatasheet({
    query: 'C14289',
    llm: makeFakeLlm(),
    outDir: path.join(tmp, 'out-normal'),
    deps: makeFakeDeps({
      pdfPath,
      extractResult: {
        ok: true,
        pages: [{ page: 1, text: 'Typical Application '.repeat(40) }],
        totalChars: 800,
        warnings: [],
      },
    }),
  });
  assert.equal(normalRes.verdict, 'ready');
  const normalReport = fs.readFileSync(normalRes.reportPath, 'utf8');
  assert.ok(normalReport.includes('未配置看图识别'));
});
