'use strict';

/**
 * IR → 仿真电路映射器（buildSimCircuit）
 *
 * 将 packages/core IR JSON 转换为 packages/sim/circuit 的 Circuit 实例，
 * 同时输出 probes（供 analyzeDesign 采样与检查）和 unsupported（无法映射的位号列表）。
 */

const { resolveComponentModel } = require('./catalog');
const { applyTemplateModel } = require('./templates');

const GROUND_NET_NAMES = new Set(['GND', 'VSS', 'AGND', 'DGND', 'PGND', '0']);

function isGroundNet(netName) {
  return GROUND_NET_NAMES.has(String(netName || '').toUpperCase());
}

function tryLoadCircuitClass(opts) {
  if (opts && typeof opts.Circuit === 'function') return opts.Circuit;
  try {
    const mod = require('../circuit');
    if (mod && typeof mod.Circuit === 'function') return mod.Circuit;
  } catch (_) {
    // S1 尚未就绪时由调用方通过 opts.Circuit 注入假引擎
  }
  throw new Error('未找到 packages/sim/circuit 的 Circuit 类；请先完成 S1 或通过 opts.Circuit 注入');
}

// 行为元件 ctx 兼容适配（适配 S1 solver.js 的 v()/addConductance/addCurrentSource/onCommit 及其他常见命名）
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

// 电流从 a 流向 b（与 SPICE 独立电流源方向一致）
function stampI(ctx, a, b, current) {
  if (!Number.isFinite(current) || current === 0 || a === b) return;
  if (typeof ctx.addCurrentSource === 'function') return ctx.addCurrentSource(a, b, current);
  if (typeof ctx.stampI === 'function') return ctx.stampI(a, b, current);
  if (typeof ctx.addI === 'function') return ctx.addI(a, b, current);
  if (typeof ctx.addCurrent === 'function') return ctx.addCurrent(a, b, current);
}

/**
 * 在两个节点间写入诺顿等效源（电压 V_eq，串联内阻 R_eq）
 * 等效电导 G = 1/R_eq，等效电流源从 b 流向 a 为 V_eq / R_eq
 */
function stampNortonVoltage(ctx, a, b, vEq, rEq) {
  const g = 1 / Math.max(rEq, 1e-6);
  stampG(ctx, a, b, g);
  stampI(ctx, b, a, vEq * g);
}

/**
 * 构建引脚到仿真节点名的查表
 */
function buildPinToNodeMap(ir) {
  const pinToNode = new Map();
  const netToPins = new Map();
  const nets = Array.isArray(ir.nets) ? ir.nets : [];

  for (const net of nets) {
    const nodeName = isGroundNet(net.name) ? '0' : String(net.name);
    if (!netToPins.has(nodeName)) netToPins.set(nodeName, []);
    for (const pin of net.pins || []) {
      pinToNode.set(pin, nodeName);
      netToPins.get(nodeName).push(pin);
    }
  }

  return { pinToNode, netToPins };
}

/**
 * 从 IR 中反查某个网络上接地的电阻阻值（如 TP4056 的 R_PROG）
 */
function findPullDownResistorOnNode(nodeName, components, pinToNode, modelMap) {
  if (!nodeName || nodeName === '0') return null;
  for (const comp of components) {
    const m = modelMap.get(comp.ref);
    if (!m || m.id !== 'resistor') continue;
    const n1 = pinToNode.get(`${comp.ref}.1`);
    const n2 = pinToNode.get(`${comp.ref}.2`);
    if ((n1 === nodeName && n2 === '0') || (n2 === nodeName && n1 === '0')) {
      return { ref: comp.ref, ohm: m.value };
    }
  }
  return null;
}

/**
 * 将 IR 映射为仿真电路
 * @param {object} ir
 * @param {object} [opts]
 * @param {Function} [opts.Circuit] - 可选注入 Circuit 构造器
 * @param {boolean} [opts.usbPowered=true] - USB-C 是否接通 5V 供电
 * @param {number} [opts.batteryVoltage=3.7] - 锂电池开路电压（V）
 * @param {boolean} [opts.switchClosed=true] - 拨动开关是否闭合
 * @returns {{ circuit: object, probes: object, unsupported: string[], warnings: string[], modelsUsed: object[] }}
 */
function buildSimCircuit(ir, opts = {}) {
  if (!ir || !Array.isArray(ir.components)) {
    throw new Error('buildSimCircuit: 无效的 IR 对象（缺少 components 数组）');
  }

  const CircuitClass = tryLoadCircuitClass(opts);
  const circuit = new CircuitClass();
  const { pinToNode } = buildPinToNodeMap(ir);

  const usbPowered = opts.usbPowered !== false;
  const batteryVoltage = Number.isFinite(opts.batteryVoltage) ? opts.batteryVoltage : 3.7;
  const switchClosed = opts.switchClosed !== false;

  const getPinNode = (ref, pin) => {
    const key = `${ref}.${pin}`;
    return pinToNode.get(key) || `__nc_${ref}_${pin}`;
  };

  // 第一遍：解析所有器件模型
  const modelMap = new Map();
  const unsupported = [];
  const warnings = [];
  const modelsUsed = [];

  for (const comp of ir.components) {
    const model = resolveComponentModel(comp);
    if (!model) {
      unsupported.push(comp.ref);
      continue;
    }
    modelMap.set(comp.ref, model);
    modelsUsed.push({
      ref: comp.ref,
      lcsc: comp.lcsc,
      group: comp.group || 'default',
      modelId: model.id,
      source: model.source,
      approximation: model.approximation,
    });
  }

  // 探针集合（供 analyzeDesign 使用）
  const probes = {
    powerRails: [],
    timers555: [],
    leds: [],
    chargers: [],
    ldos: [],
    loads: [],
    resistors: {},
  };

  const powerRailSet = new Set();
  const recordRail = (node) => {
    if (node && node !== '0' && !node.startsWith('__nc_')) {
      powerRailSet.add(node);
    }
  };

  // 第二遍：向 Circuit 添加器件
  for (const comp of ir.components) {
    const model = modelMap.get(comp.ref);
    if (!model) continue;
    const ref = comp.ref;
    const group = comp.group || 'default';

    switch (model.id) {
      case 'resistor': {
        const n1 = getPinNode(ref, '1');
        const n2 = getPinNode(ref, '2');
        const ohm = Math.max(model.value, 1e-3);
        circuit.add({ type: 'R', name: ref, nodes: [n1, n2], value: ohm });
        probes.resistors[ref] = { ref, group, n1, n2, ohm };
        break;
      }

      case 'capacitor': {
        const n1 = getPinNode(ref, '1');
        const n2 = getPinNode(ref, '2');
        circuit.add({ type: 'C', name: ref, nodes: [n1, n2], value: model.value, ic: 0 });
        break;
      }

      case 'inductor': {
        const n1 = getPinNode(ref, '1');
        const n2 = getPinNode(ref, '2');
        circuit.add({ type: 'L', name: ref, nodes: [n1, n2], value: model.value });
        break;
      }

      case 'led_red':
      case 'led_green': {
        const nA = getPinNode(ref, model.pins.anode);
        const nK = getPinNode(ref, model.pins.cathode);
        circuit.add({
          type: 'D',
          name: ref,
          nodes: [nA, nK],
          model: {
            Is: model.params.Is,
            n: model.params.n,
            Rs: model.params.Rs,
          },
        });
        probes.leds.push({
          ref,
          group,
          color: model.id === 'led_green' ? 'green' : 'red',
          anode: nA,
          cathode: nK,
          maxCurrentA: model.params.maxCurrentA,
          vfTyp: model.params.vfTyp,
        });
        break;
      }

      case 'bjt_s8050': {
        const nB = getPinNode(ref, model.pins.b);
        const nE = getPinNode(ref, model.pins.e);
        const nC = getPinNode(ref, model.pins.c);
        circuit.add({
          type: 'Q',
          name: ref,
          nodes: [nC, nB, nE],
          model: { ...model.params },
        });
        break;
      }

      case 'usb_c_power': {
        const nVbus = getPinNode(ref, 'A9');
        const nGnd = getPinNode(ref, 'A12');
        recordRail(nVbus);
        if (usbPowered) {
          const nInt = `__${ref}_vsrc`;
          circuit.add({ type: 'V', name: `${ref}_VBUS`, nodes: [nInt, nGnd], value: model.params.vBus });
          circuit.add({ type: 'R', name: `${ref}_RINT`, nodes: [nInt, nVbus], value: model.params.rInternal });
        } else {
          // 未插 USB 时给高阻泄放，防止 VBUS 浮空
          circuit.add({ type: 'R', name: `${ref}_ROFF`, nodes: [nVbus, nGnd], value: 1e7 });
        }
        break;
      }

      case 'battery_ph2': {
        const nBat = getPinNode(ref, model.pins.bat);
        const nGnd = getPinNode(ref, model.pins.gnd);
        recordRail(nBat);
        const nInt = `__${ref}_ocv`;
        circuit.add({ type: 'V', name: `${ref}_OCV`, nodes: [nInt, nGnd], value: batteryVoltage });
        circuit.add({ type: 'R', name: `${ref}_RINT`, nodes: [nInt, nBat], value: model.params.rInternal });
        break;
      }

      case 'power_switch': {
        const nIn = getPinNode(ref, model.pins.in);
        const nOut = getPinNode(ref, model.pins.out);
        circuit.add({
          type: 'R',
          name: ref,
          nodes: [nIn, nOut],
          value: switchClosed ? model.params.rOn : model.params.rOff,
        });
        break;
      }

      case 'timer_lmc555':
      case 'timer_ne555': {
        const p = model.params;
        const nGnd = getPinNode(ref, model.pins.gnd);
        const nTrig = getPinNode(ref, model.pins.trig);
        const nOut = getPinNode(ref, model.pins.out);
        const nReset = getPinNode(ref, model.pins.reset);
        const nCont = getPinNode(ref, model.pins.cont);
        const nThres = getPinNode(ref, model.pins.thres);
        const nDisch = getPinNode(ref, model.pins.disch);
        const nVcc = getPinNode(ref, model.pins.vcc);
        const nLowRef = `__${ref}_v13`;
        recordRail(nVcc);

        // 内部三等分电阻链：VCC - R - CONT(2/3) - R - v13(1/3) - R - GND
        circuit.add({ type: 'R', name: `${ref}_RDIV1`, nodes: [nVcc, nCont], value: p.rDiv });
        circuit.add({ type: 'R', name: `${ref}_RDIV2`, nodes: [nCont, nLowRef], value: p.rDiv });
        circuit.add({ type: 'R', name: `${ref}_RDIV3`, nodes: [nLowRef, nGnd], value: p.rDiv });

        // 行为核心：比较器 + RS 锁存器 + 输出级 + 放电管
        const state = { q: true }; // 上电初始电容电压为 0 < 1/3 VCC，锁存器置位输出高
        circuit.add({
          type: 'B',
          name: ref,
          nodes: [nVcc, nGnd, nTrig, nThres, nReset, nCont, nOut, nDisch],
          state,
          stamp(ctx) {
            const vGnd = readNodeV(ctx, nGnd);
            const vVcc = readNodeV(ctx, nVcc) - vGnd;
            const vTrig = readNodeV(ctx, nTrig) - vGnd;
            const vThres = readNodeV(ctx, nThres) - vGnd;
            const vReset = readNodeV(ctx, nReset) - vGnd;
            const vCont = readNodeV(ctx, nCont) - vGnd;
            const vHighTh = vCont > 0.2 ? vCont : (2 / 3) * vVcc;
            const vLowTh = vHighTh * 0.5;

            let nextQ = state.q;
            if (vReset < 0.7 || vVcc < 1.2) {
              nextQ = false;
            } else if (vTrig < vLowTh) {
              nextQ = true;
            } else if (vThres > vHighTh) {
              nextQ = false;
            }

            // 在支持 onCommit 的瞬态引擎中仅在时间步收敛后翻转锁存器，防止牛顿迭代振荡
            if (typeof ctx.onCommit === 'function' && !ctx.isDC) {
              ctx.onCommit(() => {
                state.q = nextQ;
              });
            } else if (!ctx.isDC) {
              state.q = nextQ;
            }

            // 输出级
            if (state.q) {
              const vOutTarget = Math.max(0, vVcc - p.vOutDropHigh);
              stampNortonVoltage(ctx, nOut, nGnd, vOutTarget, p.rOutHigh);
              // 放电管截止
              stampG(ctx, nDisch, nGnd, 1 / p.rDischOff);
            } else {
              stampG(ctx, nOut, nGnd, 1 / p.rOutLow);
              // 放电管导通
              stampG(ctx, nDisch, nGnd, 1 / p.rDischOn);
            }
          },
        });

        probes.timers555.push({
          ref,
          group,
          variant: p.variant,
          vcc: nVcc,
          out: nOut,
          trigThres: nTrig,
          disch: nDisch,
          cont: nCont,
        });
        break;
      }

      case 'charger_tp4056': {
        const p = model.params;
        const nGnd = getPinNode(ref, model.pins.gnd);
        const nVcc = getPinNode(ref, model.pins.vcc);
        const nBat = getPinNode(ref, model.pins.bat);
        const nProg = getPinNode(ref, model.pins.prog);
        const nCe = getPinNode(ref, model.pins.ce);
        const nChrg = getPinNode(ref, model.pins.chrg);
        const nStdby = getPinNode(ref, model.pins.stdby);
        recordRail(nVcc);
        recordRail(nBat);

        const progRes = findPullDownResistorOnNode(nProg, ir.components, pinToNode, modelMap);
        const rProgOhm = progRes ? progRes.ohm : 2000;
        const iSetA = p.kProg / rProgOhm;

        circuit.add({
          type: 'B',
          name: ref,
          nodes: [nVcc, nGnd, nBat, nProg, nCe, nChrg, nStdby],
          stamp(ctx) {
            const vGnd = readNodeV(ctx, nGnd);
            const vVcc = readNodeV(ctx, nVcc) - vGnd;
            const vBat = readNodeV(ctx, nBat) - vGnd;
            const vCe = readNodeV(ctx, nCe) - vGnd;
            const enabled = vVcc >= p.vUvlo && vCe >= p.vCeHigh;

            if (!enabled) {
              stampG(ctx, nChrg, nGnd, 1 / p.rOpenDrainOff);
              stampG(ctx, nStdby, nGnd, 1 / p.rOpenDrainOff);
              return;
            }

            // PROG 脚在恒流区维持 1.0V
            stampNortonVoltage(ctx, nProg, nGnd, 1.0, 50);

            if (vBat < p.vFloat - 0.02) {
              // 涓流或恒流充电：从 VCC 取电注入 BAT
              const iChg = vBat < p.vTrickle ? iSetA * 0.1 : iSetA;
              stampI(ctx, nVcc, nBat, iChg);
              // CHRG# 拉低，STDBY# 高阻
              stampG(ctx, nChrg, nGnd, 1 / p.rOpenDrainOn);
              stampG(ctx, nStdby, nGnd, 1 / p.rOpenDrainOff);
            } else {
              // 恒压 4.2V 浮充 / 充满待机
              stampNortonVoltage(ctx, nBat, nGnd, p.vFloat, p.rCvOut);
              stampG(ctx, nChrg, nGnd, 1 / p.rOpenDrainOff);
              stampG(ctx, nStdby, nGnd, 1 / p.rOpenDrainOn);
            }
          },
        });

        probes.chargers.push({
          ref,
          group,
          vcc: nVcc,
          bat: nBat,
          prog: nProg,
          chrg: nChrg,
          stdby: nStdby,
          rProgOhm,
          expectedChargeCurrentA: iSetA,
        });
        break;
      }

      case 'ldo_me6211': {
        const p = model.params;
        const nVin = getPinNode(ref, model.pins.vin);
        const nGnd = getPinNode(ref, model.pins.gnd);
        const nCe = getPinNode(ref, model.pins.ce);
        const nVout = getPinNode(ref, model.pins.vout);
        recordRail(nVin);
        recordRail(nVout);

        // 静态电流路径
        circuit.add({ type: 'R', name: `${ref}_RIQ`, nodes: [nVin, nGnd], value: 5.0 / p.iqA });

        circuit.add({
          type: 'B',
          name: ref,
          nodes: [nVin, nGnd, nCe, nVout],
          stamp(ctx) {
            const vGnd = readNodeV(ctx, nGnd);
            const vVin = readNodeV(ctx, nVin) - vGnd;
            const vCe = readNodeV(ctx, nCe) - vGnd;
            if (vCe < p.vCeHigh || vVin < 1.0) {
              stampG(ctx, nVout, nGnd, 1e-6);
              return;
            }
            const vTarget = Math.min(p.vOutNom, Math.max(0, vVin - p.vDropout));
            stampNortonVoltage(ctx, nVout, nGnd, vTarget, p.rOut);
          },
        });

        probes.ldos.push({
          ref,
          group,
          vin: nVin,
          vout: nVout,
          vOutNom: p.vOutNom,
          vDropout: p.vDropout,
          iLimitA: p.iLimitA,
        });
        break;
      }

      case 'mcu_ch32v203': {
        const p = model.params;
        const nVdd = getPinNode(ref, '24');
        const nVss = getPinNode(ref, '23');
        recordRail(nVdd);
        // 平滑恒流负载：电压高于 vMin 时按额定电流，低于时线性衰减防止负压倒灌
        circuit.add({
          type: 'B',
          name: ref,
          nodes: [nVdd, nVss],
          stamp(ctx) {
            const v = readNodeV(ctx, nVdd) - readNodeV(ctx, nVss);
            if (v <= 0) return;
            const scale = Math.min(1, v / p.vMin);
            stampI(ctx, nVdd, nVss, p.iRunA * scale);
          },
        });
        probes.loads.push({ ref, group, kind: 'mcu', vdd: nVdd, expectedCurrentA: p.iRunA });
        break;
      }

      case 'sensor_sht40': {
        const p = model.params;
        const nVdd = getPinNode(ref, model.pins.vdd);
        const nVss = getPinNode(ref, model.pins.vss);
        recordRail(nVdd);
        circuit.add({
          type: 'B',
          name: ref,
          nodes: [nVdd, nVss],
          stamp(ctx) {
            const v = readNodeV(ctx, nVdd) - readNodeV(ctx, nVss);
            if (v <= 0) return;
            const scale = Math.min(1, v / p.vMin);
            stampI(ctx, nVdd, nVss, p.iTypA * scale);
          },
        });
        probes.loads.push({ ref, group, kind: 'sensor', vdd: nVdd, expectedCurrentA: p.iTypA });
        break;
      }

      case 'connector_passive':
      case 'crystal_passive': {
        // 无源直通/高阻占位，不阻塞电路求解
        break;
      }

      case 'template': {
        const applied = applyTemplateModel({
          circuit,
          comp,
          template: model.template,
          params: model.params,
          pinNames: model.pinNames || comp.pinNames || null,
          getPinNode,
          components: ir.components,
          pinToNode,
          modelMap,
          probes,
          recordRail,
        });
        if (!applied) {
          unsupported.push(ref);
        } else if (model.isFallback) {
          warnings.push(`${ref} (${comp.lcsc || '未知料号'}) 未声明 sim 模板，已按 load_const（仅供电负载）近似仿真`);
        }
        break;
      }

      default: {
        unsupported.push(ref);
      }
    }
  }

  // 为每颗 LED 尝试匹配串联限流电阻（便于从节点电压精确计算电流 I = (V1 - V2)/R）
  for (const led of probes.leds) {
    for (const r of Object.values(probes.resistors)) {
      if (r.n1 === led.anode || r.n2 === led.anode) {
        led.seriesResistor = r;
        break;
      }
    }
  }

  probes.powerRails = Array.from(powerRailSet);

  return {
    circuit,
    probes,
    unsupported,
    warnings,
    modelsUsed,
  };
}

module.exports = {
  buildSimCircuit,
  isGroundNet,
};
