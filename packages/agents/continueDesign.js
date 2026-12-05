'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../lceda');
const {
  runPipeline: defaultRunPipeline,
  normalizeProcess,
  orderChecklist,
  estimateCost,
} = require('../core');
const {
  createRoleInvoker,
  executeDesignRound,
  wrapDriverForCleanup,
  checkAborted,
  makeTimestamp,
  collectReworkReasons,
  collectReworkReasonsDetailed,
  classifyReasonText,
  areReworkReasonSetsEqual,
  formatNonDesignStopReason,
  renderDesignReportMarkdown,
  DesignAbortedError,
  DEFAULT_OUT_DIR,
  ALL_STAGES,
} = require('./runDesign');

/**
 * 加载上一次运行结果：支持结果对象或 design-report.json 路径（亦兼容直接传 runDir 目录）
 */
function loadPreviousResult(prev) {
  if (!prev) {
    throw new Error('prev 不能为空：请传入上一次运行结果对象或 design-report.json 路径');
  }

  let raw = null;
  let inferredRunDir = null;

  if (typeof prev === 'string') {
    let targetPath = path.resolve(prev);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`找不到上一次运行报告文件: ${targetPath}`);
    }
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      inferredRunDir = targetPath;
      targetPath = path.join(targetPath, 'design-report.json');
      if (!fs.existsSync(targetPath)) {
        throw new Error(`目录下找不到 design-report.json: ${targetPath}`);
      }
    } else {
      inferredRunDir = path.dirname(targetPath);
    }
    try {
      raw = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    } catch (err) {
      throw new Error(`解析 design-report.json 失败: ${err?.message || String(err)}`);
    }
  } else if (typeof prev === 'object' && !Array.isArray(prev)) {
    raw = prev;
    if (typeof prev.runDir === 'string' && prev.runDir.trim()) {
      inferredRunDir = prev.runDir;
    } else if (typeof prev.reportJsonPath === 'string' && prev.reportJsonPath.trim()) {
      inferredRunDir = path.dirname(prev.reportJsonPath);
    }
  } else {
    throw new Error('prev 必须是运行结果对象或 design-report.json 路径');
  }

  const prevRounds = Array.isArray(raw.rounds) ? raw.rounds : [];
  const lastRound = prevRounds.length > 0 ? prevRounds[prevRounds.length - 1] : null;
  const plan = lastRound?.plan || raw.plan || null;
  const spec = raw.spec || null;
  const ir = raw.ir || null;
  const pipeline = raw.pipeline || null;
  const reviews = raw.reviews || lastRound?.reviews || { a: null, b: null, disagreements: [] };
  const parentRunDir = raw.runDir || inferredRunDir || null;
  let requirement = typeof raw.requirement === 'string' ? raw.requirement : '';
  if (!requirement && typeof raw.reportJsonPath === 'string' && fs.existsSync(raw.reportJsonPath)) {
    try {
      const diskReport = JSON.parse(fs.readFileSync(raw.reportJsonPath, 'utf8'));
      if (typeof diskReport.requirement === 'string') {
        requirement = diskReport.requirement;
      }
    } catch {
      // 忽略补读异常
    }
  }

  return {
    raw,
    requirement,
    parentRunDir,
    spec,
    plan,
    ir,
    pipeline,
    reviews,
    prevRounds,
    lastRound,
  };
}

/**
 * 合并返工意见（去重、过滤空字符串）
 */
function mergeReasons(baseReasons, extraReasons) {
  const seen = new Set();
  const out = [];
  for (const list of [baseReasons, extraReasons]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const text = String(item || '').trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/**
 * 接着返工主入口（W4 第 1 节）
 * 从上一次 runDesign/continueDesign 结果的最后一轮方案出发，接续轮次编号再跑 1~3 轮。
 */
async function continueDesign({
  prev,
  extraRounds = 1,
  extraReasons = [],
  llm,
  roles = {},
  driver: externalDriver,
  modules: injectedModules,
  runPipelineImpl = defaultRunPipeline,
  outDir,
  onProgress,
  signal,
  cleanup = false,
  process: inputProcess,
  maxRetries = 3,
  timeoutMs = 120_000,
  askUser,
  autoAdopt = false,
  autoImportModules = true,
  vision,
  rasterizePdf,
} = {}) {
  const startAll = Date.now();
  const startedAt = new Date().toISOString();
  const ts = makeTimestamp();

  const parsedRounds = Math.floor(Number(extraRounds));
  const effectiveExtraRounds = Number.isFinite(parsedRounds)
    ? Math.max(1, Math.min(3, parsedRounds))
    : 1;

  const baseOutDir = outDir ? path.resolve(outDir) : DEFAULT_OUT_DIR;
  const runDir = path.join(baseOutDir, `${ts}_continue`);
  fs.mkdirSync(runDir, { recursive: true });

  const stageStatus = new Map();
  let currentRound = 1;

  const emit = (stage, status, message, data) => {
    stageStatus.set(stage, status);
    if (typeof onProgress === 'function') {
      const evt = { stage, status, message };
      const mergedData =
        data && typeof data === 'object' && !Array.isArray(data)
          ? { round: currentRound, ...data }
          : { round: currentRound };
      evt.data = mergedData;
      try {
        onProgress(evt);
      } catch {
        // 避免进度回调异常打断主流程
      }
    }
  };

  const calls = [];
  let rounds = [];
  let requirement = '';
  let parentRunDir = null;
  let spec = null;
  let plan = null;
  let ir = null;
  let planWarnings = [];
  let pipeline = null;
  let sim = { circuit: { checks: [], waveformFiles: [], unsupported: [] }, pi: { nets: [] } };
  const reviews = { a: null, b: null, disagreements: [] };
  let errorMsg = null;
  let ok = false;
  let cancelled = false;
  let summary = '失败';
  let stopReason = null;
  let activeRework = null;

  const modulesApi = injectedModules || require('../modules');
  const rawDriver = externalDriver || createDriver({ evidenceDir: path.join(runDir, 'evidence') });
  const { driver: trackedDriver, closeAllSessions } = wrapDriverForCleanup(rawDriver, signal);
  const invokeRole = createRoleInvoker({ llm, roles, calls, maxRetries, timeoutMs, signal });

  try {
    if (typeof llm !== 'function') {
      throw new Error('必须提供 llm 调用函数');
    }

    const loaded = loadPreviousResult(prev);
    const normProc = normalizeProcess(inputProcess !== undefined ? inputProcess : loaded.raw?.process);
    var activeProcess = normProc.process;
    var processWarnings = normProc.warnings;
    var checklist = orderChecklist(activeProcess);
    var recommendation = loaded.raw?.recommendation || null;
    requirement = loaded.requirement;
    parentRunDir = loaded.parentRunDir;
    spec = loaded.spec;
    plan = loaded.plan;
    ir = loaded.ir;
    pipeline = loaded.pipeline;

    if (!requirement || !requirement.trim()) {
      throw new Error('上一次运行结果缺少 requirement，无法接着返工');
    }
    if (!plan) {
      throw new Error('上一次运行结果缺少 plan，无法接着返工');
    }

    // 继承上一次运行的轮次记录，标注来自上一次运行
    rounds = loaded.prevRounds.map((r) => ({ ...r, fromParent: true }));
    const maxPrevRound = rounds.reduce((acc, r) => Math.max(acc, Number(r.round) || 0), 0);
    const startRound = maxPrevRound > 0 ? maxPrevRound + 1 : 2;
    const endRound = startRound + effectiveExtraRounds - 1;
    currentRound = startRound;

    const recommendationContext = recommendation
      ? {
          selectedOption:
            Array.isArray(recommendation.options)
              ? recommendation.options.find((o) => o.id === (recommendation.choiceId || recommendation.recommendedId)) || null
              : null,
          unavailableParts: Array.isArray(recommendation.unavailableParts)
            ? recommendation.unavailableParts
            : [],
          importedModules: Array.isArray(recommendation.importedModules)
            ? recommendation.importedModules
            : [],
        }
      : null;

    // 组装初始返工意见 = 上一轮未解决的意见 + extraReasons
    let prevReasonsDetailed = Array.isArray(loaded.lastRound?.reworkReasonsDetailed)
      ? loaded.lastRound.reworkReasonsDetailed
      : [];
    let prevReasons = Array.isArray(loaded.lastRound?.reworkReasons)
      ? loaded.lastRound.reworkReasons
      : [];
    if (prevReasonsDetailed.length === 0 && prevReasons.length === 0) {
      const lastRevA = loaded.lastRound?.reviews?.a || loaded.reviews?.a;
      const lastRevB = loaded.lastRound?.reviews?.b || loaded.reviews?.b;
      const lastPipeline = loaded.pipeline || (loaded.lastRound ? { passed: loaded.lastRound.pipelineOk, acceptance: loaded.lastRound.acceptance } : null);
      if (lastPipeline || lastRevA || lastRevB) {
        prevReasonsDetailed = collectReworkReasonsDetailed(lastPipeline, lastRevA, lastRevB, {
          recommendationContext,
        });
        prevReasons = prevReasonsDetailed.map((r) => r.text);
      }
    }
    const initialReasons = mergeReasons(prevReasons, extraReasons);
    if (initialReasons.length === 0) {
      initialReasons.push('请复核上一轮方案并根据需求进一步优化');
    }
    const prevCatMap = new Map(prevReasonsDetailed.map((r) => [String(r.text || '').trim(), r.category]));
    const initialDetailed = initialReasons.map((text) => ({
      text,
      category: prevCatMap.get(text) || classifyReasonText(text, { recommendationContext }),
    }));
    const initialDesignReasons = initialDetailed
      .filter((r) => r.category === 'design')
      .map((r) => r.text);
    const initialKnownLimitations = initialDetailed
      .filter((r) => r.category === 'program' || r.category === 'library')
      .map(({ text, category }) => ({ text, category }));

    // 1. 加载模块目录
    emit('requirement', 'running', `正在加载模块目录并准备从第 ${startRound} 轮接着返工`);
    checkAborted(signal);
    const moduleCatalog = modulesApi.listModules();
    emit('requirement', 'done', `已加载 ${moduleCatalog.length} 个已验证模块`, {
      moduleCount: moduleCatalog.length,
      parentRunDir,
    });

    let pendingRework = {
      round: startRound,
      previousPlan: plan,
      previousSpec: spec,
      reasons: initialReasons,
      designReasons: initialDesignReasons,
      knownLimitations: initialKnownLimitations,
    };
    activeRework = pendingRework;
    emit('rework', 'running', `接着上一次运行，准备进入第 ${startRound} 轮返工（${initialReasons.length} 项意见）`, {
      round: startRound,
      reasons: initialReasons,
      designReasons: initialDesignReasons,
      knownLimitations: initialKnownLimitations,
      parentRunDir,
    });

    let prevReworkInternal = initialDetailed;

    for (let round = startRound; round <= endRound; round += 1) {
      checkAborted(signal);
      currentRound = round;

      if (round > startRound) {
        for (const st of ['plan', 'sourcing', 'sim', 'schematic', 'pcb', 'drc', 'export', 'order', 'review']) {
          stageStatus.delete(st);
        }
      }

      const roundRes = await executeDesignRound({
        round,
        isFirstSingleRound: false,
        requirement,
        moduleCatalog,
        recommendationContext,
        pendingRework,
        invokeRole,
        modulesApi,
        runPipelineImpl,
        trackedDriver,
        runDir,
        cleanup,
        process: activeProcess,
        signal,
        emit,
        onReworkSettled: () => {
          activeRework = null;
        },
      });

      spec = roundRes.spec;
      plan = roundRes.plan;
      ir = roundRes.ir;
      planWarnings = roundRes.planWarnings;
      pipeline = roundRes.pipeline;
      sim = roundRes.sim || sim;
      reviews.a = roundRes.reviews.a;
      reviews.b = roundRes.reviews.b;
      reviews.disagreements = roundRes.reviews.disagreements;
      ok = roundRes.ok;
      summary = roundRes.summary;
      if (roundRes.stopReason) {
        stopReason = roundRes.stopReason;
      }
      rounds.push(roundRes.roundRecord);

      // 用户手动 continueDesign 时：若命中 program/library 或与上一轮相同原因，只醒目提示不拦截，仍按用户请求跑完轮次
      if (roundRes.shouldRework) {
        const curDetailed = roundRes.reworkReasonsInternal || [];
        const allNonDesign =
          curDetailed.length > 0 &&
          curDetailed.every((r) => r.category === 'program' || r.category === 'library');
        const repeatedSameReasons =
          Array.isArray(prevReworkInternal) &&
          areReworkReasonSetsEqual(prevReworkInternal, curDetailed);
        if (allNonDesign || repeatedSameReasons) {
          const notice = formatNonDesignStopReason(curDetailed, {
            repeated: repeatedSameReasons && !allNonDesign,
            context: { recommendationContext },
          });
          stopReason = notice;
          roundRes.roundRecord.stopReason = notice;
        }
        prevReworkInternal = curDetailed;
      }

      // 规则同 runDesign：needs_human 停止；任一轮通过即结束；达到用户请求的上限停止
      if (!roundRes.shouldRework || round >= endRound) {
        break;
      }

      checkAborted(signal);
      const nextRound = round + 1;
      const curDetailed = roundRes.reworkReasonsInternal || [];
      const designReasons = curDetailed.filter((r) => r.category === 'design').map((r) => r.text);
      const knownLimitations = curDetailed
        .filter((r) => r.category === 'program' || r.category === 'library')
        .map(({ text, category }) => ({ text, category }));
      pendingRework = {
        round: nextRound,
        previousPlan: plan,
        previousSpec: spec,
        reasons: roundRes.reworkReasons,
        designReasons,
        knownLimitations,
      };
      activeRework = pendingRework;
      emit('rework', 'running', `第 ${round} 轮未通过，准备进入第 ${nextRound} 轮返工（${roundRes.reworkReasons.length} 项意见）`, {
        round: nextRound,
        reasons: roundRes.reworkReasons,
        designReasons,
        knownLimitations,
      });
    }
  } catch (err) {
    ok = false;
    errorMsg = err && err.message ? err.message : String(err);
    if (err instanceof DesignAbortedError || (signal && signal.aborted)) {
      cancelled = true;
      summary = '已取消';
      if (activeRework) {
        emit('rework', 'failed', '已取消', {
          round: activeRework.round,
          reasons: activeRework.reasons,
        });
        activeRework = null;
      }
      for (const st of ALL_STAGES) {
        const cur = stageStatus.get(st);
        if (cur === 'running') {
          emit(st, 'failed', '已取消');
        } else if (!cur) {
          emit(st, 'skipped', '已取消');
        }
      }
    } else {
      summary = '失败';
    }
  } finally {
    await closeAllSessions();
  }

  const previews = {
    schematicPng: pipeline?.previews?.schematicPng || null,
    pcbPng: pipeline?.previews?.pcbPng || null,
    ...(pipeline?.previews?.errors ? { errors: pipeline.previews.errors } : {}),
  };
  const projectPath = !cleanup && pipeline?.project?.eprj3Path ? pipeline.project.eprj3Path : null;

  const finalProc = activeProcess || normalizeProcess(inputProcess).process;
  const finalChecklist = checklist || orderChecklist(finalProc);
  const cost = pipeline?.cost || estimateCost({ process: finalProc, ir, parts: pipeline?.parts });

  const totalDurationMs = Date.now() - startAll;
  const reportObj = {
    ok,
    summary,
    startedAt,
    totalDurationMs,
    requirement,
    runDir,
    parentRunDir,
    process: finalProc,
    processWarnings: processWarnings || [],
    cost,
    orderChecklist: finalChecklist,
    recommendation: typeof recommendation !== 'undefined' ? recommendation : null,
    spec,
    plan,
    planWarnings,
    ir,
    calls,
    pipeline,
    sim,
    reviews,
    rounds,
    previews,
    projectPath,
    stopReason,
    error: errorMsg,
  };

  const reportJsonPath = path.join(runDir, 'design-report.json');
  const reportPath = path.join(runDir, 'design-report.md');
  fs.writeFileSync(reportJsonPath, JSON.stringify(reportObj, null, 2), 'utf8');
  fs.writeFileSync(reportPath, renderDesignReportMarkdown(reportObj), 'utf8');

  const result = {
    ok,
    cancelled,
    requirement,
    runDir,
    parentRunDir,
    process: finalProc,
    processWarnings: processWarnings || [],
    cost,
    orderChecklist: finalChecklist,
    recommendation: typeof recommendation !== 'undefined' ? recommendation : null,
    spec,
    plan,
    planWarnings,
    ir,
    reviews,
    pipeline,
    sim,
    rounds,
    previews,
    projectPath,
    calls,
    reportPath,
    reportJsonPath,
    summary,
    stopReason,
  };
  if (errorMsg) {
    result.error = errorMsg;
  }
  return result;
}

module.exports = {
  continueDesign,
  loadPreviousResult,
  mergeReasons,
};
