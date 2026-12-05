'use strict';

/**
 * 芯片手册下载与本地缓存（零依赖，内置 fetch）
 *
 * 约束：
 * - 只允许 https 协议（重定向目标也必须 https）
 * - 重定向次数上限默认 5
 * - 文件大小上限默认 30MB
 * - 超时默认 60s
 * - 缓存路径 <cacheDir>/<lcsc>.pdf（已有有效 PDF 时直接复用）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_MAX_BYTES = 30 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 60_000;

function isPdfBuffer(buf) {
  if (!buf || buf.length < 5) return false;
  // 允许极少数文件前面有 BOM 或空白
  const head = buf.subarray(0, Math.min(buf.length, 32)).toString('latin1');
  return head.includes('%PDF-');
}

function isHtmlResponse(contentType, buf) {
  if (/text\/html|application\/xhtml\+xml/i.test(String(contentType || ''))) {
    return true;
  }
  if (!buf || buf.length === 0) return false;
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  return /^<!doctype\s+html\b|^<html\b|^<head\b|^<body\b|^<iframe\b/i.test(head);
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2f;/gi, '/')
    .replace(/&#47;/gi, '/');
}

function normalizeCandidatePdfUrl(raw, baseUrl) {
  if (!raw) return null;
  let cleaned = decodeHtmlEntities(String(raw).trim())
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/');
  // 去掉首尾引号或括号
  cleaned = cleaned.replace(/^['"`(]+|['"`),;]+$/g, '').trim();
  if (!cleaned) return null;
  let parsed;
  try {
    parsed = baseUrl ? new URL(cleaned, baseUrl) : new URL(cleaned);
  } catch {
    return null;
  }
  if (!/\.pdf$/i.test(parsed.pathname)) {
    return null;
  }
  parsed.hash = '';
  return {
    url: parsed.toString(),
    protocol: parsed.protocol,
  };
}

/**
 * 从 HTML 页面中提取真实 PDF 链接（零依赖，仅接受 https）
 * 优先级：iframe/embed/object > a[href] > JSON 字段 / 全文 PDF URL
 *
 * @param {string} html HTML 文本
 * @param {string} [baseUrl] 用于解析相对路径的基准 URL
 * @returns {{ urls: string[], rejectedNonHttps: string[] }}
 */
function extractPdfUrlsFromHtml(html, baseUrl) {
  const text = String(html || '');
  const urls = [];
  const rejectedNonHttps = [];
  const seen = new Set();
  const seenRejected = new Set();

  const pushCandidate = (raw) => {
    const norm = normalizeCandidatePdfUrl(raw, baseUrl);
    if (!norm) return;
    if (norm.protocol !== 'https:') {
      if (!seenRejected.has(norm.url)) {
        seenRejected.add(norm.url);
        rejectedNonHttps.push(norm.url);
      }
      return;
    }
    if (!seen.has(norm.url)) {
      seen.add(norm.url);
      urls.push(norm.url);
    }
  };

  // 1. iframe / embed / object 的 src 或 data 属性
  const embedTagRe = /<(?:iframe|embed|object)\b[^>]*\b(?:src|data)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let m;
  while ((m = embedTagRe.exec(text)) !== null) {
    pushCandidate(m[1] || m[2] || m[3]);
  }

  // 2. a[href]
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  while ((m = anchorRe.exec(text)) !== null) {
    pushCandidate(m[1] || m[2] || m[3]);
  }

  // 3. JSON 字段及全文中的 PDF 链接（兼容 \/ 和 \u002F 转义）
  const unescaped = text.replace(/\\u002f/gi, '/').replace(/\\\//g, '/');
  const jsonFieldRe = /"(?:pdfUrl|pdf_url|datasheetUrl|datasheet_url|fileUrl|file_url|url|src|href)"\s*:\s*"([^"]+?\.pdf(?:[?#][^"]*)?)"/gi;
  while ((m = jsonFieldRe.exec(unescaped)) !== null) {
    pushCandidate(m[1]);
  }

  const rawUrlRe = /(?:https?:)?\/\/[^"'\s<>\\]+?\.pdf(?:\?[^"'\s<>\\#]*)?(?:#[^"'\s<>\\]*)?/gi;
  while ((m = rawUrlRe.exec(unescaped)) !== null) {
    pushCandidate(m[0]);
  }

  return { urls, rejectedNonHttps };
}

function sanitizeFilename(name) {
  return String(name || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function deriveCacheFilename(url, lcsc) {
  if (lcsc) {
    return `${sanitizeFilename(String(lcsc).trim().toUpperCase())}.pdf`;
  }
  const hash = crypto.createHash('sha256').update(String(url)).digest('hex').slice(0, 16);
  return `doc_${hash}.pdf`;
}

function validateHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return { ok: false, error: `无效的 URL: ${rawUrl}` };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: `只允许 https 协议，收到: ${parsed.protocol}` };
  }
  return { ok: true, url: parsed.toString() };
}

async function downloadHttpsOnce(url, { maxBytes, maxRedirects, timeoutMs, fetchImpl, accept }) {
  const check = validateHttpsUrl(url);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`下载超时（>${timeoutMs}ms）`)), timeoutMs);

  try {
    let currentUrl = check.url;
    let redirects = 0;
    let res = null;

    while (true) {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) lceda-agent/0.1',
          Accept: accept || 'application/pdf,text/html;q=0.9,*/*;q=0.8',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
        if (!loc) {
          return { ok: false, error: `收到重定向状态 ${res.status} 但缺少 Location 头`, status: res.status, finalUrl: currentUrl };
        }
        redirects += 1;
        if (redirects > maxRedirects) {
          return { ok: false, error: `重定向次数超过上限（>${maxRedirects}）`, status: res.status, finalUrl: currentUrl };
        }
        let nextUrl;
        try {
          nextUrl = new URL(loc, currentUrl).toString();
        } catch {
          return { ok: false, error: `无效的重定向地址: ${loc}`, status: res.status, finalUrl: currentUrl };
        }
        const nextCheck = validateHttpsUrl(nextUrl);
        if (!nextCheck.ok) {
          return { ok: false, error: `重定向目标不合规：${nextCheck.error}`, status: res.status, finalUrl: nextUrl };
        }
        currentUrl = nextCheck.url;
        continue;
      }
      break;
    }

    const contentType = res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '';
    if (!res.ok) {
      return {
        ok: false,
        error: `HTTP 请求失败（status=${res.status}）`,
        status: res.status,
        contentType,
        finalUrl: currentUrl,
      };
    }

    const contentLenHeader = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
    if (contentLenHeader) {
      const declaredLen = Number(contentLenHeader);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        return {
          ok: false,
          error: `文件大小（${declaredLen} B）超过上限（${maxBytes} B）`,
          status: res.status,
          contentType,
          finalUrl: currentUrl,
        };
      }
    }

    let buf;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          return {
            ok: false,
            error: `下载体积超过上限（>${maxBytes} B）`,
            status: res.status,
            contentType,
            finalUrl: currentUrl,
          };
        }
        chunks.push(chunk);
      }
      buf = Buffer.concat(chunks, total);
    } else {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        return {
          ok: false,
          error: `下载体积超过上限（>${maxBytes} B）`,
          status: res.status,
          contentType,
          finalUrl: currentUrl,
        };
      }
      buf = Buffer.from(ab);
    }

    return {
      ok: true,
      buf,
      status: res.status,
      contentType,
      redirects,
      finalUrl: currentUrl,
    };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || /超时/.test(String(err.message || '')));
    return {
      ok: false,
      error: isAbort ? `下载超时（>${timeoutMs}ms）` : `下载失败: ${err && err.message ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析芯片手册链接：若目标为 HTML（如立创商城落地页），提取其中真实 https PDF 链接
 *
 * @param {string} url 手册链接（仅允许 https）
 * @param {object} [options]
 */
async function resolveDatasheetUrl(url, options = {}) {
  const {
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = options;

  const check = validateHttpsUrl(url);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: '当前运行环境不支持 fetch' };
  }

  const first = await downloadHttpsOnce(check.url, {
    maxBytes,
    maxRedirects,
    timeoutMs,
    fetchImpl,
  });
  if (!first.ok) {
    return first;
  }

  if (isPdfBuffer(first.buf)) {
    return {
      ok: true,
      pdfUrl: first.finalUrl,
      finalUrl: first.finalUrl,
      resolvedFromHtml: false,
      redirects: first.redirects,
      contentType: first.contentType,
    };
  }

  if (isHtmlResponse(first.contentType, first.buf)) {
    const html = first.buf.toString('utf8');
    const { urls, rejectedNonHttps } = extractPdfUrlsFromHtml(html, first.finalUrl);
    if (urls.length === 0) {
      const suffix = rejectedNonHttps.length > 0 ? '（仅发现非 https 链接，已拒绝）' : '';
      return {
        ok: false,
        error: `立创页面未提供可直接下载的 PDF${suffix}`,
        status: first.status,
        contentType: first.contentType,
        finalUrl: first.finalUrl,
        rejectedNonHttps,
      };
    }
    return {
      ok: true,
      pdfUrl: urls[0],
      candidates: urls,
      finalUrl: first.finalUrl,
      resolvedFromHtml: true,
      redirects: first.redirects,
      contentType: first.contentType,
    };
  }

  return {
    ok: false,
    error: `返回内容不是 PDF 文件（content-type: ${first.contentType || 'unknown'}，bytes: ${first.buf.length}）`,
    status: first.status,
    contentType: first.contentType,
    finalUrl: first.finalUrl,
  };
}

/**
 * 下载芯片手册 PDF 并缓存到 cacheDir（遇到 HTML 落地页时自动解析真实 https PDF 链接再下载）
 *
 * @param {string} url 手册链接（仅允许 https）
 * @param {object} [options]
 * @param {string} [options.cacheDir] 缓存目录，默认 <cwd>/cache/datasheets
 * @param {string} [options.lcsc] 立创编号，用于命名 <lcsc>.pdf
 * @param {number} [options.maxBytes] 最大字节数，默认 30MB
 * @param {number} [options.maxRedirects] 最大重定向次数，默认 5
 * @param {number} [options.timeoutMs] 超时毫秒，默认 60000
 * @param {boolean} [options.force] 是否忽略已有缓存强制重下
 * @param {function} [options.fetchImpl] 可选 fetch 实现（单测注入）
 */
async function fetchDatasheet(url, options = {}) {
  const {
    cacheDir = path.resolve(process.cwd(), 'cache', 'datasheets'),
    lcsc = '',
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    force = false,
    fetchImpl = globalThis.fetch,
  } = options;

  const check = validateHttpsUrl(url);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: '当前运行环境不支持 fetch' };
  }

  const fileName = deriveCacheFilename(check.url, lcsc);
  const targetPath = path.join(cacheDir, fileName);

  // 命中本地缓存直接返回
  if (!force && fs.existsSync(targetPath)) {
    try {
      const stat = fs.statSync(targetPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= maxBytes) {
        const fd = fs.openSync(targetPath, 'r');
        const head = Buffer.alloc(32);
        try {
          fs.readSync(fd, head, 0, 32, 0);
        } finally {
          fs.closeSync(fd);
        }
        if (isPdfBuffer(head)) {
          return {
            ok: true,
            path: targetPath,
            bytes: stat.size,
            cached: true,
            finalUrl: check.url,
          };
        }
      }
    } catch {}
  }

  const first = await downloadHttpsOnce(check.url, {
    maxBytes,
    maxRedirects,
    timeoutMs,
    fetchImpl,
  });
  if (!first.ok) {
    return first;
  }

  let pdfBuf = null;
  let finalUrl = first.finalUrl;
  let totalRedirects = first.redirects;
  let resolvedFromHtml = false;

  if (isPdfBuffer(first.buf)) {
    pdfBuf = first.buf;
  } else if (isHtmlResponse(first.contentType, first.buf)) {
    const html = first.buf.toString('utf8');
    const { urls, rejectedNonHttps } = extractPdfUrlsFromHtml(html, first.finalUrl);
    if (urls.length === 0) {
      const suffix = rejectedNonHttps.length > 0 ? '（仅发现非 https 链接，已拒绝）' : '';
      return {
        ok: false,
        error: `立创页面未提供可直接下载的 PDF${suffix}`,
        status: first.status,
        contentType: first.contentType,
        finalUrl: first.finalUrl,
        rejectedNonHttps,
      };
    }

    let lastErr = '';
    for (const candidateUrl of urls.slice(0, 3)) {
      const sub = await downloadHttpsOnce(candidateUrl, {
        maxBytes,
        maxRedirects,
        timeoutMs,
        fetchImpl,
        accept: 'application/pdf,*/*;q=0.8',
      });
      if (!sub.ok) {
        lastErr = sub.error;
        continue;
      }
      if (!isPdfBuffer(sub.buf)) {
        lastErr = `候选链接返回非 PDF（content-type: ${sub.contentType || 'unknown'}）`;
        continue;
      }
      pdfBuf = sub.buf;
      finalUrl = sub.finalUrl;
      totalRedirects += sub.redirects;
      resolvedFromHtml = true;
      break;
    }

    if (!pdfBuf) {
      return {
        ok: false,
        error: `立创页面未提供可直接下载的 PDF（${lastErr || '候选链接校验失败'}）`,
        status: first.status,
        contentType: first.contentType,
        finalUrl: first.finalUrl,
      };
    }
  } else {
    return {
      ok: false,
      error: `返回内容不是 PDF 文件（content-type: ${first.contentType || 'unknown'}，bytes: ${first.buf.length}）`,
      status: first.status,
      contentType: first.contentType,
      finalUrl: first.finalUrl,
    };
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, pdfBuf);
  fs.renameSync(tmpPath, targetPath);

  return {
    ok: true,
    path: targetPath,
    bytes: pdfBuf.length,
    cached: false,
    redirects: totalRedirects,
    finalUrl,
    resolvedFromHtml,
    ...(resolvedFromHtml ? { sourceUrl: check.url } : {}),
  };
}

module.exports = {
  fetchDatasheet,
  resolveDatasheetUrl,
  extractPdfUrlsFromHtml,
  validateHttpsUrl,
  isPdfBuffer,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
};
