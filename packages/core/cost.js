'use strict';

const { normalizeProcess, EXTENDED_PART_FEE_CNY } = require('./process');

/**
 * 粗估 PCB 打样、扩展库换料费与 BOM 物料费（W5 第 2 节）
 * 所有费用均明确标注“粗估”，实际价格以嘉立创下单页结算为准。
 */
function estimateCost({ process: inputProcess, ir, parts } = {}) {
  const { process } = normalizeProcess(inputProcess);
  const widthMm = Number(ir?.board?.widthMm) || 50;
  const heightMm = Number(ir?.board?.heightMm) || 40;
  const qty = Number(process.quantity) || 5;
  const areaCm2 = (widthMm * heightMm) / 100;

  // 1. PCB 打样估价区间（粗估，基于嘉立创常见 10x10cm 内 2 层小批量规则，待确认，以 docs/jlc-process.md 为准）
  let minCny = 0;
  let maxCny = 20;
  const factors = [];

  const within10x10 = widthMm <= 100 && heightMm <= 100;
  if (process.layers === 2 && within10x10 && qty <= 5 && process.copperOz === 1 && process.surfaceFinish !== 'enig' && !process.colorSilkscreen) {
    minCny = 0; // 常规免费打样券或低价打样区间，粗估
    maxCny = 20;
    factors.push('2层 ≤10×10cm 5片常规档');
  } else {
    // 基础板费粗估
    const base = Math.max(20, Math.round(areaCm2 * qty * 0.12));
    minCny = base;
    maxCny = Math.round(base * 1.6);
    factors.push(`${process.layers}层 ${widthMm}×${heightMm}mm × ${qty}片`);
  }

  if (process.copperOz >= 2) {
    minCny += 50;
    maxCny += 120;
    factors.push('2oz 铜厚加价');
  }
  if (process.surfaceFinish === 'enig') {
    minCny += 40;
    maxCny += 100;
    factors.push('沉金工艺加价');
  }
  if (process.colorSilkscreen) {
    minCny += 20;
    maxCny += 60;
    factors.push('彩色丝印加价');
  }
  if (process.traceTier === 'fine') {
    minCny += 10;
    maxCny += 40;
    factors.push('精细线宽线距');
  }

  const pcb = {
    minCny,
    maxCny,
    rangeText: `约 ¥${minCny}～¥${maxCny}（粗估）`,
    note: `${factors.join(' + ')}；仅作粗估，以嘉立创下单页结算为准`,
  };

  // 2. 贴片扩展库换料费（扩展库种类数 × 换料费）
  const items = Array.isArray(parts?.items) ? parts.items : [];
  const basicCount = items.filter((i) => i.libraryType === 'basic').length;
  const extendedItems = items.filter((i) => i.libraryType === 'extended');
  const unknownCount = items.filter((i) => i.libraryType !== 'basic' && i.libraryType !== 'extended').length;
  const extendedCount = extendedItems.length;
  const extendedFeeTotal = extendedCount * EXTENDED_PART_FEE_CNY;

  const smtExtended = {
    basicCount,
    extendedCount,
    unknownCount,
    extendedLcscs: extendedItems.map((i) => i.lcsc),
    unitFeeCny: EXTENDED_PART_FEE_CNY,
    totalCny: extendedFeeTotal,
    text: `${extendedCount} 种扩展库 × ¥${EXTENDED_PART_FEE_CNY} = ¥${extendedFeeTotal}（粗估）`,
    note: '换料费按每类扩展库 ¥20 粗估（待确认，以官网为准）',
  };

  // 3. BOM 物料费（能拿到单价就算，拿不到写“未获取”）
  const qtyByLcsc = new Map();
  for (const c of ir?.components || []) {
    const code = String(c.lcsc || '').toUpperCase();
    if (!code) continue;
    qtyByLcsc.set(code, (qtyByLcsc.get(code) || 0) + 1);
  }

  let pricedCount = 0;
  let perBoardCny = 0;
  for (const item of items) {
    const price = typeof item.unitPriceCny === 'number' && Number.isFinite(item.unitPriceCny) ? item.unitPriceCny : null;
    if (price !== null) {
      pricedCount += 1;
      const cnt = qtyByLcsc.get(String(item.lcsc || '').toUpperCase()) || 1;
      perBoardCny += price * cnt;
    }
  }

  const bom =
    pricedCount > 0
      ? {
          available: true,
          pricedCount,
          totalUnique: items.length,
          perBoardCny: +perBoardCny.toFixed(2),
          totalCny: +(perBoardCny * qty).toFixed(2),
          text: `单板约 ¥${perBoardCny.toFixed(2)}，${qty} 片约 ¥${(perBoardCny * qty).toFixed(2)}（已计 ${pricedCount}/${items.length} 种，粗估）`,
          note: '仅统计已获取到单价的器件，粗估',
        }
      : {
          available: false,
          pricedCount: 0,
          totalUnique: items.length,
          perBoardCny: null,
          totalCny: null,
          text: '未获取（嘉立创客户端 lib_Device 接口未返回单价）',
          note: '下单页自动按实时库存单价结算',
        };

  return {
    isRoughEstimate: true,
    currency: 'CNY',
    quantity: qty,
    pcb,
    smtExtended,
    bom,
    summaryText: `PCB 打样 ${pcb.rangeText}；扩展库换料费 ${smtExtended.text}；BOM 物料费：${bom.text}`,
  };
}

module.exports = {
  estimateCost,
};
