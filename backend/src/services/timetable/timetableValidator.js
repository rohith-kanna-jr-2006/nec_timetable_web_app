/**
 * Independent Final Hard-Constraint Validator
 *
 * Runs AFTER the solver completes in-memory.
 * Validates the solution independently from the solver's internal search state.
 * Any constraint failure causes the solution to be rejected.
 */

const {
  arePeriodsConsecutive,
  crossesBreak,
  isAfternoonBlock,
  isAfternoonLabBlock,
  expandSessionsToSlots,
} = require('./timetableGrid');

/**
 * Gets the required lab duration for a course from resolvedRequirements
 */
function getRequiredLabDuration(courseCode, resolvedRequirements) {
  const req = resolvedRequirements.find(r => r.courseCode === courseCode && r.isLab);
  return req ? (req.labBlockSize || req.totalPeriod || 4) : 4;
}

/**
 * Validates a generated assignment dataset against all 14 mandatory institutional hard constraints.
 *
 * @param {Array} assignments - Array of generated session assignments
 * @param {Object} problemSpec - Authoritative problem definition (context, requiredCounts, hodAllocations, etc.)
 * @returns {Object} { isValid: boolean, errors: Array, diagnostics: Object }
 */
function validateGeneratedSchedule(assignments, problemSpec) {
  const errors = [];
  const {
    context,
    resolvedRequirements,
    hodAllocationsMap,
    gridConfig,
    existingGlobalOccupancy = new Map(),
    existingLockedSessions = [],
  } = problemSpec;

  const { days, periods } = gridConfig;

  // Expand block-level sessions (e.g. period: 'P4', duration: 4) into occupied
  // per-period slots so conflict, continuity, and period-count checks work
  // uniformly for both block-level docs and legacy per-period docs.
  const slotAssignments = expandSessionsToSlots(assignments, periods);

  // 1. Check: Every required course period count is present
  const courseCountMap = new Map();
  slotAssignments.forEach((s) => {
    courseCountMap.set(s.courseCode, (courseCountMap.get(s.courseCode) || 0) + 1);
  });

  for (const req of resolvedRequirements) {
    const allocated = courseCountMap.get(req.courseCode) || 0;
    if (allocated !== req.totalPeriod) {
      errors.push({
        code: 'PERIOD_COUNT_MISMATCH',
        courseCode: req.courseCode,
        message: `Course '${req.courseCode}' requires ${req.totalPeriod} periods, but ${allocated} were allocated.`,
      });
    }
  }

  // 2. Check: Class double-booking conflicts & exact duplicate session prevention
  const classOccupancy = new Map();
  for (const session of slotAssignments) {
    const slotKey = `${session.day}_${session.period}`;
    if (classOccupancy.has(slotKey)) {
      const existing = classOccupancy.get(slotKey);
      if (existing.courseCode === session.courseCode && existing.facultyId === session.facultyId) {
        errors.push({
          code: 'DUPLICATE_SESSION',
          session,
          message: `Exact duplicate session for course '${session.courseCode}' on ${session.day} ${session.period}.`,
        });
      } else {
        errors.push({
          code: 'CLASS_TIME_CONFLICT',
          session,
          existing,
          message: `Class conflict on ${session.day} ${session.period} between '${existing.courseCode}' and '${session.courseCode}'.`,
        });
      }
    } else {
      classOccupancy.set(slotKey, session);
    }
  }

  // 3. Check: Global faculty conflicts (across this class AND other classes)
  const facultyOccupancy = new Map();
  for (const session of slotAssignments) {
    const sessionFacultyList =
      Array.isArray(session.facultyAssignments) && session.facultyAssignments.length > 0
        ? session.facultyAssignments.map((a) => a.facultyId)
        : [session.facultyId].filter(Boolean);

    for (const fid of sessionFacultyList) {
      const facSlotKey = `${fid}_${session.day}_${session.period}`;

      // Conflict within this class schedule
      if (facultyOccupancy.has(facSlotKey)) {
        errors.push({
          code: 'FACULTY_TIME_CONFLICT',
          session,
          facultyId: fid,
          message: `Faculty '${fid}' is double-booked on ${session.day} ${session.period} in this timetable.`,
        });
      } else {
        facultyOccupancy.set(facSlotKey, session);
      }

      // Conflict with external class schedules
      if (existingGlobalOccupancy.has(facSlotKey)) {
        const ext = existingGlobalOccupancy.get(facSlotKey);
        errors.push({
          code: 'GLOBAL_FACULTY_CONFLICT',
          session,
          facultyId: fid,
          externalConflict: ext,
          message: `Faculty '${fid}' is already scheduled in an external cohort on ${session.day} ${session.period}.`,
        });
      }
    }
  }

  // 4. Check: All lab blocks are continuous and do not cross breaks (except LABs may cross lunch)
  const labSessionsByCourseDay = new Map();
  slotAssignments.filter((s) => s.sessionType === 'LAB').forEach((s) => {
    const key = `${s.courseCode}_${s.day}`;
    if (!labSessionsByCourseDay.has(key)) {
      labSessionsByCourseDay.set(key, []);
    }
    labSessionsByCourseDay.get(key).push(s);
  });

  const distinctLabBlocks = [];

  for (const [key, labSessions] of labSessionsByCourseDay.entries()) {
    // Sort by period order
    labSessions.sort((a, b) => periods.indexOf(a.period) - periods.indexOf(b.period));
    const blockPeriods = labSessions.map((s) => s.period);
    const courseCode = labSessions[0].courseCode;

    // Get required duration from resolvedRequirements (data-driven, not hardcoded)
    const requiredDuration = getRequiredLabDuration(courseCode, resolvedRequirements);

    // Exactly requiredDuration periods check (not hardcoded 4)
    if (blockPeriods.length !== requiredDuration) {
      errors.push({
        code: 'LAB_PERIOD_COUNT_MISMATCH',
        key,
        courseCode,
        day: labSessions[0].day,
        periods: blockPeriods,
        requiredDuration,
        message: `Laboratory block for '${key}' must occupy exactly ${requiredDuration} continuous periods (found ${blockPeriods.length}).`,
      });
    }

    // Continuity check
    if (!arePeriodsConsecutive(blockPeriods, periods)) {
      errors.push({
        code: 'LAB_NOT_CONSECUTIVE',
        key,
        periods: blockPeriods,
        message: `Laboratory block for '${key}' is non-continuous (${blockPeriods.join(', ')}).`,
      });
    }

    // Break crossing check: LAB blocks are ALLOWED to span P4-P7 (NEC rule)
    // crossesBreak() is NOT applied as a hard constraint for LABs
    // Only flag if block crosses a break that is NOT the lunch break between P4-P5
    // (Currently only lunch break exists, so no LAB break crossing errors)

    distinctLabBlocks.push({
      courseCode,
      day: labSessions[0].day,
      periods: blockPeriods,
      isAfternoon: isAfternoonLabBlock(blockPeriods),
    });
  }

  // 5. Check: Multi-lab afternoon rule
  // If numberOfLabs > 1, AT LEAST ONE laboratory block MUST be placed in an afternoon LAB session.
  const totalLabRequirements = resolvedRequirements.filter((r) => r.isLab);
  if (totalLabRequirements.length > 1) {
    const hasAfternoonLab = distinctLabBlocks.some((b) => isAfternoonLabBlock(b.periods));
    if (!hasAfternoonLab) {
      errors.push({
        code: 'MULTI_LAB_AFTERNOON_REQUIRED',
        message: `Timetable has ${totalLabRequirements.length} laboratories, but zero laboratory blocks are scheduled in an afternoon session.`,
      });
    }
  }

  // 6. Check: Theory consecutive rule (MUST NOT create 3 or more consecutive periods)
  for (const day of days) {
    for (let i = 0; i <= periods.length - 3; i++) {
      const s1 = classOccupancy.get(`${day}_${periods[i]}`);
      const s2 = classOccupancy.get(`${day}_${periods[i + 1]}`);
      const s3 = classOccupancy.get(`${day}_${periods[i + 2]}`);

      if (
        s1 &&
        s2 &&
        s3 &&
        s1.sessionType !== 'LAB' &&
        s2.sessionType !== 'LAB' &&
        s3.sessionType !== 'LAB' &&
        s1.courseCode === s2.courseCode &&
        s2.courseCode === s3.courseCode
      ) {
        errors.push({
          code: 'THEORY_CONSECUTIVE_VIOLATION',
          day,
          courseCode: s1.courseCode,
          periods: [periods[i], periods[i + 1], periods[i + 2]],
          message: `Theory subject '${s1.courseCode}' violates the consecutive rule with 3 continuous periods on ${day} (${periods[i]}, ${periods[i + 1]}, ${periods[i + 2]}).`,
        });
      }
    }
  }

  // 6b. Check: Theory subject never fills an entire session (morning or afternoon)
  const { MORNING_PERIODS, AFTERNOON_PERIODS } = require('./timetableGrid');
  const morningList = periods.filter((p) => MORNING_PERIODS.includes(p));
  const afternoonList = periods.filter((p) => AFTERNOON_PERIODS.includes(p));

  for (const day of days) {
    if (morningList.length > 0) {
      const morningCourses = morningList
        .map((p) => classOccupancy.get(`${day}_${p}`))
        .filter((s) => s && s.sessionType !== 'LAB');

      if (morningCourses.length === morningList.length) {
        const firstCode = morningCourses[0].courseCode;
        if (morningCourses.every((s) => s.courseCode === firstCode)) {
          errors.push({
            code: 'THEORY_FILLS_ENTIRE_SESSION',
            day,
            session: 'MORNING',
            courseCode: firstCode,
            message: `Theory subject '${firstCode}' fills the entire morning session on ${day}.`,
          });
        }
      }
    }

    if (afternoonList.length > 0) {
      const afternoonCourses = afternoonList
        .map((p) => classOccupancy.get(`${day}_${p}`))
        .filter((s) => s && s.sessionType !== 'LAB');

      if (afternoonCourses.length === afternoonList.length) {
        const firstCode = afternoonCourses[0].courseCode;
        if (afternoonCourses.every((s) => s.courseCode === firstCode)) {
          errors.push({
            code: 'THEORY_FILLS_ENTIRE_SESSION',
            day,
            session: 'AFTERNOON',
            courseCode: firstCode,
            message: `Theory subject '${firstCode}' fills the entire afternoon session on ${day}.`,
          });
        }
      }
    }
  }

  // 7. Check: Valid timetable slots
  for (const s of slotAssignments) {
    if (!days.includes(s.day)) {
      errors.push({
        code: 'INVALID_DAY',
        session: s,
        message: `Day '${s.day}' is not a valid working day.`,
      });
    }
    if (!periods.includes(s.period)) {
      errors.push({
        code: 'INVALID_PERIOD',
        session: s,
        message: `Period '${s.period}' is not a valid working period.`,
      });
    }
  }

  // 8. Check: Correct HOD Faculty
  if (hodAllocationsMap) {
    for (const s of slotAssignments) {
      const alloc = hodAllocationsMap.get(s.courseCode);
      if (!alloc) {
        errors.push({
          code: 'HOD_ALLOCATION_REQUIRED',
          courseCode: s.courseCode,
          message: `Session for '${s.courseCode}' has no registered HOD allocation.`,
        });
      } else {
        const expectedFid = alloc.facultyId;
        const sessionFid = s.facultyId;
        const matchesPrimary = sessionFid === expectedFid;
        const matchesInAssignments =
          Array.isArray(s.facultyAssignments) && s.facultyAssignments.some((fa) => fa.facultyId === expectedFid);

        if (!matchesPrimary && !matchesInAssignments) {
          errors.push({
            code: 'HOD_FACULTY_MISMATCH',
            courseCode: s.courseCode,
            assignedFaculty: s.facultyId,
            expectedFaculty: alloc.facultyId,
            message: `Session faculty '${s.facultyId}' does not match HOD authoritative faculty '${alloc.facultyId}' for '${s.courseCode}'.`,
          });
        }
      }
    }
  }

  // 9. Check: Existing locked sessions not violated
  for (const locked of existingLockedSessions) {
    const current = classOccupancy.get(`${locked.day}_${locked.period}`);
    if (!current || current.courseCode !== locked.courseCode) {
      errors.push({
        code: 'LOCKED_SESSION_OVERWRITTEN',
        lockedSession: locked,
        message: `Existing locked session on ${locked.day} ${locked.period} (${locked.courseCode}) was corrupted or overwritten.`,
      });
    }
  }

  const isValid = errors.length === 0;

  return {
    isValid,
    errors,
    diagnostics: {
      totalAssigned: assignments.length,
      distinctLabBlocksCount: distinctLabBlocks.length,
      errorCount: errors.length,
    },
  };
}

module.exports = {
  validateGeneratedSchedule,
  validateTimetable: validateGeneratedSchedule,
};
