'use strict';

const ALLOWED_ORDER_KINDS = new Set(['pcb', 'smt', 'components']);

const ORDER_LINKS_SCRIPT = `
const args = __CLI__.args || {};
const kinds = Array.isArray(args.kinds) ? args.kinds : [];
const links = {};
const errors = {};

if (typeof eda.dmt_Project.waitForReady === 'function') {
  const projReady = await eda.dmt_Project.waitForReady();
  if (!projReady) {
    for (const k of kinds) errors[k] = '工程树未就绪';
    return { links, errors };
  }
}

const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
if (!Array.isArray(pcbs) || pcbs.length === 0) {
  for (const k of kinds) errors[k] = '工程中未找到 PCB 文档';
  return { links, errors };
}

const pcbUuid = pcbs[0].uuid;
const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
if (!tabId) {
  for (const k of kinds) errors[k] = '打开 PCB 文档失败';
  return { links, errors };
}

const ready = await eda.dmt_EditorControl.waitForDocumentReady(tabId, 20000);
if (!ready) {
  for (const k of kinds) errors[k] = '等待 PCB 文档就绪超时';
  return { links, errors };
}

if (typeof eda.dmt_EditorControl.activateDocument === 'function') {
  await eda.dmt_EditorControl.activateDocument(tabId);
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

return { links, errors };
`;

/**
 * 获取嘉立创下单页链接（仅在用户明确确认后由宿主调用；流水线与 runDesign 绝不自动调用；严禁调用 place*Order）
 *
 * @param {object} options
 * @param {object} options.driver - packages/lceda driver 实例
 * @param {string} options.projectPath - .eprj3 工程文件绝对路径
 * @param {string[]} [options.kinds=['pcb', 'smt']] - 可选 'pcb' | 'smt' | 'components'
 * @param {number} [options.timeoutMs=120000]
 * @returns {Promise<{ ok: boolean, links: object, errors: object }>}
 */
async function getOrderLinks({
  driver,
  projectPath,
  kinds = ['pcb', 'smt'],
  timeoutMs = 120_000,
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
  if (!Array.isArray(kinds) || kinds.length === 0) {
    return {
      ok: false,
      links,
      errors: { _input: 'kinds 必须为非空数组' },
    };
  }

  const validKinds = [];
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

  let sessionId = null;
  try {
    const opened = await driver.open({ path: projectPath.trim(), headless: false });
    sessionId = opened && opened.sessionId ? opened.sessionId : null;
    if (!sessionId) {
      for (const k of validKinds) errors[k] = '打开工程会话失败（未返回 sessionId）';
      return { ok: false, links, errors };
    }

    const res = await driver.invoke(sessionId, {
      code: ORDER_LINKS_SCRIPT,
      args: { kinds: validKinds },
      timeoutMs,
    });
    const payload = (res && res.value) || {};
    const rawLinks = payload.links || {};
    const rawErrors = payload.errors || {};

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
    for (const k of validKinds) {
      if (!links[k] && !errors[k]) {
        errors[k] = msg;
      }
    }
  } finally {
    if (sessionId && typeof driver.close === 'function') {
      try {
        await driver.close(sessionId, { destroy: true });
      } catch {
        // 忽略关闭异常
      }
    }
  }

  const ok = Object.keys(links).length > 0 && Object.keys(errors).length === 0;
  return { ok, links, errors };
}

module.exports = {
  getOrderLinks,
  ALLOWED_ORDER_KINDS,
};
