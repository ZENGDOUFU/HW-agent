'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  transcribePages,
  findVisionPages,
  VISION_TRANSCRIBE_PROMPT,
} = require('..');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-vision-test-'));
}

function makeFakePdf(dir, content = '%PDF-1.4\nfake-pdf-body\n') {
  const filePath = path.join(dir, 'sample.pdf');
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

test('transcribePages: 逐页转写、按内容哈希缓存、命中缓存不重复调用', async () => {
  const tmp = makeTempDir();
  const pdfPath = makeFakePdf(tmp, '%PDF-1.4\nunique-content-for-cache-test\n');
  const cacheDir = path.join(tmp, 'cache');

  let rasterizeCalls = 0;
  let visionCalls = 0;
  const seenPrompts = [];

  const rasterizePdf = async ({ pages }) => {
    rasterizeCalls += 1;
    return pages.map((page) => ({ page, imagePath: path.join(tmp, `p${page}.png`) }));
  };

  const vision = async ({ imagePath, prompt }) => {
    visionCalls += 1;
    seenPrompts.push(prompt);
    return `转写自 ${path.basename(imagePath)}`;
  };

  const first = await transcribePages({
    pdfPath,
    pages: [3, 1, 3],
    rasterizePdf,
    vision,
    cacheDir,
  });

  assert.deepStrictEqual(first, [
    { page: 1, text: '转写自 p1.png', source: 'vision' },
    { page: 3, text: '转写自 p3.png', source: 'vision' },
  ]);
  assert.equal(rasterizeCalls, 1);
  assert.equal(visionCalls, 2);
  assert.equal(first.meta.visionCalls, 2);
  assert.equal(first.meta.cacheHits, 0);
  assert.ok(seenPrompts[0].includes('Markdown'));
  assert.ok(seenPrompts[0].includes('看不清'));
  assert.equal(seenPrompts[0], VISION_TRANSCRIBE_PROMPT);

  // 第二次调用同样页码：完全命中缓存，不再调用 rasterizePdf 和 vision
  const second = await transcribePages({
    pdfPath,
    pages: [1, 3],
    rasterizePdf,
    vision,
    cacheDir,
  });

  assert.deepStrictEqual(second, first);
  assert.equal(rasterizeCalls, 1);
  assert.equal(visionCalls, 2);
  assert.equal(second.meta.visionCalls, 0);
  assert.equal(second.meta.cacheHits, 2);
});

test('transcribePages: 单页失败不影响其他页，且失败页不写入缓存', async () => {
  const tmp = makeTempDir();
  const pdfPath = makeFakePdf(tmp, '%PDF-1.4\nsingle-page-failure-test\n');
  const cacheDir = path.join(tmp, 'cache');

  const rasterizePdf = async ({ pages }) =>
    pages.map((page) => ({ page, imagePath: path.join(tmp, `p${page}.png`) }));

  const vision = async ({ page }) => {
    if (page === 2) {
      throw new Error('模型超时');
    }
    return `第 ${page} 页内容`;
  };

  const res = await transcribePages({
    pdfPath,
    pages: [1, 2, 3],
    rasterizePdf,
    vision,
    cacheDir,
  });

  assert.deepStrictEqual(res, [
    { page: 1, text: '第 1 页内容', source: 'vision' },
    { page: 3, text: '第 3 页内容', source: 'vision' },
  ]);
  assert.equal(res.meta.failedPages.length, 1);
  assert.equal(res.meta.failedPages[0].page, 2);
});

test('findVisionPages: 正常手册只选关键页（<=6页），扫描件选全部页（<=30页并附说明）', () => {
  const normalPages = [];
  for (let i = 1; i <= 12; i += 1) {
    let text = `第 ${i} 页常规说明文字，包含足够的字符以超过五百字阈值。`.repeat(3);
    if (i === 2) text += ' Pin Configuration 引脚排列图';
    if (i === 5) text += ' Typical Application 典型应用电路';
    if (i === 9) text += ' Package 封装尺寸图';
    normalPages.push({ page: i, text });
  }

  const keyPlan = findVisionPages(normalPages);
  assert.equal(keyPlan.mode, 'key');
  assert.deepStrictEqual(keyPlan.pages, [2, 5, 9]);
  assert.equal(keyPlan.truncated, false);

  // 扫描件超过 30 页：截断到前 30 页并给出说明
  const scanPages = Array.from({ length: 40 }, (_, i) => ({ page: i + 1, text: '' }));
  const scanPlan = findVisionPages(scanPages, { isScanned: true, totalPages: 40, totalChars: 0 });
  assert.equal(scanPlan.mode, 'full');
  assert.equal(scanPlan.pages.length, 30);
  assert.equal(scanPlan.pages[0], 1);
  assert.equal(scanPlan.pages[29], 30);
  assert.equal(scanPlan.truncated, true);
  assert.ok(scanPlan.note && scanPlan.note.includes('40') && scanPlan.note.includes('30'));
});
