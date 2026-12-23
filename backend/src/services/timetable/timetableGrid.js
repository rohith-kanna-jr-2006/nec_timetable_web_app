/**
 * Standard Collegiate Timetable Grid Configuration and Utilities
 *
 * Defines authoritative days, periods, morning/afternoon sessions,
 * break boundaries, and block validation rules.
 *
 * NEC 7-period grid: P1-P7 (Lunch between P4 and P5)
 * LAB blocks MAY span P4-P7 (lunch crossing is allowed for LABs per NEC rules)
 */

const DEFAULT_DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
const DEFAULT_PERIODS = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'];

const MORNING_PERIODS = ['P1', 'P2', 'P3', 'P4'];
const AFTERNOON_PERIODS = ['P5', 'P6', 'P7'];

// Break definitions: lunch interval is between P4 and P5
// NOTE: crossesBreak() is used for THEORY validation only.
// LAB blocks are ALLOWED to span P4-P7 (lunch crossing permitted per NEC scheduling rules).
const MAJOR_BREAKS = [
  { afterPeriod: 'P4', name: 'Lunch Interval', morningBound: 'P4', afternoonBound: 'P5' },
];

/**
 * Returns period index in list of periods
 */
function getPeriodIndex(period, periods = DEFAULT_PERIODS) {
  return periods.indexOf(period);
}

/**
 * Checks if a set of periods is completely within the morning session
 */
function isMorningBlock(periods) {
  return periods.every((p) => MORNING_PERIODS.includes(p));
}

/**
 * Checks if a set of periods is completely within the afternoon session
 * (Generic theory/session definition: P5, P6, P7 only)
 */
function isAfternoonBlock(periods) {
  return periods.every((p) => AFTERNOON_PERIODS.includes(p));
}

/**
 * Checks if a LAB block should be classified as an AFTERNOON LAB for scheduling heuristics.
 *
 * NEC LAB Semantics:
 * - A LAB block is "afternoon" if it contains ANY afternoon period (P5, P6, P7)
 * - This includes: P5-P7, P4-P7, P4-P6, P3-P6, P2-P5 (if duration permits)
 * - A LAB block is "morning" ONLY if it is entirely within P1-P4
 *
 * This is distinct from isAfternoonBlock() which requires ALL periods to be afternoon.
 * For LAB scheduling (multi-lab rule, fallback preference), any block touching afternoon
 * counts as an afternoon lab.
 */
function isAfternoonLabBlock(periods) {
  // Morning-only LAB: entirely within P1-P4
  if (periods.every((p) => MORNING_PERIODS.includes(p))) {
    return false;
  }
  // Any block containing P5, P6, or P7 is an afternoon LAB
  return periods.some((p) => AFTERNOON_PERIODS.includes(p));
}

/**
 * Checks whether a consecutive span of periods crosses a break (e.g., lunch break)
 */
function crossesBreak(periods) {
  // If block contains both a morning period and an afternoon period, it crosses the lunch break
  const hasMorning = periods.some((p) => MORNING_PERIODS.includes(p));
  const hasAfternoon = periods.some((p) => AFTERNOON_PERIODS.includes(p));
  return hasMorning && hasAfternoon;
}

/**
 * Checks if periods are strictly consecutive
 */
function arePeriodsConsecutive(periods, allPeriods = DEFAULT_PERIODS) {
  if (!periods || periods.length <= 1) return true;
  for (let i = 0; i < periods.length - 1; i++) {
    const idxCurrent = allPeriods.indexOf(periods[i]);
    const idxNext = allPeriods.indexOf(periods[i + 1]);
    if (idxCurrent === -1 || idxNext === -1 || idxNext !== idxCurrent + 1) {
      return false;
    }
  }
  return true;
}

/**
 * Generates all valid continuous lab blocks of length `blockSize` for a given day.
 *
 * NEC Rule: LAB blocks MAY span P4-P7 (lunch crossing is permitted for laboratories).
 * This function does NOT filter out blocks that cross the lunch break.
 * The crossesBreak() check is intentionally omitted for LAB block generation.
 */
function getValidLabBlocksForDay(day, blockSize, allPeriods = DEFAULT_PERIODS) {
  const blocks = [];
  const n = allPeriods.length;

  for (let i = 0; i <= n - blockSize; i++) {
    const candidatePeriods = allPeriods.slice(i, i + blockSize);

    // Hard check 1: consecutive
    if (!arePeriodsConsecutive(candidatePeriods, allPeriods)) continue;

    // Determine session for scheduling heuristics (not a hard constraint)
    // For LAB blocks spanning P4-P7 (crossing lunch), mark as 'AFTERNOON' for heuristic purposes
    const isMorning = isMorningBlock(candidatePeriods);
    const isAfternoon = isAfternoonBlock(candidatePeriods);
    const crossesLunch = crossesBreak(candidatePeriods);

    let session;
    if (isMorning) session = 'MORNING';
    else if (isAfternoon) session = 'AFTERNOON';
    else if (crossesLunch) session = 'AFTERNOON'; // P4-P7 blocks treated as afternoon for heuristics
    else continue; // Should not happen with consecutive periods

    blocks.push({
      day,
      periods: candidatePeriods,
      session,
      duration: blockSize,
    });
  }

  return blocks;
}

module.exports = {
  DEFAULT_DAYS,
  DEFAULT_PERIODS,
  MORNING_PERIODS,
  AFTERNOON_PERIODS,
  MAJOR_BREAKS,
  getPeriodIndex,
  isMorningBlock,
  isAfternoonBlock,
  isAfternoonLabBlock,
  crossesBreak,
  arePeriodsConsecutive,
  getValidLabBlocksForDay,
};
