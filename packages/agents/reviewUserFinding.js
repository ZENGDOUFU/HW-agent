'use strict';

const {
  createRoleInvoker,
  checkAborted,
  DesignAbortedError,
  PIN_REF_REGEX,
  SHORT_CIRCUIT_REGEX,
  DISCONNECT_REGEX,
} = require('./runDesign');
const { loadPreviousResult } = require('./continueDesign');
const { FINDING_REVIEWER_SCHEMA } = require('./json');
const { renderAnnotatedNets } = require('./prompts/reviewer');
const {
  FINDING_REVIEWER_SYSTEM_PROMPT,
  buildFindingReviewerPrompt,
} = require('./prompts/findingReviewer');

/**
 * 规范化注释网表行以便做稳健的原行匹配
 */
function normalizeNetLine(line) {
  return String(line || '')
    .trim()
    .replace(/^[-*]\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 对单名审查员的用户发现复审结果进行：
 * 1) 注释网表原行证据核查（缺失或非原行则降级为 unsure）
 * 2) 连接关系按 IR 自动核对（核对结果写入 explanation）
 */
function verifyFindingReviewAgainstIr(review, ir, modulesApi) {
  if (!review || typeof review !== 'object') return review;

  const rawVerdict = review.verdict;
  let effectiveVerdict = rawVerdict;
  let explanation = String(review.explanation || '').trim();
  const rawEvidence = Array.isArray(review.evidence)
    ? review.evidence.map((e) => String(e || '').trim()).filter(Boolean)
    : [];

  const irChecks = [];
  let evidenceMissing = false;

  if (ir && Array.isArray(ir.components) && Array.isArray(ir.nets) && ir.nets.length > 0) {
    // 1. 核查是否引用了带引脚功能注释网表的原行
    const annotatedText = renderAnnotatedNets(ir, modulesApi);
    const annotatedLines = annotatedText
      .split('\n')
      .map(normalizeNetLine)
      .filter(Boolean);
    const annotatedSet = new Set(annotatedLines);

    const hasValidEvidence = rawEvidence.some((ev) => {
      const norm = normalizeNetLine(ev);
      if (!norm) return false;
      if (annotatedSet.has(norm)) return true;
      return annotatedLines.some((line) => norm.includes(line) || (norm.length >= 8 && line.includes(norm) && norm.includes(':')));
    });

    if (!hasValidEvidence) {
      evidenceMissing = true;
    }

    // 2. 按 IR 核对 explanation 中声称的连接关系
    const compRefs = new Set(ir.components.map((c) => c.ref));
    const pinToNet = new Map();
    for (const net of ir.nets) {
      for (const p of net.pins || []) {
        pinToNet.set(String(p).trim(), net.name);
      }
    }

    const knownPinRefs = [];
    const seen = new Set();
    let m;
    PIN_REF_REGEX.lastIndex = 0;
    while ((m = PIN_REF_REGEX.exec(explanation)) !== null) {
      const ref = m[1];
      const pin = m[2];
      const full = `${ref}.${pin}`;
      if (seen.has(full)) continue;
      seen.add(full);
      if (compRefs.has(ref)) {
        knownPinRefs.push({ ref, pin, full });
      }
    }

    const connectedPins = knownPinRefs.filter(({ full }) => pinToNet.has(full));
    if (connectedPins.length >= 2) {
      const netSet = new Set(connectedPins.map(({ full }) => pinToNet.get(full)));
      if (SHORT_CIRCUIT_REGEX.test(explanation) && netSet.size > 1) {
        const detail = connectedPins.map(({ full }) => `${full}∈${pinToNet.get(full)}`).join('，');
        irChecks.push(`声称同网/短接的引脚实际分布在不同网络（${detail}）`);
      } else if (DISCONNECT_REGEX.test(explanation) && netSet.size === 1) {
        const netName = [...netSet][0];
        const detail = connectedPins.map(({ full }) => full).join('、');
        irChecks.push(`声称断开/未连接的引脚实际同在网络 ${netName}（${detail}）`);
      }
    }
  }

  // 将 IR 自动核对结果写入 explanation，并按规则调整结论
  if (irChecks.length > 0) {
    explanation = `${explanation}（IR 自动核对：${irChecks.join('；')}）`;
    if (effectiveVerdict === 'invalid' || effectiveVerdict === 'valid') {
      effectiveVerdict = 'unsure';
    }
  }

  // 证据缺失降级
  if (evidenceMissing) {
    explanation = `${explanation}（自动核查：未引用有效的带引脚功能注释网表原行作为证据，结论降级为不确定）`;
    if (effectiveVerdict === 'valid' || effectiveVerdict === 'invalid') {
      effectiveVerdict = 'unsure';
    }
  }

  return {
    verdict: effectiveVerdict,
    rawVerdict,
    explanation,
    evidence: rawEvidence,
    ...(review.suggestion ? { suggestion: review.suggestion } : {}),
    ...(irChecks.length > 0 ? { irMismatch: true, irChecks } : {}),
    ...(evidenceMissing ? { evidenceMissing: true } : {}),
  };
}

/**
 * 合成两位审查员的最终 verdict：
 * 两位都判属实(valid) -> valid；都判不属实(invalid) -> invalid；其余 -> unsure
 */
function combineFindingVerdicts(verdictA, verdictB) {
  if (verdictA === 'valid' && verdictB === 'valid') return 'valid';
  if (verdictA === 'invalid' && verdictB === 'invalid') return 'invalid';
  return 'unsure';
}

/**
 * 用户发现复审主入口（W4 第 2 节）
 */
async function reviewUserFinding({
  prev,
  finding,
  llm,
  roles = {},
  modules: injectedModules,
  onProgress,
  signal,
  maxRetries = 3,
  timeoutMs = 120_000,
} = {}) {
  const emit = (status, message, data) => {
    if (typeof onProgress === 'function') {
      const evt = { stage: 'finding', status, message };
      if (data && typeof data === 'object') evt.data = data;
      try {
        onProgress(evt);
      } catch {
        // 避免进度回调异常打断主流程
      }
    }
  };

  try {
    const findingText = String(finding || '').trim();
    if (!findingText) {
      throw new Error('finding 不能为空');
    }
    if (typeof llm !== 'function') {
      throw new Error('必须提供 llm 调用函数');
    }

    checkAborted(signal);
    const loaded = loadPreviousResult(prev);
    const modulesApi = injectedModules || require('../modules');

    emit('running', '两位审查员正在独立复审用户发现', { finding: findingText });

    const calls = [];
    const invokeRole = createRoleInvoker({ llm, roles, calls, maxRetries, timeoutMs, signal });

    const [rawA, rawB] = await Promise.all([
      invokeRole({
        role: 'reviewerA',
        system: FINDING_REVIEWER_SYSTEM_PROMPT,
        buildPrompt: (previousError) =>
          buildFindingReviewerPrompt({
            requirement: loaded.requirement,
            spec: loaded.spec,
            plan: loaded.plan,
            ir: loaded.ir,
            pipeline: loaded.pipeline,
            modulesApi,
            finding: findingText,
            previousError,
          }),
        schema: FINDING_REVIEWER_SCHEMA,
      }),
      invokeRole({
        role: 'reviewerB',
        system: FINDING_REVIEWER_SYSTEM_PROMPT,
        buildPrompt: (previousError) =>
          buildFindingReviewerPrompt({
            requirement: loaded.requirement,
            spec: loaded.spec,
            plan: loaded.plan,
            ir: loaded.ir,
            pipeline: loaded.pipeline,
            modulesApi,
            finding: findingText,
            previousError,
          }),
        schema: FINDING_REVIEWER_SCHEMA,
      }),
    ]);

    const reviewA = verifyFindingReviewAgainstIr(rawA, loaded.ir, modulesApi);
    const reviewB = verifyFindingReviewAgainstIr(rawB, loaded.ir, modulesApi);
    const verdict = combineFindingVerdicts(reviewA.verdict, reviewB.verdict);

    let summary = '';
    if (verdict === 'valid') {
      summary = '两位审查员一致确认用户发现属实，建议按复审意见返工修订。';
    } else if (verdict === 'invalid') {
      summary = '两位审查员一致判断用户发现不属实，当前设计正常。';
    } else {
      summary = '两位审查员意见未完全一致或证据不足，建议人工复核或按意见返工确认。';
    }

    const reasons = [];
    if (verdict === 'valid' || verdict === 'unsure') {
      const prefix = verdict === 'valid' ? '用户发现（复审属实）' : '用户发现（复审待确认）';
      reasons.push(`${prefix}：${findingText}`);
      for (const [label, rev] of [
        ['审查员 A', reviewA],
        ['审查员 B', reviewB],
      ]) {
        if (rev.verdict === 'valid' || rev.verdict === 'unsure') {
          const sugg = rev.suggestion ? `（建议：${rev.suggestion}）` : '';
          reasons.push(`${label}复审意见：${rev.explanation}${sugg}`);
        }
      }
    }

    const result = {
      verdict,
      reviews: {
        a: reviewA,
        b: reviewB,
      },
      summary,
      reasons,
    };

    emit('done', summary, { verdict, summary, reasons });
    return result;
  } catch (err) {
    const msg =
      err instanceof DesignAbortedError || (signal && signal.aborted)
        ? '用户发现复审已取消'
        : err && err.message
          ? err.message
          : String(err);
    emit('failed', msg);
    throw err;
  }
}

module.exports = {
  reviewUserFinding,
  verifyFindingReviewAgainstIr,
  combineFindingVerdicts,
};
