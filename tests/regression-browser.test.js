import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildFixturePair, buildFixtureRelease} from '../src/build/fixture-releases.js';
import {readBuild, entryClosure, lazyAssets} from '../src/build/artifacts.js';
import {runRegression, loadValidatedBuild, analyzeRegressionEvidence} from '../src/release/regression.js';
import {compareWithLegacy} from '../src/release/legacy-compare.js';
import {saveRegressionReport, readRegressionReport,
  verifyRegressionReport} from '../src/release/regression-report.js';
import {launchBrowser, executeSample} from '../src/lab/browser.js';
import {validateScenarios} from '../src/lab/scenarios.js';
import {evaluateBuild} from '../src/release/budgets.js';
import {verifyReport} from '../src/release/replay.js';

let workdir;
let pair;
const scenarios = validateScenarios([
  {
    name: 'desk-full-journey',
    orderCount: 120,
    sector: 'culture',
    actions: ['filter', 'detail', 'compare'],
    latencyMs: 15,
    bandwidthKbps: 10000,
    samples: 1,
  },
  {
    name: 'mobile-filter-only',
    orderCount: 300,
    sector: 'industry',
    actions: ['filter'],
    latencyMs: 40,
    bandwidthKbps: 3000,
    cpuRate: 2,
    viewport: {width: 390, height: 844},
    samples: 1,
  },
]);

before(async () => {
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'regression-e2e-'));
  pair = await buildFixturePair(workdir);
});

after(async () => {
  await fs.rm(workdir, {recursive: true, force: true});
});

test('the two local releases are independently valid and genuinely different', async () => {
  const baseline = await readBuild(pair.baseline.root);
  const candidate = await readBuild(pair.candidate.root);
  assert.notEqual(baseline.id, candidate.id);
  // Baseline keeps detail and planning deferred; candidate promotes detail.
  assert.ok(lazyAssets(baseline).some(name => name.includes('detail-capability')));
  assert.ok(!lazyAssets(candidate).some(name => name.includes('detail-capability')));
  assert.equal(entryClosure(candidate).size, entryClosure(baseline).size + 1);
  // Every module carries a source hash independent of the emitted chunk name.
  for (const manifest of [baseline, candidate]) {
    for (const asset of Object.values(manifest.assets)) {
      if (asset.type !== 'script') continue;
      for (const module of asset.modules) {
        assert.match(module.sha256, /^[a-f0-9]{64}$/);
      }
    }
  }
});

test('real Chromium runs the same full and filter-only trajectories against both releases', async () => {
  const {report} = await runRegression({
    baselineRoot: pair.baseline.root,
    candidateRoot: pair.candidate.root,
    scenarios,
    output: workdir,
  });
  assert.equal(report.comparability.comparable, true);
  assert.equal(report.evidence.length, 2);
  for (const side of report.evidence) {
    assert.equal(side.measurements.length, scenarios.length);
  }
  // Functional equivalence on every sample, despite the chunk layout change.
  for (const comparison of report.phaseComparison) {
    assert.equal(comparison.functionalPassed, true);
  }
  // The detail capability source is provably promoted from lazy to initial.
  const promoted = report.lineage.modules
    .filter(module => module.migration === 'lazy-to-initial')
    .map(module => module.source);
  assert.ok(promoted.includes('fixture/detail.js'));
  // The byte-identical formatter is recognised as a rename/move, not an edit.
  const format = report.lineage.modules.find(module => module.source === 'fixture/ui/format.js');
  assert.equal(format.status, 'renamed-content-moved');
  // Whole-package real bytes survive and shared code is never double counted.
  assert.ok(report.lineage.candidate.totalScriptBytes > 0);
  const candidateAttributed = report.lineage.modules
    .reduce((sum, module) => sum + module.candidateRenderedBytes, 0);
  assert.ok(candidateAttributed <= report.lineage.candidate.totalScriptBytes);
});

test('filter-only short trajectory exposes the new startup load step from promoted code', async () => {
  const {report} = await runRegression({
    baselineRoot: pair.baseline.root,
    candidateRoot: pair.candidate.root,
    scenarios,
    output: workdir,
  });
  const short = report.phaseComparison.find(item => item.phases.length === 2);
  const stepChunks = short.newStartupLoadSteps.map(step => step.chunk);
  // The promoted detail chunk is a genuine new startup request even though the
  // short trajectory never opens a detail panel.
  assert.ok(stepChunks.some(name => name.includes('detail-capability')));
  // The edited entry chunk is a repackaging replacement, not a new step.
  const replaced = short.replacedStartupRequests.map(step => step.chunk);
  assert.ok(replaced.some(name => name.includes('page-')));
  // Baseline never requested the detail chunk on this short trajectory.
  const baselineShort = report.evidence[0].measurements
    .find(item => item.scenario === 'mobile-filter-only');
  const lazy = lazyAssets(report.builds.baseline.manifest);
  assert.ok(lazy.every(name => !baselineShort.resources.some(resource => resource.name === name)));
  // Migration summary links the short-path step to the promotion.
  assert.ok(report.migrations.newStartupLoadStepsOnFilterOnly
    .some(step => step.chunk.includes('detail-capability')));
});

test('gzip and execution attribution limits are explicitly reported for shared packages', async () => {
  const {report} = await runRegression({
    baselineRoot: pair.baseline.root,
    candidateRoot: pair.candidate.root,
    scenarios,
    output: workdir,
  });
  const codes = report.lineage.limitations.map(item => item.code);
  assert.ok(codes.includes('shared-package-gzip-unattributable'));
  assert.ok(codes.includes('shared-package-coverage-unattributable'));
  assert.ok(codes.includes('facade-bytes-unattributed'));
  const phaseWithShared = report.phaseComparison
    .flatMap(item => item.phaseComparisons)
    .find(phase => phase.evidenceLimitations.length > 0);
  assert.ok(phaseWithShared);
});

test('regression report persists and re-derives every section from raw evidence', async () => {
  const {report} = await runRegression({
    baselineRoot: pair.baseline.root,
    candidateRoot: pair.candidate.root,
    scenarios,
    output: workdir,
  });
  const location = await saveRegressionReport(workdir, report);
  const reread = await readRegressionReport(path.join(location, 'regression.json'));
  assert.deepEqual(reread, report);
  // Tampering with any derived verdict or analysis is rejected.
  const tampered = structuredClone(report);
  tampered.passed = !tampered.passed;
  assert.throws(() => verifyRegressionReport(tampered), /verdict/);
  const tamperedLineage = structuredClone(report);
  tamperedLineage.lineage.modules[0].migration = 'initial-to-lazy';
  assert.throws(() => verifyRegressionReport(tamperedLineage), /lineage/);
  const tamperedPhase = structuredClone(report);
  tamperedPhase.phaseComparison[0].newStartupLoadSteps.push({chunk: 'fake.js'});
  assert.throws(() => verifyRegressionReport(tamperedPhase), /phase comparison/);
  const tamperedComparability = structuredClone(report);
  tamperedComparability.comparability.comparable = false;
  assert.throws(() => verifyRegressionReport(tamperedComparability), /comparability/);
});

test('a retained schema-1 audit report can be reused as the regression baseline', async () => {
  // Retain a classic schema-1 audit report built from the fixture baseline,
  // mirroring how operations keeps evidence for an already-published release.
  const baselineRoot = path.join(workdir, 'retained-baseline');
  const retainedManifest = await buildFixtureRelease(baselineRoot, 'baseline');
  const browser = await launchBrowser();
  let measurements;
  try {
    measurements = [];
    for (const scenario of scenarios) {
      for (let sample = 1; sample <= scenario.samples; sample++) {
        measurements.push(await executeSample(browser, baselineRoot, scenario, sample));
      }
    }
  } finally {
    await browser.close();
  }
  const retainedResult = evaluateBuild(retainedManifest, scenarios, measurements, {});
  const retainedReport = {
    schema: 1,
    createdAt: new Date().toISOString(),
    results: [retainedResult],
    evidence: [{manifest: retainedManifest, measurements}],
    comparison: null,
    passed: retainedResult.passed,
  };
  // The retained report must itself satisfy the classic evidence verifier.
  assert.deepEqual(verifyReport(structuredClone(retainedReport)), [retainedResult]);
  const legacyReportPath = path.join(workdir, 'retained-report.json');
  await fs.writeFile(legacyReportPath, JSON.stringify(retainedReport));

  const {report} = await compareWithLegacy({
    legacyReport: legacyReportPath,
    candidateRoot: pair.candidate.root,
    output: workdir,
  });
  assert.equal(report.kind, 'legacy-baseline-regression');
  assert.equal(report.comparability.comparable, true);
  // Browser versions must match for a time-based comparison to be allowed.
  assert.equal(report.environment.baselineBrowserVersion,
    report.environment.candidateBrowserVersion);
  for (const comparison of report.phaseComparison) {
    assert.equal(comparison.functionalPassed, true);
  }
  const location = await saveRegressionReport(workdir, report);
  const reread = await readRegressionReport(path.join(location, 'regression.json'));
  assert.deepEqual(reread, report);
});

test('observations under different network conditions are never treated as a regression', async () => {
  // Re-collect the candidate under a deliberately different network condition.
  const mismatchedScenarios = validateScenarios(scenarios.map((scenario, index) =>
    index === 1 ? {...scenario, latencyMs: scenario.latencyMs + 200, bandwidthKbps: 600}
      : scenario));
  const baseline = await loadValidatedBuild(pair.baseline.root);
  const candidate = await loadValidatedBuild(pair.candidate.root);
  const browser = await launchBrowser();
  let baselineMeasurements;
  let candidateMeasurements;
  try {
    baselineMeasurements = [];
    candidateMeasurements = [];
    for (const [index, scenario] of scenarios.entries()) {
      baselineMeasurements.push(await executeSample(browser, pair.baseline.root, scenario, 1));
      candidateMeasurements.push(
        await executeSample(browser, pair.candidate.root, mismatchedScenarios[index], 1));
    }
  } finally {
    await browser.close();
  }
  const report = analyzeRegressionEvidence({
    baseline,
    candidate,
    baselineScenarios: scenarios,
    candidateScenarios: mismatchedScenarios,
    baselineMeasurements,
    candidateMeasurements,
    budgets: {},
  });
  assert.equal(report.comparability.comparable, false);
  assert.ok(report.comparability.warnings
    .some(warning => warning.code === 'non-comparable-scenario-conditions'));
  // No phase regression numbers or functional verdicts are emitted when the
  // gate is closed, so the differing network cannot masquerade as a regression.
  assert.deepEqual(report.phaseComparison, []);
  assert.deepEqual(report.phaseBudgets, []);
  // The static, condition-independent lineage is still available for review.
  assert.ok(report.lineage.modules.some(module => module.migration === 'lazy-to-initial'));
  // A non-comparable report still persists and re-verifies from raw evidence.
  const location = await saveRegressionReport(workdir, report);
  const reread = await readRegressionReport(path.join(location, 'regression.json'));
  assert.deepEqual(reread, report);
});

test('identical build identities are rejected to avoid a meaningless comparison', async () => {
  await assert.rejects(runRegression({
    baselineRoot: pair.baseline.root,
    candidateRoot: pair.baseline.root,
    scenarios,
    output: workdir,
  }), /same release identity/);
  const valid = await loadValidatedBuild(pair.candidate.root);
  assert.equal(valid.manifest.id, pair.candidate.manifest.id);
});
