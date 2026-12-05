'use strict';

const PLANNER_SYSTEM_PROMPT = `你是硬件设计团队的「需求方案师（planner）」。
你的职责是根据用户的自然语言需求，从给定的「已验证模块目录」中选择合适模块，输出结构化的设计规格（spec）与模块组合方案（plan）。

严格规则：
1. 只能从「已验证模块目录」中选择模块 id，严禁发明目录中不存在的模块。
2. 严禁写引脚级连线或元器件位号（如 R1.1、U1.4），connections 只能写「实例名.端口名」（如 usb.VBUS -> chg.VIN）。
3. 只能使用模块目录中声明的端口名，且注意电源/地/信号端口方向与电压兼容（如 power_out -> power_in、ground -> ground）。
4. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 结构示例：
\`\`\`json
{
  "spec": {
    "summary": "锂电池供电的 555 呼吸灯板，支持 Type-C 5V 充电",
    "power": "USB-C 5V 输入经锂电充电管理给单节 3.7V 锂电池充电，电池供电给 555 呼吸灯电路",
    "features": ["Type-C 5V 充电", "555 呼吸灯效果", "紧凑双层板"],
    "constraints": { "maxWidthMm": 50, "maxHeightMm": 40 },
    "locked": {}
  },
  "plan": {
    "name": "t1-breathing-light",
    "board": { "widthMm": 50, "heightMm": 40, "layers": 2 },
    "modules": [
      { "inst": "usb", "id": "usb_c_power_in", "params": {} },
      { "inst": "chg", "id": "lipo_charger", "params": { "chargeCurrentMa": 500 } },
      { "inst": "led", "id": "ne555_breathing_led", "params": {} }
    ],
    "connections": [
      { "from": "usb.VBUS", "to": "chg.VIN" },
      { "from": "usb.GND", "to": "chg.GND" },
      { "from": "chg.VBAT", "to": "led.VCC" },
      { "from": "chg.GND", "to": "led.GND" }
    ],
    "notes": "采用 50x40mm 双层板，满足基础供电与呼吸灯需求"
  }
}
\`\`\``;

function buildPlannerPrompt({ requirement, moduleCatalog, previousError, rework, recommendation }) {
  const lines = [
    `## 用户需求`,
    String(requirement || '').trim(),
    '',
    `## 已验证模块目录（只能从中选择）`,
    JSON.stringify(moduleCatalog, null, 2),
  ];

  if (recommendation && recommendation.selectedOption) {
    const sel = recommendation.selectedOption;
    lines.push(
      '',
      '## 选型推荐选定方案（请严格按此选定方案组网）',
      `- 方案名称：${sel.title || sel.id}`,
      `- 方案简介：${sel.summary || ''}`
    );
    if (Array.isArray(sel.parts) && sel.parts.length > 0) {
      lines.push('- 选定关键器件：');
      for (const p of sel.parts) {
        const modTag = p.moduleId
          ? p.tempModule
            ? `对应模块 \`${p.moduleId}\`（本次临时模块，未入库）`
            : `对应模块 \`${p.moduleId}\``
          : '无对应模块';
        lines.push(`  - ${p.need}：${p.name || p.lcsc}（${p.lcsc}，${p.package || '未知封装'}）— ${modTag}`);
      }
    }
    const unavailable = Array.isArray(recommendation.unavailableParts)
      ? recommendation.unavailableParts
      : [];
    if (unavailable.length > 0) {
      lines.push(
        '',
        '### 以下器件自动建模不可用（禁止使用，请改用目录中其他可用模块或替代方案）'
      );
      for (const u of unavailable) {
        lines.push(`- ${u.name || u.lcsc}（${u.lcsc}）：不可用（${u.reason || '自动建模失败'}）`);
      }
    }
  }

  if (rework && typeof rework === 'object') {
    const designReasons = Array.isArray(rework.designReasons)
      ? rework.designReasons
      : Array.isArray(rework.reasons)
        ? rework.reasons
        : [];
    const knownLimitations = Array.isArray(rework.knownLimitations) ? rework.knownLimitations : [];
    lines.push(
      '',
      `## 第 ${rework.round || 2} 轮返工修订指令`,
      '上一轮设计未通过验收或交叉审查，请根据以下返工意见修订方案：',
      '1. **只能修改模块参数、增删已验证模块、或修改模块间连接（或调整板框尺寸）**；',
      '2. **严禁修改、删减或曲解用户的原始需求**；',
      '3. 仍须严格遵守模块目录与端口连接规则，输出完整的 spec 和 plan JSON。',
      '',
      '### 返工意见',
      ...(designReasons.length > 0
        ? designReasons.map((r, i) => `${i + 1}. ${r}`)
        : ['（本轮无设计层面的返工意见，请复核并保持方案完整）'])
    );
    if (knownLimitations.length > 0) {
      lines.push(
        '',
        '### 已知限制（程序或模块库层面，AI 改方案无法解决）',
        '以下限制属于程序/工具或模块库能力边界，**严禁为了绕过这些限制而删减或弱化用户的核心需求**（例如不能因为缺少 Wi-Fi 模块就静默交付无 Wi-Fi 的板子）；若核心需求因此无法满足，请在 `plan.notes` 中明确写明「核心需求未满足：<原因>」，以便系统将结论标为 `needs_human` 交由人工处理：',
        ...knownLimitations.map((item, i) => {
          const cat = item && item.category ? `[${item.category}] ` : '';
          const txt = typeof item === 'string' ? item : item?.text || '';
          return `${i + 1}. ${cat}${txt}`;
        })
      );
    }
    lines.push(
      '',
      '### 上一轮方案（供修订）',
      JSON.stringify(rework.previousPlan || {}, null, 2)
    );
  }

  lines.push('', '请严格按系统提示词要求的 JSON 结构输出 spec 和 plan。');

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
  PLANNER_SYSTEM_PROMPT,
  buildPlannerPrompt,
};
