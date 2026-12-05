'use strict';

const { Circuit } = require('./circuit');
const { simulateDC, simulateTransient } = require('./solver');

module.exports = {
  Circuit,
  simulateDC,
  simulateTransient,
};
