'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseResistance,
  parseCapacitance,
  parseInductance,
  parseValue,
  buildSimCircuit,
  MODEL_CATALOG,
} = require('../models');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

class MockCircuit {
  constructor() {
    this.elements = [];
  }
  add(elem) {
    this.elements.push(elem);
    return elem;
  }
}

test('值解析器：电阻/电容/电感常见工程写法', () => {
  assert.equal(parseResistance('10k'), 10000);
  assert.equal(parseResistance('4.7kΩ'), 4700);
  assert.equal(parseResistance('330R'), 330);
  assert.equal(parseResistance('4R7'), 4.7);
  assert.equal(parseResistance('1M'), 1e6);
  assert.equal(parseResistance('510'), 510);
  assert.equal(parseResistance('bad'), null);

  assert.ok(Math.abs(parseCapacitance('100nF') - 100e-9) < 1e-15);
  assert.ok(Math.abs(parseCapacitance('10uF') - 10e-6) < 1e-12);
  assert.ok(Math.abs(parseCapacitance('47μF') - 47e-6) < 1e-12);
  assert.ok(Math.abs(parseCapacitance('20pF') - 20e-12) < 1e-18);
  assert.ok(Math.abs(parseCapacitance('4u7') - 4.7e-6) < 1e-12);
  assert.equal(parseCapacitance('0uF'), null);

  assert.ok(Math.abs(parseInductance('10uH') - 10e-6) < 1e-12);
  assert.ok(Math.abs(parseInductance('4.7μH') - 4.7e-6) < 1e-12);
  assert.equal(parseValue('10k', 'R'), 10000);
  assert.ok(Math.abs(parseValue('100nF', 'C') - 100e-9) < 1e-15);
});

test('器件模型目录：每个模型都包含 source 与 approximation 说明', () => {
  for (const [id, entry] of Object.entries(MODEL_CATALOG)) {
    assert.ok(entry.source && entry.source.length > 5, `${id} 缺少 source`);
    assert.ok(entry.approximation && entry.approximation.length > 5, `${id} 缺少 approximation`);
  }
});

test('buildSimCircuit：t1-breathing.ir.json 完整映射，unsupported 为空', () => {
  const ir = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't1-breathing.ir.json'), 'utf8'));
  const res = buildSimCircuit(ir, { Circuit: MockCircuit });

  assert.deepEqual(res.unsupported, []);
  assert.ok(res.circuit.elements.length >= 20);
  assert.equal(res.probes.timers555.length, 1);
  assert.equal(res.probes.timers555[0].ref, 'U2');
  assert.equal(res.probes.chargers.length, 1);
  assert.equal(res.probes.chargers[0].rProgOhm, 2000);
  assert.equal(res.probes.leds.length, 3);
  const breathLed = res.probes.leds.find((l) => l.ref === 'D3');
  assert.ok(breathLed && breathLed.seriesResistor && breathLed.seriesResistor.ref === 'R9');
});

test('buildSimCircuit：t2-sensor.ir.json 完整映射，含 LDO/MCU/SHT40', () => {
  const ir = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', 't2-sensor.ir.json'), 'utf8'));
  const res = buildSimCircuit(ir, { Circuit: MockCircuit });

  assert.deepEqual(res.unsupported, []);
  assert.equal(res.probes.ldos.length, 1);
  assert.equal(res.probes.ldos[0].ref, 'U1');
  assert.equal(res.probes.loads.length, 2);
});

test('buildSimCircuit：未知器件必须进入 unsupported，不得静默忽略', () => {
  const ir = {
    name: 'unknown-part',
    components: [
      { ref: 'U99', lcsc: 'C9999999', value: 'MYSTERY_IC' },
      { ref: 'R1', lcsc: 'C25804', value: '10k' },
    ],
    nets: [
      { name: 'VCC', pins: ['R1.1', 'U99.1'] },
      { name: 'GND', pins: ['R1.2', 'U99.2'] },
    ],
  };
  const res = buildSimCircuit(ir, { Circuit: MockCircuit });
  assert.deepEqual(res.unsupported, ['U99']);
});
