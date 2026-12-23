/**
 * CSP Multi-Context Baseline Benchmark — All Active CSE Contexts
 *
 * Runs the existing production CSP solver against ALL active CSE AcademicContexts,
 * validates with the independent validator, and writes aggregate results.
 *
 * Strict safety: No TimetableVersion creation, No TimetableSession insertion,
 * No production timetable update, No mutation of HOD allocations.
 *
 * Run: node scripts/benchmark_csp_all.js
 */

require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../backend/src/config/db');
const AcademicContext = require('../backend/src/models/AcademicContext');
const { buildProblemSpecFromRealContext } = require('../backend/src/services/timetable/benchmark/benchmarkDataset');
const { runBenchmark } = require('../backend/src/services/timetable/benchmark/benchmarkRunner');
const cspAdapter = require('../backend/src/services/timetable/benchmark/algorithms/cspAdapter');
const fs = require('fs');
const path = require('path');

const TARGET_SEED = 834291; // Reproducible seed per specification
const BENCHMARK_RUNS = 2; // Run twice for reproducibility check

async function runSingleContextBenchmark(context, contextIndex, totalContexts) {
  console.log(`\n[${contextIndex}/${totalContexts}] ${context.year} Section ${context.section} (${context.semester})`);

  // Build problemSpec
  const specBuild = await buildProblemSpecFromRealContext(context);

  if (!specBuild.success) {
    return {
      algorithmName: 'CSP',
      contextId: context._id.toString(),
      year: context.year,
      section: context.section,
      semester: context.semester,
      success: false,
      requiredPeriods: 0,
      sessionsCreated: 0,
      hardConstraintViolations: 0,
      softConstraintScore: null,
      durationMs: 0,
      nodesExplored: 0,
      backtracks: 0,
      forwardCheckFailures: 0,
      generationSeed: TARGET_SEED,
      valid: false,
      validationErrors: ['INVALID_PROBLEMSPEC'],
      failureReason: specBuild.error || 'ProblemSpec build failed',
    };
  }

  const problemSpec = specBuild.problemSpec;

  // Precondition validation
  const missing = [];
  if (!problemSpec.gridConfig || !problemSpec.gridConfig.days) missing.push('gridConfig.days');
  if (!problemSpec.gridConfig || !problemSpec.gridConfig.periods) missing.push('gridConfig.periods');
  if (!problemSpec.resolvedRequirements || problemSpec.resolvedRequirements.length === 0) missing.push('resolvedRequirements (empty)');
  if (!problemSpec.allVariables || problemSpec.allVariables.length === 0) missing.push('allVariables (empty)');

  if (missing.length > 0) {
    return {
      algorithmName: 'CSP',
      contextId: context._id.toString(),
      year: context.year,
      section: context.section,
      semester: context.semester,
      success: false,
      requiredPeriods: 0,
      sessionsCreated: 0,
      hardConstraintViolations: 0,
      softConstraintScore: null,
      durationMs: 0,
      nodesExplored: 0,
      backtracks: 0,
      forwardCheckFailures: 0,
      generationSeed: TARGET_SEED,
      valid: false,
      validationErrors: ['INVALID_PROBLEMSPEC'],
      failureReason: `INVALID_PROBLEMSPEC: ${missing.join(', ')}`,
    };
  }

  // Run benchmark
  const benchmarkResult = await runBenchmark(cspAdapter, problemSpec, { seed: TARGET_SEED });

  return {
    algorithmName: benchmarkResult.algorithmName,
    contextId: context._id.toString(),
    year: context.year,
    section: context.section,
    semester: context.semester,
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
    failureReason: benchmarkResult.valid ? null : 'VALIDATION_FAIL',
  };
}

function classifyFailure(result) {
  if (result.validationErrors.includes('INVALID_PROBLEMSPEC')) return 'INVALID_PROBLEMSPEC';
  if (result.validationErrors.includes('UNSATISFIABLE_CONSTRAINTS')) return 'UNSATISFIABLE';
  if (result.validationErrors.includes('SEARCH_LIMIT_REACHED')) return 'SEARCH_LIMIT_REACHED';
  if (result.validationErrors.includes('VALIDATION_FAIL')) return 'VALIDATION_FAIL';
  if (result.failureReason === 'INVALID_PROBLEMSPEC') return 'INVALID_PROBLEMSPEC';
  if (result.failureReason === 'DATA_INCOMPLETE') return 'DATA_INCOMPLETE';
  return 'OTHER';
}

function printResultsTable(results) {
  console.log('\n=== PER-CONTEXT RESULTS ===');
  console.log('Context | Year | Section | Required | Sessions | Valid | Violations | SoftScore | Duration | Nodes | Backtracks');
  console.log('--------|------|---------|----------|----------|-------|------------|-----------|----------|-------|-----------');

  for (const r of results) {
    const softScore = r.softConstraintScore !== null ? r.softConstraintScore.toFixed(2) : 'N/A';
    console.log(`${r.year} ${r.section} | ${r.year} | ${r.section} | ${r.requiredPeriods} | ${r.sessionsCreated} | ${r.valid ? '✓' : '✗'} | ${r.hardConstraintViolations} | ${softScore} | ${r.durationMs}ms | ${r.nodesExplored} | ${r.backtracks}`);
  }
}

function printAggregateSummary(results) {
  const successful = results.filter(r => r.success);
  const failed = results.filter(r => !r.success);

  const totalRequired = results.reduce((sum, r) => sum + r.requiredPeriods, 0);
  const totalSessions = results.reduce((sum, r) => sum + r.sessionsCreated, 0);
  const totalViolations = results.reduce((sum, r) => sum + r.hardConstraintViolations, 0);
  const avgDuration = results.length > 0 ? (results.reduce((sum, r) => sum + r.durationMs, 0) / results.length).toFixed(0) : 0;
  const maxDuration = results.length > 0 ? Math.max(...results.map(r => r.durationMs)) : 0;
  const avgNodes = results.length > 0 ? (results.reduce((sum, r) => sum + r.nodesExplored, 0) / results.length).toFixed(1) : 0;
  const avgBacktracks = results.length > 0 ? (results.reduce((sum, r) => sum + r.backtracks, 0) / results.length).toFixed(1) : 0;
  const avgForwardFailures = results.length > 0 ? (results.reduce((sum, r) => sum + r.forwardCheckFailures, 0) / results.length).toFixed(1) : 0;
  const avgSoftScore = results.length > 0 ? (results.reduce((sum, r) => sum + (r.softConstraintScore || 0), 0) / results.length).toFixed(2) : 'N/A';
  const totalViolationsAll = totalViolations;
  const allValid = results.every(r => r.valid);

  const summary = {
    totalContexts: results.length,
    successfulContexts: successful.length,
    failedContexts: failed.length,
    successRate: (successful.length / results.length * 100).toFixed(1) + '%',
    totalRequiredPeriods: totalRequired,
    totalSessionsCreated: totalSessions,
    averageDurationMs: parseInt(avgDuration),
    maxDurationMs: maxDuration,
    averageNodesExplored: parseFloat(avgNodes),
    averageBacktracks: parseFloat(avgBacktracks),
    averageForwardCheckFailures: parseFloat(avgForwardFailures),
    averageSoftConstraintScore: parseFloat(avgSoftScore),
    totalHardConstraintViolations: totalViolationsAll,
    allValid,
  };

  console.log('\n=== AGGREGATE SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));

  if (failed.length > 0) {
    console.log('\n=== FAILED CONTEXTS ===');
    for (const f of failed) {
      console.log(`  ${f.year} ${f.section}: ${classifyFailure(f)} — ${f.failureReason || f.validationErrors.join(', ')}`);
    }
  }

  return summary;
}

function checkReproducibility(run1Results, run2Results) {
  console.log('\n=== REPRODUCIBILITY CHECK ===');

  let allMatch = true;
  for (let i = 0; i < run1Results.length; i++) {
    const r1 = run1Results[i];
    const r2 = run2Results[i];

    const fields = [
      'success', 'requiredPeriods', 'sessionsCreated', 'hardConstraintViolations',
      'softConstraintScore', 'nodesExplored', 'backtracks', 'validationErrors'
    ];

    let match = true;
    for (const field of fields) {
      if (field === 'softConstraintScore') {
        if (Math.abs((r1[field] || 0) - (r2[field] || 0)) > 0.001) {
          console.log(`  MISMATCH ${r1.year} ${r1.section}: ${field} = ${r1[field]} vs ${r2[field]}`);
          match = false;
        }
      } else if (field === 'validationErrors') {
        if (JSON.stringify(r1[field].sort()) !== JSON.stringify(r2[field].sort())) {
          console.log(`  MISMATCH ${r1.year} ${r1.section}: ${field} = ${JSON.stringify(r1[field])} vs ${JSON.stringify(r2[field])}`);
          match = false;
        }
      } else if (r1[field] !== r2[field]) {
        console.log(`  MISMATCH ${r1.year} ${r1.section}: ${field} = ${r1[field]} vs ${r2[field]}`);
        match = false;
      }
    }

    if (match) {
      console.log(`  ✓ ${r1.year} ${r1.section}: IDENTICAL`);
    } else {
      allMatch = false;
    }
  }

  if (allMatch) {
    console.log('\n✅ REPRODUCIBILITY: ALL CONTEXTS MATCH ACROSS BOTH RUNS');
  } else {
    console.log('\n❌ REPRODUCIBILITY: SOME CONTEXTS DIFFER');
  }

  return allMatch;
}

async function main() {
  await connectDB();
  console.log('✓ Connected to database');

  // 1. Load ALL active CSE AcademicContexts
  console.log('🔍 Loading all active CSE AcademicContexts...');
  const allContexts = await AcademicContext.find({
    department: 'CSE',
    status: 'ACTIVE',
  }).sort({ year: 1, section: 1 });

  console.log(`✓ Found ${allContexts.length} active CSE contexts:`);
  allContexts.forEach((c, i) => {
    console.log(`  ${i + 1}. ${c.year} Section ${c.section} (${c.semester}) — ID: ${c._id}`);
  });

  // Report if count differs from expected 12
  const expectedCount = 12;
  if (allContexts.length !== expectedCount) {
    console.log(`\n⚠️  Context count differs from expected ${expectedCount}: found ${allContexts.length}`);
  }

  // Run BENCHMARK_RUNS times for reproducibility
  const allRuns = [];

  for (let run = 1; run <= BENCHMARK_RUNS; run++) {
    console.log(`\n{'='.repeat(60)}`);
    console.log(`BENCHMARK RUN ${run}/${BENCHMARK_RUNS}`);
    console.log(`${'='.repeat(60)}`);

    const runResults = [];

    for (let i = 0; i < allContexts.length; i++) {
      const result = await runSingleContextBenchmark(allContexts[i], i + 1, allContexts.length);
      runResults.push(result);
    }

    allRuns.push(runResults);

    // Print run summary
    const runSummary = printAggregateSummary(runResults);
    console.log(`\nRun ${run} Summary: ${runSummary.successfulContexts}/${runSummary.totalContexts} successful (${runSummary.successRate})`);
  }

  // Reproducibility check
  if (BENCHMARK_RUNS >= 2) {
    checkReproducibility(allRuns[0], allRuns[1]);
  }

  // Use first run results for final output
  const finalResults = allRuns[0];
  const aggregateSummary = printAggregateSummary(finalResults);

  // Write combined output
  const output = {
    metadata: {
      timestamp: new Date().toISOString(),
      seed: TARGET_SEED,
      totalContexts: finalResults.length,
      benchmarkRuns: BENCHMARK_RUNS,
      reproducible: BENCHMARK_RUNS >= 2 ? checkReproducibility(allRuns[0], allRuns[1]) : false,
    },
    contexts: finalResults,
    aggregate: aggregateSummary,
    reproducibility: BENCHMARK_RUNS >= 2 ? { allMatch: checkReproducibility(allRuns[0], allRuns[1]) } : null,
  };

  // Write to outputs/benchmarks/csp_all_contexts.json
  const outputPath = path.resolve(__dirname, '..', 'outputs', 'benchmarks', 'csp_all_contexts.json');
  const benchmarkDir = path.dirname(outputPath);
  if (!fs.existsSync(benchmarkDir)) {
    fs.mkdirSync(benchmarkDir, { recursive: true });
  }

  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2));

  console.log('\n📄 Full results written to:');
  console.log(`   ${outputPath}`);

  // Print final table
  console.log('\n=== FINAL RESULTS TABLE ===');
  console.log('Context | Year | Section | Required | Sessions | Valid | Violations | SoftScore | Duration | Nodes | Backtracks');
  console.log('--------|------|---------|----------|----------|-------|------------|-----------|----------|-------|-----------');
  for (const r of finalResults) {
    const softScore = r.softConstraintScore !== null ? r.softConstraintScore.toFixed(2) : 'N/A';
    console.log(`${r.year} ${r.section} | ${r.year} | ${r.section} | ${r.requiredPeriods} | ${r.sessionsCreated} | ${r.valid ? '✓' : '✗'} | ${r.hardConstraintViolations} | ${softScore} | ${r.durationMs}ms | ${r.nodesExplored} | ${r.backtracks}`);
  }

  await disconnectDB();
  console.log('\n✅ Multi-context benchmark complete');
}

main().catch(err => {
  console.error('❌ Multi-context benchmark failed:', err);
  process.exit(1);
});