'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validateIr } = require('./ir');
const { parseProtel2Netlist, compareNetlist } = require('./netlist');
const { compileSchematic, createProjectOnly, reverifySchematic } = require('./compiler-sch');
const { compilePcb } = require('./compiler-pcb');
const { exportManufactureFiles } = require('./export');
const { exportPreviews } = require('./preview');
const { checkParts } = require('./checks');
const { normalizeProcess, orderChecklist } = require('./process');
const { estimateCost } = require('./cost');

function makeTimestamp() {
  return new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
}

/**
 * 安全删除本次新建的工程目录：只允许删除严格位于 projectsRoot 之内的子目录
 */
function cleanupProjectDir({ projectDir, projectsRoot }) {
  if (!projectDir || !projectsRoot) {
    return { cleaned: false, reason: '缺少 projectDir 或 projectsRoot' };
  }
  const resolvedRoot = path.resolve(projectsRoot);
  const resolvedTarget = path.resolve(projectDir);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      cleaned: false,
      reason: `拒绝删除项目根目录之外的路径: target=${resolvedTarget}, root=${resolvedRoot}`,
    };
  }
  if (!fs.existsSync(resolvedTarget)) {
    return { cleaned: false, reason: '工程目录不存在，无需清理', projectDir: resolvedTarget };
  }
  fs.rmSync(resolvedTarget, { recursive: true, force: true });
  return { cleaned: true, projectDir: resolvedTarget };
}

/**
 * 构建中文验收表（纯函数，杜绝误报：每项“通过”必须有正向证据，前置失败时后续一律标“未执行”）
 */
function buildAcceptanceTable({ ir, project, schRes, netCmp, partsRes, pcbRes, exportRes }) {
  const rows = [];

  // 1. 工程结构：1 原理图、1 页、1 PCB、1 Board 且绑定正确
  const schCount = project?.schematicCount;
  const pcbCount = project?.pcbCount;
  const boardCount = project?.boardCount;
  const boardBindingOk = project?.boardBindingOk;
  let projOk = false;
  if (schCount === undefined) {
    rows.push({
      item: '工程仅含 1 个原理图',
      status: '未执行',
      evidence: '未完成工程结构断言',
    });
  } else {
    projOk =
      schCount === 1 &&
      (pcbCount === undefined || pcbCount === 1) &&
      (boardCount === undefined || boardCount === 1) &&
      boardBindingOk !== false;
    rows.push({
      item: '工程仅含 1 个原理图',
      status: projOk ? '通过' : '失败',
      evidence: `schematicCount=${schCount}${pcbCount !== undefined ? `, pcbCount=${pcbCount}` : ''}${boardCount !== undefined ? `, boardCount=${boardCount}` : ''}${boardBindingOk !== undefined ? `, boardBindingOk=${boardBindingOk}` : ''}`,
    });
  }

  // 2. 原理图 DRC
  let schDrcOk = false;
  if (!projOk || !schRes || !schRes.drc) {
    rows.push({
      item: '原理图 DRC',
      status: '未执行',
      evidence: !projOk ? '前置失败：工程结构未通过' : '未执行',
    });
  } else {
    schDrcOk = Boolean(schRes.drc.passed);
    rows.push({
      item: '原理图 DRC',
      status: schDrcOk ? '通过' : '失败',
      evidence: `errors=${schRes.drc.errorCount}, warnings=${schRes.drc.warningCount}`,
    });
  }

  // 3. 网表等价
  let netOk = false;
  if (!schDrcOk || !netCmp) {
    rows.push({
      item: '网表等价',
      status: '未执行',
      evidence: !schDrcOk ? '前置失败：原理图 DRC 未通过' : '未执行',
    });
  } else {
    netOk = Boolean(netCmp.equal);
    rows.push({
      item: '网表等价',
      status: netOk ? '通过' : '失败',
      evidence: `equal=${netCmp.equal}, missing=${netCmp.missingNets.length}, extra=${netCmp.extraNets.length}, pinDiffs=${netCmp.pinDiffs.length}`,
    });
  }

  // 4. 料号检查
  let partsOk = false;
  if (!netOk || !partsRes) {
    rows.push({
      item: '料号检查',
      status: '未执行',
      evidence: !netOk ? '前置失败：网表比对未通过' : '未执行',
    });
  } else {
    partsOk = Boolean(partsRes.ok);
    rows.push({
      item: '料号检查',
      status: partsOk ? '通过' : '失败',
      evidence: partsOk
        ? `${partsRes.totalUnique} 种料号全部存在（库存/贴片字段如未返回已标“未获取”）`
        : `缺失料号: ${(partsRes.missing || []).join(', ')}`,
    });
  }

  // 5. PCB DRC（严格正向证据：器件数==IR器件数 + 自动布线 completed 且 partial=false + 未布通=0 + DRC违规=0）
  let pcbDrcOk = false;
  if (!partsOk || !pcbRes) {
    rows.push({
      item: 'PCB DRC',
      status: '未执行',
      evidence: !partsOk ? '前置失败：料号检查未通过' : '未执行',
    });
  } else {
    const expectedCount = Array.isArray(ir?.components) ? ir.components.length : 0;
    const actualCount = typeof pcbRes.componentCount === 'number' ? pcbRes.componentCount : 0;
    const importOk =
      expectedCount > 0 && actualCount === expectedCount && pcbRes.importVerified?.ok !== false;

    const routeState = String(
      pcbRes.autoRouting?.state || pcbRes.autoRouting?.status?.state || ''
    ).toLowerCase();
    const routePartial =
      pcbRes.autoRouting?.partial !== undefined
        ? pcbRes.autoRouting.partial
        : pcbRes.autoRouting?.status?.partial;
    const unroutedRaw =
      pcbRes.autoRouting?.unroutedCount ??
      pcbRes.autoRouting?.status?.unroutedNetCount ??
      pcbRes.autoRouting?.status?.unroutedCount ??
      null;
    const unroutedCount = typeof unroutedRaw === 'number' ? unroutedRaw : null;
    const routeOk = Boolean(
      pcbRes.autoRouting?.ok &&
        routeState === 'completed' &&
        routePartial === false &&
        (unroutedCount === null || unroutedCount === 0)
    );

    if (!importOk) {
      rows.push({
        item: 'PCB DRC',
        status: '未执行',
        evidence: `前置失败：PCB 器件数不匹配 (${actualCount}/${expectedCount})`,
      });
    } else if (!routeOk) {
      rows.push({
        item: 'PCB DRC',
        status: '未执行',
        evidence: `前置失败：自动布线未完成 (state=${routeState || 'unknown'}, partial=${routePartial}${unroutedCount !== null ? `, unrouted=${unroutedCount}` : ''})`,
      });
    } else if (!pcbRes.pcbDrc) {
      rows.push({
        item: 'PCB DRC',
        status: '未执行',
        evidence: '未执行 PCB DRC',
      });
    } else {
      pcbDrcOk = Boolean(pcbRes.pcbDrc.boolPassed === true && pcbRes.pcbDrc.violationCount === 0);
      rows.push({
        item: 'PCB DRC',
        status: pcbDrcOk ? '通过' : '失败',
        evidence: `components=${actualCount}/${expectedCount}, route=completed(partial=false${unroutedCount !== null ? `, unrouted=${unroutedCount}` : ''}), boolPassed=${pcbRes.pcbDrc.boolPassed}, violations=${pcbRes.pcbDrc.violationCount}`,
      });
    }
  }

  // 5.5 GND 铺铜（不作为总体结论与导出的阻断项）
  if (!pcbRes || !pcbRes.gndPour || pcbRes.gndPour.status === 'skipped') {
    const reason = pcbRes?.gndPour?.reason || (!pcbDrcOk ? '前置失败：PCB DRC 未通过' : '未执行');
    rows.push({
      item: 'GND 铺铜',
      status: '未执行',
      evidence: `未铺铜：${reason}`,
    });
  } else if (pcbRes.gndPour.status === 'passed') {
    const viaCount = pcbRes.gndPour.stitchViaCount ?? 0;
    const viaNote = pcbRes.gndPour.stitchViaNote ? `（${pcbRes.gndPour.stitchViaNote}）` : '';
    rows.push({
      item: 'GND 铺铜',
      status: '通过',
      evidence: `顶/底层 GND 铜皮已铺设（内缩 ${pcbRes.gndPour.config?.insetMm ?? 0.3}mm，孤岛移除），缝合过孔=${viaCount}${viaNote}，耗时=${pcbRes.gndPour.durationMs ?? 0}ms`,
    });
  } else {
    rows.push({
      item: 'GND 铺铜',
      status: '失败',
      evidence: `未铺铜：${pcbRes.gndPour.reason || '铺铜失败已回滚'}`,
    });
  }

  // 5.6 工艺匹配（DFM）（不阻断导出，但计入审查材料）
  if (!pcbRes || !pcbRes.dfmCheck) {
    rows.push({
      item: '工艺匹配（DFM）',
      status: '未执行',
      evidence: !pcbDrcOk ? '前置失败：PCB DRC 未通过' : '未执行',
    });
  } else if (pcbRes.dfmCheck.status === 'skipped') {
    rows.push({
      item: '工艺匹配（DFM）',
      status: '未执行',
      evidence: pcbRes.dfmCheck.summary || '未获取到 PCB 走线/过孔数据',
    });
  } else {
    rows.push({
      item: '工艺匹配（DFM）',
      status: pcbRes.dfmCheck.passed ? '通过' : '失败',
      evidence: pcbRes.dfmCheck.summary || '',
    });
  }

  // 5.7 走线载流（不阻断导出，缺数据跳过并说明，计入审查材料）
  if (!pcbRes || !pcbRes.currentCheck) {
    rows.push({
      item: '走线载流',
      status: '未执行',
      evidence: !pcbDrcOk ? '前置失败：PCB DRC 未通过' : '未执行',
    });
  } else if (pcbRes.currentCheck.status === 'skipped') {
    rows.push({
      item: '走线载流',
      status: '未执行',
      evidence: pcbRes.currentCheck.summary || '未提供电源网络电流估计值，跳过',
    });
  } else {
    rows.push({
      item: '走线载流',
      status: pcbRes.currentCheck.passed ? '通过' : '失败',
      evidence: pcbRes.currentCheck.summary || '',
    });
  }

  // 6. 导出文件齐全且非空
  if (!pcbDrcOk || !exportRes) {
    rows.push({
      item: '导出文件齐全且非空',
      status: '未执行',
      evidence: !pcbDrcOk ? '前置失败：PCB DRC 未通过' : '未执行',
    });
  } else {
    rows.push({
      item: '导出文件齐全且非空',
      status: exportRes.ok ? '通过' : '失败',
      evidence: `Gerber=${exportRes.files?.gerber?.fileName || '无'}(${exportRes.files?.gerber?.diskSize || 0}B), BOM=${exportRes.files?.bom?.fileName || '无'}(${exportRes.files?.bom?.diskSize || 0}B), PnP=${exportRes.files?.pickAndPlace?.fileName || '无'}(${exportRes.files?.pickAndPlace?.diskSize || 0}B)`,
    });
  }

  return rows;
}

/**
 * 根据报告对象生成中文 Markdown 验收表
 */
function renderReportMarkdown(report) {
  const lines = [];
  lines.push(`# 端到端运行验收报告：${report.irName}`);
  lines.push('');
  lines.push(`- **运行时间**：${report.startedAt}`);
  lines.push(`- **总耗时**：${report.totalDurationMs} ms`);
  lines.push(`- **总体结论**：${report.passed ? '通过' : '失败'}`);
  if (report.failedStep) {
    lines.push(`- **失败步骤**：\`${report.failedStep}\` — ${report.error || ''}`);
  }
  if (report.project?.eprj3Path) {
    lines.push(`- **工程文件**：\`${report.project.eprj3Path}\``);
  }
  if (report.project?.projectDir) {
    const cleanNote = report.cleanup?.cleaned
      ? '（已按 `--cleanup` 删除）'
      : report.passed
        ? ''
        : '（已保留便于排查，可加 `--cleanup` 自动清理）';
    lines.push(`- **工程目录**：\`${report.project.projectDir}\`${cleanNote}`);
  }
  lines.push('');
  lines.push('## 验收表');
  lines.push('');
  lines.push('| 验收项 | 结果 | 依据 |');
  lines.push('|---|---|---|');
  for (const row of report.acceptance) {
    lines.push(`| ${row.item} | ${row.status} | ${row.evidence} |`);
  }
  lines.push('');
  lines.push('## 步骤明细');
  lines.push('');
  lines.push('| 步骤 | 状态 | 耗时 (ms) | 说明 |');
  lines.push('|---|---|---|---|');
  for (const step of report.steps) {
    lines.push(`| ${step.name} | ${step.status} | ${step.durationMs} | ${step.summary || ''} |`);
  }
  lines.push('');

  if (report.parts && Array.isArray(report.parts.items) && report.parts.items.length > 0) {
    lines.push('## 料号检查明细');
    lines.push('');
    lines.push('| LCSC | 存在 | 器件名 | 封装 | 库存 | 贴片分类 | 库别 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const p of report.parts.items) {
      lines.push(
        `| ${p.lcsc} | ${p.exists ? '是' : '否'} | ${p.name} | ${p.footprint} | ${p.stock} | ${p.smtClass} | ${p.libraryLabel || '未知'} |`
      );
    }
    lines.push('');
  }

  if (report.cost || report.process) {
    lines.push('## 工艺与成本');
    lines.push('');
    if (report.process) {
      lines.push(
        `- **设计工艺**：${report.process.layers} 层，外层铜厚 ${report.process.copperOz}oz，线宽线距档位=${report.process.traceTier}，彩色丝印=${report.process.colorSilkscreen ? '是' : '否'}`
      );
    }
    if (report.cost) {
      lines.push(`- **PCB 打样**：${report.cost.pcb.rangeText}（${report.cost.pcb.note}）`);
      lines.push(
        `- **基础库/扩展库统计**：基础库 ${report.cost.smtExtended.basicCount} 种，扩展库 ${report.cost.smtExtended.extendedCount} 种，未知 ${report.cost.smtExtended.unknownCount} 种`
      );
      lines.push(`- **贴片扩展库换料费**：${report.cost.smtExtended.text}`);
      lines.push(`- **BOM 物料费**：${report.cost.bom.text}`);
    }
    lines.push('');
  }

  lines.push('## 预览图');
  lines.push('');
  if (report.previews?.schematicPng) {
    lines.push(`- **原理图**：\`${report.previews.schematicPng}\``);
  } else {
    lines.push(`- **原理图**：预览图未生成：${report.previews?.errors?.schematic || '未执行'}`);
  }
  if (report.previews?.pcbPng) {
    lines.push(`- **PCB**：\`${report.previews.pcbPng}\``);
  } else {
    lines.push(`- **PCB**：预览图未生成：${report.previews?.errors?.pcb || '未执行'}`);
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * 端到端流水线：
 * IR 校验 → 新建工程与原理图编译 → 网表比对 → 料号检查 → PCB 编译与自动布线 → 导出生产文件 → 验收报告
 */
async function runPipeline({ driver, ir, outDir, cleanup = false, process: inputProcess, powerNetCurrentsMa, log }) {
  const startAll = Date.now();
  const ts = makeTimestamp();
  const safeName = String(ir?.name || 'case').replace(/[^a-zA-Z0-9_-]/g, '_');
  const runDir = outDir ? path.resolve(outDir) : path.resolve(process.cwd(), 'runs', `${ts}_${safeName}`);
  fs.mkdirSync(runDir, { recursive: true });

  const normProc = normalizeProcess(inputProcess);
  const activeProcess = normProc.process;
  const checklist = orderChecklist(activeProcess);

  const report = {
    irName: ir?.name || 'unknown',
    runDir,
    startedAt: new Date().toISOString(),
    passed: false,
    failedStep: null,
    error: null,
    process: activeProcess,
    processWarnings: normProc.warnings,
    orderChecklist: checklist,
    cost: null,
    dfm: null,
    currentCheck: null,
    project: null,
    steps: [],
    acceptance: [],
    netlistDiff: null,
    parts: null,
    exports: null,
    previews: { schematicPng: null, pcbPng: null, errors: {} },
    projectPath: null,
    totalDurationMs: 0,
  };

  let sessionId = null;

  async function runStep(name, fn) {
    const t0 = Date.now();
    try {
      const result = await fn();
      const durationMs = Date.now() - t0;
      report.steps.push({
        name,
        status: '通过',
        durationMs,
        summary: result?.summary || '',
        evidencePath: result?.evidencePath || null,
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - t0;
      const msg = err && err.message ? err.message : String(err);
      report.steps.push({
        name,
        status: '失败',
        durationMs,
        summary: msg,
      });
      report.failedStep = name;
      report.error = msg;
      throw err;
    }
  }

  let schRes = null;
  let netCmp = null;
  let partsRes = null;
  let pcbRes = null;
  let exportRes = null;

  try {
    // 1. IR 静态校验
    const irCheck = await runStep('IR 校验', async () => {
      const v = validateIr(ir);
      if (!v.ok) {
        throw new Error(`IR 校验失败: ${v.errors.join('; ')}`);
      }
      return {
        normalized: v.normalized,
        summary: `${v.normalized.components.length} 颗器件, ${v.normalized.nets.length} 条网络`,
      };
    });
    const normIr = irCheck.normalized;

    // 2. 检测客户端、新建工程并用 open --path 正式打开
    const projectName = `w1-${safeName}-${ts}`;
    let createdProj = null;
    await runStep('创建并打开工程', async () => {
      const envInfo = await driver.detect();
      const initSession = await driver.open({ headless: false });
      sessionId = initSession.sessionId;
      createdProj = await createProjectOnly({
        driver,
        sessionId,
        projectName,
        friendlyName: projectName,
        description: `lceda-agent W1 pipeline: ${normIr.name}`,
        log,
      });
      await driver.close(sessionId, { destroy: true });
      sessionId = null;

      const projSession = await driver.open({ path: createdProj.eprj3Path, headless: false });
      sessionId = projSession.sessionId;
      report.project = {
        cleanProjName: createdProj.cleanProjName,
        projectsRoot: createdProj.projectsRoot,
        projectDir: path.dirname(createdProj.eprj3Path),
        eprj3Path: createdProj.eprj3Path,
      };
      return { summary: `v${envInfo.version || 'unknown'}, eprj3=${createdProj.cleanProjName}` };
    });

    // 3. 原理图编译 + DRC + 网表导出
    await runStep('原理图编译与 DRC', async () => {
      schRes = await compileSchematic({
        driver,
        sessionId,
        ir: normIr,
        log,
      });

      const eprj3Path = createdProj.eprj3Path;
      report.project = {
        ...report.project,
        ...schRes.project,
        cleanProjName: createdProj.cleanProjName,
        projectsRoot: createdProj.projectsRoot,
        projectDir: path.dirname(eprj3Path),
        eprj3Path,
      };

      // 若同会话立即读网表为空（probe-findings 踩坑 #2），重开工程兜底复读
      if (!schRes.protel2 || schRes.protel2.trim().length < 50) {
        if (log) log('[pipeline] 首次读取网表为空，关闭并重开工程复读...');
        await driver.close(sessionId, { destroy: true });
        sessionId = null;
        const reopened = await driver.open({ path: eprj3Path, headless: false });
        sessionId = reopened.sessionId;
        const rev = await reverifySchematic({
          driver,
          sessionId,
          schUuid: schRes.project.schUuid,
          pageUuid: schRes.project.pageUuid,
          log,
        });
        schRes.drc = rev.drc;
        schRes.protel2 = rev.protel2;
        if (typeof rev.schematicCount === 'number' && rev.schematicCount > 0) {
          report.project.schematicCount = rev.schematicCount;
        }
      }

      const netlistPath = path.join(runDir, 'netlist-protel2.net');
      fs.writeFileSync(netlistPath, schRes.protel2 || '', 'utf8');

      if (!schRes.drc.passed) {
        throw new Error(
          `原理图 DRC 未通过: errors=${schRes.drc.errorCount}, 明细=${JSON.stringify(schRes.drc.errors.slice(0, 5))}`
        );
      }

      return {
        evidencePath: netlistPath,
        summary: `原理图数=${report.project.schematicCount}, errors=${schRes.drc.errorCount}, warns=${schRes.drc.warningCount}, 网表=${(schRes.protel2 || '').length}B`,
      };
    });

    // 4. 网表比对
    await runStep('网表比对', async () => {
      const parsed = parseProtel2Netlist(schRes.protel2);
      netCmp = compareNetlist(normIr, parsed);
      report.netlistDiff = netCmp;
      if (!netCmp.equal) {
        throw new Error(
          `网表不等价: missingNets=${netCmp.missingNets.length}, extraNets=${netCmp.extraNets.length}, pinDiffs=${netCmp.pinDiffs.length}`
        );
      }
      return {
        summary: `完全等价（${parsed.nets.length} 条网络，匿名匹配 ${netCmp.matchedAnonymous.length} 条）`,
      };
    });

    // 5. 料号检查
    await runStep('料号检查', async () => {
      partsRes = await checkParts({
        driver,
        sessionId,
        ir: normIr,
        rawDeviceMap: schRes.rawDeviceMap,
      });
      report.parts = partsRes;
      report.cost = estimateCost({ process: activeProcess, ir: normIr, parts: partsRes });
      if (!partsRes.ok) {
        throw new Error(`存在未找到的料号: ${partsRes.missing.join(', ')}`);
      }
      return {
        summary: `${partsRes.totalUnique} 种料号全部存在（基础库 ${partsRes.summary?.basicCount ?? 0}，扩展库 ${partsRes.summary?.extendedCount ?? 0}）`,
      };
    });

    // 6. PCB 编译、布局、自动布线与 DRC
    await runStep('PCB 布局、自动布线与 DRC', async () => {
      pcbRes = await compilePcb({
        driver,
        sessionId,
        ir: normIr,
        projectMeta: report.project,
        process: activeProcess,
        powerNetCurrentsMa,
        log,
      });
      report.dfm = pcbRes.dfmCheck || null;
      report.currentCheck = pcbRes.currentCheck || null;
      if (!pcbRes.importOk) {
        throw new Error(`PCB 器件核对未通过: ${JSON.stringify(pcbRes.importVerified)}`);
      }
      if (!pcbRes.autoRouteOk) {
        throw new Error(`自动布线未完成: ${JSON.stringify(pcbRes.autoRouting)}`);
      }
      if (!pcbRes.drcPassed) {
        throw new Error(
          `PCB DRC 未通过: violations=${pcbRes.pcbDrc?.violationCount}, 明细=${JSON.stringify((pcbRes.pcbDrc?.violations || []).slice(0, 5))}`
        );
      }
      return {
        summary: `器件=${pcbRes.layout?.placedCount}, 布线=${pcbRes.autoRouting?.durationMs}ms, DRC违规=0`,
      };
    });

    // 7. 导出生产文件（Gerber / BOM / 坐标）
    await runStep('导出生产文件', async () => {
      const exportDir = path.join(runDir, `exports_${ts}`);
      exportRes = await exportManufactureFiles({
        driver,
        sessionId,
        exportDir,
        prefix: safeName,
        colorSilkscreen: Boolean(activeProcess.colorSilkscreen),
        log,
      });
      report.exports = exportRes;
      if (!exportRes.ok) {
        throw new Error(`导出文件不完整或为空: ${JSON.stringify(exportRes.files)}`);
      }
      return {
        evidencePath: exportDir,
        summary: `Gerber=${exportRes.files.gerber.diskSize}B, BOM=${exportRes.files.bom.diskSize}B, PnP=${exportRes.files.pickAndPlace.diskSize}B`,
      };
    });

    // 8. 导出预览图（同一会话内；失败只记原因，绝不影响验收结论）
    try {
      const tPrev = Date.now();
      const previewRes = await exportPreviews({
        driver,
        sessionId,
        previewDir: path.join(runDir, 'previews'),
        schPageUuid: report.project?.pageUuid || null,
        pcbUuid: report.project?.pcbUuid || null,
        log,
      });
      report.previews = previewRes;
      report.steps.push({
        name: '导出预览图',
        status: previewRes.schematicPng && previewRes.pcbPng ? '通过' : '部分跳过',
        durationMs: Date.now() - tPrev,
        summary: `原理图=${previewRes.schematicPng ? '成功' : `未生成(${previewRes.errors?.schematic || '未知'})`}, PCB=${previewRes.pcbPng ? '成功' : `未生成(${previewRes.errors?.pcb || '未知'})`}`,
        evidencePath: path.join(runDir, 'previews'),
      });
    } catch (prevErr) {
      const msg = prevErr && prevErr.message ? prevErr.message : String(prevErr);
      report.previews = {
        schematicPng: null,
        pcbPng: null,
        errors: { schematic: msg, pcb: msg },
      };
    }

    report.passed = true;
  } catch {
    report.passed = false;
  } finally {
    if (sessionId) {
      try {
        await driver.close(sessionId, { destroy: true });
      } catch (closeErr) {
        if (log) log(`[pipeline] 关闭会话失败: ${closeErr.message}`);
      }
    }
    if (cleanup && report.project?.projectDir && report.project?.projectsRoot) {
      const cleanRes = cleanupProjectDir({
        projectDir: report.project.projectDir,
        projectsRoot: report.project.projectsRoot,
      });
      report.cleanup = { requested: true, ...cleanRes };
      if (log) {
        log(
          cleanRes.cleaned
            ? `[pipeline] 已清理本次工程目录: ${cleanRes.projectDir}`
            : `[pipeline] 清理跳过: ${cleanRes.reason}`
        );
      }
    } else {
      report.cleanup = { requested: Boolean(cleanup), cleaned: false };
    }
    report.projectPath =
      !report.cleanup?.cleaned && report.project?.eprj3Path ? report.project.eprj3Path : null;
  }

  // 汇总中文验收表（严格正向证据，前置失败则后续一律标“未执行”）
  report.acceptance = buildAcceptanceTable({
    ir: ir,
    project: report.project,
    schRes,
    netCmp,
    partsRes,
    pcbRes,
    exportRes,
  });

  report.totalDurationMs = Date.now() - startAll;

  const reportJsonPath = path.join(runDir, 'report.json');
  const reportMdPath = path.join(runDir, 'report.md');
  fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(reportMdPath, renderReportMarkdown(report), 'utf8');

  return {
    ...report,
    reportJsonPath,
    reportMdPath,
  };
}

module.exports = {
  runPipeline,
  renderReportMarkdown,
  buildAcceptanceTable,
  cleanupProjectDir,
};
