'use strict';

/**
 * 探针 2：PCB 布局、自动布线、DRC 与制造文件导出探针
 *
 * 复用探针 1 创建的工程（probes/out/probe1-result.json）：
 *   0. 补充读取 JLCEDA JSON 网表与 sch_ManufactureData.getNetlistFile('Protel2') 核对探针 1 网表
 *   1. 打开 PCB 文档，画 50×40mm（1970×1575 mil）板框
 *   2. importChanges(schUuid, true) 从原理图导入器件与网络
 *   3. 读取每个器件封装的外形包围盒（PCB_Primitive.getPrimitivesBBox）
 *   4. 按网格把器件摆进板框内
 *   5. startAutoRouting（ULTRA_FAST，invoke timeout=900000）并轮询 getAutoJobStatus 直到终态
 *   6. 跑 PCB DRC（详细模式 + 布尔模式）
 *   7. 导出 Gerber / BOM / 坐标文件到带时间戳的新目录
 */

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../packages/lceda');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'probes', 'out');

const INVOKE_SCRIPT = `
const args = __CLI__.args || {};
const { projUuid, schUuid, pageUuid, pcbUuid, exportDir } = args;

const report = {
  projUuid,
  pcbUuid,
  exportDir,
};

// 等待 open --path 加载工程完成（最多 20 秒）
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
const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
const boards = await eda.dmt_Board.getAllBoardsInfo();
const realSch = schematics?.find((s) => s.name === 'Schematic1_1' || s.uuid === schUuid) || schematics?.[0];
const realSchUuid = realSch?.uuid || schUuid;
const realPageUuid = realSch?.page?.[0]?.uuid || pageUuid;
const realPcbUuid = (boards?.[0]?.pcb && boards[0].pcb.uuid) || pcbs?.[0]?.uuid || pcbUuid;
report.resolvedIds = { curProjUuid: curProj?.uuid, realSchUuid, realPageUuid, realPcbUuid, schCount: schematics?.length, pcbCount: pcbs?.length, boardCount: boards?.length };

// 0. 补充核对原理图 DRC 与网表
const schTab = await eda.dmt_EditorControl.openDocument(realPageUuid);
if (schTab) {
  await eda.dmt_EditorControl.waitForDocumentReady(schTab);
  await eda.sch_Document.waitForAllDocsConsistent();
  const schDrcVerbose = await eda.sch_Drc.check(true, false, true);
  const schDrcBool = await eda.sch_Drc.check(true, false, false);
  const protel2Net = await eda.sch_Netlist.getNetlist('Protel2');
  const jlcedaNet = await eda.sch_Netlist.getNetlist('JLCEDA');
  report.schVerify = {
    schTab,
    drcBool: schDrcBool,
    drcCount: Array.isArray(schDrcVerbose) ? schDrcVerbose.length : -1,
    drcViolations: schDrcVerbose,
    protel2Net,
    jlcedaNet,
  };
} else {
  report.schVerify = { error: 'openDocument(realPageUuid) 返回空', realPageUuid };
}

// 1. 打开 PCB 文档（若 openDocument 返回空，检查是否已在打开标签中）
let pcbTab = await eda.dmt_EditorControl.openDocument(realPcbUuid);
if (!pcbTab) {
  const tabs = await eda.dmt_EditorControl.getOpenedTabsInfo();
  report.openedTabs = tabs;
  const hit = (tabs || []).find((t) => t.documentUuid === realPcbUuid || t.uuid === realPcbUuid);
  pcbTab = hit && (hit.tabId || hit.id);
}
if (pcbTab) {
  await eda.dmt_EditorControl.waitForDocumentReady(pcbTab);
} else {
  throw new Error('打开 PCB 文档失败 (realPcbUuid=' + realPcbUuid + ', pcbs=' + JSON.stringify(pcbs) + ')');
}

// 2. 画 50×40mm 板框（1mm = 39.3701mil，50mm ≈ 1969mil，40mm ≈ 1575mil）
// 注意：BOARD_OUTLINE 层需用 pcb_PrimitivePolyline + pcb_MathPolygon.createPolygon 绘制闭合轮廓
const bx0 = 1000;
const by0 = 1000;
const bx1 = 2969;
const by1 = 2575;
try {
  const poly = eda.pcb_MathPolygon.createPolygon([bx0, by0, 'L', bx1, by0, bx1, by1, bx0, by1, bx0, by0]);
  const outline = await eda.pcb_PrimitivePolyline.create('', EPCB_LayerId.BOARD_OUTLINE, poly, 10, false);
  report.boardOutline = {
    ok: Boolean(outline),
    widthMm: 50,
    heightMm: 40,
    boundsMil: { bx0, by0, bx1, by1 },
    outlineId: outline && typeof outline.getState_PrimitiveId === 'function' ? outline.getState_PrimitiveId() : null,
  };
} catch (e) {
  report.boardOutline = { ok: false, error: e && e.message ? e.message : String(e) };
}

// 3. 从原理图导入变更（force = true 跳过弹窗）
try {
  const imported = await eda.pcb_Document.importChanges(realSchUuid, true);
  report.importChanges = { ok: true, imported };
} catch (e) {
  report.importChanges = { ok: false, error: e && e.message ? e.message : String(e) };
}

// 4. 读取所有器件及封装外形尺寸（getPrimitivesBBox）
const compInfo = [];
try {
  const comps = await eda.pcb_PrimitiveComponent.getAll();
  for (const c of comps || []) {
    const id = c.getState_PrimitiveId();
    const designator = c.getState_Designator();
    const x = c.getState_X();
    const y = c.getState_Y();
    const bbox = await eda.pcb_Primitive.getPrimitivesBBox([id]);
    compInfo.push({
      id,
      designator,
      before: { x, y },
      bbox,
      widthMil: bbox ? +(bbox.maxX - bbox.minX).toFixed(2) : null,
      heightMil: bbox ? +(bbox.maxY - bbox.minY).toFixed(2) : null,
    });
  }
  report.componentsBefore = compInfo;
} catch (e) {
  report.componentsBefore = { error: e && e.message ? e.message : String(e) };
}

// 5. 按网格摆进板框（留出 400mil 边距，横向间距 400mil，纵向间距 450mil）
const placedAfter = [];
try {
  for (let i = 0; i < compInfo.length; i++) {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const nx = bx0 + 400 + col * 400;
    const ny = by0 + 450 + row * 450;
    await eda.pcb_PrimitiveComponent.modify(compInfo[i].id, { x: nx, y: ny, rotation: 0 });
    const bboxAfter = await eda.pcb_Primitive.getPrimitivesBBox([compInfo[i].id]);
    placedAfter.push({
      id: compInfo[i].id,
      designator: compInfo[i].designator,
      after: { x: nx, y: ny },
      bboxAfter,
    });
  }
  report.componentsAfter = placedAfter;
  await eda.pcb_Document.save();
} catch (e) {
  report.componentsAfter = { placedAfter, error: e && e.message ? e.message : String(e) };
}

// 6. 自动布线（ULTRA_FAST 极速引擎，轮询 getAutoJobStatus）
const routeStart = Date.now();
let routeResult = {};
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
  for (let i = 0; i < 120; i++) {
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
} catch (err) {
  routeResult.error = err && err.message ? err.message : String(err);
  routeResult.durationMs = Date.now() - routeStart;
}
report.autoRouting = routeResult;
await eda.pcb_Document.save();

// 7. 跑 PCB DRC（详细模式 + 布尔模式）
const drcVerbose = await eda.pcb_Drc.check(true, false, true);
const drcBool = await eda.pcb_Drc.check(true, false, false);
report.pcbDrc = {
  boolPassed: drcBool,
  violationCount: Array.isArray(drcVerbose) ? drcVerbose.length : -1,
  violations: drcVerbose,
};

// 8. 导出 Gerber / BOM / 坐标文件到带时间戳的新目录
const exportsReport = {};
async function saveExport(key, fileObj, fallbackName) {
  if (!fileObj) {
    exportsReport[key] = { ok: false, reason: '返回空文件对象' };
    return;
  }
  const fname = fileObj.name || fallbackName;
  const targetUri = exportDir.endsWith('/') ? exportDir : exportDir + '/';
  const saved = await eda.sys_FileSystem.saveFileToFileSystem(targetUri, fileObj, fname);
  exportsReport[key] = {
    ok: Boolean(saved),
    fileName: fname,
    size: fileObj.size,
    savedTo: targetUri + fname,
  };
}

try {
  const gerber = await eda.pcb_ManufactureData.getGerberFile('probe2_gerber.zip');
  await saveExport('gerber', gerber, 'probe2_gerber.zip');
} catch (e) {
  exportsReport.gerber = { ok: false, error: e && e.message ? e.message : String(e) };
}

try {
  const bom = await eda.pcb_ManufactureData.getBomFile('probe2_bom.csv', 'csv');
  await saveExport('bom', bom, 'probe2_bom.csv');
} catch (e) {
  exportsReport.bom = { ok: false, error: e && e.message ? e.message : String(e) };
}

try {
  const pnp = await eda.pcb_ManufactureData.getPickAndPlaceFile('probe2_pnp.csv', 'csv', 'mm');
  await saveExport('pickAndPlace', pnp, 'probe2_pnp.csv');
} catch (e) {
  exportsReport.pickAndPlace = { ok: false, error: e && e.message ? e.message : String(e) };
}

report.exports = exportsReport;
await eda.pcb_Document.save();

return report;
`;

async function main() {
  const probe1Path = path.join(OUT_DIR, 'probe1-result.json');
  if (!fs.existsSync(probe1Path)) {
    throw new Error('请先运行 probes/probe1-schematic.js 生成 probes/out/probe1-result.json');
  }
  const p1 = JSON.parse(fs.readFileSync(probe1Path, 'utf8'));
  const projUuid = p1.project.uuid;
  const schUuid = p1.project.schUuid;
  const pageUuid = p1.project.pageUuid;
  const pcbUuid = p1.project.pcbUuid;
  const projName = p1.project.name;

  const cleanProjName = String(p1.project.name || '').replace(/^\/+/, '');
  const projectsRoot = ((p1.env?.projectsPaths && p1.env.projectsPaths[0]) || require('path').join(require('os').homedir(), 'Documents', 'LCEDA-Pro', 'projects')).replace(/\\/g, '/').replace(/\/+$/, '');
  const eprj3Path = `${projectsRoot}/${cleanProjName}/${cleanProjName}.eprj3`;
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const exportDir = `${projectsRoot}/${cleanProjName}/exports_${ts}/`;
  fs.mkdirSync(exportDir, { recursive: true });

  const driver = createDriver({
    evidenceDir: path.join(OUT_DIR, 'evidence', 'probe2'),
  });

  const envInfo = await driver.detect();
  console.log(`[probe2] 检测到客户端: ${envInfo.exePath} (v${envInfo.version})`);
  console.log(`[probe2] 复用工程: ${cleanProjName} (${eprj3Path})`);
  console.log(`[probe2] 导出目录: ${exportDir}`);

  const { sessionId } = await driver.open({ path: eprj3Path, headless: false });
  console.log(`[probe2] 已打开会话: ${sessionId}`);

  try {
    const res = await driver.invoke(sessionId, {
      code: INVOKE_SCRIPT,
      args: { projUuid, schUuid, pageUuid, pcbUuid, exportDir },
      timeoutMs: 900_000,
    });

    const outPath = path.join(OUT_DIR, 'probe2-result.json');
    fs.writeFileSync(outPath, JSON.stringify(res.value, null, 2), 'utf8');

    if (res.value?.schVerify?.jlcedaNet) {
      fs.writeFileSync(path.join(OUT_DIR, 'probe1-netlist-jlceda.json'), res.value.schVerify.jlcedaNet, 'utf8');
    }
    if (res.value?.schVerify?.protel2Net) {
      fs.writeFileSync(path.join(OUT_DIR, 'probe1-netlist-protel2-verified.net'), res.value.schVerify.protel2Net, 'utf8');
    }

    console.log(`[probe2] 原理图复核: drcBool=${res.value?.schVerify?.drcBool}, drcCount=${res.value?.schVerify?.drcCount}, protel2Len=${res.value?.schVerify?.protel2Net?.length}`);

    console.log(`[probe2] 完成！importChanges=${res.value?.importChanges?.imported}, 器件数=${res.value?.componentsBefore?.length}`);
    console.log(`[probe2] 自动布线状态:`, JSON.stringify(res.value?.autoRouting));
    console.log(`[probe2] PCB DRC: boolPassed=${res.value?.pcbDrc?.boolPassed}, violations=${res.value?.pcbDrc?.violationCount}`);
    console.log(`[probe2] 导出结果:`, JSON.stringify(res.value?.exports));
    console.log(`[probe2] 证据已写入: ${outPath}`);
  } finally {
    await driver.close(sessionId, { destroy: true });
    console.log(`[probe2] 已关闭并销毁会话: ${sessionId}`);
  }
}

main().catch((err) => {
  console.error('[probe2] 失败:', err);
  process.exit(1);
});
