'use strict';

/**
 * 阻容感标称值解析器（零依赖）
 * 支持常见工程写法：
 * - 电阻：10k、4.7kΩ、330R、4R7、1M、2.2mΩ、510、100Ω、10K、0R
 * - 电容：100nF、10uF、47μF、20pF、1u、0.1uF、100n、1mF、4u7
 * - 电感：10uH、4.7μH、100nH、1mH、2u2
 */

const SI_MULT = {
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  '\u00b5': 1e-6, // micro sign µ
  '\u03bc': 1e-6, // Greek small letter mu μ
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
};

function cleanRaw(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/\s+/g, '')
    .replace(/Ω|ohm|ohms/gi, '')
    .replace(/±.*$/g, '')
    .replace(/\(.*?\)/g, '');
}

/**
 * 解析电阻值（单位：Ω）
 * @param {string|number} raw
 * @returns {number|null}
 */
function parseResistance(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  const s = cleanRaw(raw);
  if (!s) return null;

  // 欧洲/丝印小数点写法：4R7 -> 4.7, 4k7 -> 4700, 1M2 -> 1.2e6
  const euro = /^(\d+)([RrKkMm])(\d+)$/.exec(s);
  if (euro) {
    const num = Number(`${euro[1]}.${euro[3]}`);
    const unit = euro[2];
    const mult = unit === 'R' || unit === 'r' ? 1 : SI_MULT[unit] || 1;
    return Number.isFinite(num) ? num * mult : null;
  }

  // 常规写法：10k, 4.7k, 330R, 510, 1M, 0.1R
  const std = /^(\d+(?:\.\d+)?)([pnu\u00b5\u03bcmkKMG])?[Rr]?$/.exec(s);
  if (std) {
    const num = Number(std[1]);
    const mult = std[2] ? SI_MULT[std[2]] : 1;
    if (!Number.isFinite(num) || !mult) return null;
    return num * mult;
  }

  return null;
}

/**
 * 解析电容值（单位：F）
 * @param {string|number} raw
 * @returns {number|null}
 */
function parseCapacitance(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  const s = cleanRaw(raw).replace(/[Ff]$/, '');
  if (!s) return null;

  // 丝印小数点写法：4u7 -> 4.7uF, 1n5 -> 1.5nF, 2p2 -> 2.2pF
  const euro = /^(\d+)([pnu\u00b5\u03bcm])(\d+)$/.exec(s);
  if (euro) {
    const num = Number(`${euro[1]}.${euro[3]}`);
    const mult = SI_MULT[euro[2]];
    return Number.isFinite(num) && mult ? num * mult : null;
  }

  const std = /^(\d+(?:\.\d+)?)([pnu\u00b5\u03bcm])?$/.exec(s);
  if (std) {
    const num = Number(std[1]);
    const mult = std[2] ? SI_MULT[std[2]] : 1;
    if (!Number.isFinite(num) || num <= 0 || !mult) return null;
    return num * mult;
  }

  return null;
}

/**
 * 解析电感值（单位：H）
 * @param {string|number} raw
 * @returns {number|null}
 */
function parseInductance(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  const s = cleanRaw(raw).replace(/[Hh]$/, '');
  if (!s) return null;

  const euro = /^(\d+)([pnu\u00b5\u03bcm])(\d+)$/.exec(s);
  if (euro) {
    const num = Number(`${euro[1]}.${euro[3]}`);
    const mult = SI_MULT[euro[2]];
    return Number.isFinite(num) && mult ? num * mult : null;
  }

  const std = /^(\d+(?:\.\d+)?)([pnu\u00b5\u03bcm])?$/.exec(s);
  if (std) {
    const num = Number(std[1]);
    const mult = std[2] ? SI_MULT[std[2]] : 1;
    if (!Number.isFinite(num) || num <= 0 || !mult) return null;
    return num * mult;
  }

  return null;
}

/**
 * 统一值解析入口
 * @param {string|number} raw
 * @param {'R'|'C'|'L'} kind
 * @returns {number|null}
 */
function parseValue(raw, kind) {
  if (kind === 'R') return parseResistance(raw);
  if (kind === 'C') return parseCapacitance(raw);
  if (kind === 'L') return parseInductance(raw);
  return null;
}

module.exports = {
  parseResistance,
  parseCapacitance,
  parseInductance,
  parseValue,
};
