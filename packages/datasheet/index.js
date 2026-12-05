'use strict';

const { getPartInfo, searchParts, getPinTruth, normalizePartRecord, sortPins } = require('./part');
const {
  fetchDatasheet,
  resolveDatasheetUrl,
  extractPdfUrlsFromHtml,
  validateHttpsUrl,
  isPdfBuffer,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
} = require('./fetch');
const { extractPdfText, parseToUnicodeCMap } = require('./pdf');
const { findRelevantPages, DEFAULT_KEYWORDS } = require('./search');
const {
  transcribePages,
  findVisionPages,
  VISION_KEY_PAGE_KEYWORDS,
  VISION_TRANSCRIBE_PROMPT,
  MAX_VISION_KEY_PAGES,
  MAX_VISION_SCAN_PAGES,
} = require('./vision');

module.exports = {
  getPartInfo,
  searchParts,
  getPinTruth,
  normalizePartRecord,
  sortPins,
  fetchDatasheet,
  resolveDatasheetUrl,
  extractPdfUrlsFromHtml,
  validateHttpsUrl,
  isPdfBuffer,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
  extractPdfText,
  parseToUnicodeCMap,
  findRelevantPages,
  DEFAULT_KEYWORDS,
  transcribePages,
  findVisionPages,
  VISION_KEY_PAGE_KEYWORDS,
  VISION_TRANSCRIBE_PROMPT,
  MAX_VISION_KEY_PAGES,
  MAX_VISION_SCAN_PAGES,
};
