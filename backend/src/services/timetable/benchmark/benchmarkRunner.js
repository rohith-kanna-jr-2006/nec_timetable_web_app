/**
 * Benchmark Runner — Executes algorithm adapters and validates results
 *
 * Accepts an algorithm adapter, runs it against a problemSpec,
 * validates with the existing independent validator,
 * and calculates soft scores using the existing scorer.
 * Never persists to MongoDB; operates entirely in-memory.
 */

const { validateGeneratedSchedule } = require('../timetableValidator');
const { scoreCandidate } = require('../candidateScorer');
const SeededRandom = require('../seededRandom');

/**
 * Runs a single benchmark round for a given algorithm adapter.
 *
 * @param {Object} adapter - Algorithm adapter with {name, solve} methods
 * @param {Object} problemSpec - The scheduling problem specification
 * @param {Object} [options] - Benchmark options (seed, etc.)
 * @returns {Object} Normalized benchmark result
 */
async function runBenchmark(adapter, problemSpec, options = {}) {
  const startTime = Date.now();

  // 1. Run the algorithm solver
  const solverResult = await adapter.solve(problemSpec, options);
  const durationMs = Date.now() - startTime;

  // 2. Validate with the EXISTING independent validator
  // Build the problemSpec fragment needed for validation
  const {
    context,
    resolvedRequirements = [],
    gridConfig = {},
    hodAllocationsMap = null,
    existingGlobalOccupancy = new Map(),
  } = problemSpec;

  const validation = validateGeneratedSchedule(solverResult.sessions, {
    context,
    resolvedRequirements,
    gridConfig,
    hodAllocationsMap,
    existingGlobalOccupancy,
  });

  // 3. Calculate soft constraint score using existing scorer properly
  let softConstraintScore = null;
  let scoringDiagnostics = {
    sessionsScored: 0,
    totalScore: 0,
    averageScore: 0,
  };
  let nodesExplored = solverResult.metrics?.nodesExplored ?? 0;
  let backtracks = solverResult.metrics?.backtracks ?? 0;
  let forwardCheckFailures = solverResult.metrics?.forwardCheckFailures ?? 0;

  // Calculate soft constraint score using existing scorer with proper infrastructure
  if (solverResult.sessions && solverResult.sessions.length > 0) {
    try {
      const periods = gridConfig.periods || ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'];
      const MORNING_PERIODS = ['P1', 'P2', 'P3', 'P4'];
      const AFTERNOON_PERIODS = ['P5', 'P6', 'P7', 'P8'];

      // Build classOccupancy map from sessions
      const classOccupancy = new Map();
      const globalFacultyOccupancy = new Map();

      for (const s of solverResult.sessions) {
        const slotKey = `${s.day}_${s.period}`;
        classOccupancy.set(slotKey, {
          courseCode: s.courseCode,
          facultyId: s.facultyId,
          sessionType: s.sessionType,
        });

        // Global faculty occupancy
        const fids = [s.facultyId, ...(s.facultyAssignments || [])].filter(Boolean);
        for (const fid of fids) {
          const facKey = `${fid}_${s.day}_${s.period}`;
          globalFacultyOccupancy.set(facKey, {
            courseCode: s.courseCode,
            sessionType: s.sessionType,
          });
        }
      }

      // Create seeded RNG for deterministic jitter (using production API)
      const rng = new SeededRandom(options?.generationSeed || 834291);

      // Build state object matching what scoreCandidate expects
      const state = {
        classOccupancy,
        globalFacultyOccupancy,
        scheduledLabs: solverResult.sessions
          .filter(s => s.sessionType === 'LAB')
          .map(s => ({ courseCode: s.courseCode, day: s.day, periods: [s.period], session: MORNING_PERIODS.includes(s.period) ? 'MORNING' : 'AFTERNOON' })),
        remainingVariables: [], // No remaining variables in final solution
      };

      // Context for scorer
      const context = {
        gridConfig: { periods: gridConfig.periods || periods },
        totalLabsCount: solverResult.sessions.filter(s => s.sessionType === 'LAB').length,
        rng,
      };

      let totalScore = 0;
      let validScores = 0;

      // For each session in the solution, calculate its soft score
      for (const s of solverResult.sessions) {
        // Build variable object matching what scoreCandidate expects
        const variable = {
          id: `${s.courseCode}-${s.day}-${s.period}`,
          courseCode: s.courseCode,
          facultyId: s.facultyId,
          isLab: s.sessionType === 'LAB',
          sessionType: s.sessionType,
        };

        // Build candidate object matching what scoreCandidate expects
        const candidate = {
          day: s.day,
          period: s.period,
          periods: [s.period],
          session: MORNING_PERIODS.includes(s.period) ? 'MORNING' : 'AFTERNOON',
          duration: s.duration || 1,
          isLab: s.sessionType === 'LAB',
          variableId: `${s.courseCode}-${s.day}-${s.period}`,
          courseCode: s.courseCode,
          courseName: s.courseName || s.courseCode,
          facultyId: s.facultyId,
          facultyName: s.facultyName || '',
          facultyAssignments: s.facultyAssignments || [],
          room: s.room || (s.sessionType === 'LAB' ? 'Systems Lab' : 'LH-101'),
        };

        const score = scoreCandidate(candidate, variable, state, context);
        totalScore += score;
        validScores++;
      }

      softConstraintScore = validScores > 0 ? totalScore / validScores : 0;

      scoringDiagnostics = {
        sessionsScored: validScores,
        totalScore: totalScore,
        averageScore: validScores > 0 ? totalScore / validScores : 0,
        totalLabsCount: solverResult.sessions.filter(s => s.sessionType === 'LAB').length,
        gridPeriods: periods.length,
      };
    } catch (e) {
      console.warn('Soft score calculation failed:', e.message);
      softConstraintScore = null;
      scoringDiagnostics = {
        sessionsScored: 0,
        error: e.message,
      };
    }
  }

  // 4. Count hard constraint violations from validator
  const hardConstraintViolations = validation.errors.length;

  // 5. Determine validity
  const valid = hardConstraintViolations === 0;

  // 6. Extract required periods from the problem specification
  const requiredPeriods = resolvedRequirements.reduce(
    (sum, req) => sum + (req.totalPeriod || 0),
    0
  );

  // 7. Extract sessionsCreated
  const sessionsCreated = solverResult.sessions ? solverResult.sessions.length : 0;

  return {
    algorithmName: adapter.name,
    success: solverResult.success && validation.isValid,
    sessionsCreated,
    requiredPeriods,
    hardConstraintViolations,
    softConstraintScore,
    scoringDiagnostics,
    durationMs,
    nodesExplored,
    backtracks,
    forwardCheckFailures,
    generationSeed: solverResult.generationSeed,
    valid,
    validationErrors: validation.errors.map((e) => e.code),
  };
}

module.exports = {
  runBenchmark,
};