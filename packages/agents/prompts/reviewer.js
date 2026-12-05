'use strict';

const defaultModules = require('../../modules');

const REVIEWER_SYSTEM_PROMPT = `你是硬件设计团队的独立「审查员（reviewer）」。
你会独立拿到：用户需求、设计规格（spec）、模块方案（plan，含模块端口表与 connections）、带引脚功能注释的电路网表、完整电路 IR 以及 W1 确定性流水线验收报告。
请在不参考其他审查员意见的前提下，独立判断设计是否满足需求、模块连接与电气逻辑是否存在风险、W1 验收是否存在未通过项。

严格规则：
1. verdict 只能是 "pass" 或 "fail"。若存在明显功能缺失、电气隐患或 W1 关键验收未通过，必须判 "fail"。
2. issues 为数组，每条问题必须包含 severity（"high" | "medium" | "low"）、where（具体网络名或位号.引脚号）、problem（具体问题）、suggestion（可执行的修改建议）。无问题时返回空数组 []。
3. 事实核对与证据要求：
   - 每条 issue 必须引用具体的「位号.引脚号」与「网络名」，并先核对下方「带引脚功能注释的网表」中该网络的实际引脚功能，再下结论；
   - **每条 severity="high" 的问题，必须在 problem 中先完整引用「带引脚功能注释的网表」里相关网络的完整引脚行作为证据**（例如：\`- **usb_CC1**: J1.A5(TYPE-C CC1), R1.1(5.1k)\` 与 \`- **GND**: ... R1.2(5.1k) ...\`）；若引用不出对应的网表完整引脚行，或网表事实与你的推断不符，**不得标为 high**；
   - 对“短接”“短路”“钳位”“同网冲突”类结论，必须明确列出两个被短接的功能引脚（如 U2.3 与 R6.1），并确认它们确实出现在同一条网络中，严禁凭网名猜测或把不同网络的引脚混为一谈。
4. 常见标准接法清单（以下均属数据手册推荐的标准接法，切勿误报为故障）：
   - **555 无稳态多谐振荡器（LMC555 / NE555）**：RESET（引脚 4）直接接 VCC 是标准使能接法（不需要额外外部复位电路）；CONT（引脚 5）经 10nF~100nF 电容接地是标准抗干扰接法；TRIG（引脚 2）与 THRES（引脚 6）短接并接定时电容是标准无稳态接法。
   - **USB-C 受电端（Sink / UFP）**：CC1（A5）与 CC2（B5）各自独立经 5.1kΩ 电阻下拉到 GND；在网表中表现为 CC1 与 R1.1 同网、R1.2 在 GND 网（CC2 同理），这正是正确的 5.1kΩ 下拉接法，而非未接地。
   - **TP4056 锂电充电芯片**：TEMP（引脚 1）不使用 NTC 温度检测时直接接 GND 是数据手册标准接法；CE（引脚 8）接 VCC 使能充电。
   - **RC 积分呼吸灯**：555 OUT 经电阻接积分电容与三极管基极，电容另一端接 GND，由 555 OUT 高低电平交替对电容充放电形成缓慢升降斜坡，属于标准拓扑。
5. 仿真参考原则：内置电路仿真与电源完整性仿真均为近似模型，结论要结合仿真数值与实际电路连接综合判断，不可仅凭单条近似偏差武断误判，也不可忽视明显的功能/压降/温升异常。
6. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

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
 * 渲染仿真检查中文摘要（电路仿真 + 电源完整性）
 */
function renderSimSummary(sim) {
  if (!sim || (!sim.circuit && !sim.pi)) return '（未执行仿真）';
  const lines = [];
  const c = sim.circuit;
  if (c) {
    lines.push('### 电路仿真摘要（近似模型）');
    if (c.error && (!Array.isArray(c.checks) || c.checks.length === 0)) {
      lines.push(`- 未执行：${c.error}`);
    } else {
      for (const chk of c.checks || []) {
        lines.push(
          `- [${chk.status}] ${chk.title || chk.id}：期望=${chk.expected ?? '-'}，实测=${chk.measured ?? '-'}${chk.note ? `（${chk.note}）` : ''}`
        );
      }
      if (Array.isArray(c.unsupported) && c.unsupported.length > 0) {
        lines.push(`- 不支持器件：${c.unsupported.join(', ')}`);
      }
    }
  }
  const pi = sim.pi;
  if (pi) {
    lines.push('### 电源完整性（PI）摘要（近似模型）');
    if (pi.error && (!Array.isArray(pi.nets) || pi.nets.length === 0)) {
      lines.push(`- 未执行：${pi.error}`);
    } else if (!Array.isArray(pi.nets) || pi.nets.length === 0) {
      lines.push(`- 未执行：${pi.note || '无可求解电源轨'}`);
    } else {
      for (const n of pi.nets) {
        lines.push(
          `- ${n.net}：最大压降 ${Number(n.maxDropMv || 0).toFixed(2)} mV，最低电压 ${Number(n.minV || 0).toFixed(4)} V，温升估计(近似) ${Number(n.tempRiseC || 0).toFixed(2)} °C`
        );
      }
    }
  }
  return lines.length > 0 ? lines.join('\n') : '（未执行仿真）';
}

/**
 * 渲染完整的审查材料（同时供 buildReviewerPrompt 与文档示例复用）
 */
function renderReviewMaterial({ requirement, spec, plan, ir, pipeline, sim, modulesApi }) {
  const effectiveSim = sim || pipeline?.sim || null;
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
    '## 仿真检查摘要',
    renderSimSummary(effectiveSim),
    '',
    '## W1 确定性流水线验收报告',
    JSON.stringify(pipelineSummary, null, 2),
  ];
  return lines.join('\n');
}

function buildReviewerPrompt({ requirement, spec, plan, ir, pipeline, sim, modulesApi, previousError }) {
  const lines = [
    renderReviewMaterial({ requirement, spec, plan, ir, pipeline, sim, modulesApi }),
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
  renderSimSummary,
  renderReviewMaterial,
};
