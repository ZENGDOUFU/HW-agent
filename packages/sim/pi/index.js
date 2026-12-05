'use strict';

const {
  MIL_TO_MM,
  parsePathToRawPoints,
  parseComplexPolygonToMm,
  pointInRing,
  pointInPolygonWithHoles,
  buildReadPcbGeometryCode,
  readPcbGeometry,
} = require('./geometry');

const {
  DEFAULT_RHO_CU,
  UM_PER_OZ,
  SparseMatrixBuilder,
  solvePcg,
  computeViaResistanceOhm,
  solveDcIrDrop,
} = require('./solver');

const { estimateTraceTempRiseC, estimateTemperatureRise } = require('./thermal');
const { valueToHeatColor, renderPiHeatmapSvg } = require('./heatmap');

module.exports = {
  // geometry
  MIL_TO_MM,
  parsePathToRawPoints,
  parseComplexPolygonToMm,
  pointInRing,
  pointInPolygonWithHoles,
  buildReadPcbGeometryCode,
  readPcbGeometry,
  // solver
  DEFAULT_RHO_CU,
  UM_PER_OZ,
  SparseMatrixBuilder,
  solvePcg,
  computeViaResistanceOhm,
  solveDcIrDrop,
  // thermal
  estimateTraceTempRiseC,
  estimateTemperatureRise,
  // heatmap
  valueToHeatColor,
  renderPiHeatmapSvg,
};
