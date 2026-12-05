'use strict';

/**
 * packages/sim 统一导出入口
 * - circuit（任务 S1）与 pi（任务 S3）并行开发，require 失败时容错返回 null
 */

function safeRequire(relPath) {
  try {
    return require(relPath);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

const circuit = safeRequire('./circuit');
const models = require('./models');
const analyze = require('./analyze');
const pi = safeRequire('./pi');

module.exports = {
  circuit,
  models,
  analyze,
  pi,
};
