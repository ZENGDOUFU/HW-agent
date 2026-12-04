'use strict';

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * 将角色名规范化为环境变量片段（如 reviewerB -> REVIEWERB）
 */
function normalizeRoleEnvKey(role) {
  if (!role || typeof role !== 'string') return '';
  return role.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

/**
 * 按角色解析环境变量配置，优先读 LCEDA_LLM_<ROLE>_*，缺省回退 LCEDA_LLM_*
 * 注意：返回对象中的 apiKey 仅在发请求时使用，绝不打印或写入日志
 */
function resolveRoleConfig({ role, model, env = process.env } = {}) {
  const roleKey = normalizeRoleEnvKey(role);
  const pick = (suffix) => {
    if (roleKey) {
      const roleVal = env[`LCEDA_LLM_${roleKey}_${suffix}`];
      if (roleVal !== undefined && String(roleVal).trim() !== '') {
        return String(roleVal).trim();
      }
    }
    const baseVal = env[`LCEDA_LLM_${suffix}`];
    return baseVal !== undefined ? String(baseVal).trim() : '';
  };

  const baseUrl = pick('BASE_URL');
  const apiKey = pick('API_KEY');
  const resolvedModel = (model && String(model).trim()) || pick('MODEL');

  return {
    baseUrl,
    apiKey,
    model: resolvedModel,
    rolePrefix: roleKey ? `LCEDA_LLM_${roleKey}_` : 'LCEDA_LLM_',
  };
}

/**
 * 拼接 OpenAI 兼容 /chat/completions 接口地址
 */
function buildCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * 提取 OpenAI 兼容响应文本
 */
function extractMessageContent(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return '';
}

/**
 * 创建 OpenAI 兼容协议的 llm 调用函数（支持依赖注入 env / fetchImpl）
 */
function createOpenAiLlm({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  return async function llm({ role, agent, model, system, prompt, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
    // agent 参数在独立 OpenAI 兼容客户端中忽略，保留与约定一致的签名
    void agent;

    if (typeof fetchImpl !== 'function') {
      throw new Error('当前 Node 环境不支持全局 fetch，请升级到 Node 20+');
    }

    const cfg = resolveRoleConfig({ role, model, env });
    if (!cfg.baseUrl) {
      throw new Error(`未配置模型接口地址：请设置 ${cfg.rolePrefix}BASE_URL 或 LCEDA_LLM_BASE_URL`);
    }
    if (!cfg.model) {
      throw new Error(`未配置模型名称：请设置 ${cfg.rolePrefix}MODEL / LCEDA_LLM_MODEL 或通过参数传入 model`);
    }

    const url = buildCompletionsUrl(cfg.baseUrl);
    const messages = [];
    if (system && String(system).trim()) {
      messages.push({ role: 'system', content: String(system) });
    }
    messages.push({ role: 'user', content: String(prompt || '') });

    const controller = new AbortController();
    let timedOut = false;
    const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`LLM 请求超时（>${effectiveTimeout}ms）`));
    }, effectiveTimeout);

    const onExternalAbort = () => {
      controller.abort(signal.reason || new Error('LLM 请求已取消'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error('LLM 请求已取消');
      }
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const headers = {
      'Content-Type': 'application/json',
    };
    if (cfg.apiKey) {
      headers.Authorization = `Bearer ${cfg.apiKey}`;
    }

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model,
          messages,
        }),
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        const snippet = rawText.slice(0, 300);
        throw new Error(`LLM 接口返回 HTTP ${res.status} (model=${cfg.model}): ${snippet}`);
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error(`LLM 接口返回的不是合法 JSON: ${rawText.slice(0, 200)}`);
      }

      const content = extractMessageContent(data);
      if (!content) {
        throw new Error(`LLM 接口返回内容为空 (model=${cfg.model})`);
      }
      return content;
    } catch (err) {
      if (timedOut) {
        throw new Error(`LLM 请求超时（>${effectiveTimeout}ms, model=${cfg.model}）`);
      }
      if (signal && signal.aborted) {
        throw new Error('LLM 请求已取消');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

const llm = createOpenAiLlm();

module.exports = {
  llm,
  createOpenAiLlm,
  resolveRoleConfig,
  buildCompletionsUrl,
};
