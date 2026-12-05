'use strict';

const { normalizeProcess, getTraceTierRules } = require('./process');

/**
 * IPC-2221 外层走线载流近似公式（温升默认 10°C）
 * I = 0.048 * (dT ^ 0.44) * (A ^ 0.725)，其中 A 单位为 mil²
 * 1 oz 铜厚约 1.378 mil（35μm），1 mm = 39.3701 mil
 */
function calcIpc2221OuterCurrentA(widthMm, copperOz = 1, tempRiseC = 10) {
  const wMm = Number(widthMm);
  const oz = Number(copperOz) || 1;
  const dt = Number(tempRiseC) || 10;
  if (!Number.isFinite(wMm) || wMm <= 0) return 0;
  const widthMil = wMm * 39.3701;
  const thicknessMil = oz * 1.378;
  const areaMil2 = widthMil * thicknessMil;
  const amps = 0.048 * Math.pow(dt, 0.44) * Math.pow(areaMil2, 0.725);
  return +amps.toFixed(3);
}

/**
 * 工艺匹配（DFM）验收判定（纯函数）
 * 将回读到的实际最小线宽/线距/过孔孔径与工艺档案目标值比较；
 * 拿不到的指标标“未获取”，不编造。
 */
function evaluateDfmCheck({ metrics, process: inputProcess } = {}) {
  const { process } = normalizeProcess(inputProcess);
  const targets = getTraceTierRules(process.traceTier);
  const m = metrics || {};
  const issues = [];
  const EPS = 0.005; // 5μm 浮点容差

  const checkMin = (label, actual, target) => {
    if (typeof actual !== 'number' || !Number.isFinite(actual)) {
      return `${label}=未获取`;
    }
    if (actual + EPS < target) {
      issues.push(`${label} ${actual.toFixed(3)}mm < 工艺下限 ${target}mm`);
    }
    return `${label}=${actual.toFixed(3)}mm(≥${target}mm)`;
  };

  const clearanceLabel = m.minClearanceApprox ? '最小线距(近似)' : '最小线距';
  const parts = [
    checkMin('最小线宽', m.minTraceWidthMm, targets.minTraceWidthMm),
    checkMin(clearanceLabel, m.minClearanceMm, targets.minClearanceMm),
    checkMin('最小过孔孔径', m.minViaHoleMm, targets.minViaHoleMm),
    checkMin('最小过孔外径', m.minViaDiameterMm, targets.minViaDiameterMm),
  ];

  const hasAnyMetric =
    typeof m.minTraceWidthMm === 'number' ||
    typeof m.minClearanceMm === 'number' ||
    typeof m.minViaHoleMm === 'number';

  if (!hasAnyMetric) {
    return {
      status: 'skipped',
      passed: true,
      issues: [],
      metrics: m,
      targets,
      summary: `未获取到 PCB 走线/过孔几何数据（${parts.join('，')}）`,
    };
  }

  return {
    status: issues.length === 0 ? 'passed' : 'failed',
    passed: issues.length === 0,
    issues,
    metrics: m,
    targets,
    summary: issues.length === 0 ? parts.join('，') : `${issues.join('；')}（${parts.join('，')}）`,
  };
}

/**
 * 电源网络走线载流检查（纯函数，IPC-2221 外层近似公式，ΔT=10°C）
 */
function evaluateCurrentCapacity({ netMinWidthMm, powerNetCurrentsMa, copperOz = 1 } = {}) {
  const currents = powerNetCurrentsMa && typeof powerNetCurrentsMa === 'object' ? powerNetCurrentsMa : {};
  const netNames = Object.keys(currents).filter((k) => Number(currents[k]) > 0);
  if (netNames.length === 0) {
    return {
      status: 'skipped',
      passed: true,
      copperOz,
      items: [],
      issues: [],
      summary: '未提供电源网络电流估计值，跳过载流核算',
    };
  }

  const widths = netMinWidthMm && typeof netMinWidthMm === 'object' ? netMinWidthMm : {};
  const items = [];
  const issues = [];

  for (const net of netNames) {
    const reqMa = Math.round(Number(currents[net]));
    const minW = widths[net];
    if (typeof minW !== 'number' || !Number.isFinite(minW) || minW <= 0) {
      items.push({
        net,
        requiredMa: reqMa,
        minWidthMm: null,
        maxCurrentMa: null,
        status: 'skipped',
        note: '未检测到该网络独立走线（可能由铺铜直连或未布线）',
      });
      continue;
    }
    const maxMa = Math.round(calcIpc2221OuterCurrentA(minW, copperOz, 10) * 1000);
    const ok = maxMa >= reqMa;
    if (!ok) {
      issues.push(`${net} 最窄走线 ${minW.toFixed(3)}mm（${copperOz}oz 载流约 ${maxMa}mA < 需求 ${reqMa}mA）`);
    }
    items.push({
      net,
      requiredMa: reqMa,
      minWidthMm: +minW.toFixed(3),
      maxCurrentMa: maxMa,
      status: ok ? 'passed' : 'failed',
    });
  }

  const checkedCount = items.filter((i) => i.status !== 'skipped').length;
  if (checkedCount === 0) {
    return {
      status: 'skipped',
      passed: true,
      copperOz,
      items,
      issues: [],
      summary: `共 ${netNames.length} 条电源网络，均未检测到独立走线（可能由铺铜直连），跳过载流核算`,
    };
  }

  const detail = items
    .map((i) =>
      i.status === 'skipped'
        ? `${i.net}: 跳过(${i.note})`
        : `${i.net}: 宽${i.minWidthMm}mm≈${i.maxCurrentMa}mA/需${i.requiredMa}mA(${i.status === 'passed' ? '通过' : '不足'})`
    )
    .join('；');

  return {
    status: issues.length === 0 ? 'passed' : 'failed',
    passed: issues.length === 0,
    copperOz,
    items,
    issues,
    summary: `IPC-2221(${copperOz}oz, ΔT=10℃)：${detail}`,
  };
}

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

/**
 * 从 IR 中识别真实的地网络名（兼容 expandPlan 后可能不叫 GND 的情况）
 * 优先精确匹配 GND，其次匹配含 ground 标记或常见地网络命名（AGND/DGND/PGND/VSS/*_GND/GND_*）
 */
function resolveGndNetName(ir) {
  const nets = Array.isArray(ir?.nets) ? ir.nets : [];
  if (nets.length === 0) return null;

  const exact = nets.find((n) => String(n?.name || '').trim().toUpperCase() === 'GND');
  if (exact) return String(exact.name).trim();

  const byRole = nets.find((n) => {
    const role = String(n?.role || n?.type || '').toLowerCase();
    return n?.isGround === true || role === 'ground' || role === 'gnd';
  });
  if (byRole && byRole.name) return String(byRole.name).trim();

  const byPattern = nets.find((n) => {
    const upper = String(n?.name || '').trim().toUpperCase();
    return (
      upper === 'VSS' ||
      /^(A|D|P|S)?GND$/.test(upper) ||
      /^GND[_-]/.test(upper) ||
      /[_-]GND$/.test(upper)
    );
  });
  if (byPattern && byPattern.name) return String(byPattern.name).trim();

  return null;
}

/**
 * 将 complexPolygon 单条轮廓路径离散化为点集（坐标单位为 path 原始单位，即 mil/10）
 */
function pathToPoints(seg) {
  if (!Array.isArray(seg) || seg.length < 2) return [];
  const pts = [];
  let i = 0;
  if (typeof seg[0] === 'number' && typeof seg[1] === 'number') {
    pts.push([seg[0], seg[1]]);
    i = 2;
  }
  while (i < seg.length) {
    const token = seg[i];
    if (token === 'L') {
      i += 1;
      while (i + 1 < seg.length && typeof seg[i] === 'number' && typeof seg[i + 1] === 'number') {
        pts.push([seg[i], seg[i + 1]]);
        i += 2;
      }
    } else if (token === 'ARC') {
      const endX = seg[i + 2];
      const endY = seg[i + 3];
      if (typeof endX === 'number' && typeof endY === 'number') {
        pts.push([endX, endY]);
      }
      i += 4;
    } else if (typeof token === 'number' && typeof seg[i + 1] === 'number') {
      pts.push([token, seg[i + 1]]);
      i += 2;
    } else {
      i += 1;
    }
  }
  return pts;
}

function polygonArea(pts) {
  if (!pts || pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

function pointInRing(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * 计算 getState_PourFills() 列表的净填充铜面积（单位：mil²）
 * path.complexPolygon 坐标为 mil/10，第一条为外轮廓，后续为挖空洞
 */
function computePourFillsAreaMil2(fills) {
  let totalUnit2 = 0;
  for (const f of fills || []) {
    const cp = f?.path?.complexPolygon;
    if (!Array.isArray(cp) || cp.length === 0) continue;
    let area = polygonArea(pathToPoints(cp[0]));
    for (let k = 1; k < cp.length; k++) {
      area -= polygonArea(pathToPoints(cp[k]));
    }
    if (area > 0) totalUnit2 += area;
  }
  return totalUnit2 * 100;
}

/**
 * 判断点 (xMil, yMil) 是否落在填充铜区内（在外轮廓内且不在任何挖空洞内）
 */
function isPointInPourFills(xMil, yMil, fills) {
  const x = xMil / 10;
  const y = yMil / 10;
  for (const f of fills || []) {
    const cp = f?.path?.complexPolygon;
    if (!Array.isArray(cp) || cp.length === 0) continue;
    if (!pointInRing(x, y, pathToPoints(cp[0]))) continue;
    let inHole = false;
    for (let k = 1; k < cp.length; k++) {
      if (pointInRing(x, y, pathToPoints(cp[k]))) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

/**
 * 判断焊盘是否与填充铜区相连（兼容直连与十字热焊盘连接桥：检查中心点及 4/8 方向邻近采样点）
 */
function isPadConnectedToPourFills(pad, fills) {
  if (!pad || !Array.isArray(fills) || fills.length === 0) return false;
  const x = pad.x;
  const y = pad.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (isPointInPourFills(x, y, fills)) return true;

  const radii = [15, 25, 40, 55];
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [0.707, 0.707],
    [-0.707, 0.707],
    [0.707, -0.707],
    [-0.707, -0.707],
  ];
  for (const r of radii) {
    for (const [dx, dy] of dirs) {
      if (isPointInPourFills(x + dx * r, y + dy * r, fills)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * GND 铺铜正向证据验收判定（纯函数）
 * 必须同时满足：
 * 1. 顶、底两块 pour 的网络名均等于目标地网络名
 * 2. 顶层、底层填充铜面积均 > 板面积的 30%
 * 3. 若板上有地网络焊盘，至少 min(2, totalGndPadCount) 个 GND 焊盘与铺铜相连
 */
function evaluateGndPourAcceptance(ev) {
  if (!ev || !ev.gndNetName) {
    return { passed: false, reason: '缺少目标地网络名' };
  }
  const targetNet = String(ev.gndNetName);
  const reasons = [];

  if (String(ev.topNet || '') !== targetNet) {
    reasons.push(`顶层铺铜网络不匹配(实际=${ev.topNet || '空'}, 期望=${targetNet})`);
  }
  if (String(ev.bottomNet || '') !== targetNet) {
    reasons.push(`底层铺铜网络不匹配(实际=${ev.bottomNet || '空'}, 期望=${targetNet})`);
  }
  if (!(typeof ev.topFillsCount === 'number' && ev.topFillsCount > 0) || !(ev.topAreaRatio > 0.3)) {
    const pct = typeof ev.topAreaRatio === 'number' ? (ev.topAreaRatio * 100).toFixed(1) + '%' : '0%';
    reasons.push(`顶层填充铜面积不足(${pct} <= 30%，铜区数=${ev.topFillsCount ?? 0})`);
  }
  if (!(typeof ev.bottomFillsCount === 'number' && ev.bottomFillsCount > 0) || !(ev.bottomAreaRatio > 0.3)) {
    const pct = typeof ev.bottomAreaRatio === 'number' ? (ev.bottomAreaRatio * 100).toFixed(1) + '%' : '0%';
    reasons.push(`底层填充铜面积不足(${pct} <= 30%，铜区数=${ev.bottomFillsCount ?? 0})`);
  }
  const totalPads = typeof ev.totalGndPadCount === 'number' ? ev.totalGndPadCount : 0;
  const connectedPads = typeof ev.connectedGndPadCount === 'number' ? ev.connectedGndPadCount : 0;
  const minRequiredPads = totalPads > 0 ? Math.min(2, totalPads) : 0;
  if (totalPads > 0 && connectedPads < minRequiredPads) {
    reasons.push(`GND 焊盘与铺铜连通数不足(${connectedPads}/${totalPads} < ${minRequiredPads})`);
  }

  if (reasons.length > 0) {
    return { passed: false, reason: reasons.join('；') };
  }
  return { passed: true, reason: null };
}

/**
 * 从 IR 中识别电源/地网络与信号网络（纯函数）
 */
function identifyPowerAndSignalNets(ir) {
  const powerSet = new Set();
  const allSet = new Set();
  const powerNameRe =
    /^(vcc|vdd|vbus|vbat|vin|vsys|gnd|agnd|dgnd|pgnd|vss|3v3|3\.3v|5v|12v|1v8|2v5|v3v3|v5v|pwr|power)(\b|_|-|$)/i;

  for (const net of ir?.nets || []) {
    const name = String(net?.name || '').trim();
    if (!name) continue;
    allSet.add(name);
    const role = String(net?.role || net?.type || '').toLowerCase();
    if (
      role === 'power' ||
      role === 'ground' ||
      role === 'gnd' ||
      net?.isPower === true ||
      (typeof net?.currentMa === 'number' && net.currentMa > 0) ||
      powerNameRe.test(name)
    ) {
      powerSet.add(name);
    }
  }

  const powerNets = Array.from(powerSet);
  const allNets = Array.from(allSet);
  const signalNets = allNets.filter((n) => !powerSet.has(n));
  return { powerNets, signalNets, allNets };
}

/**
 * 点到线段的最短欧氏距离（2D）
 */
function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return Math.hypot(px - x1, py - y1);
  }
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return Math.hypot(px - projX, py - projY);
}

/**
 * 两条 2D 线段之间的最短欧氏距离
 */
function segmentToSegmentDist(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  // 先判断是否相交（跨立试验）
  const cross = (ox, oy, px, py, qx, qy) => (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const onSeg = (px, py, qx, qy, rx, ry) =>
    Math.min(px, rx) - 1e-9 <= qx &&
    qx <= Math.max(px, rx) + 1e-9 &&
    Math.min(py, ry) - 1e-9 <= qy &&
    qy <= Math.max(py, ry) + 1e-9;

  const d1 = cross(bx1, by1, bx2, by2, ax1, ay1);
  const d2 = cross(bx1, by1, bx2, by2, ax2, ay2);
  const d3 = cross(ax1, ay1, ax2, ay2, bx1, by1);
  const d4 = cross(ax1, ay1, ax2, ay2, bx2, by2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return 0;
  }
  if (Math.abs(d1) <= 1e-9 && onSeg(bx1, by1, ax1, ay1, bx2, by2)) return 0;
  if (Math.abs(d2) <= 1e-9 && onSeg(bx1, by1, ax2, ay2, bx2, by2)) return 0;
  if (Math.abs(d3) <= 1e-9 && onSeg(ax1, ay1, bx1, by1, ax2, ay2)) return 0;
  if (Math.abs(d4) <= 1e-9 && onSeg(ax1, ay1, bx2, by2, ax2, ay2)) return 0;

  return Math.min(
    pointToSegmentDist(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDist(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDist(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDist(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

/**
 * 近似计算同层不同网络走线/焊盘之间的最小电气间距（单位：mm）
 * lines: [{ layer, net, x1, y1, x2, y2, widthMil }]
 * pads:  [{ layer, net, x, y, radiusMil }]  (layer === 11 表示多层通孔焊盘)
 */
function computeApproxMinClearanceMm(lines, pads) {
  const MIL_TO_MM = 1 / 39.3701;
  const validLines = (lines || []).filter(
    (l) =>
      l &&
      typeof l.x1 === 'number' &&
      typeof l.y1 === 'number' &&
      typeof l.x2 === 'number' &&
      typeof l.y2 === 'number' &&
      typeof l.widthMil === 'number' &&
      l.widthMil > 0
  );
  const validPads = (pads || []).filter(
    (p) =>
      p &&
      typeof p.x === 'number' &&
      typeof p.y === 'number' &&
      typeof p.radiusMil === 'number' &&
      p.radiusMil >= 0
  );

  // 预计算走线 AABB（含半线宽）
  const lineBoxes = validLines.map((l) => {
    const r = l.widthMil / 2;
    return {
      ...l,
      net: String(l.net || '').trim(),
      minX: Math.min(l.x1, l.x2) - r,
      maxX: Math.max(l.x1, l.x2) + r,
      minY: Math.min(l.y1, l.y2) - r,
      maxY: Math.max(l.y1, l.y2) + r,
      r,
    };
  });

  let minGapMil = Infinity;

  // 1. 走线 - 走线（同层不同网络）
  for (let i = 0; i < lineBoxes.length; i++) {
    const a = lineBoxes[i];
    if (!a.net) continue;
    for (let j = i + 1; j < lineBoxes.length; j++) {
      const b = lineBoxes[j];
      if (a.layer !== b.layer) continue;
      if (!b.net || a.net === b.net) continue;
      // AABB 剪枝
      const dxBox = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
      const dyBox = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
      if (dxBox >= minGapMil || dyBox >= minGapMil) continue;

      const centerDist = segmentToSegmentDist(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2);
      const gap = centerDist - (a.r + b.r);
      if (gap > 0 && gap < minGapMil) {
        minGapMil = gap;
      }
    }
  }

  // 2. 走线 - 焊盘（同层或通孔多层焊盘，且不同网络）
  for (let i = 0; i < lineBoxes.length; i++) {
    const a = lineBoxes[i];
    if (!a.net) continue;
    for (let j = 0; j < validPads.length; j++) {
      const p = validPads[j];
      const pNet = String(p.net || '').trim();
      if (!pNet || a.net === pNet) continue;
      if (p.layer !== 11 && p.layer !== a.layer) continue;
      const pMinX = p.x - p.radiusMil;
      const pMaxX = p.x + p.radiusMil;
      const pMinY = p.y - p.radiusMil;
      const pMaxY = p.y + p.radiusMil;
      const dxBox = Math.max(0, a.minX - pMaxX, pMinX - a.maxX);
      const dyBox = Math.max(0, a.minY - pMaxY, pMinY - a.maxY);
      if (dxBox >= minGapMil || dyBox >= minGapMil) continue;

      const centerDist = pointToSegmentDist(p.x, p.y, a.x1, a.y1, a.x2, a.y2);
      const gap = centerDist - (a.r + p.radiusMil);
      if (gap > 0 && gap < minGapMil) {
        minGapMil = gap;
      }
    }
  }

  if (!Number.isFinite(minGapMil)) return null;
  return +(minGapMil * MIL_TO_MM).toFixed(3);
}

const PCB_COMPILE_SCRIPT = `
const args = __CLI__.args || {};
const { ir, schUuid, pcbUuid, autoRouteTimeoutMs, traceTierRules } = args;

${classifyEdgeComponent.toString()}
${planPcbLayout.toString()}
${layoutWithTiers.toString()}
${resolveGndNetName.toString()}
${identifyPowerAndSignalNets.toString()}
${pointToSegmentDist.toString()}
${segmentToSegmentDist.toString()}
${computeApproxMinClearanceMm.toString()}
${pathToPoints.toString()}
${polygonArea.toString()}
${pointInRing.toString()}
${computePourFillsAreaMil2.toString()}
${isPointInPourFills.toString()}
${isPadConnectedToPourFills.toString()}
${evaluateGndPourAcceptance.toString()}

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

// 5.5 尝试按工艺档位设置 PCB 设计规则（线宽/线距/过孔/铺铜间距）；若客户端配置结构不匹配则记录说明并交由 DFM 回读核验
const MIL_PER_MM_RULE = 39.3701;
const { powerNets, signalNets } = identifyPowerAndSignalNets(ir);
const signalMinMm = (traceTierRules && traceTierRules.minTraceWidthMm) || 0.15;
const signalTargetMm = Math.max(signalMinMm, signalMinMm >= 0.15 ? 0.2 : 0.15);
const signalMinMil = Math.ceil(signalMinMm * MIL_PER_MM_RULE);
const signalTargetMil = Math.ceil(signalTargetMm * MIL_PER_MM_RULE);
const powerTargetMm = 0.4;
const powerFallbackMm = 0.3;
const powerTargetMil = Math.ceil(powerTargetMm * MIL_PER_MM_RULE); // 16mil (~0.406mm)
const powerFallbackMil = Math.ceil(powerFallbackMm * MIL_PER_MM_RULE); // 12mil (~0.305mm)

const ruleApplied = {
  attempted: Boolean(traceTierRules),
  applied: false,
  updatedFields: [],
  readbackMinClearanceMm: null,
  powerNets,
  signalNetsCount: signalNets.length,
  targetWidthsMil: { signalMinMil, signalTargetMil, powerTargetMil, powerFallbackMil },
  note: '',
};
if (traceTierRules && typeof eda.pcb_Drc?.getCurrentRuleConfiguration === 'function') {
  try {
    const ruleCfg = await eda.pcb_Drc.getCurrentRuleConfiguration();
    const cfg = ruleCfg && ruleCfg.config;
    let modified = false;
    if (cfg && typeof cfg === 'object') {
      // 铺铜间距
      const copperForm = cfg.Plane?.['Copper Zone']?.copperRegion?.form;
      if (copperForm) {
        for (const key of ['singleLayerPadModel', 'multiLayerPadModel']) {
          const d1 = copperForm[key]?.data?.['1'];
          if (d1 && typeof traceTierRules.pourClearanceMm === 'number') {
            d1.lineClearance = traceTierRules.pourClearanceMm;
            modified = true;
            ruleApplied.updatedFields.push('pourClearanceMm');
          }
        }
      }
      // 嘉立创专业版实际走线规则路径：cfg.Physics.Track.<ruleName>.form.data.<layerId>
      const physTrack = cfg.Physics?.Track;
      if (physTrack && typeof physTrack === 'object') {
        for (const ruleName of Object.keys(physTrack)) {
          const layerDataMap = physTrack[ruleName]?.form?.data;
          if (!layerDataMap || typeof layerDataMap !== 'object') continue;
          for (const layerKey of Object.keys(layerDataMap)) {
            const ld = layerDataMap[layerKey];
            if (!ld || typeof ld !== 'object') continue;
            // 按现有数值量级判断单位（> 1.5 视为 mil，否则视为 mm）
            const refVal = typeof ld.defaultValue === 'number' ? ld.defaultValue : ld.minValue;
            const isMil = typeof refVal === 'number' && refVal > 1.5;
            const minVal = isMil ? signalMinMil : signalMinMm;
            const defVal = isMil ? signalTargetMil : signalTargetMm;
            if (typeof ld.minValue === 'number' && ld.minValue < minVal) {
              ld.minValue = minVal;
              modified = true;
              if (!ruleApplied.updatedFields.includes('physicsTrackMin')) ruleApplied.updatedFields.push('physicsTrackMin');
            }
            if (typeof ld.defaultValue === 'number' && ld.defaultValue < defVal) {
              ld.defaultValue = defVal;
              modified = true;
              if (!ruleApplied.updatedFields.includes('physicsTrackDefault')) ruleApplied.updatedFields.push('physicsTrackDefault');
            }
          }
        }
      }
      // 兼容旧版/备选规则路径
      const routing = cfg.Routing || cfg.Track || null;
      if (routing && typeof routing === 'object') {
        const widthForm = routing.Width?.width?.form || routing['Track Width']?.form;
        if (widthForm && typeof widthForm.min === 'number') {
          widthForm.min = traceTierRules.minTraceWidthMm;
          modified = true;
          ruleApplied.updatedFields.push('minTraceWidthMm');
        }
        const viaForm = routing.Via?.via?.form || routing['Via Style']?.form;
        if (viaForm) {
          if (typeof viaForm.minHoleDiameter === 'number') {
            viaForm.minHoleDiameter = traceTierRules.minViaHoleMm;
            modified = true;
            ruleApplied.updatedFields.push('minViaHoleMm');
          }
          if (typeof viaForm.minDiameter === 'number') {
            viaForm.minDiameter = traceTierRules.minViaDiameterMm;
            modified = true;
            ruleApplied.updatedFields.push('minViaDiameterMm');
          }
        }
      }
      // 读取/设置最小电气间距
      const clearance = cfg.Electrical?.Clearance || cfg.Clearance || null;
      if (clearance && typeof clearance === 'object') {
        const cForm = clearance.clearance?.form || clearance.form;
        if (cForm && typeof cForm.min === 'number') {
          ruleApplied.readbackMinClearanceMm = cForm.min;
          if (cForm.min < traceTierRules.minClearanceMm) {
            cForm.min = traceTierRules.minClearanceMm;
            ruleApplied.readbackMinClearanceMm = cForm.min;
            modified = true;
            ruleApplied.updatedFields.push('minClearanceMm');
          }
        }
      }
      if (modified && typeof eda.pcb_Drc?.overwriteCurrentRuleConfiguration === 'function') {
        // 注意：API 要求传入 ruleCfg.config 而非外层 { config, name }
        await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg);
        ruleApplied.applied = true;
      }
    }
    if (!ruleApplied.applied) {
      ruleApplied.note = '客户端规则配置未命中可写字段，已通过自动布线 engineConfig.classes 指定线宽并交由 DFM 回读核验';
    }
  } catch (ruleErr) {
    ruleApplied.note = '设置 PCB 规则异常，交由 engineConfig.classes 与 DFM 回读核验: ' + (ruleErr && ruleErr.message ? ruleErr.message : String(ruleErr));
  }
} else {
  ruleApplied.note = '未传入工艺规则或客户端不支持 getCurrentRuleConfiguration';
}
report.processRuleApplied = ruleApplied;

// 6 & 7. 自动布线 + PCB DRC（通过 engineConfig.classes 显式指定信号线宽与电源线宽；电源优先 0.4mm/16mil，未布通时自动降级 0.3mm/12mil 重试）
const routeStart = Date.now();
const routeResult = { attempts: [], powerWidthFallback: false, powerWidthNote: '' };
const maxPollSec = Math.max(60, Math.floor((autoRouteTimeoutMs || 300000) / 1000));
const optCandidates = [
  { name: 'ULTRA_FAST', value: EPCB_AutoRoutingOptimization.ULTRA_FAST, powerWidthMil: powerTargetMil, label: 'ULTRA_FAST(PWR=16mil)' },
  { name: 'ULTRA_FAST', value: EPCB_AutoRoutingOptimization.ULTRA_FAST, powerWidthMil: powerFallbackMil, label: 'ULTRA_FAST(PWR=12mil)' },
];
if (EPCB_AutoRoutingOptimization && EPCB_AutoRoutingOptimization.NORMAL !== undefined) {
  optCandidates.push({ name: 'NORMAL', value: EPCB_AutoRoutingOptimization.NORMAL, powerWidthMil: powerFallbackMil, label: 'NORMAL(PWR=12mil)' });
} else if (EPCB_AutoRoutingOptimization && EPCB_AutoRoutingOptimization.FAST !== undefined) {
  optCandidates.push({ name: 'FAST', value: EPCB_AutoRoutingOptimization.FAST, powerWidthMil: powerFallbackMil, label: 'FAST(PWR=12mil)' });
}

let finalDrc = null;
for (const cand of optCandidates) {
  const attemptStart = Date.now();
  const attempt = { optimization: cand.name, label: cand.label, powerWidthMil: cand.powerWidthMil, signalWidthMil: signalTargetMil };
  const routeClasses = [];
  if (powerNets.length > 0) {
    routeClasses.push({ name: 'PWR', nets: powerNets, width: cand.powerWidthMil, priority: 20 });
  }
  if (signalNets.length > 0) {
    routeClasses.push({ name: 'SIG', nets: signalNets, width: signalTargetMil, priority: 10 });
  }
  try {
    const job = await eda.pcb_Document.startAutoRouting({
      optimization: cand.value,
      existingPrimitiveMode: EPCB_AutoRoutingExistingPrimitiveMode.REMOVE,
      engineConfig: {
        layers: [
          { id: 1, dir: 'V' },
          { id: 2, dir: 'H' },
        ],
        ...(routeClasses.length > 0 ? { classes: routeClasses } : {}),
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
    label: attempt.label,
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
    if (cand.powerWidthMil < powerTargetMil) {
      routeResult.powerWidthFallback = true;
      routeResult.powerWidthNote = '板空间紧张，电源网络线宽由 0.4mm(16mil) 降级为 0.3mm(12mil) 后布通且 0 DRC';
    }
    break;
  }
}

// 7.5 布线后兜底线宽加固：若仍有铜层走线低于工艺下限（或电源线低于目标宽度），尝试用 PCB_PrimitiveLine.modify 批量加宽并重跑 DRC（失败自动回滚）
const widthEnforcement = { attempted: false, widenedSignalCount: 0, widenedPowerCount: 0, rolledBack: false, note: '' };
if (
  routeResult.ok &&
  finalDrc &&
  finalDrc.boolPassed &&
  finalDrc.violationCount === 0 &&
  typeof eda.pcb_PrimitiveLine?.getAll === 'function' &&
  typeof eda.pcb_PrimitiveLine?.modify === 'function'
) {
  try {
    const powerNetSet = new Set(powerNets);
    const allLines = (await eda.pcb_PrimitiveLine.getAll()) || [];
    const toWidenSignal = [];
    const toWidenPower = [];
    for (const ln of allLines) {
      const layer = ln.getState_Layer?.();
      if (layer !== 1 && layer !== 2 && !(layer >= 15 && layer <= 46)) continue;
      const wMil = ln.getState_LineWidth?.();
      const id = ln.getState_PrimitiveId?.();
      if (!id || typeof wMil !== 'number' || !Number.isFinite(wMil)) continue;
      const net = String(ln.getState_Net?.() || '').trim();
      if (powerNetSet.has(net)) {
        if (wMil + 0.05 < powerFallbackMil) {
          toWidenPower.push({ id, oldWidth: wMil, net });
        }
      } else if (wMil + 0.05 < signalMinMil) {
        toWidenSignal.push({ id, oldWidth: wMil, net });
      }
    }
    if (toWidenSignal.length > 0 || toWidenPower.length > 0) {
      widthEnforcement.attempted = true;
      let grpId = null;
      let grpClosed = false;
      try {
        if (typeof eda.pcb_Document?.beginCommandGroup === 'function') {
          const g = await eda.pcb_Document.beginCommandGroup('走线加宽加固');
          grpId = g && g.groupId ? g.groupId : null;
        }
        for (const item of toWidenSignal) {
          await eda.pcb_PrimitiveLine.modify(item.id, { lineWidth: signalTargetMil });
        }
        for (const item of toWidenPower) {
          await eda.pcb_PrimitiveLine.modify(item.id, { lineWidth: powerFallbackMil });
        }
        const wDrcVerbose = await eda.pcb_Drc.check(true, false, true);
        const wDrcBool = await eda.pcb_Drc.check(true, false, false);
        const wViolations = Array.isArray(wDrcVerbose) ? wDrcVerbose.length : -1;
        if (wDrcBool && wViolations === 0) {
          if (grpId && typeof eda.pcb_Document?.commitCommandGroup === 'function') {
            await eda.pcb_Document.commitCommandGroup(grpId);
            grpClosed = true;
          }
          widthEnforcement.widenedSignalCount = toWidenSignal.length;
          widthEnforcement.widenedPowerCount = toWidenPower.length;
          widthEnforcement.note = '已批量加宽 ' + toWidenSignal.length + ' 条信号线与 ' + toWidenPower.length + ' 条电源线，DRC 0 违规';
          finalDrc = { executed: true, boolPassed: true, violationCount: 0, violations: [] };
        } else {
          if (grpId && typeof eda.pcb_Document?.rollbackCommandGroup === 'function') {
            await eda.pcb_Document.rollbackCommandGroup(grpId);
            grpClosed = true;
          }
          widthEnforcement.rolledBack = true;
          widthEnforcement.note = '批量加宽引发 DRC 违规(' + wViolations + '项)，已回滚保留原布线';
        }
      } finally {
        if (grpId && !grpClosed && typeof eda.pcb_Document?.rollbackCommandGroup === 'function') {
          try {
            await eda.pcb_Document.rollbackCommandGroup(grpId);
          } catch {}
        }
      }
    }
  } catch (wErr) {
    widthEnforcement.note = '走线加宽加固异常已跳过: ' + (wErr && wErr.message ? wErr.message : String(wErr));
  }
}
report.traceWidthEnforcement = widthEnforcement;
report.autoRouting = routeResult;
report.pcbDrc = finalDrc;

// 8. GND 铺铜与缝合过孔（仅在布线与初始 DRC 均通过时执行；失败时通过命令组回滚，绝不影响原有布线成果）
const gndNetName = resolveGndNetName(ir);
const pourClearanceMm = (traceTierRules && traceTierRules.pourClearanceMm) || 0.25;
const stitchHoleMil = traceTierRules && traceTierRules.minViaHoleMm ? Math.round(traceTierRules.minViaHoleMm * 39.3701) : 12;
const stitchDiameterMil = traceTierRules && traceTierRules.minViaDiameterMm ? Math.round(traceTierRules.minViaDiameterMm * 39.3701) : 24;
const GND_POUR_CONFIG = {
  net: gndNetName || 'GND',
  insetMm: 0.3, // 相对板框内缩 0.3mm
  clearanceMm: pourClearanceMm, // 随工艺档位（常规 0.25mm / 精细 0.20mm）
  lineWidthMil: 10,
  preserveSilos: false, // 开启孤岛移除
  padConnectMode: 'thermal_relief', // 焊盘十字热焊盘连接（connectMode=0）
  viaConnectMode: 'direct', // 过孔直连
  stitchGridMm: 5, // 缝合过孔网格间距 5mm
  stitchMarginMm: 1.5, // 缝合过孔距板边余量
  stitchHoleMil, // 随工艺档位（常规 0.3mm / 12mil）
  stitchDiameterMil, // 随工艺档位（常规 0.6mm / 24mil）
  stitchMaxCount: 20, // 少量缝合过孔上限
  stitchClearanceFromCompMil: 40, // 避开器件 bbox 外扩约 1mm
};

const hasGndNet = Boolean(gndNetName);
const canPour = Boolean(
  routeResult.ok &&
    finalDrc &&
    finalDrc.executed &&
    finalDrc.boolPassed === true &&
    finalDrc.violationCount === 0
);

if (!canPour) {
  report.gndPour = {
    status: 'skipped',
    reason: '自动布线或初始 PCB DRC 未通过，跳过铺铜',
    durationMs: 0,
    config: GND_POUR_CONFIG,
  };
} else if (!hasGndNet) {
  report.gndPour = {
    status: 'skipped',
    reason: '电路中无地网络（GND）',
    durationMs: 0,
    config: GND_POUR_CONFIG,
  };
} else if (typeof eda.pcb_PrimitivePour?.create !== 'function') {
  report.gndPour = {
    status: 'failed',
    reason: '当前客户端不支持 pcb_PrimitivePour.create',
    durationMs: 0,
    config: GND_POUR_CONFIG,
  };
} else {
  const pourStart = Date.now();
  const MIL_PER_MM = 39.3701;
  const boardAreaMil2 = Math.max(1, widthMil * heightMil);
  const insetMil = Math.round(GND_POUR_CONFIG.insetMm * MIL_PER_MM);
  const px0 = bx0 + insetMil;
  const py0 = by0 + insetMil;
  const px1 = bx1 - insetMil;
  const py1 = by1 - insetMil;

  let pourGroupId = null;
  const createdPourIds = [];
  let pourCommitted = false;
  let pourResult = null;

  // 回读顶/底两块铺铜的实际填充区与面积
  async function readBackPourRegions(topId, bottomId) {
    const allPours = (await eda.pcb_PrimitivePour.getAll()) || [];
    const topObj = allPours.find((p) => p.getState_PrimitiveId?.() === topId) || allPours.find((p) => p.getState_Layer?.() === 1);
    const bottomObj = allPours.find((p) => p.getState_PrimitiveId?.() === bottomId) || allPours.find((p) => p.getState_Layer?.() === 2);

    const topRegion = topObj && typeof topObj.getCopperRegion === 'function' ? await topObj.getCopperRegion() : null;
    const bottomRegion = bottomObj && typeof bottomObj.getCopperRegion === 'function' ? await bottomObj.getCopperRegion() : null;

    const topFills = topRegion && typeof topRegion.getState_PourFills === 'function' ? topRegion.getState_PourFills() || [] : [];
    const bottomFills = bottomRegion && typeof bottomRegion.getState_PourFills === 'function' ? bottomRegion.getState_PourFills() || [] : [];

    const topAreaMil2 = computePourFillsAreaMil2(topFills);
    const bottomAreaMil2 = computePourFillsAreaMil2(bottomFills);

    return {
      topNet: topObj?.getState_Net?.() || '',
      bottomNet: bottomObj?.getState_Net?.() || '',
      topFills,
      bottomFills,
      topFillsCount: topFills.length,
      bottomFillsCount: bottomFills.length,
      topAreaMil2: Math.round(topAreaMil2),
      bottomAreaMil2: Math.round(bottomAreaMil2),
      topAreaMm2: +(topAreaMil2 / (MIL_PER_MM * MIL_PER_MM)).toFixed(1),
      bottomAreaMm2: +(bottomAreaMil2 / (MIL_PER_MM * MIL_PER_MM)).toFixed(1),
      topAreaRatio: +(topAreaMil2 / boardAreaMil2).toFixed(4),
      bottomAreaRatio: +(bottomAreaMil2 / boardAreaMil2).toFixed(4),
    };
  }

  try {
    if (px1 <= px0 + 20 || py1 <= py0 + 20) {
      throw new Error('板框过小，内缩后无法铺铜');
    }

    // 显式确保铺铜规则为嘉立创常规：单/多层焊盘十字热焊盘连接（connectMode=0），过孔保持默认直连
    let connectionRuleVerified = false;
    try {
      if (typeof eda.pcb_Drc?.getCurrentRuleConfiguration === 'function') {
        const ruleCfg = await eda.pcb_Drc.getCurrentRuleConfiguration();
        const copperForm = ruleCfg?.config?.Plane?.['Copper Zone']?.copperRegion?.form;
        if (copperForm) {
          let modified = false;
          for (const key of ['singleLayerPadModel', 'multiLayerPadModel']) {
            const d1 = copperForm[key]?.data?.['1'];
            if (d1 && d1.connectMode !== 0) {
              d1.connectMode = 0;
              d1.lineClearance = d1.lineClearance || 0.254;
              d1.lineWidth = d1.lineWidth || 0.254;
              d1.lineAngle = d1.lineAngle || 90;
              modified = true;
            }
          }
          if (modified && typeof eda.pcb_Drc?.overwriteCurrentRuleConfiguration === 'function') {
            await eda.pcb_Drc.overwriteCurrentRuleConfiguration(ruleCfg.config);
          }
          connectionRuleVerified = true;
        }
      }
    } catch {}

    if (typeof eda.pcb_Document?.beginCommandGroup === 'function') {
      const grp = await eda.pcb_Document.beginCommandGroup('GND铺铜');
      pourGroupId = grp && grp.groupId ? grp.groupId : null;
    }

    const fillMethod =
      (typeof EPCB_PrimitivePourFillMethod !== 'undefined' && EPCB_PrimitivePourFillMethod.SOLID) || 'solid';
    const topLayer = (typeof EPCB_LayerId !== 'undefined' && EPCB_LayerId.TOP) || 1;
    const bottomLayer = (typeof EPCB_LayerId !== 'undefined' && EPCB_LayerId.BOTTOM) || 2;

    const pourPoly = eda.pcb_MathPolygon.createPolygon([px0, py0, 'L', px1, py0, px1, py1, px0, py1, px0, py0]);
    const topPour = await eda.pcb_PrimitivePour.create(
      gndNetName,
      topLayer,
      pourPoly,
      fillMethod,
      GND_POUR_CONFIG.preserveSilos,
      'GND_TOP_POUR',
      0,
      GND_POUR_CONFIG.lineWidthMil,
      false
    );
    if (!topPour) throw new Error('顶层 GND 铺铜创建失败');
    const topPourId = typeof topPour.getState_PrimitiveId === 'function' ? topPour.getState_PrimitiveId() : null;
    if (topPourId) createdPourIds.push(topPourId);

    const bottomPour = await eda.pcb_PrimitivePour.create(
      gndNetName,
      bottomLayer,
      pourPoly,
      fillMethod,
      GND_POUR_CONFIG.preserveSilos,
      'GND_BOTTOM_POUR',
      0,
      GND_POUR_CONFIG.lineWidthMil,
      false
    );
    if (!bottomPour) throw new Error('底层 GND 铺铜创建失败');
    const bottomPourId = typeof bottomPour.getState_PrimitiveId === 'function' ? bottomPour.getState_PrimitiveId() : null;
    if (bottomPourId) createdPourIds.push(bottomPourId);

    if (typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === 'function') {
      await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
    }

    // 铺铜重建后立即回读，若去孤岛导致任意一层铜区为空，说明没有连通，直接报错回滚
    let rb = await readBackPourRegions(topPourId, bottomPourId);
    if (rb.topFillsCount === 0 || rb.topAreaMil2 <= 0) {
      throw new Error('顶层铺铜重建后铜区为空（可能未连通到 ' + gndNetName + ' 网络被去孤岛删除）');
    }
    if (rb.bottomFillsCount === 0 || rb.bottomAreaMil2 <= 0) {
      throw new Error('底层铺铜重建后铜区为空（可能未连通到 ' + gndNetName + ' 网络被去孤岛删除）');
    }

    // 铺铜后先做一次 DRC 校验，若引发违规立即回滚
    const pourDrcVerbose = await eda.pcb_Drc.check(true, false, true);
    const pourDrcBool = await eda.pcb_Drc.check(true, false, false);
    const pourViolations = Array.isArray(pourDrcVerbose) ? pourDrcVerbose.length : -1;
    if (!pourDrcBool || pourViolations !== 0) {
      throw new Error('铺铜后 DRC 出现 ' + pourViolations + ' 项违规，已回滚');
    }

    if (pourGroupId && typeof eda.pcb_Document?.commitCommandGroup === 'function') {
      await eda.pcb_Document.commitCommandGroup(pourGroupId);
      pourCommitted = true;
    }

    finalDrc = {
      executed: true,
      boolPassed: Boolean(pourDrcBool),
      violationCount: pourViolations,
      violations: Array.isArray(pourDrcVerbose) ? pourDrcVerbose : [],
    };
    report.pcbDrc = finalDrc;

    // 尝试在顶/底均有填充铜的 GND 区域按 5mm 网格打少量缝合过孔（独立命令组，若引发 DRC 违规仅回滚过孔，保留铺铜）
    let stitchViaCount = 0;
    let stitchViaInBothCount = 0;
    let stitchViaNote = '';
    if (typeof eda.pcb_PrimitiveVia?.create === 'function') {
      let viaGroupId = null;
      const createdViaIds = [];
      try {
        const gridMil = Math.round(GND_POUR_CONFIG.stitchGridMm * MIL_PER_MM);
        const marginMil = Math.round(GND_POUR_CONFIG.stitchMarginMm * MIL_PER_MM);
        const padMil = GND_POUR_CONFIG.stitchClearanceFromCompMil;
        const compBoxes = (placedAfter || [])
          .map((item) => item && item.bboxAfter)
          .filter((b) => b && Number.isFinite(b.minX) && Number.isFinite(b.maxX) && Number.isFinite(b.minY) && Number.isFinite(b.maxY));

        const candidates = [];
        for (let vx = bx0 + marginMil; vx <= bx1 - marginMil; vx += gridMil) {
          for (let vy = by0 + marginMil; vy <= by1 - marginMil; vy += gridMil) {
            const hitComp = compBoxes.some(
              (b) => vx >= b.minX - padMil && vx <= b.maxX + padMil && vy >= b.minY - padMil && vy <= b.maxY + padMil
            );
            if (hitComp) continue;
            // 仅在顶层和底层填充铜区内均有铜的位置放置缝合过孔
            const inTop = isPointInPourFills(vx, vy, rb.topFills);
            const inBot = isPointInPourFills(vx, vy, rb.bottomFills);
            if (inTop && inBot) {
              candidates.push({ x: Math.round(vx), y: Math.round(vy) });
            }
            if (candidates.length >= GND_POUR_CONFIG.stitchMaxCount) break;
          }
          if (candidates.length >= GND_POUR_CONFIG.stitchMaxCount) break;
        }

        if (candidates.length === 0) {
          stitchViaNote = '顶/底双面均有铜的空闲区域无可用网格点，跳过缝合过孔';
        } else {
          if (typeof eda.pcb_Document?.beginCommandGroup === 'function') {
            const vGrp = await eda.pcb_Document.beginCommandGroup('GND缝合过孔');
            viaGroupId = vGrp && vGrp.groupId ? vGrp.groupId : null;
          }
          const viaType =
            typeof EPCB_PrimitiveViaType !== 'undefined' && EPCB_PrimitiveViaType.SUTURE !== undefined
              ? EPCB_PrimitiveViaType.SUTURE
              : 0;
          for (const pt of candidates) {
            const v = await eda.pcb_PrimitiveVia.create(
              gndNetName,
              pt.x,
              pt.y,
              GND_POUR_CONFIG.stitchHoleMil,
              GND_POUR_CONFIG.stitchDiameterMil,
              viaType
            );
            if (v && typeof v.getState_PrimitiveId === 'function') {
              createdViaIds.push(v.getState_PrimitiveId());
            }
          }
          if (typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === 'function') {
            await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
          }
          const viaDrcVerbose = await eda.pcb_Drc.check(true, false, true);
          const viaDrcBool = await eda.pcb_Drc.check(true, false, false);
          const viaViolations = Array.isArray(viaDrcVerbose) ? viaDrcVerbose.length : -1;
          if (viaDrcBool && viaViolations === 0) {
            if (viaGroupId && typeof eda.pcb_Document?.commitCommandGroup === 'function') {
              await eda.pcb_Document.commitCommandGroup(viaGroupId);
            }
            stitchViaCount = createdViaIds.length;
            stitchViaInBothCount = createdViaIds.length;
            finalDrc = {
              executed: true,
              boolPassed: true,
              violationCount: 0,
              violations: [],
            };
            report.pcbDrc = finalDrc;
            // 缝合过孔提交后重新回读最终铜区面积
            rb = await readBackPourRegions(topPourId, bottomPourId);
          } else {
            // 缝合过孔引起 DRC 违规，回滚过孔并重建铜皮
            if (viaGroupId && typeof eda.pcb_Document?.rollbackCommandGroup === 'function') {
              await eda.pcb_Document.rollbackCommandGroup(viaGroupId);
            } else if (createdViaIds.length > 0 && typeof eda.pcb_PrimitiveVia?.delete === 'function') {
              await eda.pcb_PrimitiveVia.delete(createdViaIds);
            }
            if (typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === 'function') {
              await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
            }
            stitchViaNote = '缝合过孔引发 DRC 违规(' + viaViolations + '项)，已回滚跳过';
          }
        }
      } catch (viaErr) {
        if (viaGroupId && typeof eda.pcb_Document?.rollbackCommandGroup === 'function') {
          try {
            await eda.pcb_Document.rollbackCommandGroup(viaGroupId);
          } catch {}
        }
        stitchViaNote = '缝合过孔异常已跳过: ' + (viaErr && viaErr.message ? viaErr.message : String(viaErr));
      }
    } else {
      stitchViaNote = '当前客户端不支持 pcb_PrimitiveVia.create，跳过缝合过孔';
    }

    // 统计地网络焊盘与铺铜的连通情况（作为正向验收证据）
    let totalGndPadCount = 0;
    let connectedGndPadCount = 0;
    try {
      const allPads = (await eda.pcb_PrimitivePad?.getAll?.()) || [];
      const gndPads = allPads.filter((pd) => String(pd.getState_Net?.() || '') === gndNetName);
      totalGndPadCount = gndPads.length;
      for (const pd of gndPads) {
        const padInfo = { x: pd.getState_X?.(), y: pd.getState_Y?.() };
        const layer = pd.getState_Layer?.();
        const inTop = (layer === 1 || layer === 11) && isPadConnectedToPourFills(padInfo, rb.topFills);
        const inBot = (layer === 2 || layer === 11) && isPadConnectedToPourFills(padInfo, rb.bottomFills);
        if (inTop || inBot) connectedGndPadCount += 1;
      }
    } catch {}

    const evidence = {
      gndNetName,
      topNet: rb.topNet,
      bottomNet: rb.bottomNet,
      topFillsCount: rb.topFillsCount,
      bottomFillsCount: rb.bottomFillsCount,
      topAreaMm2: rb.topAreaMm2,
      bottomAreaMm2: rb.bottomAreaMm2,
      topAreaRatio: rb.topAreaRatio,
      bottomAreaRatio: rb.bottomAreaRatio,
      totalGndPadCount,
      connectedGndPadCount,
      stitchViaCount,
      stitchViaInBothCount,
      connectionRuleVerified,
    };

    const acceptance = evaluateGndPourAcceptance(evidence);
    pourResult = {
      status: acceptance.passed ? 'passed' : 'failed',
      reason: acceptance.reason,
      layers: ['TOP', 'BOTTOM'],
      pourIds: createdPourIds,
      stitchViaCount,
      stitchViaNote: stitchViaNote || null,
      evidence,
      durationMs: Date.now() - pourStart,
      config: GND_POUR_CONFIG,
    };
  } catch (pourErr) {
    const errMsg = pourErr && pourErr.message ? pourErr.message : String(pourErr);
    if (!pourCommitted) {
      if (pourGroupId && typeof eda.pcb_Document?.rollbackCommandGroup === 'function') {
        try {
          await eda.pcb_Document.rollbackCommandGroup(pourGroupId);
        } catch {}
      } else if (createdPourIds.length > 0 && typeof eda.pcb_PrimitivePour?.delete === 'function') {
        try {
          await eda.pcb_PrimitivePour.delete(createdPourIds);
        } catch {}
      }
    }
    pourResult = {
      status: 'failed',
      reason: errMsg,
      durationMs: Date.now() - pourStart,
      config: GND_POUR_CONFIG,
    };
  }
  report.gndPour = pourResult;
}

await eda.pcb_Document.save();

// 9. DFM 与电源走线宽度回读（不阻断导出，供工艺匹配与载流检查使用）
const dfmMetrics = {
  minTraceWidthMm: null,
  minClearanceMm: ruleApplied.readbackMinClearanceMm,
  minClearanceApprox: false,
  minClearanceSource: ruleApplied.readbackMinClearanceMm !== null ? 'rule_config' : null,
  minViaHoleMm: null,
  minViaDiameterMm: null,
  traceCount: 0,
  viaCount: 0,
  netMinWidthMm: {},
  powerNets,
  powerWidthFallback: Boolean(routeResult.powerWidthFallback),
  powerWidthNote: routeResult.powerWidthNote || '',
};
try {
  const MIL_TO_MM = 1 / 39.3701;
  const copperLinesForClearance = [];
  if (typeof eda.pcb_PrimitiveLine?.getAll === 'function') {
    const allLines = (await eda.pcb_PrimitiveLine.getAll()) || [];
    let minW = Infinity;
    for (const ln of allLines) {
      const layer = ln.getState_Layer?.();
      // 仅统计铜层走线（TOP=1, BOTTOM=2, INNER=15..）
      if (layer !== 1 && layer !== 2 && !(layer >= 15 && layer <= 46)) continue;
      const wMil = ln.getState_LineWidth?.();
      if (typeof wMil !== 'number' || !Number.isFinite(wMil) || wMil <= 0) continue;
      const wMm = +(wMil * MIL_TO_MM).toFixed(4);
      dfmMetrics.traceCount += 1;
      if (wMm < minW) minW = wMm;
      const net = String(ln.getState_Net?.() || '').trim();
      if (net) {
        if (dfmMetrics.netMinWidthMm[net] === undefined || wMm < dfmMetrics.netMinWidthMm[net]) {
          dfmMetrics.netMinWidthMm[net] = wMm;
        }
      }
      const x1 = ln.getState_StartX?.();
      const y1 = ln.getState_StartY?.();
      const x2 = ln.getState_EndX?.();
      const y2 = ln.getState_EndY?.();
      if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
        copperLinesForClearance.push({ layer, net, x1, y1, x2, y2, widthMil: wMil });
      }
    }
    if (Number.isFinite(minW)) dfmMetrics.minTraceWidthMm = +minW.toFixed(3);
  }
  // 基于同层不同网络走线与焊盘的几何最小距离近似计算实际最小线距
  try {
    const padsForClearance = [];
    if (typeof eda.pcb_PrimitivePad?.getAll === 'function') {
      const allPads = (await eda.pcb_PrimitivePad.getAll()) || [];
      for (const pd of allPads) {
        const px = pd.getState_X?.();
        const py = pd.getState_Y?.();
        if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
        const pLayer = pd.getState_Layer?.();
        const pNet = String(pd.getState_Net?.() || '').trim();
        // 尽量从焊盘尺寸取短边估算半宽，避免把细长 SMD 焊盘的长边误算成圆半径
        let radiusMil = 6;
        try {
          const padShape = pd.getState_Pad?.();
          if (Array.isArray(padShape)) {
            const nums = padShape.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
            if (nums.length > 0) radiusMil = Math.min(...nums) / 2;
          }
        } catch {}
        padsForClearance.push({ layer: pLayer, net: pNet, x: px, y: py, radiusMil });
      }
    }
    const approxClearance = computeApproxMinClearanceMm(copperLinesForClearance, padsForClearance);
    if (typeof approxClearance === 'number' && Number.isFinite(approxClearance)) {
      dfmMetrics.minClearanceMm = approxClearance;
      dfmMetrics.minClearanceApprox = true;
      dfmMetrics.minClearanceSource = 'geometry_approx';
    }
  } catch {}
  if (typeof eda.pcb_PrimitiveVia?.getAll === 'function') {
    const allVias = (await eda.pcb_PrimitiveVia.getAll()) || [];
    let minHole = Infinity;
    let minDia = Infinity;
    for (const v of allVias) {
      const holeMil = v.getState_HoleDiameter?.();
      const diaMil = v.getState_Diameter?.();
      dfmMetrics.viaCount += 1;
      if (typeof holeMil === 'number' && Number.isFinite(holeMil) && holeMil > 0) {
        const hMm = holeMil * MIL_TO_MM;
        if (hMm < minHole) minHole = hMm;
      }
      if (typeof diaMil === 'number' && Number.isFinite(diaMil) && diaMil > 0) {
        const dMm = diaMil * MIL_TO_MM;
        if (dMm < minDia) minDia = dMm;
      }
    }
    if (Number.isFinite(minHole)) dfmMetrics.minViaHoleMm = +minHole.toFixed(3);
    if (Number.isFinite(minDia)) dfmMetrics.minViaDiameterMm = +minDia.toFixed(3);
  }
} catch (dfmErr) {
  dfmMetrics.error = dfmErr && dfmErr.message ? dfmErr.message : String(dfmErr);
}
report.dfmMetrics = dfmMetrics;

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
 * 执行 PCB 编译：板框 → importChanges → 防碰撞装箱排布 → 自动布线 → PCB DRC → 铺铜 → DFM 回读
 */
async function compilePcb({
  driver,
  sessionId,
  ir,
  projectMeta,
  process: inputProcess,
  powerNetCurrentsMa,
  autoRouteTimeoutMs = 300_000,
  log,
}) {
  const { process: normProcess } = normalizeProcess(inputProcess);
  const traceTierRules = getTraceTierRules(normProcess.traceTier);
  if (log) log(`[pcb] 开始 PCB 编译: ${ir.board.widthMm}x${ir.board.heightMm}mm, traceTier=${normProcess.traceTier}, copperOz=${normProcess.copperOz}`);
  const res = await driver.invoke(sessionId, {
    code: PCB_COMPILE_SCRIPT,
    args: {
      ir,
      schUuid: projectMeta.schUuid,
      pcbUuid: projectMeta.pcbUuid,
      autoRouteTimeoutMs,
      traceTierRules,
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

  // 从 IR 网络补充电流估计值（若外部未显式传入）
  const mergedPowerCurrents = { ...(powerNetCurrentsMa || {}) };
  for (const net of ir?.nets || []) {
    if (net?.name && typeof net.currentMa === 'number' && net.currentMa > 0) {
      mergedPowerCurrents[net.name] = Math.max(mergedPowerCurrents[net.name] || 0, net.currentMa);
    }
  }
  const dfmCheck = evaluateDfmCheck({ metrics: val.dfmMetrics, process: normProcess });
  const currentCheck = evaluateCurrentCapacity({
    netMinWidthMm: val.dfmMetrics?.netMinWidthMm,
    powerNetCurrentsMa: mergedPowerCurrents,
    copperOz: normProcess.copperOz,
  });

  return {
    ...val,
    importOk,
    autoRouteOk,
    drcPassed,
    dfmCheck,
    currentCheck,
  };
}

module.exports = {
  compilePcb,
  formatLayoutOverflowError,
  classifyEdgeComponent,
  planPcbLayout,
  layoutWithTiers,
  resolveGndNetName,
  computePourFillsAreaMil2,
  isPointInPourFills,
  isPadConnectedToPourFills,
  evaluateGndPourAcceptance,
  identifyPowerAndSignalNets,
  computeApproxMinClearanceMm,
  calcIpc2221OuterCurrentA,
  evaluateDfmCheck,
  evaluateCurrentCapacity,
};
