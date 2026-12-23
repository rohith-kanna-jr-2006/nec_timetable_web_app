/**
 * Isolated Test Suite for Backend Handoff Tasks 1–5
 *
 * Covers:
 *   - Task 1: BME Department Normalization (shared canonical helper)
 *   - Task 2: Activity Pseudo-Courses seeding (TUTORIAL, SD, NPTEL, PBL, HAP)
 *   - Task 3: Period range validation, block-level sessions, & LAB overlap prevention
 *   - Task 4: 35-period weekly capacity endpoint & CAPACITY_EXCEEDED enforcement
 *   - Task 5: Duration-aware version period counters & non-negative safety
 *
 * Isolation:
 *   Uses dedicated BH5 namespace (department 'BH5T', academic year 2094-95)
 *   and cleans up only its own records in finally(). Never wipes shared data.
 */

require('dotenv').config();
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const http = require('http');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const { generateToken } = require('../src/utils/generateToken');
const { normalizeDepartment: canonicalNorm } = require('../src/utils/departmentNormalizer');
const { normalizeDepartment: policyNorm } = require('../src/services/allocationPolicyService');
const { normalizeDepartment: eligNorm } = require('../src/services/facultyEligibilityService');
const {
  expandPeriodRange,
  periodsOverlap,
  sumSessionDurations,
  WEEKLY_PERIOD_CAPACITY,
} = require('../src/services/timetable/timetableGrid');
const { buildReviewSummary } = require('../src/services/timetableReviewService');
const { solveTimetable } = require('../src/services/timetable/timetableSolver');
const { seedCourses, ACTIVITY_PSEUDO_COURSES } = require('../src/seeds/seedCourses');
const Course = require('../src/models/Course');
const Faculty = require('../src/models/Faculty');
const User = require('../src/models/User');
const AcademicContext = require('../src/models/AcademicContext');
const HODFacultyAllocation = require('../src/models/HODFacultyAllocation');
const TimetableVersion = require('../src/models/TimetableVersion');
const TimetableSession = require('../src/models/TimetableSession');

const NS = 'BH5';
const DEPT = 'BH5T';
const YEAR_FROM = 2094;
const YEAR_TO = 2095;

let passCount = 0;
let failCount = 0;

function assert(condition, message) {
  if (condition) {
    passCount++;
    console.log(`  PASS: ${message}`);
  } else {
    failCount++;
    console.error(`  FAIL: ${message}`);
  }
}

function makeRequest(serverApp, { method = 'GET', path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(serverApp);
    server.listen(0, () => {
      const { port } = server.address();
      const payload = body !== null ? JSON.stringify(body) : null;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...headers,
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            server.close();
            let parsed = null;
            try {
              parsed = JSON.parse(raw);
            } catch (_) {
              parsed = raw;
            }
            resolve({ statusCode: res.statusCode, body: parsed });
          });
        }
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

async function cleanupFixtures() {
  const ctxIds = (await AcademicContext.find({ department: DEPT }).select('_id').lean()).map((c) => c._id);
  const verIds = (
    await TimetableVersion.find({
      $or: [{ academicContextId: { $in: ctxIds } }, { department: DEPT }],
    })
      .select('_id')
      .lean()
  ).map((v) => v._id);

  if (verIds.length > 0 || ctxIds.length > 0) {
    await TimetableSession.deleteMany({
      $or: [{ timetableVersionId: { $in: verIds } }, { academicContextId: { $in: ctxIds } }],
    });
  }
  await TimetableVersion.deleteMany({
    $or: [{ _id: { $in: verIds } }, { department: DEPT }],
  });
  await HODFacultyAllocation.deleteMany({ academicContextId: { $in: ctxIds } });
  await AcademicContext.deleteMany({ department: DEPT });
  await Course.deleteMany({ courseCode: { $regex: `^${NS}-` } });
  await Faculty.deleteMany({ facultyId: { $regex: `^${NS}-` } });
  await User.deleteMany({ email: { $regex: `^${NS.toLowerCase()}_` } });
}

async function runTests() {
  console.log('===============================================================');
  console.log('BACKEND HANDOFF TASKS 1–5 TEST SUITE');
  console.log('===============================================================\n');

  // -------------------------------------------------------------------------
  // TASK 1: BME Department Normalization (pure unit tests)
  // -------------------------------------------------------------------------
  console.log('-- Task 1: BME Department Normalization -----------------');
  assert(policyNorm === canonicalNorm, 'allocationPolicyService shares canonical normalizeDepartment');
  assert(eligNorm === canonicalNorm, 'facultyEligibilityService shares canonical normalizeDepartment');

  const bmeInputs = [
    'BME',
    'bme',
    '  BME  ',
    'BIOMEDICAL',
    'Biomedical Engineering',
    'BIO-MEDICAL',
    'Department of Bio-Medical Engineering',
    'Bio Medical',
  ];
  for (const input of bmeInputs) {
    assert(canonicalNorm(input) === 'MATHEMATICS', `normalizeDepartment('${input}') === 'MATHEMATICS'`);
  }
  assert(canonicalNorm('CSE') === 'CSE', "normalizeDepartment('CSE') === 'CSE'");
  assert(canonicalNorm('Department of Computer Science and Engineering') === 'CSE', 'Full CSE normalizes to CSE');
  assert(canonicalNorm('Department of Mathematics') === 'MATHEMATICS', 'Full Mathematics normalizes to MATHEMATICS');
  assert(canonicalNorm('Department of English') === 'ENGLISH', 'Full English normalizes to ENGLISH');
  assert(canonicalNorm('Department of Information Technology') === 'IT', 'Full IT normalizes to IT');
  assert(canonicalNorm('ECE') === 'ECE', "normalizeDepartment('ECE') === 'ECE'");
  assert(canonicalNorm('Biotechnology') === 'BIOTECHNOLOGY', 'Unrelated word containing IT does not falsely match IT');
  assert(canonicalNorm('') === '', 'Empty string normalizes to empty string');

  // -------------------------------------------------------------------------
  // Period range pure unit tests
  // -------------------------------------------------------------------------
  console.log('\n-- Task 3 (Unit): Period Range Helpers ------------------');
  assert(WEEKLY_PERIOD_CAPACITY === 35, 'WEEKLY_PERIOD_CAPACITY is 35');
  assert(
    JSON.stringify(expandPeriodRange('P4', 4)) === JSON.stringify(['P4', 'P5', 'P6', 'P7']),
    "expandPeriodRange('P4', 4) === ['P4','P5','P6','P7']"
  );
  assert(expandPeriodRange('P5', 4) === null, "expandPeriodRange('P5', 4) returns null (exceeds P7)");
  assert(expandPeriodRange('P1', 0) === null, "expandPeriodRange('P1', 0) returns null");
  assert(expandPeriodRange('P1', 8) === null, "expandPeriodRange('P1', 8) returns null");
  assert(expandPeriodRange('P1', 1.5) === null, "expandPeriodRange('P1', 1.5) returns null");
  assert(expandPeriodRange('P8', 1) === null, "expandPeriodRange('P8', 1) returns null");
  assert(periodsOverlap('P4', 4, 'P5', 1) === true, 'P4(dur 4) overlaps P5(dur 1)');
  assert(periodsOverlap('P5', 1, 'P4', 4) === true, 'P5(dur 1) overlaps P4(dur 4)');
  assert(periodsOverlap('P4', 4, 'P3', 1) === false, 'P4(dur 4) does not overlap P3(dur 1)');
  assert(
    sumSessionDurations([{ duration: 4 }, { duration: 1 }, { duration: 2 }]) === 7,
    'sumSessionDurations sums durations correctly (7)'
  );
  const reviewSum = buildReviewSummary([
    { courseCode: 'C1', facultyId: 'F1', day: 'MON', period: 'P4', duration: 4 },
    { courseCode: 'C2', facultyId: 'F2', day: 'MON', period: 'P1', duration: 1 },
  ]);
  assert(reviewSum.sessionCount === 2, 'buildReviewSummary distinguishes sessionCount (2)');
  assert(reviewSum.scheduledPeriods === 5, 'buildReviewSummary computes scheduledPeriods (5)');
  assert(reviewSum.conflictCount === 0, 'buildReviewSummary reports 0 conflicts for disjoint blocks');
  const overlapSum = buildReviewSummary([
    { courseCode: 'C1', facultyId: 'F1', day: 'MON', period: 'P4', duration: 4 },
    { courseCode: 'C2', facultyId: 'F2', day: 'MON', period: 'P5', duration: 1 },
  ]);
  assert(overlapSum.conflictCount > 0, 'buildReviewSummary detects overlap between P4(dur 4) and P5(dur 1)');

  // -------------------------------------------------------------------------
  // Solver capacity & single-doc block representation (unit tests)
  // -------------------------------------------------------------------------
  console.log('\n-- Task 3/4 (Unit): Solver Block Output & 35-Cap --------');
  const mockSpec = {
    context: { _id: new mongoose.Types.ObjectId(), department: DEPT },
    version: { _id: new mongoose.Types.ObjectId() },
    resolvedRequirements: [
      { courseCode: 'BH5-LAB', courseName: 'Lab', facultyId: 'F1', facultyAssignments: [{ facultyId: 'F1', role: 'PRIMARY' }], isLab: true, totalPeriod: 4, labBlockSize: 4 },
      { courseCode: 'BH5-TH', courseName: 'Theory', facultyId: 'F2', facultyAssignments: [{ facultyId: 'F2', role: 'THEORY' }], isLab: false, totalPeriod: 2, labBlockSize: 1 },
    ],
    labVariables: [
      { id: 'LAB-1', courseCode: 'BH5-LAB', courseName: 'Lab', facultyId: 'F1', facultyAssignments: [{ facultyId: 'F1', role: 'PRIMARY' }], isLab: true, duration: 4, sessionType: 'LAB' },
    ],
    theoryVariables: [
      { id: 'TH-1', courseCode: 'BH5-TH', courseName: 'Theory', facultyId: 'F2', facultyAssignments: [{ facultyId: 'F2', role: 'THEORY' }], isLab: false, duration: 1, sessionType: 'THEORY' },
      { id: 'TH-2', courseCode: 'BH5-TH', courseName: 'Theory', facultyId: 'F2', facultyAssignments: [{ facultyId: 'F2', role: 'THEORY' }], isLab: false, duration: 1, sessionType: 'THEORY' },
    ],
    allVariables: [
      { id: 'LAB-1', courseCode: 'BH5-LAB', courseName: 'Lab', facultyId: 'F1', facultyAssignments: [{ facultyId: 'F1', role: 'PRIMARY' }], isLab: true, duration: 4, sessionType: 'LAB' },
      { id: 'TH-1', courseCode: 'BH5-TH', courseName: 'Theory', facultyId: 'F2', facultyAssignments: [{ facultyId: 'F2', role: 'THEORY' }], isLab: false, duration: 1, sessionType: 'THEORY' },
      { id: 'TH-2', courseCode: 'BH5-TH', courseName: 'Theory', facultyId: 'F2', facultyAssignments: [{ facultyId: 'F2', role: 'THEORY' }], isLab: false, duration: 1, sessionType: 'THEORY' },
    ],
    globalFacultyOccupancy: new Map(),
    existingClassOccupancy: new Map(),
    facultyUnavailableSet: new Set(),
    gridConfig: { days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], periods: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'] },
  };
  const solved = await solveTimetable(mockSpec, { seed: 42 });
  assert(solved.success === true, 'Solver succeeds on small block problem');
  const labDocs = (solved.sessions || []).filter((s) => s.courseCode === 'BH5-LAB');
  assert(labDocs.length === 1 && labDocs[0].duration === 4, `Solver emits 1 LAB document with duration 4 (got ${labDocs.length})`);
  assert(solved.scheduledPeriodSlots === 6, `Solver reports scheduledPeriodSlots = 6 (got ${solved.scheduledPeriodSlots})`);

  // Over-capacity solver spec (36 periods)
  const overVars = Array.from({ length: 36 }, (_, i) => ({
    id: `OV-${i}`,
    courseCode: 'BH5-OV',
    courseName: 'Overflow',
    facultyId: 'F1',
    facultyAssignments: [{ facultyId: 'F1', role: 'THEORY' }],
    isLab: false,
    duration: 1,
    sessionType: 'THEORY',
  }));
  const overResult = await solveTimetable(
    { ...mockSpec, labVariables: [], theoryVariables: overVars, allVariables: overVars, resolvedRequirements: [] },
    { seed: 1 }
  );
  assert(overResult.success === false && overResult.code === 'CAPACITY_EXCEEDED', 'Solver rejects 36-period config with CAPACITY_EXCEEDED');

  // -------------------------------------------------------------------------
  // Database Integration Tests
  // -------------------------------------------------------------------------
  await connectDB();

  try {
    await cleanupFixtures();

    // TASK 2: Activity Pseudo-Courses seeding
    console.log('\n-- Task 2: Activity Pseudo-Courses Seeding --------------');
    const seed1 = await seedCourses();
    const seed2 = await seedCourses();
    assert(seed1.r22UgCount === 109, `R22 UG courses untouched at 109 (got ${seed1.r22UgCount})`);
    assert(seed1.pgCount === 10, `PG count excludes ACTIVITY courses and remains 10 (got ${seed1.pgCount})`);
    assert(seed1.activityCount === 5, `Exactly 5 ACTIVITY pseudo-courses seeded (got ${seed1.activityCount})`);
    assert(seed1.totalCourses === 124, `Total active courses is 124 (109 + 10 + 5) (got ${seed1.totalCourses})`);
    assert(
      seed2.totalCourses === seed1.totalCourses && seed2.activityCount === 5 && seed2.pgCount === 10,
      'Repeated seedCourses() is idempotent'
    );

    const expectedCodes = ['TUTORIAL', 'SD', 'NPTEL', 'PBL', 'HAP'];
    const activityDocs = await Course.find({ courseCode: { $in: expectedCodes } }).lean();
    assert(activityDocs.length === 5, 'All 5 pseudo-courses exist in Course collection');
    assert(
      activityDocs.every((c) => c.category === 'ACTIVITY' && c.isActive === true && c.isR22UG === false && c.courseType === 'OTHERS'),
      'All 5 pseudo-courses have category=ACTIVITY, isActive=true, isR22UG=false, courseType=OTHERS'
    );
    assert(ACTIVITY_PSEUDO_COURSES.length === 5, 'ACTIVITY_PSEUDO_COURSES exports 5 definitions');

    // Create isolated fixtures for API tests (Tasks 3, 4, 5)
    const hash = await bcrypt.hash('Password@123', 6);
    const tcUser = await User.create({ name: 'BH5 TC', email: 'bh5_tc@nec.edu.in', passwordHash: hash, role: 'TC', isActive: true });
    const facUser = await User.create({ name: 'BH5 Faculty', email: 'bh5_fac@nec.edu.in', passwordHash: hash, role: 'FACULTY', isActive: true });
    const tcHeaders = { Authorization: `Bearer ${generateToken(tcUser)}` };
    const facHeaders = { Authorization: `Bearer ${generateToken(facUser)}` };

    const ctxA = await AcademicContext.create({
      academicYearFrom: YEAR_FROM, academicYearTo: YEAR_TO, semester: 'Odd Semester',
      department: DEPT, year: 'III Year', section: 'A', program: 'UG', status: 'ACTIVE',
    });
    const ctxB = await AcademicContext.create({
      academicYearFrom: YEAR_FROM, academicYearTo: YEAR_TO, semester: 'Odd Semester',
      department: DEPT, year: 'III Year', section: 'B', program: 'UG', status: 'ACTIVE',
    });

    await Faculty.create([
      { facultyId: 'BH5-F1', facultyName: 'Dr. BH5 One', designation: 'Professor', department: 'Department of Computer Science and Engineering', email: 'bh5_f1@nec.edu.in', isActive: true },
      { facultyId: 'BH5-F2', facultyName: 'Dr. BH5 Two', designation: 'Assistant Professor', department: 'Department of Computer Science and Engineering', email: 'bh5_f2@nec.edu.in', isActive: true },
    ]);

    await Course.create([
      { courseCode: 'BH5-LAB1', courseName: 'BH5 Lab', courseType: 'LAB', category: 'PCC', semester: 'Semester V', department: DEPT, P: 4, totalPeriod: 4, isLab: true, isR22UG: false, isActive: true },
      { courseCode: 'BH5-TH1', courseName: 'BH5 Theory', courseType: 'THEORY', category: 'PCC', semester: 'Semester V', department: DEPT, L: 3, totalPeriod: 3, isLab: false, isR22UG: false, isActive: true },
    ]);

    await HODFacultyAllocation.create([
      {
        academicContextId: ctxA._id, courseCode: 'BH5-LAB1', courseName: 'BH5 Lab',
        facultyId: 'BH5-F1', facultyName: 'Dr. BH5 One', allocationRule: 'LAB_2_TO_3', allocationType: 'LAB_PRIMARY',
        facultyAssignments: [
          { facultyId: 'BH5-F1', facultyName: 'Dr. BH5 One', role: 'PRIMARY' },
          { facultyId: 'BH5-F2', facultyName: 'Dr. BH5 Two', role: 'ADDITIONAL' },
        ],
        status: 'APPROVED',
      },
      {
        academicContextId: ctxA._id, courseCode: 'BH5-TH1', courseName: 'BH5 Theory',
        facultyId: 'BH5-F2', facultyName: 'Dr. BH5 Two', allocationRule: 'THEORY_SINGLE', allocationType: 'THEORY',
        facultyAssignments: [{ facultyId: 'BH5-F2', facultyName: 'Dr. BH5 Two', role: 'THEORY' }],
        status: 'APPROVED',
      },
      {
        academicContextId: ctxB._id, courseCode: 'BH5-TH1', courseName: 'BH5 Theory',
        facultyId: 'BH5-F1', facultyName: 'Dr. BH5 One', allocationRule: 'THEORY_SINGLE', allocationType: 'THEORY',
        facultyAssignments: [{ facultyId: 'BH5-F1', facultyName: 'Dr. BH5 One', role: 'THEORY' }],
        status: 'APPROVED',
      },
    ]);

    const versionA = await TimetableVersion.create({
      academicContextId: ctxA._id, academicYear: `${YEAR_FROM}-${String(YEAR_TO).slice(-2)}`,
      semester: 'Odd Semester', department: DEPT, year: 'III Year', section: 'A',
      version: 1, versionLabel: 'BH5-v1', status: 'DRAFT', totalScheduledPeriods: 0,
    });
    const versionB = await TimetableVersion.create({
      academicContextId: ctxB._id, academicYear: `${YEAR_FROM}-${String(YEAR_TO).slice(-2)}`,
      semester: 'Odd Semester', department: DEPT, year: 'III Year', section: 'B',
      version: 1, versionLabel: 'BH5-v1B', status: 'DRAFT', totalScheduledPeriods: 0,
    });

    // TASK 4: Auth & initial period-cap
    console.log('\n-- Task 4: Period-Cap Endpoint & Auth -------------------');
    const unauthCap = await makeRequest(app, { method: 'GET', path: `/api/timetable/period-cap/${ctxA._id}` });
    assert(unauthCap.statusCode === 401, `Unauthenticated GET /period-cap returns 401 (got ${unauthCap.statusCode})`);

    const facCap = await makeRequest(app, { method: 'GET', path: `/api/timetable/period-cap/${ctxA._id}`, headers: facHeaders });
    assert(facCap.statusCode === 403, `FACULTY GET /period-cap returns 403 (got ${facCap.statusCode})`);

    const emptyCap = await makeRequest(app, {
      method: 'GET',
      path: `/api/timetable/period-cap/${ctxA._id}?versionId=${versionA._id}`,
      headers: tcHeaders,
    });
    assert(emptyCap.statusCode === 200, 'TC GET /period-cap returns 200');
    assert(
      emptyCap.body.data.capacity === 35 &&
        emptyCap.body.data.scheduledPeriodSlots === 0 &&
        emptyCap.body.data.remainingPeriodSlots === 35 &&
        emptyCap.body.data.isAtCapacity === false,
      'Empty version reports 0/35, remaining 35, isAtCapacity=false'
    );

    const mismatchCap = await makeRequest(app, {
      method: 'GET',
      path: `/api/timetable/period-cap/${ctxA._id}?versionId=${versionB._id}`,
      headers: tcHeaders,
    });
    assert(
      mismatchCap.statusCode === 409 && mismatchCap.body.code === 'TIMETABLE_VERSION_CONTEXT_MISMATCH',
      'Mismatched context/version on GET /period-cap returns 409 TIMETABLE_VERSION_CONTEXT_MISMATCH'
    );

    // TASK 3: Multi-period lab validation & overlap
    console.log('\n-- Task 3: Period Validation & Lab Overlap --------------');
    const badDur = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-LAB1', facultyId: 'BH5-F1', day: 'MON', period: 'P4', duration: 0, sessionType: 'LAB' },
    });
    assert(badDur.statusCode === 400 && badDur.body.code === 'VALIDATION_ERROR', 'Rejects duration=0 with 400 VALIDATION_ERROR');

    const floatDur = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-LAB1', facultyId: 'BH5-F1', day: 'MON', period: 'P4', duration: 2.5, sessionType: 'LAB' },
    });
    assert(floatDur.statusCode === 400 && floatDur.body.code === 'VALIDATION_ERROR', 'Rejects non-integer duration=2.5 with 400');

    const overflowDur = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-LAB1', facultyId: 'BH5-F1', day: 'MON', period: 'P5', duration: 4, sessionType: 'LAB' },
    });
    assert(overflowDur.statusCode === 400 && overflowDur.body.code === 'VALIDATION_ERROR', 'Rejects P5 duration=4 extending beyond P7 with 400');

    // Create valid LAB on MON P4-P7
    const labRes = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-LAB1', facultyId: 'BH5-F1', day: 'MON', period: 'P4', duration: 4, sessionType: 'LAB' },
    });
    assert(labRes.statusCode === 201, `Created MON P4 duration=4 LAB (status ${labRes.statusCode})`);
    const labSessionId = labRes.body.data._id;

    // Attempt overlapping class session on MON P5
    const overlapP5 = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F2', day: 'MON', period: 'P5', duration: 1, sessionType: 'THEORY' },
    });
    assert(
      overlapP5.statusCode === 409 && overlapP5.body.code === 'CLASS_TIME_CONFLICT',
      `MON P5 rejected because MON P4-P7 LAB overlaps it (status ${overlapP5.statusCode}, code ${overlapP5.body.code})`
    );

    // Attempt overlapping class session starting earlier (MON P2 duration 3 -> P2-P4)
    const overlapEarlier = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F2', day: 'MON', period: 'P2', duration: 3, sessionType: 'THEORY' },
    });
    assert(
      overlapEarlier.statusCode === 409 && overlapEarlier.body.code === 'CLASS_TIME_CONFLICT',
      'MON P2 duration=3 rejected because it overlaps MON P4'
    );

    // Attempt cross-class faculty overlap (same version, ctxB, BH5-F1 on MON P6)
    const facOverlap = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxB._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F1', day: 'MON', period: 'P6', duration: 1, sessionType: 'THEORY' },
    });
    assert(
      facOverlap.statusCode === 409 && facOverlap.body.code === 'FACULTY_TIME_CONFLICT',
      'Cross-class faculty overlap on MON P6 rejected with 409 FACULTY_TIME_CONFLICT'
    );

    // Adjacent session MON P3 should succeed
    const adjRes = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F2', day: 'MON', period: 'P3', duration: 1, sessionType: 'THEORY' },
    });
    assert(adjRes.statusCode === 201, `Adjacent MON P3 succeeds (status ${adjRes.statusCode})`);

    // TASK 5: Version period counter increments by duration
    console.log('\n-- Task 5: Duration-Aware Version Counters --------------');
    let vCheck = await TimetableVersion.findById(versionA._id).lean();
    assert(vCheck.totalScheduledPeriods === 5, `After LAB(4) + THEORY(1), totalScheduledPeriods === 5 (got ${vCheck.totalScheduledPeriods})`);

    const capAfterTwo = await makeRequest(app, {
      method: 'GET',
      path: `/api/timetable/period-cap/${ctxA._id}?versionId=${versionA._id}`,
      headers: tcHeaders,
    });
    assert(
      capAfterTwo.body.data.scheduledPeriodSlots === 5 &&
        capAfterTwo.body.data.remainingPeriodSlots === 30 &&
        capAfterTwo.body.data.breakdown.bySessionType.LAB === 4 &&
        capAfterTwo.body.data.breakdown.bySessionType.THEORY === 1 &&
        capAfterTwo.body.data.breakdown.byDay.MON === 5,
      'period-cap breakdown matches bySessionType and byDay'
    );

    // Delete LAB(4) -> totalScheduledPeriods drops by 4 to 1
    const delLab = await makeRequest(app, { method: 'DELETE', path: `/api/timetable/session/${labSessionId}`, headers: tcHeaders });
    assert(delLab.statusCode === 200, 'DELETE LAB session returns 200');
    vCheck = await TimetableVersion.findById(versionA._id).lean();
    assert(vCheck.totalScheduledPeriods === 1, `After deleting LAB(4), totalScheduledPeriods === 1 (got ${vCheck.totalScheduledPeriods})`);

    // Clamp non-negative counter on delete
    await TimetableVersion.findByIdAndUpdate(versionA._id, { totalScheduledPeriods: 0 });
    const delAdj = await makeRequest(app, { method: 'DELETE', path: `/api/timetable/session/${adjRes.body.data._id}`, headers: tcHeaders });
    assert(delAdj.statusCode === 200, 'DELETE THEORY session returns 200');
    vCheck = await TimetableVersion.findById(versionA._id).lean();
    assert(vCheck.totalScheduledPeriods === 0, `Counter never goes negative (got ${vCheck.totalScheduledPeriods})`);

    // TASK 4: Exactly reach 35 and reject 36th period with CAPACITY_EXCEEDED
    console.log('\n-- Task 4: 35-Period Cap Enforcement --------------------');
    // Seed 34 slots directly on versionA (TUE-FRI = 28 slots, MON P1-P6 = 6 slots)
    const fillDays = ['TUE', 'WED', 'THU', 'FRI'];
    const bulkSessions = [];
    for (const d of fillDays) {
      for (const p of ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']) {
        bulkSessions.push({
          timetableVersionId: versionA._id, academicContextId: ctxA._id,
          courseCode: 'BH5-TH1', courseName: 'BH5 Theory', facultyId: 'BH5-F2', facultyName: 'Dr. BH5 Two',
          day: d, period: p, sessionType: 'THEORY', duration: 1,
        });
      }
    }
    bulkSessions.push({
      timetableVersionId: versionA._id, academicContextId: ctxA._id,
      courseCode: 'BH5-LAB1', courseName: 'BH5 Lab', facultyId: 'BH5-F1', facultyName: 'Dr. BH5 One',
      day: 'MON', period: 'P1', sessionType: 'LAB', duration: 4,
    });
    bulkSessions.push({
      timetableVersionId: versionA._id, academicContextId: ctxA._id,
      courseCode: 'BH5-TH1', courseName: 'BH5 Theory', facultyId: 'BH5-F2', facultyName: 'Dr. BH5 Two',
      day: 'MON', period: 'P5', sessionType: 'THEORY', duration: 2,
    });
    await TimetableSession.insertMany(bulkSessions);
    await TimetableVersion.findByIdAndUpdate(versionA._id, { totalScheduledPeriods: 34 });

    // Reject duration=2 (34 + 2 = 36 > 35) -> CAPACITY_EXCEEDED
    const exceedRes = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F2', day: 'SAT', period: 'P1', duration: 2, sessionType: 'THEORY' },
    });
    assert(
      exceedRes.statusCode === 409 && exceedRes.body.code === 'CAPACITY_EXCEEDED',
      `34 + 2 rejected with 409 CAPACITY_EXCEEDED (got ${exceedRes.statusCode} ${exceedRes.body.code})`
    );

    // Allow duration=1 (34 + 1 = 35)
    const exactRes = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F2', day: 'MON', period: 'P7', duration: 1, sessionType: 'THEORY' },
    });
    assert(exactRes.statusCode === 201, `34 + 1 succeeds to reach 35/35 (got ${exactRes.statusCode})`);

    const fullCap = await makeRequest(app, {
      method: 'GET',
      path: `/api/timetable/period-cap/${ctxA._id}?versionId=${versionA._id}`,
      headers: tcHeaders,
    });
    assert(
      fullCap.body.data.scheduledPeriodSlots === 35 &&
        fullCap.body.data.remainingPeriodSlots === 0 &&
        fullCap.body.data.isAtCapacity === true,
      '35/35 reports remainingPeriodSlots=0 and isAtCapacity=true'
    );

    // Reject 36th period
    const over35Res = await makeRequest(app, {
      method: 'POST', path: '/api/timetable/session', headers: tcHeaders,
      body: { academicContextId: ctxA._id, timetableVersionId: versionA._id, courseCode: 'BH5-TH1', facultyId: 'BH5-F2', day: 'SAT', period: 'P1', duration: 1, sessionType: 'THEORY' },
    });
    assert(
      over35Res.statusCode === 409 && over35Res.body.code === 'CAPACITY_EXCEEDED',
      '35 + 1 rejected with 409 CAPACITY_EXCEEDED'
    );
  } finally {
    await cleanupFixtures();
    await disconnectDB();
  }

  console.log('\n===============================================================');
  console.log(`BACKEND HANDOFF TASKS 1–5: ${passCount} PASSED, ${failCount} FAILED`);
  console.log('===============================================================\n');

  process.exit(failCount > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});

