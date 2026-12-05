'use strict';

const MIL_TO_MM = 0.0254;

/**
 * 将嘉立创 EDA complexPolygon 中的单条路径解析为点数组（输入单位：mil/10）
 * 路径格式通常为 [x0, y0, 'L', x1, y1, ...] 或含 'ARC' 段
 */
function parsePathToRawPoints(seg) {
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

/**
 * 将 complexPolygon（单位 mil/10）转换为 mm 坐标的 { outer, holes }
 */
function parseComplexPolygonToMm(cp) {
  if (!Array.isArray(cp) || cp.length === 0) return null;
  // complexPolygon 坐标为 mil/10，即 1 单位 = 10 mil = 0.254 mm
  const scale = 10 * MIL_TO_MM;
  const toMmRing = (seg) =>
    parsePathToRawPoints(seg).map(([x, y]) => [+(x * scale).toFixed(4), +(y * scale).toFixed(4)]);

  const outer = toMmRing(cp[0]);
  if (outer.length < 3) return null;
  const holes = [];
  for (let k = 1; k < cp.length; k++) {
    const hole = toMmRing(cp[k]);
    if (hole.length >= 3) holes.push(hole);
  }
  return { outer, holes };
}

/**
 * 射线法判断点 (x, y) 是否在简单多边形环内
 */
function pointInRing(x, y, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * 判断点 (x, y) 是否落在带挖空洞的多边形内
 */
function pointInPolygonWithHoles(x, y, poly) {
  if (!poly || !Array.isArray(poly.outer) || poly.outer.length < 3) return false;
  if (!pointInRing(x, y, poly.outer)) return false;
  if (Array.isArray(poly.holes)) {
    for (const hole of poly.holes) {
      if (pointInRing(x, y, hole)) return false;
    }
  }
  return true;
}

/**
 * 构造在嘉立创 EDA PCB 会话内执行的几何回读脚本
 */
function buildReadPcbGeometryCode() {
  return `
const MIL_TO_MM = 0.0254;
const isCopperLayer = (layer) => layer === 1 || layer === 2 || (layer >= 15 && layer <= 46);
const toMm = (v) => (typeof v === 'number' && Number.isFinite(v) ? +(v * MIL_TO_MM).toFixed(4) : 0);

${parsePathToRawPoints.toString()}
${parseComplexPolygonToMm.toString()}

const result = {
  unit: 'mm',
  boardOutline: null,
  layers: [],
  tracks: [],
  vias: [],
  pours: [],
  pads: [],
};

const layerSet = new Set([1, 2]);

// 1. 回读板框（BOARD_OUTLINE）
try {
  const outlineLayerId = (typeof EPCB_LayerId !== 'undefined' && EPCB_LayerId.BOARD_OUTLINE) || 11;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const outlinePolys = [];
  if (typeof eda.pcb_PrimitivePolyline?.getAll === 'function') {
    const polylines = (await eda.pcb_PrimitivePolyline.getAll()) || [];
    for (const pl of polylines) {
      if (pl.getState_Layer?.() !== outlineLayerId) continue;
      const polyObj = pl.getState_Polygon?.();
      const raw = polyObj?.polygon || polyObj?.complexPolygon?.[0] || (Array.isArray(polyObj) ? polyObj : null);
      if (Array.isArray(raw)) {
        const pts = parsePathToRawPoints(raw).map(([x, y]) => [toMm(x), toMm(y)]);
        if (pts.length >= 2) {
          outlinePolys.push(pts);
          for (const [px, py] of pts) {
            if (px < minX) minX = px;
            if (py < minY) minY = py;
            if (px > maxX) maxX = px;
            if (py > maxY) maxY = py;
          }
        }
      }
    }
  }
  if (typeof eda.pcb_PrimitiveLine?.getAll === 'function' && !Number.isFinite(minX)) {
    const lines = (await eda.pcb_PrimitiveLine.getAll()) || [];
    for (const ln of lines) {
      if (ln.getState_Layer?.() !== outlineLayerId) continue;
      const x1 = toMm(ln.getState_StartX?.());
      const y1 = toMm(ln.getState_StartY?.());
      const x2 = toMm(ln.getState_EndX?.());
      const y2 = toMm(ln.getState_EndY?.());
      minX = Math.min(minX, x1, x2);
      minY = Math.min(minY, y1, y2);
      maxX = Math.max(maxX, x1, x2);
      maxY = Math.max(maxY, y1, y2);
    }
  }
  if (Number.isFinite(minX)) {
    result.boardOutline = {
      minX: +minX.toFixed(4),
      minY: +minY.toFixed(4),
      maxX: +maxX.toFixed(4),
      maxY: +maxY.toFixed(4),
      widthMm: +(maxX - minX).toFixed(4),
      heightMm: +(maxY - minY).toFixed(4),
      polygons: outlinePolys,
    };
  }
} catch {}

// 2. 回读铜层走线
if (typeof eda.pcb_PrimitiveLine?.getAll === 'function') {
  const allLines = (await eda.pcb_PrimitiveLine.getAll()) || [];
  for (const ln of allLines) {
    const layer = ln.getState_Layer?.();
    if (!isCopperLayer(layer)) continue;
    const net = String(ln.getState_Net?.() || '').trim();
    const x1 = toMm(ln.getState_StartX?.());
    const y1 = toMm(ln.getState_StartY?.());
    const x2 = toMm(ln.getState_EndX?.());
    const y2 = toMm(ln.getState_EndY?.());
    const widthMm = toMm(ln.getState_LineWidth?.());
    if (widthMm <= 0) continue;
    layerSet.add(layer);
    result.tracks.push({ net, layer, x1, y1, x2, y2, widthMm });
  }
}

// 3. 回读过孔
if (typeof eda.pcb_PrimitiveVia?.getAll === 'function') {
  const allVias = (await eda.pcb_PrimitiveVia.getAll()) || [];
  for (const v of allVias) {
    const net = String(v.getState_Net?.() || '').trim();
    const x = toMm(v.getState_X?.());
    const y = toMm(v.getState_Y?.());
    const holeMm = toMm(v.getState_HoleDiameter?.());
    const diameterMm = toMm(v.getState_Diameter?.());
    result.vias.push({
      net,
      x,
      y,
      holeMm: holeMm > 0 ? holeMm : 0.3,
      diameterMm: diameterMm > 0 ? diameterMm : 0.6,
      layers: [1, 2],
    });
  }
}

// 4. 回读铺铜填充多边形
if (typeof eda.pcb_PrimitivePour?.getAll === 'function') {
  const allPours = (await eda.pcb_PrimitivePour.getAll()) || [];
  for (const p of allPours) {
    const layer = p.getState_Layer?.();
    if (!isCopperLayer(layer)) continue;
    const net = String(p.getState_Net?.() || '').trim();
    let region = null;
    if (typeof p.getCopperRegion === 'function') {
      try {
        region = await p.getCopperRegion();
      } catch {}
    }
    const fills = region && typeof region.getState_PourFills === 'function' ? region.getState_PourFills() || [] : [];
    for (const f of fills) {
      const cp = f?.path?.complexPolygon;
      const parsed = parseComplexPolygonToMm(cp);
      if (parsed) {
        layerSet.add(layer);
        result.pours.push({ net, layer, outer: parsed.outer, holes: parsed.holes });
      }
    }
  }
}

// 5. 回读焊盘（含所属器件位号与引脚号）
const padSeen = new Set();
const extractPadSizeMm = (pd) => {
  let wMm = 0;
  let hMm = 0;
  try {
    const padShape = pd.getState_Pad?.();
    if (Array.isArray(padShape)) {
      if (typeof padShape[1] === 'number') wMm = toMm(padShape[1]);
      if (typeof padShape[2] === 'number') hMm = toMm(padShape[2]);
      else hMm = wMm;
    }
  } catch {}
  if (wMm <= 0) wMm = 0.8;
  if (hMm <= 0) hMm = wMm;
  return { widthMm: wMm, heightMm: hMm };
};

if (typeof eda.pcb_PrimitiveComponent?.getAll === 'function') {
  const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
  for (const c of comps) {
    const compId = c.getState_PrimitiveId?.();
    const designator = String(c.getState_Designator?.() || '').trim();
    if (!compId) continue;
    let compPads = [];
    if (typeof eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId === 'function') {
      try {
        compPads = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(compId)) || [];
      } catch {}
    }
    for (const pd of compPads) {
      const pid = pd.getState_PrimitiveId?.();
      if (pid) padSeen.add(pid);
      const net = String(pd.getState_Net?.() || '').trim();
      const layer = pd.getState_Layer?.();
      const x = toMm(pd.getState_X?.());
      const y = toMm(pd.getState_Y?.());
      const pinNumber = String(pd.getState_PadNumber?.() ?? '').trim();
      const { widthMm, heightMm } = extractPadSizeMm(pd);
      let holeMm = 0;
      try {
        const hole = pd.getState_Hole?.();
        if (Array.isArray(hole) && typeof hole[1] === 'number') holeMm = toMm(hole[1]);
      } catch {}
      const at = designator && pinNumber ? designator + '.' + pinNumber : designator || pinNumber || '';
      if (isCopperLayer(layer)) layerSet.add(layer);
      result.pads.push({ net, layer, x, y, widthMm, heightMm, holeMm, designator, pinNumber, at });
    }
  }
}

if (typeof eda.pcb_PrimitivePad?.getAll === 'function') {
  const allPads = (await eda.pcb_PrimitivePad.getAll()) || [];
  for (const pd of allPads) {
    const pid = pd.getState_PrimitiveId?.();
    if (pid && padSeen.has(pid)) continue;
    const net = String(pd.getState_Net?.() || '').trim();
    const layer = pd.getState_Layer?.();
    const x = toMm(pd.getState_X?.());
    const y = toMm(pd.getState_Y?.());
    const pinNumber = String(pd.getState_PadNumber?.() ?? '').trim();
    const { widthMm, heightMm } = extractPadSizeMm(pd);
    let holeMm = 0;
    try {
      const hole = pd.getState_Hole?.();
      if (Array.isArray(hole) && typeof hole[1] === 'number') holeMm = toMm(hole[1]);
    } catch {}
    if (isCopperLayer(layer)) layerSet.add(layer);
    result.pads.push({ net, layer, x, y, widthMm, heightMm, holeMm, designator: '', pinNumber, at: pinNumber });
  }
}

result.layers = Array.from(layerSet).sort((a, b) => a - b);
return result;
`;
}

/**
 * 在已打开的 PCB 会话内回读几何信息（走线、过孔、铺铜填充、焊盘、板框）
 */
async function readPcbGeometry({ driver, sessionId }) {
  if (!driver || typeof driver.invoke !== 'function') {
    throw new Error('readPcbGeometry 需要有效的 driver（含 invoke 方法）');
  }
  if (!sessionId) {
    throw new Error('readPcbGeometry 需要有效的 sessionId');
  }
  const code = buildReadPcbGeometryCode();
  const res = await driver.invoke(sessionId, { code, timeoutMs: 60_000 });
  return res && typeof res === 'object' && 'value' in res ? res.value : res;
}

module.exports = {
  MIL_TO_MM,
  parsePathToRawPoints,
  parseComplexPolygonToMm,
  pointInRing,
  pointInPolygonWithHoles,
  buildReadPcbGeometryCode,
  readPcbGeometry,
};
