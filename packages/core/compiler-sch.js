'use strict';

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
const { ir } = args;
let stage = 'waitProjectReady';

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

  // 4. 按 group 分块网格放件，并回读每个器件的真实引脚几何
  stage = 'placeComponents';
  const groups = new Map();
  for (const comp of ir.components) {
    const g = comp.group || 'default';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(comp);
  }

  const placed = {};
  let curY = 200;
  const colsPerRow = 4;
  const stepX = 320;
  const stepY = 280;
  const groupGapY = 140;

  for (const [groupName, comps] of groups.entries()) {
    const rows = Math.ceil(comps.length / colsPerRow);
    for (let i = 0; i < comps.length; i++) {
      const comp = comps[i];
      const col = i % colsPerRow;
      const row = Math.floor(i / colsPerRow);
      const x = 200 + col * stepX;
      const y = curY + row * stepY;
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
      const geoRes = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pid });
      if (!geoRes || !geoRes.ok) {
        throw new Error('读取器件 ' + comp.ref + ' 引脚几何失败: ' + JSON.stringify(geoRes && geoRes.error));
      }
      placed[comp.ref] = {
        primitiveId: pid,
        group: groupName,
        x,
        y,
        pins: geoRes.value || [],
      };
    }
    curY += rows * stepY + groupGapY;
  }
  report.placed = placed;

  // 5. 校验 IR 中所有引用的引脚号在真实器件上确实存在
  stage = 'validatePins';
  function getPinNumber(p) {
    return String(p && (p.pinNumber !== undefined ? p.pinNumber : p.number));
  }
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

  function classifyNetFlag(netName) {
    const n = String(netName || '').trim();
    if (/^(GND|AGND|DGND|PGND|VSS|0V)$/i.test(n)) return 'Ground';
    if (/^(VCC|VDD|VBUS|VBAT|VIN|\\+?\\d+V\\d*|\\+?3\\.3V|\\+?5V|\\+?12V)$/i.test(n)) return 'Power';
    return null;
  }

  // 6. 连线入网
  stage = 'wireAndNetFlag';
  const usedPinKeys = new Set();
  const ops = { wireNet: [], netFlag: [], noConnect: [] };

  for (const net of ir.nets) {
    const flagType = classifyNetFlag(net.name);
    for (const pinRef of net.pins) {
      const dot = pinRef.indexOf('.');
      const ref = pinRef.slice(0, dot);
      const pinNum = pinRef.slice(dot + 1);
      const pin = findPinObj(ref, pinNum);
      const actualPinNum = getPinNumber(pin);
      usedPinKeys.add(ref + '.' + actualPinNum);
      const stub = stubFromPin(pin, 20);

      if (flagType) {
        const wRes = await eda.sch_SourcePrimitiveWire.add({
          ...ctx,
          line: stub.line,
        });
        const fRes = await eda.sch_SourcePrimitiveComponent.addNetFlag({
          ...ctx,
          type: flagType,
          net: net.name,
          x: stub.endX,
          y: stub.endY,
          rotation: 0,
          mirror: false,
        });
        if (!wRes?.ok || !fRes?.ok) {
          throw new Error('网络 ' + net.name + ' (' + pinRef + ') 放 NetFlag 失败: ' + JSON.stringify({ wRes, fRes }));
        }
        ops.netFlag.push({ ref, pinNumber: actualPinNum, flagType, netName: net.name });
      } else {
        const wRes = await eda.sch_SourcePrimitiveWire.add({
          ...ctx,
          line: stub.line,
          net: net.name,
        });
        if (!wRes?.ok) {
          throw new Error('网络 ' + net.name + ' (' + pinRef + ') 画短线失败: ' + JSON.stringify(wRes));
        }
        ops.wireNet.push({ ref, pinNumber: actualPinNum, netName: net.name });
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
  report.ops = ops;

  // 8. 等待落盘 + 打开原理图页 + 等待画布一致
  stage = 'persistAndOpenDoc';
  report.persistReady = await eda.sch_SourceDocument.waitForPersistReady({ projectId: ctx.projectId });
  const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
  if (tabId) {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId);
  }
  report.allDocsConsistent = await eda.sch_Document.waitForAllDocsConsistent();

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
  return {
    passed: hasValidList && errors.length === 0,
    boolPassed: Boolean(drc?.boolPassed),
    errorCount: hasValidList ? errors.length : -1,
    warningCount: hasValidList ? warnings.length : -1,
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
  if (log) log(`[sch] 开始编译原理图: ${ir.name}`);
  const res = await driver.invoke(sessionId, {
    code: SCH_COMPILE_SCRIPT,
    args: { ir },
    timeoutMs: 180_000,
  });

  const val = res.value || {};
  const drcSummary = summarizeSchDrc(val.drc);
  if (log) {
    log(
      `[sch] 原理图完成: schCount=${val.project?.schematicCount}, errors=${drcSummary.errorCount}, warns=${drcSummary.warningCount}, protel2Len=${(val.netlist?.protel2 || '').length}`
    );
  }

  return {
    env: val.env,
    project: val.project,
    rawDeviceMap: val.rawDeviceMap,
    placed: val.placed,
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
};
