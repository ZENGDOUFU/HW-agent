'use strict';

/**
 * 安全数学表达式求值器（词法分析 + 递归下降）
 *
 * 仅允许：
 * - 数字字面量（整数、小数、科学计数法）
 * - 标识符（参数名 / calc 名）
 * - 算术运算符：+ - * / ( )
 * - 白名单数学函数：Math.min / Math.max / Math.sqrt / Math.round
 *
 * 严禁 eval / new Function / 任意属性访问 / 非白名单函数调用。
 */

const ALLOWED_MATH_FNS = Object.freeze({
  min: { fn: (...args) => Math.min(...args), minArgs: 1, maxArgs: Infinity },
  max: { fn: (...args) => Math.max(...args), minArgs: 1, maxArgs: Infinity },
  sqrt: { fn: (x) => Math.sqrt(x), minArgs: 1, maxArgs: 1 },
  round: { fn: (x) => Math.round(x), minArgs: 1, maxArgs: 1 },
});

const FORBIDDEN_IDENTS = new Set([
  'constructor',
  '__proto__',
  'prototype',
  'process',
  'global',
  'globalThis',
  'require',
  'module',
  'exports',
  'eval',
  'Function',
  'window',
  'self',
  'this',
]);

/**
 * 词法分析
 * @param {string} src
 * @returns {Array<{ type: string, value: any, pos: number }>}
 */
function tokenize(src) {
  if (typeof src !== 'string') {
    throw new Error('表达式必须是字符串');
  }
  const tokens = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // 数字（支持 123, 3.14, .5, 1e3, 2.5e-6）
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(src[i + 1]))) {
      const start = i;
      let hasDot = false;
      while (i < len && (/[0-9]/.test(src[i]) || (src[i] === '.' && !hasDot))) {
        if (src[i] === '.') hasDot = true;
        i++;
      }
      if (i < len && (src[i] === 'e' || src[i] === 'E')) {
        i++;
        if (i < len && (src[i] === '+' || src[i] === '-')) i++;
        const expStart = i;
        while (i < len && /[0-9]/.test(src[i])) i++;
        if (i === expStart) {
          throw new Error(`位置 ${start} 处数字科学计数法格式非法`);
        }
      }
      const raw = src.slice(start, i);
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        throw new Error(`位置 ${start} 处数字非法: "${raw}"`);
      }
      tokens.push({ type: 'NUMBER', value: num, pos: start });
      continue;
    }

    // 标识符或 Math.<fn>
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_]/.test(src[i])) i++;
      const ident = src.slice(start, i);

      if (ident === 'Math') {
        if (src[i] !== '.') {
          throw new Error(`位置 ${start} 处 "Math" 只能调用白名单方法 (${Object.keys(ALLOWED_MATH_FNS).join('/')})`);
        }
        i++; // skip '.'
        const fnStart = i;
        while (i < len && /[A-Za-z0-9_]/.test(src[i])) i++;
        const fnName = src.slice(fnStart, i);
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_MATH_FNS, fnName)) {
          throw new Error(`不允许调用 Math.${fnName || '(空)'}，仅允许 Math.${Object.keys(ALLOWED_MATH_FNS).join(' / Math.')}`);
        }
        tokens.push({ type: 'MATH_FN', value: fnName, pos: start });
        continue;
      }

      if (FORBIDDEN_IDENTS.has(ident)) {
        throw new Error(`禁止使用保留或危险标识符: "${ident}"`);
      }

      tokens.push({ type: 'IDENT', value: ident, pos: start });
      continue;
    }

    // 单字符运算符与分隔符
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '(' || ch === ')' || ch === ',') {
      tokens.push({ type: ch, value: ch, pos: i });
      i++;
      continue;
    }

    if (ch === '.') {
      throw new Error(`位置 ${i} 处禁止属性访问 "."`);
    }

    throw new Error(`位置 ${i} 处存在不支持的字符: "${ch}"`);
  }

  tokens.push({ type: 'EOF', value: null, pos: len });
  return tokens;
}

/**
 * 解析表达式为 AST（同时收集引用的变量名）
 * @param {string} src
 */
function parseExpr(src) {
  const tokens = tokenize(src);
  if (tokens.length === 1 && tokens[0].type === 'EOF') {
    throw new Error('表达式不能为空');
  }
  let pos = 0;
  const refs = new Set();

  function peek() {
    return tokens[pos];
  }
  function consume(expectedType) {
    const tok = tokens[pos];
    if (expectedType && tok.type !== expectedType) {
      throw new Error(`位置 ${tok.pos} 处期望 "${expectedType}"，实际为 "${tok.type}"`);
    }
    pos++;
    return tok;
  }

  function parseAdd() {
    let left = parseMul();
    while (peek().type === '+' || peek().type === '-') {
      const op = consume().type;
      const right = parseMul();
      left = { type: 'Binary', op, left, right };
    }
    return left;
  }

  function parseMul() {
    let left = parseUnary();
    while (peek().type === '*' || peek().type === '/') {
      const op = consume().type;
      const right = parseUnary();
      left = { type: 'Binary', op, left, right };
    }
    return left;
  }

  function parseUnary() {
    if (peek().type === '+' || peek().type === '-') {
      const op = consume().type;
      const arg = parseUnary();
      return { type: 'Unary', op, arg };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (tok.type === 'NUMBER') {
      consume();
      return { type: 'Number', value: tok.value };
    }
    if (tok.type === 'MATH_FN') {
      consume();
      consume('(');
      const args = [];
      if (peek().type !== ')') {
        args.push(parseAdd());
        while (peek().type === ',') {
          consume(',');
          args.push(parseAdd());
        }
      }
      consume(')');
      const spec = ALLOWED_MATH_FNS[tok.value];
      if (args.length < spec.minArgs || args.length > spec.maxArgs) {
        throw new Error(`Math.${tok.value} 参数个数错误: 实际 ${args.length}`);
      }
      return { type: 'MathCall', name: tok.value, args };
    }
    if (tok.type === 'IDENT') {
      consume();
      // 禁止普通标识符后紧跟 '(' 调用函数
      if (peek().type === '(') {
        throw new Error(`禁止调用非白名单函数: "${tok.value}(...)"`);
      }
      refs.add(tok.value);
      return { type: 'Ident', name: tok.value };
    }
    if (tok.type === '(') {
      consume('(');
      const inner = parseAdd();
      consume(')');
      return inner;
    }
    throw new Error(`位置 ${tok.pos} 处语法错误，意外的 token: "${tok.type}"`);
  }

  const ast = parseAdd();
  if (peek().type !== 'EOF') {
    throw new Error(`位置 ${peek().pos} 处存在多余内容: "${peek().value}"`);
  }
  return { ast, refs: [...refs] };
}

function evalAst(node, vars) {
  switch (node.type) {
    case 'Number':
      return node.value;
    case 'Ident': {
      if (!Object.prototype.hasOwnProperty.call(vars, node.name)) {
        throw new Error(`未知变量: "${node.name}"`);
      }
      const val = vars[node.name];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`变量 "${node.name}" 不是有限数字`);
      }
      return val;
    }
    case 'Unary': {
      const v = evalAst(node.arg, vars);
      return node.op === '-' ? -v : +v;
    }
    case 'Binary': {
      const l = evalAst(node.left, vars);
      const r = evalAst(node.right, vars);
      let res;
      if (node.op === '+') res = l + r;
      else if (node.op === '-') res = l - r;
      else if (node.op === '*') res = l * r;
      else if (node.op === '/') {
        if (r === 0) throw new Error('表达式发生除以 0 错误');
        res = l / r;
      }
      if (!Number.isFinite(res)) {
        throw new Error(`运算结果非有限数字 (${node.op})`);
      }
      return res;
    }
    case 'MathCall': {
      const args = node.args.map((a) => evalAst(a, vars));
      const res = ALLOWED_MATH_FNS[node.name].fn(...args);
      if (!Number.isFinite(res)) {
        throw new Error(`Math.${node.name} 结果非有限数字`);
      }
      return res;
    }
    default:
      throw new Error(`未知 AST 节点类型: ${node.type}`);
  }
}

/**
 * 求值单个安全数学表达式
 * @param {string} expr
 * @param {Record<string, number>} [vars]
 * @returns {number}
 */
function evalSafeExpr(expr, vars = {}) {
  const { ast } = parseExpr(expr);
  return evalAst(ast, vars || {});
}

/**
 * 校验表达式语法、安全白名单与变量引用
 * @param {string} expr
 * @param {Iterable<string>} [allowedVars]
 * @returns {{ ok: boolean, refs: string[], error?: string }}
 */
function validateSafeExpr(expr, allowedVars) {
  try {
    const { refs } = parseExpr(expr);
    if (allowedVars) {
      const allowedSet = new Set(allowedVars);
      for (const r of refs) {
        if (!allowedSet.has(r)) {
          return { ok: false, refs, error: `表达式引用了未知变量: "${r}"` };
        }
      }
    }
    return { ok: true, refs };
  } catch (err) {
    return { ok: false, refs: [], error: err.message };
  }
}

/**
 * 对模块的 calc 对象按依赖拓扑求值，检测循环依赖与未知名
 * @param {Record<string, string|number>} calcObj
 * @param {Record<string, any>} [params]
 * @returns {Record<string, number>}
 */
function evalCalcMap(calcObj, params = {}) {
  const result = {};
  if (!calcObj || typeof calcObj !== 'object') return result;

  const entries = Object.entries(calcObj);
  if (entries.length === 0) return result;

  // 先把数值型 params 放入求值环境
  const env = Object.create(null);
  for (const [k, v] of Object.entries(params || {})) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      env[k] = v;
    }
  }

  // 解析全部 calc 表达式
  const parsedMap = new Map();
  for (const [name, raw] of entries) {
    if (FORBIDDEN_IDENTS.has(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`calc 名称非法: "${name}"`);
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      parsedMap.set(name, { ast: { type: 'Number', value: raw }, refs: [] });
    } else if (typeof raw === 'string') {
      parsedMap.set(name, parseExpr(raw));
    } else {
      throw new Error(`calc.${name} 必须是表达式字符串或数字`);
    }
  }

  // DFS 拓扑求值 + 环检测
  const state = new Map(); // 0=未访问, 1=求值中, 2=已完成
  function resolve(name, stack) {
    const st = state.get(name) || 0;
    if (st === 2) return env[name];
    if (st === 1) {
      const cycle = [...stack.slice(stack.indexOf(name)), name].join(' -> ');
      throw new Error(`calc 存在循环依赖: ${cycle}`);
    }
    state.set(name, 1);
    const { ast, refs } = parsedMap.get(name);
    for (const dep of refs) {
      if (parsedMap.has(dep)) {
        resolve(dep, [...stack, name]);
      } else if (!Object.prototype.hasOwnProperty.call(env, dep)) {
        throw new Error(`calc.${name} 引用了未知变量: "${dep}"`);
      }
    }
    const val = evalAst(ast, env);
    env[name] = val;
    result[name] = val;
    state.set(name, 2);
    return val;
  }

  for (const [name] of entries) {
    resolve(name, []);
  }
  return result;
}

module.exports = {
  evalSafeExpr,
  validateSafeExpr,
  evalCalcMap,
  ALLOWED_MATH_FNS: Object.keys(ALLOWED_MATH_FNS),
};
