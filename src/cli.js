import {promises as fs} from 'node:fs';
import {parseArgs} from 'node:util';
import path from 'node:path';
import {auditMarket} from './release/audit.js';
import {buildMarket, buildSummary} from './build/artifacts.js';
import {buildFixturePair} from './build/fixture-releases.js';
import {serveBuild} from './lab/server.js';
import {defaultScenarios, validateScenario} from './lab/scenarios.js';
import {formatReport} from './release/report.js';
import {readReport, reevaluateReport} from './release/replay.js';
import {runRegression} from './release/regression.js';
import {compareWithLegacy} from './release/legacy-compare.js';
import {saveRegressionReport, readRegressionReport,
  formatRegressionReport} from './release/regression-report.js';

const {positionals, values} = parseArgs({
  allowPositionals: true,
  options: {
    variant: {type: 'string'},
    output: {type: 'string'},
    config: {type: 'string'},
    build: {type: 'string'},
    report: {type: 'string'},
    baseline: {type: 'string'},
    candidate: {type: 'string'},
  },
});

async function loadConfig(configPath) {
  return configPath ? JSON.parse(await fs.readFile(configPath, 'utf8')) : {};
}

async function run() {
  const [command] = positionals;
  if (positionals.length !== 1) {
    throw new Error('expected build, serve, audit, review, fixtures, regression, compare-legacy or review-regression');
  }
  if (command === 'build') {
    const variant = values.variant ?? 'split';
    const manifest = await buildMarket(values.output ?? 'dist/' + variant, variant);
    console.log(JSON.stringify(buildSummary(manifest), null, 2));
  } else if (command === 'serve') {
    const root = values.build ?? 'dist/split';
    const server = await serveBuild(root, validateScenario(defaultScenarios[0]));
    console.log(server.origin);
    const shutdown = async () => { await server.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } else if (command === 'audit') {
    const config = await loadConfig(values.config);
    const {report, location} = await auditMarket({
      scenarios: config.scenarios ?? defaultScenarios,
      budgets: config.budgets,
      variants: values.variant ? [values.variant] : undefined,
      output: values.output ?? 'reports',
    });
    console.log(formatReport(report));
    console.log('Report saved to ' + location);
    if (!report.passed) process.exitCode = 2;
  } else if (command === 'review') {
    if (!values.report) throw new Error('report path required');
    const stored = await readReport(values.report);
    const config = values.config ? await loadConfig(values.config) : null;
    const result = config ? reevaluateReport(stored, config.budgets) : stored;
    console.log(formatReport(result));
    if (!result.passed) process.exitCode = 2;
  } else if (command === 'fixtures') {
    // Produces the two genuinely different local releases used for regression.
    const directory = path.resolve(values.output ?? 'releases');
    const pair = await buildFixturePair(directory);
    console.log(JSON.stringify({
      baseline: pair.baseline.root,
      baselineId: pair.baseline.manifest.id,
      candidate: pair.candidate.root,
      candidateId: pair.candidate.manifest.id,
    }, null, 2));
  } else if (command === 'regression') {
    if (!values.baseline || !values.candidate) {
      throw new Error('regression requires --baseline and --candidate build directories');
    }
    const config = await loadConfig(values.config);
    const {report} = await runRegression({
      baselineRoot: values.baseline,
      candidateRoot: values.candidate,
      scenarios: config.scenarios ?? defaultRegressionScenarios,
      budgets: config.budgets,
      output: values.output ?? 'reports',
    });
    const location = await saveRegressionReport(values.output ?? 'reports', report);
    console.log(formatRegressionReport(report));
    console.log('Regression report saved to ' + location);
    if (!report.passed) process.exitCode = 2;
  } else if (command === 'compare-legacy') {
    if (!values.report || !values.build) {
      throw new Error('compare-legacy requires --report <old audit report> and --build <candidate directory>');
    }
    const config = await loadConfig(values.config);
    const {report} = await compareWithLegacy({
      legacyReport: values.report,
      candidateRoot: values.build,
      budgets: config.budgets,
      output: values.output ?? 'reports',
    });
    const location = await saveRegressionReport(values.output ?? 'reports', report);
    console.log(formatRegressionReport(report));
    console.log('Regression report saved to ' + location);
    if (!report.passed) process.exitCode = 2;
  } else if (command === 'review-regression') {
    if (!values.report) throw new Error('regression report path required');
    const target = path.resolve(values.report);
    const reportPath = (await fs.stat(target)).isDirectory()
      ? path.join(target, 'regression.json')
      : target;
    const report = await readRegressionReport(reportPath);
    console.log(formatRegressionReport(report));
    if (!report.passed) process.exitCode = 2;
  } else {
    throw new Error('unknown command ' + command);
  }
}

// Full trajectory (filter, detail, compare) plus the filter-only short path so
// a promotion from lazy to initial is visible as a new startup load step even
// when the later capabilities are never opened.
export const defaultRegressionScenarios = [
  {
    name: 'desk-full-journey',
    orderCount: 240,
    sector: 'culture',
    actions: ['filter', 'detail', 'compare'],
    latencyMs: 20,
    bandwidthKbps: 10000,
    cpuRate: 1,
    samples: 2,
  },
  {
    name: 'mobile-filter-only',
    orderCount: 1200,
    sector: 'industry',
    actions: ['filter'],
    latencyMs: 90,
    bandwidthKbps: 1800,
    cpuRate: 3,
    viewport: {width: 390, height: 844},
    samples: 2,
  },
];

run().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
