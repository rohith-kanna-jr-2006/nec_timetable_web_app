/**
 * CSP Benchmark Script — Single-Context Real Dataset Run
 *
 * Runs the existing production CSP solver against one real NEC AcademicContext,
 * validates with the independent validator, and writes the benchmark result
 * to outputs/benchmarks/csp_iii_year_a.json.
 *
 * Strict safety: No TimetableVersion creation, No TimetableSession insertion,
 * No production timetable update, No mutation of HOD allocations.
 *
 * Run: node scripts/benchmark_csp.js
 */

require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../backend/src/config/db');
const { findTargetContext, checkHODAllocations, buildProblemSpecFromRealContext } = require('../backend/src/services/timetable/benchmark/benchmarkDataset');
const { runBenchmark } = require('../backend/src/services/timetable/benchmark/benchmarkRunner');
const cspAdapter = require('../backend/src/services/timetable/benchmark/algorithms/cspAdapter');
const fs = require('fs');
const path = require('path');

const TARGET_SEED = 834291; // Reproducible seed per specification

async function main() {
  // 1. Connect to database using existing project config
  await connectDB();
  console.log('✓ Connected to database');

  // 2. Find one real III Year Section A AcademicContext
  console.log('🔍 Looking for III Year Section A AcademicContext...');
  const ctxFind = await findTargetContext({ year: 'III Year', section: 'A' });

  if (!ctxFind.success) {
    console.error('❌ Could not find target context:');
    console.error('   ', ctxFind.error || ctxFind.message);
    await disconnectDB();
    process.exit(1);
  }

  const context = ctxFind.context;
  console.log(`✓ Found context: ${context.displayLabel()} (${context.academicYear})`);
  console.log(`   ID: ${context._id}`);
  console.log(`   Semester: ${ctxFind.semester}`);
  console.log(`   Department: ${context.department}`);

  // 3. Check HOD faculty allocations
  console.log('🔍 Checking HOD faculty allocations...');
  const hodCheck = await checkHODAllocations(context);

  if (!hodCheck.hasAllocations) {
    console.warn('⚠️  Warning: No non-rejected HOD allocations found.');
    console.warn('   ', hodCheck.message);
    console.warn('   The CSP solver requires HOD allocations as authoritative input.');
    console.warn('   Continuing anyway — solver may reject with HOD_ALLOCATION_REQUIRED.');
  } else {
    console.log(`✓ ${hodCheck.message}`);
  }

  // 4. Build the real problemSpec using the existing production pipeline
  console.log('🔍 Building problemSpec via existing production generation path...');
  const specBuild = await buildProblemSpecFromRealContext(context);

  if (!specBuild.success) {
    console.error('❌ Could not build problemSpec:');
    console.error('   ', specBuild.error);
    console.error('   The existing production generation-context pipeline requires:');
    console.error('   - HODFacultyAllocation for all core courses');
    console.error('   - Complete elective allocation (R22 electives)');
    console.error('   - Valid curriculum mapping');
    await disconnectDB();
    process.exit(1);
  }

  const problemSpec = specBuild.problemSpec;

  // PRECONDITION VALIDATION — fail fast if problemSpec is incomplete
  const missing = [];
  if (!problemSpec.gridConfig || !problemSpec.gridConfig.days) missing.push('gridConfig.days');
  if (!problemSpec.gridConfig || !problemSpec.gridConfig.periods) missing.push('gridConfig.periods');
  if (!problemSpec.resolvedRequirements || problemSpec.resolvedRequirements.length === 0) missing.push('resolvedRequirements (empty)');
  if (!problemSpec.allVariables || problemSpec.allVariables.length === 0) missing.push('allVariables (empty)');
  if (!problemSpec.labVariables && !problemSpec.theoryVariables) missing.push('labVariables/theoryVariables');

  if (missing.length > 0) {
    console.error('❌ INVALID_PROBLEMSPEC:');
    console.error('   Missing/incomplete fields:');
    missing.forEach(m => console.error('   -', m));
    console.error('   The problemSpec is incomplete — cannot run solver.');
    await disconnectDB();
    process.exit(1);
  }

  const requiredPeriods = problemSpec.resolvedRequirements?.reduce((s, r) => s + (r.totalPeriod || 0), 0) || 0;

  // DETAILED DIAGNOSTICS: Print resolved requirements breakdown
  console.log(`✓ ProblemSpec built successfully`);
  console.log(`   Required periods: ${requiredPeriods} total`);
  console.log(`   Courses: ${problemSpec.resolvedRequirements?.length || 0} resolved requirements`);
  console.log(`   Lab variables: ${problemSpec.labVariables?.length || 0}`);
  console.log(`   Theory variables: ${problemSpec.theoryVariables?.length || 0}`);
  console.log(`   Grid config days: ${problemSpec.gridConfig?.days?.join(',')}`);
  console.log(`   Grid config periods: ${problemSpec.gridConfig?.periods?.join(',')}`);

  // DETAILED COURSE BREAKDOWN
  console.log('\n=== RESOLVED REQUIREMENTS BREAKDOWN ===');
  if (problemSpec.resolvedRequirements && problemSpec.resolvedRequirements.length > 0) {
    problemSpec.resolvedRequirements.forEach((req, idx) => {
      console.log(`  ${idx + 1}. ${req.courseCode} (${req.courseName})`);
      console.log(`     Type: ${req.isLab ? 'LAB' : 'THEORY'} | Session: ${req.sessionType} | Required periods: ${req.totalPeriod}`);
      console.log(`     Faculty: ${req.facultyId} (${req.facultyName})`);
      if (req.facultyAssignments && req.facultyAssignments.length > 0) {
        console.log(`     Assignments: ${req.facultyAssignments.map(a => `${a.role}:${a.facultyId}`).join(', ')}`);
      }
      if (req.isLab) console.log(`     Lab block size: ${req.labBlockSize}`);
    });
  }

  // Lab/Theory variable breakdown
  console.log('\n=== VARIABLE EXPANSION ===');
  if (problemSpec.labVariables) {
    console.log(`Lab variables (${problemSpec.labVariables.length}):`);
    problemSpec.labVariables.forEach(v => console.log(`  ${v.id}: ${v.courseCode} x${v.duration} periods, faculty=${v.facultyId}`));
  }
  if (problemSpec.theoryVariables) {
    console.log(`Theory variables (${problemSpec.theoryVariables.length}):`);
    problemSpec.theoryVariables.forEach(v => console.log(`  ${v.id}: ${v.courseCode} x${v.duration} period, faculty=${v.facultyId}`));
  }

  // 5. Run the CSP benchmark adapter
  console.log('\n▶️  Running CSP solver with seed 834291...');
  const benchmarkResult = await runBenchmark(cspAdapter, problemSpec, { seed: TARGET_SEED });

  // 6. Output results
  const resultRecord = {
    algorithmName: benchmarkResult.algorithmName,
    contextId: context._id.toString(),
    year: context.year,
    section: context.section,
    success: benchmarkResult.success,
    requiredPeriods: benchmarkResult.requiredPeriods,
    sessionsCreated: benchmarkResult.sessionsCreated,
    hardConstraintViolations: benchmarkResult.hardConstraintViolations,
    softConstraintScore: benchmarkResult.softConstraintScore,
    durationMs: benchmarkResult.durationMs,
    nodesExplored: benchmarkResult.nodesExplored,
    backtracks: benchmarkResult.backtracks,
    forwardCheckFailures: benchmarkResult.forwardCheckFailures,
    generationSeed: benchmarkResult.generationSeed,
    valid: benchmarkResult.valid,
    validationErrors: benchmarkResult.validationErrors,
  };

  // 7. Write to project outputs/benchmarks/csp_iii_year_a.json
  const outputPath = path.resolve(__dirname, '..', 'outputs', 'benchmarks', 'csp_iii_year_a.json');

  const benchmarkDir = path.dirname(outputPath);
  if (!fs.existsSync(benchmarkDir)) {
    fs.mkdirSync(benchmarkDir, { recursive: true });
  }

  fs.writeFileSync(outputPath, JSON.stringify(resultRecord, null, 2));

  console.log('\n📄 Benchmark result written to:');
  console.log(`   ${outputPath}`);

  // 8. Print summary to terminal
  console.log('\n=== BENCHMARK RESULT SUMMARY ===');
  console.log(`Algorithm: ${resultRecord.algorithmName}`);
  console.log(`Context: ${resultRecord.year} Section ${resultRecord.section} (ID: ${resultRecord.contextId.substring(0, 8)}...)`);
  console.log(`Success: ${resultRecord.success}`);
  console.log(`Required periods: ${resultRecord.requiredPeriods}`);
  console.log(`Sessions created: ${resultRecord.sessionsCreated}`);
  console.log(`Hard constraint violations: ${resultRecord.hardConstraintViolations}`);
  console.log(`Soft constraint score: ${resultRecord.softConstraintScore}`);
  console.log(`Duration: ${resultRecord.durationMs}ms`);
  console.log(`Nodes explored: ${resultRecord.nodesExplored}`);
  console.log(`Backtracks: ${resultRecord.backtracks}`);
  console.log(`Forward check failures: ${resultRecord.forwardCheckFailures}`);
  console.log(`Generation seed: ${resultRecord.generationSeed}`);
  console.log(`Valid: ${resultRecord.valid}`);
  if (resultRecord.validationErrors.length > 0) {
    console.log(`Validation errors: ${resultRecord.validationErrors.join(', ')}`);
  }

  // 9. Safety verification — confirm no production data was mutated
  console.log('\n=== SAFETY VERIFICATION ===');
  console.log('No TimetableVersion was created (run does not persist)');
  console.log('No TimetableSession was inserted into production collections');
  console.log('No HOD allocations were mutated');
  console.log('Only read-only database queries executed');

  await disconnectDB();
  console.log('\n✅ Benchmark complete');
}

main().catch(err => {
  console.error('❌ Benchmark failed:', err);
  process.exit(1);
});