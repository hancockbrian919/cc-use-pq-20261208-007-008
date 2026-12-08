import path from 'node:path';
import {readBuild} from '../build/artifacts.js';
import {launchBrowser, executeSample} from '../lab/browser.js';
import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets, evaluateBuild} from './budgets.js';
import {assessComparability} from './comparability.js';
import {buildLineage} from './lineage.js';
import {compareReleasesRuntime} from './phase-compare.js';
import {buildMigrationSummary} from './regression-report.js';

// Reads and integrity-checks two independently published build directories.
// Either side may be a split or single package; the manifest hash and every
// on-disk asset are verified before a single request is issued.
export async function loadValidatedBuild(root) {
  const manifest = await readBuild(path.resolve(root));
  return {root: path.resolve(root), manifest};
}

async function runTrajectories(builds, scenarios) {
  const browser = await launchBrowser();
  try {
    // Same interleave discipline as the single-release audit: identical
    // scenario order, fresh cache-disabled context per sample, both releases
    // measured back-to-back so host conditions line up.
    for (const build of builds) build.measurements = [];
    for (const scenario of scenarios) {
      for (let sample = 1; sample <= scenario.samples; sample++) {
        for (const build of builds) {
          build.measurements.push(
            await executeSample(browser, build.root, scenario, sample));
        }
      }
    }
    return browser.version();
  } finally {
    await browser.close();
  }
}

function budgetView(manifest, scenarios, measurements, budgets) {
  return evaluateBuild(manifest, scenarios, measurements, budgets);
}

// Phase budget deltas derived from the existing budget engine's p90 summaries,
// so report and review stay numerically identical to the raw evidence.
function phaseBudgetDeltas(baselineResult, candidateResult) {
  return baselineResult.scenarios.map((baseScenario, index) => {
    const candScenario = candidateResult.scenarios[index];
    const metrics = {};
    for (const [key, baseSummary] of Object.entries(baseScenario.metrics)) {
      const candSummary = candScenario.metrics[key];
      metrics[key] = {
        baselineP90: baseSummary.p90,
        candidateP90: candSummary.p90,
        delta: candSummary.p90 - baseSummary.p90,
        baselineLimit: baseScenario.checks.find(check => check.metric === key)?.limit ?? null,
        candidatePassed: candScenario.checks.find(check => check.metric === key)?.passed ?? null,
      };
    }
    return {scenario: baseScenario.scenario.name, metrics};
  });
}

export async function runRegression({baselineRoot, candidateRoot, scenarios: rawScenarios,
  budgets: rawBudgets, output}) {
  const scenarios = validateScenarios(rawScenarios);
  const budgets = validateBudgets(rawBudgets);
  const baseline = await loadValidatedBuild(baselineRoot);
  const candidate = await loadValidatedBuild(candidateRoot);
  if (baseline.manifest.id === candidate.manifest.id) {
    throw new Error('the two build directories contain the same release identity');
  }
  const builds = [baseline, candidate];
  await runTrajectories(builds, scenarios);
  const report = analyzeRegressionEvidence({
    baseline,
    candidate,
    baselineScenarios: scenarios,
    candidateScenarios: scenarios,
    baselineMeasurements: baseline.measurements,
    candidateMeasurements: candidate.measurements,
    budgets,
    kind: 'release-regression',
  });
  return {report, output};
}

// Pure analysis over already collected evidence. Kept separate from browser
// collection so cross-condition evidence can be fed in to prove the gate
// suppresses regression interpretation rather than crashing the pipeline.
export function analyzeRegressionEvidence({baseline, candidate,
  baselineScenarios, candidateScenarios, baselineMeasurements, candidateMeasurements,
  budgets: rawBudgets, kind = 'release-regression'}) {
  const scenarios = validateScenarios(baselineScenarios);
  validateScenarios(candidateScenarios);
  const budgets = validateBudgets(rawBudgets);
  const browserVersion = baselineMeasurements[0]?.browserVersion ?? null;

  const comparability = assessComparability({
    baselineScenarios: scenarios,
    candidateScenarios: validateScenarios(candidateScenarios),
    baselineEvidence: baselineMeasurements,
    candidateEvidence: candidateMeasurements,
  });

  const baselineResult = budgetView(baseline.manifest, scenarios, baselineMeasurements, budgets);
  const candidateResult = budgetView(candidate.manifest, candidateScenarios,
    candidateMeasurements, budgets);

  const lineage = buildLineage({
    baselineManifest: baseline.manifest,
    candidateManifest: candidate.manifest,
    baselineMeasurements,
    candidateMeasurements,
  });
  const phaseComparison = comparability.comparable
    ? compareReleasesRuntime({
      scenarios,
      baselineManifest: baseline.manifest,
      candidateManifest: candidate.manifest,
      baselineMeasurements,
      candidateMeasurements,
      lineage,
    })
    : [];
  const budgetDeltas = comparability.comparable
    ? phaseBudgetDeltas(baselineResult, candidateResult)
    : [];

  const migrations = buildMigrationSummary(lineage, phaseComparison);
  return {
    schema: 2,
    kind,
    createdAt: new Date().toISOString(),
    environment: {
      browserVersion,
      note: '时间类指标受宿主设备影响；两侧样本在同一浏览器、同一轮次内交错采集。',
    },
    comparability,
    builds: {
      baseline: {root: baseline.root, manifest: baseline.manifest},
      candidate: {root: candidate.root, manifest: candidate.manifest},
    },
    scenarios,
    candidateScenarios: validateScenarios(candidateScenarios),
    budgets,
    results: [baselineResult, candidateResult],
    phaseBudgets: budgetDeltas,
    lineage,
    phaseComparison,
    migrations,
    evidence: [
      {buildId: baseline.manifest.id, root: baseline.root, measurements: baselineMeasurements},
      {buildId: candidate.manifest.id, root: candidate.root, measurements: candidateMeasurements},
    ],
    passed: candidateResult.passed &&
      (comparability.comparable ? phaseComparison.every(item => item.functionalPassed) : true),
  };
}
