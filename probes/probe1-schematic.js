'use strict';

/**
 * 探针 1：原理图 Source API 探针
 *
 * 在本机客户端项目目录中新建工程 probe-sch，放置 5 颗基础料（C21190/C25804/C14663），
 * 分别验证三种引脚入网方式 + setNoConnect：
 *   ① 引脚短线 + sch_SourcePrimitiveWire.add 带 net（NET_WIRE: R1.2, R2.1）
 *   ② 引脚短线 + sch_SourcePrimitiveAttribute.addNetLabel（NET_LABEL: C1.1, R4.1）
 *   ③ 电源/地用 sch_SourcePrimitiveComponent.addNetFlag（VCC: R1.1, R3.1；GND: R2.2, C1.2）
 *   ④ 未用引脚用 sch_SourcePin.setNoConnect（R3.2, R4.2）
 * 最后等待画布一致与落盘，跑原理图 DRC（详细模式 + 布尔模式），导出 Protel2 网表，
 * 将结果与工程元数据写入 probes/out/probe1-result.json（供探针 2 复用同一工程）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../packages/lceda');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'probes', 'out');

const INVOKE_SCRIPT = `
const args = __CLI__.args || {};
const projectName = args.projectName;
const friendlyName = args.friendlyName;

const report = {
  env: {
    version: eda.sys_Environment.getEditorCurrentVersion(),
    isClient: eda.sys_Environment.isClient(),
    isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
    projectsPaths: await eda.sys_FileSystem.getProjectsPaths(),
  },
};

// 1. 创建工程并复用默认生成的 Schematic / Page / PCB（不存在时再创建）
const projUuid = await eda.dmt_Project.createProject(
  friendlyName,
  projectName,
  undefined,
  undefined,
  'lceda-agent probe1 schematic',
  undefined,
  EDMT_ProjectFileFormat.EPRJ3
);
if (!projUuid) throw new Error('createProject 返回空 UUID');
await eda.dmt_Project.openProject(projUuid);
await eda.dmt_Project.waitForReady();

let schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
let schUuid;
let pageUuid;
if (schematics && schematics.length > 0 && schematics[0].page && schematics[0].page.length > 0) {
  schUuid = schematics[0].uuid;
  pageUuid = schematics[0].page[0].uuid;
} else {
  schUuid = await eda.dmt_Schematic.createSchematic();
  pageUuid = await eda.dmt_Schematic.createSchematicPage(schUuid);
  await eda.dmt_Project.waitForReady();
  schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
}

let pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
let pcbUuid;
if (pcbs && pcbs.length > 0) {
  pcbUuid = pcbs[0].uuid;
} else {
  pcbUuid = await eda.dmt_Pcb.createPcb();
  await eda.dmt_Project.waitForReady();
}
let boards = await eda.dmt_Board.getAllBoardsInfo();
let boardName = boards && boards.length > 0 ? boards[0].name : await eda.dmt_Board.createBoard(schUuid, pcbUuid);
await eda.dmt_Project.waitForReady();

const projInfo = await eda.dmt_Project.getCurrentProjectInfo();
const schInfo = schematics[0];
const pageInfo = schInfo.page[0];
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
  ctx,
};

// 2. 通过精确 LCSC 编号查询 3 种基础料
const lcscIds = ['C21190', 'C25804', 'C14663'];
const devices = await eda.lib_Device.getByLcscIds(lcscIds);
const devByLcsc = {};
for (const d of devices || []) {
  const code = d?.otherProperty?.supplierId || d?.supplierId || d?.lcscId;
  if (code) devByLcsc[code] = { libraryUuid: d.libraryUuid, name: d.name, uuid: d.uuid, supplierId: code };
}
// 兜底：若 getByLcscIds 返回顺序对应但字段不同，按顺序映射
if (Object.keys(devByLcsc).length < lcscIds.length && Array.isArray(devices)) {
  lcscIds.forEach((code, idx) => {
    if (!devByLcsc[code] && devices[idx]) {
      const d = devices[idx];
      devByLcsc[code] = { libraryUuid: d.libraryUuid, name: d.name, uuid: d.uuid, supplierId: code };
    }
  });
}
report.devices = devByLcsc;

// 3. 放置 5 颗器件，并用 SCH_SourcePin.getGeometry 读取精确引脚坐标与引出方向
const placements = [
  { ref: 'R1', lcsc: 'C21190', x: 200, y: 600, rotation: 0 },
  { ref: 'R2', lcsc: 'C25804', x: 400, y: 600, rotation: 0 },
  { ref: 'C1', lcsc: 'C14663', x: 200, y: 400, rotation: 0 },
  { ref: 'R3', lcsc: 'C21190', x: 600, y: 600, rotation: 0 },
  { ref: 'R4', lcsc: 'C25804', x: 400, y: 400, rotation: 0 },
];

const placed = {};
for (const item of placements) {
  const dev = devByLcsc[item.lcsc];
  if (!dev) throw new Error('未找到器件: ' + item.lcsc);
  const addRes = await eda.sch_SourcePrimitiveComponent.add({
    ...ctx,
    libraryUuid: dev.libraryUuid,
    name: dev.name,
    x: item.x,
    y: item.y,
    designator: item.ref,
    rotation: item.rotation,
    mirror: false,
  });
  if (!addRes.ok) throw new Error('放置 ' + item.ref + ' 失败: ' + JSON.stringify(addRes.error));
  const pid = addRes.value.primitiveId;
  const geoRes = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pid });
  if (!geoRes.ok) throw new Error('读取 ' + item.ref + ' 引脚几何失败: ' + JSON.stringify(geoRes.error));
  placed[item.ref] = { primitiveId: pid, pins: geoRes.value };
}
report.placed = placed;

// 辅助函数：根据引脚 side 沿外侧延伸 len 个单位，返回 [x1, y1, x2, y2] 和端点 { x, y }
function stubFromPin(pin, len = 20) {
  const x1 = pin.x;
  const y1 = pin.y;
  let dx = 0;
  let dy = 0;
  const side = String(pin.side || '').toLowerCase();
  if (side === 'left') dx = -len;
  else if (side === 'right') dx = len;
  else if (side === 'top' || side === 'up') dy = len;
  else if (side === 'bottom' || side === 'down') dy = -len;
  else dx = -len;
  return { line: [x1, y1, x1 + dx, y1 + dy], endX: x1 + dx, endY: y1 + dy };
}

function getPin(ref, index) {
  const p = placed[ref].pins[index];
  if (!p) throw new Error(ref + ' 缺少第 ' + index + ' 号引脚');
  return p;
}

const ops = { wireNet: [], netLabel: [], netFlag: [], noConnect: [] };

// 方式 ①：引脚短线 + sch_SourcePrimitiveWire.add 带 net（NET_WIRE: R1.pin[1], R2.pin[0]）
for (const [ref, idx] of [['R1', 1], ['R2', 0]]) {
  const pin = getPin(ref, idx);
  const stub = stubFromPin(pin, 20);
  const res = await eda.sch_SourcePrimitiveWire.add({
    ...ctx,
    line: stub.line,
    net: 'NET_WIRE',
  });
  ops.wireNet.push({ ref, pinNumber: pin.number, pinName: pin.name, stub, res });
}

// 方式 ②：引脚短线（不带 net）+ sch_SourcePrimitiveAttribute.addNetLabel（NET_LABEL: C1.pin[0], R4.pin[0]）
for (const [ref, idx] of [['C1', 0], ['R4', 0]]) {
  const pin = getPin(ref, idx);
  const stub = stubFromPin(pin, 20);
  const wRes = await eda.sch_SourcePrimitiveWire.add({
    ...ctx,
    line: stub.line,
  });
  const lRes = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
    ...ctx,
    net: 'NET_LABEL',
    x: stub.endX,
    y: stub.endY,
    rotation: 0,
    mirror: false,
  });
  ops.netLabel.push({ ref, pinNumber: pin.number, pinName: pin.name, stub, wRes, lRes });
}

// 方式 ③：电源/地用 addNetFlag（VCC: R1.pin[0], R3.pin[0]；GND: R2.pin[1], C1.pin[1]）
// 先从引脚拉短线，再在短线端点放 NetFlag
for (const [ref, idx, flagType, netName] of [
  ['R1', 0, 'Power', 'VCC'],
  ['R3', 0, 'Power', 'VCC'],
  ['R2', 1, 'Ground', 'GND'],
  ['C1', 1, 'Ground', 'GND'],
]) {
  const pin = getPin(ref, idx);
  const stub = stubFromPin(pin, 20);
  const wRes = await eda.sch_SourcePrimitiveWire.add({
    ...ctx,
    line: stub.line,
  });
  const fRes = await eda.sch_SourcePrimitiveComponent.addNetFlag({
    ...ctx,
    type: flagType,
    net: netName,
    x: stub.endX,
    y: stub.endY,
    rotation: 0,
    mirror: false,
  });
  ops.netFlag.push({ ref, pinNumber: pin.number, pinName: pin.name, flagType, netName, stub, wRes, fRes });
}

// ④ 未用引脚设置 No-Connect（R3.pin[1], R4.pin[1]）
for (const [ref, idx] of [['R3', 1], ['R4', 1]]) {
  const pin = getPin(ref, idx);
  const ncRes = await eda.sch_SourcePin.setNoConnect({
    ...ctx,
    primitiveId: placed[ref].primitiveId,
    pinId: pin.pinId || pin.primitiveId || pin.id,
    noConnect: true,
  });
  ops.noConnect.push({ ref, pin, ncRes });
}
report.ops = ops;

// 4. 等待落盘 + 打开原理图页 + 等待画布一致
report.persistReady = await eda.sch_SourceDocument.waitForPersistReady({ projectId: ctx.projectId });
const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
if (tabId) {
  await eda.dmt_EditorControl.waitForDocumentReady(tabId);
}
report.allDocsConsistent = await eda.sch_Document.waitForAllDocsConsistent();

// 5. 跑原理图 DRC（详细模式 + 布尔模式）
const drcVerbose = await eda.sch_Drc.check(true, false, true);
const drcBool = await eda.sch_Drc.check(true, false, false);
report.drc = {
  boolPassed: drcBool,
  violationCount: Array.isArray(drcVerbose) ? drcVerbose.length : -1,
  violations: drcVerbose,
};

// 6. 导出 Protel2 网表（同时导出 JLCEDA JSON 网表作对照）
const protel2 = await eda.sch_Netlist.getNetlist('Protel2');
const jlcedaNet = await eda.sch_Netlist.getNetlist('JLCEDA');
report.netlist = {
  protel2,
  jlcedaNet,
  jlcedaLength: typeof jlcedaNet === 'string' ? jlcedaNet.length : 0,
};

return report;
`;

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const driver = createDriver({
    evidenceDir: path.join(OUT_DIR, 'evidence', 'probe1'),
  });

  const envInfo = await driver.detect();
  console.log(`[probe1] 检测到客户端: ${envInfo.exePath} (v${envInfo.version})`);

  const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const projectName = `probe-sch-${ts}`;
  const friendlyName = `probe-sch-${ts}`;

  const { sessionId } = await driver.open({ headless: false });
  console.log(`[probe1] 已打开会话: ${sessionId}`);

  try {
    const res = await driver.invoke(sessionId, {
      code: INVOKE_SCRIPT,
      args: { projectName, friendlyName },
      timeoutMs: 120_000,
    });

    const outPath = path.join(OUT_DIR, 'probe1-result.json');
    fs.writeFileSync(outPath, JSON.stringify(res.value, null, 2), 'utf8');

    const protel2Path = path.join(OUT_DIR, 'probe1-netlist-protel2.net');
    fs.writeFileSync(protel2Path, String(res.value?.netlist?.protel2 || ''), 'utf8');

    console.log(`[probe1] 完成！DRC boolPassed=${res.value?.drc?.boolPassed}, violations=${res.value?.drc?.violationCount}`);
    console.log(`[probe1] 工程名: ${projectName}, UUID: ${res.value?.project?.uuid}`);
    console.log(`[probe1] 证据已写入: ${outPath}`);
    console.log(`[probe1] Protel2 网表已写入: ${protel2Path}`);
  } finally {
    await driver.close(sessionId, { destroy: true });
    console.log(`[probe1] 已关闭并销毁会话: ${sessionId}`);
  }
}

main().catch((err) => {
  console.error('[probe1] 失败:', err);
  process.exit(1);
});
