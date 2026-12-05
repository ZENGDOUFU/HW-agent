'use strict';

/**
 * 用户声明式模块库管理（modules-user/ 与 modules-user/drafts/）
 * 负责加载、保存草稿、批准入库、驳回、删除用户模块。
 */

const fs = require('fs');
const path = require('path');
const { ID_PATTERN, validateModuleJson, compileJsonModule } = require('./json-module');

const DEFAULT_USER_DIR = path.resolve(__dirname, '..', '..', 'modules-user');

function getDirs(userDir) {
  const root = userDir ? path.resolve(userDir) : DEFAULT_USER_DIR;
  return {
    root,
    drafts: path.join(root, 'drafts'),
  };
}

function readJsonFilesInDir(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const filePath = path.join(dir, ent.name);
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const json = JSON.parse(raw);
      results.push({ filePath, json });
    } catch (_err) {
      // 损坏的 JSON 文件跳过，避免阻塞其他模块加载
    }
  }
  return results;
}

/**
 * 加载用户模块（默认仅加载已批准的 modules-user/*.json；includeDrafts 时一并加载 drafts/*.json）
 */
function loadUserModules({ userDir, includeDrafts = false, builtinIds } = {}) {
  const { root, drafts } = getDirs(userDir);
  const builtinSet = new Set(builtinIds || []);
  const loaded = [];
  const seenIds = new Set();

  for (const { filePath, json } of readJsonFilesInDir(root)) {
    if (!json || typeof json.id !== 'string' || !ID_PATTERN.test(json.id)) continue;
    if (json.status !== 'approved') continue;
    if (builtinSet.has(json.id) || seenIds.has(json.id)) continue;
    seenIds.add(json.id);
    loaded.push(compileJsonModule(json, { origin: 'user', filePath }));
  }

  if (includeDrafts) {
    for (const { filePath, json } of readJsonFilesInDir(drafts)) {
      if (!json || typeof json.id !== 'string' || !ID_PATTERN.test(json.id)) continue;
      if (builtinSet.has(json.id) || seenIds.has(json.id)) continue;
      seenIds.add(json.id);
      loaded.push(compileJsonModule(json, { origin: 'user', filePath }));
    }
  }

  return loaded;
}

/**
 * 保存草稿到 modules-user/drafts/<id>.json
 */
function saveDraft(json, { userDir, pinTruth, builtinIds } = {}) {
  if (!json || typeof json !== 'object') {
    return { ok: false, errors: ['草稿内容必须是非空对象'] };
  }
  if (typeof json.id !== 'string' || !ID_PATTERN.test(json.id)) {
    return { ok: false, errors: [`id 非法: "${json.id}"`] };
  }
  if (builtinIds && new Set(builtinIds).has(json.id)) {
    return { ok: false, errors: [`id "${json.id}" 与内置模块重名`] };
  }

  const draftObj = {
    ...json,
    status: 'draft',
    updatedAt: new Date().toISOString(),
  };

  const check = validateModuleJson(draftObj, { pinTruth, builtinIds });
  const { drafts } = getDirs(userDir);
  fs.mkdirSync(drafts, { recursive: true });
  const filePath = path.join(drafts, `${draftObj.id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(draftObj, null, 2) + '\n', 'utf8');

  return {
    ok: true,
    id: draftObj.id,
    path: filePath,
    validation: check,
  };
}

/**
 * 批准草稿：校验通过后从 drafts/ 移入 modules-user/，status 改为 approved 并记录批准时间
 */
function approveDraft(id, { userDir, pinTruth, builtinIds } = {}) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return { ok: false, errors: [`id 非法: "${id}"`] };
  }
  const { root, drafts } = getDirs(userDir);
  const draftPath = path.join(drafts, `${id}.json`);
  if (!fs.existsSync(draftPath)) {
    return { ok: false, errors: [`草稿不存在: "${id}"`] };
  }

  let json;
  try {
    json = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`读取草稿 JSON 失败: ${err.message}`] };
  }

  const approvedObj = {
    ...json,
    status: 'approved',
    approvedAt: new Date().toISOString(),
  };
  delete approvedObj.rejectedReason;
  delete approvedObj.rejectedAt;

  const check = validateModuleJson(approvedObj, { pinTruth, builtinIds });
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings };
  }

  fs.mkdirSync(root, { recursive: true });
  const targetPath = path.join(root, `${id}.json`);
  fs.writeFileSync(targetPath, JSON.stringify(approvedObj, null, 2) + '\n', 'utf8');
  fs.unlinkSync(draftPath);

  return {
    ok: true,
    id,
    path: targetPath,
    module: compileJsonModule(approvedObj, { origin: 'user', filePath: targetPath }),
    warnings: check.warnings,
  };
}

/**
 * 驳回草稿：写入 rejected 状态与原因，留在 drafts/ 目录
 */
function rejectDraft(id, reason, { userDir } = {}) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return { ok: false, errors: [`id 非法: "${id}"`] };
  }
  const { drafts } = getDirs(userDir);
  const draftPath = path.join(drafts, `${id}.json`);
  if (!fs.existsSync(draftPath)) {
    return { ok: false, errors: [`草稿不存在: "${id}"`] };
  }

  let json;
  try {
    json = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`读取草稿 JSON 失败: ${err.message}`] };
  }

  const rejectedObj = {
    ...json,
    status: 'rejected',
    rejectedReason: String(reason || '').trim(),
    rejectedAt: new Date().toISOString(),
  };
  fs.writeFileSync(draftPath, JSON.stringify(rejectedObj, null, 2) + '\n', 'utf8');

  return {
    ok: true,
    id,
    path: draftPath,
    status: 'rejected',
    rejectedReason: rejectedObj.rejectedReason,
  };
}

/**
 * 删除已批准的用户模块
 */
function removeUserModule(id, { userDir } = {}) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return { ok: false, errors: [`id 非法: "${id}"`] };
  }
  const { root } = getDirs(userDir);
  const targetPath = path.join(root, `${id}.json`);
  if (!fs.existsSync(targetPath)) {
    return { ok: false, removed: false, errors: [`用户模块不存在: "${id}"`] };
  }
  fs.unlinkSync(targetPath);
  return { ok: true, id, removed: true, path: targetPath };
}

/**
 * 列出所有草稿（含 draft 与 rejected）
 */
function listModuleDrafts({ userDir } = {}) {
  const { drafts } = getDirs(userDir);
  return readJsonFilesInDir(drafts).map(({ filePath, json }) => ({
    id: json.id,
    title: json.title,
    desc: json.desc,
    status: json.status || 'draft',
    rejectedReason: json.rejectedReason || null,
    updatedAt: json.updatedAt || null,
    rejectedAt: json.rejectedAt || null,
    filePath,
  }));
}

/**
 * 列出所有已批准的用户模块
 */
function listUserModules({ userDir, builtinIds } = {}) {
  return loadUserModules({ userDir, includeDrafts: false, builtinIds }).map((m) => ({
    id: m.id,
    title: m.title,
    desc: m.desc,
    source: m.source,
    params: m.params,
    ports: m.ports,
    origin: 'user',
    status: m.status,
    filePath: m.filePath,
  }));
}

module.exports = {
  DEFAULT_USER_DIR,
  loadUserModules,
  saveDraft,
  approveDraft,
  rejectDraft,
  removeUserModule,
  listModuleDrafts,
  listUserModules,
};
