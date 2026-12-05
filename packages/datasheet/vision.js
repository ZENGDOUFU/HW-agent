'use strict';

/**
 * 芯片数据手册“看图读手册”模块
 * - transcribePages：将指定 PDF 页渲染为图片并调用宿主注入的 vision 模型转写为文本，按 PDF 内容哈希 + 页码缓存
 * - findVisionPages：根据文本抽取质量定位需要看图识别的页码（正常手册取关键页 <=6 页；扫描件/文本不足取全部页 <=30 页）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { findRelevantPages } = require('./search');

const DEFAULT_CACHE_DIR = path.resolve(__dirname, '..', '..', 'cache', 'datasheets');
const DEFAULT_DPI = 150;
const MAX_VISION_KEY_PAGES = 6;
const MAX_VISION_SCAN_PAGES = 30;
const MIN_TEXT_CHARS_FOR_NORMAL = 500;

const VISION_KEY_PAGE_KEYWORDS = [
  { term: 'Typical Application', weight: 6 },
  { term: '典型应用', weight: 6 },
  { term: 'Application Circuit', weight: 6 },
  { term: '应用电路', weight: 5 },
  { term: 'Pin Configuration', weight: 6 },
  { term: '引脚排列', weight: 6 },
  { term: 'Pinout', weight: 5 },
  { term: 'Pin Assignments', weight: 5 },
  { term: '引脚图', weight: 5 },
  { term: '管脚排列', weight: 5 },
  { term: 'Package', weight: 4 },
  { term: '封装', weight: 3 },
];

const VISION_TRANSCRIBE_PROMPT = `你是芯片数据手册图像转写员。请仔细阅读这张数据手册页面图片并按以下要求输出中文/原文混合转写结果：
1. 完整转写页面中的所有文字内容（保留原始数值、单位、型号、引脚编号与英文专有名词）。
2. 页面中的表格请转换为标准 Markdown 表格。
3. 若页面包含电路图（如典型应用电路、参考原理图）或引脚排列图/封装图，请给出结构化文字描述：
   - 列出图中所有器件及位号、标称元件值与单位；
   - 清晰描述各器件引脚之间的连接关系（含电源、地、网络名）；
   - 列出芯片引脚编号与对应引脚名称。
4. 任何模糊、被遮挡或不确定的文字、数字、引脚号或连线，严禁猜测，必须明确标注“看不清”。`;

function hashFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex').slice(0, 16);
}

function normalizePageList(pages) {
  if (!Array.isArray(pages)) return [];
  const set = new Set();
  for (const p of pages) {
    const n = Number(p);
    if (Number.isInteger(n) && n >= 1) set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function readVisionCache(cachePath, expectedHash) {
  if (!cachePath || !fs.existsSync(cachePath)) {
    return { pdfHash: expectedHash, pages: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (raw && raw.pdfHash === expectedHash && raw.pages && typeof raw.pages === 'object') {
      return raw;
    }
  } catch {
    // 缓存损坏时忽略并重建
  }
  return { pdfHash: expectedHash, pages: {} };
}

function writeVisionCache(cachePath, cacheObj) {
  if (!cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cacheObj, null, 2), 'utf8');
  } catch {
    // 写缓存失败不影响主流程返回
  }
}

/**
 * 逐页渲染 PDF 并调用视觉模型转写为文本
 *
 * @param {object} opts
 * @param {string} opts.pdfPath PDF 文件绝对路径
 * @param {number[]} opts.pages 需要转写的页码（1-based）
 * @param {Function} opts.rasterizePdf async ({ path, pages, dpi }) => [{ page, imagePath }]
 * @param {Function} opts.vision async ({ imagePath, prompt }) => string
 * @param {string} [opts.cacheDir] 缓存目录，默认 cache/datasheets
 * @param {AbortSignal} [opts.signal] 取消信号
 * @param {number} [opts.dpi=150] 渲染 DPI
 * @returns {Promise<Array<{ page: number, text: string, source: 'vision' }>>}
 */
async function transcribePages({
  pdfPath,
  pages,
  rasterizePdf,
  vision,
  cacheDir = DEFAULT_CACHE_DIR,
  signal,
  dpi = DEFAULT_DPI,
} = {}) {
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    throw new Error(`transcribePages 失败：PDF 文件不存在（${pdfPath || ''}）`);
  }
  if (typeof rasterizePdf !== 'function' || typeof vision !== 'function') {
    throw new Error('transcribePages 需要宿主注入 rasterizePdf 与 vision 函数');
  }

  const pageList = normalizePageList(pages);
  const results = [];
  const meta = {
    visionCalls: 0,
    cacheHits: 0,
    failedPages: [],
    pdfHash: null,
    cachePath: null,
  };

  if (pageList.length === 0) {
    Object.defineProperty(results, 'meta', { value: meta, enumerable: false });
    return results;
  }

  const pdfHash = hashFileSha256(pdfPath);
  const cachePath = cacheDir ? path.join(cacheDir, `${pdfHash}.vision.json`) : null;
  meta.pdfHash = pdfHash;
  meta.cachePath = cachePath;

  const cache = readVisionCache(cachePath, pdfHash);
  const missingPages = [];
  const pageTextMap = new Map();

  for (const p of pageList) {
    const cached = cache.pages[String(p)];
    if (cached && typeof cached.text === 'string' && cached.text.trim().length > 0) {
      pageTextMap.set(p, cached.text);
      meta.cacheHits += 1;
    } else {
      missingPages.push(p);
    }
  }

  if (missingPages.length > 0) {
    if (signal && signal.aborted) {
      const err = new Error('看图转写已取消');
      err.code = 'ABORTED';
      throw err;
    }

    let renderedList = [];
    try {
      const rawRendered = await rasterizePdf({
        path: pdfPath,
        pages: missingPages,
        dpi: Number(dpi) || DEFAULT_DPI,
      });
      renderedList = Array.isArray(rawRendered) ? rawRendered : [];
    } catch (err) {
      for (const p of missingPages) {
        meta.failedPages.push({ page: p, error: err?.message || String(err) });
      }
    }

    const imageByPage = new Map();
    for (const item of renderedList) {
      if (item && Number.isInteger(Number(item.page)) && item.imagePath) {
        imageByPage.set(Number(item.page), item.imagePath);
      }
    }

    let cacheDirty = false;
    for (const p of missingPages) {
      if (signal && signal.aborted) {
        if (cacheDirty) writeVisionCache(cachePath, cache);
        const err = new Error('看图转写已取消');
        err.code = 'ABORTED';
        throw err;
      }

      const imagePath = imageByPage.get(p);
      if (!imagePath) {
        if (!meta.failedPages.some((f) => f.page === p)) {
          meta.failedPages.push({ page: p, error: '未生成该页渲染图片' });
        }
        continue;
      }

      try {
        meta.visionCalls += 1;
        const reply = await vision({
          imagePath,
          prompt: VISION_TRANSCRIBE_PROMPT,
          page: p,
          signal,
        });
        const text = typeof reply === 'string' ? reply.trim() : String(reply?.text || '').trim();
        if (!text) {
          meta.failedPages.push({ page: p, error: '视觉模型返回空文本' });
          continue;
        }
        pageTextMap.set(p, text);
        cache.pages[String(p)] = {
          page: p,
          text,
          source: 'vision',
          updatedAt: new Date().toISOString(),
        };
        cacheDirty = true;
      } catch (err) {
        // 单页失败不影响其他页
        meta.failedPages.push({ page: p, error: err?.message || String(err) });
      }
    }

    if (cacheDirty) {
      writeVisionCache(cachePath, cache);
    }
  }

  for (const p of pageList) {
    if (pageTextMap.has(p)) {
      results.push({
        page: p,
        text: pageTextMap.get(p),
        source: 'vision',
      });
    }
  }

  Object.defineProperty(results, 'meta', { value: meta, enumerable: false });
  return results;
}

/**
 * 定位需要看图识别的页码
 * - 文本不足（< 500 字）或扫描件：返回全部页（上限 30 页，超出取前 30 并返回说明）
 * - 文本正常：用 findRelevantPages 找典型应用/引脚排列/封装等关键页（上限 6 页）
 *
 * @param {Array<{ page: number, text: string }>} pages 文本抽取得到的页面数组
 * @param {object} [options]
 * @param {boolean} [options.isScanned=false] 是否判定为扫描件
 * @param {number} [options.totalPages] PDF 总页数（扫描件抽不出页时可显式传入）
 * @param {number} [options.totalChars] 抽取到的总字数
 * @param {number} [options.maxKeyPages=6] 正常手册最大看图页数
 * @param {number} [options.maxScanPages=30] 扫描件最大看图页数
 * @returns {{ mode: 'full'|'key', pages: number[], totalPages: number, truncated: boolean, note?: string }}
 */
function findVisionPages(pages, options = {}) {
  const list = Array.isArray(pages) ? pages : [];
  const totalPages = Math.max(
    list.length,
    Number.isInteger(options.totalPages) && options.totalPages > 0 ? options.totalPages : 0
  );
  const totalChars =
    typeof options.totalChars === 'number'
      ? options.totalChars
      : list.reduce((sum, p) => sum + String(p?.text || '').length, 0);
  const maxKeyPages = Math.max(1, Number(options.maxKeyPages) || MAX_VISION_KEY_PAGES);
  const maxScanPages = Math.max(1, Number(options.maxScanPages) || MAX_VISION_SCAN_PAGES);

  const needFull = Boolean(options.isScanned) || totalChars < MIN_TEXT_CHARS_FOR_NORMAL;
  if (needFull) {
    const effectiveTotal = totalPages > 0 ? totalPages : list.length;
    const count = Math.min(effectiveTotal, maxScanPages);
    const selected = [];
    for (let i = 1; i <= count; i += 1) {
      selected.push(i);
    }
    const truncated = effectiveTotal > maxScanPages;
    return {
      mode: 'full',
      pages: selected,
      totalPages: effectiveTotal,
      truncated,
      ...(truncated
        ? { note: `手册共 ${effectiveTotal} 页，超出看图上限 ${maxScanPages} 页，已取前 ${maxScanPages} 页进行看图转写` }
        : {}),
    };
  }

  const found = findRelevantPages(list, VISION_KEY_PAGE_KEYWORDS, {
    topN: maxKeyPages,
    maxChars: Number.MAX_SAFE_INTEGER,
  });
  const keyPages = (found?.pages || [])
    .filter((p) => p && p.score > 0 && Number.isInteger(p.page) && p.page >= 1)
    .map((p) => p.page)
    .sort((a, b) => a - b);

  return {
    mode: 'key',
    pages: keyPages,
    totalPages: totalPages || list.length,
    truncated: false,
  };
}

module.exports = {
  transcribePages,
  findVisionPages,
  hashFileSha256,
  VISION_KEY_PAGE_KEYWORDS,
  VISION_TRANSCRIBE_PROMPT,
  MAX_VISION_KEY_PAGES,
  MAX_VISION_SCAN_PAGES,
};
