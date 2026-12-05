'use strict';

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 将归一化值 t ∈ [0, 1] 映射为蓝→青→绿→黄→红热力色
 */
function valueToHeatColor(t) {
  const v = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  const stops = [
    [0.0, [37, 99, 235]],   // 蓝
    [0.25, [6, 182, 212]],  // 青
    [0.5, [34, 197, 94]],   // 绿
    [0.75, [234, 179, 8]],  // 黄
    [1.0, [220, 38, 38]],   // 红
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (v >= t0 && v <= t1) {
      const f = (v - t0) / (t1 - t0);
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
      return `rgb(${r},${g},${b})`;
    }
  }
  return 'rgb(220,38,38)';
}

/**
 * 渲染 PCB 电源完整性热力图 SVG（无脚本、无外链）
 */
function renderPiHeatmapSvg(geometry, result, options = {}) {
  const {
    net,
    layer = null,
    mode = 'drop', // 'drop' | 'density'
    theme = 'dark', // 'dark' | 'light'
    width = 800,
    height = 560,
    title = null,
  } = options;

  const isLight = theme === 'light';
  const palette = isLight
    ? {
        bg: '#ffffff',
        title: '#0f172a',
        subtitle: '#475569',
        boardFill: '#f1f5f9',
        boardStroke: '#94a3b8',
        viaStroke: '#0f172a',
        termStroke: '#ffffff',
        srcText: '#15803d',
        loadText: '#b91c1c',
        barTitle: '#1e293b',
        barStroke: '#64748b',
        barTick: '#334155',
        footer: '#64748b',
      }
    : {
        bg: '#0f172a',
        title: '#f8fafc',
        subtitle: '#94a3b8',
        boardFill: '#1e293b',
        boardStroke: '#64748b',
        viaStroke: '#f8fafc',
        termStroke: '#0f172a',
        srcText: '#86efac',
        loadText: '#fca5a5',
        barTitle: '#e2e8f0',
        barStroke: '#94a3b8',
        barTick: '#cbd5e1',
        footer: '#64748b',
      };

  const netName = net || (result?.perNet ? Object.keys(result.perNet)[0] : '');
  const netInfo = result?.perNet?.[netName];
  if (!netInfo || !netInfo._field) {
    throw new Error(`renderPiHeatmapSvg 找不到网络 ${netName} 的求解场数据`);
  }

  const field = netInfo._field;
  const targetLayer = layer !== null && field.layers.includes(layer) ? layer : field.layers[0];
  const li = field.layers.indexOf(targetLayer);
  const layerLabel = targetLayer === 1 ? '顶层(Top)' : targetLayer === 2 ? '底层(Bottom)' : `内层(${targetLayer})`;

  // 确定视图边界（优先使用板框，否则使用网格包围盒）
  const bo = geometry?.boardOutline;
  let minX = bo ? bo.minX : field.x0;
  let minY = bo ? bo.minY : field.y0;
  let maxX = bo ? bo.maxX : field.x0 + field.nx * field.gridMm;
  let maxY = bo ? bo.maxY : field.y0 + field.ny * field.gridMm;

  minX = Math.min(minX, field.x0);
  minY = Math.min(minY, field.y0);
  maxX = Math.max(maxX, field.x0 + field.nx * field.gridMm);
  maxY = Math.max(maxY, field.y0 + field.ny * field.gridMm);

  const padLeft = 40;
  const padTop = 64;
  const padRight = 130;
  const padBottom = 48;
  const plotW = Math.max(100, width - padLeft - padRight);
  const plotH = Math.max(100, height - padTop - padBottom);

  const spanX = Math.max(1e-3, maxX - minX);
  const spanY = Math.max(1e-3, maxY - minY);
  const scale = Math.min(plotW / spanX, plotH / spanY);
  const offsetX = padLeft + (plotW - spanX * scale) / 2;
  const offsetY = padTop + (plotH - spanY * scale) / 2;

  const mapX = (x) => +(offsetX + (x - minX) * scale).toFixed(2);
  // PCB 坐标 Y 轴向上，SVG Y 轴向下，做翻转
  const mapY = (y) => +(offsetY + (maxY - y) * scale).toFixed(2);

  // 计算该层的值域
  const isDensity = mode === 'density';
  const unitLabel = isDensity ? 'A/mm²' : 'mV';
  const modeLabel = isDensity ? '电流密度' : '直流压降';

  let maxVal = 0;
  const { nx, ny, gridMm, voltage, density, cov, sourceVoltage } = field;
  const cellIndex = (ix, iy) => (li * ny + iy) * nx + ix;

  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const idx = cellIndex(ix, iy);
      if (cov[idx] <= 0 || !Number.isFinite(voltage[idx])) continue;
      const val = isDensity ? density[idx] : Math.max(0, (sourceVoltage - voltage[idx]) * 1000);
      if (val > maxVal) maxVal = val;
    }
  }
  const normMax = maxVal > 1e-9 ? maxVal : 1;

  const svgParts = [];
  svgParts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
  );
  svgParts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`);

  // 标题与摘要
  const mainTitle = title || `电源完整性热力图 - ${netName} (${layerLabel} · ${modeLabel})`;
  const subtitle = `最大压降: ${netInfo.maxDropMv.toFixed(2)} mV | 最低电压: ${netInfo.minV.toFixed(4)} V | 最大电流密度: ${netInfo.maxCurrentDensityAmm2.toFixed(2)} A/mm²`;
  svgParts.push(
    `<text x="${padLeft}" y="28" fill="${palette.title}" font-family="sans-serif" font-size="16" font-weight="bold">${escapeXml(mainTitle)}</text>`
  );
  svgParts.push(
    `<text x="${padLeft}" y="48" fill="${palette.subtitle}" font-family="sans-serif" font-size="12">${escapeXml(subtitle)}</text>`
  );

  // 板框
  if (bo) {
    const bx = mapX(bo.minX);
    const by = mapY(bo.maxY);
    const bw = +((bo.maxX - bo.minX) * scale).toFixed(2);
    const bh = +((bo.maxY - bo.minY) * scale).toFixed(2);
    svgParts.push(
      `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" fill="${palette.boardFill}" stroke="${palette.boardStroke}" stroke-width="1.5"/>`
    );
  }

  // 热力网格
  const rectW = Math.max(1, +(gridMm * scale + 0.4).toFixed(2));
  const rectH = Math.max(1, +(gridMm * scale + 0.4).toFixed(2));
  svgParts.push('<g id="heatmap-cells">');
  for (let iy = 0; iy < ny; iy++) {
    const yWorldTop = field.y0 + (iy + 1) * gridMm;
    const ry = mapY(yWorldTop);
    for (let ix = 0; ix < nx; ix++) {
      const idx = cellIndex(ix, iy);
      if (cov[idx] <= 0 || !Number.isFinite(voltage[idx])) continue;
      const val = isDensity ? density[idx] : Math.max(0, (sourceVoltage - voltage[idx]) * 1000);
      const color = valueToHeatColor(val / normMax);
      const rx = mapX(field.x0 + ix * gridMm);
      svgParts.push(`<rect x="${rx}" y="${ry}" width="${rectW}" height="${rectH}" fill="${color}"/>`);
    }
  }
  svgParts.push('</g>');

  // 过孔标记
  if (Array.isArray(netInfo.vias) && netInfo.vias.length > 0) {
    svgParts.push('<g id="vias">');
    for (const v of netInfo.vias) {
      svgParts.push(
        `<circle cx="${mapX(v.x)}" cy="${mapY(v.y)}" r="3.5" fill="none" stroke="${palette.viaStroke}" stroke-width="1.2"/>`
      );
    }
    svgParts.push('</g>');
  }

  // 源与负载标记
  svgParts.push('<g id="terminals">');
  for (const s of field.sources || []) {
    const sx = mapX(s.x);
    const sy = mapY(s.y);
    svgParts.push(`<circle cx="${sx}" cy="${sy}" r="5" fill="#22c55e" stroke="${palette.termStroke}" stroke-width="1.5"/>`);
    svgParts.push(
      `<text x="${sx + 7}" y="${sy + 4}" fill="${palette.srcText}" font-family="sans-serif" font-size="11">源:${escapeXml(s.label)}</text>`
    );
  }
  for (const l of field.loads || []) {
    const lx = mapX(l.x);
    const ly = mapY(l.y);
    svgParts.push(`<circle cx="${lx}" cy="${ly}" r="5" fill="#ef4444" stroke="${palette.termStroke}" stroke-width="1.5"/>`);
    svgParts.push(
      `<text x="${lx + 7}" y="${ly + 4}" fill="${palette.loadText}" font-family="sans-serif" font-size="11">载:${escapeXml(l.label)}</text>`
    );
  }
  svgParts.push('</g>');

  // 右侧色标图例
  const barX = width - padRight + 24;
  const barY = padTop + 10;
  const barW = 18;
  const barH = Math.min(260, plotH - 20);
  const steps = 20;
  svgParts.push('<g id="colorbar">');
  svgParts.push(
    `<text x="${barX}" y="${barY - 8}" fill="${palette.barTitle}" font-family="sans-serif" font-size="11">${escapeXml(modeLabel)} (${escapeXml(unitLabel)})</text>`
  );
  for (let i = 0; i < steps; i++) {
    const t = 1 - i / (steps - 1);
    const sy = +(barY + (i * barH) / steps).toFixed(2);
    const sh = +(barH / steps + 0.6).toFixed(2);
    svgParts.push(`<rect x="${barX}" y="${sy}" width="${barW}" height="${sh}" fill="${valueToHeatColor(t)}"/>`);
  }
  svgParts.push(`<rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" fill="none" stroke="${palette.barStroke}" stroke-width="1"/>`);
  for (let k = 0; k <= 4; k++) {
    const frac = 1 - k / 4;
    const val = maxVal * frac;
    const ty = +(barY + (k * barH) / 4 + 4).toFixed(2);
    svgParts.push(
      `<text x="${barX + barW + 6}" y="${ty}" fill="${palette.barTick}" font-family="sans-serif" font-size="11">${val.toFixed(2)}</text>`
    );
  }
  svgParts.push('</g>');

  // 底部说明
  svgParts.push(
    `<text x="${padLeft}" y="${height - 16}" fill="${palette.footer}" font-family="sans-serif" font-size="11">网格步长: ${gridMm} mm | 坐标单位: mm | 绿色=电源源端, 红色=负载端, 圈=过孔</text>`
  );
  svgParts.push('</svg>');

  return svgParts.join('\n');
}

module.exports = {
  valueToHeatColor,
  renderPiHeatmapSvg,
};
