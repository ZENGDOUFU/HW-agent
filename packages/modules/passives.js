'use strict';

/**
 * 立创基础库（JLCPCB Basic Part）常用被动件表
 *
 * 所有料号均已通过本机 JLCEDA Pro 4.1.126 调用 eda.lib_Device.getByLcscIds 实测，
 * 且 otherProperty['JLCPCB Part Class'] === 'Basic Part'。
 */

const SOURCE_NOTE = 'JLCEDA Pro 4.1.126 lib_Device.getByLcscIds 实测确认为 Basic Part (2026-12-05)';

const PASSIVE_TABLE = [
  // ==================== 0603 电阻（30 个常用值，UNI-ROYAL 厚声 ±1%） ====================
  { kind: 'resistor', package: '0603', value: 0, label: '0Ω', lcsc: 'C21189', name: '0603WAF0000T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 10, label: '10Ω', lcsc: 'C22859', name: '0603WAF100JT5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 22, label: '22Ω', lcsc: 'C23345', name: '0603WAF220JT5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 33, label: '33Ω', lcsc: 'C23140', name: '0603WAF330JT5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 47, label: '47Ω', lcsc: 'C23182', name: '0603WAF470JT5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 100, label: '100Ω', lcsc: 'C22775', name: '0603WAF1000T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 150, label: '150Ω', lcsc: 'C22808', name: '0603WAF1500T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 220, label: '220Ω', lcsc: 'C22962', name: '0603WAF2200T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 330, label: '330Ω', lcsc: 'C23138', name: '0603WAF3300T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 470, label: '470Ω', lcsc: 'C23179', name: '0603WAF4700T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 1e3, label: '1kΩ', lcsc: 'C21190', name: '0603WAF1001T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 1.2e3, label: '1.2kΩ', lcsc: 'C22765', name: '0603WAF1201T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 1.5e3, label: '1.5kΩ', lcsc: 'C22843', name: '0603WAF1501T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 2e3, label: '2kΩ', lcsc: 'C22975', name: '0603WAF2001T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 2.2e3, label: '2.2kΩ', lcsc: 'C4190', name: '0603WAF2201T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 3.3e3, label: '3.3kΩ', lcsc: 'C22978', name: '0603WAF3301T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 4.7e3, label: '4.7kΩ', lcsc: 'C23162', name: '0603WAF4701T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 5.1e3, label: '5.1kΩ', lcsc: 'C23186', name: '0603WAF5101T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 5.6e3, label: '5.6kΩ', lcsc: 'C23189', name: '0603WAF5601T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 10e3, label: '10kΩ', lcsc: 'C25804', name: '0603WAF1002T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 15e3, label: '15kΩ', lcsc: 'C22809', name: '0603WAF1502T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 20e3, label: '20kΩ', lcsc: 'C4184', name: '0603WAF2002T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 22e3, label: '22kΩ', lcsc: 'C31850', name: '0603WAF2202T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 47e3, label: '47kΩ', lcsc: 'C25819', name: '0603WAF4702T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 68e3, label: '68kΩ', lcsc: 'C23231', name: '0603WAF6802T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 100e3, label: '100kΩ', lcsc: 'C25803', name: '0603WAF1003T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 300e3, label: '300kΩ', lcsc: 'C23024', name: '0603WAF3003T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 330e3, label: '330kΩ', lcsc: 'C23137', name: '0603WAF3303T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 470e3, label: '470kΩ', lcsc: 'C23178', name: '0603WAF4703T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },
  { kind: 'resistor', package: '0603', value: 1e6, label: '1MΩ', lcsc: 'C22935', name: '0603WAF1004T5E', manufacturer: 'UNI-ROYAL(厚声)', source: SOURCE_NOTE },

  // ==================== 0603 电容（17 个常用值，10pF ~ 22uF） ====================
  { kind: 'capacitor', package: '0603', value: 10e-12, label: '10pF', lcsc: 'C1634', name: 'CL10C100JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 15e-12, label: '15pF', lcsc: 'C1644', name: 'CL10C150JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 20e-12, label: '20pF', lcsc: 'C1648', name: 'CL10C200JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 22e-12, label: '22pF', lcsc: 'C1653', name: 'CL10C220JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 33e-12, label: '33pF', lcsc: 'C1663', name: 'CL10C330JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 47e-12, label: '47pF', lcsc: 'C1671', name: 'CL10C470JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 100e-12, label: '100pF', lcsc: 'C14858', name: 'CL10C101JB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 1e-9, label: '1nF', lcsc: 'C1588', name: 'CL10B102KB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 10e-9, label: '10nF', lcsc: 'C57112', name: '0603B103K500NT', manufacturer: 'FH(风华)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 47e-9, label: '47nF', lcsc: 'C1622', name: 'CL10B473KB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 100e-9, label: '100nF', lcsc: 'C14663', name: 'CC0603KRX7R9BB104', manufacturer: 'YAGEO(国巨)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 470e-9, label: '470nF', lcsc: 'C1623', name: 'CL10B474KA8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 1e-6, label: '1uF', lcsc: 'C15849', name: 'CL10A105KB8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 2.2e-6, label: '2.2uF', lcsc: 'C23630', name: 'CL10A225KO8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 4.7e-6, label: '4.7uF', lcsc: 'C19666', name: 'CL10A475KO8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 10e-6, label: '10uF', lcsc: 'C19702', name: 'CL10A106KP8NNNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0603', value: 22e-6, label: '22uF', lcsc: 'C59461', name: 'CL10A226MQ8NRNC', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },

  // ==================== 0805 电容（5 个常用值，1uF ~ 47uF） ====================
  { kind: 'capacitor', package: '0805', value: 1e-6, label: '1uF', lcsc: 'C28323', name: 'CL21B105KBFNNNE', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0805', value: 4.7e-6, label: '4.7uF', lcsc: 'C1779', name: 'CL21A475KAQNNNE', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0805', value: 10e-6, label: '10uF', lcsc: 'C15850', name: 'CL21A106KAYNNNE_C15850', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0805', value: 22e-6, label: '22uF', lcsc: 'C45783', name: 'CL21A226MAQNNNE', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
  { kind: 'capacitor', package: '0805', value: 47e-6, label: '47uF', lcsc: 'C16780', name: 'CL21A476MQYNNNE', manufacturer: 'SAMSUNG(三星)', source: SOURCE_NOTE },
];

/**
 * 解析被动件标称值为 SI 基本单位（电阻 -> Ω，电容 -> F）
 * @param {number|string} input
 * @param {'resistor'|'capacitor'|'inductor'} kind
 * @returns {number|null}
 */
function parsePassiveValue(input, kind) {
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 ? input : null;
  }
  if (typeof input !== 'string') return null;
  const s = input.trim().replace(/\s+/g, '');
  if (!s) return null;

  // 纯数字字符串
  if (/^[0-9]+(\.[0-9]+)?(e[+-]?[0-9]+)?$/i.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  if (kind === 'resistor') {
    const m = s.match(/^([0-9]+(?:\.[0-9]+)?)(m|k|K|M|G|R|r|Ω|ohm|Ω)?(?:Ω|ohm)?$/i);
    if (!m) return null;
    const num = Number(m[1]);
    const unit = m[2] || '';
    const mult =
      unit === 'm' ? 1e-3
      : unit === 'k' || unit === 'K' ? 1e3
      : unit === 'M' ? 1e6
      : unit === 'G' ? 1e9
      : 1;
    return Number.isFinite(num * mult) ? num * mult : null;
  }

  if (kind === 'capacitor') {
    const m = s.match(/^([0-9]+(?:\.[0-9]+)?)(p|n|u|μ|µ|m)?F?$/i);
    if (!m) return null;
    const num = Number(m[1]);
    const unit = (m[2] || '').toLowerCase();
    const mult =
      unit === 'p' ? 1e-12
      : unit === 'n' ? 1e-9
      : unit === 'u' || unit === 'μ' || unit === 'µ' ? 1e-6
      : unit === 'm' ? 1e-3
      : 1;
    return Number.isFinite(num * mult) ? num * mult : null;
  }

  return null;
}

/**
 * 从基础库被动件表中选出最接近的标准值
 * @param {{ kind: 'resistor'|'capacitor'|'inductor', value: number|string, package?: string }} opts
 */
function pickPassive({ kind, value, package: pkg = '0603' } = {}) {
  const normKind = String(kind || '').trim().toLowerCase();
  const normPkg = String(pkg || '0603').trim().toUpperCase();

  const candidates = PASSIVE_TABLE.filter(
    (item) => item.kind === normKind && item.package.toUpperCase() === normPkg
  );
  if (candidates.length === 0) {
    return {
      ok: false,
      error: `基础库被动件表中无 kind="${normKind}" package="${normPkg}" 的收录项，请显式指定 lcsc 料号`,
    };
  }

  const target = parsePassiveValue(value, normKind);
  if (target === null) {
    return {
      ok: false,
      error: `无法解析被动件值: "${value}" (kind="${normKind}")`,
    };
  }

  let best = null;
  let bestRelErr = Infinity;

  for (const cand of candidates) {
    let relErr;
    if (target === 0) {
      relErr = cand.value === 0 ? 0 : Infinity;
    } else if (cand.value === 0) {
      continue;
    } else {
      relErr = Math.abs(cand.value - target) / target;
    }
    if (relErr < bestRelErr) {
      bestRelErr = relErr;
      best = cand;
    }
  }

  if (!best) {
    return {
      ok: false,
      error: `未找到与 ${value} 匹配的 ${normPkg} ${normKind} 基础库料号`,
    };
  }

  const errorPct = Number((bestRelErr * 100).toFixed(4));
  return {
    ok: true,
    lcsc: best.lcsc,
    label: best.label,
    name: best.name,
    package: best.package,
    manufacturer: best.manufacturer,
    source: best.source,
    targetValue: target,
    matchedValue: best.value,
    errorPct,
  };
}

module.exports = {
  PASSIVE_TABLE,
  parsePassiveValue,
  pickPassive,
};
