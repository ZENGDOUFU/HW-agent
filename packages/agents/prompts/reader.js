'use strict';

const DEFAULT_MAX_PAGES_CHARS = 24000;

const MODULE_JSON_EXAMPLE = {
  format: 'lceda-agent/module@1',
  id: 'buck_mp1584',
  title: 'MP1584 降压稳压模块',
  desc: '输入 4.5~28V、输出可调（默认 3.3V/3A）同步降压电源模块；待确认：EN 引脚内部上拉阈值详见手册第 7 页',
  status: 'draft',
  source: {
    lcsc: 'C14289',
    datasheetUrl: 'https://example.com/MP1584.pdf',
    refs: [
      { claim: '输入电压范围 4.5V~28V，最大输出电流 3A', page: 1 },
      { claim: '引脚定义：1=SW, 2=EN, 3=COMP, 4=FB, 5=GND, 6=FREQ, 7=VIN, 8=BST', page: 3 },
      { claim: '典型应用电路与反馈分压公式 VOUT = 0.8 * (1 + R1/R2)', page: 9 },
    ],
  },
  params: {
    vout: { type: 'number', default: 3.3, desc: '输出电压 V', min: 0.8, max: 20 },
    rBottom: { type: 'number', default: 10000, desc: '反馈下电阻 Ω', min: 1000, max: 100000 },
  },
  components: [
    { role: 'main', lcsc: 'C14289', refPrefix: 'U', desc: 'MP1584 降压芯片' },
    { role: 'cin', kind: 'capacitor', value: '22uF', package: '0805', refPrefix: 'C', desc: '输入去耦电容' },
    { role: 'cout', kind: 'capacitor', value: '22uF', package: '0805', refPrefix: 'C', desc: '输出滤波电容' },
    { role: 'l1', kind: 'inductor', value: '4.7uH', package: '0805', refPrefix: 'L', desc: '功率电感' },
    { role: 'rfb_top', kind: 'resistor', value: '{{ calc.rTop }}', package: '0603', refPrefix: 'R', desc: '反馈上电阻' },
    { role: 'rfb_bot', kind: 'resistor', value: '{{ params.rBottom }}', package: '0603', refPrefix: 'R', desc: '反馈下电阻' },
  ],
  calc: {
    rTop: 'rBottom * (vout / 0.8 - 1)',
  },
  nets: [
    { name: 'SW', pins: ['main.SW', 'l1.1'] },
    { name: 'FB', pins: ['main.FB', 'rfb_top.2', 'rfb_bot.1'] },
  ],
  ports: [
    { name: 'VIN', kind: 'power_in', voltageMin: 4.5, voltageMax: 28, currentMa: 3000, pins: ['main.VIN', 'cin.1'] },
    { name: 'VOUT', kind: 'power_out', voltageMin: 0.8, voltageMax: 20, currentMa: 3000, pins: ['l1.2', 'cout.1', 'rfb_top.1'] },
    { name: 'GND', kind: 'ground', pins: ['main.GND', 'cin.2', 'cout.2', 'rfb_bot.2'] },
  ],
  noConnect: ['main.COMP'],
  pinNames: {
    C14289: {
      1: 'SW',
      2: 'EN',
      3: 'COMP',
      4: 'FB',
      5: 'GND',
      6: 'FREQ',
      7: 'VIN',
      8: 'BST',
    },
  },
  sim: { model: 'unsupported' },
};

const READER_SYSTEM_PROMPT = `你是硬件团队的「手册解读员（reader）」。
你的职责是根据器件料号信息、嘉立创器件库实测引脚真值表、以及芯片数据手册相关页原文，提炼出一个严格符合 \`lceda-agent/module@1\` 规范的声明式 JSON 模块草稿。

严格规则：
1. 只输出一个合法 JSON 对象，不要输出任何额外解释；如使用代码块请用 \`\`\`json 包裹。
2. 必须包含 \`format: "lceda-agent/module@1"\`、\`status: "draft"\`、\`id\`（小写字母+数字+下划线）、\`title\`（中文标题）、\`desc\`（给 AI 看的一句话说明）、\`source\`、\`params\`、\`components\`、\`calc\`、\`nets\`、\`ports\`、\`noConnect\`、\`pinNames\`、\`sim\`。
3. **引脚真值铁律**：
   - 主芯片（role="main"）的引脚引用只能使用「引脚真值表」中真实存在的引脚名或引脚号（\`main.<引脚名或引脚号>\`），严禁编造真值表里不存在的引脚。
   - \`pinNames\` 必须按真值表如实填写 \`{ "<主芯片LCSC>": { "<引脚号>": "<引脚名>" } }\`。
   - 未使用的引脚必须按手册要求放入 \`noConnect\`（悬空）或接入 \`GND\`/\`VIN\` 等正确网络，不得遗漏。
4. **外围被动件规则**：
   - 电阻、电容、电感等外围被动件写 \`kind\`（\`"resistor" | "capacitor" | "inductor"\`）+ \`value\` + \`package\`（如 \`"0603"\`、\`"0805"\`）+ \`refPrefix\`，**不要写 \`lcsc\`**（由程序从基础库被动件表自动选料）。
   - 主芯片写 \`role: "main"\` 和真实 \`lcsc\` 料号。
5. **端口（ports）规范**：
   - 每个对外端口写清 \`name\`、\`kind\`（\`power_in | power_out | power_io | ground | signal_in | signal_out | gpio | i2c_sda | i2c_scl | swdio | swclk\`）、\`pins\`。
   - 电源端口（\`power_in\` / \`power_out\` / \`power_io\`）必须写清电压（固定电压写 \`voltage\`，范围写 \`voltageMin\` 与 \`voltageMax\`）以及 \`currentMa\`。
6. **计算公式（calc）规范**：
   - 若手册给出了参数计算公式（如反馈分压电阻、PROG 充电电流设定电阻、定时阻容等），写入 \`calc\` 对象并在元件 \`value\` 中用 \`{{ calc.<名> }}\` 或 \`{{ params.<名> }}\` 引用。
   - \`calc\` 表达式只允许数字、参数名、\`+ - * / ( )\`、\`Math.min/max/sqrt\`，禁止使用其他函数或语句。
7. **页码证据与诚实原则**：
   - 每个关键结论（工作电压/电流、引脚定义、典型电路、极限参数、公式）必须在 \`source.refs\` 中列出 \`{ "claim": "结论简述", "page": 页码数字 }\`。
   - 手册中未写明或不确定的信息，严禁编造，必须写入 \`desc\` 的「待确认：...」中。
8. **看图识别材料核验规则**：
   - 补充材料中标注「看图识别（第 N 页）」的内容来自视觉模型转写，可能存在个别字符、连线或数值识别误差。
   - 引脚号与引脚名称**一律以「嘉立创器件库实测引脚真值表」为准**，不得被看图识别结果覆盖。
   - 若手册原文文字与看图识别结果中的元件值或参数不一致，**以手册原文文字为准**，并在 \`desc\` 或 \`source.refs\` 中注明差异；看图识别中标注“看不清”的部分须写入 \`desc\` 的「待确认：...」。

完整 JSON 示例：
\`\`\`json
${JSON.stringify(MODULE_JSON_EXAMPLE, null, 2)}
\`\`\``;

/**
 * 格式化引脚真值表为可读 Markdown 表格
 */
function formatPinTruthTable(pinTruth) {
  const pins = Array.isArray(pinTruth?.pins) ? pinTruth.pins : [];
  if (pins.length === 0) return '（无引脚真值数据）';
  const lines = ['| 引脚号 | 引脚名 | 类型 |', '| --- | --- | --- |'];
  for (const p of pins) {
    lines.push(`| ${p.number ?? '-'} | ${p.name ?? '-'} | ${p.type ?? '-'} |`);
  }
  return lines.join('\n');
}

/**
 * 格式化手册相关页原文并控制总长度
 */
function formatRelevantPages(relevantPages, maxChars = DEFAULT_MAX_PAGES_CHARS) {
  const pages = Array.isArray(relevantPages) ? relevantPages : [];
  if (pages.length === 0) return '（无手册文本页）';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_PAGES_CHARS;
  const chunks = [];
  let used = 0;

  for (const item of pages) {
    const pageNo = item?.page ?? '?';
    const rawText = String(item?.text || '').trim();
    if (!rawText) continue;
    const header = `### [手册第 ${pageNo} 页]\n`;
    const remain = limit - used - header.length;
    if (remain <= 80) {
      chunks.push(`（后续页因长度上限 ${limit} 字符已截断）`);
      break;
    }
    const body = rawText.length > remain ? `${rawText.slice(0, remain)}\n...（本页已截断）` : rawText;
    chunks.push(`${header}${body}`);
    used += header.length + body.length + 2;
  }

  return chunks.length > 0 ? chunks.join('\n\n') : '（无手册文本页）';
}

/**
 * 格式化看图识别转写页并控制总长度
 */
function formatVisionPages(visionPages, maxChars = DEFAULT_MAX_PAGES_CHARS) {
  const pages = Array.isArray(visionPages) ? visionPages : [];
  if (pages.length === 0) return '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_PAGES_CHARS;
  const chunks = [];
  let used = 0;

  for (const item of pages) {
    const pageNo = item?.page ?? '?';
    const rawText = String(item?.text || '').trim();
    if (!rawText) continue;
    const header = `### [看图识别（第 ${pageNo} 页）]\n`;
    const remain = limit - used - header.length;
    if (remain <= 80) {
      chunks.push(`（后续看图识别页因长度上限 ${limit} 字符已截断）`);
      break;
    }
    const body = rawText.length > remain ? `${rawText.slice(0, remain)}\n...（本页已截断）` : rawText;
    chunks.push(`${header}${body}`);
    used += header.length + body.length + 2;
  }

  return chunks.join('\n\n');
}

function buildReaderPrompt({ part, pinTruth, relevantPages, visionPages, maxPagesChars, previousError }) {
  const partInfo = {
    lcsc: part?.lcsc || '',
    name: part?.name || '',
    manufacturer: part?.manufacturer || '',
    package: part?.package || '',
    partClass: part?.partClass || '',
    description: part?.description || '',
    datasheetUrl: part?.datasheetUrl || '',
  };

  const lines = [
    '## 器件料号信息',
    JSON.stringify(partInfo, null, 2),
    '',
    '## 嘉立创器件库实测引脚真值表（引脚号与引脚名以此表为准）',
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

  lines.push('', '请根据以上资料输出严格符合 `lceda-agent/module@1` 规范的模块 JSON 草稿。');

  if (previousError) {
    lines.push(
      '',
      '## 上一次输出未通过校验，请逐条修正以下错误后重新输出完整 JSON：',
      String(previousError)
    );
  }

  return lines.join('\n');
}

module.exports = {
  READER_SYSTEM_PROMPT,
  MODULE_JSON_EXAMPLE,
  DEFAULT_MAX_PAGES_CHARS,
  formatPinTruthTable,
  formatRelevantPages,
  formatVisionPages,
  buildReaderPrompt,
};
