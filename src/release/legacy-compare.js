import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets, evaluateBuild} from './budgets.js';
import {loadValidatedBuild} from './regression.js';
import {assessScenarioSets, assessRuntimeEvidence} from './comparability.js';
import {loadLegacyBaseline, buildMigrationSummary} from './regression-report.js';
import {launchBrowser, executeSample} from '../lab/browser.js';
import {buildLineage} from './lineage.js';
import {compareReleasesRuntime} from './phase-compare.js';

// Reuses a retained audit report as the baseline. The old evidence is never
// re-run or mutated; it is first re-verified, then a fresh real browsing
// experiment is executed against the new candidate build under the exact
// scenario set the old report used. Any environmental mismatch blocks
// regression interpretation up front.
export async function compareWithLegacy({legacyReport, candidateRoot, output,
  budgets: rawBudgets}) {
  const legacy = await loadLegacyBaseline(legacyReport);
  const baselineScenarios = validateScenarios(legacy.scenarios);
  const budgets = validateBudgets(rawBudgets);
  const candidate = await loadValidatedBuild(candidateRoot);
  if (legacy.manifest.id === candidate.manifest.id) {
    throw new Error('candidate build is identical to the retained baseline');
  }

  const structure = assessScenarioSets(baselineScenarios, baselineScenarios);
  if (!structure.comparable) throw new Error('legacy scenario set is internally inconsistent');

  const browser = await launchBrowser();
  let candidateMeasurements;
  try {
    candidateMeasurements = [];
    for (const scenario of baselineScenarios) {
      for (let sample = 1; sample <= scenario.samples; sample++) {
        candidateMeasurements.push(
          await executeSample(browser, candidate.root, scenario, sample));
      }
    }
  } finally {
    await browser.close();
  }

  const runtime = assessRuntimeEvidence({
    scenarios: baselineScenarios,
    baselineEvidence: legacy.measurements,
    candidateEvidence: candidateMeasurements,
  });
  const comparability = {
    comparable: structure.comparable && runtime.comparable,
    structure,
    runtime,
    warnings: [
      ...(structure.comparable ? [] : [{
        code: 'non-comparable-scenario-conditions',
        message: '保留报告与新实验的网络或终端条件不一致。',
      }]),
      ...(runtime.comparable ? [] : [{
        code: 'non-comparable-runtime-conditions',
        message: '保留报告与新实验的浏览器版本或样本集合不一致，时间类指标不可比较。',
        checks: runtime.checks.filter(check => !check.comparable),
      }]),
    ],
  };

  const baselineResult = evaluateBuild(legacy.manifest, baselineScenarios,
    legacy.measurements, budgets);
  const candidateResult = evaluateBuild(candidate.manifest, baselineScenarios,
    candidateMeasurements, budgets);
  const lineage = buildLineage({
    baselineManifest: legacy.manifest,
    candidateManifest: candidate.manifest,
    baselineMeasurements: legacy.measurements,
    candidateMeasurements,
  });
  const phaseComparison = comparability.comparable
    ? compareReleasesRuntime({
      scenarios: baselineScenarios,
      baselineManifest: legacy.manifest,
      candidateManifest: candidate.manifest,
      baselineMeasurements: legacy.measurements,
      candidateMeasurements,
      lineage,
    })
    : [];
  const phaseBudgets = comparability.comparable
    ? baselineResult.scenarios.map((baseScenario, index) => {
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
    })
    : [];

  const migrations = buildMigrationSummary(lineage, phaseComparison);
  return {
    report: {
      schema: 2,
      kind: 'legacy-baseline-regression',
      createdAt: new Date().toISOString(),
      legacyReport: legacyReport,
      environment: {
        baselineBrowserVersion: legacy.browserVersion,
        candidateBrowserVersion: candidateMeasurements[0].browserVersion,
        note: '基线证据来自保留的审计报告，未重新采集；候选为同轨迹新实验。',
      },
      comparability,
      builds: {
        baseline: {root: legacyReport, manifest: legacy.manifest},
        candidate: {root: candidate.root, manifest: candidate.manifest},
      },
      scenarios: baselineScenarios,
      candidateScenarios: baselineScenarios,
      budgets,
      results: [baselineResult, candidateResult],
      phaseBudgets,
      lineage,
      phaseComparison,
      migrations,
      evidence: [
        {buildId: legacy.manifest.id, root: legacyReport, measurements: legacy.measurements},
        {buildId: candidate.manifest.id, root: candidate.root, measurements: candidateMeasurements},
      ],
      passed: candidateResult.passed &&
        (comparability.comparable ? phaseComparison.every(item => item.functionalPassed) : true),
    },
  };
}
