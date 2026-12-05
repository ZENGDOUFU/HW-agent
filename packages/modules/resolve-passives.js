'use strict';

/**
 * 实时被动件选料与两阶段预解析（packages/modules/resolve-passives.js）
 *
 * 策略：
 * 1. 静态基础库表（passives.js）优先命中；
 * 2. 本地缓存（cache/passives.json，键 kind|value|package）次之；
 * 3. 若有活动 EDA 会话（driver + sessionId），通过 lib_Device.batchSearchDevices
 *    （降级 lib_Device.search）实时搜索，按：值最接近 → Basic Part 优先 → 库存多者 排序并写缓存；
 * 4. 无会话时仅使用静态表（与已有缓存），查不到返回清晰错误。
 */

const fs = require('node:fs');
const path = require('node:path');
const { parsePassiveValue, pickPassive } = require('./passives');
const { evalCalcMap } = require('./safe-expr');
const { renderValueTemplate } = require('./json-module');

const DEFAULT_CACHE_PATH = path.resolve(__dirname, '..', '..', 'cache', 'passives.json');

const PASSIVE_KINDS = new Set(['resistor', 'capacitor', 'inductor', 'diode']);

/**
 * 解析电感值（支持 nH / uH / µH / mH / H，返回 H）
 */
function parseInductanceValue(input) {
  if (typeof input === 'number') {
    return Number.isFinite(input) && input > 0 ? input : null;
  }
  if (typeof input !== 'string') return null;
  const s = input.trim().replace(/\s+/g, '');
  if (!s) return null;
  if (/^[0-9]+(\.[0-9]+)?(e[+-]?[0-9]+)?$/i.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const m = s.match(/^([0-9]+(?:\.[0-9]+)?)(n|u|μ|µ|m)?H?$/i);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = (m[2] || '').toLowerCase();
  const mult =
    unit === 'n' ? 1e-9
    : unit === 'u' || unit === 'μ' || unit === 'µ' ? 1e-6
    : unit === 'm' ? 1e-3
    : 1;
  return Number.isFinite(num * mult) && num * mult > 0 ? num * mult : null;
}

/**
 * 统一解析目标值：电阻(Ω) / 电容(F) / 电感(H) 返回数值，二极管返回大写型号字符串
 */
function parseTargetValue(value, kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (k === 'resistor' || k === 'capacitor') {
    return parsePassiveValue(value, k);
  }
  if (k === 'inductor') {
    return parseInductanceValue(value);
  }
  if (k === 'diode') {
    const s = String(value || '').trim();
    return s ? s.toUpperCase() : null;
  }
  return null;
}

/**
 * 格式化标称值用于搜索关键词与显示标签
 */
function formatValueForSearch(value, kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (k === 'diode') return String(value || '').trim();
  const num = parseTargetValue(value, k);
  if (num === null) return String(value || '').trim();

  if (k === 'resistor') {
    if (num === 0) return '0R';
    if (num >= 1e6) return `${+(num / 1e6).toPrecision(4)}M`;
    if (num >= 1e3) return `${+(num / 1e3).toPrecision(4)}k`;
    if (num < 1) return `${+(num * 1e3).toPrecision(4)}mR`;
    return `${+num.toPrecision(4)}R`;
  }
  if (k === 'capacitor') {
    if (num >= 1e-3) return `${+(num * 1e3).toPrecision(4)}mF`;
    if (num >= 1e-6) return `${+(num * 1e6).toPrecision(4)}uF`;
    if (num >= 1e-9) return `${+(num * 1e9).toPrecision(4)}nF`;
    return `${+(num * 1e12).toPrecision(4)}pF`;
  }
  if (k === 'inductor') {
    if (num >= 1e-3) return `${+(num * 1e3).toPrecision(4)}mH`;
    if (num >= 1e-6) return `${+(num * 1e6).toPrecision(4)}uH`;
    return `${+(num * 1e9).toPrecision(4)}nH`;
  }
  return String(value || '').trim();
}

/**
 * 生成缓存键：kind|value|package
 */
function makePassiveCacheKey({ kind, value, package: pkg = '' } = {}) {
  const normKind = String(kind || '').trim().toLowerCase();
  const normPkg = String(pkg || (normKind === 'diode' ? '' : '0603')).trim().toUpperCase();
  const parsed = parseTargetValue(value, normKind);
  const normVal = parsed !== null ? String(parsed) : String(value || '').trim().toUpperCase();
  return `${normKind}|${normVal}|${normPkg}`;
}

function loadPassiveCache(cachePath = DEFAULT_CACHE_PATH) {
  try {
    if (!fs.existsSync(cachePath)) return {};
    const raw = fs.readFileSync(cachePath, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function savePassiveCache(cacheObj, cachePath = DEFAULT_CACHE_PATH) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cacheObj, null, 2), 'utf8');
  } catch {
    // 缓存写盘失败不阻断主流程
  }
}

/**
 * 从候选器件对象中提取统一字段
 */
function extractCandidateInfo(dev) {
  if (!dev || typeof dev !== 'object') return null;
  const op = dev.otherProperty && typeof dev.otherProperty === 'object' ? dev.otherProperty : {};
  const lcsc = String(
    op['Supplier Part'] || dev.supplierId || dev.lcsc || op.LCSC || ''
  ).trim().toUpperCase();
  if (!/^C\d+$/.test(lcsc)) return null;

  const name = String(dev.displayTitle || dev.name || dev.title || op['Manufacturer Part'] || lcsc).trim();
  const partClassRaw = String(op['JLCPCB Part Class'] || dev.partClass || '').trim();
  const isBasic = /basic/i.test(partClassRaw);
  const partClass = partClassRaw || (isBasic ? 'Basic Part' : 'Extended Part');

  const stockRaw = op.Stock ?? op.stock ?? dev.stock ?? dev.inventory ?? 0;
  const stock = Number.isFinite(Number(stockRaw)) ? Number(stockRaw) : 0;

  const pkg = String(
    op['Supplier Footprint'] ||
    op.Package ||
    op.Footprint ||
    (dev.footprint && (dev.footprint.displayTitle || dev.footprint.name)) ||
    dev.package ||
    ''
  ).trim();

  const desc = String(dev.description || op.Description || '').trim();

  return { lcsc, name, partClass, isBasic, stock, package: pkg, desc, otherProperty: op };
}

/**
 * 从候选器件属性与标题中提取数值（电阻 Ω / 电容 F / 电感 H）
 */
function extractCandidateNumericValue(cand, kind) {
  const op = cand.otherProperty || {};
  const propKeys =
    kind === 'resistor' ? ['Resistance', 'Value', '阻值']
    : kind === 'capacitor' ? ['Capacitance', 'Value', '容值']
    : kind === 'inductor' ? ['Inductance', 'Value', '感值']
    : [];

  for (const k of propKeys) {
    if (op[k] !== undefined && op[k] !== null && String(op[k]).trim()) {
      const v = parseTargetValue(String(op[k]).trim(), kind);
      if (v !== null) return v;
    }
  }

  // 从名称/描述中正则提取
  const text = `${cand.name} ${cand.desc}`;
  if (kind === 'resistor') {
    const m = text.match(/(?:^|[\s_\-,])([0-9]+(?:\.[0-9]+)?)\s*(mΩ|mR|kΩ|KΩ|MΩ|GΩ|Ω|k|K|M|R)(?:$|[\s_\-,±%])/);
    if (m) {
      const v = parseTargetValue(`${m[1]}${m[2]}`, 'resistor');
      if (v !== null) return v;
    }
  } else if (kind === 'capacitor') {
    const m = text.match(/(?:^|[\s_\-,])([0-9]+(?:\.[0-9]+)?)\s*(pF|nF|uF|μF|µF|mF)/i);
    if (m) {
      const v = parseTargetValue(`${m[1]}${m[2]}`, 'capacitor');
      if (v !== null) return v;
    }
  } else if (kind === 'inductor') {
    const m = text.match(/(?:^|[\s_\-,])([0-9]+(?:\.[0-9]+)?)\s*(nH|uH|μH|µH|mH)/i);
    if (m) {
      const v = parseTargetValue(`${m[1]}${m[2]}`, 'inductor');
      if (v !== null) return v;
    }
  }
  return null;
}

/**
 * 判断候选是否匹配目标封装
 */
function matchesPackage(cand, targetPkg) {
  if (!targetPkg) return true;
  const hay = `${cand.package} ${cand.name} ${cand.desc}`.toUpperCase();
  const needle = targetPkg.toUpperCase();
  return hay.includes(needle);
}

/**
 * 对候选列表排序并选出最优项
 */
function pickBestCandidate(rawDevices, { kind, value, package: pkg = '', maxErrorPct = 20 }) {
  const target = parseTargetValue(value, kind);
  const normPkg = String(pkg || '').trim().toUpperCase();
  const seen = new Set();
  const scored = [];

  for (const dev of rawDevices || []) {
    const cand = extractCandidateInfo(dev);
    if (!cand || seen.has(cand.lcsc)) continue;
    seen.add(cand.lcsc);

    const pkgMatch = matchesPackage(cand, normPkg);

    if (kind === 'diode') {
      const hay = `${cand.name} ${cand.desc}`.toUpperCase();
      const targetStr = String(target || value || '').trim().toUpperCase();
      const exactMatch = targetStr && hay.includes(targetStr);
      if (!exactMatch && scored.length > 0) {
        // 允许非精确匹配作为保底，但排在后面
      }
      scored.push({
        cand,
        errorPct: exactMatch ? 0 : 10,
        pkgMatch,
        exactMatch,
        matchedValue: cand.name,
      });
      continue;
    }

    const candVal = extractCandidateNumericValue(cand, kind);
    if (candVal === null || target === null) continue;
    let relErr;
    if (target === 0) {
      relErr = candVal === 0 ? 0 : Infinity;
    } else {
      relErr = Math.abs(candVal - target) / target;
    }
    const errorPct = Number((relErr * 100).toFixed(4));
    if (errorPct > maxErrorPct) continue;

    scored.push({
      cand,
      errorPct,
      pkgMatch,
      exactMatch: errorPct === 0,
      matchedValue: candVal,
    });
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => {
    // 1. 封装匹配优先
    if (a.pkgMatch !== b.pkgMatch) return a.pkgMatch ? -1 : 1;
    // 2. 值最接近优先（误差差超过 0.01% 时按误差排）
    if (Math.abs(a.errorPct - b.errorPct) > 0.01) return a.errorPct - b.errorPct;
    // 3. Basic Part 优先
    if (a.cand.isBasic !== b.cand.isBasic) return a.cand.isBasic ? -1 : 1;
    // 4. 库存多者优先
    return (b.cand.stock || 0) - (a.cand.stock || 0);
  });

  const best = scored[0];
  return {
    ok: true,
    lcsc: best.cand.lcsc,
    name: best.cand.name,
    partClass: best.cand.partClass,
    package: best.cand.package || normPkg,
    stock: best.cand.stock,
    errorPct: best.errorPct,
    label: formatValueForSearch(value, kind),
    matchedValue: best.matchedValue,
    source: 'live',
  };
}

/**
 * 构造搜索词（纯参数 + 封装，立创系统库命中率最高）
 */
function buildSearchQuery({ kind, value, package: pkg = '' }) {
  const valStr = formatValueForSearch(value, kind);
  const normPkg = String(pkg || '').trim();
  return [valStr, normPkg].filter(Boolean).join(' ').trim();
}

/**
 * 通过 lib_Device 批量实时搜索候选器件（带冷启动 DOCUMENT_NOT_READY 重试）
 */
async function searchLiveDevices({ driver, sessionId, items }) {
  const queries = items.map((it) => ({
    wd: buildSearchQuery(it),
    limit: 15,
  }));

  // 优先使用 batchSearchDevices（一次往返拿详情，不受冷启动库列表窗口影响）
  try {
    const code = `const queries = ${JSON.stringify(queries)};\nreturn await eda.lib_Device.batchSearchDevices({ uid: 'lcsc', queries });`;
    const resp = await driver.invoke(sessionId, { code });
    const groups = Array.isArray(resp) ? resp : Array.isArray(resp?.value) ? resp.value : null;
    if (Array.isArray(groups)) {
      const byWd = new Map();
      for (const g of groups) {
        if (g && typeof g.wd === 'string') {
          byWd.set(g.wd, Array.isArray(g.devices) ? g.devices : []);
        }
      }
      return queries.map((q) => byWd.get(q.wd) || []);
    }
  } catch {
    // 降级到 lib_Device.search
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  for (const q of queries) {
    let list = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const code = `return await eda.lib_Device.search(${JSON.stringify(q.wd)}, undefined, undefined, undefined, 15, 1);`;
        const resp = await driver.invoke(sessionId, { code });
        list = Array.isArray(resp) ? resp : Array.isArray(resp?.value) ? resp.value : [];
        break;
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        if (/DOCUMENT_NOT_READY|尚未初始化|未就绪/i.test(msg) && attempt < 3) {
          await sleep(1500);
          continue;
        }
        list = [];
        break;
      }
    }
    results.push(list);
  }
  return results;
}

/**
 * 实时被动件选料
 * @param {{ driver?: object, sessionId?: string, items: Array<{ kind: string, value: number|string, package?: string, tolerance?: number }>, cachePath?: string, useCache?: boolean, maxErrorPct?: number }} opts
 * @returns {Promise<Array<{ ok: boolean, key: string, lcsc?: string, name?: string, partClass?: string, errorPct?: number, label?: string, package?: string, stock?: number, source?: string, error?: string }>>}
 */
async function resolvePassives({
  driver = null,
  sessionId = null,
  items = [],
  cachePath = DEFAULT_CACHE_PATH,
  useCache = true,
  maxErrorPct = 20,
} = {}) {
  const cache = useCache ? loadPassiveCache(cachePath) : {};
  let cacheDirty = false;

  const results = new Array(items.length);
  const pendingIndices = [];
  const pendingItems = [];

  for (let i = 0; i < items.length; i++) {
    const raw = items[i] || {};
    const kind = String(raw.kind || '').trim().toLowerCase();
    const pkg = String(raw.package || (kind === 'diode' ? '' : '0603')).trim().toUpperCase();
    const key = makePassiveCacheKey({ kind, value: raw.value, package: pkg });
    const staticTol = typeof raw.tolerance === 'number' && Number.isFinite(raw.tolerance) ? raw.tolerance : 5;

    // 1. 静态表优先
    if (kind === 'resistor' || kind === 'capacitor') {
      const picked = pickPassive({ kind, value: raw.value, package: pkg });
      if (picked.ok && picked.errorPct <= staticTol) {
        results[i] = {
          ok: true,
          key,
          lcsc: picked.lcsc,
          name: picked.name,
          partClass: 'Basic Part',
          package: picked.package,
          label: picked.label,
          errorPct: picked.errorPct,
          matchedValue: picked.matchedValue,
          source: 'static',
        };
        continue;
      }
    }

    // 2. 缓存命中
    if (useCache && cache[key] && cache[key].lcsc) {
      results[i] = {
        ok: true,
        key,
        ...cache[key],
        source: 'cache',
      };
      continue;
    }

    // 3. 待实时搜索
    pendingIndices.push(i);
    pendingItems.push({ kind, value: raw.value, package: pkg, key, maxErrorPct: raw.tolerance ?? maxErrorPct });
  }

  if (pendingItems.length > 0) {
    if (!driver || !sessionId) {
      for (let j = 0; j < pendingItems.length; j++) {
        const idx = pendingIndices[j];
        const it = pendingItems[j];
        results[idx] = {
          ok: false,
          key: it.key,
          error: `无活动 EDA 会话且静态基础库表中未找到 ${it.package || '(默认封装)'} ${it.kind} "${it.value}"，请先打开会话调用 prepareModuleParts 或显式指定 lcsc`,
        };
      }
    } else {
      const liveGroups = await searchLiveDevices({ driver, sessionId, items: pendingItems });
      for (let j = 0; j < pendingItems.length; j++) {
        const idx = pendingIndices[j];
        const it = pendingItems[j];
        const best = pickBestCandidate(liveGroups[j], it);
        if (best) {
          results[idx] = { ...best, key: it.key };
          if (useCache) {
            cache[it.key] = {
              lcsc: best.lcsc,
              name: best.name,
              partClass: best.partClass,
              package: best.package,
              stock: best.stock,
              errorPct: best.errorPct,
              label: best.label,
              matchedValue: best.matchedValue,
              cachedAt: new Date().toISOString(),
            };
            cacheDirty = true;
          }
        } else {
          results[idx] = {
            ok: false,
            key: it.key,
            error: `立创器件库实时搜索未找到匹配的 ${it.package || '(任意封装)'} ${it.kind} "${it.value}"`,
          };
        }
      }
    }
  }

  if (cacheDirty && useCache) {
    savePassiveCache(cache, cachePath);
  }

  return results;
}

/**
 * 收集 plan 中声明式模块的所有被动件选料需求
 */
function collectPassiveNeeds(plan, moduleMap) {
  const needs = [];
  const seenKeys = new Set();
  if (!plan || !Array.isArray(plan.modules)) return needs;

  for (const item of plan.modules) {
    const mod = moduleMap.get(item.id);
    if (!mod || !mod.raw || !Array.isArray(mod.raw.components)) continue;
    const json = mod.raw;

    const mergedParams = {};
    for (const [k, def] of Object.entries(json.params || {})) {
      mergedParams[k] = item.params && item.params[k] !== undefined ? item.params[k] : def.default;
    }
    const calcValues = evalCalcMap(json.calc || {}, mergedParams);

    for (const comp of json.components) {
      const hasLcsc = typeof comp.lcsc === 'string' && comp.lcsc.trim().length > 0;
      if (hasLcsc) continue;
      const kind = String(comp.kind || '').trim().toLowerCase();
      if (!PASSIVE_KINDS.has(kind)) continue;

      const value = renderValueTemplate(comp.value, { params: mergedParams, calc: calcValues });
      const pkg = comp.package || (kind === 'diode' ? '' : '0603');
      const key = makePassiveCacheKey({ kind, value, package: pkg });
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      needs.push({
        kind,
        value,
        package: pkg,
        tolerance: comp.tolerance,
        key,
        moduleId: mod.id,
        inst: item.inst,
        role: comp.role,
      });
    }
  }
  return needs;
}

module.exports = {
  DEFAULT_CACHE_PATH,
  PASSIVE_KINDS,
  parseInductanceValue,
  parseTargetValue,
  formatValueForSearch,
  makePassiveCacheKey,
  loadPassiveCache,
  savePassiveCache,
  extractCandidateInfo,
  pickBestCandidate,
  resolvePassives,
  collectPassiveNeeds,
};
