'use strict';

const fs = require('node:fs');

/**
 * 解析 "位号.引脚号" 格式字符串，例如 "R1.1" -> { ref: "R1", pin: "1" }
 */
function parsePinRef(pinStr) {
  if (typeof pinStr !== 'string') return null;
  const trimmed = pinStr.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return null;
  const ref = trimmed.slice(0, dotIdx).trim();
  const pin = trimmed.slice(dotIdx + 1).trim();
  if (!ref || !pin || pin.includes('.')) return null;
  return { ref, pin };
}

/**
 * 校验电路 IR 对象
 *
 * 期望结构：
 * {
 *   name: string,
 *   board: { widthMm: number, heightMm: number, layers?: number },
 *   components: [{ ref: string, lcsc: string, group?: string, value?: string, note?: string }],
 *   nets: [{ name: string, pins: string[] }],
 *   noConnect?: string[],
 *   locked?: object
 * }
 *
 * @param {object} ir
 * @returns {{ ok: boolean, errors: string[], normalized: object | null }}
 */
function validateIr(ir) {
  const errors = [];

  if (!ir || typeof ir !== 'object' || Array.isArray(ir)) {
    return { ok: false, errors: ['IR 必须是非空 JSON 对象'], normalized: null };
  }

  if (typeof ir.name !== 'string' || !ir.name.trim()) {
    errors.push('IR 缺少有效的 name 字段（非空字符串）');
  }

  // 校验 board
  if (!ir.board || typeof ir.board !== 'object') {
    errors.push('IR 缺少 board 对象');
  } else {
    if (typeof ir.board.widthMm !== 'number' || !Number.isFinite(ir.board.widthMm) || ir.board.widthMm <= 0) {
      errors.push('board.widthMm 必须是大于 0 的数字');
    }
    if (typeof ir.board.heightMm !== 'number' || !Number.isFinite(ir.board.heightMm) || ir.board.heightMm <= 0) {
      errors.push('board.heightMm 必须是大于 0 的数字');
    }
    const layers = ir.board.layers === undefined ? 2 : ir.board.layers;
    if (typeof layers !== 'number' || !Number.isInteger(layers) || layers < 1) {
      errors.push('board.layers 必须是正整数');
    }
  }

  // 校验 components
  const refSet = new Set();
  const normalizedComponents = [];
  if (!Array.isArray(ir.components) || ir.components.length === 0) {
    errors.push('components 必须是非空数组');
  } else {
    ir.components.forEach((comp, idx) => {
      if (!comp || typeof comp !== 'object') {
        errors.push(`components[${idx}] 必须是对象`);
        return;
      }
      const ref = typeof comp.ref === 'string' ? comp.ref.trim() : '';
      const lcsc = typeof comp.lcsc === 'string' ? comp.lcsc.trim().toUpperCase() : '';
      if (!ref) {
        errors.push(`components[${idx}] 缺少有效的 ref（位号）`);
      } else if (refSet.has(ref)) {
        errors.push(`器件位号重复: ${ref}`);
      } else {
        refSet.add(ref);
      }

      if (!lcsc || !/^C\d+$/.test(lcsc)) {
        errors.push(`components[${idx}] (${ref || '未知'}) 的 lcsc 编号无效: "${comp.lcsc}"（应为 C+数字，如 C21190）`);
      }

      normalizedComponents.push({
        ref,
        lcsc,
        group: typeof comp.group === 'string' && comp.group.trim() ? comp.group.trim() : 'default',
        ...(comp.value !== undefined ? { value: String(comp.value) } : {}),
        ...(comp.note !== undefined ? { note: String(comp.note) } : {}),
      });
    });
  }

  // 校验 nets
  const netNameSet = new Set();
  const pinToNet = new Map();
  const normalizedNets = [];
  if (!Array.isArray(ir.nets)) {
    errors.push('nets 必须是数组');
  } else {
    ir.nets.forEach((net, idx) => {
      if (!net || typeof net !== 'object') {
        errors.push(`nets[${idx}] 必须是对象`);
        return;
      }
      const netName = typeof net.name === 'string' ? net.name.trim() : '';
      if (!netName) {
        errors.push(`nets[${idx}] 缺少有效的 name（网络名）`);
      } else if (netNameSet.has(netName)) {
        errors.push(`网络名重复: ${netName}`);
      } else {
        netNameSet.add(netName);
      }

      if (!Array.isArray(net.pins) || net.pins.length === 0) {
        errors.push(`网络 "${netName || idx}" 的 pins 必须是非空数组`);
        return;
      }

      const normPins = [];
      const seenInSameNet = new Set();
      for (const rawPin of net.pins) {
        const parsed = parsePinRef(rawPin);
        if (!parsed) {
          errors.push(`网络 "${netName}" 包含非法引脚格式: "${rawPin}"（应为 "位号.引脚号"，如 "R1.1"）`);
          continue;
        }
        const key = `${parsed.ref}.${parsed.pin}`;
        if (!refSet.has(parsed.ref)) {
          errors.push(`网络 "${netName}" 引用了不存在的器件位号: ${parsed.ref}（引脚 ${key}）`);
          continue;
        }
        if (seenInSameNet.has(key)) {
          errors.push(`网络 "${netName}" 中重复列出了同一引脚: ${key}`);
          continue;
        }
        seenInSameNet.add(key);

        if (pinToNet.has(key)) {
          errors.push(`引脚 ${key} 同时出现在两个网络中: "${pinToNet.get(key)}" 与 "${netName}"`);
          continue;
        }
        pinToNet.set(key, netName);
        normPins.push(key);
      }

      normalizedNets.push({ name: netName, pins: normPins });
    });
  }

  // 校验 noConnect
  const normalizedNoConnect = [];
  const ncSet = new Set();
  if (ir.noConnect !== undefined) {
    if (!Array.isArray(ir.noConnect)) {
      errors.push('noConnect 若提供必须是数组');
    } else {
      for (const rawPin of ir.noConnect) {
        const parsed = parsePinRef(rawPin);
        if (!parsed) {
          errors.push(`noConnect 包含非法引脚格式: "${rawPin}"（应为 "位号.引脚号"）`);
          continue;
        }
        const key = `${parsed.ref}.${parsed.pin}`;
        if (!refSet.has(parsed.ref)) {
          errors.push(`noConnect 引用了不存在的器件位号: ${parsed.ref}（引脚 ${key}）`);
          continue;
        }
        if (pinToNet.has(key)) {
          errors.push(`引脚 ${key} 已接入网络 "${pinToNet.get(key)}"，不能同时标记为 noConnect`);
          continue;
        }
        if (!ncSet.has(key)) {
          ncSet.add(key);
          normalizedNoConnect.push(key);
        }
      }
    }
  }

  if (ir.locked !== undefined && (typeof ir.locked !== 'object' || ir.locked === null || Array.isArray(ir.locked))) {
    errors.push('locked 若提供必须是对象');
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      name: ir.name.trim(),
      board: {
        widthMm: ir.board.widthMm,
        heightMm: ir.board.heightMm,
        layers: ir.board.layers === undefined ? 2 : ir.board.layers,
      },
      components: normalizedComponents,
      nets: normalizedNets,
      noConnect: normalizedNoConnect,
      locked: ir.locked ? { ...ir.locked } : {},
    },
  };
}

/**
 * 从磁盘加载并校验 IR JSON 文件
 */
function loadIrFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, errors: [`IR JSON 解析失败: ${err.message}`], normalized: null };
  }
  return validateIr(parsed);
}

module.exports = {
  parsePinRef,
  validateIr,
  loadIrFile,
};
