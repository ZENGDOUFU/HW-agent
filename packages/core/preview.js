'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PREVIEW_SCRIPT = `
const args = __CLI__.args || {};
const { previewDir, schPageUuid, pcbUuid } = args;
const targetUri = previewDir.endsWith('/') ? previewDir : previewDir + '/';
const out = {
  schematic: { ok: false, fileName: 'schematic.png', error: null },
  pcb: { ok: false, fileName: 'pcb.png', error: null },
};

// 1. 原理图整页 PNG（宽 1600）
try {
  let pageUuid = schPageUuid || null;
  if (!pageUuid) {
    const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
    if (Array.isArray(pages) && pages.length > 0) {
      pageUuid = pages[0].uuid;
    }
  }
  if (!pageUuid) {
    out.schematic.error = '未找到原理图页';
  } else {
    const schTabId = await eda.dmt_EditorControl.openDocument(pageUuid);
    if (!schTabId) {
      out.schematic.error = '打开原理图页失败';
    } else {
      await eda.dmt_EditorControl.waitForDocumentReady(schTabId, 15000);
      if (typeof eda.dmt_EditorControl.activateDocument === 'function') {
        await eda.dmt_EditorControl.activateDocument(schTabId);
      }
      // 注意：getPngFile 会自动追加 .png 后缀，传入不带后缀的基名以避免 .png.png 双后缀
      const pngFile = await eda.sch_ManufactureData.getPngFile('schematic', { width: 1600 });
      if (!pngFile) {
        out.schematic.error = 'getPngFile 返回空对象';
      } else {
        const fname = 'schematic.png';
        const saved = await eda.sys_FileSystem.saveFileToFileSystem(targetUri, pngFile, fname);
        out.schematic = {
          ok: Boolean(saved),
          fileName: fname,
          reportedSize: pngFile.size || 0,
          error: saved ? null : 'saveFileToFileSystem 返回 false',
        };
      }
    }
  }
} catch (e) {
  out.schematic.error = e && e.message ? e.message : String(e);
}

// 2. PCB 视图 PNG（打开 PCB 文档 → zoomToBoardOutline → getCurrentRenderedAreaImage）
try {
  let targetPcbUuid = pcbUuid || null;
  if (!targetPcbUuid) {
    const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
    if (Array.isArray(pcbs) && pcbs.length > 0) {
      targetPcbUuid = pcbs[0].uuid;
    }
  }
  if (!targetPcbUuid) {
    out.pcb.error = '未找到 PCB 文档';
  } else {
    const pcbTabId = await eda.dmt_EditorControl.openDocument(targetPcbUuid);
    if (!pcbTabId) {
      out.pcb.error = '打开 PCB 文档失败';
    } else {
      await eda.dmt_EditorControl.waitForDocumentReady(pcbTabId, 15000);
      if (typeof eda.dmt_EditorControl.activateDocument === 'function') {
        await eda.dmt_EditorControl.activateDocument(pcbTabId);
      }
      await eda.pcb_Document.zoomToBoardOutline();
      await new Promise((r) => setTimeout(r, 300));
      const imgBlob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(pcbTabId);
      if (!imgBlob) {
        out.pcb.error = 'getCurrentRenderedAreaImage 返回空对象';
      } else {
        const fileToSave =
          typeof File !== 'undefined' && !(imgBlob instanceof File)
            ? new File([imgBlob], 'pcb.png', { type: imgBlob.type || 'image/png' })
            : imgBlob;
        const saved = await eda.sys_FileSystem.saveFileToFileSystem(targetUri, fileToSave, 'pcb.png');
        out.pcb = {
          ok: Boolean(saved),
          fileName: 'pcb.png',
          reportedSize: imgBlob.size || 0,
          error: saved ? null : 'saveFileToFileSystem 返回 false',
        };
      }
    }
  }
} catch (e) {
  out.pcb.error = e && e.message ? e.message : String(e);
}

return out;
`;

/**
 * 在当前已打开工程的会话中导出原理图 PNG 与 PCB 视图 PNG 到 previewDir。
 * 任何失败都不抛异常，仅记录 errors，绝不影响验收结论。
 */
async function exportPreviews({ driver, sessionId, previewDir, schPageUuid, pcbUuid, log }) {
  const normalizedDir = path.resolve(previewDir);
  fs.mkdirSync(normalizedDir, { recursive: true });
  const previewDirUri = normalizedDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';

  const errors = {};
  let raw = {};
  try {
    const res = await driver.invoke(sessionId, {
      code: PREVIEW_SCRIPT,
      args: {
        previewDir: previewDirUri,
        schPageUuid: schPageUuid || null,
        pcbUuid: pcbUuid || null,
      },
      timeoutMs: 60_000,
    });
    raw = (res && res.value) || {};
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    errors.schematic = msg;
    errors.pcb = msg;
    if (log) log(`[preview] 导出预览图异常: ${msg}`);
    return { schematicPng: null, pcbPng: null, errors };
  }

  const verifyOne = (key, defaultName) => {
    const entry = raw[key] || {};
    const fname = entry.fileName || defaultName;
    const diskPath = path.join(normalizedDir, fname);
    if (entry.ok && fs.existsSync(diskPath)) {
      const stat = fs.statSync(diskPath);
      if (stat.isFile() && stat.size > 0) {
        return diskPath;
      }
      errors[key] = '生成的 PNG 文件为空';
      return null;
    }
    errors[key] = entry.error || '未能生成预览图文件';
    return null;
  };

  const schematicPng = verifyOne('schematic', 'schematic.png');
  const pcbPng = verifyOne('pcb', 'pcb.png');

  if (log) {
    log(
      `[preview] 原理图=${schematicPng ? '成功' : `失败(${errors.schematic})`}, PCB=${pcbPng ? '成功' : `失败(${errors.pcb})`}`
    );
  }

  return {
    schematicPng,
    pcbPng,
    errors,
  };
}

module.exports = {
  exportPreviews,
};
