'use strict';

/**
 * 嘉立创工艺档案与下单清单（W5 第 1 节）
 * 注意：以下工艺数值与换料费常量均采用保守默认值，
 * 标注“待确认，以 docs/jlc-process.md 为准”。
 */

// 贴片扩展库换料费（元/种），待确认，以 docs/jlc-process.md 与官网为准
const EXTENDED_PART_FEE_CNY = 20;

// 走线/过孔/铺铜档位规则（单位：mm），待确认，以 docs/jlc-process.md 为准
const TRACE_TIER_RULES = {
  standard: {
    label: '常规（≥ 0.15mm / 6mil）',
    minTraceWidthMm: 0.15, // 6mil，待确认，以 docs/jlc-process.md 为准
    minClearanceMm: 0.15, // 6mil，待确认，以 docs/jlc-process.md 为准
    minViaHoleMm: 0.3, // 0.3mm 孔径，待确认，以 docs/jlc-process.md 为准
    minViaDiameterMm: 0.6, // 0.6mm 外径，待确认，以 docs/jlc-process.md 为准
    pourClearanceMm: 0.25, // 0.25mm 铺铜间距，待确认，以 docs/jlc-process.md 为准
  },
  fine: {
    label: '精细（≥ 0.10mm / 4mil）',
    minTraceWidthMm: 0.1, // 4mil，待确认，以 docs/jlc-process.md 为准
    minClearanceMm: 0.1, // 4mil，待确认，以 docs/jlc-process.md 为准
    minViaHoleMm: 0.2, // 0.2mm 孔径，待确认，以 docs/jlc-process.md 为准
    minViaDiameterMm: 0.45, // 0.45mm 外径，待确认，以 docs/jlc-process.md 为准
    pourClearanceMm: 0.2, // 0.20mm 铺铜间距，待确认，以 docs/jlc-process.md 为准
  },
};

const PROCESS_OPTION_SCHEMA = [
  // design 组（影响设计/导出）
  {
    key: 'layers',
    label: '板层数',
    group: 'design',
    default: 2,
    options: [
      { value: 2, label: '2 层' },
      { value: 4, label: '4 层', disabled: true, note: '暂不支持自动布线' },
    ],
  },
  {
    key: 'copperOz',
    label: '外层铜厚',
    group: 'design',
    default: 1,
    options: [
      { value: 1, label: '1 oz（35μm）', note: '常规免费/低价档，待确认，以 docs/jlc-process.md 为准' },
      { value: 2, label: '2 oz（70μm）', note: '高载流加价档，待确认，以 docs/jlc-process.md 为准' },
    ],
  },
  {
    key: 'traceTier',
    label: '线宽线距档位',
    group: 'design',
    default: 'standard',
    options: [
      {
        value: 'standard',
        label: '常规（≥ 0.15mm / 6mil）',
        note: '过孔 0.3/0.6mm、铺铜间距 0.25mm（待确认，以 docs/jlc-process.md 为准）',
      },
      {
        value: 'fine',
        label: '精细（≥ 0.10mm / 4mil）',
        note: '过孔 0.2/0.45mm、铺铜间距 0.20mm（待确认，以 docs/jlc-process.md 为准）',
      },
    ],
  },
  {
    key: 'colorSilkscreen',
    label: '彩色丝印',
    group: 'design',
    default: false,
    options: [
      { value: false, label: '否（普通丝印）' },
      { value: true, label: '是（导出嘉立创彩色丝印 Gerber）', note: '待确认，以 docs/jlc-process.md 为准' },
    ],
  },

  // order 组（只在下单页选，程序记录并生成清单）
  {
    key: 'boardThicknessMm',
    label: '板厚',
    group: 'order',
    default: 1.6,
    options: [
      { value: 0.8, label: '0.8 mm' },
      { value: 1.0, label: '1.0 mm' },
      { value: 1.2, label: '1.2 mm' },
      { value: 1.6, label: '1.6 mm（常规默认）' },
      { value: 2.0, label: '2.0 mm' },
    ],
  },
  {
    key: 'solderMaskColor',
    label: '阻焊颜色',
    group: 'order',
    default: 'green',
    options: [
      { value: 'green', label: '绿色' },
      { value: 'black', label: '黑色' },
      { value: 'white', label: '白色' },
      { value: 'blue', label: '蓝色' },
      { value: 'red', label: '红色' },
      { value: 'yellow', label: '黄色' },
      { value: 'purple', label: '紫色' },
    ],
  },
  {
    key: 'silkscreenColor',
    label: '字符颜色',
    group: 'order',
    default: 'white',
    options: [
      { value: 'white', label: '白色' },
      { value: 'black', label: '黑色', note: '通常配合白色阻焊使用' },
    ],
  },
  {
    key: 'surfaceFinish',
    label: '表面处理',
    group: 'order',
    default: 'hasl_leaded',
    options: [
      { value: 'hasl_leaded', label: '有铅喷锡' },
      { value: 'hasl_leadfree', label: '无铅喷锡' },
      { value: 'enig', label: '沉金（ENIG）', note: '细间距推荐，待确认，以 docs/jlc-process.md 为准' },
    ],
  },
  {
    key: 'quantity',
    label: '打样数量',
    group: 'order',
    default: 5,
    options: [
      { value: 5, label: '5 片' },
      { value: 10, label: '10 片' },
      { value: 20, label: '20 片' },
      { value: 50, label: '50 片' },
    ],
  },
];

function listProcessOptions() {
  return PROCESS_OPTION_SCHEMA.map((item) => ({
    key: item.key,
    label: item.label,
    group: item.group,
    default: item.default,
    options: item.options.map((o) => ({ ...o })),
  }));
}

function getDefaultProcess() {
  const out = {};
  for (const item of PROCESS_OPTION_SCHEMA) {
    out[item.key] = item.default;
  }
  return out;
}

function getTraceTierRules(traceTier) {
  return TRACE_TIER_RULES[traceTier] || TRACE_TIER_RULES.standard;
}

/**
 * 归一化工艺参数：补齐默认值，拦截非法或禁用项并记录 warnings
 */
function normalizeProcess(input) {
  const defaults = getDefaultProcess();
  const warnings = [];

  if (input === undefined || input === null) {
    return { ok: true, process: defaults, warnings };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      process: defaults,
      warnings: ['工艺配置格式无效，已回退为默认工艺'],
    };
  }

  const process = { ...defaults };

  for (const schema of PROCESS_OPTION_SCHEMA) {
    const rawVal = input[schema.key];
    if (rawVal === undefined || rawVal === null || rawVal === '') {
      continue;
    }

    // 兼容字符串数字/布尔
    let coerced = rawVal;
    if (typeof schema.default === 'number' && typeof rawVal === 'string') {
      const n = Number(rawVal);
      if (Number.isFinite(n)) coerced = n;
    } else if (typeof schema.default === 'boolean' && typeof rawVal === 'string') {
      if (rawVal === 'true') coerced = true;
      if (rawVal === 'false') coerced = false;
    }

    const matched = schema.options.find((o) => o.value === coerced);
    if (!matched) {
      warnings.push(`${schema.label}（${schema.key}）取值 "${rawVal}" 不在支持列表中，已回退为默认值 ${schema.default}`);
      continue;
    }
    if (matched.disabled) {
      warnings.push(
        `${schema.label}="${matched.label}" 当前不可用（${matched.note || '已禁用'}），已回退为默认值 ${schema.default}`
      );
      continue;
    }
    process[schema.key] = matched.value;
  }

  // 常见搭配提醒：白油+白字可读性差
  if (process.solderMaskColor === 'white' && process.silkscreenColor === 'white') {
    warnings.push('阻焊颜色为白色且字符颜色为白色，丝印可能难以辨认，建议将字符颜色改为黑色');
  }

  return { ok: true, process, warnings };
}

/**
 * 生成下单页勾选清单（中文，供界面“下单页请这样选”展示与一键复制）
 */
function orderChecklist(inputProcess) {
  const { process } = normalizeProcess(inputProcess);
  const checklist = [];
  for (const schema of PROCESS_OPTION_SCHEMA) {
    const val = process[schema.key];
    const matched = schema.options.find((o) => o.value === val);
    checklist.push({
      key: schema.key,
      group: schema.group,
      label: schema.label,
      value: matched ? matched.label : String(val),
    });
  }
  return checklist;
}

module.exports = {
  EXTENDED_PART_FEE_CNY,
  TRACE_TIER_RULES,
  listProcessOptions,
  getDefaultProcess,
  getTraceTierRules,
  normalizeProcess,
  orderChecklist,
};
