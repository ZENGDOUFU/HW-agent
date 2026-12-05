'use strict';

/**
 * 器件查询与引脚真值读取（基于 packages/lceda 驱动）
 *
 * 1. getPartInfo: 按立创编号（lib_Device.getByLcscIds）或关键词（lib_Device.search）查料
 * 2. getPinTruth: 优先用 lib_Symbol.getGeometry 直接读符号引脚，不可用时降级到临时工程 + sch_SourcePin.getGeometry
 */

const LCSC_RE = /^C\d+$/i;

function normalizeLcsc(id) {
  return String(id || '').trim().toUpperCase();
}

/**
 * 将 lib_Device.getByLcscIds / lib_Device.search 返回的原始对象归一化为统一结构
 */
function normalizePartRecord(raw, fallbackLcsc = '') {
  if (!raw || typeof raw !== 'object') return null;
  const op = raw.otherProperty && typeof raw.otherProperty === 'object' ? raw.otherProperty : {};
  const lcsc = normalizeLcsc(op['Supplier Part'] || raw.supplierId || fallbackLcsc);
  const name = String(raw.name || op['Manufacturer Part'] || op['LCSC Part Name'] || '').trim();
  const manufacturer = String(op['Manufacturer'] || raw.manufacturer || '').trim();
  const datasheetUrl = String(op['Datasheet'] || raw.datasheet || '').trim();
  const pkg = String(op['Supplier Footprint'] || raw.footprintName || raw.model3DName || '').trim();
  const partClass = String(op['JLCPCB Part Class'] || '').trim();
  const description = String(raw.description || op['Description'] || op['LCSC Part Name'] || '').trim();
  const symbolUuid = String(raw.symbolUuid || (raw.symbol && raw.symbol.uuid) || op['Symbol'] || '').trim();
  const libraryUuid = String(
    (raw.symbol && raw.symbol.libraryUuid) || raw.libraryUuid || ''
  ).trim();
  const footprintUuid = String(raw.footprintUuid || (raw.footprint && raw.footprint.uuid) || op['Footprint'] || '').trim();

  return {
    lcsc,
    name,
    manufacturer,
    datasheetUrl,
    package: pkg,
    partClass,
    description,
    symbolUuid,
    libraryUuid,
    footprintUuid,
    raw,
  };
}

/**
 * 在已有会话或临时会话内执行 fn(sessionId)
 */
async function withSession(driver, sessionId, fn) {
  if (sessionId) {
    return fn(sessionId);
  }
  if (!driver || typeof driver.open !== 'function') {
    throw new Error('需要提供有效的 driver 实例');
  }
  const opened = await driver.open({ headless: true });
  const sid = opened && opened.sessionId;
  if (!sid) {
    throw new Error('driver.open 未返回 sessionId');
  }
  try {
    return await fn(sid);
  } finally {
    try {
      await driver.close(sid, { destroy: true });
    } catch {}
  }
}

/**
 * 按关键词搜索器件，返回前 limit 个候选（默认 5）
 */
async function searchParts({ driver, sessionId, query, limit = 5, timeoutMs = 30_000 } = {}) {
  const q = String(query || '').trim();
  if (!q) {
    throw new Error('searchParts 需要提供非空 query');
  }
  const maxItems = Math.max(1, Math.min(20, Number(limit) || 5));

  return withSession(driver, sessionId, async (sid) => {
    const code = `
      const query = ${JSON.stringify(q)};
      const limit = ${maxItems};
      let lastErr = null;
      for (let i = 0; i < 4; i++) {
        try {
          const list = await eda.lib_Device.search(query, undefined, undefined, undefined, limit, 1);
          return Array.isArray(list) ? list : [];
        } catch (err) {
          lastErr = err;
          const msg = String(err && err.message || err || '');
          if (/尚未初始化|DOCUMENT_NOT_READY|not ready/i.test(msg) && i < 3) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error('search 失败');
    `;
    const env = await driver.invoke(sid, { code, timeoutMs });
    const list = Array.isArray(env && env.value) ? env.value : [];
    return list.slice(0, maxItems).map((item) => {
      const p = normalizePartRecord(item);
      return {
        lcsc: p.lcsc,
        name: p.name,
        package: p.package,
        partClass: p.partClass,
        manufacturer: p.manufacturer,
        datasheetUrl: p.datasheetUrl,
        description: p.description,
      };
    });
  });
}

/**
 * 查询单个器件信息：
 * - 传入 lcsc（如 'C16581'）时直接调 lib_Device.getByLcscIds
 * - 传入非 C 编号关键词（通过 lcsc 或 query）时调 lib_Device.search 返回前 5 候选并取首条详情
 */
async function getPartInfo({ driver, sessionId, lcsc, query, timeoutMs = 30_000 } = {}) {
  const input = String(lcsc || query || '').trim();
  if (!input) {
    throw new Error('getPartInfo 需要提供 lcsc 或 query');
  }

  return withSession(driver, sessionId, async (sid) => {
    if (LCSC_RE.test(input)) {
      const normId = normalizeLcsc(input);
      const code = `
        const devs = await eda.lib_Device.getByLcscIds([${JSON.stringify(normId)}]);
        return Array.isArray(devs) ? devs : [];
      `;
      const env = await driver.invoke(sid, { code, timeoutMs });
      const devs = Array.isArray(env && env.value) ? env.value : [];
      const first = devs[0] || null;
      if (!first) {
        return null;
      }
      return normalizePartRecord(first, normId);
    }

    // 关键词模式：返回前 5 候选，并尝试用最匹配候选的 C 编号拉取完整信息
    const candidates = await searchParts({ driver, sessionId: sid, query: input, limit: 5, timeoutMs });
    if (candidates.length === 0) {
      return {
        lcsc: '',
        name: '',
        manufacturer: '',
        datasheetUrl: '',
        package: '',
        partClass: '',
        description: '',
        candidates: [],
      };
    }

    const best = candidates.find((c) => LCSC_RE.test(c.lcsc)) || candidates[0];
    let detail = null;
    if (best && LCSC_RE.test(best.lcsc)) {
      try {
        detail = await getPartInfo({ driver, sessionId: sid, lcsc: best.lcsc, timeoutMs });
      } catch {}
    }

    if (detail) {
      return { ...detail, candidates };
    }
    return {
      ...best,
      symbolUuid: '',
      libraryUuid: '',
      footprintUuid: '',
      candidates,
    };
  });
}

/**
 * 自然排序引脚号（数字引脚在前按数值排，字母引脚如 EP/NC 在后按字典序）
 */
function sortPins(pins) {
  return [...pins].sort((a, b) => {
    const na = Number(a.number);
    const nb = Number(b.number);
    const aIsNum = Number.isFinite(na) && String(na) === String(a.number).trim();
    const bIsNum = Number.isFinite(nb) && String(nb) === String(b.number).trim();
    if (aIsNum && bIsNum) return na - nb;
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return String(a.number).localeCompare(String(b.number));
  });
}

/**
 * 读取器件引脚真值：
 * 1. 优先用 lib_Symbol.getGeometry(symbolUuid, libraryUuid) 直接读取（无需建工程）
 * 2. 不可用时降级到临时工程放置器件 + sch_SourcePin.getGeometry，结束删除临时工程
 */
async function getPinTruth({ driver, sessionId, lcsc, timeoutMs = 45_000 } = {}) {
  const normId = normalizeLcsc(lcsc);
  if (!LCSC_RE.test(normId)) {
    throw new Error(`getPinTruth 需要有效的立创编号（如 C16581），收到: ${lcsc}`);
  }

  return withSession(driver, sessionId, async (sid) => {
    const code = `
      const lcsc = ${JSON.stringify(normId)};
      const devs = await eda.lib_Device.getByLcscIds([lcsc]);
      const dev = Array.isArray(devs) ? devs[0] : null;
      if (!dev) {
        return { ok: false, error: '未在系统库找到器件: ' + lcsc };
      }
      const symbolUuid = dev.symbolUuid || (dev.symbol && dev.symbol.uuid) || (dev.otherProperty && dev.otherProperty.Symbol);
      const libraryUuid = (dev.symbol && dev.symbol.libraryUuid) || dev.libraryUuid;

      // 优先路径：直接调 lib_Symbol.getGeometry
      if (symbolUuid && libraryUuid && eda.lib_Symbol && typeof eda.lib_Symbol.getGeometry === 'function') {
        try {
          const geo = await eda.lib_Symbol.getGeometry(symbolUuid, libraryUuid);
          if (geo && Array.isArray(geo.pins) && geo.pins.length > 0) {
            return {
              ok: true,
              source: 'lib_Symbol.getGeometry',
              pins: geo.pins.map((p) => ({
                number: String(p.pinNumber != null ? p.pinNumber : ''),
                name: String(p.pinName != null ? p.pinName : ''),
                type: p.direction && p.direction !== 'Undefined' ? String(p.direction) : undefined,
                side: p.side ? String(p.side) : undefined,
              })),
            };
          }
        } catch {}
      }

      // 降级路径：建临时工程放置器件后 sch_SourcePin.getGeometry 回读，结束删除临时工程
      let projUuid = null;
      try {
        const tmpName = 'tmp_pintruth_' + lcsc + '_' + Date.now();
        projUuid = await eda.dmt_Project.createProject({
          projectName: tmpName,
          friendlyName: tmpName,
          description: 'temporary project for pin truth inspection',
        });
        if (!projUuid) {
          return { ok: false, error: '创建临时工程失败' };
        }
        const openOk = await eda.dmt_Project.openProject(projUuid);
        if (!openOk) {
          return { ok: false, error: '打开临时工程失败' };
        }
        const schList = await eda.dmt_Schematic.getAllSchematicsInfo();
        const schUuid = schList && schList[0] && schList[0].uuid;
        const pageList = schUuid ? await eda.dmt_Schematic.getAllSchematicPagesInfo(schUuid) : [];
        const pageUuid = pageList && pageList[0] && pageList[0].uuid;
        if (!schUuid || !pageUuid) {
          return { ok: false, error: '临时工程缺少原理图页' };
        }
        const ctx = { schematicUuid: schUuid, schematicPageUuid: pageUuid };
        const addRes = await eda.sch_SourcePrimitiveComponent.add({
          ...ctx,
          device: { uuid: dev.uuid, libraryUuid: dev.libraryUuid },
          x: 0,
          y: 0,
        });
        if (!addRes || !addRes.ok || !addRes.value) {
          return { ok: false, error: '放置器件失败: ' + JSON.stringify(addRes && addRes.error) };
        }
        const pid = addRes.value.primitiveId || addRes.value.id;
        const geoRes = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pid });
        if (!geoRes || !geoRes.ok || !Array.isArray(geoRes.value)) {
          return { ok: false, error: 'sch_SourcePin.getGeometry 失败: ' + JSON.stringify(geoRes && geoRes.error) };
        }
        return {
          ok: true,
          source: 'sch_SourcePin.getGeometry',
          pins: geoRes.value.map((p) => ({
            number: String(p.pinNumber != null ? p.pinNumber : (p.number != null ? p.number : '')),
            name: String(p.pinName != null ? p.pinName : (p.name != null ? p.name : '')),
            type: p.direction && p.direction !== 'Undefined' ? String(p.direction) : undefined,
            side: p.side ? String(p.side) : undefined,
          })),
        };
      } finally {
        if (projUuid && eda.dmt_Project && typeof eda.dmt_Project.deleteProject === 'function') {
          try {
            await eda.dmt_Project.deleteProject(projUuid);
          } catch {}
        }
      }
    `;

    const env = await driver.invoke(sid, { code, timeoutMs });
    const val = env && env.value;
    if (!val || !val.ok) {
      throw new Error((val && val.error) || `读取 ${normId} 引脚真值失败`);
    }
    return {
      lcsc: normId,
      source: val.source,
      pins: sortPins(val.pins || []),
    };
  });
}

module.exports = {
  getPartInfo,
  searchParts,
  getPinTruth,
  normalizePartRecord,
  sortPins,
};
