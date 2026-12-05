'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../lceda');
const { runPipeline: defaultRunPipeline } = require('../core');
const { extractJson, validateSchema, REVIEWER_SCHEMA } = require('./json');
const {
  DEFAULT_OUT_DIR,
  DEFAULT_MODEL_LABEL,
  DesignAbortedError,
  checkAborted,
  wrapDriverForCleanup,
  normalizeLlmResult,
  makeTimestamp,
  computeDisagreements,
  verifyReviewIssuesAgainstIr,
} = require('./runDesign');
const { READER_SYSTEM_PROMPT, buildReaderPrompt } = require('./prompts/reader');
const {
  MODULE_REVIEWER_SYSTEM_PROMPT,
  buildModuleReviewerPrompt,
} = require('./prompts/moduleReviewer');

const MODULE_STAGES = ['part', 'datasheet', 'pins', 'extract', 'validate', 'build', 'review'];

const DEFAULT_RELEVANT_KEYWORDS = [
  'Pin Description',
  'Pin Configuration',
  'Pinout',
  '引脚',
  'Typical Application',
  '典型应用',
  'Application Information',
  'Absolute Maximum',
  '极限参数',
  'Recommended',
  '推荐工作条件',
  'Electrical Characteristics',
  '电气特性',
];

const LCSC_ID_REGEX = /^C\d+$/i;
const MAX_LOCAL_PDF_BYTES = 30 * 1024 * 1024;
const MIN_EXTRACTED_TEXT_CHARS = 500;
const MANUAL_DATASHEET_HINT = '请提供手册链接或本地 PDF';

function hasPdfHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const head = Buffer.alloc(32);
  try {
    const n = fs.readSync(fd, head, 0, 32, 0);
    if (n < 5) return false;
    return head.subarray(0, n).toString('latin1').includes('%PDF-');
  } finally {
    fs.closeSync(fd);
  }
}

function getDefaultModules() {
  return require('../modules');
}

function getDefaultDatasheet() {
  return require('../datasheet');
}

/**
 * 判断电源输入端口是否接受指定标称电压（如 5V 或 3.3V）
 */
function portAcceptsVoltage(port, targetV) {
  if (!port || typeof port !== 'object') return false;
  if (typeof port.voltage === 'number') {
    return Math.abs(port.voltage - targetV) <= 0.35;
  }
  if (typeof port.voltageMin === 'number' && typeof port.voltageMax === 'number') {
    return targetV >= port.voltageMin - 1e-6 && targetV <= port.voltageMax + 1e-6;
  }
  return false;
}

/**
 * 动态构造一个声明式 JSON 排针模块，用于试画时提供非 5V/3.3V 电源输入或引出其他对外端口
 */
function createDynamicHeaderModule({ id, title, portDefs }) {
  const count = Math.max(1, portDefs.length);
  const pinNames = {};
  const ports = [];
  for (let i = 0; i < portDefs.length; i += 1) {
    const pinNo = String(i + 1);
    const p = portDefs[i];
    pinNames[pinNo] = p.name;
    ports.push({
      name: p.name,
      kind: p.kind,
      ...(typeof p.voltage === 'number' ? { voltage: p.voltage } : {}),
      ...(typeof p.voltageMin === 'number' ? { voltageMin: p.voltageMin } : {}),
      ...(typeof p.voltageMax === 'number' ? { voltageMax: p.voltageMax } : {}),
      ...(typeof p.currentMa === 'number' ? { currentMa: p.currentMa } : {}),
      pins: [`hdr.${pinNo}`],
    });
  }

  return {
    format: 'lceda-agent/module@1',
    id,
    title,
    desc: '试画自动生成的排针接口模块',
    status: 'draft',
    source: { lcsc: 'C124378', refs: [] },
    params: {},
    components: [
      {
        role: 'hdr',
        lcsc: 'C124378',
        refPrefix: 'J',
        desc: `${count}P 试画排针`,
      },
    ],
    calc: {},
    nets: [],
    ports,
    noConnect: [],
    pinNames: { C124378: pinNames },
    sim: { model: 'unsupported' },
  };
}

/**
 * 为新模块草稿自动构造试画方案（plan）与所需动态排针模块（extraModules）
 */
function buildTestPlanForDraft(draft) {
  const ports = Array.isArray(draft?.ports) ? draft.ports : [];
  const powerIns = ports.filter((p) => p && p.kind === 'power_in');
  const groundPorts = ports.filter((p) => p && p.kind === 'ground');
  const otherPorts = ports.filter((p) => p && p.kind !== 'power_in' && p.kind !== 'ground');

  const planModules = [{ inst: 'dut', id: draft.id, params: {} }];
  const connections = [];
  const extraModules = [draft];

  let hasUsb = false;
  let hasLdo = false;
  const customPowerPins = [];

  for (const p of powerIns) {
    if (portAcceptsVoltage(p, 5)) {
      if (!hasUsb) {
        planModules.push({ inst: 'usb', id: 'usb_c_power_in', params: {} });
        hasUsb = true;
      }
      connections.push({ from: 'usb.VBUS', to: `dut.${p.name}` });
    } else if (portAcceptsVoltage(p, 3.3)) {
      if (!hasUsb) {
        planModules.push({ inst: 'usb', id: 'usb_c_power_in', params: {} });
        hasUsb = true;
      }
      if (!hasLdo) {
        planModules.push({ inst: 'ldo', id: 'ldo_3v3', params: {} });
        connections.push({ from: 'usb.VBUS', to: 'ldo.VIN' });
        connections.push({ from: 'usb.GND', to: 'ldo.GND' });
        hasLdo = true;
      }
      connections.push({ from: 'ldo.VOUT', to: `dut.${p.name}` });
    } else {
      const targetV =
        typeof p.voltage === 'number'
          ? p.voltage
          : typeof p.voltageMin === 'number' && typeof p.voltageMax === 'number'
            ? Number(((p.voltageMin + p.voltageMax) / 2).toFixed(2))
            : undefined;
      customPowerPins.push({
        name: `PWR_${p.name}`,
        kind: 'power_out',
        ...(typeof targetV === 'number' ? { voltage: targetV } : {}),
        ...(typeof p.currentMa === 'number' ? { currentMa: p.currentMa } : {}),
        targetPort: p.name,
      });
    }
  }

  let hasPwrHeader = false;
  if (customPowerPins.length > 0) {
    hasPwrHeader = true;
    const pwrHeaderMod = createDynamicHeaderModule({
      id: '__test_pwr_header__',
      title: '试画电源输入排针',
      portDefs: [
        ...customPowerPins.map(({ targetPort, ...rest }) => rest),
        { name: 'GND', kind: 'ground' },
      ],
    });
    extraModules.push(pwrHeaderMod);
    planModules.push({ inst: 'pwr_hdr', id: pwrHeaderMod.id, params: {} });
    for (const item of customPowerPins) {
      connections.push({ from: `pwr_hdr.${item.name}`, to: `dut.${item.targetPort}` });
    }
  }

  // 共地连接
  const gndAnchor = hasUsb ? 'usb.GND' : hasPwrHeader ? 'pwr_hdr.GND' : null;
  if (gndAnchor) {
    for (const gp of groundPorts) {
      connections.push({ from: gndAnchor, to: `dut.${gp.name}` });
    }
    if (hasUsb && hasPwrHeader) {
      connections.push({ from: 'usb.GND', to: 'pwr_hdr.GND' });
    }
  }

  // 将其他对外端口全部引出到排针模块
  if (otherPorts.length > 0) {
    const ioPortDefs = otherPorts.map((p) => {
      let peerKind = p.kind;
      if (p.kind === 'power_out') peerKind = 'power_in';
      else if (p.kind === 'signal_out') peerKind = 'signal_in';
      else if (p.kind === 'signal_in') peerKind = 'signal_out';
      return {
        name: `IO_${p.name}`,
        kind: peerKind,
        ...(typeof p.voltage === 'number' ? { voltage: p.voltage } : {}),
        ...(typeof p.voltageMin === 'number' ? { voltageMin: p.voltageMin } : {}),
        ...(typeof p.voltageMax === 'number' ? { voltageMax: p.voltageMax } : {}),
        targetPort: p.name,
      };
    });
    if (gndAnchor || groundPorts.length > 0) {
      ioPortDefs.push({ name: 'GND', kind: 'ground', targetPort: null });
    }
    const ioHeaderMod = createDynamicHeaderModule({
      id: '__test_io_header__',
      title: '试画端口引出排针',
      portDefs: ioPortDefs.map(({ targetPort, ...rest }) => rest),
    });
    extraModules.push(ioHeaderMod);
    planModules.push({ inst: 'io_hdr', id: ioHeaderMod.id, params: {} });
    for (const item of ioPortDefs) {
      if (item.targetPort) {
        connections.push({ from: `dut.${item.targetPort}`, to: `io_hdr.${item.name}` });
      } else if (gndAnchor) {
        connections.push({ from: gndAnchor, to: 'io_hdr.GND' });
      } else if (groundPorts.length > 0) {
        connections.push({ from: `dut.${groundPorts[0].name}`, to: 'io_hdr.GND' });
      }
    }
  }

  const plan = {
    name: `试画_${draft.id}`,
    board: { widthMm: 50, heightMm: 40, layers: 2 },
    modules: planModules,
    connections,
  };

  return { plan, extraModules };
}

/**
 * 渲染中文模块生成报告（report.md）
 */
function renderModuleReportMarkdown({
  query,
  part,
  datasheetInfo,
  pinTruth,
  draft,
  validation,
  buildTest,
  reviews,
  verdict,
  error,
  cancelled,
}) {
  const lines = [];
  lines.push(`# 芯片手册模块生成报告：${draft?.title || part?.name || query}`);
  lines.push('');
  lines.push(`- **查询输入**：${query || '-'}`);
  lines.push(`- **最终结论**：${verdict}${cancelled ? '（已取消）' : ''}`);
  if (error) lines.push(`- **错误信息**：${error}`);
  lines.push('');

  lines.push('## 1. 芯片信息');
  if (part) {
    lines.push(`- **立创编号**：${part.lcsc || '-'}`);
    lines.push(`- **型号名称**：${part.name || '-'}`);
    lines.push(`- **厂商**：${part.manufacturer || '-'}`);
    lines.push(`- **封装**：${part.package || '-'}`);
    lines.push(`- **库分类**：${part.partClass || '-'}`);
    lines.push(`- **简介**：${part.description || '-'}`);
  } else {
    lines.push('（未获取到芯片信息）');
  }
  lines.push('');

  lines.push('## 2. 数据手册');
  lines.push(`- **手册链接**：${part?.datasheetUrl || '-'}`);
  if (datasheetInfo) {
    lines.push(`- **本地缓存**：${datasheetInfo.path || '-'}`);
    lines.push(`- **总页数**：${datasheetInfo.totalPages ?? '-'}`);
    const relPages = Array.isArray(datasheetInfo.relevantPages)
      ? datasheetInfo.relevantPages.map((p) => p.page).join(', ')
      : '-';
    lines.push(`- **选取相关页**：${relPages || '-'}`);
    const vInfo = datasheetInfo.vision;
    if (vInfo && vInfo.configured) {
      const modeLabel = vInfo.mode === 'full' ? '扫描件全文转写' : '关键页补充转写';
      const usedPages = Array.isArray(vInfo.pages) && vInfo.pages.length > 0 ? vInfo.pages.join(', ') : '无';
      lines.push(
        `- **看图识别**：已启用（${modeLabel}），看图页码：${usedPages}，视觉模型调用次数：${vInfo.visionCalls ?? 0}（缓存命中 ${vInfo.cacheHits ?? 0} 页）`
      );
      if (vInfo.note) lines.push(`- **看图说明**：${vInfo.note}`);
      if (Array.isArray(vInfo.failedPages) && vInfo.failedPages.length > 0) {
        lines.push(`- **看图失败页**：${vInfo.failedPages.map((f) => f.page).join(', ')}`);
      }
    } else {
      lines.push('- **看图识别**：未配置看图识别');
    }
  } else {
    lines.push('- **看图识别**：未配置看图识别');
  }
  lines.push('');

  lines.push('## 3. 引脚真值表');
  const pins = Array.isArray(pinTruth?.pins) ? pinTruth.pins : [];
  if (pins.length > 0) {
    lines.push('| 引脚号 | 引脚名 | 类型 |');
    lines.push('| --- | --- | --- |');
    for (const p of pins) {
      lines.push(`| ${p.number ?? '-'} | ${p.name ?? '-'} | ${p.type ?? '-'} |`);
    }
  } else {
    lines.push('（无引脚真值数据）');
  }
  lines.push('');

  lines.push('## 4. 模块结构');
  if (draft) {
    lines.push(`- **模块 ID**：\`${draft.id}\``);
    lines.push(`- **标题**：${draft.title || '-'}`);
    lines.push(`- **说明**：${draft.desc || '-'}`);
    lines.push('');
    lines.push('### 元件清单');
    if (Array.isArray(draft.components) && draft.components.length > 0) {
      lines.push('| 角色 | 类型/料号 | 标称值 | 封装 | 说明 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const c of draft.components) {
        lines.push(
          `| ${c.role || '-'} | ${c.lcsc || c.kind || '-'} | ${c.value || '-'} | ${c.package || '-'} | ${c.desc || '-'} |`
        );
      }
    } else {
      lines.push('（无元件）');
    }
    lines.push('');
    lines.push('### 对外端口');
    if (Array.isArray(draft.ports) && draft.ports.length > 0) {
      lines.push('| 端口名 | 类型 | 电压 | 电流(mA) | 引脚 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const p of draft.ports) {
        const volt =
          typeof p.voltage === 'number'
            ? `${p.voltage}V`
            : typeof p.voltageMin === 'number' && typeof p.voltageMax === 'number'
              ? `${p.voltageMin}~${p.voltageMax}V`
              : '-';
        lines.push(
          `| ${p.name} | ${p.kind} | ${volt} | ${p.currentMa ?? '-'} | ${(p.pins || []).join(', ')} |`
        );
      }
    } else {
      lines.push('（无端口）');
    }
  } else {
    lines.push('（未生成模块草稿）');
  }
  lines.push('');

  lines.push('## 5. 参数与计算公式');
  const calcEntries = draft?.calc && typeof draft.calc === 'object' ? Object.entries(draft.calc) : [];
  if (calcEntries.length > 0) {
    for (const [k, expr] of calcEntries) {
      lines.push(`- \`${k}\` = \`${expr}\``);
    }
  } else {
    lines.push('（无计算公式）');
  }
  lines.push('');

  lines.push('## 6. 手册页码依据');
  const refs = Array.isArray(draft?.source?.refs) ? draft.source.refs : [];
  if (refs.length > 0) {
    for (const r of refs) {
      lines.push(`- 第 ${r.page ?? '?'} 页：${r.claim || '-'}`);
    }
  } else {
    lines.push('（无页码依据）');
  }
  lines.push('');

  lines.push('## 7. 程序校验');
  if (validation) {
    lines.push(`- **状态**：${validation.ok ? '通过' : '未通过'}`);
    if (Array.isArray(validation.errors) && validation.errors.length > 0) {
      for (const e of validation.errors) lines.push(`- 错误：${e}`);
    }
    if (Array.isArray(validation.warnings) && validation.warnings.length > 0) {
      for (const w of validation.warnings) lines.push(`- 警告：${w}`);
    }
  } else {
    lines.push('（未执行校验）');
  }
  lines.push('');

  lines.push('## 8. 试画验收');
  if (buildTest) {
    lines.push(`- **试画状态**：${buildTest.ok && buildTest.passed ? '通过' : '未通过'}`);
    if (buildTest.error) lines.push(`- **错误**：${buildTest.error}`);
    const acc = Array.isArray(buildTest.acceptance) ? buildTest.acceptance : [];
    if (acc.length > 0) {
      lines.push('');
      lines.push('| 验收项 | 状态 | 依据 |');
      lines.push('| --- | --- | --- |');
      for (const row of acc) {
        lines.push(`| ${row.item || '-'} | ${row.status || '-'} | ${row.evidence || '-'} |`);
      }
    }
  } else {
    lines.push('（未执行试画）');
  }
  lines.push('');

  lines.push('## 9. 双审查员审查');
  if (reviews && (reviews.a || reviews.b)) {
    const renderOne = (label, rev) => {
      if (!rev) return;
      lines.push(`### ${label}（${rev.effectiveVerdict || rev.verdict || '-'}）`);
      if (rev.summary) lines.push(`- 摘要：${rev.summary}`);
      const allIssues = [
        ...(Array.isArray(rev.validIssues) ? rev.validIssues : rev.issues || []),
        ...(Array.isArray(rev.mismatchedIssues) ? rev.mismatchedIssues : []),
      ];
      if (allIssues.length === 0) {
        lines.push('- 无问题');
      } else {
        for (const iss of allIssues) {
          const tag = iss.mismatch ? ` [${iss.tag || '与 IR 不符'}]` : '';
          lines.push(
            `- [${iss.severity}]${tag} ${iss.where}：${iss.problem}${iss.suggestion ? `（建议：${iss.suggestion}）` : ''}`
          );
        }
      }
      lines.push('');
    };
    renderOne('审查员 A', reviews.a);
    renderOne('审查员 B', reviews.b);
    const dis = Array.isArray(reviews.disagreements) ? reviews.disagreements : [];
    lines.push(`- **审查分歧数**：${dis.length}`);
    for (const d of dis) {
      lines.push(`  - ${d.message}`);
    }
  } else {
    lines.push('（未执行审查）');
  }
  lines.push('');

  lines.push('## 10. 结论');
  if (verdict === 'ready') {
    lines.push('程序校验、试画验收与双审均通过，可交由用户确认并批准入库（不会自动批准）。');
  } else if (verdict === 'needs_fix') {
    lines.push('草稿已生成但存在待修复项，请结合上方校验、试画与审查问题清单修订后再提交。');
  } else {
    lines.push(`未能生成可用模块草稿：${error || '请检查输入料号或手册可读性'}。`);
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * 收集需要修复的问题清单（verdict === 'needs_fix' 时使用）
 */
function collectModuleFixIssues(validation, buildTest, reviews) {
  const issues = [];
  if (validation && !validation.ok) {
    for (const err of validation.errors || []) {
      issues.push({ source: 'validate', severity: 'high', message: String(err) });
    }
  }
  if (buildTest && (!buildTest.ok || !buildTest.passed)) {
    const failedAcc = (buildTest.acceptance || []).filter((r) => r && r.status === '失败');
    if (failedAcc.length > 0) {
      for (const r of failedAcc) {
        issues.push({
          source: 'build',
          severity: 'high',
          message: `试画验收失败：${r.item}（${r.evidence || '无依据'}）`,
        });
      }
    } else {
      issues.push({
        source: 'build',
        severity: 'high',
        message: `试画失败：${buildTest.error || buildTest.failedStep || '未知错误'}`,
      });
    }
  }
  for (const [label, rev] of [
    ['reviewerA', reviews?.a],
    ['reviewerB', reviews?.b],
  ]) {
    if (!rev) continue;
    const valid = Array.isArray(rev.validIssues) ? rev.validIssues : rev.issues || [];
    for (const iss of valid) {
      if (iss && !iss.mismatch && (iss.severity === 'high' || iss.severity === 'medium')) {
        issues.push({
          source: label,
          severity: iss.severity,
          where: iss.where,
          message: `${iss.where}：${iss.problem}`,
          suggestion: iss.suggestion,
        });
      }
    }
    const eff = rev.effectiveVerdict || rev.verdict;
    if ((eff === 'fail' || eff === 'needs_human') && valid.length === 0) {
      issues.push({
        source: label,
        severity: 'high',
        message: `${label} 判定 ${eff}：${rev.summary || '需人工复核'}`,
      });
    }
  }
  return issues;
}

/**
 * 从芯片数据手册生成声明式模块草稿：
 * part -> datasheet -> pins -> extract -> validate -> build -> review
 */
async function createModuleFromDatasheet({
  query,
  datasheet = null,
  llm,
  roles = {},
  driver: rawDriver,
  vision = null,
  rasterizePdf = null,
  onProgress,
  signal,
  outDir = DEFAULT_OUT_DIR,
  cacheDir: customCacheDir = null,
  maxRetries = 3,
  deps = {},
} = {}) {
  const modulesApi = deps.modules || getDefaultModules();
  const datasheetApi = deps.datasheet || getDefaultDatasheet();
  const runPipelineFn = deps.runPipeline || defaultRunPipeline;

  const emit = (stage, status, message, data) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress({ stage, status, message, ...(data !== undefined ? { data } : {}) });
      } catch {
        // 忽略外部进度回调异常
      }
    }
  };

  const ts = makeTimestamp();
  const runDir = path.join(outDir || DEFAULT_OUT_DIR, `${ts}_module`);
  fs.mkdirSync(runDir, { recursive: true });
  const reportPath = path.join(runDir, 'report.md');

  const baseDriver = rawDriver || (typeof createDriver === 'function' ? createDriver() : null);
  const { driver, closeAllSessions } = wrapDriverForCleanup(baseDriver, signal);

  let part = null;
  let candidates = [];
  let datasheetInfo = null;
  let visionInfo = {
    configured: typeof vision === 'function' && typeof rasterizePdf === 'function',
    mode: null,
    pages: [],
    visionCalls: 0,
    cacheHits: 0,
    failedPages: [],
    truncated: false,
    note: typeof vision === 'function' && typeof rasterizePdf === 'function' ? null : '未配置看图识别',
  };
  let pinTruth = null;
  let draft = null;
  let draftPath = null;
  let validation = null;
  let buildTest = null;
  let buildIr = null;
  let reviews = { a: null, b: null, disagreements: [] };
  let verdict = 'failed';
  let errorMsg = null;
  let cancelled = false;
  let currentStage = 'part';
  let sessionId = null;

  const readerRoleCfg = roles.reader || roles.planner || {};
  const reviewerACfg = roles.reviewerA || {};
  const reviewerBCfg = roles.reviewerB || {};

  const invokeLlm = async (roleName, roleCfg, system, prompt) => {
    checkAborted(signal);
    if (typeof llm !== 'function') {
      throw new Error('缺少有效的 llm 调用函数');
    }
    const raw = await llm({
      role: roleName,
      agent: roleCfg.agent,
      model: roleCfg.model,
      system,
      prompt,
      signal,
    });
    checkAborted(signal);
    return normalizeLlmResult(raw, roleCfg.model || DEFAULT_MODEL_LABEL);
  };

  const runSingleReview = async (roleName, roleCfg, materialOpts) => {
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      checkAborted(signal);
      const prompt = buildModuleReviewerPrompt({
        ...materialOpts,
        previousError: lastErr,
      });
      const res = await invokeLlm(roleName, roleCfg, MODULE_REVIEWER_SYSTEM_PROMPT, prompt);
      const parsed = extractJson(res.text);
      if (!parsed.ok) {
        lastErr = `JSON 解析失败：${parsed.error}`;
        continue;
      }
      const checked = validateSchema(parsed.data, REVIEWER_SCHEMA);
      if (!checked.ok) {
        lastErr = `审查输出结构错误：${checked.errors.join('；')}`;
        continue;
      }
      const verified = verifyReviewIssuesAgainstIr(parsed.data, buildIr);
      return {
        ...verified,
        model: res.model,
      };
    }
    return {
      verdict: 'fail',
      effectiveVerdict: 'fail',
      summary: `审查员输出格式持续无效：${lastErr}`,
      issues: [
        {
          severity: 'high',
          where: 'review',
          problem: `审查员输出未通过格式校验：${lastErr}`,
          suggestion: '请人工复核模块草稿',
        },
      ],
      validIssues: [
        {
          severity: 'high',
          where: 'review',
          problem: `审查员输出未通过格式校验：${lastErr}`,
          suggestion: '请人工复核模块草稿',
        },
      ],
      mismatchedIssues: [],
      model: roleCfg.model || DEFAULT_MODEL_LABEL,
    };
  };

  try {
    checkAborted(signal);

    // 1. part：查料
    currentStage = 'part';
    const trimmedQuery = String(query || '').trim();
    if (!trimmedQuery) {
      throw new Error('query 不能为空（请提供立创编号如 C14289 或芯片型号关键词）');
    }
    emit('part', 'running', `正在查询器件信息：${trimmedQuery}`);

    let targetLcsc = LCSC_ID_REGEX.test(trimmedQuery) ? trimmedQuery.toUpperCase() : null;
    if (!targetLcsc && typeof datasheetApi.searchParts === 'function') {
      const searchRes = await datasheetApi.searchParts({ driver, sessionId, query: trimmedQuery });
      candidates = Array.isArray(searchRes) ? searchRes : Array.isArray(searchRes?.items) ? searchRes.items : [];
      if (candidates.length === 0) {
        throw new Error(`未找到与「${trimmedQuery}」匹配的器件`);
      }
      targetLcsc = candidates[0].lcsc;
    }

    part = await datasheetApi.getPartInfo({
      driver,
      sessionId,
      lcsc: targetLcsc || trimmedQuery,
      query: trimmedQuery,
    });
    if (!part || !part.lcsc) {
      throw new Error(`未能获取器件「${trimmedQuery}」的料号信息`);
    }
    emit('part', 'done', `已获取器件：${part.lcsc} ${part.name || ''}`.trim(), {
      lcsc: part.lcsc,
      candidates,
    });

    // 2. datasheet：优先使用用户提供的本地 PDF 或 https 链接，否则自动下载 + 抽文本 + 选页
    checkAborted(signal);
    currentStage = 'datasheet';
    emit('datasheet', 'running', `正在获取并解析数据手册：${part.lcsc}`);

    const cacheDir = customCacheDir || path.resolve(__dirname, '..', '..', 'cache', 'datasheets');
    const userDsPath = datasheet && typeof datasheet.path === 'string' ? datasheet.path.trim() : '';
    const userDsUrl = datasheet && typeof datasheet.url === 'string' ? datasheet.url.trim() : '';

    let fetched = null;
    let effectiveDatasheetUrl = part.datasheetUrl || '';

    if (userDsPath) {
      const resolvedLocalPath = path.resolve(userDsPath);
      if (!/\.pdf$/i.test(resolvedLocalPath)) {
        throw new Error(`本地数据手册只允许 .pdf 文件：${resolvedLocalPath}（${MANUAL_DATASHEET_HINT}）`);
      }
      if (!fs.existsSync(resolvedLocalPath)) {
        throw new Error(`本地数据手册文件不存在：${resolvedLocalPath}（${MANUAL_DATASHEET_HINT}）`);
      }
      const stat = fs.statSync(resolvedLocalPath);
      if (!stat.isFile()) {
        throw new Error(`本地数据手册路径不是文件：${resolvedLocalPath}（${MANUAL_DATASHEET_HINT}）`);
      }
      if (stat.size <= 0 || stat.size > MAX_LOCAL_PDF_BYTES) {
        throw new Error(
          `本地数据手册文件大小不合规（${stat.size} B，需在 1B~30MB 之间），${MANUAL_DATASHEET_HINT}`
        );
      }
      if (!hasPdfHeader(resolvedLocalPath)) {
        throw new Error(`本地文件不是有效的 PDF（缺少 %PDF- 文件头），${MANUAL_DATASHEET_HINT}`);
      }
      fetched = {
        ok: true,
        path: resolvedLocalPath,
        bytes: stat.size,
        source: 'local',
      };
    } else if (userDsUrl) {
      if (!/^https:\/\//i.test(userDsUrl)) {
        throw new Error(`手动提供的数据手册链接只允许 https 协议：${userDsUrl}（${MANUAL_DATASHEET_HINT}）`);
      }
      effectiveDatasheetUrl = userDsUrl;
      fetched = await datasheetApi.fetchDatasheet(userDsUrl, {
        cacheDir,
        lcsc: part.lcsc,
        maxBytes: MAX_LOCAL_PDF_BYTES,
      });
      if (!fetched || !fetched.ok) {
        throw new Error(`数据手册下载失败：${fetched?.error || '未知原因'}，${MANUAL_DATASHEET_HINT}`);
      }
    } else {
      if (!part.datasheetUrl) {
        throw new Error(`器件 ${part.lcsc} 缺少数据手册链接（datasheetUrl），${MANUAL_DATASHEET_HINT}`);
      }
      fetched = await datasheetApi.fetchDatasheet(part.datasheetUrl, {
        cacheDir,
        lcsc: part.lcsc,
        maxBytes: MAX_LOCAL_PDF_BYTES,
      });
      if (!fetched || !fetched.ok) {
        throw new Error(`数据手册下载失败：${fetched?.error || '未知原因'}，${MANUAL_DATASHEET_HINT}`);
      }
      if (fetched.finalUrl) {
        effectiveDatasheetUrl = fetched.finalUrl;
      }
    }

    const extracted = await datasheetApi.extractPdfText(fetched.path);
    const extractedPages = Array.isArray(extracted?.pages) ? extracted.pages : [];
    const totalChars =
      typeof extracted?.totalChars === 'number'
        ? extracted.totalChars
        : extractedPages.reduce((sum, p) => sum + String(p?.text || '').length, 0);
    const isScanned =
      !extracted ||
      !extracted.ok ||
      extractedPages.length === 0 ||
      totalChars < MIN_EXTRACTED_TEXT_CHARS;
    const hasVision = typeof vision === 'function' && typeof rasterizePdf === 'function';

    let relevantPages = [];
    let visionPages = [];

    if (!hasVision) {
      if (!extracted || !extracted.ok || extractedPages.length === 0) {
        throw new Error(
          `数据手册文本抽取失败（可能是扫描件）：${extracted?.error || '无文本页'}，${MANUAL_DATASHEET_HINT}`
        );
      }
      if (totalChars < MIN_EXTRACTED_TEXT_CHARS) {
        throw new Error(
          `数据手册抽取文本总字数仅 ${totalChars} 字（< ${MIN_EXTRACTED_TEXT_CHARS} 字，可能是扫描件），${MANUAL_DATASHEET_HINT}`
        );
      }
      const rawRelevant =
        typeof datasheetApi.findRelevantPages === 'function'
          ? datasheetApi.findRelevantPages(extractedPages, DEFAULT_RELEVANT_KEYWORDS)
          : extractedPages;
      relevantPages = Array.isArray(rawRelevant)
        ? rawRelevant
        : Array.isArray(rawRelevant?.pages)
          ? rawRelevant.pages
          : extractedPages;
      visionInfo = {
        configured: false,
        mode: null,
        pages: [],
        visionCalls: 0,
        cacheHits: 0,
        failedPages: [],
        truncated: false,
        note: '未配置看图识别',
      };
    } else {
      const defaultVisionMod = getDefaultDatasheet();
      const findVisionPagesFn = datasheetApi.findVisionPages || defaultVisionMod.findVisionPages;
      const transcribePagesFn = datasheetApi.transcribePages || defaultVisionMod.transcribePages;

      const visionPlan = findVisionPagesFn(extractedPages, {
        isScanned,
        totalPages: extracted?.totalPages || extractedPages.length,
        totalChars,
      });

      if (isScanned) {
        if (!visionPlan.pages || visionPlan.pages.length === 0) {
          throw new Error(
            `数据手册文本抽取失败且无法确定总页数：${extracted?.error || '无页面'}，${MANUAL_DATASHEET_HINT}`
          );
        }
        const transcribed = await transcribePagesFn({
          pdfPath: fetched.path,
          pages: visionPlan.pages,
          rasterizePdf,
          vision,
          cacheDir,
          signal,
        });
        visionPages = Array.isArray(transcribed) ? transcribed : [];
        if (visionPages.length === 0) {
          throw new Error(`扫描件看图识别未能获取有效文本，${MANUAL_DATASHEET_HINT}`);
        }
        visionInfo = {
          configured: true,
          mode: 'full',
          pages: visionPages.map((p) => p.page),
          requestedPages: visionPlan.pages,
          visionCalls: transcribed?.meta?.visionCalls ?? 0,
          cacheHits: transcribed?.meta?.cacheHits ?? 0,
          failedPages: transcribed?.meta?.failedPages || [],
          truncated: Boolean(visionPlan.truncated),
          note: visionPlan.note || null,
        };
      } else {
        const rawRelevant =
          typeof datasheetApi.findRelevantPages === 'function'
            ? datasheetApi.findRelevantPages(extractedPages, DEFAULT_RELEVANT_KEYWORDS)
            : extractedPages;
        relevantPages = Array.isArray(rawRelevant)
          ? rawRelevant
          : Array.isArray(rawRelevant?.pages)
            ? rawRelevant.pages
            : extractedPages;

        if (visionPlan.pages && visionPlan.pages.length > 0) {
          const transcribed = await transcribePagesFn({
            pdfPath: fetched.path,
            pages: visionPlan.pages,
            rasterizePdf,
            vision,
            cacheDir,
            signal,
          });
          visionPages = Array.isArray(transcribed) ? transcribed : [];
          visionInfo = {
            configured: true,
            mode: 'key',
            pages: visionPages.map((p) => p.page),
            requestedPages: visionPlan.pages,
            visionCalls: transcribed?.meta?.visionCalls ?? 0,
            cacheHits: transcribed?.meta?.cacheHits ?? 0,
            failedPages: transcribed?.meta?.failedPages || [],
            truncated: false,
            note: visionPlan.note || null,
          };
        } else {
          visionInfo = {
            configured: true,
            mode: 'key',
            pages: [],
            requestedPages: [],
            visionCalls: 0,
            cacheHits: 0,
            failedPages: [],
            truncated: false,
            note: '未命中需要看图识别的关键页',
          };
        }
      }
    }

    const effectiveTotalPages = Math.max(extractedPages.length, extracted?.totalPages || 0, visionPages.length);
    const effectiveTotalChars =
      totalChars + visionPages.reduce((sum, p) => sum + String(p?.text || '').length, 0);

    datasheetInfo = {
      path: fetched.path,
      bytes: fetched.bytes,
      source: fetched.source || (userDsUrl ? 'manual_url' : 'auto'),
      url: effectiveDatasheetUrl,
      totalPages: effectiveTotalPages,
      totalChars: effectiveTotalChars,
      warnings: extracted?.warnings || [],
      relevantPages,
      visionPages,
      vision: visionInfo,
    };
    emit(
      'datasheet',
      'done',
      `手册解析完成：共 ${effectiveTotalPages} 页（${effectiveTotalChars} 字），选取 ${relevantPages.length} 页文本相关内容${visionPages.length > 0 ? `，看图识别 ${visionPages.length} 页` : ''}`,
      {
        totalPages: effectiveTotalPages,
        totalChars: effectiveTotalChars,
        relevantCount: relevantPages.length,
        visionCount: visionPages.length,
        visionInfo,
      }
    );

    // 3. pins：引脚真值
    checkAborted(signal);
    currentStage = 'pins';
    emit('pins', 'running', `正在获取 ${part.lcsc} 实测引脚真值`);
    pinTruth = await datasheetApi.getPinTruth({ driver, sessionId, lcsc: part.lcsc });
    if (!pinTruth || !Array.isArray(pinTruth.pins) || pinTruth.pins.length === 0) {
      throw new Error(`未能获取器件 ${part.lcsc} 的引脚真值表`);
    }
    emit('pins', 'done', `已获取 ${pinTruth.pins.length} 个实测引脚`, {
      pinCount: pinTruth.pins.length,
    });

    // 4. extract：手册解读员生成声明式 JSON（不合格带错误重试 <= maxRetries）
    checkAborted(signal);
    currentStage = 'extract';
    emit('extract', 'running', '手册解读员正在提炼声明式模块草稿');

    const retryLimit = Math.max(1, Number(maxRetries) || 3);
    let lastExtractErr = null;
    let lastCandidate = null;
    let lastValidation = null;

    for (let attempt = 1; attempt <= retryLimit; attempt += 1) {
      checkAborted(signal);
      const prompt = buildReaderPrompt({
        part,
        pinTruth,
        relevantPages,
        visionPages,
        previousError: lastExtractErr,
      });
      const res = await invokeLlm('reader', readerRoleCfg, READER_SYSTEM_PROMPT, prompt);
      const parsed = extractJson(res.text);
      if (!parsed.ok) {
        lastExtractErr = `第 ${attempt} 次输出 JSON 解析失败：${parsed.error}`;
        continue;
      }
      const candidate = parsed.data;
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        lastExtractErr = `第 ${attempt} 次输出必须是 JSON 对象`;
        continue;
      }
      // 补齐基础元字段，不覆盖 AI 已填内容
      if (!candidate.status) candidate.status = 'draft';
      if (!candidate.source) candidate.source = {};
      if (!candidate.source.lcsc) candidate.source.lcsc = part.lcsc;
      if (!candidate.source.datasheetUrl && part.datasheetUrl) {
        candidate.source.datasheetUrl = part.datasheetUrl;
      }

      lastCandidate = candidate;
      if (typeof modulesApi.validateModuleJson === 'function') {
        const valRes = modulesApi.validateModuleJson(candidate, { pinTruth });
        lastValidation = valRes;
        if (!valRes.ok) {
          lastExtractErr = `模块 JSON 校验未通过：\n- ${(valRes.errors || []).join('\n- ')}`;
          continue;
        }
      }
      draft = candidate;
      break;
    }

    if (!draft) {
      if (lastCandidate) {
        // 3 次重试仍未通过校验，保留最后一次草稿以便进入 needs_fix 报告
        draft = lastCandidate;
        validation = lastValidation || { ok: false, errors: [lastExtractErr || '模块校验失败'], warnings: [] };
        emit('extract', 'done', `手册解读完成（重试 ${retryLimit} 次后仍存在校验问题）`);
      } else {
        throw new Error(`手册解读失败（重试 ${retryLimit} 次）：${lastExtractErr || '未能产出合法 JSON'}`);
      }
    } else {
      emit('extract', 'done', `已生成模块草稿：${draft.id || '(未命名)'}`, { id: draft.id });
    }

    // 5. validate：程序校验 + 被动件选料
    checkAborted(signal);
    currentStage = 'validate';
    emit('validate', 'running', '正在执行模块 JSON 校验与被动件选料检查');
    if (typeof modulesApi.validateModuleJson === 'function') {
      validation = modulesApi.validateModuleJson(draft, { pinTruth });
    } else {
      validation = { ok: true, errors: [], warnings: ['validateModuleJson 未提供，已跳过'] };
    }
    emit(
      'validate',
      validation.ok ? 'done' : 'failed',
      validation.ok
        ? `模块校验通过（警告 ${(validation.warnings || []).length} 条）`
        : `模块校验未通过：${(validation.errors || []).join('；')}`,
      validation
    );

    // 6. build：试画方案 -> expandPlan -> runPipeline(cleanup: true)
    checkAborted(signal);
    currentStage = 'build';
    if (validation.ok) {
      emit('build', 'running', '正在生成试画方案并运行 W1 流水线');
      const { plan: testPlan, extraModules } = buildTestPlanForDraft(draft);
      const expanded = modulesApi.expandPlan(testPlan, { extraModules, includeDrafts: true });
      if (!expanded || !expanded.ok || !expanded.ir) {
        buildTest = {
          ok: false,
          passed: false,
          failedStep: 'expandPlan',
          error: (expanded?.errors || ['试画方案展开失败']).join('；'),
          acceptance: [],
        };
        emit('build', 'failed', `试画展开失败：${buildTest.error}`);
      } else {
        buildIr = expanded.ir;
        const buildDir = path.join(runDir, 'build');
        const pipeRes = await runPipelineFn({
          ir: buildIr,
          driver,
          outDir: buildDir,
          cleanup: true,
          signal,
        });
        const passed = Boolean(pipeRes && (pipeRes.passed !== undefined ? pipeRes.passed : pipeRes.ok));
        buildTest = {
          ok: passed,
          passed,
          failedStep: pipeRes?.failedStep || null,
          error: pipeRes?.error || null,
          acceptance: pipeRes?.acceptance || [],
          steps: pipeRes?.steps || [],
          previews: pipeRes?.previews || null,
        };
        emit(
          'build',
          passed ? 'done' : 'failed',
          passed ? '试画流水线验收通过' : `试画流水线未通过：${buildTest.error || buildTest.failedStep || '存在失败验收项'}`,
          { passed, acceptance: buildTest.acceptance }
        );
      }
    } else {
      buildTest = {
        ok: false,
        passed: false,
        failedStep: 'validate',
        error: '程序校验未通过，跳过试画',
        acceptance: [],
      };
      emit('build', 'skipped', '程序校验未通过，跳过试画');
    }

    // 7. review：两位审查员独立审查
    checkAborted(signal);
    currentStage = 'review';
    emit('review', 'running', '两位审查员正在独立核对手册、引脚真值与试画验收表');
    const reviewMaterialOpts = {
      part,
      pinTruth,
      relevantPages,
      visionPages,
      draft,
      validation,
      buildTest,
      ir: buildIr,
      modulesApi,
    };
    const [revA, revB] = await Promise.all([
      runSingleReview('reviewerA', reviewerACfg, reviewMaterialOpts),
      runSingleReview('reviewerB', reviewerBCfg, reviewMaterialOpts),
    ]);
    const disagreements = computeDisagreements(revA, revB);
    reviews = { a: revA, b: revB, disagreements };

    const hasHighIssue = (rev) => {
      const valid = Array.isArray(rev?.validIssues) ? rev.validIssues : rev?.issues || [];
      return valid.some((i) => i && !i.mismatch && i.severity === 'high');
    };
    const revAPass = (revA?.effectiveVerdict || revA?.verdict) === 'pass' && !hasHighIssue(revA);
    const revBPass = (revB?.effectiveVerdict || revB?.verdict) === 'pass' && !hasHighIssue(revB);

    emit(
      'review',
      'done',
      revAPass && revBPass
        ? `双审查员一致通过（分歧 ${disagreements.length} 项）`
        : `审查发现问题（A=${revA.effectiveVerdict}，B=${revB.effectiveVerdict}，分歧 ${disagreements.length} 项）`,
      { a: revA.effectiveVerdict, b: revB.effectiveVerdict, disagreements: disagreements.length }
    );

    // 8. 判定 verdict（绝不自动批准）
    if (validation?.ok && buildTest?.ok && buildTest?.passed && revAPass && revBPass) {
      verdict = 'ready';
    } else {
      verdict = 'needs_fix';
    }
  } catch (err) {
    if (err instanceof DesignAbortedError || err?.code === 'ABORTED' || signal?.aborted) {
      cancelled = true;
      verdict = 'failed';
      errorMsg = '模块生成任务已取消';
      emit(currentStage, 'failed', errorMsg);
    } else {
      verdict = draft ? 'needs_fix' : 'failed';
      errorMsg = err?.message || String(err);
      emit(currentStage, 'failed', errorMsg);
    }
  } finally {
    await closeAllSessions();
  }

  // 落盘报告
  const reportMd = renderModuleReportMarkdown({
    query,
    part,
    datasheetInfo,
    pinTruth,
    draft,
    validation,
    buildTest,
    reviews,
    verdict,
    error: errorMsg,
    cancelled,
  });
  fs.writeFileSync(reportPath, reportMd, 'utf8');

  // 落盘草稿（不自动批准）
  if (draft && !cancelled && typeof modulesApi.saveDraft === 'function') {
    const saved = modulesApi.saveDraft(draft, {
      meta: {
        verdict,
        reportPath,
        part,
        validation,
        buildTest,
        reviews,
      },
    });
    draftPath = typeof saved === 'string' ? saved : saved?.path || saved?.draftPath || null;
  }

  const fixIssues = verdict === 'needs_fix' ? collectModuleFixIssues(validation, buildTest, reviews) : [];

  const result = {
    ok: verdict === 'ready',
    cancelled,
    verdict,
    draftPath,
    draft,
    part,
    candidates,
    pinTruth,
    visionInfo,
    validation,
    buildTest,
    reviews,
    fixIssues,
    reportPath,
  };
  if (errorMsg) result.error = errorMsg;
  return result;
}

// ===== 草稿与用户模块管理导出（转调 packages/modules） =====

// packages/modules 实际导出的是 approveDraft / rejectDraft；兼容旧名（单测里的假实现）
function approveModuleDraft(id, deps) {
  const mods = deps?.modules || getDefaultModules();
  const fn = mods.approveDraft || mods.approveModuleDraft;
  if (typeof fn !== 'function') throw new Error('模块库未提供批准草稿的接口');
  return fn.call(mods, id);
}

function rejectModuleDraft(id, reason, deps) {
  const mods = deps?.modules || getDefaultModules();
  const fn = mods.rejectDraft || mods.rejectModuleDraft;
  if (typeof fn !== 'function') throw new Error('模块库未提供驳回草稿的接口');
  return fn.call(mods, id, reason);
}

function listModuleDrafts(deps) {
  const mods = deps?.modules || getDefaultModules();
  return mods.listModuleDrafts();
}

function listUserModules(deps) {
  const mods = deps?.modules || getDefaultModules();
  return mods.listUserModules();
}

function removeUserModule(id, deps) {
  const mods = deps?.modules || getDefaultModules();
  return mods.removeUserModule(id);
}

module.exports = {
  createModuleFromDatasheet,
  buildTestPlanForDraft,
  createDynamicHeaderModule,
  renderModuleReportMarkdown,
  collectModuleFixIssues,
  approveModuleDraft,
  rejectModuleDraft,
  listModuleDrafts,
  listUserModules,
  removeUserModule,
  MODULE_STAGES,
};
