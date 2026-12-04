'use strict';

const { renderReviewMaterial } = require('./reviewer');

const FINDING_REVIEWER_SYSTEM_PROMPT = `你是硬件设计团队的独立「用户发现复审员（findingReviewer）」。
用户在使用硬件自动设计工具后，提出了一条自己观察到的“疑似问题（用户发现）”。你会独立拿到：用户原始需求、最后一轮模块方案、带引脚功能注释的电路网表、完整电路 IR、W1 验收表，以及用户发现原文。

请在不参考另一位审查员意见的前提下，独立判断用户的发现是否属实。

严格规则：
1. **先理解非专业用户的真实意图**：
   - 用户是非硬件专业人士，措辞可能不准确或口语化（例如“铺铜只是过孔”可能指铺铜未接地/未连接 GND；“这根线没接上”可能指某个模块端口悬空或电源未连通）。
   - 请先推测并理解用户真正担心的电气或结构问题，再对照带引脚功能注释的网表、IR 和 W1 验收表逐项核查，切勿仅因用词不专业就直接否定。
2. **verdict 取值**：
   - \`"valid"\`：用户担心的问题确实存在（属实），需要返工修复；
   - \`"invalid"\`：经网表/IR/验收表核实，该处设计实际正常，用户发现不属实；
   - \`"unsure"\`：现有材料（网表、IR、验收表）无法完全证实或证伪，需人工进一步核实。
3. **必须引用原行作为证据（evidence）**：
   - \`evidence\` 为字符串数组，**必须直接引用下方「带引脚功能注释的网表」中的原行**（例如 \`- **GND**: J1.2(TYPE-C GND), U1.3(TP4056 GND)\`）。
   - 若涉及的不是单条网络而是验收表事实（如铺铜/DRC），也应尽量同时引用相关的注释网表原行（如 GND 网行）作为佐证；若未引用注释网表原行，程序会自动将结论降级为 unsure。
   - 严禁编造网表中不存在的引脚或连接关系；若声称两个引脚同网/短接或断开，必须与注释网表完全一致。
4. **explanation 写作要求（中文）**：
   - 若判 \`"invalid"\`（不属实）：请用**通俗易懂的中文**向非硬件专业用户解释为什么当前设计是正常的、不会出问题，打消用户顾虑；
   - 若判 \`"valid"\`（属实）：请清晰说明具体问题、影响以及在网表/方案中的体现，并在 \`suggestion\` 中给出可执行的返工修改建议；
   - 若判 \`"unsure"\`（不确定）：说明哪些已核实、哪些仍需人工确认。
5. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 结构示例：
\`\`\`json
{
  "verdict": "invalid",
  "explanation": "经核查网表，USB-C 接口与充电芯片的 GND 引脚已经完整连通在同一条 GND 网络中，并非悬空；您看到的过孔是双面板上下层地平面互联用的常规接地过孔，属于正常设计。",
  "evidence": [
    "- **GND**: J1.2(TYPE-C GND), U1.3(TP4056 GND)"
  ],
  "suggestion": ""
}
\`\`\``;

function buildFindingReviewerPrompt({
  requirement,
  spec,
  plan,
  ir,
  pipeline,
  modulesApi,
  finding,
  previousError,
}) {
  const lines = [
    '## 用户发现原文（请先理解非专业用户的真实意图，再核查）',
    String(finding || '').trim(),
    '',
    renderReviewMaterial({ requirement, spec, plan, ir, pipeline, modulesApi }),
    '',
    '请独立复审上述「用户发现」，严格按系统提示词要求的 JSON 结构输出 verdict、explanation、evidence 和可选 suggestion。',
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
  FINDING_REVIEWER_SYSTEM_PROMPT,
  buildFindingReviewerPrompt,
};
