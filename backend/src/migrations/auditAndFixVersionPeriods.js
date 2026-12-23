/**
 * Audit & Non-Destructive Migration: TimetableVersion totalScheduledPeriods
 *
 * Inspects every TimetableVersion and its persisted TimetableSession records to detect:
 *   1. Versions where totalScheduledPeriods !== SUM(session.duration)
 *   2. Versions whose SUM(session.duration) exceeds WEEKLY_PERIOD_CAPACITY (35)
 *   3. Overlapping class sessions within the same version/context/day
 *   4. Legacy multi-doc LAB sessions where per-period docs carry full block duration
 *
 * Safety:
 *   - Defaults to read-only dry-run audit.
 *   - Never deletes TimetableSession or TimetableVersion documents.
 *   - When invoked with --apply, only updates TimetableVersion.totalScheduledPeriods
 *     to the authoritative SUM(session.duration) (never modifies sessions).
 *
 * Usage:
 *   node src/migrations/auditAndFixVersionPeriods.js           (read-only audit)
 *   node src/migrations/auditAndFixVersionPeriods.js --apply   (sync counters only)
 */

require('dotenv').config();
const mongoose = require('mongoose');
const TimetableVersion = require('../models/TimetableVersion');
const TimetableSession = require('../models/TimetableSession');
const { connectDB, disconnectDB } = require('../config/db');
const {
  WEEKLY_PERIOD_CAPACITY,
  sumSessionDurations,
  getOverlappingPeriods,
} = require('../services/timetable/timetableGrid');

async function auditAndFixVersionPeriods(options = {}) {
  const apply = Boolean(options.apply);
  const closeConnection = options.closeConnection !== false;

  if (mongoose.connection.readyState !== 1) {
    await connectDB();
  }

  const versions = await TimetableVersion.find({}).sort({ createdAt: 1 }).lean();
  const report = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    totalVersions: versions.length,
    mismatchedCounters: [],
    overCapacityVersions: [],
    overlappingVersions: [],
    legacyMultiDocLabs: [],
    updatedCount: 0,
  };

  for (const v of versions) {
    const filter = { timetableVersionId: v._id };
    if (v.academicContextId) {
      filter.academicContextId = v.academicContextId;
    }
    const sessions = await TimetableSession.find(filter).lean();
    const sumDuration = sumSessionDurations(sessions);
    const storedTotal = typeof v.totalScheduledPeriods === 'number' ? v.totalScheduledPeriods : 0;

    if (storedTotal !== sumDuration) {
      report.mismatchedCounters.push({
        versionId: String(v._id),
        academicContextId: v.academicContextId ? String(v.academicContextId) : null,
        status: v.status,
        storedTotal,
        computedSumDuration: sumDuration,
        sessionCount: sessions.length,
      });

      if (apply) {
        await TimetableVersion.findByIdAndUpdate(v._id, {
          $set: { totalScheduledPeriods: Math.max(0, sumDuration) },
        });
        report.updatedCount += 1;
      }
    }

    if (sumDuration > WEEKLY_PERIOD_CAPACITY) {
      report.overCapacityVersions.push({
        versionId: String(v._id),
        status: v.status,
        scheduledPeriodSlots: sumDuration,
        capacity: WEEKLY_PERIOD_CAPACITY,
        sessionCount: sessions.length,
      });
    }

    // Detect legacy multi-doc LAB rows carrying duration > 1 on multiple docs for the same course/day
    const labsByCourseDay = new Map();
    for (const s of sessions) {
      if (s.sessionType === 'LAB' && (s.duration || 1) > 1) {
        const key = `${s.courseCode}_${s.day}`;
        if (!labsByCourseDay.has(key)) labsByCourseDay.set(key, []);
        labsByCourseDay.get(key).push(s);
      }
    }
    for (const [key, list] of labsByCourseDay.entries()) {
      if (list.length > 1) {
        report.legacyMultiDocLabs.push({
          versionId: String(v._id),
          key,
          docCount: list.length,
          periods: list.map((x) => `${x.period}(dur:${x.duration})`),
        });
      }
    }

    // Detect overlapping class sessions on the same day
    const byDay = new Map();
    for (const s of sessions) {
      if (!byDay.has(s.day)) byDay.set(s.day, []);
      byDay.get(s.day).push(s);
    }
    const overlaps = [];
    for (const [day, list] of byDay.entries()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const ov = getOverlappingPeriods(
            list[i].period,
            list[i].duration || 1,
            list[j].period,
            list[j].duration || 1
          );
          if (ov.length > 0) {
            overlaps.push({
              day,
              periods: ov,
              a: `${list[i].courseCode}@${list[i].period}(dur:${list[i].duration || 1})`,
              b: `${list[j].courseCode}@${list[j].period}(dur:${list[j].duration || 1})`,
            });
          }
        }
      }
    }
    if (overlaps.length > 0) {
      report.overlappingVersions.push({
        versionId: String(v._id),
        status: v.status,
        overlaps,
      });
    }
  }

  console.log(JSON.stringify(report, null, 2));

  if (closeConnection) {
    await disconnectDB();
  }
  return report;
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  auditAndFixVersionPeriods({ apply, closeConnection: true }).catch((err) => {
    console.error('[Migration:audit-version-periods] Failed:', err.message);
    process.exit(1);
  });
}

module.exports = { auditAndFixVersionPeriods };

