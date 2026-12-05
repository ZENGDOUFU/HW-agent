'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  getPartInfo,
  searchParts,
  getPinTruth,
  fetchDatasheet,
  resolveDatasheetUrl,
  extractPdfUrlsFromHtml,
  extractPdfText,
  findRelevantPages,
  sortPins,
} = require('..');

/**
 * 构造一个最小合法 PDF（含 FlateDecode 内容流与 ToUnicode CMap），用于零外部依赖单测
 */
function buildMinimalPdf({ contentStream, toUnicodeCmap = null }) {
  const compressedContent = zlib.deflateSync(Buffer.from(contentStream, 'latin1'));
  const objects = [];

  // 1: Catalog
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  // 2: Pages
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  // 3: Page
  objects.push(
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n'
  );
  // 4: Font
  if (toUnicodeCmap) {
    objects.push(
      '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>\nendobj\n'
    );
  } else {
    objects.push(
      '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
    );
  }

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0]; // obj 0

  for (const objStr of objects) {
    offsets.push(Buffer.concat(chunks).length);
    chunks.push(Buffer.from(objStr, 'latin1'));
  }

  // 5: Content stream (FlateDecode)
  offsets.push(Buffer.concat(chunks).length);
  chunks.push(
    Buffer.from(`5 0 obj\n<< /Length ${compressedContent.length} /Filter /FlateDecode >>\nstream\n`, 'latin1')
  );
  chunks.push(compressedContent);
  chunks.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));

  // 6: Optional ToUnicode CMap stream (FlateDecode)
  if (toUnicodeCmap) {
    const compressedCmap = zlib.deflateSync(Buffer.from(toUnicodeCmap, 'latin1'));
    offsets.push(Buffer.concat(chunks).length);
    chunks.push(
      Buffer.from(`6 0 obj\n<< /Length ${compressedCmap.length} /Filter /FlateDecode >>\nstream\n`, 'latin1')
    );
    chunks.push(compressedCmap);
    chunks.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  }

  const xrefPos = Buffer.concat(chunks).length;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, 'latin1'));

  return Buffer.concat(chunks);
}

describe('extractPdfText', () => {
  it('能抽取含 FlateDecode 内容流与 ToUnicode CMap 的中英文文本', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-pdf-'));
    try {
      const cmap = [
        '/CIDInit /ProcSet findresource begin',
        '1 begincodespacerange',
        '<01> <FF>',
        'endcodespacerange',
        '2 beginbfchar',
        '<01> <5F15>', // 引
        '<02> <811A>', // 脚
        'endbfchar',
        '1 beginbfrange',
        '<41> <5A> <0041>', // A-Z
        'endbfrange',
        'end',
      ].join('\n');

      const content = [
        'BT',
        '/F1 12 Tf',
        '72 720 Td',
        '(TP4056) Tj',
        '0 -16 Td',
        '[<50524F47> -220 <424154>] TJ',
        '0 -16 Td',
        '<0102> Tj',
        'ET',
      ].join('\n');

      const pdfPath = path.join(tmpDir, 'sample.pdf');
      fs.writeFileSync(pdfPath, buildMinimalPdf({ contentStream: content, toUnicodeCmap: cmap }));

      const res = extractPdfText(pdfPath);
      assert.equal(res.ok, true);
      assert.equal(res.pages.length, 1);
      assert.match(res.pages[0].text, /TP4056/);
      assert.match(res.pages[0].text, /PROG\s+BAT/);
      assert.match(res.pages[0].text, /引脚/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('无可读文本的扫描件 PDF 返回 ok:false 并给出说明', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-pdf-scan-'));
    try {
      const pdfPath = path.join(tmpDir, 'scan.pdf');
      // 只有绘图操作符，没有任何文本
      fs.writeFileSync(pdfPath, buildMinimalPdf({ contentStream: 'q 100 0 0 100 0 0 cm /Im0 Do Q' }));

      const res = extractPdfText(pdfPath);
      assert.equal(res.ok, false);
      assert.match(res.error, /扫描件|有效文本/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('fetchDatasheet', () => {
  it('拒绝非 https 协议', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-fetch-'));
    try {
      const res1 = await fetchDatasheet('http://example.com/a.pdf', { cacheDir: tmpDir });
      assert.equal(res1.ok, false);
      assert.match(res1.error, /https/);

      const res2 = await fetchDatasheet('file:///etc/passwd', { cacheDir: tmpDir });
      assert.equal(res2.ok, false);
      assert.match(res2.error, /https/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('限制重定向次数上限且禁止重定向到 http', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-redir-'));
    try {
      let count = 0;
      const loopFetch = async () => {
        count += 1;
        return {
          status: 302,
          ok: false,
          headers: new Headers({ location: `https://example.com/step/${count}` }),
        };
      };
      const resLoop = await fetchDatasheet('https://example.com/start', {
        cacheDir: tmpDir,
        maxRedirects: 5,
        fetchImpl: loopFetch,
      });
      assert.equal(resLoop.ok, false);
      assert.match(resLoop.error, /重定向次数超过上限/);

      const downgradeFetch = async () => ({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'http://insecure.example.com/a.pdf' }),
      });
      const resDown = await fetchDatasheet('https://example.com/start', {
        cacheDir: tmpDir,
        fetchImpl: downgradeFetch,
      });
      assert.equal(resDown.ok, false);
      assert.match(resDown.error, /https/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('正常下载 PDF 后写入缓存，再次调用直接命中缓存', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-cache-'));
    try {
      const fakePdf = buildMinimalPdf({ contentStream: 'BT /F1 12 Tf (Hello TP4056) Tj ET' });
      let calls = 0;
      const mockFetch = async () => {
        calls += 1;
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'application/pdf', 'content-length': String(fakePdf.length) }),
          arrayBuffer: async () => fakePdf.buffer.slice(fakePdf.byteOffset, fakePdf.byteOffset + fakePdf.byteLength),
        };
      };

      const first = await fetchDatasheet('https://example.com/tp4056.pdf', {
        cacheDir: tmpDir,
        lcsc: 'C16581',
        fetchImpl: mockFetch,
      });
      assert.equal(first.ok, true);
      assert.equal(first.cached, false);
      assert.equal(first.bytes, fakePdf.length);
      assert.equal(path.basename(first.path), 'C16581.pdf');
      assert.equal(calls, 1);

      const second = await fetchDatasheet('https://example.com/tp4056.pdf', {
        cacheDir: tmpDir,
        lcsc: 'C16581',
        fetchImpl: mockFetch,
      });
      assert.equal(second.ok, true);
      assert.equal(second.cached, true);
      assert.equal(calls, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('返回无 PDF 链接的 HTML 页面时返回 ok:false 与清楚原因且不写缓存', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-html-'));
    try {
      const htmlBuf = Buffer.from('<html><body>WAF</body></html>', 'utf8');
      const mockFetch = async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        arrayBuffer: async () => htmlBuf.buffer.slice(htmlBuf.byteOffset, htmlBuf.byteOffset + htmlBuf.byteLength),
      });

      const res = await fetchDatasheet('https://item.szlcsc.com/datasheet/test.html', {
        cacheDir: tmpDir,
        lcsc: 'C16581',
        fetchImpl: mockFetch,
      });
      assert.equal(res.ok, false);
      assert.match(res.error, /立创页面未提供可直接下载的 PDF/);
      assert.equal(fs.existsSync(path.join(tmpDir, 'C16581.pdf')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extractPdfUrlsFromHtml 支持 iframe/embed/a/JSON 转义等多种页面样式并拒绝非 https', () => {
    const htmlIframe = '<iframe id="myPdfIframe" src="https://atta.szlcsc.com/upload/C16581.pdf#page=1&amp;view=fitH"></iframe>';
    const r1 = extractPdfUrlsFromHtml(htmlIframe, 'https://item.szlcsc.com/datasheet/test.html');
    assert.deepEqual(r1.urls, ['https://atta.szlcsc.com/upload/C16581.pdf']);

    const htmlEmbed = '<embed type="application/pdf" src="/files/chip.pdf">';
    const r2 = extractPdfUrlsFromHtml(htmlEmbed, 'https://file.elecfans.com/page/1');
    assert.deepEqual(r2.urls, ['https://file.elecfans.com/files/chip.pdf']);

    const htmlAnchor = '<a href="https://file.elecfans.com/web2/M00/demo.pdf?dl=1">下载手册</a>';
    const r3 = extractPdfUrlsFromHtml(htmlAnchor, 'https://item.szlcsc.com/');
    assert.deepEqual(r3.urls, ['https://file.elecfans.com/web2/M00/demo.pdf?dl=1']);

    const htmlJson = '<script>window.__DATA__ = {"pdfUrl":"https:\\/\\/atta.szlcsc.com\\/upload\\/a.pdf"};</script>';
    const r4 = extractPdfUrlsFromHtml(htmlJson, 'https://item.szlcsc.com/');
    assert.deepEqual(r4.urls, ['https://atta.szlcsc.com/upload/a.pdf']);

    const htmlHttpOnly = '<iframe src="http://atta.szlcsc.com/upload/insecure.pdf"></iframe>';
    const r5 = extractPdfUrlsFromHtml(htmlHttpOnly, 'https://item.szlcsc.com/');
    assert.deepEqual(r5.urls, []);
    assert.deepEqual(r5.rejectedNonHttps, ['http://atta.szlcsc.com/upload/insecure.pdf']);
  });

  it('resolveDatasheetUrl 与 fetchDatasheet 自动解析 HTML 中的 https PDF 并校验 %PDF- 头', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-resolve-'));
    try {
      const htmlBuf = Buffer.from(
        '<html><body><iframe src="https://atta.szlcsc.com/upload/C16581.pdf#page=1"></iframe></body></html>',
        'utf8'
      );
      const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'latin1');
      const mockFetch = async (url) => {
        if (url.endsWith('.html')) {
          return {
            status: 200,
            ok: true,
            headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
            arrayBuffer: async () => htmlBuf.buffer.slice(htmlBuf.byteOffset, htmlBuf.byteOffset + htmlBuf.byteLength),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'application/pdf' }),
          arrayBuffer: async () => fakePdf.buffer.slice(fakePdf.byteOffset, fakePdf.byteOffset + fakePdf.byteLength),
        };
      };

      const resolved = await resolveDatasheetUrl('https://item.szlcsc.com/datasheet/TP4056/17264.html', {
        fetchImpl: mockFetch,
      });
      assert.equal(resolved.ok, true);
      assert.equal(resolved.resolvedFromHtml, true);
      assert.equal(resolved.pdfUrl, 'https://atta.szlcsc.com/upload/C16581.pdf');

      const fetched = await fetchDatasheet('https://item.szlcsc.com/datasheet/TP4056/17264.html', {
        cacheDir: tmpDir,
        lcsc: 'C16581',
        fetchImpl: mockFetch,
      });
      assert.equal(fetched.ok, true);
      assert.equal(fetched.resolvedFromHtml, true);
      assert.equal(fetched.finalUrl, 'https://atta.szlcsc.com/upload/C16581.pdf');
      assert.equal(fetched.bytes, fakePdf.length);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('HTML 中仅含非 https PDF 链接时 resolveDatasheetUrl 拒绝并返回清楚原因', async () => {
    const htmlBuf = Buffer.from('<html><body><a href="http://example.com/a.pdf">PDF</a></body></html>', 'utf8');
    const mockFetch = async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      arrayBuffer: async () => htmlBuf.buffer.slice(htmlBuf.byteOffset, htmlBuf.byteOffset + htmlBuf.byteLength),
    });

    const res = await resolveDatasheetUrl('https://item.szlcsc.com/datasheet/insecure.html', {
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /立创页面未提供可直接下载的 PDF/);
    assert.match(res.error, /非 https/);
  });
});

describe('findRelevantPages', () => {
  it('按中英文关键词打分排序并遵守 topN 与 maxChars 上限', () => {
    const pages = [
      { page: 1, text: 'Cover page and ordering information' },
      { page: 2, text: 'Pin Description: 1 TEMP, 2 PROG, 5 BAT. Typical Application Circuit.' },
      { page: 3, text: '电气特性与极限参数：Absolute Maximum Ratings 8V' },
      { page: 4, text: 'Revision history only' },
    ];

    const res = findRelevantPages(pages, undefined, { topN: 2, maxChars: 100 });
    assert.equal(res.pages.length, 2);
    assert.equal(res.pages[0].page, 2);
    assert.equal(res.pages[1].page, 3);
    assert.ok(res.pages[0].score > res.pages[1].score);
    assert.ok(res.totalChars <= 100);
  });
});

describe('part helpers', () => {
  it('sortPins 按数字引脚优先、字母引脚在后排序', () => {
    const sorted = sortPins([
      { number: 'EP', name: 'EP' },
      { number: '10', name: 'P10' },
      { number: '2', name: 'PROG' },
      { number: '1', name: 'TEMP' },
    ]);
    assert.deepEqual(
      sorted.map((p) => p.number),
      ['1', '2', '10', 'EP']
    );
  });

  it('getPartInfo / searchParts / getPinTruth 在 mock driver 下返回归一化结果', async () => {
    const mockDriver = {
      async invoke(_sid, { code }) {
        if (code.includes('lib_Symbol.getGeometry')) {
          return {
            ok: true,
            value: {
              ok: true,
              source: 'lib_Symbol.getGeometry',
              pins: [
                { number: '5', name: 'BAT' },
                { number: '2', name: 'PROG' },
              ],
            },
          };
        }
        if (code.includes('lib_Device.search')) {
          return {
            ok: true,
            value: [
              {
                name: 'TP4056-42-ESOP8',
                otherProperty: {
                  'Supplier Part': 'C16581',
                  'Supplier Footprint': 'ESOP-8',
                  'JLCPCB Part Class': 'Extended Part',
                },
              },
            ],
          };
        }
        return {
          ok: true,
          value: [
            {
              name: 'TP4056-42-ESOP8',
              symbolUuid: 'sym-1',
              libraryUuid: 'lib-1',
              description: '1A 充电芯片',
              otherProperty: {
                'Supplier Part': 'C16581',
                Manufacturer: 'TOPPOWER',
                'Supplier Footprint': 'ESOP-8',
                'JLCPCB Part Class': 'Extended Part',
                Datasheet: 'https://example.com/tp4056.pdf',
              },
            },
          ],
        };
      },
    };

    const part = await getPartInfo({ driver: mockDriver, sessionId: 's1', lcsc: 'c16581' });
    assert.equal(part.lcsc, 'C16581');
    assert.equal(part.package, 'ESOP-8');
    assert.equal(part.partClass, 'Extended Part');

    const cands = await searchParts({ driver: mockDriver, sessionId: 's1', query: 'TP4056', limit: 5 });
    assert.equal(cands.length, 1);
    assert.equal(cands[0].lcsc, 'C16581');

    const truth = await getPinTruth({ driver: mockDriver, sessionId: 's1', lcsc: 'C16581' });
    assert.equal(truth.source, 'lib_Symbol.getGeometry');
    assert.deepEqual(
      truth.pins.map((p) => `${p.number}:${p.name}`),
      ['2:PROG', '5:BAT']
    );
  });
});
