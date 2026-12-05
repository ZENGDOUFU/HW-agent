'use strict';

/**
 * Circuit 电路网表与 MNA 编译结构
 * 节点 '0' 为参考地（GND）。
 */

class Circuit {
  constructor() {
    this.elements = [];
    this._names = new Set();
  }

  /**
   * 添加元件到电路
   * @param {object} elem
   * @returns {Circuit}
   */
  add(elem) {
    if (!elem || typeof elem !== 'object') {
      throw new Error('Circuit.add: 元件必须是对象');
    }
    const type = String(elem.type || '').toUpperCase();
    if (!type) {
      throw new Error('Circuit.add: 缺少元件类型 type');
    }
    const name = elem.name || `${type}${this.elements.length + 1}`;
    if (this._names.has(name)) {
      throw new Error(`Circuit.add: 元件名重复 "${name}"`);
    }
    this._names.add(name);

    const normalized = { ...elem, type, name };
    if (Array.isArray(elem.nodes)) {
      normalized.nodes = elem.nodes.map((n) => String(n));
    }
    this.elements.push(normalized);
    return this;
  }

  /**
   * 将电路编译为 MNA 索引结构
   */
  compile() {
    const nodeToIdx = new Map();
    const idxToNode = [];
    const internalNodes = new Set();

    const getNodeIdx = (name, isInternal = false) => {
      const key = String(name);
      if (key === '0' || key.toLowerCase() === 'gnd') return -1;
      if (!nodeToIdx.has(key)) {
        nodeToIdx.set(key, idxToNode.length);
        idxToNode.push(key);
        if (isInternal) internalNodes.add(key);
      }
      return nodeToIdx.get(key);
    };

    const compiledElements = [];
    const branches = []; // { elemName, type, idx }
    let hasNonlinear = false;
    let hasDynamic = false;
    let hasSwitch = false;
    let hasBehavioral = false;

    for (const el of this.elements) {
      const cEl = { ...el };
      if (el.type === 'R' || el.type === 'C' || el.type === 'L' || el.type === 'V' || el.type === 'I' || el.type === 'SW') {
        if (!Array.isArray(el.nodes) || el.nodes.length !== 2) {
          throw new Error(`元件 ${el.name} (${el.type}) 需要 2 个节点`);
        }
        cEl.n0 = getNodeIdx(el.nodes[0]);
        cEl.n1 = getNodeIdx(el.nodes[1]);
      } else if (el.type === 'D') {
        if (!Array.isArray(el.nodes) || el.nodes.length !== 2) {
          throw new Error(`二极管 ${el.name} 需要 2 个节点 [anode, cathode]`);
        }
        const model = el.model || {};
        cEl.model = model;
        cEl.nAnode = getNodeIdx(el.nodes[0]);
        cEl.nCathode = getNodeIdx(el.nodes[1]);
        if (model.Rs && model.Rs > 0) {
          const intName = `__int_${el.name}_a`;
          cEl.nInt = getNodeIdx(intName, true);
        } else {
          cEl.nInt = cEl.nAnode;
        }
        hasNonlinear = true;
      } else if (el.type === 'Q') {
        if (!Array.isArray(el.nodes) || el.nodes.length !== 3) {
          throw new Error(`三极管 ${el.name} 需要 3 个节点 [c, b, e]`);
        }
        cEl.model = el.model || {};
        cEl.nC = getNodeIdx(el.nodes[0]);
        cEl.nB = getNodeIdx(el.nodes[1]);
        cEl.nE = getNodeIdx(el.nodes[2]);
        hasNonlinear = true;
      } else if (el.type === 'B') {
        if (typeof el.stamp !== 'function') {
          throw new Error(`行为元件 ${el.name} 缺少 stamp(ctx) 方法`);
        }
        if (Array.isArray(el.nodes)) {
          cEl.nodeIndices = el.nodes.map((n) => getNodeIdx(n));
        }
        hasBehavioral = true;
        hasNonlinear = true;
      } else {
        throw new Error(`不支持的元件类型: ${el.type} (${el.name})`);
      }

      if (el.type === 'C' || el.type === 'L') {
        hasDynamic = true;
      }
      if (el.type === 'SW') {
        hasSwitch = true;
        hasNonlinear = true;
      }

      // 分配 MNA 支路电流未知数
      if (el.type === 'V' || el.type === 'L') {
        cEl.branchIdx = branches.length;
        branches.push({ elemName: el.name, type: el.type });
      } else if (el.type === 'B' && el.branches > 0) {
        cEl.branchStart = branches.length;
        cEl.branchCount = el.branches;
        for (let k = 0; k < el.branches; k++) {
          branches.push({ elemName: `${el.name}#${k}`, type: 'B' });
        }
      }

      compiledElements.push(cEl);
    }

    const numNodes = idxToNode.length;
    const numBranches = branches.length;
    const size = numNodes + numBranches;

    // 修正支路在全局未知数向量中的偏移量
    for (const cEl of compiledElements) {
      if (cEl.branchIdx !== undefined) {
        cEl.mnaBranch = numNodes + cEl.branchIdx;
      }
      if (cEl.branchStart !== undefined) {
        cEl.mnaBranchStart = numNodes + cEl.branchStart;
      }
    }

    return {
      numNodes,
      numBranches,
      size,
      nodeToIdx,
      idxToNode,
      internalNodes,
      branches,
      elements: compiledElements,
      hasNonlinear,
      hasDynamic,
      hasSwitch,
      hasBehavioral,
    };
  }
}

module.exports = {
  Circuit,
};
