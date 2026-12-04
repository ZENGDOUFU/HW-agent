'use strict';

const PCB_COMPILE_SCRIPT = `
const args = __CLI__.args || {};
const { ir, schUuid, pcbUuid, autoRouteTimeoutMs } = args;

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
const groupByRef = {};
for (const c of ir.components) {
  groupByRef[c.ref] = c.group || 'default';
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
  compList.push({
    id,
    designator,
    group: groupByRef[designator] || 'default',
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

// 5. 按 group 在板框内防碰撞网格排布（留布线间距）
function tryLayout(margin, gapX, gapY, groupGapY) {
  const groups = new Map();
  for (const item of compList) {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  }
  const placements = [];
  let cursorY = by0 + margin;
  const usableRight = bx1 - margin;
  const usableBottom = by1 - margin;

  for (const [, items] of groups.entries()) {
    let cursorX = bx0 + margin;
    let rowMaxH = 0;

    for (const item of items) {
      if (cursorX > bx0 + margin && cursorX + item.widthMil > usableRight) {
        cursorX = bx0 + margin;
        cursorY += rowMaxH + gapY;
        rowMaxH = 0;
      }
      const targetCenterX = cursorX + item.widthMil / 2;
      const targetCenterY = cursorY + item.heightMil / 2;
      const nx = Math.round(targetCenterX - item.cxOffset);
      const ny = Math.round(targetCenterY - item.cyOffset);
      placements.push({ item, nx, ny, right: cursorX + item.widthMil, bottom: cursorY + item.heightMil });
      cursorX += item.widthMil + gapX;
      if (item.heightMil > rowMaxH) rowMaxH = item.heightMil;
    }
    cursorY += rowMaxH + groupGapY;
  }

  const overflow = placements.some((p) => p.right > usableRight + 1 || p.bottom > usableBottom + 1);
  return { overflow, placements };
}

let layoutPlan = tryLayout(150, 200, 220, 120);
if (layoutPlan.overflow) {
  layoutPlan = tryLayout(110, 130, 150, 80);
}
if (layoutPlan.overflow) {
  layoutPlan = tryLayout(80, 90, 100, 60);
}

const placedAfter = [];
for (const p of layoutPlan.placements) {
  await eda.pcb_PrimitiveComponent.modify(p.item.id, { x: p.nx, y: p.ny, rotation: 0 });
  const bboxAfter = await eda.pcb_Primitive.getPrimitivesBBox([p.item.id]);
  placedAfter.push({
    designator: p.item.designator,
    group: p.item.group,
    x: p.nx,
    y: p.ny,
    widthMil: p.item.widthMil,
    heightMil: p.item.heightMil,
    bboxAfter,
  });
}
report.layout = {
  overflow: layoutPlan.overflow,
  placedCount: placedAfter.length,
  items: placedAfter,
};

await eda.pcb_Document.save();

// 6. 自动布线（ULTRA_FAST 极速引擎，轮询 getAutoJobStatus）
const routeStart = Date.now();
const routeResult = {};
const maxPollSec = Math.max(60, Math.floor((autoRouteTimeoutMs || 300000) / 1000));
try {
  const job = await eda.pcb_Document.startAutoRouting({
    optimization: EPCB_AutoRoutingOptimization.ULTRA_FAST,
    existingPrimitiveMode: EPCB_AutoRoutingExistingPrimitiveMode.REMOVE,
    engineConfig: {
      layers: [
        { id: 1, dir: 'V' },
        { id: 2, dir: 'H' },
      ],
    },
  });
  routeResult.jobId = job && job.jobId;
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
  routeResult.status = finalStatus;
  routeResult.durationMs = Date.now() - routeStart;
  const finalState = String(finalStatus?.state || finalStatus?.status || '').toLowerCase();
  const unroutedRaw =
    finalStatus?.unroutedNetCount ??
    finalStatus?.unroutedCount ??
    finalStatus?.unroutedNets ??
    finalStatus?.unrouted;
  const unroutedCount = typeof unroutedRaw === 'number' ? unroutedRaw : null;
  routeResult.state = finalState;
  routeResult.partial = Boolean(finalStatus?.partial);
  routeResult.unroutedCount = unroutedCount;
  routeResult.ok =
    finalState === 'completed' &&
    finalStatus?.partial === false &&
    (unroutedCount === null || unroutedCount === 0);
} catch (err) {
  routeResult.ok = false;
  routeResult.error = err && err.message ? err.message : String(err);
  routeResult.durationMs = Date.now() - routeStart;
}
report.autoRouting = routeResult;
await eda.pcb_Document.save();

// 7. PCB DRC（仅在自动布线完成后执行；前置失败时不跑 DRC，避免空板/未布通误报通过）
if (routeResult.ok) {
  const drcVerbose = await eda.pcb_Drc.check(true, false, true);
  const drcBool = await eda.pcb_Drc.check(true, false, false);
  report.pcbDrc = {
    executed: true,
    boolPassed: Boolean(drcBool),
    violationCount: Array.isArray(drcVerbose) ? drcVerbose.length : -1,
    violations: Array.isArray(drcVerbose) ? drcVerbose : [],
  };
  await eda.pcb_Document.save();
} else {
  report.pcbDrc = null;
}

return report;
`;

/**
 * 执行 PCB 编译：板框 → importChanges → 防碰撞分组排布 → 自动布线 → PCB DRC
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
};
