const TimetableVersion = require('../models/TimetableVersion');
const TimetableSession = require('../models/TimetableSession');
const AcademicContext = require('../models/AcademicContext');
const Course = require('../models/Course');
const Faculty = require('../models/Faculty');
const HODFacultyAllocation = require('../models/HODFacultyAllocation');
const {
  transitionTimetableStatus,
  solveAndPersistTimetable,
  solveFromDesignContext,
  getFacultySchedule,
  getClassSchedule,
  WEEKLY_PERIOD_CAPACITY,
  buildPeriodCapSummary,
} = require('../services/timetableService');
const {
  normalizePeriod,
  expandPeriodRange,
  getOverlappingPeriods,
  sumSessionDurations,
} = require('../services/timetable/timetableGrid');
const { ConstraintBuilderError } = require('../services/timetable/constraintBuilder');
const { getAcademicContextWorkflowStatus } = require('../services/contextStatusService');
const { getTCTimetableDesignContext } = require('../services/tcDesignContextService');
const {
  buildReviewSummary,
  buildReviewSessions,
} = require('../services/timetableReviewService');
const {
  TimetableSubmissionError,
  isVersionSubmissionLocked,
  isVersionTimetableFrozen,
} = require('../services/timetableSubmissionService');
const { successResponse, errorResponse } = require('../utils/responseHandler');

// ---------------------------------------------------------------------------
// Phase 2 Private Helpers
// ---------------------------------------------------------------------------

/** Canonical context summary shape returned in every endpoint response */
function _contextSummary(ctx) {
  if (!ctx) return null;
  return {
    id: ctx._id,
    academicYear: ctx.academicYear,
    semester: ctx.semester,
    department: ctx.department,
    year: ctx.year,
    section: ctx.section,
    program: ctx.program,
    status: ctx.status,
  };
}

/** Canonical version summary shape returned in every endpoint response */
function _versionSummary(v) {
  if (!v) return null;
  return {
    id: v._id,
    academicContextId: v.academicContextId || null,
    version: v.version,
    versionLabel: v.versionLabel,
    status: v.status,
    academicYear: v.academicYear,
    semester: v.semester,
    department: v.department,
    year: v.year,
    section: v.section,
    generatedBy: v.generatedBy,
    submittedBy: v.submittedBy,
    submittedAt: v.submittedAt || null,
    approvedBy: v.approvedBy,
    totalScheduledPeriods: v.totalScheduledPeriods,
  };
}

/**
 * Finds the latest published TimetableVersion strictly belonging to the given context.
 * Phase 2: prefers academicContextId FK; falls back to 5-field match for legacy docs.
 */
async function _findPublishedVersionForContext(context) {
  // Primary: direct FK lookup (Phase 2 anchored documents)
  let v = await TimetableVersion.findOne({
    academicContextId: context._id,
    status: 'PUBLISHED',
  }).sort({ publishedAt: -1, createdAt: -1 });

  if (!v) {
    // Fallback: 5-field match for pre-Phase-2 documents
    v = await TimetableVersion.findOne({
      academicYear: context.academicYear,
      semester: context.semester,
      department: context.department,
      ...(context.year ? { year: context.year } : {}),
      ...(context.section ? { section: context.section } : {}),
      status: 'PUBLISHED',
    }).sort({ publishedAt: -1, createdAt: -1 });
  }

  return v || null;
}

/**
 * 5-field fallback check: does this version belong to this context?
 * Used only for legacy versions that have no academicContextId set.
 * Returns true if all 5 canonical fields match.
 */
async function _versionBelongsToContext(version, context) {
  if (!version || !context) return false;
  const yearMatch = !context.year || version.year === context.year;
  const sectionMatch = !context.section || version.section === context.section;
  return (
    version.academicYear === context.academicYear &&
    version.semester === context.semester &&
    version.department === context.department &&
    yearMatch &&
    sectionMatch
  );
}

/**
 * Canonical single-version detail payload (Phase 5).
 *
 * Exposes exactly the workflow metadata the TC/HOD review screens need and
 * nothing else — no mongoose internals (__v, raw 5-field duplicates).
 */
function _versionDetail(v) {
  if (!v) return null;
  const contextDoc =
    v.academicContextId && typeof v.academicContextId === 'object' && v.academicContextId.semester
      ? v.academicContextId
      : null;

  return {
    _id: v._id,
    id: v._id,
    academicContextId: contextDoc ? contextDoc._id : v.academicContextId || null,
    academicContext: contextDoc
      ? {
          id: contextDoc._id,
          academicYear: contextDoc.academicYear,
          semester: contextDoc.semester,
          department: contextDoc.department,
          year: contextDoc.year,
          section: contextDoc.section,
          program: contextDoc.program,
          status: contextDoc.status,
        }
      : null,
    status: v.status,
    version: v.version,
    versionLabel: v.versionLabel,
    academicYear: v.academicYear,
    semester: v.semester,
    department: v.department,
    year: v.year,
    section: v.section,
    generatedBy: v.generatedBy || null,
    submittedBy: v.submittedBy || null,
    submittedAt: v.submittedAt || null,
    approvedBy: v.approvedBy || null,
    approvedAt: v.approvedAt || null,
    publishedAt: v.publishedAt || null,
    rejectionReason: v.rejectionReason || null,
    hardConflicts: v.hardConflicts === undefined ? 0 : v.hardConflicts,
    totalScheduledPeriods: v.totalScheduledPeriods === undefined ? 0 : v.totalScheduledPeriods,
    editable: !isVersionSubmissionLocked(v.status),
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}

/**
 * Get timetable versions
 * GET /api/timetable/versions
 * Supports: ?academicContextId= (Phase 2 primary filter)
 *           ?department= ?semester= ?academicYear= ?status= (legacy filters)
 */
async function getVersions(req, res, next) {
  try {
    const { department, semester, academicYear, status, academicContextId } = req.query;
    const query = {};

    // Phase 2: prefer academicContextId filter
    if (academicContextId) {
      // Context scoping happens in the database, never in the client: sorting a
      // global list and filtering afterwards would leak other cohorts' versions.
      query.academicContextId = academicContextId;
    } else {
      // Legacy 5-field filters
      if (department) query.department = department.toUpperCase().trim();
      if (semester) query.semester = semester.trim();
      if (academicYear) query.academicYear = academicYear.trim();
    }
    if (status) query.status = status;

    // Repository ordering convention: newest working version first. `version`
    // breaks ties between versions created inside the same millisecond so
    // ordering never depends on a stale `v1.0` label.
    const versions = await TimetableVersion.find(query).sort({
      createdAt: -1,
      version: -1,
      _id: -1,
    });
    return successResponse(res, versions);
  } catch (error) {
    next(error);
  }
}

/**
 * Get single version by ID
 * GET /api/timetable/version/:id
 * Returns academicContextId in the payload (Phase 2)
 */
async function getVersionById(req, res, next) {
  try {
    const version = await TimetableVersion.findById(req.params.id).populate(
      'academicContextId',
      'academicYear semester department year section program status'
    );
    if (!version) {
      return errorResponse(res, 'Timetable version not found', 404, 'VERSION_NOT_FOUND');
    }
    return successResponse(res, _versionDetail(version));
  } catch (error) {
    next(error);
  }
}

/**
 * Create a new timetable version
 * POST /api/timetable/version
 *
 * Phase 2: academicContextId is the authoritative anchor.
 * If supplied, context fields are resolved from AcademicContext.
 * If only legacy fields supplied, we look up the context and still anchor.
 */
async function createVersion(req, res, next) {
  try {
    const { academicContextId, academicYear, semester, department, year, section, versionLabel, label } = req.body;

    let context = null;

    if (academicContextId) {
      context = await AcademicContext.findById(academicContextId);
      if (!context) {
        return errorResponse(res, `Academic context '${academicContextId}' not found`, 404, 'NOT_FOUND');
      }
      if (context.status !== 'ACTIVE') {
        return errorResponse(res, `Academic context '${academicContextId}' is not active`, 400, 'INVALID_CONTEXT');
      }
    } else if (academicYear && semester && department) {
      // Legacy path: resolve context from 5 fields
      const ctxQuery = {
        academicYear: academicYear.trim(),
        semester: semester.trim(),
        department: department.toUpperCase().trim(),
      };
      if (year) ctxQuery.year = year.trim();
      if (section) ctxQuery.section = section.trim();
      context = await AcademicContext.findOne(ctxQuery);
      // context may be null here — version creation still proceeds for backward compat
    }

    const resolvedAcademicYear = context ? context.academicYear : (academicYear || '');
    const resolvedSemester = context ? context.semester : (semester || '');
    const resolvedDepartment = context ? context.department : (department ? department.toUpperCase().trim() : '');
    const resolvedYear = context ? context.year : (year || null);
    const resolvedSection = context ? context.section : (section || null);

    if (!resolvedAcademicYear || !resolvedSemester || !resolvedDepartment) {
      return errorResponse(res, 'academicContextId or (academicYear, semester, department) is required', 400, 'BAD_REQUEST');
    }

    const version = await TimetableVersion.create({
      academicContextId: context ? context._id : null,
      academicYear: resolvedAcademicYear,
      semester: resolvedSemester,
      department: resolvedDepartment,
      year: resolvedYear,
      section: resolvedSection,
      versionLabel: versionLabel || label || 'v1.0',
      status: 'NO_TIMETABLE',
      generatedBy: req.user ? req.user.name : null,
    });

    return successResponse(res, version, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * Transition timetable version status
 * PATCH /api/timetable/version/:id/status
 *
 * Phase 5: GENERATED -> PENDING_HOD_APPROVAL is the TC submission path. It
 * reuses this endpoint (no duplicate /submit-timetable API) and answers with the
 * full TC review payload so the review screen can confirm exactly what was
 * sent. `academicContextId` may be supplied by the client to assert the context
 * the TC believes it is submitting; a mismatch is rejected with HTTP 409.
 */
async function transitionVersion(req, res, next) {
  try {
    const { id } = req.params;
    const { status, rejectionReason, academicContextId } = req.body;

    if (!status) {
      return errorResponse(res, 'Status is required', 400, 'BAD_REQUEST');
    }

    const updated = await transitionTimetableStatus(id, status, req.user || {}, {
      rejectionReason,
      academicContextId,
    });

    // `submissionReview` is attached by the service as a non-schema property so
    // the persisted TimetableVersion document stays exactly as modelled.
    const submissionReview = updated.submissionReview;
    const payload = typeof updated.toObject === 'function' ? updated.toObject() : updated;

    return successResponse(res, {
      ...payload,
      ...(submissionReview ? { submission: _submissionSummary(submissionReview) } : {}),
    });
  } catch (error) {
    // Phase 5: the submission gate owns every pre-submit rejection reason and
    // already carries the correct HTTP status + structured error code.
    if (error instanceof TimetableSubmissionError || error.name === 'TimetableSubmissionError') {
      return errorResponse(res, error.message, error.statusCode || 409, error.code, error.details);
    }
    // Phase 6: the transition service raises structured errors for state-machine
    // violations (409), context mismatch (409) and authorization (403). They are
    // mapped from `code` + `statusCode` so no message string-matching is needed.
    if (error && error.code && error.statusCode && typeof error.details !== 'undefined') {
      return errorResponse(res, error.message, error.statusCode, error.code, error.details);
    }
    // Backward-compatible fallbacks for any unstructured service error.
    if (error.statusCode === 403 || error.code === 'STATE_TRANSITION_ERROR') {
      return errorResponse(res, error.message, 403, 'STATE_TRANSITION_ERROR');
    }
    if (error.message && error.message.includes('Invalid status transition')) {
      return errorResponse(res, error.message, 403, 'STATE_TRANSITION_ERROR');
    }
    next(error);
  }
}

/**
 * Condenses a submission-gate review into the response body attached to a
 * successful GENERATED -> PENDING_HOD_APPROVAL transition.
 */
function _submissionSummary(review) {
  return {
    academicContextId: review.academicContextId,
    timetableVersionId: review.timetableVersionId,
    sessionCount: review.sessionCount,
    summary: review.summary,
    validation: {
      isValid: review.validation.isValid,
      checkedRequirementCount: review.validation.checkedRequirementCount,
      warningCount: review.validation.warningCount,
    },
  };
}

/**
 * Get schedule for a faculty member
 * GET /api/timetable/faculty/:facultyId
 *
 * Public default (no versionId): PUBLISHED versions only — behaviour unchanged.
 * Phase 5: an explicit versionId is an internal TC/HOD review request and
 * returns exactly that version's sessions where this faculty is the primary
 * instructor OR appears in facultyAssignments[] (LAB ADDITIONAL/OPTIONAL,
 * SAS MATHS_BME/ENGLISH). One class session stays one session.
 */
async function getFacultyTimetable(req, res, next) {
  try {
    const { facultyId } = req.params;
    const { versionId } = req.query;

    // Phase 9 / B9: Faculty Data-Scope Security
    // If authenticated as FACULTY, enforce that the user can only view their own schedule.
    if (req.user && req.user.role === 'FACULTY') {
      const userFacultyId = (req.user.facultyId || '').toUpperCase();
      const targetFacultyId = (facultyId || '').toUpperCase();
      const userDocId = (req.user.id || req.user._id || '').toString();

      let isAuthorized = (userFacultyId && userFacultyId === targetFacultyId) ||
                         (userDocId && userDocId === facultyId);

      if (!isAuthorized && facultyId.match(/^[0-9a-fA-F]{24}$/)) {
        try {
          const facDoc = await Faculty.findById(facultyId);
          if (facDoc && facDoc.facultyId && facDoc.facultyId.toUpperCase() === userFacultyId) {
            isAuthorized = true;
          }
        } catch (_) {}
      }

      if (!isAuthorized) {
        return errorResponse(res, 'Access denied: Faculty members may only view their own timetable.', 403, 'FORBIDDEN');
      }
    }

    let version = null;
    if (versionId) {
      version = await TimetableVersion.findById(versionId);
      if (!version) {
        return errorResponse(res, 'Timetable version not found', 404, 'VERSION_NOT_FOUND');
      }
    }

    const sessions = await getFacultySchedule(facultyId, versionId);

    const roles = new Set();
    const facultyIds = new Set();
    for (const s of sessions) {
      const assignments = Array.isArray(s.facultyAssignments) ? s.facultyAssignments : [];
      assignments.forEach((a) => {
        if (a && a.facultyId) facultyIds.add(a.facultyId);
      });
      assignments
        .filter((a) => a && a.facultyId === facultyId)
        .forEach((a) => roles.add(a.role || 'PRIMARY'));
      if (s.facultyId === facultyId) {
        facultyIds.add(facultyId);
        roles.add('PRIMARY');
      }
    }

    return successResponse(res, {
      facultyId,
      timetableVersionId: version ? version._id : null,
      timetableVersion: version ? _versionSummary(version) : null,
      status: version ? version.status : null,
      isInternalReview: Boolean(versionId),
      sessionCount: sessions.length,
      facultyCount: facultyIds.size,
      roles: Array.from(roles),
      sessions,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Get schedule for a class.
 * Public default returns strictly PUBLISHED timetable.
 * Phase 2: When versionId is supplied, validates version belongs to
 * the requested academicContextId. Returns 409 on context mismatch.
 * GET /api/timetable/class/:academicContextId
 */
async function getClassTimetable(req, res, next) {
  try {
    const { academicContextId } = req.params;
    const { versionId } = req.query;

    const context = await AcademicContext.findById(academicContextId);
    if (!context) {
      return errorResponse(res, 'Academic context not found', 404, 'NOT_FOUND');
    }

    // Phase 2: If an explicit versionId was supplied, validate ownership before serving
    if (versionId) {
      const requestedVersion = await TimetableVersion.findById(versionId);
      if (!requestedVersion) {
        return errorResponse(res, 'Timetable version not found', 404, 'VERSION_NOT_FOUND');
      }
      // Validate: version must belong to this context
      const versionOwnsContext = requestedVersion.academicContextId
        ? requestedVersion.academicContextId.toString() === context._id.toString()
        : await _versionBelongsToContext(requestedVersion, context);
      if (!versionOwnsContext) {
        return errorResponse(
          res,
          `Timetable version '${versionId}' does not belong to academic context '${academicContextId}'.`,
          409,
          'TIMETABLE_VERSION_CONTEXT_MISMATCH'
        );
      }
      // Serve this exact version (authenticated internal TC/HOD review).
      // Never substitute a "newer" version — the TC reviews what was generated.
      const sessions = await getClassSchedule(academicContextId, versionId);
      return successResponse(res, {
        academicContextId: context._id,
        academicContext: _contextSummary(context),
        isPublished: requestedVersion.status === 'PUBLISHED',
        isInternalReview: true,
        timetableVersionId: requestedVersion._id,
        versionId: requestedVersion._id,
        timetableVersion: _versionSummary(requestedVersion),
        status: requestedVersion.status,
        sessionCount: sessions.length,
        summary: buildReviewSummary(sessions),
        sessions,
      });
    }

    // Public path: find published version scoped to this exact context
    const publishedVersion = await _findPublishedVersionForContext(context);

    // If no published version and no explicit version requested: return workflow state
    if (!publishedVersion) {
      const workflow = await getAcademicContextWorkflowStatus(context._id);
      return successResponse(res, {
        academicContextId: context._id,
        academicContext: _contextSummary(context),
        isPublished: false,
        state: workflow.state,
        nextAction: workflow.nextAction,
        message: workflow.message || 'No published timetable version found for this class.',
        sessionCount: 0,
        sessions: [],
        workflow,
      });
    }

    const sessions = await getClassSchedule(academicContextId, publishedVersion._id);
    return successResponse(res, {
      academicContextId: context._id,
      academicContext: _contextSummary(context),
      isPublished: true,
      timetableVersionId: publishedVersion._id,
      timetableVersion: _versionSummary(publishedVersion),
      sessionCount: sessions.length,
      sessions,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Get current timetable workflow lifecycle status for an academic context
 * GET /api/timetable/context-status/:academicContextId
 * GET /api/timetable/status/:academicContextId
 */
async function getContextStatus(req, res, next) {
  try {
    const { academicContextId } = req.params;
    const result = await getAcademicContextWorkflowStatus(academicContextId);

    if (!result.success && result.statusCode === 404) {
      return errorResponse(res, result.message, 404, result.code);
    }
    if (!result.success) {
      return errorResponse(res, result.message, result.statusCode || 400, result.code);
    }

    return successResponse(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * Review Matrix API endpoint with exact context & version isolation
 * Phase 2: validates version-context ownership when both are supplied.
 * Context-scoped fallback when versionId is omitted.
 * GET /api/timetable/review-matrix
 * GET /api/timetable/matrix
 */
async function getReviewMatrix(req, res, next) {
  try {
    const { academicContextId, timetableVersionId, versionId } = req.query;
    const targetVersionId = timetableVersionId || versionId;

    let context = null;
    if (academicContextId) {
      context = await AcademicContext.findById(academicContextId);
      if (!context) {
        return errorResponse(res, 'Academic context not found', 404, 'NOT_FOUND');
      }
    }

    let version = null;
    if (targetVersionId) {
      version = await TimetableVersion.findById(targetVersionId);
      if (!version) {
        return errorResponse(res, 'Timetable version not found', 404, 'NOT_FOUND');
      }
      // Phase 2: validate version belongs to the requested context
      if (context) {
        const owns = version.academicContextId
          ? version.academicContextId.toString() === context._id.toString()
          : await _versionBelongsToContext(version, context);
        if (!owns) {
          return errorResponse(
            res,
            `Timetable version '${targetVersionId}' does not belong to academic context '${academicContextId}'.`,
            409,
            'TIMETABLE_VERSION_CONTEXT_MISMATCH'
          );
        }
      }
    } else if (context) {
      // Context-scoped fallback: prefer published, then latest non-published
      version = await _findPublishedVersionForContext(context);

      if (!version) {
        // Try latest non-published version anchored to this context
        version = await TimetableVersion.findOne({
          academicContextId: context._id,
          status: { $in: ['APPROVED', 'PENDING_HOD_APPROVAL', 'GENERATED', 'DRAFT'] },
        }).sort({ updatedAt: -1, createdAt: -1 });

        if (!version) {
          // Legacy 5-field fallback
          version = await TimetableVersion.findOne({
            academicYear: context.academicYear,
            semester: context.semester,
            department: context.department,
            ...(context.year ? { year: context.year } : {}),
            ...(context.section ? { section: context.section } : {}),
            status: { $in: ['APPROVED', 'PENDING_HOD_APPROVAL', 'GENERATED', 'DRAFT'] },
          }).sort({ updatedAt: -1, createdAt: -1 });
        }
      }
    } else {
      // No context supplied: global published-only fallback
      version = await TimetableVersion.findOne({ status: 'PUBLISHED' }).sort({ publishedAt: -1, createdAt: -1 });
    }

    const sessionQuery = {};
    if (context) {
      sessionQuery.academicContextId = context._id;
    }
    if (version) {
      sessionQuery.timetableVersionId = version._id;
    }

    const rawSessions = await TimetableSession.find(sessionQuery).lean();

    // One batched session query + one batched course query. The previous
    // implementation issued one Course lookup per session (N+1).
    const sessions = await buildReviewSessions(rawSessions);

    return successResponse(res, {
      academicContextId: context ? context._id : null,
      academicContext: context ? _contextSummary(context) : null,
      timetableVersionId: version ? version._id : null,
      timetableVersion: version ? _versionSummary(version) : null,
      status: version ? version.status : null,
      isInternalReview: Boolean(targetVersionId),
      sessionCount: sessions.length,
      summary: buildReviewSummary(sessions),
      sessions,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Get published timetable for a class
 * Phase 2: scope to exact context — no more global findOne.
 * GET /api/timetable/published/:academicContextId
 */
async function getPublishedClassTimetable(req, res, next) {
  try {
    const { academicContextId } = req.params;

    const context = await AcademicContext.findById(academicContextId);
    if (!context) {
      return errorResponse(res, 'Academic context not found', 404, 'NOT_FOUND');
    }

    // Phase 2: find published version scoped to this exact context
    const publishedVersion = await _findPublishedVersionForContext(context);

    if (!publishedVersion) {
      return successResponse(res, {
        academicContextId,
        academicContext: _contextSummary(context),
        isPublished: false,
        message: 'No published timetable version found for this class.',
        sessions: [],
      });
    }

    const sessions = await getClassSchedule(academicContextId, publishedVersion._id);
    return successResponse(res, {
      academicContextId,
      academicContext: _contextSummary(context),
      versionId: publishedVersion._id,
      timetableVersion: _versionSummary(publishedVersion),
      versionLabel: publishedVersion.versionLabel,
      publishedAt: publishedVersion.publishedAt,
      isPublished: true,
      sessionCount: sessions.length,
      sessions,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Add a scheduled session to timetable
 * POST /api/timetable/session
 */
async function createSession(req, res, next) {
  try {
    const {
      timetableVersionId,
      academicContextId,
      courseCode,
      courseName,
      facultyId,
      facultyName,
      day,
      period,
      room,
      sessionType,
      duration,
    } = req.body;

    // 1. Resolve and validate Academic Context
    let context = null;
    if (academicContextId) {
      context = await AcademicContext.findById(academicContextId);
      if (!context) {
        return errorResponse(res, 'Academic context not found', 404, 'NOT_FOUND');
      }
      if (context.status !== 'ACTIVE') {
        return errorResponse(res, 'Academic context is not active', 400, 'INVALID_CONTEXT');
      }
    }

    // 2. Resolve and validate Timetable Version
    let version = null;
    if (timetableVersionId) {
      version = await TimetableVersion.findById(timetableVersionId);
      if (!version) {
        return errorResponse(res, 'Timetable version not found', 404, 'NOT_FOUND');
      }
      if (!context) {
        context = await AcademicContext.findOne({
          academicYear: version.academicYear,
          semester: version.semester,
          department: version.department,
          ...(version.year ? { year: version.year } : {}),
          ...(version.section ? { section: version.section } : {}),
        });
      }
    }

    if (!context) {
      return errorResponse(res, 'Valid academic context is required for scheduling', 400, 'BAD_REQUEST');
    }

    if (!version) {
      version = await TimetableVersion.findOne({
        academicContextId: context._id,
        status: { $nin: ['PUBLISHED', 'APPROVED'] },
      }).sort({ createdAt: -1 });

      if (!version) {
        // Legacy 5-field fallback
        version = await TimetableVersion.findOne({
          academicYear: context.academicYear,
          semester: context.semester,
          department: context.department,
          year: context.year,
          section: context.section,
          status: { $nin: ['PUBLISHED', 'APPROVED'] },
        }).sort({ createdAt: -1 });
      }

      if (!version) {
        // Auto-create a working draft anchored to the context
        version = await TimetableVersion.create({
          academicContextId: context._id,
          academicYear: context.academicYear,
          semester: context.semester,
          department: context.department,
          year: context.year,
          section: context.section,
          version: 1,
          versionLabel: 'v1.0 (Working Draft)',
          status: 'GENERATED',
          generatedBy: req.user ? req.user.name || req.user.email : 'TC',
        });
      }
    }

    const finalVersionId = version._id;
    const finalContextId = context._id;

    // Phase 5/6: once a version leaves the TC's hands its timetable is frozen.
    // PENDING_HOD_APPROVAL is under HOD review, APPROVED is ratified and
    // PUBLISHED is public history. Mutating any of them would silently rewrite
    // what the HOD ratified or what students already see. The sanctioned revision
    // path is PENDING_HOD_APPROVAL -> REJECTED -> new version -> GENERATED.
    if (isVersionTimetableFrozen(version.status)) {
      return errorResponse(
        res,
        `Timetable version is ${version.status} and cannot be modified.`,
        409,
        'TIMETABLE_VERSION_NOT_EDITABLE',
        {
          timetableVersionId: finalVersionId,
          academicContextId: finalContextId,
          status: version.status,
        }
      );
    }

    // 3. Resolve and validate Course
    const normalizedCourseCode = courseCode.toUpperCase().trim();
    const course = await Course.findOne({ courseCode: normalizedCourseCode });
    if (!course) {
      return errorResponse(res, `Course '${normalizedCourseCode}' not found`, 404, 'NOT_FOUND');
    }

    // Verify course belongs to selected academic context / semester
    const yearToSemester = {
      'I YEAR': 'Semester I',
      'II YEAR': 'Semester III',
      'III YEAR': 'Semester V',
      'IV YEAR': 'Semester VII',
    };
    const ctxYearUpper = (context.year || '').toUpperCase().trim();
    const expectedSemester = yearToSemester[ctxYearUpper];

    if (expectedSemester && course.semester && course.semester.startsWith('Semester ')) {
      if (course.semester.toUpperCase() !== expectedSemester.toUpperCase()) {
        return errorResponse(
          res,
          `Course '${normalizedCourseCode}' belongs to ${course.semester}, but selected context is ${context.year} (${expectedSemester}).`,
          409,
          'COURSE_SEMESTER_MISMATCH'
        );
      }
    }

    // 4. Server-Side HOD Faculty Allocation Resolution & Enforcement (NO WORKLOAD FALLBACK)
    const hodAllocs = await HODFacultyAllocation.find({
      academicContextId: finalContextId,
      courseCode: normalizedCourseCode,
      status: { $ne: 'REJECTED' },
    });

    if (hodAllocs.length === 0) {
      return errorResponse(
        res,
        `This course has no HOD Course → Faculty allocation.`,
        409,
        'HOD_ALLOCATION_REQUIRED'
      );
    }

    if (hodAllocs.length > 1) {
      return errorResponse(
        res,
        `Multiple active HOD allocations found for course '${normalizedCourseCode}'. HOD resolution is required.`,
        409,
        'HOD_ALLOCATION_CONFLICT'
      );
    }

    const authoritativeAllocation = hodAllocs[0];
    const submittedFacultyId = facultyId.trim();

    const assignments =
      authoritativeAllocation.facultyAssignments && authoritativeAllocation.facultyAssignments.length > 0
        ? authoritativeAllocation.facultyAssignments
        : [
            {
              facultyId: authoritativeAllocation.facultyId || submittedFacultyId,
              facultyName: authoritativeAllocation.facultyName || facultyName || '',
              role: 'PRIMARY',
            },
          ];

    const allowedFacultyIds = assignments.map((a) => a.facultyId).filter(Boolean);
    if (authoritativeAllocation.facultyId && !allowedFacultyIds.includes(authoritativeAllocation.facultyId)) {
      allowedFacultyIds.push(authoritativeAllocation.facultyId);
    }

    if (!allowedFacultyIds.includes(submittedFacultyId)) {
      return errorResponse(
        res,
        `Submitted faculty '${submittedFacultyId}' does not match authoritative HOD allocated faculty '${authoritativeAllocation.facultyId}' for course '${normalizedCourseCode}'.`,
        409,
        'HOD_FACULTY_MISMATCH'
      );
    }

    // 5. Normalize period & duration and enforce 35-period weekly capacity
    const normalizedPeriod = normalizePeriod(period);
    const requestedDuration = duration !== undefined && duration !== null ? duration : 1;
    const requestedPeriods = expandPeriodRange(normalizedPeriod, requestedDuration);
    if (!requestedPeriods) {
      return errorResponse(
        res,
        `Invalid period/duration range: '${normalizedPeriod}' with duration ${requestedDuration} must stay within P1-P7.`,
        400,
        'VALIDATION_ERROR'
      );
    }

    const existingClassSessions = await TimetableSession.find({
      timetableVersionId: finalVersionId,
      academicContextId: finalContextId,
    }).lean();

    const scheduledPeriodSlots = sumSessionDurations(existingClassSessions);
    if (scheduledPeriodSlots + requestedDuration > WEEKLY_PERIOD_CAPACITY) {
      return errorResponse(
        res,
        `Adding this ${requestedDuration}-period session would exceed the weekly capacity of ${WEEKLY_PERIOD_CAPACITY} periods (currently ${scheduledPeriodSlots}/${WEEKLY_PERIOD_CAPACITY}).`,
        409,
        'CAPACITY_EXCEEDED',
        {
          capacity: WEEKLY_PERIOD_CAPACITY,
          scheduledPeriodSlots,
          requestedDuration,
          remainingPeriodSlots: Math.max(0, WEEKLY_PERIOD_CAPACITY - scheduledPeriodSlots),
        }
      );
    }

    // 6. Check Class / Cohort Conflict (range overlap) & Exact Duplicate Session
    const sameDayClassSessions = existingClassSessions.filter((s) => s.day === day);
    for (const existing of sameDayClassSessions) {
      const existingDur = typeof existing.duration === 'number' && existing.duration > 0 ? existing.duration : 1;
      const overlap = getOverlappingPeriods(existing.period, existingDur, normalizedPeriod, requestedDuration);
      if (overlap.length > 0) {
        if (
          existing.courseCode === normalizedCourseCode &&
          existing.facultyId === submittedFacultyId &&
          normalizePeriod(existing.period) === normalizedPeriod
        ) {
          return errorResponse(
            res,
            `Exact duplicate session already exists for course '${normalizedCourseCode}' on ${day} ${normalizedPeriod}.`,
            409,
            'DUPLICATE_SESSION',
            { conflictingSessionId: existing._id, conflictingPeriods: overlap }
          );
        }
        return errorResponse(
          res,
          `Class already has a session scheduled on ${day} overlapping ${overlap.join(', ')} (${existing.courseCode}).`,
          409,
          'CLASS_TIME_CONFLICT',
          {
            conflictingSessionId: existing._id,
            conflictingCourseCode: existing.courseCode,
            conflictingPeriods: overlap,
            requestedPeriods,
          }
        );
      }
    }

    // 7. Check Faculty Slot Conflict (range overlap across version)
    const facultyIdsToCheck = assignments.map((a) => a.facultyId).filter(Boolean);
    if (!facultyIdsToCheck.includes(submittedFacultyId)) {
      facultyIdsToCheck.push(submittedFacultyId);
    }

    const sameDayFacultySessions = await TimetableSession.find({
      timetableVersionId: finalVersionId,
      day,
      $or: [
        { facultyId: { $in: facultyIdsToCheck } },
        { 'facultyAssignments.facultyId': { $in: facultyIdsToCheck } },
      ],
    }).lean();

    for (const existing of sameDayFacultySessions) {
      const existingDur = typeof existing.duration === 'number' && existing.duration > 0 ? existing.duration : 1;
      const overlap = getOverlappingPeriods(existing.period, existingDur, normalizedPeriod, requestedDuration);
      if (overlap.length === 0) continue;

      const existingFacultyIds = new Set(
        [existing.facultyId, ...(existing.facultyAssignments || []).map((a) => a.facultyId)].filter(Boolean)
      );
      const conflictingFaculty = facultyIdsToCheck.find((fid) => existingFacultyIds.has(fid));
      if (conflictingFaculty) {
        return errorResponse(
          res,
          `Faculty '${conflictingFaculty}' is already scheduled on ${day} overlapping ${overlap.join(', ')}.`,
          409,
          'FACULTY_TIME_CONFLICT',
          {
            conflictingSessionId: existing._id,
            facultyId: conflictingFaculty,
            conflictingCourseCode: existing.courseCode,
            conflictingPeriods: overlap,
            requestedPeriods,
          }
        );
      }
    }

    // Auto-resolve facultyName and courseName if missing
    let resolvedFacultyName = facultyName || authoritativeAllocation.facultyName;
    if (!resolvedFacultyName) {
      const fac = await Faculty.findOne({ facultyId: submittedFacultyId });
      if (fac) resolvedFacultyName = fac.facultyName;
    }

    const session = await TimetableSession.create({
      timetableVersionId: finalVersionId,
      academicContextId: finalContextId,
      courseCode: normalizedCourseCode,
      courseName: course.courseName || courseName || '',
      facultyId: submittedFacultyId,
      facultyName: resolvedFacultyName || '',
      facultyAssignments: assignments,
      day,
      period: normalizedPeriod,
      room: room || null,
      sessionType: sessionType || authoritativeAllocation.allocationType || 'THEORY',
      duration: requestedDuration,
    });

    // Update version period counter by duration (self-heal if stored counter is negative/unset)
    const currentCounter = typeof version.totalScheduledPeriods === 'number' ? version.totalScheduledPeriods : 0;
    if (currentCounter < 0) {
      await TimetableVersion.findByIdAndUpdate(finalVersionId, {
        $set: { totalScheduledPeriods: scheduledPeriodSlots + requestedDuration },
      });
    } else {
      await TimetableVersion.findByIdAndUpdate(finalVersionId, {
        $inc: { totalScheduledPeriods: requestedDuration },
      });
    }

    return successResponse(res, session, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * Delete a session from timetable
 * DELETE /api/timetable/session/:id
 *
 * Phase 5/6: a submitted/approved/published version is immutable — the session
 * is located first so the lock can be reported against the owning version
 * rather than 404ing.
 */
async function deleteSession(req, res, next) {
  try {
    const existing = await TimetableSession.findById(req.params.id);
    if (!existing) {
      return errorResponse(res, 'Timetable session not found', 404, 'NOT_FOUND');
    }

    const owningVersion = existing.timetableVersionId
      ? await TimetableVersion.findById(existing.timetableVersionId)
      : null;

    if (owningVersion && isVersionTimetableFrozen(owningVersion.status)) {
      return errorResponse(
        res,
        `Timetable version is ${owningVersion.status} and its sessions cannot be modified.`,
        409,
        'TIMETABLE_VERSION_NOT_EDITABLE',
        {
          timetableVersionId: owningVersion._id,
          academicContextId: owningVersion.academicContextId,
          status: owningVersion.status,
        }
      );
    }

    await TimetableSession.findByIdAndDelete(req.params.id);

    if (owningVersion) {
      const deletedDuration =
        typeof existing.duration === 'number' && Number.isFinite(existing.duration) && existing.duration > 0
          ? existing.duration
          : 1;
      const currentTotal =
        typeof owningVersion.totalScheduledPeriods === 'number' ? owningVersion.totalScheduledPeriods : 0;
      const nextTotal = Math.max(0, currentTotal - deletedDuration);

      await TimetableVersion.findByIdAndUpdate(owningVersion._id, {
        $set: { totalScheduledPeriods: nextTotal },
      });
    }

    return successResponse(res, { message: 'Timetable session deleted successfully' });
  } catch (error) {
    next(error);
  }
}

/**
 * Solve and generate timetable automatically using CSP engine
 * POST /api/timetable/solve
 */
async function solveTimetable(req, res, next) {
  try {
    const { academicContextId, timetableVersionId, assignmentPlan, generationSeed, options } = req.body || {};

    const result = await solveAndPersistTimetable(
      {
        academicContextId,
        timetableVersionId,
        assignmentPlan,
        generationSeed,
        options,
      },
      req.user || {}
    );

    if (!result.success) {
      return errorResponse(res, result.message || 'Timetable generation failed.', 409, result.code || 'GENERATION_FAILED', {
        metrics: result.metrics,
        diagnostics: result.diagnostics,
      });
    }

    return successResponse(res, result, 201);
  } catch (error) {
    if (error instanceof ConstraintBuilderError || error.name === 'ConstraintBuilderError') {
      const codeToStatus = {
        CONTEXT_NOT_FOUND: 404,
        COURSE_NOT_FOUND: 404,
        FACULTY_NOT_FOUND: 404,
        VERSION_NOT_FOUND: 404,
        INVALID_CONTEXT: 400,
        CONTEXT_INACTIVE: 400,
        INVALID_COHORT_YEAR: 400,
        NO_COURSES_FOUND: 404,
        HOD_ALLOCATION_REQUIRED: 409,
        HOD_ALLOCATION_CONFLICT: 409,
        HOD_FACULTY_MISMATCH: 409,
        COURSE_SEMESTER_MISMATCH: 409,
        ELECTIVE_SELECTION_REQUIRED: 409,
        VERSION_LOCKED: 409,
        FACULTY_INACTIVE: 409,
      };
      const statusCode = codeToStatus[error.code] || 400;
      return errorResponse(res, error.message, statusCode, error.code, error.details);
    }
    next(error);
  }
}

/**
 * Get TC timetable design context
 * GET /api/timetable/design-context/:academicContextId
 *
 * Phase 3: Returns the authoritative design dataset for the TimeTable
 * Coordinator screen — courses, HOD-approved faculty, allocation status,
 * readiness, and current version info.  Read-only; never mutates data.
 */
async function getDesignContext(req, res, next) {
  try {
    const { academicContextId } = req.params;

    const result = await getTCTimetableDesignContext(academicContextId);

    if (!result.success) {
      return errorResponse(res, result.message, result.statusCode, result.code);
    }

    return successResponse(res, result.data);
  } catch (error) {
    next(error);
  }
}

/**
 * Generate timetable from TC Design Context (Phase 4)
 * POST /api/timetable/generate-from-context
 *
 * Uses the Phase 3 TC Design Context for authoritative, batched data
 * resolution.  The solver derives course list, faculty assignments,
 * and period counts entirely from HOD-approved allocations — no frontend
 * override is possible.
 *
 * Body: { academicContextId, timetableVersionId?, assignmentPlan?, generationSeed?, options? }
 */
async function generateFromDesignContext(req, res, next) {
  try {
    const { academicContextId, timetableVersionId, assignmentPlan, generationSeed, options } = req.body || {};

    if (!academicContextId) {
      return errorResponse(res, 'academicContextId is required.', 400, 'INVALID_CONTEXT');
    }

    const result = await solveFromDesignContext(
      {
        academicContextId,
        timetableVersionId,
        assignmentPlan,
        generationSeed,
        options,
      },
      req.user || {}
    );

    if (!result.success) {
      return errorResponse(res, result.message || 'Timetable generation failed.', 409, result.code || 'GENERATION_FAILED', {
        metrics: result.metrics,
        diagnostics: result.diagnostics,
        designContext: result.designContext,
      });
    }

    return successResponse(res, result, 201);
  } catch (error) {
    if (error instanceof ConstraintBuilderError || error.name === 'ConstraintBuilderError') {
      const codeToStatus = {
        CONTEXT_NOT_FOUND: 404,
        COURSE_NOT_FOUND: 404,
        FACULTY_NOT_FOUND: 404,
        VERSION_NOT_FOUND: 404,
        INVALID_CONTEXT: 400,
        CONTEXT_INACTIVE: 400,
        INVALID_COHORT_YEAR: 400,
        NO_COURSES_FOUND: 404,
        HOD_ALLOCATION_REQUIRED: 409,
        HOD_ALLOCATION_CONFLICT: 409,
        HOD_FACULTY_MISMATCH: 409,
        COURSE_SEMESTER_MISMATCH: 409,
        ELECTIVE_SELECTION_REQUIRED: 409,
        VERSION_LOCKED: 409,
        FACULTY_INACTIVE: 409,
        ALLOCATION_INCOMPLETE: 409,
        ASSIGNMENT_PLAN_INVALID: 400,
        TIMETABLE_VERSION_CONTEXT_MISMATCH: 409,
        DESIGN_CONTEXT_ERROR: 400,
      };
      const statusCode = codeToStatus[error.code] || 400;
      return errorResponse(res, error.message, statusCode, error.code, error.details);
    }
    next(error);
  }
}

/**
 * Get 35-period weekly capacity status for an academic context (and optional version)
 * GET /api/timetable/period-cap/:academicContextId?versionId=...
 */
async function getPeriodCap(req, res, next) {
  try {
    const { academicContextId } = req.params;
    const { versionId } = req.query;

    const context = await AcademicContext.findById(academicContextId);
    if (!context) {
      return errorResponse(res, 'Academic context not found', 404, 'NOT_FOUND');
    }

    let version = null;
    if (versionId) {
      version = await TimetableVersion.findById(versionId);
      if (!version) {
        return errorResponse(res, 'Timetable version not found', 404, 'VERSION_NOT_FOUND');
      }
      const versionOwnsContext = version.academicContextId
        ? version.academicContextId.toString() === context._id.toString()
        : await _versionBelongsToContext(version, context);
      if (!versionOwnsContext) {
        return errorResponse(
          res,
          `Timetable version '${versionId}' does not belong to academic context '${academicContextId}'.`,
          409,
          'TIMETABLE_VERSION_CONTEXT_MISMATCH'
        );
      }
    } else {
      // Pick the latest version anchored to this context (prefer active working or published)
      version = await TimetableVersion.findOne({
        academicContextId: context._id,
        status: { $in: ['GENERATED', 'DRAFT', 'PENDING_HOD_APPROVAL', 'APPROVED', 'PUBLISHED', 'REJECTED'] },
      }).sort({ updatedAt: -1, createdAt: -1 });
    }

    if (!version) {
      return successResponse(res, {
        academicContextId: context._id,
        timetableVersionId: null,
        status: null,
        ...buildPeriodCapSummary([], WEEKLY_PERIOD_CAPACITY),
      });
    }

    const sessions = await TimetableSession.find({
      timetableVersionId: version._id,
      academicContextId: context._id,
    }).lean();

    const summary = buildPeriodCapSummary(sessions, WEEKLY_PERIOD_CAPACITY);

    return successResponse(res, {
      academicContextId: context._id,
      timetableVersionId: version._id,
      status: version.status,
      ...summary,
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getVersions,
  getVersionById,
  createVersion,
  transitionVersion,
  getFacultyTimetable,
  getClassTimetable,
  getContextStatus,
  getPublishedClassTimetable,
  getReviewMatrix,
  createSession,
  deleteSession,
  solveTimetable,
  getDesignContext,
  getPeriodCap,
  generateFromDesignContext,
};
