'use strict';

const defaultModules = require('../../modules');

const REVIEWER_SYSTEM_PROMPT = `你是硬件设计团队的独立「审查员（reviewer）」。
你会独立拿到：用户需求、设计规格（spec）、模块方案（plan，含模块端口表与 connections）、带引脚功能注释的电路网表、完整电路 IR 以及 W1 确定性流水线验收报告。
请在不参考其他审查员意见的前提下，独立判断设计是否满足需求、模块连接与电气逻辑是否存在风险、W1 验收是否存在未通过项。

严格规则：
1. verdict 只能是 "pass" 或 "fail"。若存在明显功能缺失、电气隐患或 W1 关键验收未通过，必须判 "fail"。
2. issues 为数组，每条问题必须包含 severity（"high" | "medium" | "low"）、where（具体网络名或位号.引脚号）、problem（具体问题）、suggestion（可执行的修改建议）。无问题时返回空数组 []。
3. 事实核对要求：
   - 每条 issue 必须引用具体的「位号.引脚号」与「网络名」，并先核对下方「带引脚功能注释的网表」中该网络的实际引脚功能，再下结论；
   - 对“短接”“短路”“钳位”“同网冲突”类结论，必须明确列出两个被短接的功能引脚（如 U2.3 与 R6.1），并确认它们确实出现在同一条网络中，严禁凭网名猜测或把不同网络的引脚混为一谈。
4. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 结构示例：
\`\`\`json
{
  "verdict": "pass",
  "summary": "方案覆盖全部需求，供电与地连接正确，W1 原理图/PCB DRC 与网表比对全部通过",
  "issues": []
}
\`\`\``;

/**
 * 将 IR 的网络列表渲染为带器件型号与引脚功能注释的可读列表
 * 格式：网络名: 位号.引脚号(器件型号 引脚名/功能), ...
 */
function renderAnnotatedNets(ir, modulesApi) {
  if (!ir || !Array.isArray(ir.nets)) return '（无网络信息）';
  const getPinFn =
    (modulesApi && typeof modulesApi.getPinFunctionName === 'function'
      ? modulesApi.getPinFunctionName
      : defaultModules.getPinFunctionName) || (() => null);

  const compMap = new Map();
  for (const c of ir.components || []) {
    if (c && c.ref) compMap.set(c.ref, c);
  }

  const lines = [];
  for (const net of ir.nets) {
    const annotatedPins = (net.pins || []).map((pinRef) => {
      const str = String(pinRef || '').trim();
      const dot = str.indexOf('.');
      if (dot <= 0) return str;
      const ref = str.slice(0, dot);
      const pin = str.slice(dot + 1);
      const comp = compMap.get(ref);
      if (!comp) return str;
      const model = comp.value || comp.lcsc || ref;
      const fn = getPinFn(comp.lcsc, pin);
      return fn ? `${str}(${model} ${fn})` : `${str}(${model})`;
    });
    lines.push(`- **${net.name}**: ${annotatedPins.join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * 渲染模块端口表与 plan.connections，便于审查员对照模块级连接
 */
function renderModulePortsAndConnections(plan, modulesApi) {
  if (!plan || !Array.isArray(plan.modules)) return '（无模块方案信息）';
  const catalog =
    modulesApi && typeof modulesApi.listModules === 'function'
      ? modulesApi.listModules()
      : defaultModules.listModules();
  const modMap = new Map((catalog || []).map((m) => [m.id, m]));

  const lines = ['### 模块端口表'];
  for (const item of plan.modules) {
    const mod = modMap.get(item.id);
    const portsDesc = (mod?.ports || [])
      .map((p) => {
        let volt = '';
        if (typeof p.voltage === 'number') volt = `, ${p.voltage}V`;
        else if (typeof p.voltageMin === 'number' && typeof p.voltageMax === 'number') {
          volt = `, ${p.voltageMin}~${p.voltageMax}V`;
        }
        return `${p.name}(${p.kind}${volt})`;
      })
      .join(', ');
    lines.push(`- \`${item.inst}\` (${item.id}): ${portsDesc || '无端口定义'}`);
  }

  lines.push('', '### 模块级连接（plan.connections）');
  if (Array.isArray(plan.connections) && plan.connections.length > 0) {
    for (const c of plan.connections) {
      lines.push(`- \`${c.from}\` → \`${c.to}\``);
    }
  } else {
    lines.push('（无连接）');
  }
  return lines.join('\n');
}

/**
 * 渲染完整的审查材料（同时供 buildReviewerPrompt 与文档示例复用）
 */
function renderReviewMaterial({ requirement, spec, plan, ir, pipeline, modulesApi }) {
  const pipelineSummary = pipeline
    ? {
        passed: pipeline.passed,
        failedStep: pipeline.failedStep || null,
        error: pipeline.error || null,
        acceptance: pipeline.acceptance || [],
        steps: pipeline.steps || [],
      }
    : null;

  const lines = [
    '## 用户需求',
    String(requirement || '').trim(),
    '',
    '## 设计规格（Spec）',
    JSON.stringify(spec, null, 2),
    '',
    '## 模块端口表与模块连接',
    renderModulePortsAndConnections(plan, modulesApi),
    '',
    '## 带引脚功能注释的网表（以实际 IR 为准）',
    renderAnnotatedNets(ir, modulesApi),
    '',
    '## 模块方案（Plan JSON）',
    JSON.stringify(plan, null, 2),
    '',
    '## 电路 IR（原始 JSON）',
    JSON.stringify(ir, null, 2),
    '',
    '## W1 确定性流水线验收报告',
    JSON.stringify(pipelineSummary, null, 2),
  ];
  return lines.join('\n');
}

function buildReviewerPrompt({ requirement, spec, plan, ir, pipeline, modulesApi, previousError }) {
  const lines = [
    renderReviewMaterial({ requirement, spec, plan, ir, pipeline, modulesApi }),
    '',
    '请独立审查上述材料，严格按系统提示词要求的 JSON 结构输出 verdict、summary 和 issues。',
  ];
  if (previousError) {
    lines.push(
      '',
      '## 上一次输出未通过校验，请修正以下问题后重新输出完整 JSON：',
      String(previousError)
    );
  }
  return lines.join('\n');
}

module.exports = {
  REVIEWER_SYSTEM_PROMPT,
  buildReviewerPrompt,
  renderAnnotatedNets,
  renderModulePortsAndConnections,
  renderReviewMaterial,
};
