/**
 * Benchmark Dataset Loader — Loads one real NEC AcademicContext using
 * existing repository services/models. No fake data, no inventories.
 *
 * Purpose: Provide a real problemSpec for the CSP benchmark runner.
 * Never modifies database records. Pure read-only.
 */

const AcademicContext = require('../../../models/AcademicContext');
const Course = require('../../../models/Course');
const Faculty = require('../../../models/Faculty');
const HODFacultyAllocation = require('../../../models/HODFacultyAllocation');
const { resolveSemesterForContext } = require('../semesterResolver');
const { R22_ELECTIVE_SLOT_MAP } = require('../../../data/r22CurriculumMaster');

// Phase 4: design-context builder uses ../constraintBuilder
const { buildSchedulingContextFromDesign } = require('../constraintBuilder');

/**
 * Finds the first active III Year Section A AcademicContext,
 * or returns detailed info about what's available.
 *
 * @param {Object} [opts] - Optional filters
 * @param {string} [opts.year='III Year'] - Target year
 * @param {string} [opts.section='A'] - Target section
 * @returns {Object} { success, context, error, available }
 */
async function findTargetContext({ year = 'III Year', section = 'A' } = {}) {
  try {
    const context = await AcademicContext.findOne({
      year,
      section,
      status: 'ACTIVE',
    });

    if (context) {
      const expectedSemester = resolveSemesterForContext(context);
      return {
        success: true,
        context,
        semester: expectedSemester,
        message: `Found active ${year} Section ${context.section} context`,
      };
    }

    // List available contexts for the requested year
    const available = await AcademicContext.find({
      year,
      status: 'ACTIVE',
    }).select('year semester department section _id');

    return {
      success: false,
      context: null,
      error: `No active ${year} Section ${section} context found`,
      available,
    };
  } catch (err) {
    return {
      success: false,
      context: null,
      error: err.message,
    };
  }
}

/**
 * Checks whether HOD faculty allocations exist for a given context.
 * The CSP solver requires HOD allocations as authoritative input.
 *
 * @param {Object} context - AcademicContext document
 * @returns {Object} { hasAllocations, allocationCount, message }
 */
async function checkHODAllocations(context) {
  try {
    const count = await HODFacultyAllocation.countDocuments({
      academicContextId: context._id,
      status: { $ne: 'REJECTED' },
    });

    if (count > 0) {
      return {
        hasAllocations: true,
        allocationCount: count,
        message: `Found ${count} non-rejected HOD allocations`,
      };
    }

    // List the courses that have allocations
    const withAlloc = await HODFacultyAllocation.distinct('courseCode', {
      academicContextId: context._id,
      status: { $ne: 'REJECTED' },
    });

    return {
      hasAllocations: false,
      allocationCount: count,
      message: `No non-rejected HOD allocations. Courses with allocations: ${withAlloc.length ? withAlloc.slice(0, 5).join(', ') : 'none'}`,
    };
  } catch (err) {
    return {
      hasAllocations: false,
      error: err.message,
    };
  }
}

/**
 * Builds the real problemSpec using the EXISTING production pipeline:
 * buildSchedulingContextFromDesign(input) — the EXACT function used by
 * the production solveFromDesignContext() path.
 *
 * This is a READ-ONLY call — does NOT persist anything to database.
 *
 * @param {Object} context - AcademicContext document
 * @returns {Object} { success, problemSpec, error }
 */
async function buildProblemSpecFromRealContext(context) {
  try {
    // Call the EXACT same production function that solveFromDesignContext uses
    // but pass ONLY the fields needed for problemSpec construction
    // (no user object, no persistence logic)
    const problemSpec = await buildSchedulingContextFromDesign({
      academicContextId: context._id,
      // generationSeed will be passed to solver options later, not needed here
    });

    // Validate the returned problemSpec has all required fields for CSP
    if (!problemSpec) {
      return {
        success: false,
        error: 'buildSchedulingContextFromDesign returned null/undefined',
      };
    }

    // Validate critical fields exist (precondition check for CSP)
    if (!problemSpec.resolvedRequirements || problemSpec.resolvedRequirements.length === 0) {
      return {
        success: false,
        error: 'INVALID_PROBLEMSPEC: resolvedRequirements is empty',
      };
    }

    if (!problemSpec.allVariables || problemSpec.allVariables.length === 0) {
      return {
        success: false,
        error: 'INVALID_PROBLEMSPEC: allVariables is empty',
      };
    }

    if (!problemSpec.gridConfig || !problemSpec.gridConfig.days || !problemSpec.gridConfig.periods) {
      return {
        success: false,
        error: 'INVALID_PROBLEMSPEC: gridConfig missing days/periods',
      };
    }

    if (!problemSpec.resolvedRequirements.length) {
      return {
        success: false,
        error: 'INVALID_PROBLEMSPEC: resolvedRequirements is empty',
      };
    }

    return {
      success: true,
      problemSpec,
      message: `ProblemSpec built successfully for ${context.year} Section ${context.section}`,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || String(err),
    };
  }
}

module.exports = {
  findTargetContext,
  checkHODAllocations,
  buildProblemSpecFromRealContext,
};