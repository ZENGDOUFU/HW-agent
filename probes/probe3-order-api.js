'use strict';

/**
 * 探针 3：下单接口与核心 API 签名存档（只查不调，不触发任何真实订单）
 *
 * 1. 导出 `doc api` 全量类清单到 docs/ref/api/classes.json
 * 2. 查询探针 1/2/3 涉及的关键类及方法完整签名，存档到 docs/ref/api/<ClassName>.json
 * 3. 专门提取 PCB_ManufactureData 和 SCH_ManufactureData 的下单相关方法签名，落盘 probes/out/probe3-order-api.json
 */

const fs = require('node:fs');
const path = require('node:path');
const { createDriver } = require('../packages/lceda');

const ROOT = path.resolve(__dirname, '..');
const API_DIR = path.join(ROOT, 'docs', 'ref', 'api');
const OUT_DIR = path.join(ROOT, 'probes', 'out');

// 探针 1/2/3 涉及的核心类清单
const TARGET_CLASSES = [
  // 下单与制造导出（探针 3 重点）
  'PCB_ManufactureData',
  'SCH_ManufactureData',
  // 原理图 Source API 与 DRC / 网表（探针 1 重点）
  'SCH_SourcePrimitiveComponent',
  'SCH_SourcePrimitiveWire',
  'SCH_SourcePrimitiveAttribute',
  'SCH_SourcePin',
  'SCH_SourceDocument',
  'SCH_Document',
  'SCH_Drc',
  'SCH_Netlist',
  // 项目与器件库
  'DMT_Project',
  'DMT_Schematic',
  'DMT_Pcb',
  'DMT_Board',
  'DMT_EditorControl',
  'LIB_Device',
  'LIB_LibrariesList',
  // PCB 布局、板框、布线、DRC（探针 2 重点）
  'PCB_Document',
  'PCB_PrimitiveComponent',
  'PCB_PrimitivePolyline',
  'PCB_PrimitiveLine',
  'PCB_Drc',
  'SYS_FileSystem',
];

async function dumpClass(driver, className) {
  const clsEnv = await driver.docApi({ className });
  const clsVal = clsEnv.value || {};
  const methods = Array.isArray(clsVal.methods) ? clsVal.methods : [];
  const methodDetails = {};

  for (const m of methods) {
    const mName = typeof m === 'string' ? m : m.name;
    if (!mName) continue;
    try {
      const mEnv = await driver.docApi({ className, methodName: mName });
      methodDetails[mName] = mEnv.value;
    } catch (err) {
      methodDetails[mName] = { error: { code: err.code, message: err.message } };
    }
  }

  const record = {
    className,
    summary: clsVal,
    methods: methodDetails,
  };
  fs.writeFileSync(path.join(API_DIR, `${className}.json`), JSON.stringify(record, null, 2), 'utf8');
  return record;
}

async function main() {
  fs.mkdirSync(API_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const driver = createDriver({
    evidenceDir: path.join(OUT_DIR, 'evidence', 'probe3'),
  });

  const envInfo = await driver.detect();
  console.log(`[probe3] 检测到客户端: ${envInfo.exePath} (v${envInfo.version})`);

  // 1. 全量类清单
  const allEnv = await driver.docApi();
  const classesFile = path.join(API_DIR, 'classes.json');
  fs.writeFileSync(
    classesFile,
    JSON.stringify({ version: envInfo.version, exportedAt: new Date().toISOString(), value: allEnv.value }, null, 2),
    'utf8'
  );
  const typeCount = Array.isArray(allEnv.value?.types) ? allEnv.value.types.length : 0;
  console.log(`[probe3] 全量类/类型清单已存档: ${classesFile} (共 ${typeCount} 项)`);

  // 2. 导出关键类及每个方法的完整签名
  const dumped = {};
  for (const className of TARGET_CLASSES) {
    try {
      const rec = await dumpClass(driver, className);
      const count = Object.keys(rec.methods).length;
      console.log(`[probe3] 已存档 ${className}.json (${count} 个方法)`);
      dumped[className] = rec;
    } catch (err) {
      console.warn(`[probe3] 查询 ${className} 失败: ${err.code || ''} ${err.message}`);
      dumped[className] = { error: { code: err.code, message: err.message } };
    }
  }

  // 3. 整理探针 3 下单接口摘要（只查不调）
  const orderSummary = {
    version: envInfo.version,
    checkedAt: new Date().toISOString(),
    note: '仅通过 doc api 查询签名，未调用任何 get*OrderUrl 方法',
    PCB_ManufactureData: {},
    SCH_ManufactureData: {},
  };

  for (const clsName of ['PCB_ManufactureData', 'SCH_ManufactureData']) {
    const rec = dumped[clsName];
    if (!rec || !rec.methods) continue;
    for (const [mName, detail] of Object.entries(rec.methods)) {
      if (/order|url|gerber|bom|pick|place|3d|netlist|pdf|png|manufacture/i.test(mName)) {
        orderSummary[clsName][mName] = {
          title: detail?.title || '',
          isAsync: detail?.isAsync,
          params: detail?.params || [],
          returns: detail?.returns || null,
        };
      }
    }
  }

  const outFile = path.join(OUT_DIR, 'probe3-order-api.json');
  fs.writeFileSync(outFile, JSON.stringify(orderSummary, null, 2), 'utf8');
  console.log(`[probe3] 下单接口探针摘要已写入: ${outFile}`);
}

main().catch((err) => {
  console.error('[probe3] 失败:', err);
  process.exit(1);
});
