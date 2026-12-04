'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../lceda');
const { runPipeline: defaultRunPipeline } = require('../core');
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

/**
 * 渲染中文设计报告 Markdown
 */
function renderDesignReportMarkdown(report) {
  const lines = [];
  lines.push(`# 硬件自动设计报告：${report.plan?.name || '未命名工程'}`);
  lines.push('');
  lines.push(`- **运行时间**：${report.startedAt}`);
  lines.push(`- **总耗时**：${report.totalDurationMs} ms`);
  lines.push(`- **总结论**：${report.summary}`);
  if (report.error) {
    lines.push(`- **错误信息**：${report.error}`);
  }
  lines.push('');

  lines.push('## 1. 用户需求');
  lines.push('');
  lines.push(report.requirement || '（无）');
  lines.push('');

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
  maxRetries = 3,
  timeoutMs = 120_000,
} = {}) {
  const startAll = Date.now();
  const startedAt = new Date().toISOString();
  const ts = makeTimestamp();

  const baseOutDir = outDir ? path.resolve(outDir) : DEFAULT_OUT_DIR;
  const runDir = path.join(baseOutDir, `${ts}_design`);
  fs.mkdirSync(runDir, { recursive: true });

  const ALL_STAGES = ['requirement', 'plan', 'sourcing', 'schematic', 'pcb', 'drc', 'export', 'order', 'review'];
  const stageStatus = new Map();

  const emit = (stage, status, message, data) => {
    stageStatus.set(stage, status);
    if (typeof onProgress === 'function') {
      const evt = { stage, status, message };
      if (data !== undefined) evt.data = data;
      try {
        onProgress(evt);
      } catch {
        // 避免进度回调异常打断主流程
      }
    }
  };

  const calls = [];
  let spec = null;
  let plan = null;
  let ir = null;
  let planWarnings = [];
  let pipeline = null;
  const reviews = { a: null, b: null, disagreements: [] };
  let errorMsg = null;
  let ok = false;
  let cancelled = false;
  let summary = '失败';

  const modulesApi = injectedModules || require('../modules');
  const rawDriver = externalDriver || createDriver({ evidenceDir: path.join(runDir, 'evidence') });
  const { driver: trackedDriver, closeAllSessions } = wrapDriverForCleanup(rawDriver, signal);

  /**
   * 通用带重试与校验的模型调用封装
   */
  async function invokeRole({ role, system, buildPrompt, schema, extraValidate }) {
    const roleCfg = roles[role] || {};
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
  }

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
    const moduleCatalog = modulesApi.listModules();
    emit('requirement', 'done', `已加载 ${moduleCatalog.length} 个已验证模块`, {
      moduleCount: moduleCatalog.length,
    });

    // 2. 需求方案师（planner）+ validatePlan
    emit('plan', 'running', '需求方案师正在生成 Spec 与模块方案');
    const plannerData = await invokeRole({
      role: 'planner',
      system: PLANNER_SYSTEM_PROMPT,
      buildPrompt: (previousError) =>
        buildPlannerPrompt({ requirement, moduleCatalog, previousError }),
      schema: PLANNER_SCHEMA,
      extraValidate: (data) => modulesApi.validatePlan(data.plan),
    });
    spec = plannerData.spec;
    plan = plannerData.plan;
    emit('plan', 'done', `方案已通过校验：${plan.name}（${plan.modules.length} 个模块）`, {
      spec,
      plan,
    });

    // 3. 选型组装师（sourcer）+ expandPlan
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
    const expanded = modulesApi.expandPlan(plan);
    if (!expanded || !expanded.ok || !expanded.ir) {
      const errs = (expanded && expanded.errors) || ['expandPlan 返回无效结果'];
      emit('sourcing', 'failed', `展开 IR 失败: ${errs.join('; ')}`);
      throw new Error(`展开 IR 失败: ${errs.join('; ')}`);
    }
    ir = expanded.ir;
    planWarnings = Array.isArray(expanded.warnings) ? expanded.warnings : [];
    fs.writeFileSync(path.join(runDir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8');
    fs.writeFileSync(path.join(runDir, 'ir.json'), JSON.stringify(ir, null, 2), 'utf8');
    emit('sourcing', 'done', `IR 展开完成：${ir.components.length} 颗器件，${ir.nets.length} 条网络`, {
      adjustments: sourcerData.adjustments || [],
    });

    // 4. W1 确定性流水线（原理图 → 网表 → 料号 → PCB → DRC → 导出）
    checkAborted(signal);
    emit('schematic', 'running', '正在运行 W1 确定性流水线（原理图 → PCB → DRC → 导出）');
    pipeline = await runPipelineImpl({
      driver: trackedDriver,
      ir,
      outDir: path.join(runDir, 'pipeline'),
      cleanup,
    });
    checkAborted(signal);
    emitPipelineStageEvents(emit, pipeline);

    // 5. 下单阶段：W2 一律跳过
    emit('order', 'skipped', 'W2 阶段不生成下单链接');

    // 6. 双审查员并行独立交叉审查
    checkAborted(signal);
    emit('review', 'running', '两位审查员正在并行独立审查设计结果');
    const [rawReviewA, rawReviewB] = await Promise.all([
      invokeRole({
        role: 'reviewerA',
        system: REVIEWER_SYSTEM_PROMPT,
        buildPrompt: (previousError) =>
          buildReviewerPrompt({ requirement, spec, plan, ir, pipeline, modulesApi, previousError }),
        schema: REVIEWER_SCHEMA,
      }),
      invokeRole({
        role: 'reviewerB',
        system: REVIEWER_SYSTEM_PROMPT,
        buildPrompt: (previousError) =>
          buildReviewerPrompt({ requirement, spec, plan, ir, pipeline, modulesApi, previousError }),
        schema: REVIEWER_SCHEMA,
      }),
    ]);

    const reviewA = verifyReviewIssuesAgainstIr(rawReviewA, ir);
    const reviewB = verifyReviewIssuesAgainstIr(rawReviewB, ir);

    reviews.a = reviewA;
    reviews.b = reviewB;
    reviews.disagreements = computeDisagreements(reviewA, reviewB);

    const effA = reviewA.effectiveVerdict || reviewA.verdict;
    const effB = reviewB.effectiveVerdict || reviewB.verdict;
    const bothPass = effA === 'pass' && effB === 'pass';
    const hasFail = effA === 'fail' || effB === 'fail';
    const hasNeedsHuman = effA === 'needs_human' || effB === 'needs_human';
    if (!pipeline || !pipeline.passed) {
      ok = false;
      summary = 'W1 流水线未通过';
      emit('review', bothPass ? 'done' : 'failed', `审查完成（A=${effA}, B=${effB}），但 W1 流水线未通过`);
    } else if (hasFail) {
      ok = false;
      summary = '审查未通过';
      emit('review', 'failed', `交叉审查未通过（A=${effA}, B=${effB}，分歧 ${reviews.disagreements.length} 项）`, {
        disagreements: reviews.disagreements,
      });
    } else if (hasNeedsHuman) {
      ok = false;
      summary = '需人工确认';
      emit('review', 'failed', `交叉审查需人工确认（A=${effA}, B=${effB}，分歧 ${reviews.disagreements.length} 项）`, {
        disagreements: reviews.disagreements,
      });
    } else {
      ok = true;
      summary = '通过';
      emit('review', 'done', `双审查员一致通过（分歧 ${reviews.disagreements.length} 项）`, {
        disagreements: reviews.disagreements,
      });
    }
  } catch (err) {
    ok = false;
    errorMsg = err && err.message ? err.message : String(err);
    if (err instanceof DesignAbortedError || (signal && signal.aborted)) {
      cancelled = true;
      summary = '已取消';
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

  const totalDurationMs = Date.now() - startAll;
  const reportObj = {
    ok,
    summary,
    startedAt,
    totalDurationMs,
    requirement,
    runDir,
    spec,
    plan,
    planWarnings,
    ir,
    calls,
    pipeline,
    reviews,
    error: errorMsg,
  };

  const reportJsonPath = path.join(runDir, 'design-report.json');
  const reportPath = path.join(runDir, 'design-report.md');
  fs.writeFileSync(reportJsonPath, JSON.stringify(reportObj, null, 2), 'utf8');
  fs.writeFileSync(reportPath, renderDesignReportMarkdown(reportObj), 'utf8');

  const result = {
    ok,
    cancelled,
    runDir,
    spec,
    plan,
    planWarnings,
    ir,
    reviews,
    pipeline,
    calls,
    reportPath,
    reportJsonPath,
    summary,
  };
  if (errorMsg) {
    result.error = errorMsg;
  }
  return result;
}

module.exports = {
  runDesign,
  computeDisagreements,
  verifyReviewIssuesAgainstIr,
  renderDesignReportMarkdown,
  DesignAbortedError,
  DEFAULT_OUT_DIR,
  DEFAULT_MODEL_LABEL,
};
