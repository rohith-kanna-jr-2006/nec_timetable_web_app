/**
 * CSP Algorithm Adapter for Benchmark Infrastructure
 *
 * Wraps the existing timetableSolver.solveTimetable implementation
 * without modifying it. Exposes a common benchmark interface.
 */

const solveTimetable = require('../../timetableSolver').solveTimetable;

/**
 * Solves the timetable using the existing CSP solver and returns a
 * normalized benchmark-compatible result shape.
 *
 * @param {Object} problemSpec - The scheduling problem specification
 * @param {Object} options - Optional configuration (seed, maxNodes, etc.)
 * @returns {Object} Normalized result {success, sessions, metrics, generationSeed, diagnostics}
 */
async function solve(problemSpec, options = {}) {
  // Call the existing solver directly — no modifications to solver logic
  const result = await solveTimetable(problemSpec, options);

  // Normalize to benchmark-compatible shape
  return {
    success: result.success,
    sessions: result.sessions || [],
    metrics: result.metrics || {
      nodesExplored: 0,
      backtracks: 0,
      forwardCheckFailures: 0,
      durationMs: 0,
    },
    generationSeed: result.generationSeed,
    diagnostics: result.diagnostics || { status: 'UNKNOWN', message: '', reason: null },
  };
}

module.exports = {
  name: 'CSP',
  solve,
};