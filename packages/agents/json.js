'use strict';

/**
 * 清理 JSON 字符串中的尾逗号（仅处理字符串字面量之外的 `, }` 和 `, ]`）
 */
function stripTrailingCommas(input) {
  let out = '';
  let inString = false;
  let escaped = false;
  const len = input.length;

  for (let i = 0; i < len; i += 1) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < len && /\s/.test(input[j])) j += 1;
      if (j < len && (input[j] === '}' || input[j] === ']')) {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/**
 * 从文本中按括号配对提取第一个完整的 JSON 对象或数组切片
 */
function findBalancedJsonSlice(text) {
  const startIdx = text.search(/[\{\[]/);
  if (startIdx < 0) return null;

  const openCh = text[startIdx];
  const closeCh = openCh === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

function tryParseJson(candidate) {
  if (!candidate || typeof candidate !== 'string') return { ok: false };
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    try {
      const cleaned = stripTrailingCommas(trimmed);
      return { ok: true, value: JSON.parse(cleaned) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

/**
 * 从模型回复中稳健提取 JSON（支持 Markdown 代码块、前后说明文字、尾逗号）
 * 返回 { ok, data?, error? }
 */
function extractJson(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: '模型返回为空文本' };
  }

  // 1. 优先尝试直接解析全文
  const direct = tryParseJson(text);
  if (direct.ok) return { ok: true, data: direct.value };

  // 2. 尝试提取 ```json ... ``` 或 ``` ... ``` 代码块
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(text)) !== null) {
    const parsed = tryParseJson(match[1]);
    if (parsed.ok) return { ok: true, data: parsed.value };
  }

  // 3. 尝试按首尾配对括号提取
  const slice = findBalancedJsonSlice(text);
  if (slice) {
    const parsed = tryParseJson(slice);
    if (parsed.ok) return { ok: true, data: parsed.value };
    return { ok: false, error: `提取到 JSON 片段但解析失败: ${parsed.error}` };
  }

  return { ok: false, error: '未在模型回复中找到合法 JSON 对象' };
}

/**
 * 零依赖简易 JSON Schema 校验
 * 支持：type, required, properties, items, enum, minLength, min, max, pattern
 */
function validateSchema(data, schema, pathPrefix = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') {
    return { ok: true, errors };
  }

  if (schema.type) {
    const actualType = Array.isArray(data)
      ? 'array'
      : data === null
        ? 'null'
        : typeof data;
    if (actualType !== schema.type) {
      errors.push(`${pathPrefix} 期望类型 ${schema.type}，实际为 ${actualType}`);
      return { ok: false, errors };
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(data)) {
    errors.push(`${pathPrefix} 取值必须在 [${schema.enum.join(', ')}] 中，实际为 ${JSON.stringify(data)}`);
  }

  if (typeof data === 'string') {
    if (typeof schema.minLength === 'number' && data.trim().length < schema.minLength) {
      errors.push(`${pathPrefix} 字符串长度不能小于 ${schema.minLength}`);
    }
    if (schema.pattern && !schema.pattern.test(data)) {
      errors.push(`${pathPrefix} 格式不符合要求`);
    }
  }

  if (typeof data === 'number') {
    if (!Number.isFinite(data)) {
      errors.push(`${pathPrefix} 必须是有限数字`);
    }
    if (typeof schema.min === 'number' && data < schema.min) {
      errors.push(`${pathPrefix} 不能小于 ${schema.min}`);
    }
    if (typeof schema.max === 'number' && data > schema.max) {
      errors.push(`${pathPrefix} 不能大于 ${schema.max}`);
    }
  }

  if (Array.isArray(data)) {
    if (typeof schema.minLength === 'number' && data.length < schema.minLength) {
      errors.push(`${pathPrefix} 数组长度不能小于 ${schema.minLength}`);
    }
    if (schema.items) {
      for (let i = 0; i < data.length; i += 1) {
        const sub = validateSchema(data[i], schema.items, `${pathPrefix}[${i}]`);
        if (!sub.ok) errors.push(...sub.errors);
      }
    }
  }

  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (data[key] === undefined || data[key] === null) {
          errors.push(`${pathPrefix}.${key} 为必填字段`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (data[key] !== undefined) {
          const sub = validateSchema(data[key], propSchema, `${pathPrefix}.${key}`);
          if (!sub.ok) errors.push(...sub.errors);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

const PLAN_SCHEMA = {
  type: 'object',
  required: ['name', 'board', 'modules', 'connections'],
  properties: {
    name: { type: 'string', minLength: 1 },
    board: {
      type: 'object',
      required: ['widthMm', 'heightMm'],
      properties: {
        widthMm: { type: 'number', min: 1 },
        heightMm: { type: 'number', min: 1 },
        layers: { type: 'number', min: 1 },
      },
    },
    modules: {
      type: 'array',
      minLength: 1,
      items: {
        type: 'object',
        required: ['inst', 'id'],
        properties: {
          inst: { type: 'string', minLength: 1 },
          id: { type: 'string', minLength: 1 },
          params: { type: 'object' },
        },
      },
    },
    connections: {
      type: 'array',
      items: {
        type: 'object',
        required: ['from', 'to'],
        properties: {
          from: { type: 'string', minLength: 3, pattern: /^[^.\s]+\.[^.\s]+$/ },
          to: { type: 'string', minLength: 3, pattern: /^[^.\s]+\.[^.\s]+$/ },
        },
      },
    },
    notes: { type: 'string' },
  },
};

const PLANNER_SCHEMA = {
  type: 'object',
  required: ['spec', 'plan'],
  properties: {
    spec: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'string', minLength: 1 },
        power: { type: 'string' },
        features: { type: 'array', items: { type: 'string' } },
        constraints: { type: 'object' },
        locked: { type: 'object' },
      },
    },
    plan: PLAN_SCHEMA,
  },
};

const SOURCER_SCHEMA = {
  type: 'object',
  required: ['plan'],
  properties: {
    plan: PLAN_SCHEMA,
    adjustments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['inst', 'param', 'reason'],
        properties: {
          inst: { type: 'string', minLength: 1 },
          param: { type: 'string', minLength: 1 },
          reason: { type: 'string', minLength: 1 },
        },
      },
    },
    notes: { type: 'string' },
  },
};

const REVIEWER_SCHEMA = {
  type: 'object',
  required: ['verdict', 'issues'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'where', 'problem', 'suggestion'],
        properties: {
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          where: { type: 'string', minLength: 1 },
          problem: { type: 'string', minLength: 1 },
          suggestion: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

const FINDING_REVIEWER_SCHEMA = {
  type: 'object',
  required: ['verdict', 'explanation', 'evidence'],
  properties: {
    verdict: { type: 'string', enum: ['valid', 'invalid', 'unsure'] },
    explanation: { type: 'string', minLength: 1 },
    evidence: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
    },
    suggestion: { type: 'string' },
  },
};

module.exports = {
  extractJson,
  validateSchema,
  stripTrailingCommas,
  PLAN_SCHEMA,
  PLANNER_SCHEMA,
  SOURCER_SCHEMA,
  REVIEWER_SCHEMA,
  FINDING_REVIEWER_SCHEMA,
};
