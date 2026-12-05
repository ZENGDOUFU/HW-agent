'use strict';

const { renderAnnotatedNets } = require('./reviewer');
const {
  formatPinTruthTable,
  formatRelevantPages,
  formatVisionPages,
  DEFAULT_MAX_PAGES_CHARS,
} = require('./reader');

const MODULE_REVIEWER_SYSTEM_PROMPT = `你是硬件设计团队的独立「模块审查员（moduleReviewer）」。
你的职责是独立审核由手册解读员生成的声明式模块草稿（\`lceda-agent/module@1\`），对照芯片数据手册原文、实测引脚真值表、程序校验结果与试画流水线验收表，找出所有电气、引脚、参数或手册依据错误。

逐项核对清单：
1. **引脚用途核对**：对照引脚真值表与手册 Pin Description，逐引脚核对 \`nets\`、\`ports\`、\`noConnect\` 是否与手册定义一致，未用引脚是否按手册正确处理（悬空/接地/接电源）。
2. **典型电路与器件取值**：对照手册 Typical Application，核对外围电阻、电容、电感取值与封装是否合理，\`calc\` 计算公式是否与手册公式一致、单位是否匹配。
3. **端口电压与电流**：核对 \`ports\` 的 \`kind\`、\`voltage\`/\`voltageMin\`/\`voltageMax\`、\`currentMa\` 是否与手册 Recommended Operating Conditions 一致。
4. **极限参数安全**：核对推荐值、默认参数与试画连接是否超过手册 Absolute Maximum Ratings。
5. **试画验收表**：核对试画流水线的原理图/网表/PCB/DRC 验收结果是否存在失败项。
6. **看图识别材料核验**：若提供「看图识别（第 N 页）」材料，需知其由视觉模型转写，可能存在识别错误；引脚定义**必须以实测引脚真值表为准**；元件值若手册原文文字与看图识别不一致，**以手册原文文字为准**并标注差异。

严格规则：
1. \`verdict\` 只能是 \`"pass"\` 或 \`"fail"\`。若存在引脚接错、关键外围器件缺失/取值错误、超过极限参数或试画关键项失败，必须判 \`"fail"\`。
2. \`issues\` 为数组，每条问题必须包含：
   - \`severity\`：\`"high" | "medium" | "low"\`
   - \`where\`：具体引脚号/角色/位号.引脚号/网络名（如 \`main.FB\`、\`U1.4\`、\`ports.VIN\`）
   - \`problem\`：**必须附带手册页码或引脚号证据**（例如「见手册第 9 页：FB 基准为 0.8V，但公式写成 1.2V」或「引脚 5(GND) 未接入 GND 端口」）
   - \`suggestion\`：可执行的修改建议
   - 可选 \`page\`（手册页码数字）
3. 严禁凭空编造引脚或网络关系；涉及试画网表同网/断开判断时，必须先核对下方「试画带注释网表」中的实际引脚行。
4. 只输出一个合法 JSON 对象，不要输出多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 示例：
\`\`\`json
{
  "verdict": "pass",
  "summary": "引脚定义与手册第 3 页一致，反馈分压公式与第 9 页一致，试画验收全部通过",
  "issues": []
}
\`\`\``;

function renderModuleReviewMaterial({
  part,
  pinTruth,
  relevantPages,
  visionPages,
  draft,
  validation,
  buildTest,
  ir,
  modulesApi,
  maxPagesChars = DEFAULT_MAX_PAGES_CHARS,
}) {
  const buildSummary = buildTest
    ? {
        ok: Boolean(buildTest.ok),
        passed: Boolean(buildTest.passed),
        failedStep: buildTest.failedStep || null,
        error: buildTest.error || null,
        acceptance: buildTest.acceptance || [],
      }
    : null;

  const lines = [
    '## 器件料号信息',
    JSON.stringify(part || {}, null, 2),
    '',
    '## 实测引脚真值表',
    formatPinTruthTable(pinTruth),
    '',
    '## 芯片数据手册相关页原文（带页码）',
    formatRelevantPages(relevantPages, maxPagesChars),
  ];

  const visionText = formatVisionPages(visionPages, maxPagesChars);
  if (visionText) {
    lines.push(
      '',
      '## 芯片数据手册看图识别补充材料（可能含识别误差：引脚以真值表为准，元件值若文字与看图不一致以文字为准并标注）',
      visionText
    );
  }

  lines.push(
    '',
    '## 模块草稿（JSON）',
    JSON.stringify(draft || {}, null, 2),
    '',
    '## 程序校验结果（validateModuleJson）',
    JSON.stringify(validation || {}, null, 2),
    '',
    '## 试画验收表',
    JSON.stringify(buildSummary, null, 2)
  );

  if (ir && Array.isArray(ir.nets)) {
    lines.push(
      '',
      '## 试画带注释网表（以实际 IR 为准）',
      renderAnnotatedNets(ir, modulesApi)
    );
  }

  return lines.join('\n');
}

function buildModuleReviewerPrompt({
  part,
  pinTruth,
  relevantPages,
  visionPages,
  draft,
  validation,
  buildTest,
  ir,
  modulesApi,
  maxPagesChars,
  previousError,
}) {
  const lines = [
    renderModuleReviewMaterial({
      part,
      pinTruth,
      relevantPages,
      visionPages,
      draft,
      validation,
      buildTest,
      ir,
      modulesApi,
      maxPagesChars,
    }),
    '',
    '请独立审查上述模块草稿与试画结果，严格按系统提示词要求的 JSON 结构输出 verdict、summary 和 issues。',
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
  MODULE_REVIEWER_SYSTEM_PROMPT,
  renderModuleReviewMaterial,
  buildModuleReviewerPrompt,
};
