'use strict';

const fs = require('node:fs');
const path = require('node:path');

const EXPORT_SCRIPT = `
const args = __CLI__.args || {};
const { exportDir, prefix, colorSilkscreen } = args;
const targetUri = exportDir.endsWith('/') ? exportDir : exportDir + '/';
const exportsReport = {};

async function saveExport(key, fileObj, fallbackName) {
  if (!fileObj) {
    exportsReport[key] = { ok: false, reason: '返回空文件对象' };
    return;
  }
  const fname = fileObj.name || fallbackName;
  const saved = await eda.sys_FileSystem.saveFileToFileSystem(targetUri, fileObj, fname);
  exportsReport[key] = {
    ok: Boolean(saved),
    fileName: fname,
    reportedSize: fileObj.size,
    savedTo: targetUri + fname,
  };
}

try {
  const gerber = colorSilkscreen
    ? await eda.pcb_ManufactureData.getGerberFile(prefix + '_gerber.zip', true)
    : await eda.pcb_ManufactureData.getGerberFile(prefix + '_gerber.zip');
  await saveExport('gerber', gerber, prefix + '_gerber.zip');
  if (exportsReport.gerber) {
    exportsReport.gerber.colorSilkscreen = Boolean(colorSilkscreen);
  }
} catch (e) {
  exportsReport.gerber = { ok: false, colorSilkscreen: Boolean(colorSilkscreen), error: e && e.message ? e.message : String(e) };
}

try {
  // 注意：getBomFile 会自动追加 .csv 后缀，传入不带后缀的基名以避免 .csv.csv 双后缀
  const bom = await eda.pcb_ManufactureData.getBomFile(prefix + '_bom', 'csv');
  await saveExport('bom', bom, prefix + '_bom.csv');
} catch (e) {
  exportsReport.bom = { ok: false, error: e && e.message ? e.message : String(e) };
}

try {
  const pnp = await eda.pcb_ManufactureData.getPickAndPlaceFile(prefix + '_pnp.csv', 'csv', 'mm');
  await saveExport('pickAndPlace', pnp, prefix + '_pnp.csv');
} catch (e) {
  exportsReport.pickAndPlace = { ok: false, error: e && e.message ? e.message : String(e) };
}

return exportsReport;
`;

/**
 * 导出 Gerber / BOM / 坐标文件到带时间戳的新目录，并在 Node 侧核验文件存在且非空
 */
async function exportManufactureFiles({ driver, sessionId, exportDir, prefix = 'board', colorSilkscreen = false, log }) {
  const normalizedDir = path.resolve(exportDir);
  fs.mkdirSync(normalizedDir, { recursive: true });
  const exportDirUri = normalizedDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';

  const res = await driver.invoke(sessionId, {
    code: EXPORT_SCRIPT,
    args: { exportDir: exportDirUri, prefix, colorSilkscreen: Boolean(colorSilkscreen) },
    timeoutMs: 120_000,
  });

  const raw = res.value || {};
  const verified = {};
  let allOk = true;

  for (const key of ['gerber', 'bom', 'pickAndPlace']) {
    const entry = raw[key] || { ok: false, reason: '未返回结果' };
    let diskPath = null;
    let diskSize = 0;
    let exists = false;

    if (entry.fileName) {
      diskPath = path.join(normalizedDir, entry.fileName);
      if (fs.existsSync(diskPath)) {
        const stat = fs.statSync(diskPath);
        exists = stat.isFile();
        diskSize = stat.size;
      }
    }

    const itemOk = Boolean(entry.ok && exists && diskSize > 0);
    if (!itemOk) allOk = false;

    verified[key] = {
      ...entry,
      diskPath,
      exists,
      diskSize,
      ok: itemOk,
    };
  }

  if (log) log(`[export] 导出目录=${normalizedDir}, allOk=${allOk}`);

  return {
    ok: allOk,
    exportDir: normalizedDir,
    files: verified,
  };
}

module.exports = {
  exportManufactureFiles,
};
