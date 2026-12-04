'use strict';

/**
 * 从 lib_Device.getByLcscIds 返回的器件对象中提取可用字段；
 * 拿不到的字段统一写 "未获取"，不编造。
 */
function summarizeDevice(lcsc, raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      lcsc,
      exists: false,
      name: '未获取',
      manufacturer: '未获取',
      manufacturerPart: '未获取',
      footprint: '未获取',
      stock: '未获取',
      smtClass: '未获取',
    };
  }

  const other = raw.otherProperty && typeof raw.otherProperty === 'object' ? raw.otherProperty : {};
  const stockVal =
    raw.stock ?? raw.inventory ?? other.stock ?? other.inventory ?? other['Stock'] ?? other['库存'];
  const smtVal =
    other['JLCPCB Part Class'] ??
    other.jlcpcbPartClass ??
    other.smt ??
    raw.smt ??
    raw.partClass;

  return {
    lcsc,
    exists: true,
    name: raw.name || other['LCSC Part Name'] || '未获取',
    manufacturer: raw.manufacturer || other.Manufacturer || other.manufacturer || '未获取',
    manufacturerPart: raw.manufacturerId || other['Manufacturer Part'] || other.manufacturerPart || '未获取',
    footprint: raw.footprintName || other['Supplier Footprint'] || other.footprint || '未获取',
    stock: stockVal !== undefined && stockVal !== null && stockVal !== '' ? stockVal : '未获取',
    smtClass: smtVal !== undefined && smtVal !== null && smtVal !== '' ? smtVal : '未获取',
  };
}

/**
 * 检查 IR 中所有料号：
 * 优先复用编译阶段已通过 getByLcscIds 查回的 rawDeviceMap；
 * 若未传入，则在 session 内调用 eda.lib_Device.getByLcscIds 查询。
 */
async function checkParts({ driver, sessionId, ir, rawDeviceMap }) {
  const uniqueLcsc = [...new Set(ir.components.map((c) => c.lcsc))];
  let map = rawDeviceMap;

  if (!map) {
    const res = await driver.invoke(sessionId, {
      code: `
const ids = (__CLI__.args && __CLI__.args.lcscIds) || [];
const devices = await eda.lib_Device.getByLcscIds(ids);
const out = {};
for (const d of devices || []) {
  const code = d?.otherProperty?.supplierId || d?.supplierId || d?.lcscId;
  if (code) out[String(code).toUpperCase()] = d;
}
if (Object.keys(out).length < ids.length && Array.isArray(devices)) {
  ids.forEach((code, idx) => {
    const key = String(code).toUpperCase();
    if (!out[key] && devices[idx]) out[key] = devices[idx];
  });
}
return out;
`,
      args: { lcscIds: uniqueLcsc },
      timeoutMs: 60_000,
    });
    map = res.value || {};
  }

  const items = uniqueLcsc.map((lcsc) => summarizeDevice(lcsc, map[lcsc]));
  const missing = items.filter((i) => !i.exists).map((i) => i.lcsc);

  return {
    ok: missing.length === 0,
    totalUnique: items.length,
    missing,
    items,
  };
}

module.exports = {
  summarizeDevice,
  checkParts,
};
