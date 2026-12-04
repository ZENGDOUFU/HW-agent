'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenAiLlm, resolveRoleConfig, buildCompletionsUrl } = require('../index');

test('resolveRoleConfig 支持按角色环境变量覆盖并回退默认配置', () => {
  const env = {
    LCEDA_LLM_BASE_URL: 'https://api.vendor-a.example/v1',
    LCEDA_LLM_API_KEY: 'sk-default-secret',
    LCEDA_LLM_MODEL: 'model-a',
    LCEDA_LLM_REVIEWERB_BASE_URL: 'https://api.vendor-b.example/v1/',
    LCEDA_LLM_REVIEWERB_API_KEY: 'sk-b-secret',
    LCEDA_LLM_REVIEWERB_MODEL: 'model-b',
  };

  const a = resolveRoleConfig({ role: 'reviewerA', env });
  assert.equal(a.baseUrl, 'https://api.vendor-a.example/v1');
  assert.equal(a.apiKey, 'sk-default-secret');
  assert.equal(a.model, 'model-a');

  const b = resolveRoleConfig({ role: 'reviewerB', env });
  assert.equal(b.baseUrl, 'https://api.vendor-b.example/v1/');
  assert.equal(b.apiKey, 'sk-b-secret');
  assert.equal(b.model, 'model-b');

  // 显式传入 model 参数优先于环境变量
  const override = resolveRoleConfig({ role: 'reviewerB', model: 'model-override', env });
  assert.equal(override.model, 'model-override');
});

test('buildCompletionsUrl 正确拼接路径且不重复追加', () => {
  assert.equal(
    buildCompletionsUrl('https://api.example.com/v1/'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(
    buildCompletionsUrl('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/chat/completions'
  );
});

test('createOpenAiLlm 发起 OpenAI 兼容请求并返回文本，报错不泄露密钥', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }],
        });
      },
    };
  };

  const llm = createOpenAiLlm({
    env: {
      LCEDA_LLM_BASE_URL: 'https://api.vendor-a.example/v1',
      LCEDA_LLM_API_KEY: 'sk-top-secret-value',
      LCEDA_LLM_MODEL: 'gpt-test',
    },
    fetchImpl: fakeFetch,
  });

  const reply = await llm({
    role: 'planner',
    agent: 'ignored-agent',
    system: '你是需求方案师',
    prompt: '设计一个呼吸灯板',
  });

  assert.equal(reply, '{"ok":true}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.vendor-a.example/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-top-secret-value');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'gpt-test');
  assert.deepEqual(body.messages, [
    { role: 'system', content: '你是需求方案师' },
    { role: 'user', content: '设计一个呼吸灯板' },
  ]);

  // 错误响应不应包含 apiKey
  const failLlm = createOpenAiLlm({
    env: {
      LCEDA_LLM_BASE_URL: 'https://api.vendor-a.example/v1',
      LCEDA_LLM_API_KEY: 'sk-top-secret-value',
      LCEDA_LLM_MODEL: 'gpt-test',
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async text() {
        return 'Unauthorized';
      },
    }),
  });

  await assert.rejects(
    () => failLlm({ role: 'planner', prompt: 'hi' }),
    (err) => {
      assert.match(err.message, /HTTP 401/);
      assert.ok(!err.message.includes('sk-top-secret-value'), '错误信息不得泄露 API Key');
      return true;
    }
  );
});
