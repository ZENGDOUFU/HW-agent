'use strict';

const {
  runDesign,
  computeDisagreements,
  verifyReviewIssuesAgainstIr,
  collectReworkReasons,
  diffPlans,
  renderDesignReportMarkdown,
  DesignAbortedError,
  DEFAULT_OUT_DIR,
  DEFAULT_MODEL_LABEL,
} = require('./runDesign');
const {
  renderAnnotatedNets,
  renderModulePortsAndConnections,
  renderReviewMaterial,
} = require('./prompts/reviewer');
const {
  extractJson,
  validateSchema,
  stripTrailingCommas,
  PLAN_SCHEMA,
  PLANNER_SCHEMA,
  SOURCER_SCHEMA,
  REVIEWER_SCHEMA,
} = require('./json');

module.exports = {
  runDesign,
  computeDisagreements,
  verifyReviewIssuesAgainstIr,
  collectReworkReasons,
  diffPlans,
  renderDesignReportMarkdown,
  renderAnnotatedNets,
  renderModulePortsAndConnections,
  renderReviewMaterial,
  DesignAbortedError,
  DEFAULT_OUT_DIR,
  DEFAULT_MODEL_LABEL,
  extractJson,
  validateSchema,
  stripTrailingCommas,
  PLAN_SCHEMA,
  PLANNER_SCHEMA,
  SOURCER_SCHEMA,
  REVIEWER_SCHEMA,
};
