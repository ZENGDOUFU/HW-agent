'use strict';

/**
 * 选型推荐员（recommender）提示词与两步构建函数（W8 第 1 节）
 *
 * 第一步：根据用户需求与已有模块目录，提出 2～3 个方案方向及关键器件需求（每方案 ≤6 个）。
 * 第二步：根据程序在嘉立创器件库实时搜索到的真实候选，从候选中挑选最终器件并给出推荐方案。
 */

const RECOMMENDER_STEP1_SYSTEM_PROMPT = `你是硬件设计团队的「选型推荐员（recommender）」。
你的第一步任务是根据用户的自然语言需求，提出 2～3 个可行的硬件方案方向，并为每个方案列出关键器件需求（如主控、电源、充电管理、传感器、驱动芯片等），供程序去嘉立创器件库实时检索真实料号。

严格规则：
1. 输出 2～3 个有明显区分度的方案方向（如低成本基础版、高集成/高性能版、易于焊接/扩展版）。
2. 每个方案的关键器件需求（needs）数量必须在 1～6 个之间（严禁超过 6 个）。
3. 每条需求写清功能说明（need）与适合嘉立创搜索的英文/型号关键词（query，如 "TP4056"、"AMS1117-3.3"、"NE555"、"CH32V203"、"ESP32-C3"、"SHT40"）。
4. 优先考虑已有模块目录中已验证的芯片，但在需求更适合新芯片时也可以提出新器件方案。
5. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 结构示例：
\`\`\`json
{
  "directions": [
    {
      "id": "opt_1",
      "title": "经典 555 呼吸灯方案",
      "summary": "纯模拟 555 + 锂电充电，成本低、免编程",
      "pros": ["无需写固件", "物料均为基础库"],
      "cons": ["呼吸曲线固定，不可编程"],
      "difficulty": "简单",
      "estCost": "约 ¥15~25",
      "needs": [
        { "need": "单节锂电线性充电芯片", "query": "TP4056" },
        { "need": "定时器振荡芯片", "query": "NE555" }
      ]
    }
  ]
}
\`\`\``;

const RECOMMENDER_STEP2_SYSTEM_PROMPT = `你是硬件设计团队的「选型推荐员（recommender）」。
程序已根据你第一步提出的器件需求，在嘉立创器件库中实时检索出了真实候选器件，并标注了哪些器件在模块库中已有（inLibrary: true）、哪些需要自动建模（inLibrary: false）。

你的第二步任务是：从真实候选中为每个方案挑选最合适的器件，输出完整的推荐方案列表，并选出推荐方案（recommendedId）及推荐理由。

严格规则：
1. **严禁编造立创编号（lcsc）**！每个器件的 lcsc 必须严格来自对应需求给出的候选列表（candidates）。
2. 同等功能下优先选择：模块库已有（inLibrary: true）且为基础库（Basic Part）的器件；若需要新芯片，优先选常见封装与资料齐全的候选。
3. recommendedId 必须是 options 中某一个方案的 id。
4. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 结构示例：
\`\`\`json
{
  "options": [
    {
      "id": "opt_1",
      "title": "经典 555 呼吸灯方案",
      "summary": "纯模拟 555 + 锂电充电，成本低、免编程",
      "pros": ["无需写固件", "模块库已有，直接可用"],
      "cons": ["不可编程"],
      "difficulty": "简单",
      "estCost": "约 ¥15~25",
      "parts": [
        {
          "need": "单节锂电线性充电芯片",
          "lcsc": "C16581",
          "name": "TP4056",
          "package": "SOP-8-EP",
          "partClass": "Basic Part",
          "inLibrary": true,
          "moduleId": "li_charger_tp4056"
        }
      ]
    }
  ],
  "recommendedId": "opt_1",
  "reason": "该方案所需核心器件均已在模块库中验证，成本最低且无需额外建模。"
}
\`\`\``;

function buildRecommenderStep1Prompt({ requirement, moduleCatalog, previousError }) {
  const briefCatalog = (Array.isArray(moduleCatalog) ? moduleCatalog : []).map((m) => ({
    id: m.id,
    title: m.title,
    desc: m.desc,
    ...(m.source && m.source.lcsc ? { lcsc: m.source.lcsc } : {}),
  }));

  const lines = [
    '## 用户需求',
    String(requirement || '').trim(),
    '',
    '## 当前已验证模块目录（供参考）',
    JSON.stringify(briefCatalog, null, 2),
    '',
    '请提出 2～3 个方案方向及每个方案的关键器件需求（每方案 1～6 个），严格按 JSON 格式输出。',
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

function buildRecommenderStep2Prompt({ requirement, directionsWithCandidates, previousError }) {
  const lines = [
    '## 用户需求',
    String(requirement || '').trim(),
    '',
    '## 各方案方向与嘉立创实时检索候选（只能从 candidates 中选择 lcsc）',
    JSON.stringify(directionsWithCandidates, null, 2),
    '',
    '请从上述真实候选中为每个方案挑选具体器件，输出 options、recommendedId 和 reason。严禁编造不在 candidates 中的 lcsc 编号！',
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
  RECOMMENDER_STEP1_SYSTEM_PROMPT,
  RECOMMENDER_STEP2_SYSTEM_PROMPT,
  buildRecommenderStep1Prompt,
  buildRecommenderStep2Prompt,
};
