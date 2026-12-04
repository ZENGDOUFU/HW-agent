'use strict';

/**
 * 将 Protel2 引脚 token（如 "R1-2" 或 "U1-8"）转为标准 "位号.引脚号" 格式（如 "R1.2"）
 */
function protelPinToCanonical(token) {
  const s = String(token || '').trim();
  const dashIdx = s.lastIndexOf('-');
  if (dashIdx <= 0 || dashIdx === s.length - 1) return s;
  const ref = s.slice(0, dashIdx).trim();
  const pin = s.slice(dashIdx + 1).trim();
  return `${ref}.${pin}`;
}

/**
 * 判断网络名是否为 EDA 自动生成的匿名网络（如 "$1N2"、"$NET1"）
 */
function isAnonymousNetName(name) {
  return /^\$/.test(String(name || '').trim());
}

/**
 * 生成引脚集合的规范签名（去重 + 字典序），用于跨名称集合匹配
 */
function pinSetSignature(pins) {
  return [...new Set(pins)].sort().join('|');
}

/**
 * 解析 Protel2 网表文本（兼容 CRLF / LF）
 *
 * 元件块格式：
 * [
 * DESIGNATOR
 * R1
 * ...
 * ]
 *
 * 网络块格式：
 * (
 * VCC
 * R1-2 0603WAF1001T5E-2 Input
 * R3-2 0603WAF1001T5E-2 Input
 * )
 *
 * @param {string} text
 * @returns {{ components: Array<{ designator: string, footprint: string, partType: string, supplierPart: string }>, nets: Array<{ name: string, pins: string[], rawPins: string[] }> }}
 */
function parseProtel2Netlist(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const components = [];
  const nets = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();

    if (line === '[') {
      const block = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== ']') {
        block.push(lines[i].trim());
        i += 1;
      }
      const comp = { designator: '', footprint: '', partType: '', supplierPart: '' };
      for (let k = 0; k < block.length - 1; k++) {
        const key = block[k];
        const val = block[k + 1];
        if (key === 'DESIGNATOR' && !comp.designator) comp.designator = val;
        else if (key === 'FOOTPRINT' && !comp.footprint) comp.footprint = val;
        else if (key === 'PARTTYPE' && !comp.partType) comp.partType = val;
        else if (key === 'Supplier Part' && !comp.supplierPart) comp.supplierPart = val;
      }
      if (comp.designator) components.push(comp);
      i += 1;
      continue;
    }

    if (line === '(') {
      const block = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== ')') {
        const t = lines[i].trim();
        if (t) block.push(t);
        i += 1;
      }
      if (block.length > 0) {
        const netName = block[0];
        const rawPins = [];
        const pins = [];
        for (let k = 1; k < block.length; k++) {
          const firstToken = block[k].split(/\s+/)[0];
          if (!firstToken) continue;
          rawPins.push(firstToken);
          pins.push(protelPinToCanonical(firstToken));
        }
        nets.push({ name: netName, pins, rawPins });
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return { components, nets };
}

/**
 * 将 IR 网络与解析后的 Protel2 网表逐网络比对。
 * 规则：
 * 1. 先按网络名精确匹配非匿名网络；若引脚集合不同，记录 pinDiffs。
 * 2. 对未匹配的 IR 网络与未匹配的网表网络（包含 $1N2 这类匿名网络），按引脚集合完全一致进行等价配对。
 * 3. 仍未匹配的分别归入 missingNets 与 extraNets。
 *
 * @param {object} ir 规范化后的 IR 对象（含 nets: [{ name, pins }]）
 * @param {{ nets: Array<{ name: string, pins: string[] }> }} parsed parseProtel2Netlist 返回值
 * @returns {{ equal: boolean, missingNets: Array<{ name: string, pins: string[] }>, extraNets: Array<{ name: string, pins: string[] }>, pinDiffs: Array<{ net: string, irPins: string[], actualPins: string[], missingPins: string[], extraPins: string[] }>, matchedAnonymous: Array<{ irName: string, actualName: string, pins: string[] }> }}
 */
function compareNetlist(ir, parsed) {
  const irNets = (ir && Array.isArray(ir.nets) ? ir.nets : []).map((n) => ({
    name: String(n.name || '').trim(),
    pins: [...new Set((n.pins || []).map((p) => String(p).trim()))].sort(),
  }));

  const actualNets = (parsed && Array.isArray(parsed.nets) ? parsed.nets : []).map((n) => ({
    name: String(n.name || '').trim(),
    pins: [...new Set((n.pins || []).map((p) => String(p).trim()))].sort(),
  }));

  const actualByName = new Map();
  actualNets.forEach((n, idx) => {
    if (!isAnonymousNetName(n.name) && !actualByName.has(n.name)) {
      actualByName.set(n.name, { net: n, idx });
    }
  });

  const usedActualIdx = new Set();
  const unmatchedIr = [];
  const pinDiffs = [];

  // 第一轮：按名称匹配非匿名网络
  for (const irNet of irNets) {
    if (!isAnonymousNetName(irNet.name) && actualByName.has(irNet.name)) {
      const hit = actualByName.get(irNet.name);
      usedActualIdx.add(hit.idx);
      const irSet = new Set(irNet.pins);
      const actSet = new Set(hit.net.pins);
      const missingPins = irNet.pins.filter((p) => !actSet.has(p));
      const extraPins = hit.net.pins.filter((p) => !irSet.has(p));
      if (missingPins.length > 0 || extraPins.length > 0) {
        pinDiffs.push({
          net: irNet.name,
          irPins: irNet.pins,
          actualPins: hit.net.pins,
          missingPins,
          extraPins,
        });
      }
    } else {
      unmatchedIr.push(irNet);
    }
  }

  // 第二轮：对剩余网络（含匿名网络 $1N2 等）按引脚集合完全相等进行配对
  const unmatchedActual = [];
  actualNets.forEach((n, idx) => {
    if (!usedActualIdx.has(idx)) {
      unmatchedActual.push({ net: n, idx });
    }
  });

  const matchedAnonymous = [];
  const missingNets = [];

  for (const irNet of unmatchedIr) {
    const sig = pinSetSignature(irNet.pins);
    const matchPos = unmatchedActual.findIndex((item) => pinSetSignature(item.net.pins) === sig);
    if (matchPos >= 0) {
      const [matched] = unmatchedActual.splice(matchPos, 1);
      matchedAnonymous.push({
        irName: irNet.name,
        actualName: matched.net.name,
        pins: irNet.pins,
      });
    } else {
      missingNets.push({ name: irNet.name, pins: irNet.pins });
    }
  }

  const extraNets = unmatchedActual.map((item) => ({
    name: item.net.name,
    pins: item.net.pins,
  }));

  const equal = missingNets.length === 0 && extraNets.length === 0 && pinDiffs.length === 0;

  return {
    equal,
    missingNets,
    extraNets,
    pinDiffs,
    matchedAnonymous,
  };
}

module.exports = {
  protelPinToCanonical,
  isAnonymousNetName,
  parseProtel2Netlist,
  compareNetlist,
};
