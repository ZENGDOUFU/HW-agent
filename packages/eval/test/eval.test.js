'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadCases, loadVendors, runEval, renderResultsMarkdown } = require('../index');

test('loadCases 支持目录与通配符加载 cases/eval', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const fromDir = loadCases('cases/eval', repoRoot);
  assert.equal(fromDir.length, 2);
  assert.ok(fromDir.some((c) => c.id === 't0-usb-led'));
  assert.ok(fromDir.some((c) => c.id === 't1-breathing-led'));

  const fromGlob = loadCases('cases/eval/*.json', repoRoot);
  assert.equal(fromGlob.length, 2);
});

test('loadVendors 可正确加载 evals/vendors.example.json', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const vendors = loadVendors('evals/vendors.example.json', repoRoot);
  assert.ok(vendors.length >= 8);
  assert.ok(vendors.some((v) => v.name === 'DeepSeek'));
});

test('runEval 使用假 runDesign：缺密钥厂商标跳过，有密钥厂商记录统计并输出 JSON 与 MD', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-eval-test-'));
  try {
    const cases = [
      { id: 't0', title: 'T0 点亮 LED', requirement: 'USB 供电点亮一颗 LED 带限流电阻', maxRework: 1 },
      { id: 't1', title: 'T1 呼吸灯', requirement: 'NE555 呼吸灯', maxRework: 2 },
    ];
    const vendors = [
      { name: 'VendorA', baseUrl: 'https://a.example/v1', model: 'model-a', keyEnv: 'TEST_KEY_A' },
      { name: 'VendorB', baseUrl: 'https://b.example/v1', model: 'model-b', keyEnv: 'TEST_KEY_B_MISSING' },
    ];

    const invoked = [];
    const fakeRunDesign = async ({ requirement, llm }) => {
      invoked.push(requirement);
      assert.equal(typeof llm, 'function');
      if (requirement.includes('LED')) {
        return {
          ok: true,
          summary: '首轮通过',
          rounds: [{ round: 1 }],
          calls: [{ role: 'planner', attempt: 1 }, { role: 'reviewerA', attempt: 1 }, { role: 'reviewerA', attempt: 2 }],
          totalDurationMs: 1234,
          reportPath: '/tmp/t0/design-report.md',
        };
      }
      return {
        ok: false,
        summary: '返工超限',
        rounds: [{ round: 1 }, { round: 2 }],
        calls: [{ role: 'planner', retries: 2 }],
        totalDurationMs: 4567,
        error: '审查未通过',
        reportPath: '/tmp/t1/design-report.md',
      };
    };

    const report = await runEval({
      cases,
      vendors,
      outRoot: tmpRoot,
      env: { TEST_KEY_A: 'secret-a-value' },
      now: new Date(2026, 11, 4, 9, 30),
      runDesignImpl: fakeRunDesign,
    });

    assert.equal(invoked.length, 2);
    assert.equal(report.results.length, 4);

    // VendorA 结果
    const a0 = report.results.find((r) => r.vendor === 'VendorA' && r.caseId === 't0');
    assert.equal(a0.status, 'passed');
    assert.equal(a0.rounds, 1);
    assert.equal(a0.calls, 3);
    assert.equal(a0.retries, 1);
    assert.equal(a0.durationMs, 1234);

    const a1 = report.results.find((r) => r.vendor === 'VendorA' && r.caseId === 't1');
    assert.equal(a1.status, 'failed');
    assert.equal(a1.rounds, 2);
    assert.equal(a1.calls, 1);
    assert.equal(a1.retries, 2);

    // VendorB 缺密钥跳过
    const b0 = report.results.find((r) => r.vendor === 'VendorB' && r.caseId === 't0');
    assert.equal(b0.status, 'skipped');
    assert.equal(b0.summary, '跳过：未配置密钥');

    // 检查落盘文件且不含密钥原文
    assert.ok(fs.existsSync(report.resultsJsonPath));
    assert.ok(fs.existsSync(report.resultsMdPath));
    const jsonText = fs.readFileSync(report.resultsJsonPath, 'utf8');
    const mdText = fs.readFileSync(report.resultsMdPath, 'utf8');
    assert.equal(jsonText.includes('secret-a-value'), false);
    assert.equal(mdText.includes('secret-a-value'), false);
    assert.ok(mdText.includes('| 厂商 | 模型 | 案例 | 结论 |'));
    assert.ok(mdText.includes('跳过：未配置密钥'));
    assert.ok(mdText.includes('VendorA'));
    assert.ok(renderResultsMarkdown(report).includes('模型兼容性表'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
