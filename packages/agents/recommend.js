'use strict';

const path = require('node:path');
const {
  RECOMMENDER_STEP1_SYSTEM_PROMPT,
  RECOMMENDER_STEP2_SYSTEM_PROMPT,
  buildRecommenderStep1Prompt,
  buildRecommenderStep2Prompt,
} = require('./prompts/recommender');

const MAX_NEEDS_PER_OPTION = 6;
const MAX_CANDIDATES_PER_NEED = 5;
const MAX_AUTO_IMPORT_MODULES = 3;
const DEFAULT_ASK_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 内置 JS 模块主芯片 LCSC 映射（用于当内置模块 source 未显式写 lcsc 时识别 inLibrary）
 */
const BUILTIN_MODULE_LCSC_HINTS = {
  usb_c_power_in: ['C456012'],
  li_charger_tp4056: ['C16581'],
  battery_connector: ['C131337'],
  power_switch: ['C128955'],
  ne555_astable: ['C90760', 'C46749'],
  ldo_3v3: ['C82942'],
  mcu_ch32v203: ['C3001172'],
  sensor_sht40: ['C2909890'],
  swd_header: ['C124378'],
};

const RECOMMENDER_STEP1_SCHEMA = {
  type: 'object',
  required: ['directions'],
  properties: {
    directions: {
      type: 'array',
      minLength: 1,
      items: {
        type: 'object',
        required: ['id', 'title', 'summary', 'needs'],
        properties: {
          id: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          summary: { type: 'string', minLength: 1 },
          pros: { type: 'array', items: { type: 'string' } },
          cons: { type: 'array', items: { type: 'string' } },
          difficulty: { type: 'string' },
          estCost: { type: 'string' },
          needs: {
            type: 'array',
            minLength: 1,
            items: {
              type: 'object',
              required: ['need', 'query'],
              properties: {
                need: { type: 'string', minLength: 1 },
                query: { type: 'string', minLength: 1 },
                notes: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
};

const RECOMMENDER_STEP2_SCHEMA = {
  type: 'object',
  required: ['options', 'recommendedId'],
  properties: {
    options: {
      type: 'array',
      minLength: 1,
      items: {
        type: 'object',
        required: ['id', 'title', 'summary', 'parts'],
        properties: {
          id: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          summary: { type: 'string', minLength: 1 },
          pros: { type: 'array', items: { type: 'string' } },
          cons: { type: 'array', items: { type: 'string' } },
          difficulty: { type: 'string' },
          estCost: { type: 'string' },
          parts: {
            type: 'array',
            items: {
              type: 'object',
              required: ['need', 'lcsc'],
              properties: {
                need: { type: 'string', minLength: 1 },
                lcsc: { type: 'string', minLength: 2 },
                name: { type: 'string' },
                package: { type: 'string' },
                partClass: { type: 'string' },
              },
            },
          },
        },
      },
    },
    recommendedId: { type: 'string', minLength: 1 },
    reason: { type: 'string' },
  },
};

function normalizeLcsc(id) {
  return String(id || '').trim().toUpperCase();
}

/**
 * 构建“已有模块主芯片 LCSC -> moduleId”索引
 */
function buildLibraryLcscMap(modulesApi, moduleCatalog) {
  const map = new Map();
  const list =
    modulesApi && typeof modulesApi.loadModules === 'function'
      ? modulesApi.loadModules()
      : Array.isArray(moduleCatalog)
        ? moduleCatalog
        : [];

  for (const mod of list) {
    if (!mod || !mod.id) continue;
    // 1. 显式 source.lcsc（声明式模块与部分内置模块）
    if (mod.source && typeof mod.source === 'object' && mod.source.lcsc) {
      const code = normalizeLcsc(mod.source.lcsc);
      if (code && !map.has(code)) {
        map.set(code, mod.id);
      }
    }
    // 2. 声明式模块 components 中的主芯片（refPrefix === 'U'）
    if (Array.isArray(mod.components)) {
      for (const comp of mod.components) {
        if (!comp || !comp.lcsc) continue;
        if (String(comp.refPrefix || '').toUpperCase() === 'U') {
          const code = normalizeLcsc(comp.lcsc);
          if (code && !map.has(code)) {
            map.set(code, mod.id);
          }
        }
      }
    }
    // 3. 内置 JS 模块主芯片提示表
    const hints = BUILTIN_MODULE_LCSC_HINTS[mod.id];
    if (Array.isArray(hints)) {
      for (const h of hints) {
        const code = normalizeLcsc(h);
        if (code && !map.has(code)) {
          map.set(code, mod.id);
        }
      }
    }
  }

  return map;
}

/**
 * 在 AbortSignal 取消时立即拒绝的等待封装
 */
function raceWithAbort(promise, signal, AbortErrorClass) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new AbortErrorClass());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(new AbortErrorClass());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * 包装 modulesApi，使本轮设计可见临时模块（extraModules），但不写入正式库
 */
function withExtraModules(modulesApi, extraModules) {
  if (!Array.isArray(extraModules) || extraModules.length === 0) {
    return modulesApi;
  }
  const extraIds = new Set(extraModules.map((m) => m && m.id).filter(Boolean));
  const mergeOpt = (opt) => {
    const base = opt && typeof opt === 'object' ? opt : {};
    const merged = Array.isArray(base.extraModules)
      ? [...base.extraModules, ...extraModules]
      : [...extraModules];
    return { ...base, extraModules: merged };
  };

  return {
    ...modulesApi,
    listModules: (opt) => {
      const list = modulesApi.listModules(mergeOpt(opt));
      return list.map((m) => (extraIds.has(m.id) ? { ...m, origin: 'temp', isTemp: true } : m));
    },
    loadModules:
      typeof modulesApi.loadModules === 'function'
        ? (opt) => modulesApi.loadModules(mergeOpt(opt))
        : undefined,
    getModule:
      typeof modulesApi.getModule === 'function'
        ? (id, opt) => modulesApi.getModule(id, mergeOpt(opt))
        : undefined,
    validatePlan: (plan, opt) => modulesApi.validatePlan(plan, mergeOpt(opt)),
    expandPlan: (plan, opt) => modulesApi.expandPlan(plan, mergeOpt(opt)),
    prepareModulePartsStandalone:
      typeof modulesApi.prepareModulePartsStandalone === 'function'
        ? (args) => modulesApi.prepareModulePartsStandalone({ ...mergeOpt(), ...(args || {}) })
        : undefined,
    getPinFunctionName:
      typeof modulesApi.getPinFunctionName === 'function'
        ? (lcsc, pin, opt) => modulesApi.getPinFunctionName(lcsc, pin, mergeOpt(opt))
        : undefined,
  };
}

/**
 * 校验第一步输出：每方案 ≤6 个关键器件，id 不重复
 */
function validateStep1Directions(data) {
  const errors = [];
  const seenIds = new Set();
  const dirs = Array.isArray(data?.directions) ? data.directions : [];
  if (dirs.length < 1 || dirs.length > 4) {
    errors.push(`directions 数量应为 2～3 个（当前 ${dirs.length} 个）`);
  }
  for (const d of dirs) {
    if (seenIds.has(d.id)) {
      errors.push(`方案 id 重复: ${d.id}`);
    }
    seenIds.add(d.id);
    if (!Array.isArray(d.needs) || d.needs.length === 0) {
      errors.push(`方案 ${d.id} 缺少关键器件需求 needs`);
    } else if (d.needs.length > MAX_NEEDS_PER_OPTION) {
      errors.push(`方案 ${d.id} 的关键器件需求超过上限（${d.needs.length} > ${MAX_NEEDS_PER_OPTION}）`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验第二步输出：recommendedId 有效，且所有选定器件的 lcsc 必须来自真实候选集
 */
function validateStep2Options(data, candidateMap) {
  const errors = [];
  const options = Array.isArray(data?.options) ? data.options : [];
  const optionIds = new Set(options.map((o) => o && o.id).filter(Boolean));
  if (!optionIds.has(data?.recommendedId)) {
    errors.push(`recommendedId="${data?.recommendedId}" 不在 options 列表中`);
  }

  for (const opt of options) {
    const parts = Array.isArray(opt.parts) ? opt.parts : [];
    for (const p of parts) {
      const code = normalizeLcsc(p.lcsc);
      if (!code || !candidateMap.has(code)) {
        errors.push(
          `方案 "${opt.id}" 中的器件 "${p.need || p.name || ''}" 使用了不在候选列表中的编号 "${p.lcsc}"，请只从 candidates 中选择`
        );
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 选型推荐 + 设计时自动建模主流程（W8 第 1 节）
 */
async function runRecommendation({
  requirement,
  moduleCatalog,
  modulesApi,
  invokeRole,
  driver,
  searchPartsImpl,
  askUser,
  autoAdopt = false,
  askTimeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  autoImportModules = true,
  createModuleFromDatasheetImpl,
  llm,
  roles = {},
  vision,
  rasterizePdf,
  runDir,
  signal,
  emit,
  checkAborted,
  DesignAbortedError,
}) {
  checkAborted(signal);
  emit('recommend', 'running', '选型推荐员正在分析需求并提出方案方向');

  // 1. 第一步：提出 2～3 个方案方向与关键器件需求（每方案 ≤6）
  const step1 = await invokeRole({
    role: 'recommender',
    system: RECOMMENDER_STEP1_SYSTEM_PROMPT,
    buildPrompt: (previousError) =>
      buildRecommenderStep1Prompt({ requirement, moduleCatalog, previousError }),
    schema: RECOMMENDER_STEP1_SCHEMA,
    extraValidate: validateStep1Directions,
  });

  checkAborted(signal);

  // 2. 程序批量搜索真实候选（为减少开会话次数，只开一个 EDA 会话查完关闭）
  const directions = step1.directions;
  const uniqueQueries = [];
  const querySet = new Set();
  for (const dir of directions) {
    for (const need of dir.needs || []) {
      const q = String(need.query || '').trim();
      if (q && !querySet.has(q)) {
        querySet.add(q);
        uniqueQueries.push(q);
      }
    }
  }

  emit('recommend', 'running', `正在嘉立创器件库检索 ${uniqueQueries.length} 类关键器件候选`);

  const searchFn =
    typeof searchPartsImpl === 'function'
      ? searchPartsImpl
      : require('../datasheet').searchParts;

  const libraryLcscMap = buildLibraryLcscMap(modulesApi, moduleCatalog);
  const queryResults = new Map();
  const candidateMap = new Map();

  let sharedSessionId = null;
  const shouldOpenSharedSession =
    typeof searchPartsImpl !== 'function' &&
    driver &&
    typeof driver.open === 'function' &&
    uniqueQueries.length > 0;

  try {
    if (shouldOpenSharedSession) {
      const opened = await driver.open({ headless: true });
      sharedSessionId = opened && opened.sessionId ? opened.sessionId : null;
    }

    for (const q of uniqueQueries) {
      checkAborted(signal);
      let rawList = [];
      try {
        const res = await searchFn({
          driver,
          sessionId: sharedSessionId || undefined,
          query: q,
          limit: MAX_CANDIDATES_PER_NEED,
        });
        rawList = Array.isArray(res) ? res.slice(0, MAX_CANDIDATES_PER_NEED) : [];
      } catch {
        rawList = [];
      }

      const enriched = rawList
        .map((item) => {
          const lcsc = normalizeLcsc(item && item.lcsc);
          if (!lcsc) return null;
          const moduleId = libraryLcscMap.get(lcsc) || null;
          const entry = {
            lcsc,
            name: String(item.name || '').trim(),
            package: String(item.package || '').trim(),
            partClass: String(item.partClass || '').trim(),
            ...(item.manufacturer ? { manufacturer: item.manufacturer } : {}),
            ...(item.stock !== undefined ? { stock: item.stock } : {}),
            ...(item.price !== undefined ? { price: item.price } : {}),
            inLibrary: Boolean(moduleId),
            ...(moduleId ? { moduleId } : {}),
          };
          if (!candidateMap.has(lcsc)) {
            candidateMap.set(lcsc, entry);
          }
          return entry;
        })
        .filter(Boolean);

      queryResults.set(q, enriched);
    }
  } finally {
    if (sharedSessionId && driver && typeof driver.close === 'function') {
      try {
        await driver.close(sharedSessionId, { destroy: true });
      } catch {
        // 忽略关闭异常
      }
    }
  }

  checkAborted(signal);

  const directionsWithCandidates = directions.map((dir) => ({
    ...dir,
    needs: (dir.needs || []).map((n) => ({
      ...n,
      candidates: queryResults.get(String(n.query || '').trim()) || [],
    })),
  }));

  // 3. 第二步：推荐员只能从真实候选中挑选
  emit('recommend', 'running', '选型推荐员正在从真实候选中挑选器件并对比方案');
  const step2 = await invokeRole({
    role: 'recommender',
    system: RECOMMENDER_STEP2_SYSTEM_PROMPT,
    buildPrompt: (previousError) =>
      buildRecommenderStep2Prompt({ requirement, directionsWithCandidates, previousError }),
    schema: RECOMMENDER_STEP2_SCHEMA,
    extraValidate: (data) => validateStep2Options(data, candidateMap),
  });

  checkAborted(signal);

  // 用真实候选数据归一化最终 options
  const normalizedOptions = step2.options.map((opt) => ({
    id: opt.id,
    title: opt.title,
    summary: opt.summary,
    pros: Array.isArray(opt.pros) ? opt.pros : [],
    cons: Array.isArray(opt.cons) ? opt.cons : [],
    difficulty: opt.difficulty || '中等',
    ...(opt.estCost ? { estCost: opt.estCost } : {}),
    parts: (opt.parts || []).map((p) => {
      const code = normalizeLcsc(p.lcsc);
      const real = candidateMap.get(code) || {};
      const moduleId = real.moduleId || libraryLcscMap.get(code) || null;
      return {
        need: p.need,
        lcsc: code,
        name: real.name || p.name || code,
        package: real.package || p.package || '',
        partClass: real.partClass || p.partClass || '',
        inLibrary: Boolean(moduleId),
        ...(moduleId ? { moduleId } : {}),
      };
    }),
  }));

  const recommendedId = step2.recommendedId;
  const reason = step2.reason || '';

  // 4. 等待用户选择（askUser）或自动采用
  let choiceId = recommendedId;
  let adoptedBy = 'default';
  let fallbackReason = null;

  if (autoAdopt === true) {
    choiceId = recommendedId;
    adoptedBy = 'autoAdopt';
  } else if (typeof askUser === 'function') {
    emit('recommend', 'waiting', '已生成选型方案，等待确认选择', {
      options: normalizedOptions,
      recommendedId,
      reason,
    });

    let timeoutHandle = null;
    try {
      const askPromise = Promise.resolve(
        askUser({
          kind: 'recommend',
          title: '请选择硬件方案方向',
          options: normalizedOptions,
          recommendedId,
          timeoutMs: askTimeoutMs,
        })
      );
      const boundedPromise =
        Number(askTimeoutMs) > 0
          ? Promise.race([
              askPromise,
              new Promise((_, reject) => {
                timeoutHandle = setTimeout(() => {
                  reject(new Error(`等待用户选择超时（>${askTimeoutMs}ms）`));
                }, Number(askTimeoutMs));
                if (typeof timeoutHandle.unref === 'function') {
                  timeoutHandle.unref();
                }
              }),
            ])
          : askPromise;
      const answer = await raceWithAbort(boundedPromise, signal, DesignAbortedError);
      checkAborted(signal);

      const picked = answer && typeof answer.choiceId === 'string' ? answer.choiceId.trim() : '';
      const validIds = new Set(normalizedOptions.map((o) => o.id));
      if (picked && validIds.has(picked)) {
        choiceId = picked;
        adoptedBy = 'user';
      } else {
        choiceId = recommendedId;
        adoptedBy = 'fallback';
        fallbackReason = `askUser 返回无效 choiceId（${JSON.stringify(picked)}），已按推荐方案继续`;
      }
    } catch (err) {
      if (err instanceof DesignAbortedError || (signal && signal.aborted)) {
        throw new DesignAbortedError();
      }
      choiceId = recommendedId;
      adoptedBy = 'fallback';
      fallbackReason = `askUser 异常或超时（${err && err.message ? err.message : String(err)}），已按推荐方案继续`;
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  const selectedOption =
    normalizedOptions.find((o) => o.id === choiceId) || normalizedOptions[0];

  emit(
    'recommend',
    'done',
    fallbackReason
      ? `已采用推荐方案「${selectedOption.title}」（${fallbackReason}）`
      : `已选定方案「${selectedOption.title}」（${choiceId}）`,
    {
      choiceId,
      recommendedId,
      adoptedBy,
      ...(fallbackReason ? { fallbackReason } : {}),
    }
  );

  // 5. 自动建模：对选中方案中 inLibrary=false 的器件逐个 createModuleFromDatasheet（上限 3 个）
  const importedModules = [];
  const extraModules = [];
  const unavailableParts = [];
  const skippedParts = [];

  if (autoImportModules !== false && selectedOption) {
    const missingMap = new Map();
    for (const p of selectedOption.parts || []) {
      if (!p.inLibrary && p.lcsc && !missingMap.has(p.lcsc)) {
        missingMap.set(p.lcsc, p);
      }
    }
    const allMissing = [...missingMap.values()];
    const toImport = allMissing.slice(0, MAX_AUTO_IMPORT_MODULES);
    const overflow = allMissing.slice(MAX_AUTO_IMPORT_MODULES);

    for (const p of overflow) {
      skippedParts.push({
        lcsc: p.lcsc,
        name: p.name,
        reason: `超过单次自动建模上限（最多 ${MAX_AUTO_IMPORT_MODULES} 个），请手动到模块库建模`,
      });
      unavailableParts.push({
        lcsc: p.lcsc,
        name: p.name,
        reason: `未自动建模（超过单次上限 ${MAX_AUTO_IMPORT_MODULES} 个）`,
      });
    }

    if (toImport.length > 0) {
      const createModFn =
        typeof createModuleFromDatasheetImpl === 'function'
          ? createModuleFromDatasheetImpl
          : require('./moduleFromDatasheet').createModuleFromDatasheet;

      for (let i = 0; i < toImport.length; i += 1) {
        checkAborted(signal);
        const part = toImport[i];
        const idx = i + 1;
        const total = toImport.length;

        emit(
          'module',
          'running',
          `正在为 ${part.name || part.lcsc}（${part.lcsc}）读手册建模（第 ${idx}/${total} 个）`,
          { lcsc: part.lcsc, name: part.name, index: idx, total }
        );

        try {
          const modRes = await createModFn({
            // createModuleFromDatasheet 的参数名是 query（立创编号或型号），之前误传成 lcsc 导致建模全部失败
            query: part.lcsc,
            lcsc: part.lcsc,
            llm,
            roles: {
              reader: roles.reader || roles.planner,
              reviewerA: roles.reviewerA,
              reviewerB: roles.reviewerB,
            },
            driver,
            vision,
            rasterizePdf,
            signal,
            outDir: path.join(runDir, 'auto-modules'),
            onProgress: (subEvt) => {
              if (!subEvt) return;
              emit(
                'module',
                'running',
                `[${part.lcsc} ${idx}/${total}] ${subEvt.message || subEvt.stage}`,
                {
                  lcsc: part.lcsc,
                  index: idx,
                  total,
                  subStage: subEvt.stage,
                  subStatus: subEvt.status,
                }
              );
            },
          });

          checkAborted(signal);

          const verdict = modRes?.verdict || 'failed';
          const draftId = modRes?.draft?.id || null;

          if (verdict === 'ready' && modRes?.draft) {
            // 编译为本次临时模块，不写入正式库
            let compiled = modRes.draft;
            if (modulesApi && typeof modulesApi.compileJsonModule === 'function') {
              compiled = modulesApi.compileJsonModule(modRes.draft);
            }
            const tempMod = {
              ...compiled,
              origin: 'temp',
              isTemp: true,
              status: 'temp',
            };
            extraModules.push(tempMod);

            // 回填 selectedOption 中该器件的 moduleId 便于 planner 使用
            for (const sp of selectedOption.parts || []) {
              if (sp.lcsc === part.lcsc) {
                sp.moduleId = tempMod.id;
                sp.tempModule = true;
              }
            }

            importedModules.push({
              lcsc: part.lcsc,
              name: part.name,
              draftId,
              moduleId: tempMod.id,
              verdict: 'ready',
              tempModule: true,
            });
            emit(
              'module',
              'done',
              `${part.name || part.lcsc}（${part.lcsc}）建模完成：临时模块（未入库）${tempMod.id}`,
              { lcsc: part.lcsc, verdict: 'ready', draftId, moduleId: tempMod.id, tempModule: true }
            );
          } else {
            const errReason =
              modRes?.error ||
              (verdict === 'needs_fix' ? '草稿审查或试画未通过（needs_fix）' : '自动建模失败');
            importedModules.push({
              lcsc: part.lcsc,
              name: part.name,
              draftId,
              verdict,
              error: errReason,
            });
            unavailableParts.push({
              lcsc: part.lcsc,
              name: part.name,
              reason: errReason,
            });
            emit(
              'module',
              'failed',
              `${part.name || part.lcsc}（${part.lcsc}）自动建模未就绪（${verdict}）：${errReason}`,
              { lcsc: part.lcsc, verdict, draftId, error: errReason }
            );
          }
        } catch (err) {
          if (err instanceof DesignAbortedError || (signal && signal.aborted)) {
            throw new DesignAbortedError();
          }
          const errMsg = err && err.message ? err.message : String(err);
          importedModules.push({
            lcsc: part.lcsc,
            name: part.name,
            draftId: null,
            verdict: 'failed',
            error: errMsg,
          });
          unavailableParts.push({
            lcsc: part.lcsc,
            name: part.name,
            reason: errMsg,
          });
          emit(
            'module',
            'failed',
            `${part.name || part.lcsc}（${part.lcsc}）自动建模异常：${errMsg}`,
            { lcsc: part.lcsc, verdict: 'failed', draftId: null, error: errMsg }
          );
        }
      }
    }
  }

  return {
    recommendation: {
      options: normalizedOptions,
      recommendedId,
      reason,
      choiceId,
      adoptedBy,
      ...(fallbackReason ? { fallbackReason } : {}),
      importedModules,
      ...(skippedParts.length > 0 ? { skippedParts } : {}),
    },
    selectedOption,
    extraModules,
    unavailableParts,
  };
}

module.exports = {
  runRecommendation,
  buildLibraryLcscMap,
  withExtraModules,
  validateStep1Directions,
  validateStep2Options,
  normalizeLcsc,
  RECOMMENDER_STEP1_SCHEMA,
  RECOMMENDER_STEP2_SCHEMA,
  MAX_NEEDS_PER_OPTION,
  MAX_CANDIDATES_PER_NEED,
  MAX_AUTO_IMPORT_MODULES,
  DEFAULT_ASK_TIMEOUT_MS,
};
