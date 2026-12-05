'use strict';

const { validateIr } = require('../core/ir');
const { evalSafeExpr, validateSafeExpr, evalCalcMap } = require('./safe-expr');
const { PASSIVE_TABLE, parsePassiveValue, pickPassive } = require('./passives');
const {
  DEFAULT_CACHE_PATH,
  makePassiveCacheKey,
  resolvePassives,
  collectPassiveNeeds,
} = require('./resolve-passives');
const {
  MODULE_FORMAT,
  ID_PATTERN,
  ALLOWED_PORT_KINDS,
  validateModuleJson: _validateModuleJson,
  compileJsonModule,
} = require('./json-module');
const {
  DEFAULT_USER_DIR,
  loadUserModules,
  saveDraft: _saveDraft,
  approveDraft: _approveDraft,
  rejectDraft,
  removeUserModule,
  listModuleDrafts,
  listUserModules: _listUserModules,
} = require('./user-library');

const BUILTIN_MODULES = [
  require('./lib/usb_c_power_in'),
  require('./lib/li_charger_tp4056'),
  require('./lib/battery_connector'),
  require('./lib/power_switch'),
  require('./lib/ne555_astable'),
  require('./lib/led_breathing'),
  require('./lib/ldo_3v3'),
  require('./lib/mcu_ch32v203'),
  require('./lib/sensor_sht40'),
  require('./lib/swd_header'),
].map((m) => ({ ...m, origin: 'builtin', status: 'approved' }));

const BUILTIN_IDS = new Set(BUILTIN_MODULES.map((m) => m.id));

/**
 * 加载全部可用模块（合并内置模块与 modules-user/*.json；includeDrafts 时含草稿）
 */
function loadModules(options = {}) {
  const { includeDrafts = false, userDir, extraModules } = options || {};
  const userMods = loadUserModules({
    userDir,
    includeDrafts,
    builtinIds: BUILTIN_IDS,
  });
  const all = [...BUILTIN_MODULES, ...userMods];
  if (Array.isArray(extraModules) && extraModules.length > 0) {
    const seen = new Set(all.map((m) => m.id));
    for (const m of extraModules) {
      if (m && m.id && !seen.has(m.id)) {
        seen.add(m.id);
        all.push(m);
      }
    }
  }
  return all;
}

function buildModuleMap(options) {
  return new Map(loadModules(options).map((m) => [m.id, m]));
}

function validateModuleJson(json, options = {}) {
  return _validateModuleJson(json, {
    builtinIds: BUILTIN_IDS,
    ...options,
  });
}

function saveDraft(json, options = {}) {
  return _saveDraft(json, {
    builtinIds: BUILTIN_IDS,
    ...options,
  });
}

function approveDraft(id, options = {}) {
  return _approveDraft(id, {
    builtinIds: BUILTIN_IDS,
    ...options,
  });
}

function listUserModules(options = {}) {
  return _listUserModules({
    builtinIds: BUILTIN_IDS,
    ...options,
  });
}

/**
 * 关键器件实测引脚功能映射表（按 LCSC 料号索引）
 * 用于给审查员渲染带引脚功能注释的网表材料
 */
const PIN_NAMES_BY_LCSC = {
  C456012: {
    A9: 'VBUS',
    B9: 'VBUS',
    A12: 'GND',
    B12: 'GND',
    A5: 'CC1',
    B5: 'CC2',
    7: 'EH(外壳)',
  },
  C16581: {
    1: 'TEMP',
    2: 'PROG',
    3: 'GND',
    4: 'VCC',
    5: 'BAT',
    6: 'STDBY#',
    7: 'CHRG#',
    8: 'CE',
    9: 'EP(GND)',
  },
  C131337: {
    1: 'BAT(+)',
    2: 'GND(-)',
  },
  C128955: {
    1: 'OUT(触点)',
    2: 'COM(公共端)',
    3: 'NC(悬空触点)',
    4: 'SHIELD',
    5: 'SHIELD',
    6: 'SHIELD',
    7: 'SHIELD',
  },
  C90760: {
    1: 'GND',
    2: 'TRIG',
    3: 'OUT',
    4: 'RESET',
    5: 'CONT',
    6: 'THRES',
    7: 'DISCH',
    8: 'VCC',
  },
  C46749: {
    1: 'GND',
    2: 'TRIG',
    3: 'OUT',
    4: 'RESET',
    5: 'CONT',
    6: 'THRES',
    7: 'DISCH',
    8: 'VCC',
  },
  C2146: {
    1: 'B(基极)',
    2: 'E(发射极)',
    3: 'C(集电极)',
  },
  C2286: {
    1: 'A(阳极)',
    2: 'K(阴极)',
  },
  C72043: {
    2: 'A(阳极)',
    1: 'K(阴极)',
  },
  C82942: {
    1: 'VIN',
    2: 'VSS(GND)',
    3: 'CE(EN)',
    4: 'NC',
    5: 'VOUT',
  },
  C3001172: {
    1: 'VBAT',
    5: 'PD0(OSC_IN)',
    6: 'PD1(OSC_OUT)',
    7: 'NRST',
    8: 'VSSA',
    9: 'VDDA',
    10: 'PA0',
    11: 'PA1',
    12: 'PA2',
    13: 'PA3',
    14: 'PA4',
    15: 'PA5',
    16: 'PA6',
    17: 'PA7',
    23: 'VSS_1',
    24: 'VDD_1',
    34: 'PA13(SWDIO)',
    35: 'VSS_2',
    36: 'VDD_2',
    37: 'PA14(SWCLK)',
    42: 'PB6(I2C1_SCL)',
    43: 'PB7(I2C1_SDA)',
    44: 'BOOT0',
    47: 'VSS_3',
    48: 'VDD_3',
  },
  C2909890: {
    1: 'SDA',
    2: 'SCL',
    3: 'VDD',
    4: 'VSS(GND)',
  },
  C124378: {
    1: '3V3',
    2: 'SWDIO',
    3: 'SWCLK',
    4: 'GND',
  },
  C115962: {
    1: 'X1',
    2: 'X2',
  },
};

/**
 * 查询器件某引脚的功能名称（优先查内置映射，再查用户声明式模块的 pinNames）
 */
function getPinFunctionName(lcsc, pin, options) {
  const code = String(lcsc || '').trim();
  const key = String(pin || '').trim();
  if (!code || !key) return null;
  const builtinMap = PIN_NAMES_BY_LCSC[code];
  if (builtinMap && builtinMap[key]) return builtinMap[key];

  for (const mod of loadModules(options)) {
    const modPinMap = mod.pinNames && mod.pinNames[code];
    if (modPinMap && modPinMap[key]) {
      return modPinMap[key];
    }
  }
  return null;
}

/**
 * 常见电源轨友好名映射（按 模块ID.端口名 匹配，避免出现裸 OUT 等歧义网名）
 */
const FRIENDLY_POWER_NET_NAMES = {
  'usb_c_power_in.VBUS': 'VBUS',
  'li_charger_tp4056.BAT': 'VBAT',
  'battery_connector.BAT': 'VBAT',
  'power_switch.OUT': 'VBAT_SW',
  'ldo_3v3.VOUT': '3V3',
};

function resolvePowerNetName(portKey, instBuildMap) {
  const parsed = parsePortRef(portKey);
  if (!parsed) return 'PWR';
  const entry = instBuildMap.get(parsed.inst);
  const modId = entry?.mod?.id;
  if (modId) {
    const friendly = FRIENDLY_POWER_NET_NAMES[`${modId}.${parsed.port}`];
    if (friendly) return friendly;
  }
  return `${parsed.inst}_${parsed.port}`;
}

/**
 * 简单并查集（Union-Find）
 */
class UnionFind {
  constructor() {
    this.parent = new Map();
  }
  add(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }
  find(x) {
    this.add(x);
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root);
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent.get(cur);
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent.set(rb, ra);
    }
  }
  groups() {
    const map = new Map();
    for (const key of this.parent.keys()) {
      const r = this.find(key);
      if (!map.has(r)) map.set(r, []);
      map.get(r).push(key);
    }
    return [...map.values()];
  }
}

function getKindCategory(kind) {
  if (kind === 'ground') return 'ground';
  if (typeof kind === 'string' && kind.startsWith('power_')) return 'power';
  if (kind === 'gpio' || (typeof kind === 'string' && kind.startsWith('signal_'))) return 'signal';
  if (kind === 'i2c_sda' || kind === 'i2c_scl' || kind === 'swdio' || kind === 'swclk') return kind;
  return 'unknown';
}

function parsePortRef(str) {
  if (typeof str !== 'string') return null;
  const trimmed = str.trim();
  const dot = trimmed.indexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  const inst = trimmed.slice(0, dot).trim();
  const port = trimmed.slice(dot + 1).trim();
  if (!inst || !port || port.includes('.')) return null;
  return { inst, port };
}

/**
 * 返回给 AI 看的模块目录（不含 build 函数）
 */
function listModules(options) {
  return loadModules(options).map((m) => ({
    id: m.id,
    title: m.title,
    desc: m.desc,
    source: m.source,
    origin: m.origin || 'builtin',
    status: m.status || 'approved',
    params: m.params || {},
    ports: m.ports || [],
  }));
}

function getModule(id, options) {
  return buildModuleMap(options).get(id) || null;
}

/**
 * 检查两个电源端口电压是否兼容
 */
function checkVoltageCompatibility(pA, pB, labelA, labelB) {
  const hasFixedA = typeof pA.voltage === 'number';
  const hasFixedB = typeof pB.voltage === 'number';
  const hasRangeA = typeof pA.voltageMin === 'number' && typeof pA.voltageMax === 'number';
  const hasRangeB = typeof pB.voltageMin === 'number' && typeof pB.voltageMax === 'number';

  // 两者都有标称固定电压，差值超过 0.5V 即判冲突（如 5V 直连 3.7V BAT）
  if (hasFixedA && hasFixedB && Math.abs(pA.voltage - pB.voltage) > 0.5) {
    return `电源电压冲突：${labelA}(${pA.voltage}V) 不能直接连接到 ${labelB}(${pB.voltage}V)`;
  }
  // 固定电压 vs 范围
  if (hasFixedA && hasRangeB && (pA.voltage < pB.voltageMin - 1e-6 || pA.voltage > pB.voltageMax + 1e-6)) {
    return `电源电压超范围：${labelA}(${pA.voltage}V) 超出 ${labelB} 允许范围 [${pB.voltageMin}V, ${pB.voltageMax}V]`;
  }
  if (hasFixedB && hasRangeA && (pB.voltage < pA.voltageMin - 1e-6 || pB.voltage > pA.voltageMax + 1e-6)) {
    return `电源电压超范围：${labelB}(${pB.voltage}V) 超出 ${labelA} 允许范围 [${pA.voltageMin}V, ${pA.voltageMax}V]`;
  }
  // 两者都有范围，检查交集
  if (hasRangeA && hasRangeB) {
    const low = Math.max(pA.voltageMin, pB.voltageMin);
    const high = Math.min(pA.voltageMax, pB.voltageMax);
    if (low > high + 1e-6) {
      return `电源电压范围无交集：${labelA}([${pA.voltageMin}V,${pA.voltageMax}V]) 与 ${labelB}([${pB.voltageMin}V,${pB.voltageMax}V])`;
    }
  }
  return null;
}

/**
 * 校验模块组合方案
 * @param {object} plan
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
function validatePlan(plan, options) {
  const errors = [];
  const warnings = [];
  const moduleMap = buildModuleMap(options);

  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, errors: ['方案必须是非空对象'], warnings };
  }

  if (typeof plan.name !== 'string' || !plan.name.trim()) {
    errors.push('方案缺少有效的 name（非空字符串）');
  }

  if (!plan.board || typeof plan.board !== 'object') {
    errors.push('方案缺少 board 对象');
  } else {
    if (typeof plan.board.widthMm !== 'number' || !Number.isFinite(plan.board.widthMm) || plan.board.widthMm <= 0) {
      errors.push('board.widthMm 必须是大于 0 的数字');
    }
    if (typeof plan.board.heightMm !== 'number' || !Number.isFinite(plan.board.heightMm) || plan.board.heightMm <= 0) {
      errors.push('board.heightMm 必须是大于 0 的数字');
    }
    const layers = plan.board.layers === undefined ? 2 : plan.board.layers;
    if (typeof layers !== 'number' || !Number.isInteger(layers) || layers < 1) {
      errors.push('board.layers 必须是正整数');
    }
  }

  // 校验 modules
  const instMap = new Map(); // inst -> { mod, params, portMap }
  if (!Array.isArray(plan.modules) || plan.modules.length === 0) {
    errors.push('plan.modules 必须是非空数组');
  } else {
    plan.modules.forEach((item, idx) => {
      if (!item || typeof item !== 'object') {
        errors.push(`modules[${idx}] 必须是对象`);
        return;
      }
      const inst = typeof item.inst === 'string' ? item.inst.trim() : '';
      if (!inst) {
        errors.push(`modules[${idx}] 缺少有效的 inst（实例名）`);
        return;
      }
      if (instMap.has(inst)) {
        errors.push(`模块实例名重复: "${inst}"`);
        return;
      }
      const mod = moduleMap.get(item.id);
      if (!mod) {
        errors.push(`未知模块 id: "${item.id}"（实例 "${inst}"）`);
        return;
      }

      // 校验参数
      const rawParams = item.params === undefined ? {} : item.params;
      if (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams)) {
        errors.push(`实例 "${inst}" 的 params 必须是对象`);
      } else {
        const schema = mod.params || {};
        for (const [k, v] of Object.entries(rawParams)) {
          const def = schema[k];
          if (!def) {
            errors.push(`实例 "${inst}" (${mod.id}) 包含未知参数: "${k}"`);
            continue;
          }
          if (def.type && typeof v !== def.type) {
            errors.push(`实例 "${inst}" 参数 "${k}" 类型应为 ${def.type}，实际为 ${typeof v}`);
            continue;
          }
          if (def.type === 'number') {
            if (!Number.isFinite(v)) {
              errors.push(`实例 "${inst}" 参数 "${k}" 必须是有限数字`);
            } else {
              if (typeof def.min === 'number' && v < def.min) {
                errors.push(`实例 "${inst}" 参数 "${k}"=${v} 小于最小值 ${def.min}`);
              }
              if (typeof def.max === 'number' && v > def.max) {
                errors.push(`实例 "${inst}" 参数 "${k}"=${v} 大于最大值 ${def.max}`);
              }
            }
          }
          if (Array.isArray(def.enum) && !def.enum.includes(v)) {
            errors.push(`实例 "${inst}" 参数 "${k}"="${v}" 不在允许枚举 [${def.enum.join(', ')}] 中`);
          }
        }
      }

      const portMap = new Map(
        (mod.ports || []).map((p) => {
          // 双极型 NE555P 最低供电 4.5V，动态收紧 VCC 端口的 voltageMin
          if (
            mod.id === 'ne555_astable' &&
            p.name === 'VCC' &&
            rawParams &&
            rawParams.variant === 'bipolar'
          ) {
            return [p.name, { ...p, voltageMin: 4.5 }];
          }
          return [p.name, p];
        })
      );
      // mcu_ch32v203 按参数动态确定 GPIO1..N 端口
      if (mod.id === 'mcu_ch32v203' && typeof mod.resolveGpioPins === 'function') {
        for (const key of [...portMap.keys()]) {
          if (key.startsWith('GPIO')) portMap.delete(key);
        }
        const mergedForGpio = {
          gpioCount: rawParams && rawParams.gpioCount !== undefined ? rawParams.gpioCount : mod.params.gpioCount.default,
          gpioPins: rawParams && rawParams.gpioPins !== undefined ? rawParams.gpioPins : mod.params.gpioPins.default,
        };
        const gpioList = mod.resolveGpioPins(mergedForGpio);
        gpioList.forEach((_, i) => {
          portMap.set(`GPIO${i + 1}`, { name: `GPIO${i + 1}`, kind: 'gpio' });
        });
      }
      instMap.set(inst, { mod, params: rawParams || {}, portMap });

      // 收集模块级参数偏差等非阻断警告
      if (typeof mod.getWarnings === 'function') {
        const mergedParams = {};
        for (const [k, def] of Object.entries(mod.params || {})) {
          mergedParams[k] = rawParams && rawParams[k] !== undefined ? rawParams[k] : def.default;
        }
        const modWarnings = mod.getWarnings(mergedParams, inst);
        if (Array.isArray(modWarnings)) {
          for (const w of modWarnings) warnings.push(w);
        }
      }
    });
  }

  // 校验 connections 与端口兼容性
  const uf = new UnionFind();
  const portMeta = new Map(); // "inst.port" -> portDef

  if (!Array.isArray(plan.connections)) {
    errors.push('plan.connections 必须是数组');
  } else {
    plan.connections.forEach((conn, idx) => {
      if (!conn || typeof conn !== 'object') {
        errors.push(`connections[${idx}] 必须是对象`);
        return;
      }
      const from = parsePortRef(conn.from);
      const to = parsePortRef(conn.to);
      if (!from) {
        errors.push(`connections[${idx}].from 格式非法: "${conn.from}"（应为 "实例名.端口名"）`);
        return;
      }
      if (!to) {
        errors.push(`connections[${idx}].to 格式非法: "${conn.to}"（应为 "实例名.端口名"）`);
        return;
      }

      const fromEntry = instMap.get(from.inst);
      const toEntry = instMap.get(to.inst);
      if (!fromEntry) {
        errors.push(`connections[${idx}].from 引用了不存在的模块实例: "${from.inst}"`);
        return;
      }
      if (!toEntry) {
        errors.push(`connections[${idx}].to 引用了不存在的模块实例: "${to.inst}"`);
        return;
      }

      const fromPort = fromEntry.portMap.get(from.port);
      const toPort = toEntry.portMap.get(to.port);
      if (!fromPort) {
        errors.push(`connections[${idx}].from 引用了未知端口: "${from.inst}.${from.port}"`);
        return;
      }
      if (!toPort) {
        errors.push(`connections[${idx}].to 引用了未知端口: "${to.inst}.${to.port}"`);
        return;
      }

      const keyA = `${from.inst}.${from.port}`;
      const keyB = `${to.inst}.${to.port}`;
      portMeta.set(keyA, fromPort);
      portMeta.set(keyB, toPort);
      uf.union(keyA, keyB);
    });
  }

  // 按合并后的网络检查 kind 与电压兼容性
  for (const group of uf.groups()) {
    const categories = new Set(group.map((k) => getKindCategory(portMeta.get(k).kind)));
    if (categories.size > 1) {
      const detail = group.map((k) => `${k}(${portMeta.get(k).kind})`).join(' <-> ');
      errors.push(`端口类型不兼容，不能接入同一网络: ${detail}`);
      continue;
    }

    const cat = [...categories][0];
    if (cat === 'signal') {
      const outputs = group.filter((k) => portMeta.get(k).kind === 'signal_out');
      if (outputs.length > 1) {
        errors.push(`信号网络存在多个输出驱动冲突: ${outputs.join(', ')}`);
      }
    } else if (cat === 'power') {
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const msg = checkVoltageCompatibility(
            portMeta.get(group[i]),
            portMeta.get(group[j]),
            group[i],
            group[j]
          );
          if (msg) errors.push(msg);
        }
      }
    } else if (cat === 'i2c_sda' || cat === 'i2c_scl') {
      // 检查同一 I2C 总线上是否重复开启了多组上拉电阻
      const pullupInsts = [];
      for (const k of group) {
        const parsed = parsePortRef(k);
        if (!parsed) continue;
        const entry = instMap.get(parsed.inst);
        if (!entry) continue;
        const pullupDef = entry.mod?.params?.pullups;
        if (!pullupDef) continue;
        const enabled = entry.params.pullups !== undefined ? entry.params.pullups : pullupDef.default;
        if (enabled === true) {
          pullupInsts.push(parsed.inst);
        }
      }
      if (pullupInsts.length > 1) {
        warnings.push(
          `I2C 总线 (${cat}) 存在多组上拉电阻：${pullupInsts.join(', ')} 均启用了 pullups=true，同一总线建议仅保留一组上拉`
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * 两阶段选料第 1 阶段：异步收集并解析 plan 中声明式模块的被动件需求
 * @param {object} plan
 * @param {{ driver?: object, sessionId?: string, cachePath?: string, useCache?: boolean, includeDrafts?: boolean, userDir?: string, extraModules?: Array }} [options]
 * @returns {Promise<{ ok: boolean, resolvedPassives: Record<string, object>, items: Array, errors: string[] }>}
 */
async function prepareModuleParts(plan, options = {}) {
  const { driver = null, sessionId = null, cachePath, useCache, ...moduleOptions } = options || {};
  const moduleMap = buildModuleMap(moduleOptions);
  const needs = collectPassiveNeeds(plan, moduleMap);
  if (needs.length === 0) {
    return { ok: true, resolvedPassives: {}, items: [], errors: [] };
  }

  const resolvedList = await resolvePassives({
    driver,
    sessionId,
    items: needs,
    cachePath,
    useCache,
  });

  const resolvedPassives = {};
  const errors = [];
  const items = [];

  for (let i = 0; i < needs.length; i++) {
    const need = needs[i];
    const res = resolvedList[i];
    items.push({ ...need, result: res });
    if (res && res.ok) {
      resolvedPassives[need.key] = res;
    } else {
      errors.push(
        `模块 ${need.moduleId} (${need.inst}.${need.role}) 被动件选料失败: ${res?.error || '未知错误'}`
      );
    }
  }

  return {
    ok: errors.length === 0,
    resolvedPassives,
    items,
    errors,
  };
}

/**
 * 独立预解析入口：供 runDesign 在电路仿真前调用。
 * 若静态表与本地缓存已全部命中，则直接返回（不启动客户端）；
 * 否则自动开关一个 headless 会话完成实时选料并关闭会话。
 */
async function prepareModulePartsStandalone({
  plan,
  driver = null,
  cachePath,
  useCache = true,
  ...moduleOptions
} = {}) {
  // 先尝试仅用静态表 + 缓存，全部命中则免启动客户端
  const localAttempt = await prepareModuleParts(plan, {
    driver: null,
    sessionId: null,
    cachePath,
    useCache,
    ...moduleOptions,
  });
  if (localAttempt.ok) {
    return localAttempt;
  }

  const lceda = driver || require('../lceda').createDriver();
  const opened = await lceda.open({ headless: true });
  const sessionId = opened && opened.sessionId;
  try {
    return await prepareModuleParts(plan, {
      driver: lceda,
      sessionId,
      cachePath,
      useCache,
      ...moduleOptions,
    });
  } finally {
    if (sessionId) {
      try {
        await lceda.close(sessionId, { destroy: true });
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 展开方案为 W1 兼容的电路 IR
 * @param {object} plan
 * @returns {{ ok: boolean, ir: object | null, errors: string[], warnings: string[] }}
 */
function expandPlan(plan, options) {
  const check = validatePlan(plan, options);
  if (!check.ok) {
    return { ok: false, ir: null, errors: check.errors, warnings: check.warnings || [] };
  }
  const moduleMap = buildModuleMap(options);
  const resolvedPassives = options && options.resolvedPassives ? options.resolvedPassives : null;
  const simMetaByRef = new Map();

  // 全局唯一位号分配器
  const refCounters = new Map();
  const alloc = {
    ref(prefix) {
      const p = String(prefix || 'X').trim().toUpperCase();
      const next = (refCounters.get(p) || 0) + 1;
      refCounters.set(p, next);
      return `${p}${next}`;
    },
  };

  const components = [];
  const noConnect = [];
  const pinUf = new UnionFind();
  const instBuildMap = new Map(); // inst -> { mod, built }
  const portPinMap = new Map(); // "inst.port" -> string[]
  const portMeta = new Map(); // "inst.port" -> portDef
  const internalNets = []; // { inst, name, pins }

  for (const item of plan.modules) {
    const inst = item.inst.trim();
    const mod = moduleMap.get(item.id);
    const mergedParams = {};
    for (const [k, def] of Object.entries(mod.params || {})) {
      mergedParams[k] = item.params && item.params[k] !== undefined ? item.params[k] : def.default;
    }

    const built = mod.build(mergedParams, alloc, { resolvedPassives });
    instBuildMap.set(inst, { mod, built });

    for (const comp of built.components || []) {
      if (comp.sim || comp.pinNames) {
        simMetaByRef.set(comp.ref, {
          ...(comp.sim ? { sim: comp.sim } : {}),
          ...(comp.pinNames ? { pinNames: comp.pinNames } : {}),
        });
      }
      components.push({
        ref: comp.ref,
        lcsc: comp.lcsc,
        group: comp.group || inst,
        ...(comp.value !== undefined ? { value: comp.value } : {}),
        ...(comp.desc !== undefined ? { desc: comp.desc } : {}),
        ...(comp.note !== undefined ? { note: comp.note } : {}),
      });
    }

    for (const nc of built.noConnect || []) {
      noConnect.push(nc);
    }

    // 注册模块内部网络
    for (const net of built.nets || []) {
      const pins = (net.pins || []).map((p) => String(p).trim()).filter(Boolean);
      if (pins.length === 0) continue;
      for (let i = 0; i < pins.length; i++) {
        pinUf.add(pins[i]);
        if (i > 0) pinUf.union(pins[0], pins[i]);
      }
      internalNets.push({ inst, name: net.name, pins });
    }

    // 注册模块端口引脚
    const pDefs = new Map((mod.ports || []).map((p) => [p.name, p]));
    for (const [portName, rawPins] of Object.entries(built.ports || {})) {
      const pins = (rawPins || []).map((p) => String(p).trim()).filter(Boolean);
      const key = `${inst}.${portName}`;
      portPinMap.set(key, pins);
      portMeta.set(key, pDefs.get(portName) || { name: portName, kind: 'unknown' });
      for (let i = 0; i < pins.length; i++) {
        pinUf.add(pins[i]);
        if (i > 0) pinUf.union(pins[0], pins[i]);
      }
    }
  }

  // 用 connections 合并端口对应的引脚
  const connectedPorts = new Set();
  for (const conn of plan.connections || []) {
    const from = parsePortRef(conn.from);
    const to = parsePortRef(conn.to);
    const keyA = `${from.inst}.${from.port}`;
    const keyB = `${to.inst}.${to.port}`;
    connectedPorts.add(keyA);
    connectedPorts.add(keyB);
    const pinsA = portPinMap.get(keyA) || [];
    const pinsB = portPinMap.get(keyB) || [];
    if (pinsA.length > 0 && pinsB.length > 0) {
      pinUf.union(pinsA[0], pinsB[0]);
    }
  }

  // 按引脚连通分量构造最终网络列表
  const usedNetNames = new Set();
  function allocNetName(base) {
    let candidate = String(base || 'NET').replace(/[^A-Za-z0-9_]/g, '_');
    if (!usedNetNames.has(candidate)) {
      usedNetNames.add(candidate);
      return candidate;
    }
    let idx = 2;
    while (usedNetNames.has(`${candidate}_${idx}`)) idx++;
    const finalName = `${candidate}_${idx}`;
    usedNetNames.add(finalName);
    return finalName;
  }

  // 为每个连通分量找一个语义清晰的网名
  const rootToPins = new Map();
  for (const grp of pinUf.groups()) {
    rootToPins.set(pinUf.find(grp[0]), grp);
  }

  const rootToPorts = new Map();
  for (const [portKey, pins] of portPinMap.entries()) {
    if (pins.length === 0) continue;
    const r = pinUf.find(pins[0]);
    if (!rootToPorts.has(r)) rootToPorts.set(r, []);
    rootToPorts.get(r).push(portKey);
  }

  const rootToInternal = new Map();
  for (const inet of internalNets) {
    if (inet.pins.length === 0) continue;
    const r = pinUf.find(inet.pins[0]);
    if (!rootToInternal.has(r)) rootToInternal.set(r, []);
    rootToInternal.get(r).push(`${inet.inst}_${inet.name}`);
  }

  const nets = [];
  for (const [root, pins] of rootToPins.entries()) {
    const portsInNet = rootToPorts.get(root) || [];
    const internalsInNet = rootToInternal.get(root) || [];

    // 未连接的单引脚端口不强行建单引脚网络（由编译器自动 setNoConnect）
    const hasConnectedPort = portsInNet.some((k) => connectedPorts.has(k));
    if (pins.length === 1 && !hasConnectedPort && internalsInNet.length === 0) {
      continue;
    }

    let preferredName = null;
    if (portsInNet.length > 0) {
      const hasGround = portsInNet.some((k) => portMeta.get(k)?.kind === 'ground');
      if (hasGround) {
        preferredName = 'GND';
      } else {
        const powerOut = portsInNet.find((k) => portMeta.get(k)?.kind === 'power_out');
        const powerIo = portsInNet.find((k) => portMeta.get(k)?.kind === 'power_io');
        const powerIn = portsInNet.find((k) => portMeta.get(k)?.kind === 'power_in');
        const sigOut = portsInNet.find((k) => portMeta.get(k)?.kind === 'signal_out');
        if (powerOut) {
          preferredName = resolvePowerNetName(powerOut, instBuildMap);
        } else if (powerIo) {
          preferredName = resolvePowerNetName(powerIo, instBuildMap);
        } else if (powerIn) {
          preferredName = resolvePowerNetName(powerIn, instBuildMap);
        } else if (sigOut) {
          const parsed = parsePortRef(sigOut);
          preferredName = `${parsed.inst}_${parsed.port}`;
        } else {
          const parsed = parsePortRef(portsInNet[0]);
          preferredName = `${parsed.inst}_${parsed.port}`;
        }
      }
    } else if (internalsInNet.length > 0) {
      preferredName = internalsInNet[0];
    } else {
      preferredName = 'NET';
    }

    nets.push({
      name: allocNetName(preferredName),
      pins,
    });
  }

  const rawIr = {
    name: plan.name.trim(),
    board: {
      widthMm: plan.board.widthMm,
      heightMm: plan.board.heightMm,
      layers: plan.board.layers === undefined ? 2 : plan.board.layers,
    },
    components,
    nets,
    noConnect,
    locked: plan.locked && typeof plan.locked === 'object' ? { ...plan.locked } : {},
  };

  const validated = validateIr(rawIr);
  if (!validated.ok) {
    return { ok: false, ir: null, errors: validated.errors, warnings: check.warnings || [] };
  }

  // 回填声明式模块的仿真模板与引脚名元数据，供 buildSimCircuit 读取
  if (simMetaByRef.size > 0 && Array.isArray(validated.normalized?.components)) {
    for (const c of validated.normalized.components) {
      const meta = simMetaByRef.get(c.ref);
      if (meta) {
        if (meta.sim) c.sim = meta.sim;
        if (meta.pinNames) c.pinNames = meta.pinNames;
      }
    }
  }

  return { ok: true, ir: validated.normalized, errors: [], warnings: check.warnings || [] };
}

module.exports = {
  loadModules,
  listModules,
  getModule,
  validatePlan,
  expandPlan,
  prepareModuleParts,
  prepareModulePartsStandalone,
  resolvePassives,
  makePassiveCacheKey,
  DEFAULT_CACHE_PATH,
  PIN_NAMES_BY_LCSC,
  getPinFunctionName,
  // 声明式 JSON 模块与安全求值、基础库被动件、用户模块库
  MODULE_FORMAT,
  ID_PATTERN,
  ALLOWED_PORT_KINDS,
  validateModuleJson,
  compileJsonModule,
  evalSafeExpr,
  validateSafeExpr,
  evalCalcMap,
  PASSIVE_TABLE,
  parsePassiveValue,
  pickPassive,
  DEFAULT_USER_DIR,
  loadUserModules,
  saveDraft,
  approveDraft,
  rejectDraft,
  removeUserModule,
  listModuleDrafts,
  listUserModules,
};
