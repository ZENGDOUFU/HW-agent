'use strict';

/**
 * 波形下采样与纯 SVG 渲染器（零依赖、无脚本、无外链）
 */

const THEMES = {
  light: {
    bg: '#ffffff',
    panelBg: '#f8fafc',
    border: '#cbd5e1',
    grid: '#e2e8f0',
    axis: '#475569',
    text: '#0f172a',
    subtext: '#64748b',
    palette: ['#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed', '#0891b2'],
  },
  dark: {
    bg: '#0f172a',
    panelBg: '#1e293b',
    border: '#334155',
    grid: '#334155',
    axis: '#94a3b8',
    text: '#f1f5f9',
    subtext: '#94a3b8',
    palette: ['#60a5fa', '#f87171', '#4ade80', '#fbbf24', '#a78bfa', '#22d3ee'],
  },
};

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 保极值下采样：将 (t, y) 压缩至不超过 maxPoints 个点
 * @param {ArrayLike<number>} tArr
 * @param {ArrayLike<number>} yArr
 * @param {number} [maxPoints=2000]
 * @returns {{ t: number[], y: number[] }}
 */
function downsampleWaveform(tArr, yArr, maxPoints = 2000) {
  const n = Math.min(tArr ? tArr.length : 0, yArr ? yArr.length : 0);
  if (n === 0) return { t: [], y: [] };
  const limit = Math.max(4, Math.floor(maxPoints || 2000));

  if (n <= limit) {
    const t = new Array(n);
    const y = new Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = Number(tArr[i]);
      y[i] = Number(yArr[i]);
    }
    return { t, y };
  }

  // 每桶保留最小值与最大值各一点，避免丢失尖峰与谷值
  const buckets = Math.max(1, Math.floor((limit - 2) / 2));
  const tOut = [Number(tArr[0])];
  const yOut = [Number(yArr[0])];
  const inner = n - 2;

  for (let b = 0; b < buckets; b++) {
    const start = 1 + Math.floor((b * inner) / buckets);
    const end = 1 + Math.floor(((b + 1) * inner) / buckets);
    if (start >= end) continue;

    let minIdx = start;
    let maxIdx = start;
    for (let i = start + 1; i < end; i++) {
      if (yArr[i] < yArr[minIdx]) minIdx = i;
      if (yArr[i] > yArr[maxIdx]) maxIdx = i;
    }

    if (minIdx === maxIdx) {
      tOut.push(Number(tArr[minIdx]));
      yOut.push(Number(yArr[minIdx]));
    } else if (minIdx < maxIdx) {
      tOut.push(Number(tArr[minIdx]), Number(tArr[maxIdx]));
      yOut.push(Number(yArr[minIdx]), Number(yArr[maxIdx]));
    } else {
      tOut.push(Number(tArr[maxIdx]), Number(tArr[minIdx]));
      yOut.push(Number(yArr[maxIdx]), Number(yArr[minIdx]));
    }
  }

  tOut.push(Number(tArr[n - 1]));
  yOut.push(Number(yArr[n - 1]));
  return { t: tOut, y: yOut };
}

function formatNum(v) {
  if (!Number.isFinite(v)) return '0';
  const abs = Math.abs(v);
  if (abs === 0) return '0';
  if (abs >= 100 || abs < 0.01) return v.toPrecision(3);
  return Number(v.toFixed(3)).toString();
}

/**
 * 渲染波形为纯 SVG 字符串（多通道纵向堆叠）
 * @param {Array<{ id?: string, title: string, unit?: string, t: number[], y: number[] }>} waveforms
 * @param {{ width?: number, height?: number, theme?: 'light'|'dark' }} [opts]
 * @returns {string}
 */
function renderWaveformSvg(waveforms, opts = {}) {
  const list = Array.isArray(waveforms) ? waveforms : [];
  const theme = THEMES[opts.theme === 'dark' ? 'dark' : 'light'];
  const width = Math.max(360, Number(opts.width) || 760);
  const panelHeight = Math.max(150, Number(opts.height) || 220);
  const padX = 16;
  const gapY = 14;
  const totalHeight = list.length > 0 ? list.length * panelHeight + (list.length + 1) * gapY : panelHeight;

  if (list.length === 0) {
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}">`,
      `<rect x="0" y="0" width="${width}" height="${totalHeight}" fill="${theme.bg}"/>`,
      `<text x="${width / 2}" y="${totalHeight / 2}" text-anchor="middle" fill="${theme.subtext}" font-family="sans-serif" font-size="14">暂无仿真波形数据</text>`,
      '</svg>',
    ].join('\n');
  }

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}">`,
    `<rect x="0" y="0" width="${width}" height="${totalHeight}" fill="${theme.bg}"/>`,
  ];

  list.forEach((wf, idx) => {
    const py = gapY + idx * (panelHeight + gapY);
    const pw = width - padX * 2;
    const ph = panelHeight;
    const plotLeft = padX + 58;
    const plotRight = padX + pw - 18;
    const plotTop = py + 32;
    const plotBottom = py + ph - 32;
    const plotW = Math.max(40, plotRight - plotLeft);
    const plotH = Math.max(40, plotBottom - plotTop);

    const ds = downsampleWaveform(wf.t || [], wf.y || [], 2000);
    const color = theme.palette[idx % theme.palette.length];
    const unit = wf.unit ? String(wf.unit) : '';
    const title = wf.title || wf.id || `波形 ${idx + 1}`;

    parts.push(
      `<rect x="${padX}" y="${py}" width="${pw}" height="${ph}" rx="6" fill="${theme.panelBg}" stroke="${theme.border}" stroke-width="1"/>`
    );

    let tMin = 0;
    let tMax = 1;
    let yMin = 0;
    let yMax = 1;
    if (ds.t.length > 0) {
      tMin = ds.t[0];
      tMax = ds.t[ds.t.length - 1];
      if (tMax <= tMin) tMax = tMin + 1;
      yMin = Infinity;
      yMax = -Infinity;
      for (const v of ds.y) {
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
      if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
        yMin = 0;
        yMax = 1;
      }
      const span = yMax - yMin;
      const margin = span > 1e-9 ? span * 0.1 : Math.max(0.5, Math.abs(yMax) * 0.2);
      yMin -= margin;
      yMax += margin;
    }

    // 标题与统计
    const statText = ds.y.length > 0
      ? `最小 ${formatNum(Math.min(...ds.y))}${unit} / 最大 ${formatNum(Math.max(...ds.y))}${unit}`
      : '无数据';
    parts.push(
      `<text x="${plotLeft}" y="${py + 21}" fill="${theme.text}" font-family="sans-serif" font-size="13" font-weight="600">${escapeXml(title)}${unit ? ` (${escapeXml(unit)})` : ''}</text>`,
      `<text x="${plotRight}" y="${py + 21}" text-anchor="end" fill="${theme.subtext}" font-family="sans-serif" font-size="11">${escapeXml(statText)}</text>`
    );

    // 网格与 Y 轴刻度（4 格）
    for (let g = 0; g <= 4; g++) {
      const ratio = g / 4;
      const gy = plotBottom - ratio * plotH;
      const yVal = yMin + ratio * (yMax - yMin);
      parts.push(
        `<line x1="${plotLeft}" y1="${gy.toFixed(1)}" x2="${plotRight}" y2="${gy.toFixed(1)}" stroke="${theme.grid}" stroke-width="1"/>`,
        `<text x="${plotLeft - 6}" y="${(gy + 4).toFixed(1)}" text-anchor="end" fill="${theme.subtext}" font-family="sans-serif" font-size="10">${escapeXml(formatNum(yVal))}</text>`
      );
    }

    // X 轴刻度（5 格，单位 s）
    for (let g = 0; g <= 4; g++) {
      const ratio = g / 4;
      const gx = plotLeft + ratio * plotW;
      const tVal = tMin + ratio * (tMax - tMin);
      parts.push(
        `<line x1="${gx.toFixed(1)}" y1="${plotTop}" x2="${gx.toFixed(1)}" y2="${plotBottom}" stroke="${theme.grid}" stroke-width="1"/>`,
        `<text x="${gx.toFixed(1)}" y="${plotBottom + 15}" text-anchor="middle" fill="${theme.subtext}" font-family="sans-serif" font-size="10">${escapeXml(formatNum(tVal))}s</text>`
      );
    }

    // 坐标轴框
    parts.push(
      `<line x1="${plotLeft}" y1="${plotTop}" x2="${plotLeft}" y2="${plotBottom}" stroke="${theme.axis}" stroke-width="1.2"/>`,
      `<line x1="${plotLeft}" y1="${plotBottom}" x2="${plotRight}" y2="${plotBottom}" stroke="${theme.axis}" stroke-width="1.2"/>`
    );

    // 折线
    if (ds.t.length >= 2) {
      const pts = [];
      for (let i = 0; i < ds.t.length; i++) {
        const x = plotLeft + ((ds.t[i] - tMin) / (tMax - tMin)) * plotW;
        const y = plotBottom - ((ds.y[i] - yMin) / (yMax - yMin)) * plotH;
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }
      parts.push(
        `<polyline fill="none" stroke="${color}" stroke-width="1.8" points="${pts.join(' ')}"/>`
      );
    }
  });

  parts.push('</svg>');
  return parts.join('\n');
}

module.exports = {
  downsampleWaveform,
  renderWaveformSvg,
  THEMES,
};
