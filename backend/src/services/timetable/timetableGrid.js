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
const WEEKLY_PERIOD_CAPACITY = DEFAULT_DAYS.length * DEFAULT_PERIODS.length; // 35

const MORNING_PERIODS = ['P1', 'P2', 'P3', 'P4'];
const AFTERNOON_PERIODS = ['P5', 'P6', 'P7'];

/**
 * Parses a period token such as 'P1'..'P7' into its 1-based integer index.
 * Returns null when invalid.
 */
function parsePeriodNumber(period, allPeriods = DEFAULT_PERIODS) {
  if (typeof period !== 'string') return null;
  const normalized = period.trim().toUpperCase();
  const idx = allPeriods.indexOf(normalized);
  return idx === -1 ? null : idx + 1;
}

/**
 * Normalizes a period token to uppercase trimmed string (e.g. 'p4' -> 'P4').
 */
function normalizePeriod(period) {
  if (typeof period !== 'string') return '';
  return period.trim().toUpperCase();
}

/**
 * Returns true when duration is an integer between 1 and allPeriods.length (default 7).
 */
function isValidDuration(duration, allPeriods = DEFAULT_PERIODS) {
  return (
    typeof duration === 'number' &&
    Number.isInteger(duration) &&
    duration >= 1 &&
    duration <= allPeriods.length
  );
}

/**
 * Expands a starting period + duration into the exact list of occupied period labels.
 * Example: expandPeriodRange('P4', 4) -> ['P4', 'P5', 'P6', 'P7']
 * Returns null when period is invalid, duration is not an integer 1..7, or span exceeds P7.
 */
function expandPeriodRange(period, duration = 1, allPeriods = DEFAULT_PERIODS) {
  const startNum = parsePeriodNumber(period, allPeriods);
  const dur = duration === undefined || duration === null ? 1 : duration;
  if (startNum === null || !isValidDuration(dur, allPeriods)) {
    return null;
  }
  const endNum = startNum + dur - 1;
  if (endNum > allPeriods.length) {
    return null;
  }
  return allPeriods.slice(startNum - 1, endNum);
}

/**
 * Returns the ending period token for a starting period + duration.
 */
function getEndPeriod(period, duration = 1, allPeriods = DEFAULT_PERIODS) {
  const range = expandPeriodRange(period, duration, allPeriods);
  if (!range || range.length === 0) return normalizePeriod(period);
  return range[range.length - 1];
}

/**
 * Returns the overlapping period labels between two session spans (empty array if disjoint).
 */
function getOverlappingPeriods(periodA, durationA = 1, periodB, durationB = 1, allPeriods = DEFAULT_PERIODS) {
  const rangeA = expandPeriodRange(periodA, durationA, allPeriods);
  const rangeB = expandPeriodRange(periodB, durationB, allPeriods);
  if (!rangeA || !rangeB) {
    // Fallback to exact string equality if legacy/unparseable period exists
    const normA = normalizePeriod(periodA);
    const normB = normalizePeriod(periodB);
    return normA && normA === normB ? [normA] : [];
  }
  const setB = new Set(rangeB);
  return rangeA.filter((p) => setB.has(p));
}

/**
 * Returns true if two session spans overlap on at least one period.
 */
function periodsOverlap(periodA, durationA = 1, periodB, durationB = 1, allPeriods = DEFAULT_PERIODS) {
  return getOverlappingPeriods(periodA, durationA, periodB, durationB, allPeriods).length > 0;
}

/**
 * Expands block-level TimetableSession records (duration >= 1) into one
 * virtual entry per occupied period slot.
 *
 * Backward compatibility:
 *   Legacy fixtures sometimes supply N per-period rows for the same
 *   (courseCode, day, sessionType) that each repeat duration = N (for example,
 *   four separate LAB rows P4..P7 each with duration: 4). Those groups are
 *   already expanded and are passed through 1:1 instead of being double-expanded.
 */
function expandSessionsToSlots(sessions = [], allPeriods = DEFAULT_PERIODS) {
  const list = Array.isArray(sessions) ? sessions : [];

  // Count distinct periods per (courseCode, day, sessionType, duration) to spot legacy rows.
  const legacyGroupCounts = new Map();
  for (const s of list) {
    const dur = typeof s?.duration === 'number' && s.duration > 1 ? s.duration : 1;
    if (dur > 1) {
      const key = `${s.courseCode}_${s.day}_${s.sessionType || 'THEORY'}_${dur}`;
      if (!legacyGroupCounts.has(key)) legacyGroupCounts.set(key, new Set());
      legacyGroupCounts.get(key).add(normalizePeriod(s.period));
    }
  }

  const expanded = [];
  for (const s of list) {
    const dur = typeof s?.duration === 'number' && s.duration >= 1 ? s.duration : 1;
    if (dur > 1) {
      const key = `${s.courseCode}_${s.day}_${s.sessionType || 'THEORY'}_${dur}`;
      const distinctPeriods = legacyGroupCounts.get(key);
      if (distinctPeriods && distinctPeriods.size > 1) {
        // Legacy per-period rows that already carry full block duration on each row
        expanded.push({ ...s, duration: 1 });
        continue;
      }
    }

    const range = expandPeriodRange(s.period, dur, allPeriods);
    if (!range) {
      expanded.push(s);
      continue;
    }
    for (const p of range) {
      expanded.push({
        ...s,
        startPeriod: range[0],
        endPeriod: range[range.length - 1],
        period: p,
        duration: 1,
      });
    }
  }
  return expanded;
}

/**
 * Sums authoritative period duration across session documents.
 */
function sumSessionDurations(sessions = []) {
  return (sessions || []).reduce((sum, s) => {
    const dur = typeof s?.duration === 'number' && Number.isFinite(s.duration) && s.duration > 0
      ? s.duration
      : 1;
    return sum + dur;
  }, 0);
}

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
  WEEKLY_PERIOD_CAPACITY,
  MORNING_PERIODS,
  AFTERNOON_PERIODS,
  MAJOR_BREAKS,
  parsePeriodNumber,
  normalizePeriod,
  isValidDuration,
  expandPeriodRange,
  getEndPeriod,
  getOverlappingPeriods,
  periodsOverlap,
  expandSessionsToSlots,
  sumSessionDurations,
  getPeriodIndex,
  isMorningBlock,
  isAfternoonBlock,
  isAfternoonLabBlock,
  crossesBreak,
  arePeriodsConsecutive,
  getValidLabBlocksForDay,
};
