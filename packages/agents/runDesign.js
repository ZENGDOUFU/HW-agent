'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../lceda');
const {
  runPipeline: defaultRunPipeline,
  runCircuitSim,
  normalizeProcess,
  orderChecklist,
  estimateCost,
} = require('../core');
const {
  extractJson,
  validateSchema,
  PLANNER_SCHEMA,
  SOURCER_SCHEMA,
  REVIEWER_SCHEMA,
} = require('./json');
const { PLANNER_SYSTEM_PROMPT, buildPlannerPrompt } = require('./prompts/planner');
const { SOURCER_SYSTEM_PROMPT, buildSourcerPrompt } = require('./prompts/sourcer');
const { REVIEWER_SYSTEM_PROMPT, buildReviewerPrompt } = require('./prompts/reviewer');
const { runRecommendation, withExtraModules } = require('./recommend');

const DEFAULT_OUT_DIR = path.resolve(__dirname, '..', '..', 'runs');
const DEFAULT_MODEL_LABEL = '(执行者默认)';
const PIN_REF_REGEX = /\b([A-Z]{1,3}\d+)\.([A-Za-z0-9_]+)\b/g;
const SHORT_CIRCUIT_REGEX = /短接|短路|同网|连在一起|钳位|直连|接在同一|合并到同一/;
const DISCONNECT_REGEX = /断开|未连接|没有连接|没连|不在同一|未接入|悬空|开路/;

function makeTimestamp() {
  return new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
}

/**
 * 解析 llm 返回值：兼容纯字符串或 { text, model } 对象
 */
function normalizeLlmResult(raw, fallbackModel) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const text = typeof raw.text === 'string' ? raw.text : '';
    const model =
      typeof raw.model === 'string' && raw.model.trim()
        ? raw.model.trim()
        : fallbackModel || DEFAULT_MODEL_LABEL;
    return { text, model };
  }
  return {
    text: typeof raw === 'string' ? raw : String(raw ?? ''),
    model: fallbackModel || DEFAULT_MODEL_LABEL,
  };
}

/**
 * 自动核对审查员的 issues 与电路 IR 是否一致，防护明显幻觉/误报
 * 原则：自动核对绝不能把结论往“通过”方向改。
 * - 只把“在 IR 中真实存在的位号”的引用当作可核对引用（避免把 PH2.0、TP4056 等型号文字误判为位号）；
 * - 引用了不存在位号的问题不自动降级，保留计入结论；
 * - 只有一种情况允许标“与 IR 不符”：问题声称两个确实存在的引脚同网/短接而 IR 中它们不同网
 *   （或反之声称断开/未连接而 IR 中它们同网）；
 * - 每条被标不符的问题同时设置 mismatch: true，保留 tag 与 mismatchReason；
 * - 若某审查员原判 fail 且全部问题均被标不符，则该审查员结论改为 needs_human（需人工确认），绝不改为 pass。
 */
function verifyReviewIssuesAgainstIr(review, ir) {
  if (!review || typeof review !== 'object') return review;
  const rawIssues = Array.isArray(review.issues) ? review.issues : [];
  if (!ir || !Array.isArray(ir.components) || !Array.isArray(ir.nets)) {
    return {
      ...review,
      effectiveVerdict: review.verdict,
      validIssues: rawIssues,
      mismatchedIssues: [],
    };
  }

  const compRefs = new Set(ir.components.map((c) => c.ref));
  const pinToNet = new Map();
  for (const net of ir.nets) {
    for (const p of net.pins || []) {
      pinToNet.set(String(p).trim(), net.name);
    }
  }

  const validIssues = [];
  const mismatchedIssues = [];

  for (const issue of rawIssues) {
    const textForPins = `${issue.where || ''} ${issue.problem || ''}`;
    const knownPinRefs = [];
    const unknownRefs = [];
    const seen = new Set();
    let m;
    PIN_REF_REGEX.lastIndex = 0;
    while ((m = PIN_REF_REGEX.exec(textForPins)) !== null) {
      const ref = m[1];
      const pin = m[2];
      const full = `${ref}.${pin}`;
      if (seen.has(full)) continue;
      seen.add(full);
      if (compRefs.has(ref)) {
        knownPinRefs.push({ ref, pin, full });
      } else if (pin !== '0') {
        // 排除 PH2.0 这类以 .0 结尾的间距/型号文字；其余不存在位号仅作附注，不自动降级
        unknownRefs.push(full);
      }
    }

    const reasons = [];
    const connectedPins = knownPinRefs.filter(({ full }) => pinToNet.has(full));
    if (connectedPins.length >= 2) {
      const netSet = new Set(connectedPins.map(({ full }) => pinToNet.get(full)));
      if (SHORT_CIRCUIT_REGEX.test(textForPins) && netSet.size > 1) {
        const detail = connectedPins.map(({ full }) => `${full}∈${pinToNet.get(full)}`).join('，');
        reasons.push(`声称同网/短接的引脚实际分布在不同网络（${detail}）`);
      } else if (DISCONNECT_REGEX.test(textForPins) && netSet.size === 1) {
        const netName = [...netSet][0];
        const detail = connectedPins.map(({ full }) => full).join('、');
        reasons.push(`声称断开/未连接的引脚实际同在网络 ${netName}（${detail}）`);
      }
    }

    if (reasons.length > 0) {
      mismatchedIssues.push({
        ...issue,
        mismatch: true,
        tag: '与 IR 不符（自动核对）',
        mismatchReason: reasons.join('；'),
      });
    } else if (unknownRefs.length > 0) {
      validIssues.push({
        ...issue,
        note: `引用位号未在 IR 中找到（${unknownRefs.join('、')}），已保留计入结论`,
      });
    } else {
      validIssues.push(issue);
    }
  }

  // 若原判 fail 且全部 issue 均与 IR 不符，绝不改为 pass，而是改为需人工确认（needs_human）
  const effectiveVerdict =
    review.verdict === 'fail' && rawIssues.length > 0 && validIssues.length === 0
      ? 'needs_human'
      : review.verdict;

  return {
    ...review,
    effectiveVerdict,
    validIssues,
    mismatchedIssues,
  };
}

class DesignAbortedError extends Error {
  constructor(message = '设计任务已取消') {
    super(message);
    this.name = 'DesignAbortedError';
    this.code = 'ABORTED';
  }
}

function checkAborted(signal) {
  if (signal && signal.aborted) {
    throw new DesignAbortedError();
  }
}

/**
 * 包装 driver 以追踪本次 runDesign 打开的 EDA 会话，取消或异常退出时尽力关闭
 */
function wrapDriverForCleanup(rawDriver, signal) {
  if (!rawDriver) {
    return { driver: null, closeAllSessions: async () => {} };
  }
  const activeSessions = new Set();

  const closeAllSessions = async () => {
    const ids = Array.from(activeSessions);
    activeSessions.clear();
    for (const sid of ids) {
      try {
        if (typeof rawDriver.close === 'function') {
          await rawDriver.close(sid, { destroy: true });
        }
      } catch {
        // 尽力清理，忽略关闭异常
      }
    }
  };

  if (signal) {
    if (signal.aborted) {
      void closeAllSessions();
    } else {
      signal.addEventListener(
        'abort',
        () => {
          void closeAllSessions();
        },
        { once: true }
      );
    }
  }

  const wrapped = Object.create(rawDriver);
  wrapped.open = async (...args) => {
    checkAborted(signal);
    const res = await rawDriver.open(...args);
    if (res && res.sessionId) {
      activeSessions.add(res.sessionId);
    }
    if (signal && signal.aborted) {
      await closeAllSessions();
      throw new DesignAbortedError();
    }
    return res;
  };
  wrapped.close = async (sessionId, ...rest) => {
    activeSessions.delete(sessionId);
    return rawDriver.close(sessionId, ...rest);
  };

  return { driver: wrapped, closeAllSessions };
}

/**
 * 归一化 issue 文本用于比较两位审查员的问题是否重合
 */
function normalizeIssueKey(issue) {
  const where = String(issue?.where || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
  const problem = String(issue?.problem || '')
    .trim()
    .toLowerCase()
    .replace(/[\s，。、；：！？,.!?;:()（）\[\]【】]/g, '');
  return { where, problem };
}

function issuesMatch(a, b) {
  const ka = normalizeIssueKey(a);
  const kb = normalizeIssueKey(b);
  if (!ka.where || !kb.where) return ka.problem === kb.problem && ka.problem.length > 0;
  if (ka.where !== kb.where) return false;
  if (ka.problem === kb.problem) return true;
  if (ka.problem.length >= 4 && kb.problem.includes(ka.problem)) return true;
  if (kb.problem.length >= 4 && ka.problem.includes(kb.problem)) return true;
  return false;
}

/**
 * 计算两位审查员的结论与问题分歧
 */
function computeDisagreements(reviewA, reviewB) {
  const disagreements = [];
  if (!reviewA || !reviewB) return disagreements;

  const verdictA = reviewA.effectiveVerdict || reviewA.verdict;
  const verdictB = reviewB.effectiveVerdict || reviewB.verdict;

  if (verdictA !== verdictB) {
    disagreements.push({
      type: 'verdict_mismatch',
      a: verdictA,
      b: verdictB,
      message: `两位审查员结论不一致：审查员 A 为 ${verdictA}，审查员 B 为 ${verdictB}`,
    });
  }

  const issuesA = Array.isArray(reviewA.validIssues)
    ? reviewA.validIssues
    : Array.isArray(reviewA.issues)
      ? reviewA.issues
      : [];
  const issuesB = Array.isArray(reviewB.validIssues)
    ? reviewB.validIssues
    : Array.isArray(reviewB.issues)
      ? reviewB.issues
      : [];

  for (const ia of issuesA) {
    const matched = issuesB.some((ib) => issuesMatch(ia, ib));
    if (!matched) {
      disagreements.push({
        type: 'only_in_a',
        issue: ia,
        message: `仅审查员 A 提出：[${ia.severity}] ${ia.where} — ${ia.problem}`,
      });
    }
  }

  for (const ib of issuesB) {
    const matched = issuesA.some((ia) => issuesMatch(ia, ib));
    if (!matched) {
      disagreements.push({
        type: 'only_in_b',
        issue: ib,
        message: `仅审查员 B 提出：[${ib.severity}] ${ib.where} — ${ib.problem}`,
      });
    }
  }

  return disagreements;
}

const PROGRAM_ACCEPTANCE_ITEM_REGEX = /工艺匹配|DFM|自动布线|PCB\s*布线|布线|导出文件|导出|建模|仿真/i;
const CURRENT_CHECK_ITEM_REGEX = /走线载流/;
const TRACE_WIDTH_EVIDENCE_REGEX = /线宽|走线|width|mm|mil|载流|不足|过窄/i;
const PROGRAM_TEXT_REGEX =
  /DFM|工艺匹配|线宽(不足|过窄|违规|不符合|不满足)|走线(宽度|线宽)|自动布线(失败|不采用|未采用|规则)|PCB\s*布线失败|导出失败|建模失败|仿真未执行|工具(限制|缺陷|bug)|程序(限制|缺陷|bug)/i;
const LIBRARY_TEXT_REGEX =
  /模块库.{0,12}(没有|无|缺少|不存在|未收录|不可用)|(没有|无|缺少)可用模块|自动建模.{0,10}(失败|不可用)|需(要)?.{0,8}建模|去模块库.{0,16}建模|未入库/;
const CORE_MISSING_TEXT_REGEX = /核心功能缺失|核心需求未满足|缺少.{0,12}(Wi-?Fi|蓝牙|BLE|LoRa|GPS|以太网|CAN|RS485|OLED|屏幕|无线)/i;

/**
 * 归一化单条返工原因，用于跨轮次比较失败原因集合是否相同
 */
function normalizeReworkReasonKey(entry) {
  if (entry && typeof entry === 'object' && typeof entry.key === 'string' && entry.key) {
    return entry.key;
  }
  const text = typeof entry === 'string' ? entry : String(entry?.text || '');
  return text
    .replace(/^审查员\s*[AB]\s*/, 'rev:')
    .replace(/（建议：[^）]*）/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s，。、；：！？,.!?;:()（）\[\]【】"'`]/g, '');
}

/**
 * 比较两轮失败原因集合（按归一键去重）是否完全相同
 */
function areReworkReasonSetsEqual(prevReasons, nextReasons) {
  if (!Array.isArray(prevReasons) || !Array.isArray(nextReasons)) return false;
  if (prevReasons.length === 0 || nextReasons.length === 0) return false;
  const setA = new Set(prevReasons.map(normalizeReworkReasonKey).filter(Boolean));
  const setB = new Set(nextReasons.map(normalizeReworkReasonKey).filter(Boolean));
  if (setA.size === 0 || setA.size !== setB.size) return false;
  for (const k of setA) {
    if (!setB.has(k)) return false;
  }
  return true;
}

/**
 * 判断单条 W1 验收失败项的分类
 */
function classifyAcceptanceFailure(row) {
  const item = String(row?.item || '').trim();
  const evidence = String(row?.evidence || '').trim();
  if (PROGRAM_ACCEPTANCE_ITEM_REGEX.test(item)) {
    return 'program';
  }
  if (CURRENT_CHECK_ITEM_REGEX.test(item) && TRACE_WIDTH_EVIDENCE_REGEX.test(evidence)) {
    return 'program';
  }
  if (PROGRAM_TEXT_REGEX.test(`${item} ${evidence}`)) {
    return 'program';
  }
  return 'design';
}

/**
 * 判断单条审查员问题的分类（规则以确定性判断为主，拿不准归 design）
 */
function classifyReviewerIssue(issue, context = {}) {
  const text = `${issue?.where || ''} ${issue?.problem || ''} ${issue?.suggestion || ''}`;
  const unavailableParts = Array.isArray(context?.recommendationContext?.unavailableParts)
    ? context.recommendationContext.unavailableParts
    : [];

  // 1. 明确命中模块库缺失 / 自动建模不可用
  if (LIBRARY_TEXT_REGEX.test(text)) {
    return 'library';
  }
  if (unavailableParts.length > 0) {
    const mentionsUnavailable = unavailableParts.some((u) => {
      const name = String(u?.name || '').trim();
      const lcsc = String(u?.lcsc || '').trim();
      return (name && text.includes(name)) || (lcsc && text.includes(lcsc));
    });
    if (mentionsUnavailable || CORE_MISSING_TEXT_REGEX.test(text)) {
      return 'library';
    }
  }

  // 2. 明确命中程序/工具层面问题
  if (PROGRAM_TEXT_REGEX.test(text)) {
    return 'program';
  }

  // 3. 拿不准一律归 design
  return 'design';
}

/**
 * 兼容外部纯文本原因（如 continueDesign 继承旧报告或 extraReasons）的分类
 */
function classifyReasonText(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) return 'design';
  const w1Match = raw.match(/^W1\s*验收失败[：:]\s*([^（(]+)(?:[（(]([^）)]*)[）)])?/);
  if (w1Match) {
    return classifyAcceptanceFailure({ item: w1Match[1], evidence: w1Match[2] || '' });
  }
  if (/^W1\s*流水线未通过/.test(raw)) {
    if (PROGRAM_TEXT_REGEX.test(raw) || /布线|导出|建模|仿真|超时|timeout|驱动|CLI/i.test(raw)) {
      return 'program';
    }
    return 'design';
  }
  return classifyReviewerIssue({ where: '', problem: raw, suggestion: '' }, context);
}

/**
 * 整理本轮需要触发返工的带分类原因列表：
 * 返回 [{ text, category, key }]
 */
function collectReworkReasonsDetailed(pipeline, reviewA, reviewB, context = {}) {
  const detailed = [];

  const acceptance = Array.isArray(pipeline?.acceptance) ? pipeline.acceptance : [];
  const failedAcceptance = acceptance.filter((row) => row && row.status === '失败');
  for (const row of failedAcceptance) {
    const text = `W1 验收失败：${row.item}（${row.evidence || '无依据'}）`;
    const category = classifyAcceptanceFailure(row);
    const key = `w1:${normalizeReworkReasonKey(row.item)}:${normalizeReworkReasonKey(row.evidence || '')}`;
    detailed.push({ text, category, key });
  }
  if ((!pipeline || !pipeline.passed) && failedAcceptance.length === 0) {
    const errText = pipeline?.error || '未知原因';
    const text = `W1 流水线未通过：${errText}`;
    const category = classifyReasonText(text, context);
    const key = `w1:pipeline:${normalizeReworkReasonKey(errText)}`;
    detailed.push({ text, category, key });
  }

  const addReviewerIssues = (label, rev) => {
    if (!rev) return;
    const valid = Array.isArray(rev.validIssues)
      ? rev.validIssues
      : Array.isArray(rev.issues)
        ? rev.issues
        : [];
    const severe = valid.filter(
      (i) => i && !i.mismatch && (i.severity === 'high' || i.severity === 'medium')
    );
    for (const issue of severe) {
      const text = `${label} [${issue.severity}] ${issue.where}：${issue.problem}${issue.suggestion ? `（建议：${issue.suggestion}）` : ''}`;
      const category = classifyReviewerIssue(issue, context);
      const key = `rev:${normalizeReworkReasonKey(issue.where)}:${normalizeReworkReasonKey(issue.problem)}`;
      detailed.push({ text, category, key });
    }
    const eff = rev.effectiveVerdict || rev.verdict;
    if (eff === 'fail' && severe.length === 0) {
      const summaryText = rev.summary || '请复核方案与连接';
      const text = `${label} 判定未通过（fail）：${summaryText}`;
      const category = classifyReviewerIssue({ where: '', problem: summaryText, suggestion: '' }, context);
      const key = `rev:fail:${normalizeReworkReasonKey(summaryText)}`;
      detailed.push({ text, category, key });
    }
  };

  addReviewerIssues('审查员 A', reviewA);
  addReviewerIssues('审查员 B', reviewB);

  return detailed;
}

/**
 * 根据带分类的返工原因生成建议动作列表
 */
function buildSuggestedActions(detailedReasons, context = {}) {
  const actions = [];
  const addAction = (a) => {
    if (a && !actions.includes(a)) actions.push(a);
  };
  const unavailableParts = Array.isArray(context?.recommendationContext?.unavailableParts)
    ? context.recommendationContext.unavailableParts
    : [];

  for (const r of detailedReasons || []) {
    const txt = String(r?.text || '');
    if (r?.category === 'library') {
      if (unavailableParts.length > 0) {
        const names = unavailableParts.map((u) => u.name || u.lcsc).filter(Boolean).join('、');
        if (names) {
          addAction(`去模块库为 ${names} 建模`);
        } else {
          addAction('去模块库补充缺失功能的已验证模块');
        }
      } else {
        addAction('去模块库补充缺失功能的已验证模块');
      }
    } else if (r?.category === 'program') {
      if (/DFM|工艺匹配|线宽|走线载流/i.test(txt)) {
        addAction('DFM 线宽需修复布线规则');
      } else if (/布线/.test(txt)) {
        addAction('检查并修复 PCB 自动布线程序');
      } else if (/导出/.test(txt)) {
        addAction('检查并修复导出流程（Gerber/BOM/坐标）');
      } else if (/建模/.test(txt)) {
        addAction('检查并修复自动建模流程');
      } else if (/仿真/.test(txt)) {
        addAction('检查仿真引擎配置与执行环境');
      } else {
        addAction('排查并修复程序或工具层面问题');
      }
    }
  }
  return actions;
}

/**
 * 格式化因 program/library 或连续两轮相同原因停止返工的说明
 */
function formatNonDesignStopReason(detailedReasons, { repeated = false, context = {} } = {}) {
  const summaryItems = (detailedReasons || []).map((r) => `[${r.category}] ${r.text}`).join('；');
  const actions = buildSuggestedActions(detailedReasons, context);
  if (repeated && actions.length === 0) {
    actions.push('人工核对需求与方案，或补充具体修改指令后使用 continueDesign 继续');
  }
  const prefix = repeated
    ? '连续两轮失败原因相同，以下问题需要修改程序或扩充模块库，继续让 AI 返工无法解决：'
    : '以下问题需要修改程序或扩充模块库，继续让 AI 返工无法解决：';
  const actionSuffix = actions.length > 0 ? `；建议动作：${actions.join('；')}` : '';
  return `${prefix}${summaryItems}${actionSuffix}`;
}

/**
 * 整理本轮需要触发返工的原因列表（纯文本，向后兼容）：
 * - W1 验收表中所有状态为“失败”的项（若 pipeline 失败但无失败项，附 pipeline.error）
 * - 两位审查员中未被标 mismatch 的 high / medium 严重度问题
 * - 若某审查员 effectiveVerdict === 'fail' 但无 high/medium 问题，补一条兜底说明
 */
function collectReworkReasons(pipeline, reviewA, reviewB, context = {}) {
  return collectReworkReasonsDetailed(pipeline, reviewA, reviewB, context).map((r) => r.text);
}

/**
 * 对比两轮模块方案（prevPlan → nextPlan），返回可读的 diff 摘要列表
 */
function diffPlans(prevPlan, nextPlan) {
  const changes = [];
  if (!prevPlan || !nextPlan) return changes;

  // 板框变更
  const pb = prevPlan.board || {};
  const nb = nextPlan.board || {};
  if (pb.widthMm !== nb.widthMm || pb.heightMm !== nb.heightMm || (pb.layers || 2) !== (nb.layers || 2)) {
    changes.push(
      `板框调整：${pb.widthMm}×${pb.heightMm}mm(${pb.layers || 2}层) → ${nb.widthMm}×${nb.heightMm}mm(${nb.layers || 2}层)`
    );
  }

  // 模块增删与参数变更
  const prevMods = new Map((prevPlan.modules || []).map((m) => [m.inst, m]));
  const nextMods = new Map((nextPlan.modules || []).map((m) => [m.inst, m]));

  for (const [inst, nm] of nextMods.entries()) {
    if (!prevMods.has(inst)) {
      changes.push(`新增模块：${inst}（${nm.id}，params=${JSON.stringify(nm.params || {})}）`);
    } else {
      const pm = prevMods.get(inst);
      if (pm.id !== nm.id) {
        changes.push(`替换模块：${inst}（${pm.id} → ${nm.id}）`);
      } else {
        const pParams = JSON.stringify(pm.params || {});
        const nParams = JSON.stringify(nm.params || {});
        if (pParams !== nParams) {
          changes.push(`修改参数：${inst}（${nm.id}）${pParams} → ${nParams}`);
        }
      }
    }
  }
  for (const [inst, pm] of prevMods.entries()) {
    if (!nextMods.has(inst)) {
      changes.push(`删除模块：${inst}（${pm.id}）`);
    }
  }

  // 连接增删
  const connKey = (c) => `${c.from} -> ${c.to}`;
  const prevConns = new Set((prevPlan.connections || []).map(connKey));
  const nextConns = new Set((nextPlan.connections || []).map(connKey));
  for (const k of nextConns) {
    if (!prevConns.has(k)) changes.push(`新增连接：${k}`);
  }
  for (const k of prevConns) {
    if (!nextConns.has(k)) changes.push(`删除连接：${k}`);
  }

  return changes;
}

/**
 * 渲染中文设计报告 Markdown
 */
function renderDesignReportMarkdown(report) {
  const lines = [];
  lines.push(`# 硬件自动设计报告：${report.plan?.name || '未命名工程'}`);
  lines.push('');
  lines.push(`- **运行时间**：${report.startedAt}`);
  lines.push(`- **总耗时**：${report.totalDurationMs} ms`);
  if (report.parentRunDir) {
    lines.push(`- **父运行目录**：\`${report.parentRunDir}\``);
  }
  lines.push(`- **总结论**：${report.summary}`);
  if (report.stopReason) {
    lines.push('');
    lines.push(`> ⚠️ **返工停止 / 人工介入提示**：${report.stopReason}`);
  }
  if (report.error) {
    lines.push(`- **错误信息**：${report.error}`);
  }
  lines.push('');

  lines.push('## 1. 用户需求');
  lines.push('');
  lines.push(report.requirement || '（无）');
  lines.push('');

  if (report.recommendation && Array.isArray(report.recommendation.options) && report.recommendation.options.length > 0) {
    const rec = report.recommendation;
    lines.push('## 选型推荐');
    lines.push('');
    lines.push(`- **推荐方案**：\`${rec.recommendedId || ''}\`${rec.reason ? ` — ${rec.reason}` : ''}`);
    lines.push(
      `- **最终选择**：\`${rec.choiceId || rec.recommendedId || ''}\`（方式：${rec.adoptedBy || 'default'}${rec.fallbackReason ? `；说明：${rec.fallbackReason}` : ''}）`
    );
    lines.push('');
    for (const opt of rec.options) {
      const marks = [];
      if (opt.id === rec.recommendedId) marks.push('推荐');
      if (opt.id === rec.choiceId) marks.push('已选定');
      const markText = marks.length > 0 ? `【${marks.join(' / ')}】` : '';
      lines.push(`### ${opt.title || opt.id}（\`${opt.id}\`）${markText}`);
      lines.push('');
      if (opt.summary) lines.push(`- **简介**：${opt.summary}`);
      if (opt.estCost) lines.push(`- **粗估成本**：${opt.estCost}`);
      if (opt.difficulty) lines.push(`- **难度**：${opt.difficulty}`);
      if (Array.isArray(opt.pros) && opt.pros.length > 0) {
        lines.push(`- **优点**：${opt.pros.join('；')}`);
      }
      if (Array.isArray(opt.cons) && opt.cons.length > 0) {
        lines.push(`- **缺点**：${opt.cons.join('；')}`);
      }
      if (Array.isArray(opt.parts) && opt.parts.length > 0) {
        lines.push('');
        lines.push('| 需求 | 型号 | 立创编号 | 封装 | 库类型 | 模块库状态 |');
        lines.push('|---|---|---|---|---|---|');
        for (const p of opt.parts) {
          const libStatus = p.inLibrary
            ? `已有（\`${p.moduleId || ''}\`）`
            : p.tempModule && p.moduleId
              ? `临时模块（未入库：\`${p.moduleId}\`）`
              : '需要建模';
          lines.push(
            `| ${p.need || '-'} | ${p.name || '-'} | ${p.lcsc || '-'} | ${p.package || '-'} | ${p.partClass || '-'} | ${libStatus} |`
          );
        }
      }
      lines.push('');
    }

    if (Array.isArray(rec.importedModules) && rec.importedModules.length > 0) {
      lines.push('### 自动建模结论');
      lines.push('');
      lines.push('| 立创编号 | 器件名称 | 结论 | 草稿 / 临时模块 | 说明 |');
      lines.push('|---|---|---|---|---|');
      for (const m of rec.importedModules) {
        const modLabel =
          m.verdict === 'ready' && m.moduleId
            ? `\`${m.moduleId}\`（临时模块，未入库）`
            : m.draftId
              ? `\`${m.draftId}\``
              : '-';
        lines.push(
          `| ${m.lcsc || '-'} | ${m.name || '-'} | ${m.verdict || '-'} | ${modLabel} | ${m.error || (m.verdict === 'ready' ? '已作为本次临时模块加入方案' : '')} |`
        );
      }
      lines.push('');
    }

    if (Array.isArray(rec.skippedParts) && rec.skippedParts.length > 0) {
      lines.push('### 未自动建模器件（超出单次上限）');
      lines.push('');
      for (const s of rec.skippedParts) {
        lines.push(`- ${s.name || s.lcsc}（${s.lcsc}）：${s.reason}`);
      }
      lines.push('');
    }
  }

  if (report.spec) {
    lines.push('## 2. 设计规格（Spec）与模块方案');
    lines.push('');
    lines.push(`- **摘要**：${report.spec.summary || ''}`);
    if (report.spec.power) lines.push(`- **供电**：${report.spec.power}`);
    if (Array.isArray(report.spec.features) && report.spec.features.length > 0) {
      lines.push(`- **功能点**：${report.spec.features.join('、')}`);
    }
    if (report.plan?.board) {
      lines.push(
        `- **板框**：${report.plan.board.widthMm} × ${report.plan.board.heightMm} mm（${report.plan.board.layers || 2} 层）`
      );
    }
    lines.push('');
  }

  if (report.plan && Array.isArray(report.plan.modules)) {
    lines.push('### 模块清单');
    lines.push('');
    lines.push('| 实例名 | 模块 ID | 参数 |');
    lines.push('|---|---|---|');
    for (const m of report.plan.modules) {
      lines.push(`| ${m.inst} | \`${m.id}\` | \`${JSON.stringify(m.params || {})}\` |`);
    }
    lines.push('');

    if (Array.isArray(report.plan.connections) && report.plan.connections.length > 0) {
      lines.push('### 模块连接');
      lines.push('');
      for (const c of report.plan.connections) {
        lines.push(`- \`${c.from}\` → \`${c.to}\``);
      }
      lines.push('');
    }
  }

  if (Array.isArray(report.planWarnings) && report.planWarnings.length > 0) {
    lines.push('### 参数与展开警告');
    lines.push('');
    for (const w of report.planWarnings) {
      lines.push(`- ⚠️ ${w}`);
    }
    lines.push('');
  }

  lines.push('## 3. 模型调用记录');
  lines.push('');
  lines.push('| 角色 | 执行者 (agent) | 模型 (model) | 耗时 (ms) | 是否通过校验 | 重试次数 | 说明 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const c of report.calls || []) {
    lines.push(
      `| ${c.role} | ${c.agent || '-'} | ${c.model || DEFAULT_MODEL_LABEL} | ${c.durationMs} | ${c.ok ? '通过' : '失败'} | ${c.retries} | ${c.error || ''} |`
    );
  }
  lines.push('');

  lines.push('## 4. W1 确定性流水线验收表');
  lines.push('');
  if (report.pipeline && Array.isArray(report.pipeline.acceptance) && report.pipeline.acceptance.length > 0) {
    lines.push('| 验收项 | 结果 | 依据 |');
    lines.push('|---|---|---|');
    for (const row of report.pipeline.acceptance) {
      lines.push(`| ${row.item} | ${row.status} | ${row.evidence} |`);
    }
  } else {
    lines.push('（未执行 W1 流水线或无验收记录）');
  }
  lines.push('');

  lines.push('## 5. 双审查员交叉审查');
  lines.push('');
  const renderReviewer = (label, rev) => {
    if (!rev) {
      lines.push(`### ${label}：未执行`);
      lines.push('');
      return;
    }
    const effVerdict = rev.effectiveVerdict || rev.verdict;
    const verdictText =
      effVerdict === 'needs_human'
        ? '需人工确认（needs_human；原始结论 fail，全部问题被自动核对标为与 IR 不符，结论不能自动改为通过）'
        : effVerdict === 'pass'
          ? '通过（pass）'
          : '未通过（fail）';
    lines.push(`### ${label}：${verdictText}`);
    lines.push('');
    if (rev.summary) lines.push(`- **摘要**：${rev.summary}`);
    const validIssues = Array.isArray(rev.validIssues)
      ? rev.validIssues
      : Array.isArray(rev.issues)
        ? rev.issues
        : [];
    if (validIssues.length > 0) {
      lines.push('- **发现问题**：');
      for (const issue of validIssues) {
        const noteSuffix = issue.note ? ` — *${issue.note}*` : '';
        lines.push(`  - [${issue.severity}] \`${issue.where}\`：${issue.problem}（建议：${issue.suggestion}）${noteSuffix}`);
      }
    } else {
      lines.push('- **发现问题**：无');
    }
    const mismatched = Array.isArray(rev.mismatchedIssues) ? rev.mismatchedIssues : [];
    if (mismatched.length > 0) {
      lines.push('- **与 IR 不符（自动核对）**：');
      for (const issue of mismatched) {
        lines.push(
          `  - [${issue.severity}] \`${issue.where}\`：${issue.problem}（建议：${issue.suggestion}） — *自动核对：${issue.mismatchReason}*`
        );
      }
    }
    lines.push('');
  };
  renderReviewer('审查员 A', report.reviews?.a);
  renderReviewer('审查员 B', report.reviews?.b);

  lines.push('### 审查分歧');
  lines.push('');
  const dis = report.reviews?.disagreements || [];
  if (dis.length === 0) {
    lines.push('无分歧。');
  } else {
    for (const d of dis) {
      lines.push(`- ${d.message}`);
    }
  }
  lines.push('');

  // 6. 预览图
  lines.push('## 6. 预览图');
  lines.push('');
  const previews = report.previews || report.pipeline?.previews || null;
  if (previews && previews.schematicPng) {
    lines.push(`- **原理图预览**：\`${previews.schematicPng}\``);
  } else {
    const schErr = previews?.errors?.schematic || '未生成';
    lines.push(`- **原理图预览**：预览图未生成：${schErr}`);
  }
  if (previews && previews.pcbPng) {
    lines.push(`- **PCB 预览**：\`${previews.pcbPng}\``);
  } else {
    const pcbErr = previews?.errors?.pcb || '未生成';
    lines.push(`- **PCB 预览**：预览图未生成：${pcbErr}`);
  }
  lines.push('');

  // 7. 返工记录
  lines.push('## 7. 返工记录');
  lines.push('');
  const rounds = Array.isArray(report.rounds) ? report.rounds : [];
  if (rounds.length === 0) {
    lines.push('（无轮次记录）');
  } else {
    for (let i = 0; i < rounds.length; i += 1) {
      const r = rounds[i];
      const roundTag = r.fromParent
        ? `来自上一次运行·${r.round === 1 ? '初稿' : '返工修订'}`
        : r.round === 1
          ? '初稿'
          : '返工修订';
      lines.push(`### 第 ${r.round} 轮（${roundTag}）：${r.verdict}`);
      lines.push('');
      if (r.projectPath) {
        lines.push(`- **工程路径**：\`${r.projectPath}\``);
      }
      if (r.irSummary) {
        lines.push(`- **电路规模**：${r.irSummary.components} 颗器件，${r.irSummary.nets} 条网络`);
      }
      if (i > 0) {
        const changes = diffPlans(rounds[i - 1].plan, r.plan);
        if (changes.length > 0) {
          lines.push('- **方案改动（相对上一轮）**：');
          for (const ch of changes) {
            lines.push(`  - ${ch}`);
          }
        } else {
          lines.push('- **方案改动（相对上一轮）**：无结构变化');
        }
      }
      if (Array.isArray(r.reworkReasonsDetailed) && r.reworkReasonsDetailed.length > 0) {
        lines.push('- **触发返工的原因**：');
        for (const item of r.reworkReasonsDetailed) {
          const cat = item && item.category ? `[${item.category}] ` : '';
          lines.push(`  - ${cat}${item?.text || ''}`);
        }
      } else if (Array.isArray(r.reworkReasons) && r.reworkReasons.length > 0) {
        lines.push('- **触发返工的原因**：');
        for (const reason of r.reworkReasons) {
          lines.push(`  - ${reason}`);
        }
      }
      if (r.stopReason) {
        lines.push(`- **停止返工原因**：${r.stopReason}`);
      }
      lines.push('');
    }
  }

  // 8. 工艺与成本
  if (report.process || report.cost || (Array.isArray(report.orderChecklist) && report.orderChecklist.length > 0)) {
    lines.push('## 8. 工艺与成本');
    lines.push('');
    if (report.process) {
      lines.push(
        `- **设计工艺**：${report.process.layers} 层，外层铜厚 ${report.process.copperOz}oz，线宽线距=${report.process.traceTier}，彩色丝印=${report.process.colorSilkscreen ? '是' : '否'}`
      );
    }
    if (report.cost) {
      lines.push(`- **PCB 打样**：${report.cost.pcb?.rangeText || '未获取'}`);
      lines.push(
        `- **基础库/扩展库**：基础库 ${report.cost.smtExtended?.basicCount ?? 0} 种，扩展库 ${report.cost.smtExtended?.extendedCount ?? 0} 种，未知 ${report.cost.smtExtended?.unknownCount ?? 0} 种`
      );
      lines.push(`- **贴片扩展库换料费**：${report.cost.smtExtended?.text || '未获取'}`);
      lines.push(`- **BOM 物料费**：${report.cost.bom?.text || '未获取'}`);
    }
    if (report.pipeline?.dfm) {
      lines.push(`- **工艺匹配（DFM）**：${report.pipeline.dfm.passed ? '通过' : '未通过'} — ${report.pipeline.dfm.summary || ''}`);
    }
    if (report.pipeline?.currentCheck) {
      lines.push(`- **走线载流**：${report.pipeline.currentCheck.status === 'skipped' ? '跳过' : report.pipeline.currentCheck.passed ? '通过' : '不足'} — ${report.pipeline.currentCheck.summary || ''}`);
    }
    if (Array.isArray(report.orderChecklist) && report.orderChecklist.length > 0) {
      lines.push('');
      lines.push('### 下单页请这样选');
      lines.push('');
      for (const item of report.orderChecklist) {
        lines.push(`- **${item.label}**：${item.value}`);
      }
    }
    lines.push('');
  }

  // 9. 仿真
  const sim = report.sim || report.pipeline?.sim || null;
  if (sim) {
    lines.push('## 9. 仿真');
    lines.push('');
    lines.push('### 电路仿真');
    lines.push('');
    const c = sim.circuit;
    if (!c) {
      lines.push('- 未执行');
    } else if (c.error && (!Array.isArray(c.checks) || c.checks.length === 0)) {
      lines.push(`- **状态**：未执行：${c.error}`);
    } else {
      for (const chk of c.checks || []) {
        lines.push(
          `- [${chk.status}] **${chk.title || chk.id}**：期望=${chk.expected ?? '-'}，实测=${chk.measured ?? '-'}${chk.note ? `（${chk.note}）` : ''}`
        );
      }
      if (Array.isArray(c.unsupported) && c.unsupported.length > 0) {
        lines.push(`- **不支持器件**：${c.unsupported.join(', ')}`);
      }
      if (Array.isArray(c.waveformFiles) && c.waveformFiles.length > 0) {
        lines.push('- **波形文件**：');
        for (const wf of c.waveformFiles) {
          lines.push(`  - ${wf.title || wf.id}：浅色 \`${wf.light}\`，深色 \`${wf.dark}\``);
        }
      }
    }
    lines.push('');

    lines.push('### 电源完整性（PI）');
    lines.push('');
    const pi = sim.pi;
    if (!pi) {
      lines.push('- 未执行');
    } else if (pi.error && (!Array.isArray(pi.nets) || pi.nets.length === 0)) {
      lines.push(`- **状态**：未执行：${pi.error}`);
    } else if (!Array.isArray(pi.nets) || pi.nets.length === 0) {
      lines.push(`- **状态**：未执行：${pi.note || '无可求解电源轨'}`);
    } else {
      for (const n of pi.nets) {
        lines.push(
          `- **${n.net}**：最大压降 ${Number(n.maxDropMv || 0).toFixed(2)} mV，最低电压 ${Number(n.minV || 0).toFixed(4)} V，温升估计(近似) ${Number(n.tempRiseC || 0).toFixed(2)} °C`
        );
        if (n.heatmap?.light || n.heatmap?.dark) {
          lines.push(`  - 热力图：浅色 \`${n.heatmap.light || ''}\`，深色 \`${n.heatmap.dark || ''}\``);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * 依据 W1 流水线结果向宿主回报 schematic / pcb / drc / export 四个阶段状态
 */
function emitPipelineStageEvents(emit, pipeline) {
  const acceptance = Array.isArray(pipeline?.acceptance) ? pipeline.acceptance : [];
  const findStatus = (keyword) => {
    const row = acceptance.find((r) => String(r.item || '').includes(keyword));
    return row ? row.status : null;
  };
  const mapStatus = (s) => {
    if (s === '通过') return 'done';
    if (s === '失败') return 'failed';
    return 'skipped';
  };

  const schStatus = mapStatus(findStatus('原理图 DRC'));
  const netStatus = mapStatus(findStatus('网表等价'));
  const schFinal = schStatus === 'done' && netStatus === 'done' ? 'done' : schStatus === 'failed' || netStatus === 'failed' ? 'failed' : 'skipped';
  emit('schematic', schFinal, schFinal === 'done' ? '原理图编译、DRC 与网表等价校验通过' : pipeline?.error || '原理图阶段未通过');

  const pcbDrcStatus = mapStatus(findStatus('PCB DRC'));
  emit('pcb', pcbDrcStatus, pcbDrcStatus === 'done' ? 'PCB 布局与自动布线完成' : 'PCB 阶段未通过或未执行');
  emit('drc', pcbDrcStatus, pcbDrcStatus === 'done' ? 'PCB DRC 清零通过' : 'DRC 检查未通过或未执行');

  const expStatus = mapStatus(findStatus('导出文件'));
  emit('export', expStatus, expStatus === 'done' ? 'Gerber / BOM / 坐标导出完成' : '导出阶段未通过或未执行');
}

const ALL_STAGES = ['requirement', 'recommend', 'plan', 'sourcing', 'sim', 'schematic', 'pcb', 'drc', 'export', 'order', 'review'];

/**
 * 创建带重试与校验的模型调用封装（供 runDesign / continueDesign / reviewUserFinding 复用）
 */
function createRoleInvoker({ llm, roles = {}, calls = [], maxRetries = 3, timeoutMs = 120_000, signal }) {
  return async function invokeRole({ role, system, buildPrompt, schema, extraValidate }) {
    const roleCfg = roles[role] || (role === 'recommender' ? roles.planner : null) || {};
    let lastError = null;
    const totalAttempts = Math.max(1, Number(maxRetries) || 3);

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      checkAborted(signal);
      const t0 = Date.now();
      const prompt = buildPrompt(lastError);
      let rawText = '';
      let usedModel = roleCfg.model || DEFAULT_MODEL_LABEL;
      try {
        const llmRes = await llm({
          role,
          agent: roleCfg.agent,
          model: roleCfg.model,
          system,
          prompt,
          timeoutMs,
          signal,
        });
        const normalized = normalizeLlmResult(llmRes, roleCfg.model);
        rawText = normalized.text;
        usedModel = normalized.model;
      } catch (err) {
        const durationMs = Date.now() - t0;
        const msg = err && err.message ? err.message : String(err);
        calls.push({
          role,
          agent: roleCfg.agent || null,
          model: usedModel,
          attempt,
          retries: attempt - 1,
          durationMs,
          ok: false,
          error: msg,
        });
        if (signal && signal.aborted) {
          throw new DesignAbortedError();
        }
        lastError = `模型调用失败: ${msg}`;
        if (attempt === totalAttempts) {
          throw new Error(`${role} 调用失败（已重试 ${attempt - 1} 次）: ${msg}`);
        }
        continue;
      }

      const durationMs = Date.now() - t0;
      const extracted = extractJson(rawText);
      if (!extracted.ok) {
        calls.push({
          role,
          agent: roleCfg.agent || null,
          model: usedModel,
          attempt,
          retries: attempt - 1,
          durationMs,
          ok: false,
          error: extracted.error,
        });
        lastError = extracted.error;
        if (attempt === totalAttempts) {
          throw new Error(`${role} 输出解析失败（已重试 ${attempt - 1} 次）: ${extracted.error}`);
        }
        continue;
      }

      const schemaRes = validateSchema(extracted.data, schema);
      if (!schemaRes.ok) {
        const errText = `JSON Schema 校验失败: ${schemaRes.errors.join('; ')}`;
        calls.push({
          role,
          agent: roleCfg.agent || null,
          model: usedModel,
          attempt,
          retries: attempt - 1,
          durationMs,
          ok: false,
          error: errText,
        });
        lastError = errText;
        if (attempt === totalAttempts) {
          throw new Error(`${role} ${errText}`);
        }
        continue;
      }

      if (typeof extraValidate === 'function') {
        const extra = extraValidate(extracted.data);
        if (!extra.ok) {
          const errText = `业务校验失败: ${(extra.errors || [extra.error]).filter(Boolean).join('; ')}`;
          calls.push({
            role,
            agent: roleCfg.agent || null,
            model: usedModel,
            attempt,
            retries: attempt - 1,
            durationMs,
            ok: false,
            error: errText,
          });
          lastError = errText;
          if (attempt === totalAttempts) {
            throw new Error(`${role} ${errText}`);
          }
          continue;
        }
      }

      calls.push({
        role,
        agent: roleCfg.agent || null,
        model: usedModel,
        attempt,
        retries: attempt - 1,
        durationMs,
        ok: true,
        error: null,
      });
      return extracted.data;
    }

    throw new Error(`${role} 未能在 ${totalAttempts} 次内产出合法结果`);
  };
}

/**
 * 执行单轮设计（planner -> sourcer -> expandPlan -> W1 pipeline -> 双审查员交叉审查）
 * 供 runDesign 与 continueDesign 共同复用
 */
/**
 * 从 plan + 模块目录中提取电源网络的电流估计值（mA），供走线载流检查使用
 */
function extractPowerNetCurrentsMa(plan, ir, modulesApi) {
  const out = {};
  if (!plan || !Array.isArray(plan.modules) || !ir || !Array.isArray(ir.nets)) return out;
  const getMod = typeof modulesApi?.getModule === 'function' ? (id) => modulesApi.getModule(id) : () => null;
  const instMap = new Map();
  for (const m of plan.modules) {
    instMap.set(m.inst, { mod: getMod(m.id), params: m.params || {} });
  }
  const connCurrents = new Map();
  for (const m of plan.modules) {
    const info = instMap.get(m.inst);
    const ports = info?.mod?.ports || [];
    for (const p of ports) {
      let ma = typeof p.currentMa === 'number' && p.currentMa > 0 ? p.currentMa : 0;
      if (m.id === 'li_charger_tp4056' && (p.name === 'VIN' || p.name === 'BAT') && typeof m.params?.chargeCurrentMa === 'number') {
        ma = m.params.chargeCurrentMa;
      }
      if (ma > 0) {
        connCurrents.set(`${m.inst}.${p.name}`, ma);
      }
    }
  }
  for (const net of ir.nets) {
    if (!net?.name) continue;
    if (typeof net.currentMa === 'number' && net.currentMa > 0) {
      out[net.name] = Math.max(out[net.name] || 0, net.currentMa);
    }
    const upper = String(net.name).toUpperCase();
    for (const [portKey, ma] of connCurrents.entries()) {
      const portName = portKey.split('.')[1]?.toUpperCase();
      if (portName && (upper === portName || upper.endsWith('_' + portName) || (portName === 'VOUT' && upper === '3V3'))) {
        out[net.name] = Math.max(out[net.name] || 0, ma);
      }
    }
  }
  return out;
}

async function executeDesignRound({
  round,
  isFirstSingleRound = false,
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
  onReworkSettled,
}) {
  checkAborted(signal);

  // 1. 需求方案师（planner）+ validatePlan
  emit(
    'plan',
    'running',
    !pendingRework && round === 1
      ? '需求方案师正在生成 Spec 与模块方案'
      : `第 ${round} 轮：需求方案师正在根据返工意见修订模块方案`
  );
  let plannerData;
  try {
    plannerData = await invokeRole({
      role: 'planner',
      system: PLANNER_SYSTEM_PROMPT,
      buildPrompt: (previousError) =>
        buildPlannerPrompt({
          requirement,
          moduleCatalog,
          previousError,
          rework: pendingRework,
          recommendation: recommendationContext,
        }),
      schema: PLANNER_SCHEMA,
      extraValidate: (data) => modulesApi.validatePlan(data.plan),
    });
  } catch (err) {
    if (pendingRework) {
      emit('rework', 'failed', `第 ${round} 轮返工修订失败：${err?.message || String(err)}`, {
        round,
        reasons: pendingRework.reasons,
      });
      if (typeof onReworkSettled === 'function') onReworkSettled();
    }
    throw err;
  }

  const spec = plannerData.spec;
  let plan = plannerData.plan;
  if (pendingRework) {
    emit('rework', 'done', `第 ${round} 轮返工方案已生成，重新进入选型与流水线`, {
      round,
      reasons: pendingRework.reasons,
    });
    if (typeof onReworkSettled === 'function') onReworkSettled();
  }
  emit('plan', 'done', `方案已通过校验：${plan.name}（${plan.modules.length} 个模块）`, {
    spec,
    plan,
  });

  // 2. 选型组装师（sourcer）+ expandPlan
  emit('sourcing', 'running', '选型组装师正在核对模块参数并展开电路 IR');
  const sourcerData = await invokeRole({
    role: 'sourcer',
    system: SOURCER_SYSTEM_PROMPT,
    buildPrompt: (previousError) =>
      buildSourcerPrompt({ requirement, spec, plan, moduleCatalog, previousError }),
    schema: SOURCER_SCHEMA,
    extraValidate: (data) => modulesApi.validatePlan(data.plan),
  });
  plan = sourcerData.plan;
  // 声明式模块的被动件先实时选料（静态表/缓存全命中时不开会话），再同步展开
  let expandOpts;
  if (typeof modulesApi.prepareModulePartsStandalone === 'function') {
    const prep = await modulesApi.prepareModulePartsStandalone({ plan, driver: trackedDriver || undefined });
    if (!prep || !prep.ok) {
      const errs = (prep && prep.errors) || ['被动件选料返回无效结果'];
      emit('sourcing', 'failed', `被动件选料失败: ${errs.join('; ')}`);
      throw new Error(`被动件选料失败: ${errs.join('; ')}`);
    }
    expandOpts = { resolvedPassives: prep.resolvedPassives };
  }
  const expanded = modulesApi.expandPlan(plan, expandOpts);
  if (!expanded || !expanded.ok || !expanded.ir) {
    const errs = (expanded && expanded.errors) || ['expandPlan 返回无效结果'];
    emit('sourcing', 'failed', `展开 IR 失败: ${errs.join('; ')}`);
    throw new Error(`展开 IR 失败: ${errs.join('; ')}`);
  }
  const ir = expanded.ir;
  const planWarnings = Array.isArray(expanded.warnings) ? expanded.warnings : [];
  fs.writeFileSync(path.join(runDir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8');
  fs.writeFileSync(path.join(runDir, 'ir.json'), JSON.stringify(ir, null, 2), 'utf8');
  emit('sourcing', 'done', `IR 展开完成：${ir.components.length} 颗器件，${ir.nets.length} 条网络`, {
    adjustments: sourcerData.adjustments || [],
  });

  // 2.5 电路仿真（expandPlan 之后、建工程之前；异常只记“未执行：原因”，不阻断后续流程）
  checkAborted(signal);
  emit('sim', 'running', '正在运行电路仿真（MNA 直流与瞬态分析）', { phase: 'circuit' });
  const circuitSim = runCircuitSim({ ir, plan, runDir });
  {
    const cChecks = Array.isArray(circuitSim.checks) ? circuitSim.checks : [];
    const cPass = cChecks.filter((c) => c && c.status === 'pass').length;
    const cFail = cChecks.filter((c) => c && c.status === 'fail').length;
    const cErrOnly = Boolean(circuitSim.error && cChecks.length === 0);
    emit(
      'sim',
      cErrOnly || cFail > 0 ? 'failed' : 'done',
      cErrOnly
        ? `电路仿真未执行：${circuitSim.error}`
        : `电路仿真完成：${cPass}/${cChecks.length} 项通过${cFail > 0 ? `，${cFail} 项失败` : ''}`,
      {
        phase: 'circuit',
        passCount: cPass,
        totalChecks: cChecks.length,
        failCount: cFail,
        unsupportedCount: Array.isArray(circuitSim.unsupported) ? circuitSim.unsupported.length : 0,
      }
    );
  }

  // 3. W1 确定性流水线（原理图 → 网表 → 料号 → PCB → 电源完整性 → DRC → 导出 → 预览图）
  checkAborted(signal);
  emit('schematic', 'running', '正在运行 W1 确定性流水线（原理图 → PCB → DRC → 导出）');
  const roundPipelineOutDir = isFirstSingleRound
    ? path.join(runDir, 'pipeline')
    : path.join(runDir, `round-${round}`, 'pipeline');
  const powerNetCurrentsMa = extractPowerNetCurrentsMa(plan, ir, modulesApi);
  const pipeline = await runPipelineImpl({
    driver: trackedDriver,
    ir,
    plan,
    circuitSim,
    outDir: roundPipelineOutDir,
    cleanup,
    process: activeProcess,
    powerNetCurrentsMa,
    onProgress: (evt) => {
      if (evt && evt.stage === 'sim') {
        emit('sim', evt.status, evt.message, evt.data);
      }
    },
  });
  checkAborted(signal);
  emitPipelineStageEvents(emit, pipeline);

  const sim = {
    circuit: {
      checks: Array.isArray(pipeline?.sim?.circuit?.checks)
        ? pipeline.sim.circuit.checks
        : circuitSim.checks || [],
      waveformFiles: Array.isArray(pipeline?.sim?.circuit?.waveformFiles)
        ? pipeline.sim.circuit.waveformFiles
        : circuitSim.waveformFiles || [],
      unsupported: Array.isArray(pipeline?.sim?.circuit?.unsupported)
        ? pipeline.sim.circuit.unsupported
        : circuitSim.unsupported || [],
      ...((pipeline?.sim?.circuit?.error || circuitSim.error)
        ? { error: pipeline?.sim?.circuit?.error || circuitSim.error }
        : {}),
    },
    pi: {
      nets: Array.isArray(pipeline?.sim?.pi?.nets)
        ? pipeline.sim.pi.nets.map((n) => ({
            net: n.net,
            maxDropMv: n.maxDropMv,
            minV: n.minV,
            tempRiseC: n.tempRiseC,
            heatmap: n.heatmap || { light: null, dark: null },
          }))
        : [],
      ...(pipeline?.sim?.pi?.error ? { error: pipeline.sim.pi.error } : {}),
    },
  };

  // 4. 下单阶段：流水线与 runDesign 绝不自动生成下单链接
  emit('order', 'skipped', '下单链接需用户确认后手动触发');

  // 5. 双审查员并行独立交叉审查
  checkAborted(signal);
  emit('review', 'running', '两位审查员正在并行独立审查设计结果');
  const [rawReviewA, rawReviewB] = await Promise.all([
    invokeRole({
      role: 'reviewerA',
      system: REVIEWER_SYSTEM_PROMPT,
      buildPrompt: (previousError) =>
        buildReviewerPrompt({ requirement, spec, plan, ir, pipeline, sim, modulesApi, previousError }),
      schema: REVIEWER_SCHEMA,
    }),
    invokeRole({
      role: 'reviewerB',
      system: REVIEWER_SYSTEM_PROMPT,
      buildPrompt: (previousError) =>
        buildReviewerPrompt({ requirement, spec, plan, ir, pipeline, sim, modulesApi, previousError }),
      schema: REVIEWER_SCHEMA,
    }),
  ]);

  const reviewA = verifyReviewIssuesAgainstIr(rawReviewA, ir);
  const reviewB = verifyReviewIssuesAgainstIr(rawReviewB, ir);
  const disagreements = computeDisagreements(reviewA, reviewB);

  const effA = reviewA.effectiveVerdict || reviewA.verdict;
  const effB = reviewB.effectiveVerdict || reviewB.verdict;
  const bothPass = effA === 'pass' && effB === 'pass';
  const hasFail = effA === 'fail' || effB === 'fail';
  const hasNeedsHuman = effA === 'needs_human' || effB === 'needs_human';
  const acceptance = Array.isArray(pipeline?.acceptance) ? pipeline.acceptance : [];
  const hasAcceptanceFail = acceptance.some((row) => row && row.status === '失败');
  const pipelineOk = Boolean(pipeline && pipeline.passed && !hasAcceptanceFail);

  const coreRequirementUnmet = /核心需求未满足/.test(String(plan?.notes || ''));
  let roundVerdict = 'pass';
  if (!pipelineOk) {
    roundVerdict = 'pipeline_fail';
  } else if (hasFail) {
    roundVerdict = 'fail';
  } else if (hasNeedsHuman || coreRequirementUnmet) {
    roundVerdict = 'needs_human';
  }

  // 触发返工条件：W1 验收有失败项，或任一审查员 effectiveVerdict === 'fail'（needs_human 不触发返工）
  const shouldRework = !pipelineOk || hasFail;
  const detailedInternal = shouldRework
    ? collectReworkReasonsDetailed(pipeline, reviewA, reviewB, { recommendationContext })
    : [];
  const reworkReasons = detailedInternal.map((r) => r.text);
  const reworkReasonsDetailed = detailedInternal.map(({ text, category }) => ({ text, category }));
  const roundStopReason =
    !shouldRework && coreRequirementUnmet
      ? `方案 notes 标明核心需求未满足（${String(plan?.notes || '').trim()}），需人工确认或扩充模块库`
      : null;

  const roundRecord = {
    round,
    plan,
    irSummary: {
      components: Array.isArray(ir?.components) ? ir.components.length : 0,
      nets: Array.isArray(ir?.nets) ? ir.nets.length : 0,
    },
    pipelineOk,
    acceptance,
    reviews: { a: reviewA, b: reviewB },
    verdict: roundVerdict,
    reworkReasons,
    reworkReasonsDetailed,
    ...(roundStopReason ? { stopReason: roundStopReason } : {}),
    projectPath: pipeline?.project?.eprj3Path || null,
  };

  let ok = false;
  let summary = '失败';
  if (!pipelineOk) {
    ok = false;
    summary = 'W1 流水线未通过';
    emit('review', bothPass ? 'done' : 'failed', `审查完成（A=${effA}, B=${effB}），但 W1 流水线未通过`);
  } else if (hasFail) {
    ok = false;
    summary = '审查未通过';
    emit('review', 'failed', `交叉审查未通过（A=${effA}, B=${effB}，分歧 ${disagreements.length} 项）`, {
      disagreements,
    });
  } else if (hasNeedsHuman || coreRequirementUnmet) {
    ok = false;
    summary = '需人工确认';
    emit(
      'review',
      'failed',
      coreRequirementUnmet
        ? '方案标明核心需求未满足，需人工确认'
        : `交叉审查需人工确认（A=${effA}, B=${effB}，分歧 ${disagreements.length} 项）`,
      {
        disagreements,
      }
    );
  } else {
    ok = true;
    summary = '通过';
    emit('review', 'done', `双审查员一致通过（分歧 ${disagreements.length} 项）`, {
      disagreements,
    });
  }

  return {
    spec,
    plan,
    ir,
    planWarnings,
    pipeline,
    sim,
    reviews: { a: reviewA, b: reviewB, disagreements },
    roundRecord,
    shouldRework,
    reworkReasons,
    reworkReasonsDetailed,
    reworkReasonsInternal: detailedInternal,
    stopReason: roundStopReason,
    ok,
    summary,
  };
}

/**
 * 多 AI 成员硬件设计编排主入口
 */
async function runDesign({
  requirement,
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
  maxRework = 2,
  maxRetries = 3,
  timeoutMs = 120_000,
  askUser,
  autoAdopt = false,
  autoImportModules = true,
  vision,
  rasterizePdf,
  searchPartsImpl,
  createModuleFromDatasheetImpl,
  skipRecommend,
} = {}) {
  const startAll = Date.now();
  const startedAt = new Date().toISOString();
  const ts = makeTimestamp();
  const normProc = normalizeProcess(inputProcess);
  const activeProcess = normProc.process;
  const checklist = orderChecklist(activeProcess);
  const effectiveMaxRework =
    maxRework === undefined || maxRework === null
      ? 2
      : Math.max(0, Math.floor(Number(maxRework) || 0));
  const maxRounds = 1 + effectiveMaxRework;

  const baseOutDir = outDir ? path.resolve(outDir) : DEFAULT_OUT_DIR;
  const runDir = path.join(baseOutDir, `${ts}_design`);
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
  const rounds = [];
  let spec = null;
  let plan = null;
  let ir = null;
  let planWarnings = [];
  let pipeline = null;
  let recommendation = null;
  let recommendationContext = null;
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
    if (!requirement || !String(requirement).trim()) {
      throw new Error('requirement 不能为空');
    }
    if (typeof llm !== 'function') {
      throw new Error('必须提供 llm 调用函数');
    }

    // 1. 需求接收
    emit('requirement', 'running', '正在解析需求与加载模块目录');
    checkAborted(signal);
    let activeModulesApi = modulesApi;
    let moduleCatalog = activeModulesApi.listModules();
    emit('requirement', 'done', `已加载 ${moduleCatalog.length} 个已验证模块`, {
      moduleCount: moduleCatalog.length,
    });

    // 1.5 选型推荐与设计时自动建模（W8 第 1 节）
    const canSearchParts =
      typeof searchPartsImpl === 'function' ||
      (rawDriver && typeof rawDriver.invoke === 'function');
    if (skipRecommend !== true && canSearchParts) {
      const recRes = await runRecommendation({
        requirement,
        moduleCatalog,
        modulesApi: activeModulesApi,
        invokeRole,
        driver: trackedDriver,
        searchPartsImpl,
        askUser,
        autoAdopt,
        autoImportModules,
        createModuleFromDatasheetImpl,
        llm,
        roles,
        vision,
        rasterizePdf,
        runDir,
        signal,
        emit,
        checkAborted,
        DesignAbortedError,
      });
      recommendation = recRes.recommendation;
      recommendationContext = {
        selectedOption: recRes.selectedOption,
        unavailableParts: recRes.unavailableParts,
        importedModules: recRes.recommendation.importedModules,
      };
      if (Array.isArray(recRes.extraModules) && recRes.extraModules.length > 0) {
        activeModulesApi = withExtraModules(activeModulesApi, recRes.extraModules);
        moduleCatalog = activeModulesApi.listModules();
      }
    } else {
      emit('recommend', 'skipped', '未配置器件搜索驱动或已跳过选型推荐');
    }

    let pendingRework = null;
    let prevReworkInternal = null;

    for (let round = 1; round <= maxRounds; round += 1) {
      checkAborted(signal);
      currentRound = round;

      if (round > 1) {
        for (const st of ['plan', 'sourcing', 'sim', 'schematic', 'pcb', 'drc', 'export', 'order', 'review']) {
          stageStatus.delete(st);
        }
      }

      const roundRes = await executeDesignRound({
        round,
        isFirstSingleRound: round === 1 && effectiveMaxRework === 0,
        requirement,
        moduleCatalog,
        recommendationContext,
        pendingRework,
        invokeRole,
        modulesApi: activeModulesApi,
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

      // 决定是否进入下一轮返工
      if (!roundRes.shouldRework) {
        break;
      }

      const curDetailed = roundRes.reworkReasonsInternal || [];
      const allNonDesign =
        curDetailed.length > 0 &&
        curDetailed.every((r) => r.category === 'program' || r.category === 'library');
      const repeatedSameReasons =
        round < maxRounds &&
        Array.isArray(prevReworkInternal) &&
        areReworkReasonSetsEqual(prevReworkInternal, curDetailed);

      if (allNonDesign || repeatedSameReasons) {
        stopReason = formatNonDesignStopReason(curDetailed, {
          repeated: repeatedSameReasons && !allNonDesign,
          context: { recommendationContext },
        });
        roundRes.roundRecord.verdict = 'needs_human';
        roundRes.roundRecord.stopReason = stopReason;
        ok = false;
        summary = '需人工确认';
        break;
      }

      if (round >= maxRounds) {
        break;
      }

      prevReworkInternal = curDetailed;
      checkAborted(signal);
      const nextRound = round + 1;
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
      emit('rework', 'running', `第 ${round} 轮未通过，准备进入第 ${nextRound} 轮自动返工（${designReasons.length} 项设计意见）`, {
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
        if (cur === 'running' || cur === 'waiting') {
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
  const cost = pipeline?.cost || estimateCost({ process: activeProcess, ir, parts: pipeline?.parts });

  const totalDurationMs = Date.now() - startAll;
  const reportObj = {
    ok,
    summary,
    startedAt,
    totalDurationMs,
    requirement,
    runDir,
    process: activeProcess,
    processWarnings: normProc.warnings,
    cost,
    orderChecklist: checklist,
    recommendation,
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
    process: activeProcess,
    processWarnings: normProc.warnings,
    cost,
    orderChecklist: checklist,
    recommendation,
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
  runDesign,
  createRoleInvoker,
  executeDesignRound,
  wrapDriverForCleanup,
  checkAborted,
  normalizeLlmResult,
  makeTimestamp,
  computeDisagreements,
  verifyReviewIssuesAgainstIr,
  collectReworkReasons,
  collectReworkReasonsDetailed,
  classifyAcceptanceFailure,
  classifyReviewerIssue,
  classifyReasonText,
  normalizeReworkReasonKey,
  areReworkReasonSetsEqual,
  buildSuggestedActions,
  formatNonDesignStopReason,
  diffPlans,
  renderDesignReportMarkdown,
  DesignAbortedError,
  DEFAULT_OUT_DIR,
  DEFAULT_MODEL_LABEL,
  ALL_STAGES,
  PIN_REF_REGEX,
  SHORT_CIRCUIT_REGEX,
  DISCONNECT_REGEX,
};
