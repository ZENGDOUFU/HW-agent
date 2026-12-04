'use strict';

/**
 * 识别需要贴板边放置的器件（USB-C、电池座、拨动开关等）
 * 返回目标贴边方向：'left' | 'right' | 'top' | 'bottom' | null
 */
function classifyEdgeComponent(item) {
  const ref = String(item.designator || item.ref || '').toUpperCase();
  const group = String(item.group || '').toLowerCase();
  const value = String(item.value || '').toUpperCase();
  const lcsc = String(item.lcsc || '').toUpperCase();

  if (
    group.includes('usb') ||
    value.includes('TYPE-C') ||
    value.includes('USB') ||
    lcsc === 'C456012' ||
    lcsc === 'C165948'
  ) {
    return 'left';
  }
  if (
    group.includes('bat') ||
    value.includes('PH2.0') ||
    value.includes('BAT') ||
    lcsc === 'C131337'
  ) {
    return 'bottom';
  }
  if (
    group === 'sw' ||
    group.includes('switch') ||
    /^SW\d+/.test(ref) ||
    lcsc === 'C128955'
  ) {
    return 'top';
  }
  if (/^J\d+/.test(ref)) {
    return 'left';
  }
  return null;
}

/**
 * 基于真实 bbox 的 2D MaxRects + 分组聚类 + 板边贴边装箱布局算法（纯函数）
 *
 * @param {Array} compList 器件列表（含 designator, group, widthMil, heightMil, cxOffset, cyOffset, value?, lcsc?）
 * @param {{ bx0: number, by0: number, bx1: number, by1: number }} bounds 板框坐标（mil）
 * @param {{ margin: number, gapX: number, gapY: number, edgeMargin?: number }} opts 间距参数（mil）
 */
function planPcbLayout(compList, bounds, opts) {
  const { bx0, by0, bx1, by1 } = bounds;
  const margin = opts.margin;
  const edgeMargin = opts.edgeMargin ?? Math.min(margin, 50);
  const gapX = opts.gapX;
  const gapY = opts.gapY;

  const usableLeft = bx0 + edgeMargin;
  const usableTop = by0 + edgeMargin;
  const usableRight = bx1 - edgeMargin;
  const usableBottom = by1 - edgeMargin;
  const usableW = usableRight - usableLeft;
  const usableH = usableBottom - usableTop;

  if (usableW <= 0 || usableH <= 0) {
    return { overflow: true, placements: [], unplaced: compList.slice() };
  }

  // 最大空闲矩形列表
  let freeRects = [{ x: usableLeft, y: usableTop, w: usableW, h: usableH }];
  const placements = [];
  const placedBoxes = [];
  const groupCentroids = new Map();

  function rectsIntersect(a, b) {
    return a.x < b.x + b.w - 0.01 && a.x + a.w > b.x + 0.01 && a.y < b.y + b.h - 0.01 && a.y + a.h > b.y + 0.01;
  }

  function isContainedIn(a, b) {
    return a.x >= b.x - 0.01 && a.y >= b.y - 0.01 && a.x + a.w <= b.x + b.w + 0.01 && a.y + a.h <= b.y + b.h + 0.01;
  }

  function splitFreeRects(usedRect) {
    const next = [];
    for (const fr of freeRects) {
      if (!rectsIntersect(fr, usedRect)) {
        next.push(fr);
        continue;
      }
      // 左侧剩余
      if (usedRect.x > fr.x + 0.01) {
        next.push({ x: fr.x, y: fr.y, w: usedRect.x - fr.x, h: fr.h });
      }
      // 右侧剩余
      const usedRight = usedRect.x + usedRect.w;
      const frRight = fr.x + fr.w;
      if (usedRight < frRight - 0.01) {
        next.push({ x: usedRight, y: fr.y, w: frRight - usedRight, h: fr.h });
      }
      // 上侧剩余
      if (usedRect.y > fr.y + 0.01) {
        next.push({ x: fr.x, y: fr.y, w: fr.w, h: usedRect.y - fr.y });
      }
      // 下侧剩余
      const usedBottom = usedRect.y + usedRect.h;
      const frBottom = fr.y + fr.h;
      if (usedBottom < frBottom - 0.01) {
        next.push({ x: fr.x, y: usedBottom, w: fr.w, h: frBottom - usedBottom });
      }
    }
    // 剔除被其他空闲矩形完全包含的冗余矩形，以及过小碎片
    const pruned = [];
    for (let i = 0; i < next.length; i++) {
      const a = next[i];
      if (a.w < 10 || a.h < 10) continue;
      let redundant = false;
      for (let j = 0; j < next.length; j++) {
        if (i === j) continue;
        if (isContainedIn(a, next[j])) {
          redundant = true;
          break;
        }
      }
      if (!redundant) pruned.push(a);
    }
    freeRects = pruned;
  }

  function commitPlacement(item, left, top, edge) {
    const w = item.widthMil;
    const h = item.heightMil;
    const right = left + w;
    const bottom = top + h;
    const targetCenterX = left + w / 2;
    const targetCenterY = top + h / 2;
    const nx = Math.round(targetCenterX - (item.cxOffset || 0));
    const ny = Math.round(targetCenterY - (item.cyOffset || 0));

    placements.push({
      item,
      nx,
      ny,
      left,
      top,
      right,
      bottom,
      edge: edge || null,
    });
    placedBoxes.push({ left, top, right, bottom, group: item.group });

    // 更新同组质心，便于后续同组器件就近聚集
    const cur = groupCentroids.get(item.group) || { sumX: 0, sumY: 0, count: 0 };
    cur.sumX += targetCenterX;
    cur.sumY += targetCenterY;
    cur.count += 1;
    groupCentroids.set(item.group, cur);

    // 占用区域：器件本身 + 四周半间距（保证任意两器件之间至少保留 gapX / gapY）
    const padL = edge === 'left' ? 0 : gapX / 2;
    const padR = edge === 'right' ? 0 : gapX / 2;
    const padT = edge === 'top' ? 0 : gapY / 2;
    const padB = edge === 'bottom' ? 0 : gapY / 2;
    const occX = Math.max(usableLeft, left - padL);
    const occY = Math.max(usableTop, top - padT);
    const occRight = Math.min(usableRight, right + padR);
    const occBottom = Math.min(usableBottom, bottom + padB);
    splitFreeRects({ x: occX, y: occY, w: occRight - occX, h: occBottom - occY });
  }

  // 1. 分离板边器件与内部器件
  const edgeItems = [];
  const innerItems = [];
  for (const item of compList) {
    const edge = classifyEdgeComponent(item);
    if (edge) {
      edgeItems.push({ item, edge });
    } else {
      innerItems.push(item);
    }
  }

  // 板边器件按面积降序优先落位
  edgeItems.sort((a, b) => b.item.widthMil * b.item.heightMil - a.item.widthMil * a.item.heightMil);
  const unplaced = [];

  for (const { item, edge } of edgeItems) {
    const w = item.widthMil;
    const h = item.heightMil;
    let best = null;
    let bestScore = Infinity;

    for (const fr of freeRects) {
      if (fr.w + 0.01 < w || fr.h + 0.01 < h) continue;
      let candX = fr.x;
      let candY = fr.y;
      let score = 0;
      if (edge === 'left') {
        candX = fr.x;
        candY = fr.y;
        score = (candX - usableLeft) * 10 + (candY - usableTop);
      } else if (edge === 'right') {
        candX = fr.x + fr.w - w;
        candY = fr.y;
        score = (usableRight - (candX + w)) * 10 + (candY - usableTop);
      } else if (edge === 'bottom') {
        candX = fr.x;
        candY = fr.y + fr.h - h;
        score = (usableBottom - (candY + h)) * 10 + (candX - usableLeft);
      } else if (edge === 'top') {
        candX = fr.x;
        candY = fr.y;
        score = (candY - usableTop) * 10 + (candX - usableLeft);
      }
      if (score < bestScore) {
        bestScore = score;
        best = { x: candX, y: candY };
      }
    }

    if (!best) {
      unplaced.push(item);
      continue;
    }
    commitPlacement(item, best.x, best.y, edge);
  }

  // 2. 内部器件按 group 分块，块内按高度降序（同高按宽度降序）
  const groups = new Map();
  for (const item of innerItems) {
    const g = item.group || 'default';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(item);
  }
  for (const [, items] of groups.entries()) {
    items.sort((a, b) => b.heightMil - a.heightMil || b.widthMil - a.widthMil);
  }

  // 每个内部器件在 MaxRects 中优先靠近同组质心，否则选 Top-Left 紧凑位置
  const innerInset = Math.max(0, margin - edgeMargin);
  for (const [groupName, items] of groups.entries()) {
    for (const item of items) {
      const w = item.widthMil;
      const h = item.heightMil;
      const needW = w + gapX;
      const needH = h + gapY;
      const centroid = groupCentroids.get(groupName);

      let best = null;
      let bestScore = Infinity;

      for (const fr of freeRects) {
        // 尽量留出四周 gapX/2, gapY/2；若空闲矩形刚好贴边，则允许贴合
        const minX = Math.max(fr.x + gapX / 2, usableLeft + innerInset);
        const maxX = Math.min(fr.x + fr.w - w - gapX / 2, usableRight - innerInset - w);
        const minY = Math.max(fr.y + gapY / 2, usableTop + innerInset);
        const maxY = Math.min(fr.y + fr.h - h - gapY / 2, usableBottom - innerInset - h);

        let candX;
        let candY;
        if (minX <= maxX + 0.01 && minY <= maxY + 0.01) {
          if (centroid) {
            const targetX = centroid.sumX / centroid.count - w / 2;
            const targetY = centroid.sumY / centroid.count - h / 2;
            candX = Math.max(minX, Math.min(maxX, targetX));
            candY = Math.max(minY, Math.min(maxY, targetY));
          } else {
            candX = minX;
            candY = minY;
          }
        } else if (fr.w + 0.01 >= w && fr.h + 0.01 >= h) {
          // 紧凑兜底：空闲矩形已扣除前序器件半间距，直接贴 fr 左上角放置
          candX = fr.x;
          candY = fr.y;
        } else {
          continue;
        }

        // 严格防碰撞二次校验（避免极端浮点边界重叠）
        let collides = false;
        for (const pb of placedBoxes) {
          if (
            candX < pb.right + gapX * 0.45 &&
            candX + w > pb.left - gapX * 0.45 &&
            candY < pb.bottom + gapY * 0.45 &&
            candY + h > pb.top - gapY * 0.45
          ) {
            collides = true;
            break;
          }
        }
        if (collides) continue;

        let score;
        if (centroid) {
          const cx = candX + w / 2;
          const cy = candY + h / 2;
          const dx = cx - centroid.sumX / centroid.count;
          const dy = cy - centroid.sumY / centroid.count;
          score = Math.hypot(dx, dy) + (fr.w >= needW && fr.h >= needH ? 0 : 200);
        } else {
          const shortSideFit = Math.min(Math.abs(fr.w - w), Math.abs(fr.h - h));
          score = (candY - usableTop) * 2 + (candX - usableLeft) + shortSideFit * 0.2;
        }

        if (score < bestScore) {
          bestScore = score;
          best = { x: candX, y: candY };
        }
      }

      if (!best) {
        unplaced.push(item);
        continue;
      }
      commitPlacement(item, best.x, best.y, null);
    }
  }

  const outOfBounds = placements.some(
    (p) =>
      p.left < usableLeft - 1 ||
      p.top < usableTop - 1 ||
      p.right > usableRight + 1 ||
      p.bottom > usableBottom + 1
  );

  return {
    overflow: unplaced.length > 0 || outOfBounds,
    placements,
    unplaced,
  };
}

/**
 * 多档间距尝试布局；若仍溢出，用真实装箱算法二分估算最小可行板框尺寸
 */
function layoutWithTiers(compList, boardMm, bounds) {
  const tiers = [
    { name: 'relaxed', margin: 100, edgeMargin: 60, gapX: 140, gapY: 140 },
    { name: 'standard', margin: 80, edgeMargin: 50, gapX: 100, gapY: 100 },
    { name: 'compact', margin: 60, edgeMargin: 45, gapX: 70, gapY: 70 },
    { name: 'tight', margin: 50, edgeMargin: 40, gapX: 50, gapY: 50 },
  ];

  let layoutPlan = null;
  let usedTier = tiers[0];
  for (const tier of tiers) {
    usedTier = tier;
    layoutPlan = planPcbLayout(compList, bounds, tier);
    if (!layoutPlan.overflow) {
      return { ...layoutPlan, tier: tier.name };
    }
  }

  // 全部档位均溢出：按当前宽高比二分搜索真实可放下的最小尺寸
  const MIL_PER_MM = 39.3701;
  const aspect = boardMm && boardMm.widthMm > 0 && boardMm.heightMm > 0 ? boardMm.widthMm / boardMm.heightMm : 1.25;
  const tightTier = tiers[tiers.length - 1];

  let lo = Math.max(boardMm?.widthMm || 10, 5);
  let hi = lo;
  // 先指数放大找到可行上界
  for (let i = 0; i < 12; i++) {
    hi = Math.ceil(hi * 1.5);
    const testW = Math.round(hi * MIL_PER_MM);
    const testH = Math.round((hi / aspect) * MIL_PER_MM);
    const res = planPcbLayout(compList, { bx0: 1000, by0: 1000, bx1: 1000 + testW, by1: 1000 + testH }, tightTier);
    if (!res.overflow) break;
  }
  // 二分收紧到 1mm 精度
  for (let i = 0; i < 10; i++) {
    const mid = Math.ceil((lo + hi) / 2);
    if (mid >= hi) break;
    const testW = Math.round(mid * MIL_PER_MM);
    const testH = Math.round((mid / aspect) * MIL_PER_MM);
    const res = planPcbLayout(compList, { bx0: 1000, by0: 1000, bx1: 1000 + testW, by1: 1000 + testH }, tightTier);
    if (!res.overflow) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  const requiredWidthMm = Math.max(1, Math.ceil(hi));
  const requiredHeightMm = Math.max(1, Math.ceil(hi / aspect));
  const requiredAreaMm2 = requiredWidthMm * requiredHeightMm;

  return {
    overflow: true,
    tier: usedTier.name,
    placements: [],
    unplaced: layoutPlan ? layoutPlan.unplaced : compList,
    requiredWidthMm,
    requiredHeightMm,
    requiredAreaMm2,
  };
}

const PCB_COMPILE_SCRIPT = `
const args = __CLI__.args || {};
const { ir, schUuid, pcbUuid, autoRouteTimeoutMs } = args;

${classifyEdgeComponent.toString()}
${planPcbLayout.toString()}
${layoutWithTiers.toString()}

const report = {
  boardMm: ir.board,
};

// 等待工程加载完成
let curProj = null;
for (let i = 0; i < 40; i++) {
  try {
    curProj = await eda.dmt_Project.getCurrentProjectInfo();
    if (curProj && curProj.uuid) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}
await eda.dmt_Project.waitForReady();

const schematics = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
const pcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
const boards = (await eda.dmt_Board.getAllBoardsInfo()) || [];
if (schematics.length !== 1 || pcbs.length !== 1 || boards.length !== 1) {
  throw new Error(
    'PCB 编译前工程结构断言失败: ' +
      JSON.stringify({
        schematicCount: schematics.length,
        pcbCount: pcbs.length,
        boardCount: boards.length,
      })
  );
}
const board0 = boards[0];
const realSchUuid = board0?.schematic?.uuid;
const realPcbUuid = board0?.pcb?.uuid;
if (!realSchUuid || !realPcbUuid || (schUuid && realSchUuid !== schUuid) || (pcbUuid && realPcbUuid !== pcbUuid)) {
  throw new Error(
    'PCB 编译前 Board 绑定关系断言失败: ' +
      JSON.stringify({
        expectedSchUuid: schUuid,
        realSchUuid,
        expectedPcbUuid: pcbUuid,
        realPcbUuid,
      })
  );
}

// 1. 打开 PCB 文档
let pcbTab = await eda.dmt_EditorControl.openDocument(realPcbUuid);
if (!pcbTab) {
  const tabs = await eda.dmt_EditorControl.getOpenedTabsInfo();
  const hit = (tabs || []).find((t) => t.documentUuid === realPcbUuid || t.uuid === realPcbUuid);
  pcbTab = hit && (hit.tabId || hit.id);
}
if (!pcbTab) {
  throw new Error('打开 PCB 文档失败: realPcbUuid=' + realPcbUuid);
}
await eda.dmt_EditorControl.waitForDocumentReady(pcbTab);

// 2. 绘制板框（1mm = 39.3701 mil）
const widthMil = Math.round(ir.board.widthMm * 39.3701);
const heightMil = Math.round(ir.board.heightMm * 39.3701);
const bx0 = 1000;
const by0 = 1000;
const bx1 = bx0 + widthMil;
const by1 = by0 + heightMil;

const poly = eda.pcb_MathPolygon.createPolygon([bx0, by0, 'L', bx1, by0, bx1, by1, bx0, by1, bx0, by0]);
const outline = await eda.pcb_PrimitivePolyline.create('', EPCB_LayerId.BOARD_OUTLINE, poly, 10, false);
if (!outline) {
  throw new Error('绘制板框失败');
}
report.boardOutline = {
  ok: true,
  widthMil,
  heightMil,
  boundsMil: { bx0, by0, bx1, by1 },
  outlineId: typeof outline.getState_PrimitiveId === 'function' ? outline.getState_PrimitiveId() : null,
};

// 3. 从原理图导入器件与网络
const imported = await eda.pcb_Document.importChanges(realSchUuid, true);
report.importChanges = { ok: Boolean(imported), imported };
if (!imported) {
  throw new Error('pcb_Document.importChanges 返回 false');
}

// 4. 读取所有器件及真实封装 bbox
const comps = await eda.pcb_PrimitiveComponent.getAll();
const irCompByRef = {};
for (const c of ir.components) {
  irCompByRef[c.ref] = c;
}

const compList = [];
for (const c of comps || []) {
  const id = c.getState_PrimitiveId();
  const designator = c.getState_Designator();
  const x = c.getState_X();
  const y = c.getState_Y();
  const bbox = await eda.pcb_Primitive.getPrimitivesBBox([id]);
  const w = bbox ? Math.max(60, +(bbox.maxX - bbox.minX).toFixed(2)) : 120;
  const h = bbox ? Math.max(60, +(bbox.maxY - bbox.minY).toFixed(2)) : 80;
  const cxOffset = bbox ? (bbox.minX + bbox.maxX) / 2 - x : 0;
  const cyOffset = bbox ? (bbox.minY + bbox.maxY) / 2 - y : 0;
  const meta = irCompByRef[designator] || {};
  compList.push({
    id,
    designator,
    group: meta.group || 'default',
    value: meta.value || '',
    lcsc: meta.lcsc || '',
    origX: x,
    origY: y,
    widthMil: w,
    heightMil: h,
    cxOffset,
    cyOffset,
  });
}
report.componentCount = compList.length;

// 4.1 强制核对 PCB 器件数与位号集合 == IR 器件集合，不等直接失败
const expectedRefs = ir.components.map((c) => c.ref);
const actualRefs = compList.map((c) => c.designator);
const expectedSet = new Set(expectedRefs);
const actualSet = new Set(actualRefs);
const missingRefs = expectedRefs.filter((r) => !actualSet.has(r));
const extraRefs = actualRefs.filter((r) => !expectedSet.has(r));
const importVerified =
  compList.length === ir.components.length && missingRefs.length === 0 && extraRefs.length === 0;
report.importVerified = {
  ok: importVerified,
  expectedCount: ir.components.length,
  actualCount: compList.length,
  missingRefs,
  extraRefs,
};
if (!importVerified) {
  throw new Error(
    'importChanges 后 PCB 器件核对失败: expected=' +
      ir.components.length +
      ', actual=' +
      compList.length +
      ', missing=' +
      JSON.stringify(missingRefs) +
      ', extra=' +
      JSON.stringify(extraRefs)
  );
}

// 5. 按真实 bbox 的 2D MaxRects + 分组聚类 + 板边贴边装箱布局（多档间距自适应）
const layoutPlan = layoutWithTiers(compList, ir.board, { bx0, by0, bx1, by1 });

// 多档缩间距仍放不下时，直接在布局步返回 overflow，跳过自动布线与 DRC
if (layoutPlan.overflow) {
  report.layout = {
    overflow: true,
    tier: layoutPlan.tier,
    placedCount: 0,
    unplacedRefs: (layoutPlan.unplaced || []).map((u) => u.designator),
    requiredWidthMm: layoutPlan.requiredWidthMm,
    requiredHeightMm: layoutPlan.requiredHeightMm,
    requiredAreaMm2: layoutPlan.requiredAreaMm2,
    items: [],
  };
  report.autoRouting = null;
  report.pcbDrc = null;
  return report;
}

const placedAfter = [];
for (const p of layoutPlan.placements) {
  await eda.pcb_PrimitiveComponent.modify(p.item.id, { x: p.nx, y: p.ny, rotation: 0 });
  const bboxAfter = await eda.pcb_Primitive.getPrimitivesBBox([p.item.id]);
  placedAfter.push({
    designator: p.item.designator,
    group: p.item.group,
    edge: p.edge || null,
    x: p.nx,
    y: p.ny,
    widthMil: p.item.widthMil,
    heightMil: p.item.heightMil,
    bboxAfter,
  });
}
report.layout = {
  overflow: layoutPlan.overflow,
  tier: layoutPlan.tier,
  placedCount: placedAfter.length,
  items: placedAfter,
};

await eda.pcb_Document.save();

// 6 & 7. 自动布线 + PCB DRC（优先 ULTRA_FAST；若未布通或 DRC 有违规，自动升级更高档位重试一次）
const routeStart = Date.now();
const routeResult = { attempts: [] };
const maxPollSec = Math.max(60, Math.floor((autoRouteTimeoutMs || 300000) / 1000));
const optCandidates = [{ name: 'ULTRA_FAST', value: EPCB_AutoRoutingOptimization.ULTRA_FAST }];
if (EPCB_AutoRoutingOptimization && EPCB_AutoRoutingOptimization.NORMAL !== undefined) {
  optCandidates.push({ name: 'NORMAL', value: EPCB_AutoRoutingOptimization.NORMAL });
} else if (EPCB_AutoRoutingOptimization && EPCB_AutoRoutingOptimization.FAST !== undefined) {
  optCandidates.push({ name: 'FAST', value: EPCB_AutoRoutingOptimization.FAST });
}

let finalDrc = null;
for (const cand of optCandidates) {
  const attemptStart = Date.now();
  const attempt = { optimization: cand.name };
  try {
    const job = await eda.pcb_Document.startAutoRouting({
      optimization: cand.value,
      existingPrimitiveMode: EPCB_AutoRoutingExistingPrimitiveMode.REMOVE,
      engineConfig: {
        layers: [
          { id: 1, dir: 'V' },
          { id: 2, dir: 'H' },
        ],
      },
    });
    attempt.jobId = job && job.jobId;
    let finalStatus = null;
    for (let i = 0; i < maxPollSec; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const st = await eda.pcb_Document.getAutoJobStatus(job.jobId);
      finalStatus = st;
      const state = String(st?.status || st?.state || '').toLowerCase();
      if (['completed', 'done', 'succeeded', 'failed', 'error', 'cancelled', 'canceled'].includes(state)) {
        break;
      }
    }
    attempt.status = finalStatus;
    attempt.durationMs = Date.now() - attemptStart;
    const finalState = String(finalStatus?.state || finalStatus?.status || '').toLowerCase();
    const unroutedRaw =
      finalStatus?.unroutedNetCount ??
      finalStatus?.unroutedCount ??
      finalStatus?.unroutedNets ??
      finalStatus?.unrouted;
    const unroutedCount = typeof unroutedRaw === 'number' ? unroutedRaw : null;
    attempt.state = finalState;
    attempt.partial = Boolean(finalStatus?.partial);
    attempt.unroutedCount = unroutedCount;
    attempt.ok =
      finalState === 'completed' &&
      finalStatus?.partial === false &&
      (unroutedCount === null || unroutedCount === 0);
  } catch (err) {
    attempt.ok = false;
    attempt.error = err && err.message ? err.message : String(err);
    attempt.durationMs = Date.now() - attemptStart;
  }

  let drcRes = null;
  if (attempt.ok) {
    await eda.pcb_Document.save();
    const drcVerbose = await eda.pcb_Drc.check(true, false, true);
    const drcBool = await eda.pcb_Drc.check(true, false, false);
    drcRes = {
      executed: true,
      boolPassed: Boolean(drcBool),
      violationCount: Array.isArray(drcVerbose) ? drcVerbose.length : -1,
      violations: Array.isArray(drcVerbose) ? drcVerbose : [],
    };
    attempt.drcViolationCount = drcRes.violationCount;
  }

  routeResult.attempts.push(attempt);
  Object.assign(routeResult, {
    optimization: attempt.optimization,
    jobId: attempt.jobId,
    status: attempt.status,
    state: attempt.state,
    partial: attempt.partial,
    unroutedCount: attempt.unroutedCount,
    ok: attempt.ok,
    error: attempt.error,
    durationMs: Date.now() - routeStart,
  });
  finalDrc = drcRes;

  if (attempt.ok && drcRes && drcRes.boolPassed && drcRes.violationCount === 0) {
    break;
  }
}
report.autoRouting = routeResult;
report.pcbDrc = finalDrc;
await eda.pcb_Document.save();

return report;
`;

/**
 * 生成布局溢出错误信息
 */
function formatLayoutOverflowError({ board, componentCount, requiredWidthMm, requiredHeightMm, requiredAreaMm2 }) {
  const w = board?.widthMm ?? '?';
  const h = board?.heightMm ?? '?';
  const n = componentCount ?? 0;
  const area = typeof requiredAreaMm2 === 'number' && Number.isFinite(requiredAreaMm2) ? Math.ceil(requiredAreaMm2) : '?';
  if (
    typeof requiredWidthMm === 'number' &&
    Number.isFinite(requiredWidthMm) &&
    typeof requiredHeightMm === 'number' &&
    Number.isFinite(requiredHeightMm)
  ) {
    return `板框 ${w}×${h} mm 放不下 ${n} 个器件，至少需要约 ${Math.ceil(requiredWidthMm)}×${Math.ceil(requiredHeightMm)} mm（约 ${area}mm²）`;
  }
  return `板框 ${w}×${h} mm 放不下 ${n} 个器件，至少需要约 ${area}mm²`;
}

/**
 * 执行 PCB 编译：板框 → importChanges → 防碰撞装箱排布 → 自动布线 → PCB DRC
 */
async function compilePcb({ driver, sessionId, ir, projectMeta, autoRouteTimeoutMs = 300_000, log }) {
  if (log) log(`[pcb] 开始 PCB 编译: ${ir.board.widthMm}x${ir.board.heightMm}mm`);
  const res = await driver.invoke(sessionId, {
    code: PCB_COMPILE_SCRIPT,
    args: {
      ir,
      schUuid: projectMeta.schUuid,
      pcbUuid: projectMeta.pcbUuid,
      autoRouteTimeoutMs,
    },
    timeoutMs: Math.max(900_000, autoRouteTimeoutMs + 120_000),
  });

  const val = res.value || {};
  const expectedCount = Array.isArray(ir?.components) ? ir.components.length : 0;

  // 布局多档缩间距仍放不下时，直接在此报错，避免白跑自动布线
  if (val.layout?.overflow) {
    const errMsg = formatLayoutOverflowError({
      board: ir?.board,
      componentCount: val.componentCount || expectedCount,
      requiredWidthMm: val.layout.requiredWidthMm,
      requiredHeightMm: val.layout.requiredHeightMm,
      requiredAreaMm2: val.layout.requiredAreaMm2,
    });
    if (log) log(`[pcb] 布局溢出，跳过自动布线与 DRC: ${errMsg}`);
    throw new Error(errMsg);
  }
  const importOk = Boolean(
    val.importVerified?.ok &&
      val.componentCount === expectedCount &&
      expectedCount > 0
  );
  const autoRouteState = String(val.autoRouting?.state || val.autoRouting?.status?.state || '').toLowerCase();
  const autoRoutePartial = val.autoRouting?.partial ?? val.autoRouting?.status?.partial;
  const unroutedCount = val.autoRouting?.unroutedCount ?? null;
  const autoRouteOk = Boolean(
    val.autoRouting?.ok &&
      autoRouteState === 'completed' &&
      autoRoutePartial === false &&
      (unroutedCount === null || unroutedCount === 0)
  );
  const drcPassed = Boolean(
    importOk &&
      autoRouteOk &&
      val.pcbDrc?.executed &&
      val.pcbDrc?.boolPassed === true &&
      val.pcbDrc?.violationCount === 0
  );
  if (log) {
    log(
      `[pcb] PCB 完成: components=${val.componentCount}/${expectedCount}, placed=${val.layout?.placedCount}, autoRouteOk=${autoRouteOk}, drcPassed=${drcPassed}, violations=${val.pcbDrc?.violationCount ?? '未执行'}`
    );
  }

  return {
    ...val,
    importOk,
    autoRouteOk,
    drcPassed,
  };
}

module.exports = {
  compilePcb,
  formatLayoutOverflowError,
  classifyEdgeComponent,
  planPcbLayout,
  layoutWithTiers,
};
