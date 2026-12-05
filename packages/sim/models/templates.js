'use strict';

/**
 * 通用器件行为仿真模板（packages/sim/models/templates.js）
 *
 * 为声明式 JSON 模块（format: "lceda-agent/module@1"）的主芯片提供通用行为级仿真模型：
 * - ldo: 低压差线性稳压器（Vout、dropoutMv@I、iqUa、ilimMa）
 * - buck: 降压开关稳压器（理想平均模型：效率、Vout、ilim，不做开关细节）
 * - boost: 升压开关稳压器（理想平均模型：效率、Vout、ilim，不做开关细节）
 * - charger_linear: 线性充电管理 IC（Vfloat、Icharge 由 prog 公式或参数决定，支持 CC/CV 切换）
 * - load_const: 恒流供电负载（Iq / 典型工作电流，无 sim 定义时的默认降级模板）
 * - opamp_ideal: 理想运放（开环增益、可选 GBW 单极点、轨到轨钳位）
 * - switch: 理想开关（Ron / Roff / closed）
 * - diode_generic: 通用二极管（Vf@If 拟合 Shockley 参数）
 * - mosfet_switch: MOSFET 开关（Rdson、Vth、nmos/pmos）
 */

const VT = 0.02585; // 25°C 热电压 (V)

function readNodeV(ctx, node) {
  if (!node || node === '0') return 0;
  if (typeof ctx.v === 'function') return Number(ctx.v(node)) || 0;
  if (typeof ctx.getV === 'function') return Number(ctx.getV(node)) || 0;
  if (ctx.v && typeof ctx.v === 'object') return Number(ctx.v[node]) || 0;
  if (typeof ctx.voltage === 'function') return Number(ctx.voltage(node)) || 0;
  return 0;
}

function stampG(ctx, a, b, g) {
  if (!Number.isFinite(g) || g <= 0 || a === b) return;
  if (typeof ctx.addConductance === 'function') return ctx.addConductance(a, b, g);
  if (typeof ctx.stampG === 'function') return ctx.stampG(a, b, g);
  if (typeof ctx.addG === 'function') return ctx.addG(a, b, g);
  if (typeof ctx.stampResistor === 'function') return ctx.stampResistor(a, b, 1 / g);
}

function stampI(ctx, a, b, current) {
  if (!Number.isFinite(current) || current === 0 || a === b) return;
  if (typeof ctx.addCurrentSource === 'function') return ctx.addCurrentSource(a, b, current);
  if (typeof ctx.stampI === 'function') return ctx.stampI(a, b, current);
  if (typeof ctx.addI === 'function') return ctx.addI(a, b, current);
  if (typeof ctx.addCurrent === 'function') return ctx.addCurrent(a, b, current);
}

function stampNortonVoltage(ctx, a, b, vEq, rEq) {
  const g = 1 / Math.max(rEq, 1e-6);
  stampG(ctx, a, b, g);
  stampI(ctx, b, a, vEq * g);
}

function numParam(params, keys, fallback) {
  if (!params || typeof params !== 'object') return fallback;
  for (const k of keys) {
    if (params[k] !== undefined && params[k] !== null && Number.isFinite(Number(params[k]))) {
      return Number(params[k]);
    }
  }
  return fallback;
}

/**
 * 从 pinNames（{ "1": "VIN", "2": "GND", ... }）按别名列表反查引脚号
 */
function findPinByAliases(pinNames, aliases, fallbackPin = null) {
  if (pinNames && typeof pinNames === 'object') {
    const normAliases = aliases.map((a) => String(a).trim().toUpperCase());
    // 1. 精确匹配
    for (const alias of normAliases) {
      for (const [pinNum, rawName] of Object.entries(pinNames)) {
        const name = String(rawName || '').trim().toUpperCase();
        const base = name.split('(')[0].trim();
        const paren = name.match(/\(([^)]+)\)/);
        if (name === alias || base === alias || (paren && paren[1].trim() === alias)) {
          return pinNum;
        }
      }
    }
    // 2. 前缀/包含匹配（例如 VDD_1 匹配 VDD）
    for (const alias of normAliases) {
      for (const [pinNum, rawName] of Object.entries(pinNames)) {
        const name = String(rawName || '').trim().toUpperCase();
        if (name.startsWith(alias + '_') || name.startsWith(alias + '/')) {
          return pinNum;
        }
      }
    }
  }
  return fallbackPin;
}

/**
 * 从 IR 反查某节点上的接地电阻（用于 charger_linear 的 PROG 脚）
 */
function findPullDownResistor(nodeName, components, pinToNode, modelMap) {
  if (!nodeName || nodeName === '0' || !Array.isArray(components)) return null;
  for (const c of components) {
    const m = modelMap && modelMap.get(c.ref);
    if (!m || m.id !== 'resistor') continue;
    const n1 = pinToNode.get(`${c.ref}.1`);
    const n2 = pinToNode.get(`${c.ref}.2`);
    if ((n1 === nodeName && n2 === '0') || (n2 === nodeName && n1 === '0')) {
      return { ref: c.ref, ohm: m.value };
    }
  }
  return null;
}

const SIM_TEMPLATES = {
  ldo: {
    id: 'ldo',
    title: '通用 LDO 线性稳压器模板',
    source: '由模块 JSON sim.params 提供（来自器件数据手册）',
    approximation: '行为级压控稳压源 + 压差/静态电流/限流模型，忽略 PSRR 频响与瞬态过冲',
    defaultParams: { vout: 3.3, dropoutMv: 200, dropoutMa: 100, iqUa: 50, ilimMa: 500, rOut: 0.2, vCeHigh: 1.2 },
  },
  buck: {
    id: 'buck',
    title: '通用 Buck 降压稳压器模板（理想平均模型）',
    source: '由模块 JSON sim.params 提供（来自器件数据手册）',
    approximation: '理想平均功率守恒模型（Iin = Pout / (η·Vin) + Iq），不含开关纹波与电感电流细节',
    defaultParams: { vout: 3.3, efficiency: 0.88, ilimMa: 1000, iqUa: 100, rOut: 0.05, vMin: 2.5 },
  },
  boost: {
    id: 'boost',
    title: '通用 Boost 升压稳压器模板（理想平均模型）',
    source: '由模块 JSON sim.params 提供（来自器件数据手册）',
    approximation: '理想平均功率守恒模型（Iin = Pout / (η·Vin) + Iq），不含开关纹波与电感电流细节',
    defaultParams: { vout: 5.0, efficiency: 0.85, ilimMa: 1000, iqUa: 100, rOut: 0.08, vMin: 1.8 },
  },
  charger_linear: {
    id: 'charger_linear',
    title: '通用线性锂电充电 IC 模板',
    source: '由模块 JSON sim.params 提供（来自器件数据手册）',
    approximation: '行为级 CC/CV 模型（支持 PROG 电阻公式与涓流/恒流/恒压切换），不含热调节与计时器',
    defaultParams: { vFloat: 4.2, kProg: 1200, vTrickle: 2.9, vUvlo: 4.0, vCeHigh: 1.2, rCvOut: 0.15 },
  },
  load_const: {
    id: 'load_const',
    title: '通用恒流供电负载模板',
    source: '由模块 JSON sim.params 提供或默认静态负载',
    approximation: '仅供电负载：电源脚简化为平滑恒流负载，其余 IO 视为高阻',
    defaultParams: { iqMa: 10, vMin: 1.5 },
  },
  opamp_ideal: {
    id: 'opamp_ideal',
    title: '通用理想运放模板（轨到轨）',
    source: '由模块 JSON sim.params 提供（来自器件数据手册）',
    approximation: '高输入阻抗受控电压源 + 轨到轨输出钳位，可选单极点带宽近似',
    defaultParams: { gain: 1e5, gbwHz: 0, rIn: 1e8, rOut: 10, vPosDefault: 5.0, vNegDefault: 0.0 },
  },
  switch: {
    id: 'switch',
    title: '通用开关模板',
    source: '由模块 JSON sim.params 提供',
    approximation: '理想二态电阻开关（导通 rOn / 断开 rOff）',
    defaultParams: { closed: true, rOn: 0.05, rOff: 1e8 },
  },
  diode_generic: {
    id: 'diode_generic',
    title: '通用二极管模板',
    source: '由模块 JSON sim.params 提供（Vf@If 拟合 Shockley 参数）',
    approximation: 'Shockley 二极管方程 + 串联电阻 Rs，忽略结电容与反向恢复',
    defaultParams: { vf: 0.7, ifMa: 10, n: 1.5, rs: 0.5 },
  },
  mosfet_switch: {
    id: 'mosfet_switch',
    title: '通用 MOSFET 开关模板',
    source: '由模块 JSON sim.params 提供（Rdson、Vth）',
    approximation: '阈值平滑切换导通电阻模型，忽略米勒电容与体二极管反向恢复',
    defaultParams: { type: 'nmos', rdson: 0.05, vth: 1.5, rOff: 1e8 },
  },
};

function listTemplates() {
  return Object.values(SIM_TEMPLATES);
}

/**
 * 将模板模型写入 Circuit
 */
function applyTemplateModel({
  circuit,
  comp,
  template,
  params = {},
  pinNames = null,
  getPinNode,
  components = [],
  pinToNode = new Map(),
  modelMap = new Map(),
  probes = null,
  recordRail = () => {},
}) {
  const tplId = String(template || 'load_const').trim().toLowerCase();
  const ref = comp.ref;
  const group = comp.group || 'default';
  const p = params && typeof params === 'object' ? params : {};

  switch (tplId) {
    case 'ldo': {
      const vOutNom = numParam(p, ['vout', 'Vout', 'vOut', 'vOutNom'], 3.3);
      const dropoutMv = numParam(p, ['dropoutMv', 'vDropoutMv'], 200);
      const dropoutMa = numParam(p, ['dropoutMa', 'dropoutI'], 100);
      const iqUa = numParam(p, ['iqUa', 'IqUa'], 50);
      const ilimMa = numParam(p, ['ilimMa', 'iLimitMa', 'ilim'], 500);
      const vCeHigh = numParam(p, ['vCeHigh'], 1.2);
      const vDropoutBase = dropoutMv / 1000;
      const iqA = Math.max(1e-7, iqUa * 1e-6);
      const iLimitA = Math.max(1e-3, ilimMa * 1e-3);
      // 输出内阻：如果未显式指定，用压差/额定电流的一小部分近似（保证轻载精度）
      const rOut = numParam(p, ['rOut'], Math.min(0.5, Math.max(0.05, (vDropoutBase / Math.max(0.05, dropoutMa / 1000)) * 0.1)));

      const pinVin = findPinByAliases(pinNames, ['VIN', 'IN', 'VCC', 'VDD'], '1');
      const pinGnd = findPinByAliases(pinNames, ['GND', 'VSS', 'ADJ'], '2');
      const pinVout = findPinByAliases(pinNames, ['VOUT', 'OUT'], '3');
      const pinEn = findPinByAliases(pinNames, ['EN', 'CE', 'SHDN'], null);

      const nVin = getPinNode(ref, pinVin);
      const nGnd = getPinNode(ref, pinGnd);
      const nVout = getPinNode(ref, pinVout);
      const nEn = pinEn ? getPinNode(ref, pinEn) : null;
      recordRail(nVin);
      recordRail(nVout);

      const nodes = nEn ? [nVin, nGnd, nVout, nEn] : [nVin, nGnd, nVout];
      circuit.add({
        type: 'B',
        name: ref,
        nodes,
        stamp(ctx) {
          const vGnd = readNodeV(ctx, nGnd);
          const vVin = readNodeV(ctx, nVin) - vGnd;
          const vVout = readNodeV(ctx, nVout) - vGnd;
          const enabled = nEn && !nEn.startsWith('__nc_') ? (readNodeV(ctx, nEn) - vGnd) >= vCeHigh : true;

          if (!enabled || vVin < 0.8) {
            stampG(ctx, nVout, nGnd, 1e-6);
            return;
          }

          // 静态电流
          stampI(ctx, nVin, nGnd, iqA);

          // 目标输出受压差限制：Vout <= Vin - Vdropout
          const vTarget = Math.min(vOutNom, Math.max(0, vVin - vDropoutBase));
          const iEst = Math.max(0, (vTarget - vVout) / rOut);

          if (iEst > iLimitA) {
            // 限流保护：按恒流 iLimitA 输出
            stampI(ctx, nGnd, nVout, iLimitA);
            stampG(ctx, nVout, nGnd, 1e-4);
            stampI(ctx, nVin, nGnd, iLimitA);
          } else {
            stampNortonVoltage(ctx, nVout, nGnd, vTarget, rOut);
            // 线性稳压器输入电流 ≈ 输出电流 + Iq
            if (iEst > 0) {
              stampI(ctx, nVin, nGnd, iEst);
            }
          }
        },
      });

      if (probes && Array.isArray(probes.ldos)) {
        probes.ldos.push({
          ref,
          group,
          vin: nVin,
          vout: nVout,
          vOutNom,
          vDropout: vDropoutBase,
          iLimitA,
        });
      }
      return true;
    }

    case 'buck':
    case 'boost': {
      const isBuck = tplId === 'buck';
      const vOutNom = numParam(p, ['vout', 'Vout', 'vOut'], isBuck ? 3.3 : 5.0);
      const eff = Math.min(0.99, Math.max(0.2, numParam(p, ['efficiency', 'eff', 'eta'], isBuck ? 0.88 : 0.85)));
      const ilimMa = numParam(p, ['ilimMa', 'ilim', 'iLimitMa'], 1000);
      const iqUa = numParam(p, ['iqUa', 'IqUa'], 100);
      const rOut = numParam(p, ['rOut'], 0.05);
      const vMin = numParam(p, ['vMin'], isBuck ? 2.5 : 1.8);
      const iLimitA = Math.max(1e-3, ilimMa * 1e-3);
      const iqA = Math.max(0, iqUa * 1e-6);

      const pinVin = findPinByAliases(pinNames, ['VIN', 'IN', 'VCC', 'PVIN'], '1');
      const pinGnd = findPinByAliases(pinNames, ['GND', 'PGND', 'AGND', 'VSS'], '2');
      const pinVout = findPinByAliases(pinNames, ['VOUT', 'OUT', 'SW', 'LX'], '3');
      const pinEn = findPinByAliases(pinNames, ['EN', 'CE', 'SHDN'], null);

      const nVin = getPinNode(ref, pinVin);
      const nGnd = getPinNode(ref, pinGnd);
      const nVout = getPinNode(ref, pinVout);
      const nEn = pinEn ? getPinNode(ref, pinEn) : null;
      recordRail(nVin);
      recordRail(nVout);

      const nodes = nEn ? [nVin, nGnd, nVout, nEn] : [nVin, nGnd, nVout];
      circuit.add({
        type: 'B',
        name: ref,
        nodes,
        stamp(ctx) {
          const vGnd = readNodeV(ctx, nGnd);
          const vVin = readNodeV(ctx, nVin) - vGnd;
          const vVout = readNodeV(ctx, nVout) - vGnd;
          const enabled = nEn && !nEn.startsWith('__nc_') ? (readNodeV(ctx, nEn) - vGnd) >= 1.2 : true;

          if (!enabled || vVin < vMin) {
            stampG(ctx, nVout, nGnd, 1e-6);
            return;
          }

          // Buck 不能升压，Boost 不能降压（理想平均模型）
          const vTarget = isBuck ? Math.min(vOutNom, vVin * 0.98) : Math.max(vOutNom, vVin);
          const iEst = Math.max(0, (vTarget - vVout) / rOut);
          let iOutActual = iEst;

          if (iEst > iLimitA) {
            iOutActual = iLimitA;
            stampI(ctx, nGnd, nVout, iLimitA);
            stampG(ctx, nVout, nGnd, 1e-4);
          } else {
            stampNortonVoltage(ctx, nVout, nGnd, vTarget, rOut);
          }

          // 功率守恒：Iin = Pout / (η * Vin) + Iq
          const pOut = Math.max(0, Math.max(0, vVout) * iOutActual);
          const iIn = (vVin > 0.5 ? pOut / (eff * vVin) : 0) + iqA;
          if (iIn > 0) {
            stampI(ctx, nVin, nGnd, iIn);
          }
        },
      });

      if (probes && Array.isArray(probes.ldos)) {
        probes.ldos.push({
          ref,
          group,
          kind: tplId,
          vin: nVin,
          vout: nVout,
          vOutNom,
          efficiency: eff,
          iLimitA,
        });
      }
      return true;
    }

    case 'charger_linear': {
      const vFloat = numParam(p, ['vFloat', 'Vfloat', 'vfloat'], 4.2);
      const kProg = numParam(p, ['kProg', 'Kprog'], 1200);
      const vTrickle = numParam(p, ['vTrickle'], 2.9);
      const vUvlo = numParam(p, ['vUvlo'], 4.0);
      const vCeHigh = numParam(p, ['vCeHigh'], 1.2);
      const rCvOut = numParam(p, ['rCvOut'], 0.15);
      const directIchargeMa = numParam(p, ['ichargeMa', 'IchargeMa', 'iChargeMa'], NaN);

      const pinVcc = findPinByAliases(pinNames, ['VCC', 'VIN', 'IN'], '4');
      const pinGnd = findPinByAliases(pinNames, ['GND', 'VSS'], '3');
      const pinBat = findPinByAliases(pinNames, ['BAT', 'VBAT', 'OUT'], '5');
      const pinProg = findPinByAliases(pinNames, ['PROG', 'ISET', 'RPROG'], '2');
      const pinCe = findPinByAliases(pinNames, ['CE', 'EN'], null);

      const nVcc = getPinNode(ref, pinVcc);
      const nGnd = getPinNode(ref, pinGnd);
      const nBat = getPinNode(ref, pinBat);
      const nProg = pinProg ? getPinNode(ref, pinProg) : null;
      const nCe = pinCe ? getPinNode(ref, pinCe) : null;
      recordRail(nVcc);
      recordRail(nBat);

      let iSetA;
      let rProgOhm = null;
      if (Number.isFinite(directIchargeMa) && directIchargeMa > 0) {
        iSetA = directIchargeMa / 1000;
      } else {
        const progRes = nProg ? findPullDownResistor(nProg, components, pinToNode, modelMap) : null;
        rProgOhm = progRes ? progRes.ohm : numParam(p, ['rProgOhm'], 2000);
        iSetA = kProg / Math.max(1, rProgOhm);
      }

      const nodes = [nVcc, nGnd, nBat];
      if (nProg && !nProg.startsWith('__nc_')) nodes.push(nProg);
      if (nCe && !nCe.startsWith('__nc_')) nodes.push(nCe);

      circuit.add({
        type: 'B',
        name: ref,
        nodes,
        stamp(ctx) {
          const vGnd = readNodeV(ctx, nGnd);
          const vVcc = readNodeV(ctx, nVcc) - vGnd;
          const vBat = readNodeV(ctx, nBat) - vGnd;
          const enabled = vVcc >= vUvlo && (nCe && !nCe.startsWith('__nc_') ? (readNodeV(ctx, nCe) - vGnd) >= vCeHigh : true);

          if (!enabled) {
            return;
          }

          if (nProg && !nProg.startsWith('__nc_')) {
            stampNortonVoltage(ctx, nProg, nGnd, 1.0, 50);
          }

          if (vBat < vFloat - 0.02) {
            // 恒流充电（CC）或涓流充电
            const iChg = vBat < vTrickle ? iSetA * 0.1 : iSetA;
            stampI(ctx, nVcc, nBat, iChg);
          } else {
            // 恒压浮充（CV）
            stampNortonVoltage(ctx, nBat, nGnd, vFloat, rCvOut);
          }
        },
      });

      if (probes && Array.isArray(probes.chargers)) {
        probes.chargers.push({
          ref,
          group,
          vcc: nVcc,
          bat: nBat,
          prog: nProg,
          rProgOhm,
          expectedChargeCurrentA: iSetA,
          vFloat,
        });
      }
      return true;
    }

    case 'load_const': {
      const iqMa = numParam(p, ['iqMa', 'IqMa', 'iTypMa', 'iRunMa'], NaN);
      const iqUa = numParam(p, ['iqUa', 'IqUa'], NaN);
      const iqA = Number.isFinite(iqMa)
        ? iqMa * 1e-3
        : Number.isFinite(iqUa)
          ? iqUa * 1e-6
          : numParam(p, ['iqA', 'Iq'], 0.01);
      const vMin = numParam(p, ['vMin'], 1.5);

      const pinVdd = findPinByAliases(pinNames, ['VDD', 'VCC', 'VIN', 'VBUS', 'VBAT', '3V3', '5V'], '1');
      const pinGnd = findPinByAliases(pinNames, ['GND', 'VSS', 'AGND', 'DGND'], '2');
      const nVdd = getPinNode(ref, pinVdd);
      const nGnd = getPinNode(ref, pinGnd);
      recordRail(nVdd);

      circuit.add({
        type: 'B',
        name: ref,
        nodes: [nVdd, nGnd],
        stamp(ctx) {
          const v = readNodeV(ctx, nVdd) - readNodeV(ctx, nGnd);
          if (v <= 0) return;
          const scale = Math.min(1, v / Math.max(0.1, vMin));
          stampI(ctx, nVdd, nGnd, iqA * scale);
        },
      });

      if (probes && Array.isArray(probes.loads)) {
        probes.loads.push({
          ref,
          group,
          kind: 'load_const',
          vdd: nVdd,
          expectedCurrentA: iqA,
          note: p._fallbackNote || '仅供电负载',
        });
      }
      return true;
    }

    case 'opamp_ideal': {
      const gain = numParam(p, ['gain', 'aol'], 1e5);
      const rIn = numParam(p, ['rIn'], 1e8);
      const rOut = numParam(p, ['rOut'], 10);
      const vPosDef = numParam(p, ['vPosDefault', 'vcc'], 5.0);
      const vNegDef = numParam(p, ['vNegDefault', 'vee'], 0.0);

      const pinInp = findPinByAliases(pinNames, ['IN+', 'INP', 'VP', '+', 'NONINV'], '3');
      const pinInn = findPinByAliases(pinNames, ['IN-', 'INN', 'VN', '-', 'INV'], '2');
      const pinOut = findPinByAliases(pinNames, ['OUT', 'VOUT'], '1');
      const pinVpos = findPinByAliases(pinNames, ['VCC', 'VDD', 'V+', 'VPOS'], null);
      const pinVneg = findPinByAliases(pinNames, ['VEE', 'VSS', 'GND', 'V-', 'VNEG'], null);

      const nInp = getPinNode(ref, pinInp);
      const nInn = getPinNode(ref, pinInn);
      const nOut = getPinNode(ref, pinOut);
      const nVpos = pinVpos ? getPinNode(ref, pinVpos) : null;
      const nVneg = pinVneg ? getPinNode(ref, pinVneg) : null;

      // 高输入阻抗防浮空
      circuit.add({ type: 'R', name: `${ref}_RIN`, nodes: [nInp, nInn], value: rIn });

      const nodes = [nInp, nInn, nOut];
      if (nVpos && !nVpos.startsWith('__nc_')) nodes.push(nVpos);
      if (nVneg && !nVneg.startsWith('__nc_')) nodes.push(nVneg);

      circuit.add({
        type: 'B',
        name: ref,
        nodes,
        stamp(ctx) {
          const vInp = readNodeV(ctx, nInp);
          const vInn = readNodeV(ctx, nInn);
          const vHi = nVpos && !nVpos.startsWith('__nc_') ? readNodeV(ctx, nVpos) : vPosDef;
          const vLo = nVneg && !nVneg.startsWith('__nc_') ? readNodeV(ctx, nVneg) : vNegDef;
          const rawOut = gain * (vInp - vInn);
          const vClamped = Math.max(vLo, Math.min(vHi, rawOut));
          stampNortonVoltage(ctx, nOut, '0', vClamped, rOut);
        },
      });
      return true;
    }

    case 'switch': {
      const closed = p.closed !== false;
      const rOn = numParam(p, ['rOn', 'ron'], 0.05);
      const rOff = numParam(p, ['rOff', 'roff'], 1e8);
      const pinA = findPinByAliases(pinNames, ['IN', 'COM', 'A', '1'], '1');
      const pinB = findPinByAliases(pinNames, ['OUT', 'NO', 'B', '2'], '2');
      circuit.add({
        type: 'R',
        name: ref,
        nodes: [getPinNode(ref, pinA), getPinNode(ref, pinB)],
        value: closed ? rOn : rOff,
      });
      return true;
    }

    case 'diode_generic': {
      const vf = numParam(p, ['vf', 'Vf'], 0.7);
      const ifA = numParam(p, ['ifMa', 'IfMa'], 10) * 1e-3;
      const n = numParam(p, ['n'], 1.5);
      const rs = numParam(p, ['rs', 'Rs'], 0.5);
      // 由 Vf = n*Vt*ln(If/Is) + If*Rs 反推 Is
      const vJunction = Math.max(0.05, vf - ifA * rs);
      const expTerm = Math.exp(vJunction / (n * VT));
      const Is = Math.max(1e-24, ifA / Math.max(1, expTerm - 1));

      const pinA = findPinByAliases(pinNames, ['A', 'ANODE', 'P', '1'], '1');
      const pinK = findPinByAliases(pinNames, ['K', 'CATHODE', 'C', 'N', '2'], '2');
      circuit.add({
        type: 'D',
        name: ref,
        nodes: [getPinNode(ref, pinA), getPinNode(ref, pinK)],
        model: { Is, n, Rs: rs },
      });
      return true;
    }

    case 'mosfet_switch': {
      const mosType = String(p.type || 'nmos').toLowerCase();
      const rdson = Math.max(1e-4, numParam(p, ['rdson', 'Rdson', 'rOn'], 0.05));
      const vth = numParam(p, ['vth', 'Vth'], 1.5);
      const rOff = numParam(p, ['rOff'], 1e8);

      const pinG = findPinByAliases(pinNames, ['G', 'GATE'], '1');
      const pinD = findPinByAliases(pinNames, ['D', 'DRAIN'], '2');
      const pinS = findPinByAliases(pinNames, ['S', 'SOURCE'], '3');
      const nG = getPinNode(ref, pinG);
      const nD = getPinNode(ref, pinD);
      const nS = getPinNode(ref, pinS);

      // 栅极高阻防浮空
      circuit.add({ type: 'R', name: `${ref}_RGS`, nodes: [nG, nS], value: 1e9 });

      circuit.add({
        type: 'B',
        name: ref,
        nodes: [nG, nD, nS],
        stamp(ctx) {
          const vG = readNodeV(ctx, nG);
          const vS = readNodeV(ctx, nS);
          const vCtrl = mosType === 'pmos' ? (vS - vG) : (vG - vS);
          // 平滑过渡：在 Vth 附近 0.1V 宽度内从 gOff 过渡到 gOn
          const gOn = 1 / rdson;
          const gOff = 1 / rOff;
          const x = Math.max(-40, Math.min(40, (vCtrl - Math.abs(vth)) / 0.05));
          const sig = 1 / (1 + Math.exp(-x));
          const g = gOff + (gOn - gOff) * sig;
          stampG(ctx, nD, nS, g);
        },
      });
      return true;
    }

    default:
      return false;
  }
}

module.exports = {
  SIM_TEMPLATES,
  listTemplates,
  findPinByAliases,
  applyTemplateModel,
};
