/**
 * Benchmark Metrics Helpers — Pure utility functions
 *
 * No side effects, no database access, no algorithm logic.
 * Used by the benchmark runner for result normalization.
 */

/**
 * Count total sessions across all course codes
 *
 * @param {Array} sessions - Array of TimetableSession objects
 * @returns {number} Total session count
 */
function countSessions(sessions) {
  if (!Array.isArray(sessions)) return 0;
  return sessions.length;
}

/**
 * Count required periods from resolved requirements
 *
 * @param {Array} resolvedRequirements - Array of requirement objects with totalPeriod
 * @returns {number} Total required periods
 */
function countRequiredPeriods(resolvedRequirements) {
  if (!Array.isArray(resolvedRequirements)) return 0;
  return resolvedRequirements.reduce((sum, req) => sum + (req.totalPeriod || 0), 0);
}

/**
 * Count hard constraint violations from validator output
 *
 * @param {Array} errors - Array of validator error objects
 * @returns {number} Violation count
 */
function countHardViolations(errors) {
  if (!Array.isArray(errors)) return 0;
  return errors.length;
}

/**
 * Calculate duration in milliseconds between two timestamps
 *
 * @param {number} startTime - High-resolution timestamp start
 * @param {number} endTime - High-resolution timestamp end
 * @returns {number} Duration in milliseconds
 */
function measureDurationMs(startTime, endTime) {
  return endTime - startTime;
}

/**
 * Normalize a solver result into the benchmark result shape,
 * extracting only the fields we need without modifying production state.
 *
 * @param {Object} solverResult - Raw solver output from adapter
 * @param {number} durationMs - Measured execution duration
 * @param {number} hardViolations - Hard constraint violation count
 * @param {number|number|null} softScore - Soft constraint score
 * @param {number} nodesExplored - Search nodes explored
 * @param {number} backtracks - Backtrack count
 * @param {number} forwardCheckFailures - Forward check failures
 * @param {string|Object} generationSeed - Seed used for generation
 * @returns {Object} Normalized benchmark result fragment
 */
function normalizeSolverResult(
  solverResult,
  durationMs,
  hardViolations,
  softScore,
  nodesExplored,
  backtracks,
  forwardCheckFailures,
  generationSeed
) {
  return {
    success: !!(solverResult && solverResult.success),
    sessionsCreated: countSessions(solverResult.sessions),
    requiredPeriods: countRequiredPeriods(solverResult.resolvedRequirements || []),
    hardConstraintViolations: hardViolations,
    softConstraintScore: softScore,
    durationMs,
    nodesExplored: nodesExplored != null ? nodesExplored : 0,
    backtracks: backtracks != null ? backtracks : 0,
    forwardCheckFailures: forwardCheckFailures != null ? forwardCheckFailures : 0,
    generationSeed: generationSeed != null ? generationSeed : null,
  };
}

/**
 * Build the validation fragment from problemSpec for the independent validator.
 *
 * This extracts only the necessary fields; does NOT mutate the problemSpec.
 *
 * @param {Object} problemSpec - The problem specification object
 * @returns {Object} Validation fragment {context, resolvedRequirements, gridConfig, hodAllocationsMap, existingGlobalOccupancy}
 */
function buildValidatorFragment(problemSpec) {
  const {
    context,
    resolvedRequirements = [],
    gridConfig = {},
    hodAllocationsMap = null,
    existingGlobalOccupancy = new Map(),
  } = problemSpec;

  return {
    context,
    resolvedRequirements,
    gridConfig,
    hodAllocationsMap,
    existingGlobalOccupancy,
  };
}

module.exports = {
  countSessions,
  countRequiredPeriods,
  countHardViolations,
  measureDurationMs,
  normalizeSolverResult,
  buildValidatorFragment,
};