'use strict';

const analyzeDesign = require('./analyze-design');
const waveformSvg = require('./waveform-svg');

module.exports = {
  ...analyzeDesign,
  ...waveformSvg,
};
