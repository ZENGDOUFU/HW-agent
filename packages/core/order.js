'use strict';

const path = require('node:path');

const ALLOWED_ORDER_KINDS = new Set(['pcb', 'smt', 'components']);

function normalizeProjectPath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p.trim()).replace(/\\/g, '/').toLowerCase();
}

const ORDER_LINKS_SCRIPT = `
const args = __CLI__.args || {};
const kinds = Array.isArray(args.kinds) ? args.kinds : [];
const dryRun = Boolean(args.dryRun);
const links = {};
const errors = {};

function failAll(msg) {
  if (kinds.length > 0) {
    for (const k of kinds) errors[k] = msg;
  } else {
    errors._ready = msg;
  }
  return { ready: false, pcbUuid: null, links, errors };
}

// 1. 等待工程加载（不依赖 waitForReady 的返回值，该 API 返回 undefined）
for (let i = 0; i < 20; i++) {
  try {
    const info = await eda.dmt_Project.getCurrentProjectInfo();
    if (info && info.uuid) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}
if (typeof eda.dmt_Project.waitForReady === 'function') {
  try {
    await eda.dmt_Project.waitForReady();
  } catch {}
}

// 2. 轮询工程文档树水合，直到存在 PCB（超时 15s）
let pcbs = [];
let boards = [];
let pcbUuid = null;
const deadline = Date.now() + 15000;
while (Date.now() <= deadline) {
  try {
    pcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
  } catch {
    pcbs = [];
  }
  try {
    boards = (await eda.dmt_Board.getAllBoardsInfo()) || [];
  } catch {
    boards = [];
  }
  const boardPcbUuid = boards[0] && boards[0].pcb && boards[0].pcb.uuid;
  if (boardPcbUuid) {
    pcbUuid = boardPcbUuid;
    break;
  }
  if (Array.isArray(pcbs) && pcbs.length > 0 && pcbs[0] && pcbs[0].uuid) {
    pcbUuid = pcbs[0].uuid;
    break;
  }
  await new Promise((r) => setTimeout(r, 500));
}

if (!pcbUuid) {
  return failAll('工程树未就绪：pcbs=' + pcbs.length + ', boards=' + boards.length);
}

// 3. 打开 PCB 文档并等待就绪
let tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
if (!tabId && typeof eda.dmt_EditorControl.getOpenedTabsInfo === 'function') {
  try {
    const tabs = (await eda.dmt_EditorControl.getOpenedTabsInfo()) || [];
    const hit = tabs.find((t) => t && (t.documentUuid === pcbUuid || t.uuid === pcbUuid));
    tabId = hit && (hit.tabId || hit.id);
  } catch {}
}
if (!tabId) {
  return failAll('打开 PCB 文档失败');
}

const ready = await eda.dmt_EditorControl.waitForDocumentReady(tabId, 20000);
if (ready === false) {
  return failAll('等待 PCB 文档就绪超时');
}

if (typeof eda.dmt_EditorControl.activateDocument === 'function') {
  await eda.dmt_EditorControl.activateDocument(tabId);
}

if (dryRun) {
  return { ready: true, pcbUuid, links, errors };
}

const methodMap = {
  pcb: 'getPcbOrderUrl',
  smt: 'getSmtComponentsOrderUrl',
  components: 'getComponentsOrderUrl',
};

for (const kind of kinds) {
  const methodName = methodMap[kind];
  if (!methodName || typeof eda.pcb_ManufactureData[methodName] !== 'function') {
    errors[kind] = '当前客户端不支持该下单链接接口';
    continue;
  }
  try {
    const url = await eda.pcb_ManufactureData[methodName]();
    if (typeof url === 'string' && url.trim()) {
      links[kind] = url.trim();
    } else {
      errors[kind] = '当前板子不满足下单条件';
    }
  } catch (e) {
    errors[kind] = e && e.message ? e.message : String(e);
  }
}

return { ready: true, pcbUuid, links, errors };
`;

/**
 * 获取嘉立创下单页链接（仅在用户明确确认后由宿主调用；流水线与 runDesign 绝不自动调用；严禁调用 place*Order）
 *
 * @param {object} options
 * @param {object} options.driver - packages/lceda driver 实例
 * @param {string} options.projectPath - .eprj3 工程文件绝对路径
 * @param {string[]} [options.kinds=['pcb', 'smt']] - 可选 'pcb' | 'smt' | 'components'
 * @param {number} [options.timeoutMs=120000]
 * @param {boolean} [options.dryRun=false] - 仅验证工程打开、工程树就绪与 PCB 文档就绪，绝不调用下单链接接口
 * @returns {Promise<{ ok: boolean, ready?: boolean, pcbUuid?: string|null, reusedSession?: boolean, links: object, errors: object }>}
 */
async function getOrderLinks({
  driver,
  projectPath,
  kinds = ['pcb', 'smt'],
  timeoutMs = 120_000,
  dryRun = false,
} = {}) {
  const links = {};
  const errors = {};

  if (!driver || typeof driver.open !== 'function' || typeof driver.invoke !== 'function') {
    return {
      ok: false,
      links,
      errors: { _input: '缺少有效的 driver 实例' },
    };
  }
  if (!projectPath || typeof projectPath !== 'string' || !projectPath.trim()) {
    return {
      ok: false,
      links,
      errors: { _input: 'projectPath 不能为空' },
    };
  }

  const validKinds = [];
  if (!dryRun) {
    if (!Array.isArray(kinds) || kinds.length === 0) {
      return {
        ok: false,
        links,
        errors: { _input: 'kinds 必须为非空数组' },
      };
    }
    for (const rawKind of kinds) {
      const k = String(rawKind || '').trim();
      if (!ALLOWED_ORDER_KINDS.has(k)) {
        errors[k || 'unknown'] = `不支持的下单类型: ${rawKind}`;
      } else if (!validKinds.includes(k)) {
        validKinds.push(k);
      }
    }
    if (validKinds.length === 0) {
      return { ok: false, links, errors };
    }
  }

  const targetNorm = normalizeProjectPath(projectPath);
  let sessionId = null;
  let reusedSession = false;
  let ready = false;
  let pcbUuid = null;

  try {
    // 优先复用本应用（origin === 'cli'）已打开同一工程的存活会话，避免重复打开并避免误关用户窗口
    if (typeof driver.sessions === 'function') {
      try {
        const list = await driver.sessions();
        if (Array.isArray(list)) {
          const hit = list.find(
            (s) =>
              s &&
              s.status === 'alive' &&
              s.origin === 'cli' &&
              s.sessionId &&
              normalizeProjectPath(s.path) === targetNorm
          );
          if (hit) {
            sessionId = hit.sessionId;
            reusedSession = true;
          }
        }
      } catch {
        // 查会话列表失败时降级为新开会话
      }
    }

    if (!sessionId) {
      const opened = await driver.open({ path: projectPath.trim(), headless: false });
      sessionId = opened && opened.sessionId ? opened.sessionId : null;
      if (!sessionId) {
        if (dryRun) {
          errors._ready = '打开工程会话失败（未返回 sessionId）';
          return { ok: false, ready: false, pcbUuid: null, reusedSession: false, links, errors };
        }
        for (const k of validKinds) errors[k] = '打开工程会话失败（未返回 sessionId）';
        return { ok: false, links, errors };
      }
    }

    const res = await driver.invoke(sessionId, {
      code: ORDER_LINKS_SCRIPT,
      args: { kinds: validKinds, dryRun: Boolean(dryRun) },
      timeoutMs,
    });
    const payload = (res && res.value) || {};
    ready = Boolean(payload.ready);
    pcbUuid = payload.pcbUuid || null;
    const rawLinks = payload.links || {};
    const rawErrors = payload.errors || {};

    if (dryRun) {
      Object.assign(errors, rawErrors);
      return {
        ok: ready && Object.keys(errors).length === 0,
        ready,
        pcbUuid,
        reusedSession,
        links,
        errors,
      };
    }

    for (const k of validKinds) {
      if (typeof rawLinks[k] === 'string' && rawLinks[k].trim()) {
        links[k] = rawLinks[k].trim();
      } else if (rawErrors[k]) {
        errors[k] = String(rawErrors[k]);
      } else {
        errors[k] = '当前板子不满足下单条件';
      }
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (dryRun) {
      errors._ready = msg;
      return { ok: false, ready: false, pcbUuid: null, reusedSession, links, errors };
    }
    for (const k of validKinds) {
      if (!links[k] && !errors[k]) {
        errors[k] = msg;
      }
    }
  } finally {
    if (sessionId && !reusedSession && typeof driver.close === 'function') {
      try {
        await driver.close(sessionId, { destroy: true });
      } catch {
        // 忽略关闭异常
      }
    }
  }

  const ok = Object.keys(links).length > 0 && Object.keys(errors).length === 0;
  return { ok, ready, pcbUuid, reusedSession, links, errors };
}

module.exports = {
  getOrderLinks,
  ALLOWED_ORDER_KINDS,
  normalizeProjectPath,
};
