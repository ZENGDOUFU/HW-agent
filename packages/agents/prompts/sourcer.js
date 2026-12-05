'use strict';

const SOURCER_SYSTEM_PROMPT = `你是硬件设计团队的「选型组装师（sourcer）」。
你的职责是复核需求方案师产出的模块组合方案（plan），检查每个模块的参数（如充电电流、闪烁/呼吸频率、输出电压、限流电阻等）是否与用户需求及模块目录定义一致，必要时调整模块 params，并输出最终可用于展开 IR 的 plan。

严格规则：
1. 只能保留或调整模块目录中合法的模块 id、params 和 ports，不得引入目录中不存在的模块或端口。
2. 同等功能优先选择嘉立创基础库（Basic Part）器件，以减少贴片扩展库换料费；如果方案中必须使用扩展库器件，请在 adjustments 或 notes 中说明理由。
3. 如果原方案参数已合理，可保持不变并在 adjustments 中返回空数组 []。
4. 只输出一个合法 JSON 对象，不要包含多余解释；如使用代码块请用 \`\`\`json 包裹。

输出 JSON 结构示例：
\`\`\`json
{
  "plan": {
    "name": "t1-breathing-light",
    "board": { "widthMm": 50, "heightMm": 40, "layers": 2 },
    "modules": [
      { "inst": "usb", "id": "usb_c_power_in", "params": {} },
      { "inst": "chg", "id": "lipo_charger", "params": { "chargeCurrentMa": 300 } }
    ],
    "connections": [
      { "from": "usb.VBUS", "to": "chg.VIN" },
      { "from": "usb.GND", "to": "chg.GND" }
    ],
    "notes": "已核对充电电流与默认参数"
  },
  "adjustments": [
    {
      "inst": "chg",
      "param": "chargeCurrentMa",
      "from": 500,
      "to": 300,
      "reason": "降低充电电流以适配常见小容量锂电池"
    }
  ],
  "notes": "全部模块参数与需求一致，可以展开 IR"
}
\`\`\``;

function buildSourcerPrompt({ requirement, spec, plan, moduleCatalog, previousError }) {
  const lines = [
    '## 用户需求',
    String(requirement || '').trim(),
    '',
    '## 需求规格（Spec）',
    JSON.stringify(spec, null, 2),
    '',
    '## 当前模块方案（Plan）',
    JSON.stringify(plan, null, 2),
    '',
    '## 已验证模块目录',
    JSON.stringify(moduleCatalog, null, 2),
    '',
    '请核对并确认/微调模块参数，严格按系统提示词要求的 JSON 结构输出。',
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
  SOURCER_SYSTEM_PROMPT,
  buildSourcerPrompt,
};
