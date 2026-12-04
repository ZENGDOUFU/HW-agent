'use strict';

// 嘉立创 EDA 专业版默认 Drawing-Symbol_A4 图框几何（1 单位 = 10mil，坐标系左下角为原点，Y 轴向上）
const DEFAULT_A4_SHEET = {
  name: 'Drawing-Symbol_A4',
  width: 1170,
  height: 827,
  safeMinX: 80,
  safeMaxX: 1110,
  safeMinY: 50,
  safeMaxY: 750,
  // 右下角标题栏禁区（TABLE 位于 x:[460,1160], y:[10,190]，留 15 单位余量）
  titleBlock: {
    minX: 445,
    maxX: 1165,
    minY: 0,
    maxY: 205,
  },
};

const LAYOUT_TIERS = [
  { name: 'spacious', maxCols: 4, stepX: 160, stepY: 140, padX: 45, padY: 45, titleH: 26, groupGapX: 40, groupGapY: 36 },
  { name: 'standard', maxCols: 4, stepX: 135, stepY: 115, padX: 40, padY: 40, titleH: 24, groupGapX: 30, groupGapY: 28 },
  { name: 'compact', maxCols: 5, stepX: 110, stepY: 96, padX: 35, padY: 34, titleH: 22, groupGapX: 24, groupGapY: 22 },
  { name: 'dense', maxCols: 6, stepX: 95, stepY: 84, padX: 30, padY: 30, titleH: 20, groupGapX: 20, groupGapY: 18 },
];

const DEFAULT_GROUP_TITLES = {
  usb: 'USB 供电输入',
  power: '电源输入',
  pwr: '电源输入',
  input: '输入接口',
  chg: '锂电池充电',
  charge: '锂电池充电',
  charger: '锂电池充电',
  bat: '电池接口',
  battery: '电池接口',
  ldo: '稳压电源',
  reg: '稳压电源',
  t555: '555 定时电路',
  timer: '定时电路',
  mcu: '主控电路',
  ctrl: '控制电路',
  led: 'LED 输出驱动',
  out: '输出驱动',
  output: '输出驱动',
};

function snap10(v) {
  return Math.round(Number(v) / 10) * 10;
}

function getGroupOrderPriority(groupName) {
  const g = String(groupName || '').toLowerCase();
  if (/^(usb|power|pwr|input|vin|vbus|supply)/.test(g)) return 0;
  if (/^(chg|charge|charger|bat|battery|ldo|buck|boost|reg|pmic)/.test(g)) return 1;
  if (/^(mcu|cpu|ctrl|control|timer|t555|555|main|core|logic|sensor|amp|osc)/.test(g)) return 2;
  if (/^(led|out|output|drv|driver|motor|relay|display|audio|speaker)/.test(g)) return 3;
  return 2.5;
}

function resolveGroupTitle(groupName, irGroups) {
  const g = String(groupName || 'default');
  if (irGroups && Object.prototype.hasOwnProperty.call(irGroups, g)) {
    const entry = irGroups[g];
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (entry && typeof entry.title === 'string' && entry.title.trim()) return entry.title.trim();
  }
  const lower = g.toLowerCase();
  if (DEFAULT_GROUP_TITLES[lower]) return DEFAULT_GROUP_TITLES[lower];
  return g;
}

function resolveComponentDesc(comp) {
  if (comp && typeof comp.desc === 'string' && comp.desc.trim()) return comp.desc.trim();
  if (comp && typeof comp.role === 'string' && comp.role.trim()) return comp.role.trim();
  const ref = String(comp?.ref || '').toUpperCase();
  const val = String(comp?.value || '').toUpperCase();
  if (ref.startsWith('R')) return '电阻';
  if (ref.startsWith('C')) return '电容';
  if (ref.startsWith('L')) return '电感';
  if (ref.startsWith('D') || ref.startsWith('LED')) return val.includes('LED') ? '指示灯' : '二极管';
  if (ref.startsWith('Q')) return '三极管';
  if (ref.startsWith('J') || ref.startsWith('P') || ref.startsWith('CN')) {
    if (val.includes('TYPE-C') || val.includes('USB')) return 'USB 接口';
    return '连接器';
  }
  if (ref.startsWith('SW') || ref.startsWith('K')) return '开关';
  if (ref.startsWith('U')) {
    if (val.includes('4056')) return '充电芯片';
    if (val.includes('555')) return '定时芯片';
    return '集成芯片';
  }
  return '元器件';
}

function rectsOverlap(a, b) {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

const STUB_LENGTHS = {
  default: 20,
  short: 10,
  long: 45,
  denseThreshold: 25,
};

function normalizePinSide(side) {
  const s = String(side || '').toLowerCase();
  if (s === 'left' || s === 'right') return s;
  if (s === 'top' || s === 'up') return 'top';
  if (s === 'bottom' || s === 'down') return 'bottom';
  return 'left';
}

/**
 * 网络标签方向随引脚侧：
 * - 右侧引脚：rotation=0, mirror=false（向右延伸）
 * - 左侧引脚：rotation=0, mirror=true（向左延伸、右对齐）
 * - 上侧引脚：rotation=90, mirror=false（旋转 90° 向上延伸）
 * - 下侧引脚：rotation=270, mirror=false（旋转 90° 向下延伸）
 */
function getNetLabelOrientation(side) {
  const s = normalizePinSide(side);
  if (s === 'right') return { rotation: 0, mirror: false };
  if (s === 'left') return { rotation: 0, mirror: true };
  if (s === 'top') return { rotation: 90, mirror: false };
  return { rotation: 270, mirror: false };
}

/**
 * 为单个器件的已连接引脚规划“短线 + 网络标签/网络符号”：
 * - 严格只画沿引脚方向向外的单段直线（禁止任何折线、长导线、跨器件走线）
 * - 同侧相邻已连接引脚间距过密（< denseThreshold）时，交替使用两档短线长度（short / long）
 */
function planComponentPinStubs(pins, pinNetMap, opts) {
  const cfg = Object.assign({}, STUB_LENGTHS, opts || {});
  const bySide = { left: [], right: [], top: [], bottom: [] };

  for (const pin of pins || []) {
    const pinNum = String(pin && (pin.pinNumber !== undefined ? pin.pinNumber : pin.number));
    const netInfo = pinNetMap && pinNetMap[pinNum];
    if (!netInfo) continue;
    const side = normalizePinSide(pin.side);
    bySide[side].push({
      pin,
      pinNumber: pinNum,
      side,
      x: Number(pin.x) || 0,
      y: Number(pin.y) || 0,
      netName: netInfo.netName,
      flagType: netInfo.flagType || null,
    });
  }

  const results = [];
  for (const side of ['left', 'right', 'top', 'bottom']) {
    const list = bySide[side];
    if (list.length === 0) continue;
    if (side === 'left' || side === 'right') {
      list.sort((a, b) => b.y - a.y);
    } else {
      list.sort((a, b) => a.x - b.x);
    }

    let isDense = false;
    for (let i = 1; i < list.length; i++) {
      const gap = side === 'left' || side === 'right'
        ? Math.abs(list[i].y - list[i - 1].y)
        : Math.abs(list[i].x - list[i - 1].x);
      if (gap < cfg.denseThreshold) {
        isDense = true;
        break;
      }
    }

    const orient = getNetLabelOrientation(side);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const len = isDense ? (i % 2 === 0 ? cfg.short : cfg.long) : cfg.default;
      let dx = 0;
      let dy = 0;
      if (side === 'left') dx = -len;
      else if (side === 'right') dx = len;
      else if (side === 'top') dy = len;
      else dy = -len;

      const x1 = item.x;
      const y1 = item.y;
      const endX = x1 + dx;
      const endY = y1 + dy;
      results.push({
        pinNumber: item.pinNumber,
        side,
        x1,
        y1,
        endX,
        endY,
        line: [x1, y1, endX, endY],
        stubLen: len,
        netName: item.netName,
        flagType: item.flagType,
        labelRotation: orient.rotation,
        labelMirror: orient.mirror,
      });
    }
  }
  return results;
}

/**
 * 基于真实（或回退估算）包围盒计算两两重叠。
 * - 不同器件（ref 不同）的任意图元（器件本体、网络标签、网络符号、下方说明）互检
 * - 同一器件的任意两个网络标签/网络符号互检
 * - 同一器件的网络标签/网络符号与下方说明文字互检
 * - 模块标题与任意其他图元互检
 */
function detectBBoxOverlaps(items, options) {
  const margin = Number(options && options.margin) || 0;
  const minOverlap = Number(options && options.minOverlap) || 1;
  const pairs = [];

  function shouldCheck(a, b) {
    if (a.kind === 'title' || b.kind === 'title') return true;
    if (a.ref && b.ref && a.ref !== b.ref) return true;
    if (a.ref && b.ref && a.ref === b.ref) {
      const aLabel = a.kind === 'netLabel' || a.kind === 'netFlag';
      const bLabel = b.kind === 'netLabel' || b.kind === 'netFlag';
      if (aLabel && bLabel) return true;
      if ((aLabel && b.kind === 'desc') || (bLabel && a.kind === 'desc')) return true;
    }
    return false;
  }

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (!a || !a.bbox) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (!b || !b.bbox) continue;
      if (!shouldCheck(a, b)) continue;

      const ox = Math.min(a.bbox.maxX + margin, b.bbox.maxX + margin) - Math.max(a.bbox.minX - margin, b.bbox.minX - margin);
      const oy = Math.min(a.bbox.maxY + margin, b.bbox.maxY + margin) - Math.max(a.bbox.minY - margin, b.bbox.minY - margin);
      if (ox > minOverlap && oy > minOverlap) {
        pairs.push({
          a: { id: a.id, kind: a.kind, ref: a.ref || '', text: a.text || '' },
          b: { id: b.id, kind: b.kind, ref: b.ref || '', text: b.text || '' },
          overlapX: Math.round(ox * 10) / 10,
          overlapY: Math.round(oy * 10) / 10,
          area: Math.round(ox * oy),
        });
      }
    }
  }
  return { count: pairs.length, pairs };
}

/**
 * 检测到重叠时，对冲突器件增大间距（最多重排 2 次），并联动顺移同行/同列后续器件防止撞车，
 * 同时约束在安全区内且避开标题栏。
 */
function computeRelayoutAdjustments(placements, overlapPairs, sheet) {
  const next = {};
  for (const [ref, p] of Object.entries(placements || {})) {
    next[ref] = Object.assign({}, p);
  }
  let changed = false;
  const processedPairs = new Set();

  for (const pair of overlapPairs || []) {
    const refA = pair.a && pair.a.ref;
    const refB = pair.b && pair.b.ref;
    if (!refA || !refB || refA === refB) continue;
    const key = refA < refB ? refA + '|' + refB : refB + '|' + refA;
    if (processedPairs.has(key)) continue;
    processedPairs.add(key);

    const pA = next[refA];
    const pB = next[refB];
    if (!pA || !pB) continue;

    const dx = pB.x - pA.x;
    const dy = pB.y - pA.y;
    const pushX = snap10(Math.max(20, (pair.overlapX || 20) + 15));
    const pushY = snap10(Math.max(20, (pair.overlapY || 20) + 15));

    if (Math.abs(dx) >= Math.abs(dy)) {
      const rightItem = dx >= 0 ? pB : pA;
      const rowPeers = Object.values(next).filter(
        (p) => Math.abs(p.y - rightItem.y) <= 45 && p.x >= rightItem.x
      );
      const maxPeerX = Math.max(...rowPeers.map((p) => p.x));
      const availX = snap10(Math.max(0, sheet.safeMaxX - 30 - maxPeerX));
      const shiftX = Math.min(pushX, availX);
      if (shiftX >= 10) {
        for (const p of rowPeers) {
          p.x = snap10(p.x + shiftX);
        }
        changed = true;
      }
    } else {
      const lowerItem = dy <= 0 ? pB : pA;
      const colPeers = Object.values(next).filter(
        (p) => Math.abs(p.x - lowerItem.x) <= 60 && p.y <= lowerItem.y
      );
      let maxAllowedShiftY = pushY;
      for (const p of colPeers) {
        let minAllowedY = sheet.safeMinY + 30;
        if (sheet.titleBlock && p.x >= sheet.titleBlock.minX) {
          minAllowedY = Math.max(minAllowedY, sheet.titleBlock.maxY + 30);
        }
        maxAllowedShiftY = Math.min(maxAllowedShiftY, Math.max(0, p.y - minAllowedY));
      }
      const shiftY = snap10(maxAllowedShiftY);
      if (shiftY >= 10) {
        for (const p of colPeers) {
          p.y = snap10(p.y - shiftY);
        }
        changed = true;
      }
    }
  }

  return { placements: next, changed };
}

function tryLayoutWithTier(orderedGroups, irGroups, sheet, tier) {
  const blocks = [];
  const placements = {};
  let curX = sheet.safeMinX;
  let curTopY = sheet.safeMaxY;
  let rowMaxH = 0;
  let overflow = false;

  for (const { groupName, comps } of orderedGroups) {
    const cols = Math.max(1, Math.min(comps.length, tier.maxCols));
    const rows = Math.ceil(comps.length / cols);
    const blockW = (cols - 1) * tier.stepX + tier.padX * 2;
    const blockH = (rows - 1) * tier.stepY + tier.padY * 2 + tier.titleH;

    let placedBlock = false;
    for (let guard = 0; guard < 12; guard++) {
      const box = {
        minX: curX,
        maxX: curX + blockW,
        minY: curTopY - blockH,
        maxY: curTopY,
      };
      const outRight = box.maxX > sheet.safeMaxX;
      const hitTitle = sheet.titleBlock && rectsOverlap(box, sheet.titleBlock);
      if (!outRight && !hitTitle) {
        if (box.minY < sheet.safeMinY) {
          overflow = true;
        }
        placedBlock = true;
        break;
      }
      // 换到下一行（从左边界重新开始）
      if (curX > sheet.safeMinX) {
        curX = sheet.safeMinX;
        curTopY -= (rowMaxH > 0 ? rowMaxH : blockH) + tier.groupGapY;
        rowMaxH = 0;
      } else {
        // 已在最左列仍超右边界或撞标题栏，说明该档位放不下
        overflow = true;
        placedBlock = true;
        break;
      }
    }

    const box = {
      minX: curX,
      maxX: curX + blockW,
      minY: curTopY - blockH,
      maxY: curTopY,
    };
    if (box.minY < sheet.safeMinY || box.maxX > sheet.safeMaxX) {
      overflow = true;
    }

    const title = resolveGroupTitle(groupName, irGroups);
    const titleX = snap10(Math.max(sheet.safeMinX, Math.min(sheet.safeMaxX - 80, box.minX + 10)));
    const titleY = snap10(Math.max(sheet.safeMinY, Math.min(sheet.safeMaxY, box.maxY - 10)));

    blocks.push({
      group: groupName,
      title,
      titleX,
      titleY,
      box,
      count: comps.length,
    });

    for (let i = 0; i < comps.length; i++) {
      const comp = comps[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const rawX = box.minX + tier.padX + col * tier.stepX;
      const rawY = box.maxY - tier.titleH - tier.padY - row * tier.stepY;
      const x = snap10(Math.max(sheet.safeMinX + 20, Math.min(sheet.safeMaxX - 20, rawX)));
      const y = snap10(Math.max(sheet.safeMinY + 20, Math.min(sheet.safeMaxY - 20, rawY)));
      placements[comp.ref] = {
        ref: comp.ref,
        group: groupName,
        x,
        y,
        value: comp.value || '',
        desc: resolveComponentDesc(comp),
      };
    }

    curX = box.maxX + tier.groupGapX;
    rowMaxH = Math.max(rowMaxH, blockH);
    if (!placedBlock) overflow = true;
  }

  return {
    sheet,
    tier: tier.name,
    overflow,
    blocks,
    placements,
  };
}

/**
 * 在图框安全区内按模块分区（从左到右、从上到下）规划器件与标题坐标；
 * 放不下时自动切换到更紧凑的档位，仍放不下则标记 overflow=true。
 */
function planSchematicLayout(ir, sheetSpec) {
  const sheet = sheetSpec || DEFAULT_A4_SHEET;
  const groupMap = new Map();
  const orderIndex = new Map();
  let idx = 0;
  for (const comp of ir.components || []) {
    const g = comp.group || 'default';
    if (!groupMap.has(g)) {
      groupMap.set(g, []);
      orderIndex.set(g, idx++);
    }
    groupMap.get(g).push(comp);
  }

  const orderedGroups = [...groupMap.entries()]
    .sort((a, b) => {
      const pa = getGroupOrderPriority(a[0]);
      const pb = getGroupOrderPriority(b[0]);
      if (pa !== pb) return pa - pb;
      return (orderIndex.get(a[0]) || 0) - (orderIndex.get(b[0]) || 0);
    })
    .map(([groupName, comps]) => ({ groupName, comps }));

  let lastPlan = null;
  for (const tier of LAYOUT_TIERS) {
    const plan = tryLayoutWithTier(orderedGroups, ir.groups, sheet, tier);
    lastPlan = plan;
    if (!plan.overflow) {
      return plan;
    }
  }
  return lastPlan;
}

const CREATE_PROJECT_SCRIPT = `
const args = __CLI__.args || {};
const { projectName, friendlyName, description } = args;

const env = {
  version: eda.sys_Environment.getEditorCurrentVersion(),
  isClient: eda.sys_Environment.isClient(),
  isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
  projectsPaths: await eda.sys_FileSystem.getProjectsPaths(),
};

let projUuid = null;
let lastErr = null;
for (let attempt = 0; attempt < 5; attempt++) {
  try {
    projUuid = await eda.dmt_Project.createProject(
      friendlyName,
      projectName,
      undefined,
      undefined,
      description || 'lceda-agent project',
      undefined,
      EDMT_ProjectFileFormat.EPRJ3
    );
    if (projUuid) break;
  } catch (e) {
    lastErr = e;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
if (!projUuid) {
  throw new Error('createProject 失败: ' + (lastErr ? lastErr.message : '返回空 UUID'));
}

return { env, projUuid, projectName, friendlyName };
`;

const SCH_COMPILE_SCRIPT = `
const args = __CLI__.args || {};
const { ir, layoutPlan } = args;
let stage = 'waitProjectReady';

const STUB_LENGTHS = ${JSON.stringify(STUB_LENGTHS)};
${snap10.toString()}
${normalizePinSide.toString()}
${getNetLabelOrientation.toString()}
${planComponentPinStubs.toString()}
${detectBBoxOverlaps.toString()}
${computeRelayoutAdjustments.toString()}

try {
  const report = {
    env: {
      version: eda.sys_Environment.getEditorCurrentVersion(),
      isClient: eda.sys_Environment.isClient(),
      isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
      projectsPaths: await eda.sys_FileSystem.getProjectsPaths(),
    },
  };

  // 1. 等待 open --path 加载工程完成
  let projInfo = null;
  for (let i = 0; i < 40; i++) {
    try {
      projInfo = await eda.dmt_Project.getCurrentProjectInfo();
      if (projInfo && projInfo.uuid) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!projInfo || !projInfo.uuid) {
    throw new Error('等待工程加载超时，getCurrentProjectInfo() 为空');
  }
  await eda.dmt_Project.waitForReady();

  // 2. 等待客户端默认文档树水合完成（实测 open --path 后 waitForReady 返回时文档树可能尚未加载，约 0.5~1s 后就绪）
  stage = 'waitDefaultDocs';
  let schematics = [];
  let pcbs = [];
  let boards = [];
  let hydrated = false;
  for (let i = 0; i < 20; i++) {
    schematics = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
    pcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
    boards = (await eda.dmt_Board.getAllBoardsInfo()) || [];
    const b0 = boards[0];
    const b0SchUuid = b0 && b0.schematic && b0.schematic.uuid;
    const b0PcbUuid = b0 && b0.pcb && b0.pcb.uuid;
    const s0 = schematics.find((s) => s.uuid === b0SchUuid) || schematics[0];
    const s0Pages = (s0 && (s0.page || s0.pages)) || [];
    if (schematics.length > 0 && pcbs.length > 0 && boards.length > 0 && b0SchUuid && b0PcbUuid && s0Pages.length > 0) {
      hydrated = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  // 若等待 10s 后仍完全为空工程，才按确定性顺序各创建 1 个
  if (!hydrated && schematics.length === 0 && pcbs.length === 0 && boards.length === 0) {
    stage = 'createDefaultDocs';
    const createdSchUuid = await eda.dmt_Schematic.createSchematic();
    await eda.dmt_Project.waitForReady();
    schematics = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
    const createdSch = schematics.find((s) => s.uuid === createdSchUuid) || schematics[0];
    const createdPages = (createdSch && (createdSch.page || createdSch.pages)) || [];
    if (createdPages.length === 0) {
      await eda.dmt_Schematic.createSchematicPage(createdSchUuid);
      await eda.dmt_Project.waitForReady();
      schematics = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
    }
    const createdPcbUuid = await eda.dmt_Pcb.createPcb();
    await eda.dmt_Project.waitForReady();
    await eda.dmt_Board.createBoard(createdSchUuid, createdPcbUuid);
    await eda.dmt_Project.waitForReady();
    schematics = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
    pcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
    boards = (await eda.dmt_Board.getAllBoardsInfo()) || [];
  }

  // 2.1 严格断言：只允许 1 张原理图、1 页、1 块 PCB、1 个 Board，且 Board 绑定的正是该原理图与该 PCB
  stage = 'assertProjectStructure';
  if (schematics.length !== 1 || pcbs.length !== 1 || boards.length !== 1) {
    throw new Error(
      '工程文档数量不符合确定性断言: ' +
        JSON.stringify({
          schematicCount: schematics.length,
          pcbCount: pcbs.length,
          boardCount: boards.length,
          schematics: schematics.map((s) => ({ name: s.name, uuid: s.uuid })),
          pcbs: pcbs.map((p) => ({ name: p.name, uuid: p.uuid })),
          boards: boards.map((b) => ({
            name: b.name,
            schUuid: b.schematic && b.schematic.uuid,
            pcbUuid: b.pcb && b.pcb.uuid,
          })),
        })
    );
  }

  const schInfo = schematics[0];
  const schUuid = schInfo.uuid;
  const schPages = schInfo.page || schInfo.pages || [];
  if (schPages.length !== 1 || !schPages[0] || !schPages[0].uuid) {
    throw new Error(
      '原理图页数量不符合确定性断言: pageCount=' +
        schPages.length +
        ', pages=' +
        JSON.stringify(schPages.map((p) => ({ name: p.name, uuid: p.uuid })))
    );
  }
  const pageInfo = schPages[0];
  const pageUuid = pageInfo.uuid;

  const pcbInfo = pcbs[0];
  const pcbUuid = pcbInfo.uuid;

  const boardInfo = boards[0];
  const boardName = boardInfo.name;
  const boundSchUuid = boardInfo.schematic && boardInfo.schematic.uuid;
  const boundPcbUuid = boardInfo.pcb && boardInfo.pcb.uuid;
  const boardBindingOk = boundSchUuid === schUuid && boundPcbUuid === pcbUuid;
  if (!boardBindingOk) {
    throw new Error(
      'Board 绑定关系不匹配: ' +
        JSON.stringify({
          boardName,
          expectedSchUuid: schUuid,
          boundSchUuid,
          expectedPcbUuid: pcbUuid,
          boundPcbUuid,
        })
    );
  }

  const ctx = {
    projectId: projInfo.uuid,
    schematicName: schInfo.name,
    pageName: pageInfo.name,
  };

  report.project = {
    uuid: projInfo.uuid,
    name: projInfo.name,
    friendlyName: projInfo.friendlyName,
    boardName,
    schUuid,
    pageUuid,
    pcbUuid,
    schematicCount: schematics.length,
    pageCount: schPages.length,
    pcbCount: pcbs.length,
    boardCount: boards.length,
    boardBindingOk,
    ctx,
  };

  // 3. 批量查询立创料号（带冷启动库列表初始化重试）
  stage = 'getByLcscIds';
  const uniqueLcsc = [...new Set(ir.components.map((c) => c.lcsc))];
  let devices = null;
  let lastLibErr = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      devices = await eda.lib_Device.getByLcscIds(uniqueLcsc);
      lastLibErr = null;
      break;
    } catch (e) {
      lastLibErr = e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (lastLibErr) throw lastLibErr;

  const rawDeviceMap = {};
  for (const d of devices || []) {
    const code = d?.otherProperty?.supplierId || d?.supplierId || d?.lcscId;
    if (code) rawDeviceMap[String(code).toUpperCase()] = d;
  }
  if (Object.keys(rawDeviceMap).length < uniqueLcsc.length && Array.isArray(devices)) {
    uniqueLcsc.forEach((code, idx) => {
      const key = String(code).toUpperCase();
      if (!rawDeviceMap[key] && devices[idx]) rawDeviceMap[key] = devices[idx];
    });
  }
  const missingLcsc = uniqueLcsc.filter((code) => !rawDeviceMap[code]);
  if (missingLcsc.length > 0) {
    throw new Error('立创器件库中未找到以下料号: ' + missingLcsc.join(', '));
  }
  report.rawDeviceMap = rawDeviceMap;

  // 4. 按 layoutPlan 在图框安全区内分区放件，回读真实引脚几何，短线 + 网络标签入网，并回读真实包围盒检测重叠（有重叠自动增大间距重排，最多 2 次）
  stage = 'placeComponents';
  const sheet = (layoutPlan && layoutPlan.sheet) || {
    name: 'Drawing-Symbol_A4',
    safeMinX: 80,
    safeMaxX: 1110,
    safeMinY: 50,
    safeMaxY: 750,
    titleBlock: { minX: 445, maxX: 1165, minY: 0, maxY: 205 },
  };
  function clampTextPos(x, y) {
    let cx = Math.max(sheet.safeMinX, Math.min(sheet.safeMaxX - 40, Math.round(x / 5) * 5));
    let cy = Math.max(sheet.safeMinY, Math.min(sheet.safeMaxY, Math.round(y / 5) * 5));
    if (sheet.titleBlock && cx >= sheet.titleBlock.minX && cy <= sheet.titleBlock.maxY) {
      cy = sheet.titleBlock.maxY + 10;
    }
    return { x: cx, y: cy };
  }

  function getPinNumber(p) {
    return String(p && (p.pinNumber !== undefined ? p.pinNumber : p.number));
  }

  function classifyNetFlag(netName) {
    const n = String(netName || '').trim();
    if (/^(GND|AGND|DGND|PGND|VSS|0V)$/i.test(n)) return 'Ground';
    if (/^(VCC|VDD|VBUS|VBAT|VIN|\\+?\\d+V\\d*|\\+?3\\.3V|\\+?5V|\\+?12V)$/i.test(n)) return 'Power';
    return null;
  }

  // 预建每个器件每个引脚的网络映射
  const pinNetMapByRef = {};
  for (const net of ir.nets || []) {
    const flagType = classifyNetFlag(net.name);
    for (const pinRef of net.pins || []) {
      const dot = pinRef.indexOf('.');
      const ref = pinRef.slice(0, dot);
      const pinNum = pinRef.slice(dot + 1);
      if (!pinNetMapByRef[ref]) pinNetMapByRef[ref] = {};
      pinNetMapByRef[ref][pinNum] = { netName: net.name, flagType };
    }
  }

  async function addNetFlagWithRetry(opts) {
    let lastRes = null;
    for (let t = 0; t < 3; t++) {
      try {
        lastRes = await eda.sch_SourcePrimitiveComponent.addNetFlag(opts);
        if (lastRes && lastRes.ok) return lastRes;
      } catch (e) {
        lastRes = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return lastRes;
  }

  async function buildSchematicPass(currentPlacements) {
    const placed = {};
    const labelStats = { attrUpdated: 0, textFallback: 0, descAdded: 0, groupTitlesAdded: 0 };
    const ops = { wireNet: [], netFlag: [], noConnect: [] };
    const createdIds = { components: [], wires: [], netLabels: [], netFlags: [], texts: [] };
    const trackedItems = [];
    const groupMaxY = {};
    const groupMinX = {};

    stage = 'placeComponents';
    for (const comp of ir.components) {
      const planItem = currentPlacements && currentPlacements[comp.ref];
      const x = planItem ? planItem.x : 200;
      const y = planItem ? planItem.y : 600;
      const groupName = comp.group || 'default';
      const dev = rawDeviceMap[comp.lcsc];

      const addRes = await eda.sch_SourcePrimitiveComponent.add({
        ...ctx,
        libraryUuid: dev.libraryUuid,
        name: dev.name,
        x,
        y,
        designator: comp.ref,
        rotation: 0,
        mirror: false,
      });
      if (!addRes || !addRes.ok) {
        throw new Error('放置器件 ' + comp.ref + ' (' + comp.lcsc + ') 失败: ' + JSON.stringify(addRes && addRes.error));
      }
      const pid = addRes.value.primitiveId;
      createdIds.components.push(pid);

      const geoRes = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pid });
      if (!geoRes || !geoRes.ok) {
        throw new Error('读取器件 ' + comp.ref + ' 引脚几何失败: ' + JSON.stringify(geoRes && geoRes.error));
      }
      const pins = geoRes.value || [];
      placed[comp.ref] = {
        primitiveId: pid,
        group: groupName,
        x,
        y,
        pins,
      };

      const pinXs = pins.map((p) => Number(p.x)).filter((v) => Number.isFinite(v));
      const pinYs = pins.map((p) => Number(p.y)).filter((v) => Number.isFinite(v));
      const minX = pinXs.length > 0 ? Math.min(x, ...pinXs) : x - 20;
      const maxX = pinXs.length > 0 ? Math.max(x, ...pinXs) : x + 20;
      const minY = pinYs.length > 0 ? Math.min(y, ...pinYs) : y - 15;
      const maxY = pinYs.length > 0 ? Math.max(y, ...pinYs) : y + 15;

      trackedItems.push({
        id: pid,
        kind: 'component',
        ref: comp.ref,
        text: comp.ref,
        fallbackBBox: { minX: minX - 5, minY: minY - 5, maxX: maxX + 5, maxY: maxY + 5 },
      });

      if (groupMaxY[groupName] === undefined || maxY > groupMaxY[groupName]) groupMaxY[groupName] = maxY;
      if (groupMinX[groupName] === undefined || minX < groupMinX[groupName]) groupMinX[groupName] = minX;

      // 4.1 器件下方标注：位号 + 值/型号 + 中文说明
      const posLine1 = clampTextPos(x - 20, minY - 16);
      const posLine1Val = clampTextPos(x + 15, minY - 16);
      const posLine2 = clampTextPos(x - 20, minY - 30);

      let desOk = false;
      let valOk = false;
      try {
        const rDes = await eda.sch_SourcePrimitiveComponent.updateAttribute({
          ...ctx,
          primitiveId: pid,
          key: 'Designator',
          valueVisible: true,
          keyVisible: false,
          x: posLine1.x,
          y: posLine1.y,
          rotation: 0,
        });
        desOk = Boolean(rDes && rDes.ok);
        if (desOk) labelStats.attrUpdated++;
      } catch {}

      try {
        const rVal = await eda.sch_SourcePrimitiveComponent.updateAttribute({
          ...ctx,
          primitiveId: pid,
          key: 'Value',
          valueVisible: true,
          keyVisible: false,
          x: posLine1Val.x,
          y: posLine1Val.y,
          rotation: 0,
        });
        valOk = Boolean(rVal && rVal.ok);
        if (valOk) labelStats.attrUpdated++;
      } catch {}

      if (!valOk) {
        try {
          const rName = await eda.sch_SourcePrimitiveComponent.updateAttribute({
            ...ctx,
            primitiveId: pid,
            key: 'Name',
            valueVisible: true,
            keyVisible: false,
            x: posLine1Val.x,
            y: posLine1Val.y,
            rotation: 0,
          });
          valOk = Boolean(rName && rName.ok);
          if (valOk) labelStats.attrUpdated++;
        } catch {}
      }

      if (!desOk || !valOk) {
        const valText = comp.value ? String(comp.value) : (dev.name || '');
        const fallbackText = !desOk ? (comp.ref + (valText ? ' ' + valText : '')) : valText;
        if (fallbackText) {
          try {
            const tPos = !desOk ? posLine1 : posLine1Val;
            const tRes = await eda.sch_SourcePrimitiveText.add({
              ...ctx,
              text: fallbackText,
              x: tPos.x,
              y: tPos.y,
              rotation: 0,
            });
            if (tRes && tRes.ok) {
              labelStats.textFallback++;
              if (tRes.value && tRes.value.primitiveId) {
                createdIds.texts.push(tRes.value.primitiveId);
              }
            }
          } catch {}
        }
      }

      const descText = planItem && planItem.desc ? String(planItem.desc) : '';
      if (descText) {
        try {
          const dRes = await eda.sch_SourcePrimitiveText.add({
            ...ctx,
            text: descText,
            x: posLine2.x,
            y: posLine2.y,
            rotation: 0,
          });
          if (dRes && dRes.ok) {
            labelStats.descAdded++;
            const tid = dRes.value && dRes.value.primitiveId;
            if (tid) {
              createdIds.texts.push(tid);
              trackedItems.push({
                id: tid,
                kind: 'desc',
                ref: comp.ref,
                text: descText,
                fallbackBBox: {
                  minX: posLine2.x,
                  minY: posLine2.y - 4,
                  maxX: posLine2.x + Math.max(20, descText.length * 10),
                  maxY: posLine2.y + 10,
                },
              });
            }
          }
        } catch {}
      }
    }

    // 4.2 模块区域上方标题文字（放在该模块所有器件真实 maxY 上方，避免压到高器件如 U1）
    for (const blk of (layoutPlan && layoutPlan.blocks) || []) {
      if (!blk.title) continue;
      const realTopY = groupMaxY[blk.group] !== undefined ? groupMaxY[blk.group] + 22 : blk.titleY;
      const realLeftX = groupMinX[blk.group] !== undefined ? Math.min(blk.titleX, groupMinX[blk.group]) : blk.titleX;
      const tPos = clampTextPos(realLeftX, Math.max(blk.titleY, realTopY));
      const titleStr = '【' + blk.title + '】';
      try {
        const tRes = await eda.sch_SourcePrimitiveText.add({
          ...ctx,
          text: titleStr,
          x: tPos.x,
          y: tPos.y,
          rotation: 0,
        });
        if (tRes && tRes.ok) {
          labelStats.groupTitlesAdded++;
          const tid = tRes.value && tRes.value.primitiveId;
          if (tid) {
            createdIds.texts.push(tid);
            trackedItems.push({
              id: tid,
              kind: 'title',
              ref: '',
              text: titleStr,
              fallbackBBox: {
                minX: tPos.x,
                minY: tPos.y - 4,
                maxX: tPos.x + titleStr.length * 12,
                maxY: tPos.y + 12,
              },
            });
          }
        }
      } catch {}
    }

    // 5. 校验 IR 中所有引用的引脚号在真实器件上确实存在
    stage = 'validatePins';
    function findPinObj(ref, pinNum) {
      const entry = placed[ref];
      if (!entry) throw new Error('器件未放置: ' + ref);
      const target = String(pinNum);
      const hit = entry.pins.find((p) => getPinNumber(p) === target);
      if (!hit) {
        const actualNums = entry.pins.map((p) => getPinNumber(p));
        throw new Error('器件 ' + ref + ' 不存在引脚 "' + target + '"，实际引脚号: [' + actualNums.join(', ') + ']');
      }
      return hit;
    }
    for (const net of ir.nets) {
      for (const pinRef of net.pins) {
        const dot = pinRef.indexOf('.');
        findPinObj(pinRef.slice(0, dot), pinRef.slice(dot + 1));
      }
    }
    for (const pinRef of ir.noConnect || []) {
      const dot = pinRef.indexOf('.');
      findPinObj(pinRef.slice(0, dot), pinRef.slice(dot + 1));
    }

    // 6. 短线 + 网络标签 / 网络符号入网（禁止折线、长导线）
    stage = 'wireAndNetFlag';
    const usedPinKeys = new Set();
    for (const comp of ir.components) {
      const entry = placed[comp.ref];
      const pinNetMap = pinNetMapByRef[comp.ref] || {};
      const stubs = planComponentPinStubs(entry.pins, pinNetMap, STUB_LENGTHS);
      for (const stub of stubs) {
        usedPinKeys.add(comp.ref + '.' + stub.pinNumber);
        const wRes = await eda.sch_SourcePrimitiveWire.add({
          ...ctx,
          line: stub.line,
        });
        if (!wRes || !wRes.ok) {
          throw new Error('网络 ' + stub.netName + ' (' + comp.ref + '.' + stub.pinNumber + ') 画短线失败: ' + JSON.stringify(wRes));
        }
        if (wRes.value && wRes.value.primitiveId) {
          createdIds.wires.push(wRes.value.primitiveId);
        }

        if (stub.flagType) {
          const fRes = await addNetFlagWithRetry({
            ...ctx,
            type: stub.flagType,
            net: stub.netName,
            x: stub.endX,
            y: stub.endY,
            rotation: 0,
            mirror: false,
          });
          if (!fRes || !fRes.ok) {
            throw new Error('网络 ' + stub.netName + ' (' + comp.ref + '.' + stub.pinNumber + ') 放 NetFlag 失败: ' + JSON.stringify(fRes));
          }
          const fid = fRes.value && fRes.value.primitiveId;
          if (fid) {
            createdIds.netFlags.push(fid);
            trackedItems.push({
              id: fid,
              kind: 'netFlag',
              ref: comp.ref,
              text: stub.netName,
              fallbackBBox: {
                minX: stub.endX - 10,
                minY: stub.endY - 10,
                maxX: stub.endX + 10,
                maxY: stub.endY + 10,
              },
            });
          }
          ops.netFlag.push({ ref: comp.ref, pinNumber: stub.pinNumber, flagType: stub.flagType, netName: stub.netName });
        } else {
          const lRes = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
            ...ctx,
            net: stub.netName,
            x: stub.endX,
            y: stub.endY,
            rotation: stub.labelRotation,
            mirror: stub.labelMirror,
          });
          if (!lRes || !lRes.ok) {
            throw new Error('网络 ' + stub.netName + ' (' + comp.ref + '.' + stub.pinNumber + ') 放 NetLabel 失败: ' + JSON.stringify(lRes));
          }
          const lid = lRes.value && lRes.value.primitiveId;
          if (lid) {
            createdIds.netLabels.push(lid);
            const approxW = Math.max(20, stub.netName.length * 6);
            const approxH = 12;
            let fb;
            if (stub.side === 'right') fb = { minX: stub.endX, minY: stub.endY, maxX: stub.endX + approxW, maxY: stub.endY + approxH };
            else if (stub.side === 'left') fb = { minX: stub.endX - approxW, minY: stub.endY, maxX: stub.endX, maxY: stub.endY + approxH };
            else if (stub.side === 'top') fb = { minX: stub.endX - approxH, minY: stub.endY, maxX: stub.endX, maxY: stub.endY + approxW };
            else fb = { minX: stub.endX, minY: stub.endY - approxW, maxX: stub.endX + approxH, maxY: stub.endY };
            trackedItems.push({
              id: lid,
              kind: 'netLabel',
              ref: comp.ref,
              text: stub.netName,
              fallbackBBox: fb,
            });
          }
          ops.wireNet.push({ ref: comp.ref, pinNumber: stub.pinNumber, netName: stub.netName });
        }
      }
    }

    // 7. 显式 noConnect 与所有未用引脚统一 setNoConnect
    stage = 'setNoConnect';
    const ncDone = new Set();
    for (const comp of ir.components) {
      const entry = placed[comp.ref];
      for (const pin of entry.pins) {
        const key = comp.ref + '.' + getPinNumber(pin);
        if (!usedPinKeys.has(key) && !ncDone.has(key)) {
          ncDone.add(key);
          const ncRes = await eda.sch_SourcePin.setNoConnect({
            ...ctx,
            primitiveId: entry.primitiveId,
            pinId: pin.pinId || pin.primitiveId || pin.id,
            noConnect: true,
          });
          if (!ncRes || !ncRes.ok) {
            throw new Error('设置未用引脚 noConnect 失败 (' + key + '): ' + JSON.stringify(ncRes));
          }
          ops.noConnect.push({ key, ok: true });
        }
      }
    }

    return { placed, labelStats, ops, createdIds, trackedItems };
  }

  async function clearSchematicPass(createdIds) {
    try {
      if (createdIds.netLabels.length > 0) await eda.sch_PrimitiveAttribute.delete(createdIds.netLabels);
    } catch {}
    try {
      if (createdIds.wires.length > 0) await eda.sch_PrimitiveWire.delete(createdIds.wires);
    } catch {}
    try {
      if (createdIds.texts.length > 0) await eda.sch_PrimitiveText.delete(createdIds.texts);
    } catch {}
    try {
      if (createdIds.netFlags.length > 0) await eda.sch_PrimitiveComponent.delete(createdIds.netFlags);
    } catch {}
    try {
      if (createdIds.components.length > 0) await eda.sch_PrimitiveComponent.delete(createdIds.components);
    } catch {}
    await eda.sch_SourceDocument.waitForPersistReady({ projectId: ctx.projectId });
    await eda.sch_Document.waitForAllDocsConsistent();
  }

  async function measureRealOverlaps(trackedItems) {
    let apiSuccess = 0;
    let fallbackUsed = 0;
    const resolved = [];
    for (const item of trackedItems) {
      let bbox = null;
      try {
        const b = await eda.sch_Primitive.getPrimitivesBBox([item.id]);
        if (b && Number.isFinite(b.minX) && Number.isFinite(b.maxX) && Number.isFinite(b.minY) && Number.isFinite(b.maxY)) {
          bbox = { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
          apiSuccess++;
        }
      } catch {}
      if (!bbox) {
        bbox = item.fallbackBBox;
        fallbackUsed++;
      }
      resolved.push({ id: item.id, kind: item.kind, ref: item.ref, text: item.text, bbox });
    }
    const check = detectBBoxOverlaps(resolved);
    return {
      count: check.count,
      pairs: check.pairs,
      bboxSource: fallbackUsed === 0 ? 'api' : (apiSuccess > 0 ? 'api+estimated' : 'estimated'),
      apiBBoxCount: apiSuccess,
      fallbackBBoxCount: fallbackUsed,
    };
  }

  let currentPlacements = {};
  for (const [ref, p] of Object.entries((layoutPlan && layoutPlan.placements) || {})) {
    currentPlacements[ref] = Object.assign({}, p);
  }

  let passRes = await buildSchematicPass(currentPlacements);

  // 8. 等待落盘 + 打开原理图页 + 等待画布一致
  stage = 'persistAndOpenDoc';
  report.persistReady = await eda.sch_SourceDocument.waitForPersistReady({ projectId: ctx.projectId });
  const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
  if (tabId) {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId);
  }
  report.allDocsConsistent = await eda.sch_Document.waitForAllDocsConsistent();

  // 8.1 回读真实图元包围盒并检测重叠；有重叠时自动增大间距重排（最多 2 次）
  stage = 'checkAndRelayout';
  let overlapResult = await measureRealOverlaps(passRes.trackedItems);
  let relayoutAttempts = 0;
  for (let attempt = 1; attempt <= 2 && overlapResult.count > 0; attempt++) {
    const adj = computeRelayoutAdjustments(currentPlacements, overlapResult.pairs, sheet);
    if (!adj.changed) break;
    relayoutAttempts = attempt;
    currentPlacements = adj.placements;
    await clearSchematicPass(passRes.createdIds);
    passRes = await buildSchematicPass(currentPlacements);
    report.persistReady = await eda.sch_SourceDocument.waitForPersistReady({ projectId: ctx.projectId });
    report.allDocsConsistent = await eda.sch_Document.waitForAllDocsConsistent();
    overlapResult = await measureRealOverlaps(passRes.trackedItems);
  }

  report.placed = passRes.placed;
  report.ops = passRes.ops;
  report.layout = {
    sheet: sheet.name,
    tier: layoutPlan ? layoutPlan.tier : 'unknown',
    overflow: Boolean(layoutPlan && layoutPlan.overflow),
    blockCount: ((layoutPlan && layoutPlan.blocks) || []).length,
    blocks: ((layoutPlan && layoutPlan.blocks) || []).map((b) => ({
      group: b.group,
      title: b.title,
      count: b.count,
      box: b.box,
    })),
    labelStats: passRes.labelStats,
    overlaps: overlapResult.count,
    overlapPairs: overlapResult.pairs,
    bboxSource: overlapResult.bboxSource,
    relayoutAttempts,
  };

  // 9. 跑原理图 DRC 与 Protel2 网表
  stage = 'drcAndNetlist';
  const drcVerbose = await eda.sch_Drc.check(true, false, true);
  const drcBool = await eda.sch_Drc.check(true, false, false);
  const protel2 = await eda.sch_Netlist.getNetlist('Protel2');

  report.drc = {
    boolPassed: drcBool,
    violations: Array.isArray(drcVerbose) ? drcVerbose : [],
  };
  report.netlist = {
    protel2: typeof protel2 === 'string' ? protel2 : '',
  };

  return report;
} catch (err) {
  throw new Error('[' + stage + '] ' + (err && err.message ? err.message : String(err)));
}
`;

const SCH_REVERIFY_SCRIPT = `
const args = __CLI__.args || {};
const { schUuid, pageUuid } = args;

let curProj = null;
for (let i = 0; i < 40; i++) {
  try {
    curProj = await eda.dmt_Project.getCurrentProjectInfo();
    if (curProj && curProj.uuid) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}
await eda.dmt_Project.waitForReady();

const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
const realSch = (schematics || []).find((s) => s.uuid === schUuid) || (schematics || [])[0];
const realPageUuid = realSch?.page?.[0]?.uuid || pageUuid;

const tabId = await eda.dmt_EditorControl.openDocument(realPageUuid);
if (tabId) {
  await eda.dmt_EditorControl.waitForDocumentReady(tabId);
}
await eda.sch_Document.waitForAllDocsConsistent();

const drcVerbose = await eda.sch_Drc.check(true, false, true);
const drcBool = await eda.sch_Drc.check(true, false, false);
const protel2 = await eda.sch_Netlist.getNetlist('Protel2');

return {
  schematicCount: Array.isArray(schematics) ? schematics.length : 0,
  realSchUuid: realSch?.uuid || schUuid,
  realPageUuid,
  drc: {
    boolPassed: drcBool,
    violations: Array.isArray(drcVerbose) ? drcVerbose : [],
  },
  netlist: {
    protel2: typeof protel2 === 'string' ? protel2 : '',
  },
};
`;

function summarizeSchDrc(drc) {
  const hasValidList = Array.isArray(drc?.violations);
  const list = hasValidList ? drc.violations : [];
  const errors = [];
  const warnings = [];
  for (const item of list) {
    const t = String(item?.type || '').toLowerCase();
    if (t.includes('error') || t.includes('fatal')) {
      errors.push(item);
    } else {
      warnings.push(item);
    }
  }
  const warningsByRule = {};
  for (const item of warnings) {
    const rule = String(item?.rule || item?.name || item?.code || 'UNKNOWN');
    warningsByRule[rule] = (warningsByRule[rule] || 0) + 1;
  }
  return {
    passed: hasValidList && errors.length === 0,
    boolPassed: Boolean(drc?.boolPassed),
    errorCount: hasValidList ? errors.length : -1,
    warningCount: hasValidList ? warnings.length : -1,
    warningsByRule,
    errors,
    warnings,
  };
}

/**
 * 仅创建空工程并返回 eprj3Path（供后续 open --path 正式打开）
 */
async function createProjectOnly({ driver, sessionId, projectName, friendlyName, description, log }) {
  if (log) log(`[sch] 创建工程: ${projectName}`);
  const res = await driver.invoke(sessionId, {
    code: CREATE_PROJECT_SCRIPT,
    args: { projectName, friendlyName: friendlyName || projectName, description },
    timeoutMs: 60_000,
  });
  const val = res.value || {};
  const projectsRoot = (
    (val.env?.projectsPaths && val.env.projectsPaths[0]) ||
    require('path').join(require('os').homedir(), 'Documents', 'LCEDA-Pro', 'projects')
  )
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const cleanProjName = String(projectName).replace(/^\/+/, '');
  const eprj3Path = `${projectsRoot}/${cleanProjName}/${cleanProjName}.eprj3`;
  return {
    env: val.env,
    projUuid: val.projUuid,
    cleanProjName,
    projectsRoot,
    eprj3Path,
  };
}

/**
 * 在已通过 open --path 打开的工程会话中编译原理图、跑 DRC 并导出 Protel2 网表
 */
async function compileSchematic({ driver, sessionId, ir, log }) {
  const layoutPlan = planSchematicLayout(ir);
  if (log) {
    log(
      `[sch] 开始编译原理图: ${ir.name} (图框=${layoutPlan.sheet.name}, 档位=${layoutPlan.tier}, overflow=${layoutPlan.overflow})`
    );
  }
  const res = await driver.invoke(sessionId, {
    code: SCH_COMPILE_SCRIPT,
    args: { ir, layoutPlan },
    timeoutMs: 180_000,
  });

  const val = res.value || {};
  const drcSummary = summarizeSchDrc(val.drc);
  if (log) {
    log(
      `[sch] 原理图完成: schCount=${val.project?.schematicCount}, errors=${drcSummary.errorCount}, warns=${drcSummary.warningCount}, protel2Len=${(val.netlist?.protel2 || '').length}, overlaps=${val.layout?.overlaps ?? 'n/a'}, bboxSource=${val.layout?.bboxSource ?? 'n/a'}, relayout=${val.layout?.relayoutAttempts ?? 0}`
    );
  }

  return {
    env: val.env,
    project: val.project,
    rawDeviceMap: val.rawDeviceMap,
    placed: val.placed,
    layout: val.layout,
    ops: val.ops,
    drc: drcSummary,
    protel2: val.netlist?.protel2 || '',
  };
}

async function reverifySchematic({ driver, sessionId, schUuid, pageUuid, log }) {
  if (log) log('[sch] 重开工程复读网表与 DRC...');
  const res = await driver.invoke(sessionId, {
    code: SCH_REVERIFY_SCRIPT,
    args: { schUuid, pageUuid },
    timeoutMs: 120_000,
  });
  const val = res.value || {};
  const drcSummary = summarizeSchDrc(val.drc);
  return {
    schematicCount: val.schematicCount,
    realSchUuid: val.realSchUuid,
    realPageUuid: val.realPageUuid,
    drc: drcSummary,
    protel2: val.netlist?.protel2 || '',
  };
}

module.exports = {
  createProjectOnly,
  compileSchematic,
  reverifySchematic,
  summarizeSchDrc,
  DEFAULT_A4_SHEET,
  STUB_LENGTHS,
  planSchematicLayout,
  resolveGroupTitle,
  resolveComponentDesc,
  getGroupOrderPriority,
  getNetLabelOrientation,
  planComponentPinStubs,
  detectBBoxOverlaps,
  computeRelayoutAdjustments,
};
