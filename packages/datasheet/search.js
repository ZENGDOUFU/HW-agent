'use strict';

/**
 * 按中英文芯片手册关键词对页面打分排序，筛选最相关页并控制总字数
 */

const DEFAULT_KEYWORDS = [
  { term: 'Pin Description', weight: 5 },
  { term: 'Pin Configuration', weight: 5 },
  { term: 'Pin Functions', weight: 5 },
  { term: 'Pin Assignments', weight: 5 },
  { term: '引脚描述', weight: 5 },
  { term: '引脚功能', weight: 5 },
  { term: '引脚定义', weight: 5 },
  { term: '管脚', weight: 4 },
  { term: '引脚', weight: 3 },
  { term: 'Typical Application', weight: 5 },
  { term: 'Application Circuit', weight: 4 },
  { term: '典型应用', weight: 5 },
  { term: '应用电路', weight: 4 },
  { term: 'Absolute Maximum', weight: 4 },
  { term: '极限参数', weight: 4 },
  { term: '绝对最大', weight: 4 },
  { term: 'Recommended Operating', weight: 4 },
  { term: '推荐工作条件', weight: 4 },
  { term: 'Electrical Characteristics', weight: 4 },
  { term: '电气特性', weight: 4 },
  { term: '电特性', weight: 4 },
  { term: 'Functional Description', weight: 3 },
  { term: '功能描述', weight: 3 },
  { term: 'Block Diagram', weight: 2 },
  { term: '功能框图', weight: 2 },
  { term: 'Package', weight: 2 },
  { term: '封装', weight: 2 },
];

function normalizeKeywords(keywords) {
  const list = Array.isArray(keywords) && keywords.length > 0 ? keywords : DEFAULT_KEYWORDS;
  return list
    .map((item) => {
      if (typeof item === 'string') {
        return { term: item.trim(), weight: 3 };
      }
      if (item && typeof item === 'object' && item.term) {
        return { term: String(item.term).trim(), weight: Number(item.weight) || 3 };
      }
      return null;
    })
    .filter((x) => x && x.term.length > 0);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 对页面按关键词打分排序并返回前 topN 页，同时受 maxChars 总字数上限约束
 *
 * @param {Array<{ page: number, text: string }>} pages
 * @param {Array<string|{ term: string, weight?: number }>} [keywords]
 * @param {object} [options]
 * @param {number} [options.topN=6]
 * @param {number} [options.maxChars=24000]
 * @returns {{ pages: Array<{ page: number, score: number, hits: string[], text: string }>, totalChars: number, truncated: boolean }}
 */
function findRelevantPages(pages, keywords, options = {}) {
  const list = Array.isArray(pages) ? pages : [];
  const topN = Math.max(1, Number(options.topN) || 6);
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.floor(options.maxChars) : 24000;
  const kwList = normalizeKeywords(keywords);

  const scored = list.map((p) => {
    const text = String(p && p.text ? p.text : '');
    let score = 0;
    const hits = [];
    for (const { term, weight } of kwList) {
      const re = new RegExp(escapeRegExp(term), 'gi');
      const matches = text.match(re);
      if (matches && matches.length > 0) {
        // 首次命中给全额权重，多次出现做对数衰减，避免单页重复刷分
        score += weight * (1 + Math.min(3, Math.log2(matches.length)));
        hits.push(term);
      }
    }
    return {
      page: Number(p && p.page) || 0,
      score: Math.round(score * 100) / 100,
      hits,
      text,
    };
  });

  // 按得分降序，同分按页码升序
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.page - b.page));

  const selected = [];
  let totalChars = 0;
  let truncated = false;

  for (const item of scored) {
    if (selected.length >= topN) break;
    if (item.score <= 0 && selected.length > 0) break;

    const remaining = maxChars - totalChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    if (item.text.length <= remaining) {
      selected.push(item);
      totalChars += item.text.length;
    } else {
      selected.push({
        ...item,
        text: item.text.slice(0, remaining),
      });
      totalChars += remaining;
      truncated = true;
      break;
    }
  }

  return {
    pages: selected,
    totalChars,
    truncated,
  };
}

module.exports = {
  findRelevantPages,
  DEFAULT_KEYWORDS,
};
