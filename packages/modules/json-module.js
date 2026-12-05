'use strict';

/**
 * 声明式 JSON 模块校验与编译器（format: "lceda-agent/module@1"）
 * 将 JSON 模块编译为与内置 JS 模块完全同接口的对象。
 */

const { validateSafeExpr, evalCalcMap } = require('./safe-expr');
const { pickPassive } = require('./passives');

const MODULE_FORMAT = 'lceda-agent/module@1';
const ID_PATTERN = /^[a-z][a-z0-9_]*$/;

const ALLOWED_PORT_KINDS = new Set([
  'power_in',
  'power_out',
  'power_io',
  'ground',
  'signal_in',
  'signal_out',
  'gpio',
  'i2c_sda',
  'i2c_scl',
  'swdio',
  'swclk',
]);

const DEFAULT_REF_PREFIX = {
  resistor: 'R',
  capacitor: 'C',
  inductor: 'L',
  diode: 'D',
};

function normalizePinName(name) {
  return String(name || '').trim().toUpperCase();
}

/**
 * 根据 pinNames 映射表把引脚名或引脚号解析为真实引脚号
 */
function resolvePinNumber(pinToken, lcsc, pinNamesByLcsc) {
  const token = String(pinToken || '').trim();
  if (!token) return null;

  const map = pinNamesByLcsc && lcsc ? pinNamesByLcsc[String(lcsc).trim()] : null;
  if (map && typeof map === 'object') {
    // 1. 直接匹配引脚号 key
    if (Object.prototype.hasOwnProperty.call(map, token)) {
      return token;
    }
    // 2. 按引脚名反查（忽略大小写）
    const target = normalizePinName(token);
    for (const [pinNum, pinName] of Object.entries(map)) {
      const normName = normalizePinName(pinName);
      if (normName === target) return pinNum;
      // 兼容 "VSS(GND)" / "CE(EN)" 这种带括号别名
      const base = normName.split('(')[0].trim();
      const parenMatch = normName.match(/\(([^)]+)\)/);
      if (base === target || (parenMatch && parenMatch[1].trim() === target)) {
        return pinNum;
      }
    }
    // 如果该器件有 pinNames，但 token 既不是已知引脚号也不是已知引脚名，且看起来像纯引脚号（如被动件 1/2）
    if (/^[0-9]+$/.test(token)) {
      return token;
    }
    return null;
  }

  // 无 pinNames 映射时，允许纯数字或字母数字短引脚号（如 1, 2, A9, B12）
  if (/^[A-Za-z]?[0-9]+$/.test(token)) {
    return token;
  }
  return null;
}

/**
 * 解析 "<role>.<pinNameOrNum>" 引用
 */
function parseRolePinRef(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const dot = s.indexOf('.');
  if (dot <= 0 || dot === s.length - 1) return null;
  const role = s.slice(0, dot).trim();
  const pin = s.slice(dot + 1).trim();
  if (!role || !pin || pin.includes('.')) return null;
  return { role, pin };
}

/**
 * 渲染 value 模板，支持 {{ calc.xxx }} / {{ params.xxx }} / {{ xxx }}
 */
function renderValueTemplate(value, { params = {}, calc = {} } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return String(value);

  const trimmed = value.trim();
  const singleMatch = trimmed.match(/^\{\{\s*([A-Za-z0-9_.]+)\s*\}\}$/);
  const lookup = (exprPath) => {
    if (exprPath.startsWith('calc.')) {
      const key = exprPath.slice(5);
      if (Object.prototype.hasOwnProperty.call(calc, key)) return calc[key];
      throw new Error(`模板引用了未知 calc 项: "${exprPath}"`);
    }
    if (exprPath.startsWith('params.')) {
      const key = exprPath.slice(7);
      if (Object.prototype.hasOwnProperty.call(params, key)) return params[key];
      throw new Error(`模板引用了未知 params 项: "${exprPath}"`);
    }
    if (Object.prototype.hasOwnProperty.call(calc, exprPath)) return calc[exprPath];
    if (Object.prototype.hasOwnProperty.call(params, exprPath)) return params[exprPath];
    throw new Error(`模板引用了未知变量: "${exprPath}"`);
  };

  if (singleMatch) {
    return lookup(singleMatch[1]);
  }

  return trimmed.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_m, pathKey) => {
    return String(lookup(pathKey));
  });
}

/**
 * 将 pinTruth 规范化为 Map<pinNumber, pinName>
 */
function normalizePinTruth(pinTruth, targetLcsc) {
  if (!pinTruth) return null;
  let list = null;
  if (Array.isArray(pinTruth)) {
    list = pinTruth;
  } else if (Array.isArray(pinTruth.pins)) {
    list = pinTruth.pins;
  } else if (targetLcsc && pinTruth[targetLcsc]) {
    const sub = pinTruth[targetLcsc];
    list = Array.isArray(sub) ? sub : Array.isArray(sub.pins) ? sub.pins : null;
  }
  if (!list) return null;
  const map = new Map();
  for (const item of list) {
    if (!item || item.number === undefined || item.number === null) continue;
    map.set(String(item.number).trim(), String(item.name || '').trim());
  }
  return map;
}

/**
 * 校验声明式 JSON 模块
 * @param {object} json
 * @param {{ pinTruth?: object|Array, builtinIds?: Iterable<string> }} [options]
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
function validateModuleJson(json, options = {}) {
  const errors = [];
  const warnings = [];

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { ok: false, errors: ['模块 JSON 必须是非空对象'], warnings };
  }

  if (json.format !== MODULE_FORMAT) {
    errors.push(`format 必须为 "${MODULE_FORMAT}"，实际为 "${json.format}"`);
  }

  if (typeof json.id !== 'string' || !ID_PATTERN.test(json.id)) {
    errors.push(`id 非法: "${json.id}"（必须以小写字母开头，仅含小写字母、数字和下划线）`);
  } else if (options.builtinIds) {
    const builtinSet = new Set(options.builtinIds);
    if (builtinSet.has(json.id)) {
      errors.push(`id "${json.id}" 与内置模块重名`);
    }
  }

  if (typeof json.title !== 'string' || !json.title.trim()) {
    errors.push('缺少有效的 title（非空字符串）');
  }
  if (typeof json.desc !== 'string' || !json.desc.trim()) {
    errors.push('缺少有效的 desc（非空字符串）');
  }
  if (json.status !== undefined && !['draft', 'approved', 'rejected'].includes(json.status)) {
    errors.push(`status 非法: "${json.status}"（仅允许 draft / approved / rejected）`);
  }

  // 校验 params
  const defaultParams = {};
  const paramNames = new Set();
  if (json.params !== undefined) {
    if (!json.params || typeof json.params !== 'object' || Array.isArray(json.params)) {
      errors.push('params 必须是对象');
    } else {
      for (const [k, def] of Object.entries(json.params)) {
        paramNames.add(k);
        if (!def || typeof def !== 'object') {
          errors.push(`params.${k} 必须是对象`);
          continue;
        }
        if (!['number', 'string', 'boolean'].includes(def.type)) {
          errors.push(`params.${k}.type 非法: "${def.type}"`);
        }
        if (def.default === undefined) {
          errors.push(`params.${k} 缺少 default 默认值`);
        } else {
          defaultParams[k] = def.default;
        }
      }
    }
  }

  // 校验 calc
  let calcValues = {};
  if (json.calc !== undefined) {
    if (!json.calc || typeof json.calc !== 'object' || Array.isArray(json.calc)) {
      errors.push('calc 必须是对象');
    } else {
      const allowedVars = new Set([...paramNames, ...Object.keys(json.calc)]);
      for (const [k, expr] of Object.entries(json.calc)) {
        if (typeof expr === 'number' && Number.isFinite(expr)) continue;
        const check = validateSafeExpr(expr, allowedVars);
        if (!check.ok) {
          errors.push(`calc.${k} 表达式非法: ${check.error}`);
        }
      }
      if (errors.length === 0) {
        try {
          calcValues = evalCalcMap(json.calc, defaultParams);
        } catch (err) {
          errors.push(`calc 求值失败: ${err.message}`);
        }
      }
    }
  }

  // 校验 components
  const roleMap = new Map();
  if (!Array.isArray(json.components) || json.components.length === 0) {
    errors.push('components 必须是非空数组');
  } else {
    json.components.forEach((comp, idx) => {
      if (!comp || typeof comp !== 'object') {
        errors.push(`components[${idx}] 必须是对象`);
        return;
      }
      const role = typeof comp.role === 'string' ? comp.role.trim() : '';
      if (!role) {
        errors.push(`components[${idx}] 缺少有效的 role`);
        return;
      }
      if (roleMap.has(role)) {
        errors.push(`components 中 role 重复: "${role}"`);
        return;
      }
      let resolvedLcsc = typeof comp.lcsc === 'string' && comp.lcsc.trim() ? comp.lcsc.trim() : null;
      if (!resolvedLcsc) {
        if (!['resistor', 'capacitor', 'inductor', 'diode'].includes(comp.kind)) {
          errors.push(`components[${idx}] (${role}) 未提供 lcsc 且 kind="${comp.kind}" 不是可自动选料的被动件`);
        } else {
          try {
            const val = renderValueTemplate(comp.value, { params: defaultParams, calc: calcValues });
            if (comp.kind === 'resistor' || comp.kind === 'capacitor') {
              const picked = pickPassive({ kind: comp.kind, value: val, package: comp.package || '0603' });
              if (!picked.ok) {
                warnings.push(`components[${idx}] (${role}) 静态表未收录，将在编译前通过实时选料解析: ${picked.error}`);
              } else {
                resolvedLcsc = picked.lcsc;
                if (picked.errorPct > 5) {
                  warnings.push(`components[${idx}] (${role}) 选料 ${picked.lcsc}(${picked.label}) 与目标值偏差 ${picked.errorPct}%`);
                }
              }
            } else {
              warnings.push(`components[${idx}] (${role}) (${comp.kind}) 将在编译前通过实时选料解析`);
            }
          } catch (err) {
            errors.push(`components[${idx}] (${role}) value 模板渲染失败: ${err.message}`);
          }
        }
      }
      roleMap.set(role, { ...comp, lcsc: resolvedLcsc });
    });
  }

  const pinNames = json.pinNames && typeof json.pinNames === 'object' ? json.pinNames : {};

  // 辅助：校验引脚引用列表
  function checkPinRef(refStr, where) {
    const parsed = parseRolePinRef(refStr);
    if (!parsed) {
      errors.push(`${where} 引脚引用格式非法: "${refStr}"（应为 "<role>.<引脚名或号>"）`);
      return null;
    }
    const comp = roleMap.get(parsed.role);
    if (!comp) {
      errors.push(`${where} 引用了不存在的 role: "${parsed.role}"`);
      return null;
    }
    const pinNum = resolvePinNumber(parsed.pin, comp.lcsc, pinNames);
    if (!pinNum) {
      errors.push(`${where} 无法解析引脚 "${refStr}"（器件 ${comp.lcsc || comp.role} 的 pinNames 中未找到 "${parsed.pin}"）`);
      return null;
    }
    return { role: parsed.role, lcsc: comp.lcsc, pinNum };
  }

  // 校验 ports
  const portNames = new Set();
  if (!Array.isArray(json.ports) || json.ports.length === 0) {
    errors.push('ports 必须是非空数组');
  } else {
    json.ports.forEach((port, idx) => {
      if (!port || typeof port !== 'object') {
        errors.push(`ports[${idx}] 必须是对象`);
        return;
      }
      if (typeof port.name !== 'string' || !port.name.trim()) {
        errors.push(`ports[${idx}] 缺少有效的 name`);
      } else if (portNames.has(port.name)) {
        errors.push(`ports 中端口名重复: "${port.name}"`);
      } else {
        portNames.add(port.name);
      }
      if (!ALLOWED_PORT_KINDS.has(port.kind)) {
        errors.push(`ports[${idx}] (${port.name || '?'}) 的 kind 非法: "${port.kind}"`);
      }
      if (!Array.isArray(port.pins) || port.pins.length === 0) {
        errors.push(`ports[${idx}] (${port.name || '?'}) 的 pins 必须是非空数组`);
      } else {
        port.pins.forEach((p, pIdx) => checkPinRef(p, `ports[${idx}].pins[${pIdx}]`));
      }
    });
  }

  // 校验 nets
  if (json.nets !== undefined) {
    if (!Array.isArray(json.nets)) {
      errors.push('nets 必须是数组');
    } else {
      json.nets.forEach((net, idx) => {
        if (!net || typeof net !== 'object') {
          errors.push(`nets[${idx}] 必须是对象`);
          return;
        }
        if (typeof net.name !== 'string' || !net.name.trim()) {
          errors.push(`nets[${idx}] 缺少有效的 name`);
        }
        if (!Array.isArray(net.pins) || net.pins.length === 0) {
          errors.push(`nets[${idx}] 的 pins 必须是非空数组`);
        } else {
          net.pins.forEach((p, pIdx) => checkPinRef(p, `nets[${idx}].pins[${pIdx}]`));
        }
      });
    }
  }

  // 校验 noConnect
  if (json.noConnect !== undefined) {
    if (!Array.isArray(json.noConnect)) {
      errors.push('noConnect 必须是数组');
    } else {
      json.noConnect.forEach((p, idx) => checkPinRef(p, `noConnect[${idx}]`));
    }
  }

  // 校验 pinTruth（引脚真值比对）
  if (options.pinTruth) {
    const mainLcsc = (json.source && json.source.lcsc) || (json.components && json.components[0] && json.components[0].lcsc);
    const truthMap = normalizePinTruth(options.pinTruth, mainLcsc);
    if (truthMap) {
      const declaredMap = mainLcsc && pinNames[mainLcsc] ? pinNames[mainLcsc] : null;
      if (!declaredMap) {
        errors.push(`提供了 pinTruth，但模块 pinNames 中缺少主器件 "${mainLcsc}" 的引脚映射`);
      } else {
        for (const [pinNum, declaredName] of Object.entries(declaredMap)) {
          if (!truthMap.has(String(pinNum))) {
            errors.push(`pinNames[${mainLcsc}].${pinNum} ("${declaredName}") 在器件真实引脚清单 pinTruth 中不存在`);
            continue;
          }
          const truthName = truthMap.get(String(pinNum));
          if (truthName && normalizePinName(declaredName) !== normalizePinName(truthName)) {
            errors.push(
              `pinNames[${mainLcsc}].${pinNum} 名称不匹配：模块写 "${declaredName}"，真实引脚真值为 "${truthName}"`
            );
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * 将声明式 JSON 模块编译为与内置 JS 模块同接口的对象
 * @param {object} json
 * @param {{ origin?: string, filePath?: string }} [meta]
 */
function compileJsonModule(json, meta = {}) {
  const pinNames = json.pinNames && typeof json.pinNames === 'object' ? json.pinNames : {};

  // 对外暴露的 ports 元数据（不含 pins 内部映射）
  const publicPorts = (json.ports || []).map((p) => {
    const { pins: _pins, ...rest } = p;
    return rest;
  });

  const sourceText =
    typeof json.source === 'string'
      ? json.source
      : json.source && typeof json.source === 'object'
        ? [json.source.lcsc, json.source.datasheetUrl].filter(Boolean).join(' ')
        : '';

  return {
    id: json.id,
    title: json.title,
    desc: json.desc,
    source: sourceText,
    sourceMeta: json.source || null,
    params: json.params || {},
    ports: publicPorts,
    pinNames,
    origin: meta.origin || 'user',
    status: json.status || 'approved',
    filePath: meta.filePath || null,
    sim: json.sim || null,
    raw: json,
    build(params = {}, alloc, buildOpts = {}) {
      // 1. 合并默认参数
      const mergedParams = {};
      for (const [k, def] of Object.entries(json.params || {})) {
        mergedParams[k] = params[k] !== undefined ? params[k] : def.default;
      }

      // 2. 求 calc
      const calcValues = evalCalcMap(json.calc || {}, mergedParams);

      // 3. 器件选料与分配位号
      const resolvedPassives = (buildOpts && buildOpts.resolvedPassives) || null;
      const { makePassiveCacheKey } = require('./resolve-passives');
      const roleToComp = new Map();
      const components = [];
      let mainChipAssigned = false;

      for (const comp of json.components || []) {
        const prefix = comp.refPrefix || DEFAULT_REF_PREFIX[comp.kind] || 'U';
        const ref = alloc.ref(prefix);
        let value = renderValueTemplate(comp.value, { params: mergedParams, calc: calcValues });
        let lcsc = typeof comp.lcsc === 'string' && comp.lcsc.trim() ? comp.lcsc.trim() : null;

        if (!lcsc) {
          const pkg = comp.package || (comp.kind === 'diode' ? '' : '0603');
          const cacheKey = makePassiveCacheKey({ kind: comp.kind, value, package: pkg });
          const preResolved = resolvedPassives && resolvedPassives[cacheKey];
          if (preResolved && preResolved.lcsc) {
            lcsc = preResolved.lcsc;
            value = preResolved.label || String(value);
          } else {
            const picked = pickPassive({
              kind: comp.kind,
              value,
              package: pkg || '0603',
            });
            if (!picked.ok) {
              throw new Error(
                `模块 ${json.id} 元件 ${comp.role} 选料失败: ${picked.error}（无会话时仅支持静态基础库表，请先调用 prepareModuleParts 预解析）`
              );
            }
            lcsc = picked.lcsc;
            value = picked.label;
          }
        } else if (typeof value === 'number') {
          value = String(value);
        }

        // 确定该元件是否携带声明式 sim 模板（显式 comp.sim，或模块顶层 json.sim 挂到首个主芯片上）
        let compSim = comp.sim || null;
        const isPassiveKind = ['resistor', 'capacitor', 'inductor', 'diode'].includes(comp.kind);
        if (!compSim && !mainChipAssigned && !isPassiveKind) {
          mainChipAssigned = true;
          compSim = json.sim || { template: 'load_const', params: { _fallbackNote: '仅供电负载' }, _isFallback: true };
        }
        const compPinNames = lcsc && pinNames[lcsc] ? pinNames[lcsc] : null;

        roleToComp.set(comp.role, { ref, lcsc });
        components.push({
          ref,
          lcsc,
          ...(value !== undefined ? { value: String(value) } : {}),
          ...(comp.desc ? { desc: comp.desc } : {}),
          ...(comp.group ? { group: comp.group } : {}),
          ...(compSim ? { sim: compSim } : {}),
          ...(compPinNames ? { pinNames: compPinNames } : {}),
        });
      }

      // 4. 解析 role.pin -> ref.pinNumber
      const resolveRef = (rawPin) => {
        const parsed = parseRolePinRef(rawPin);
        if (!parsed) {
          throw new Error(`模块 ${json.id} 引脚引用格式非法: "${rawPin}"`);
        }
        const entry = roleToComp.get(parsed.role);
        if (!entry) {
          throw new Error(`模块 ${json.id} 引用了未知 role: "${parsed.role}"`);
        }
        const pinNum = resolvePinNumber(parsed.pin, entry.lcsc, pinNames);
        if (!pinNum) {
          throw new Error(`模块 ${json.id} 无法解析引脚 "${rawPin}" (lcsc=${entry.lcsc})`);
        }
        return `${entry.ref}.${pinNum}`;
      };

      const nets = (json.nets || []).map((net) => ({
        name: net.name,
        pins: (net.pins || []).map(resolveRef),
      }));

      const ports = {};
      for (const port of json.ports || []) {
        ports[port.name] = (port.pins || []).map(resolveRef);
      }

      const noConnect = (json.noConnect || []).map(resolveRef);

      return {
        components,
        nets,
        ports,
        noConnect,
        rules: Array.isArray(json.rules) ? json.rules : [],
      };
    },
  };
}

module.exports = {
  MODULE_FORMAT,
  ID_PATTERN,
  ALLOWED_PORT_KINDS,
  validateModuleJson,
  compileJsonModule,
  renderValueTemplate,
  resolvePinNumber,
};
