'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Circuit, simulateDC } = require('../circuit');
const { buildSimCircuit, SIM_TEMPLATES } = require('../models');

function getNodeV(dc, name) {
  if (dc.v && typeof dc.v === 'object') return dc.v[name];
  if (typeof dc.v === 'function') return dc.v(name);
  return undefined;
}

test('templates: ldo 正常稳压与压差限制数值合理', () => {
  const makeIr = (vin) => ({
    name: 'ldo-test',
    components: [
      {
        ref: 'U1',
        lcsc: 'C_CUSTOM_LDO',
        sim: { template: 'ldo', params: { vout: 3.3, dropoutMv: 200, iqUa: 50, ilimMa: 500 } },
        pinNames: { 1: 'VIN', 2: 'GND', 3: 'VOUT' },
      },
      { ref: 'R1', lcsc: 'C21190', value: '1k' },
    ],
    nets: [
      { name: 'VIN', pins: ['U1.1'] },
      { name: 'VOUT', pins: ['U1.3', 'R1.1'] },
      { name: 'GND', pins: ['U1.2', 'R1.2'] },
    ],
  });

  // 1. Vin = 5.0V -> Vout ≈ 3.3V
  const b1 = buildSimCircuit(makeIr(5.0), { Circuit });
  b1.circuit.add({ type: 'V', name: 'VSRC', nodes: ['VIN', '0'], value: 5.0 });
  const dc1 = simulateDC(b1.circuit);
  assert.equal(dc1.ok, true);
  assert.ok(Math.abs(getNodeV(dc1, 'VOUT') - 3.3) < 0.05, `期望 VOUT≈3.3V，实际 ${getNodeV(dc1, 'VOUT')}`);

  // 2. Vin = 3.35V，压差 200mV -> Vout ≈ 3.15V
  const b2 = buildSimCircuit(makeIr(3.35), { Circuit });
  b2.circuit.add({ type: 'V', name: 'VSRC', nodes: ['VIN', '0'], value: 3.35 });
  const dc2 = simulateDC(b2.circuit);
  assert.equal(dc2.ok, true);
  assert.ok(Math.abs(getNodeV(dc2, 'VOUT') - 3.15) < 0.05, `期望 VOUT≈3.15V，实际 ${getNodeV(dc2, 'VOUT')}`);
});

test('templates: buck 理想平均模型 Iin ≈ Pout / (η * Vin) + Iq', () => {
  const ir = {
    name: 'buck-test',
    components: [
      {
        ref: 'U1',
        lcsc: 'C_CUSTOM_BUCK',
        sim: { template: 'buck', params: { vout: 3.3, efficiency: 0.9, ilimMa: 1000, iqUa: 100 } },
        pinNames: { 1: 'VIN', 2: 'GND', 3: 'VOUT' },
      },
      { ref: 'R1', lcsc: 'C_RL', value: '10' }, // 3.3V / 10Ω = 0.33A -> Pout ≈ 1.089W
    ],
    nets: [
      { name: 'VIN', pins: ['U1.1'] },
      { name: 'VOUT', pins: ['U1.3', 'R1.1'] },
      { name: 'GND', pins: ['U1.2', 'R1.2'] },
    ],
  };
  const { circuit } = buildSimCircuit(ir, { Circuit });
  // 用 0.01Ω 采样电阻测输入电流
  circuit.add({ type: 'V', name: 'VSRC', nodes: ['VIN_SRC', '0'], value: 12.0 });
  circuit.add({ type: 'R', name: 'RSENSE', nodes: ['VIN_SRC', 'VIN'], value: 0.01 });

  const dc = simulateDC(circuit);
  assert.equal(dc.ok, true);
  const vOut = getNodeV(dc, 'VOUT');
  const vIn = getNodeV(dc, 'VIN');
  const iIn = (getNodeV(dc, 'VIN_SRC') - vIn) / 0.01;
  const iOut = vOut / 10;
  const pOut = vOut * iOut;
  const expectedIin = pOut / (0.9 * vIn) + 100e-6;

  assert.ok(Math.abs(vOut - 3.3) < 0.05, `期望 VOUT≈3.3V，实际 ${vOut}`);
  assert.ok(
    Math.abs(iIn - expectedIin) / expectedIin < 0.05,
    `期望 Iin≈${expectedIin.toFixed(4)}A，实际 ${iIn.toFixed(4)}A`
  );
});

test('templates: charger_linear 恒流(CC)与恒压(CV)切换合理', () => {
  const makeChargerIr = () => ({
    name: 'chg-test',
    components: [
      {
        ref: 'U1',
        lcsc: 'C_CUSTOM_CHG',
        sim: { template: 'charger_linear', params: { vFloat: 4.2, kProg: 1200 } },
        pinNames: { 2: 'PROG', 3: 'GND', 4: 'VCC', 5: 'BAT' },
      },
      { ref: 'R1', lcsc: 'C22975', value: '2k' }, // 1200 / 2000 = 0.6A
    ],
    nets: [
      { name: 'VCC', pins: ['U1.4'] },
      { name: 'BAT', pins: ['U1.5'] },
      { name: 'PROG', pins: ['U1.2', 'R1.1'] },
      { name: 'GND', pins: ['U1.3', 'R1.2'] },
    ],
  });

  // 1. 恒流区：电池 3.7V（内阻 0.1Ω），充电电流应 ≈ 0.6A
  const bCc = buildSimCircuit(makeChargerIr(), { Circuit });
  bCc.circuit.add({ type: 'V', name: 'VUSB', nodes: ['VCC', '0'], value: 5.0 });
  bCc.circuit.add({ type: 'V', name: 'VBAT_OCV', nodes: ['BAT_OCV', '0'], value: 3.7 });
  bCc.circuit.add({ type: 'R', name: 'RBAT', nodes: ['BAT', 'BAT_OCV'], value: 0.1 });
  const dcCc = simulateDC(bCc.circuit);
  assert.equal(dcCc.ok, true);
  const iChgCc = (getNodeV(dcCc, 'BAT') - 3.7) / 0.1;
  assert.ok(Math.abs(iChgCc - 0.6) < 0.03, `CC 区期望充电电流≈0.6A，实际 ${iChgCc}`);

  // 2. 恒压区：电池空载（接 10k 负载）应被钳位在 Vfloat ≈ 4.2V
  const bCv = buildSimCircuit(makeChargerIr(), { Circuit });
  bCv.circuit.add({ type: 'V', name: 'VUSB', nodes: ['VCC', '0'], value: 5.0 });
  bCv.circuit.add({ type: 'R', name: 'RLEAK', nodes: ['BAT', '0'], value: 10000 });
  const dcCv = simulateDC(bCv.circuit);
  assert.equal(dcCv.ok, true);
  assert.ok(Math.abs(getNodeV(dcCv, 'BAT') - 4.2) < 0.05, `CV 区期望 VBAT≈4.2V，实际 ${getNodeV(dcCv, 'BAT')}`);
});

test('templates: 无 sim 降级为 load_const 并标注“仅供电负载”，其余模板可正常求解', () => {
  assert.ok(SIM_TEMPLATES.ldo && SIM_TEMPLATES.buck && SIM_TEMPLATES.boost);
  assert.ok(SIM_TEMPLATES.charger_linear && SIM_TEMPLATES.load_const && SIM_TEMPLATES.opamp_ideal);
  assert.ok(SIM_TEMPLATES.switch && SIM_TEMPLATES.diode_generic && SIM_TEMPLATES.mosfet_switch);

  const ir = {
    name: 'misc-templates',
    components: [
      {
        ref: 'U_FALLBACK',
        lcsc: 'C_UNKNOWN_IC',
        sim: { template: 'load_const', params: { iqMa: 20 }, _isFallback: true },
        pinNames: { 1: 'VDD', 2: 'GND' },
      },
      {
        ref: 'D1',
        lcsc: 'C_CUSTOM_DIODE',
        sim: { template: 'diode_generic', params: { vf: 0.5, ifMa: 100 } },
        pinNames: { 1: 'A', 2: 'K' },
      },
      {
        ref: 'Q1',
        lcsc: 'C_CUSTOM_MOS',
        sim: { template: 'mosfet_switch', params: { type: 'nmos', rdson: 0.1, vth: 1.5 } },
        pinNames: { 1: 'G', 2: 'D', 3: 'S' },
      },
    ],
    nets: [
      { name: 'VDD', pins: ['U_FALLBACK.1', 'D1.1', 'Q1.1'] },
      { name: 'K_NODE', pins: ['D1.2', 'Q1.2'] },
      { name: 'GND', pins: ['U_FALLBACK.2', 'Q1.3'] },
    ],
  };

  const built = buildSimCircuit(ir, { Circuit });
  assert.equal(built.unsupported.length, 0);
  assert.ok(built.warnings.some((w) => w.includes('仅供电负载')));
  assert.ok(built.probes.loads.some((l) => l.note === '仅供电负载'));

  built.circuit.add({ type: 'V', name: 'VSRC', nodes: ['VDD', '0'], value: 3.3 });
  const dc = simulateDC(built.circuit);
  assert.equal(dc.ok, true);
  // NMOS Vgs=3.3V > 1.5V 导通，K_NODE 被拉低接近 0V
  assert.ok(getNodeV(dc, 'K_NODE') < 1.0, `MOSFET 导通后 K_NODE 应被拉低，实际 ${getNodeV(dc, 'K_NODE')}`);
});
