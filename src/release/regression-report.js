import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateManifest} from '../build/artifacts.js';
import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets, evaluateBuild} from './budgets.js';
import {assessComparability} from './comparability.js';
import {buildLineage} from './lineage.js';
import {compareReleasesRuntime} from './phase-compare.js';
import {readReport as readClassicReport, verifyReport} from './replay.js';

export async function saveRegressionReport(directory, report) {
  await fs.mkdir(directory, {recursive: true});
  const id = randomUUID();
  const stage = await fs.mkdtemp(path.join(directory, '.regression-'));
  const destination = path.join(directory, id);
  try {
    await fs.writeFile(path.join(stage, 'regression.json'),
      JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    await fs.writeFile(path.join(stage, 'summary.txt'),
      formatRegressionReport(report), {flag: 'wx'});
    await fs.rename(stage, destination);
    return destination;
  } finally {
    await fs.rm(stage, {recursive: true, force: true});
  }
}

// Rebuilds every derived section from the raw evidence and manifests so a
// tampered verdict, lineage or phase table is rejected on review.
export function verifyRegressionReport(report) {
  if (report.schema !== 2 ||
      !['release-regression', 'legacy-baseline-regression'].includes(report.kind) ||
      !report.builds || !Array.isArray(report.evidence) || report.evidence.length !== 2) {
    throw new Error('invalid regression report');
  }
  const baselineManifest = validateManifest(report.builds.baseline.manifest);
  const candidateManifest = validateManifest(report.builds.candidate.manifest);
  const scenarios = validateScenarios(report.scenarios);
  const candidateScenarios = validateScenarios(
    report.candidateScenarios ?? report.scenarios);
  const budgets = validateBudgets(report.budgets);
  const [baselineEvidence, candidateEvidence] = report.evidence;
  if (baselineEvidence.buildId !== baselineManifest.id ||
      candidateEvidence.buildId !== candidateManifest.id) {
    throw new Error('regression evidence does not match its build identities');
  }
  // Reuse the single-release evidence validator through the classic verifier
  // shape: each side must internally satisfy all resource/coverage checks.
  const baselineResult = evaluateBuild(baselineManifest, scenarios,
    baselineEvidence.measurements, budgets);
  const candidateResult = evaluateBuild(candidateManifest, candidateScenarios,
    candidateEvidence.measurements, budgets);
  if (!isDeepStrictEqual(baselineResult, report.results[0]) ||
      !isDeepStrictEqual(candidateResult, report.results[1])) {
    throw new Error('regression budget results do not match evidence');
  }
  const comparability = assessComparability({
    baselineScenarios: scenarios,
    candidateScenarios,
    baselineEvidence: baselineEvidence.measurements,
    candidateEvidence: candidateEvidence.measurements,
  });
  if (!isDeepStrictEqual(comparability, report.comparability)) {
    throw new Error('comparability gate does not match evidence');
  }
  const lineage = buildLineage({
    baselineManifest,
    candidateManifest,
    baselineMeasurements: baselineEvidence.measurements,
    candidateMeasurements: candidateEvidence.measurements,
  });
  if (!isDeepStrictEqual(lineage, report.lineage)) {
    throw new Error('lineage analysis does not match evidence');
  }
  let phaseComparison = [];
  if (comparability.comparable) {
    phaseComparison = compareReleasesRuntime({
      scenarios,
      baselineManifest,
      candidateManifest,
      baselineMeasurements: baselineEvidence.measurements,
      candidateMeasurements: candidateEvidence.measurements,
      lineage,
    });
  }
  if (!isDeepStrictEqual(phaseComparison, report.phaseComparison)) {
    throw new Error('phase comparison does not match evidence');
  }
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
  if (!isDeepStrictEqual(phaseBudgets, report.phaseBudgets)) {
    throw new Error('phase budget deltas do not match evidence');
  }
  if (report.migrations &&
      !isDeepStrictEqual(buildMigrationSummary(lineage, phaseComparison), report.migrations)) {
    throw new Error('migration summary does not match evidence');
  }
  const expectedPassed = candidateResult.passed &&
    (comparability.comparable ? phaseComparison.every(item => item.functionalPassed) : true);
  if (expectedPassed !== report.passed) throw new Error('incorrect regression verdict');
  return {baselineResult, candidateResult, comparability, lineage, phaseComparison};
}

// Shared migration summary shape, kept in lockstep with regression.js.
export function buildMigrationSummary(lineage, phaseComparison) {
  const shortTrajectory = phaseComparison.find(item =>
    item.phases.length === 2 && item.phases[1] === 'filter');
  return {
    promotedSources: lineage.modules
      .filter(module => module.migration === 'lazy-to-initial')
      .map(module => ({
        source: module.source,
        status: module.status,
        fromChunk: module.baselineChunk,
        toChunk: module.candidateChunk,
        baselineFirstObservedPhase: module.baselineFirstObservedPhase,
        candidateFirstObservedPhase: module.candidateFirstObservedPhase,
        renderedBytesDelta: module.candidateRenderedBytes - module.baselineRenderedBytes,
      })),
    promotedChunks: [
      ...lineage.chunks
        .filter(chunk => chunk.migration === 'lazy-to-initial')
        .map(chunk => ({
          fromChunk: chunk.baselineChunk,
          toChunk: chunk.candidateChunk,
          relation: chunk.relation,
          gzipBytesDelta: chunk.candidateGzipBytes - chunk.baselineGzipBytes,
          decodedBytesDelta: chunk.candidateBytes - chunk.baselineBytes,
          baselineFirstObservedPhase: chunk.baselineFirstObservedPhase,
          candidateFirstObservedPhase: chunk.candidateFirstObservedPhase,
        })),
      // Edited chunk whose lazy predecessor was removed and whose replacement
      // is a brand-new initial chunk: link the two events through the logical
      // sources they share instead of presenting them as unrelated.
      ...linkPromotionPairs(lineage),
    ],
    renamedSources: lineage.modules
      .filter(module => ['renamed', 'modified-and-renamed', 'renamed-content-moved'].includes(module.status))
      .map(module => ({
        source: module.source,
        baselineSource: module.baselineSource,
        status: module.status,
        baselineChunk: module.baselineChunk,
        candidateChunk: module.candidateChunk,
      })),
    addedSources: lineage.modules.filter(module => module.status === 'added')
      .map(module => ({
        source: module.source,
        chunk: module.candidateChunk,
        eager: module.candidateEager,
        firstObservedPhase: module.candidateFirstObservedPhase,
      })),
    removedSources: lineage.modules.filter(module => module.status === 'removed')
      .map(module => ({source: module.source, chunk: module.baselineChunk})),
    editedSources: lineage.modules
      .filter(module => module.status === 'modified' || module.status === 'modified-and-renamed')
      .map(module => ({
        source: module.source,
        baselineSource: module.baselineSource,
        baselineChunk: module.baselineChunk,
        candidateChunk: module.candidateChunk,
      })),
    newStartupLoadStepsOnFilterOnly: shortTrajectory ? shortTrajectory.newStartupLoadSteps : [],
  };
}

// Pairs a removed lazy chunk with a newly added initial chunk when at least one
// matched module moved from the former into the latter. This captures a
// promotion where an in-place source edit also changes the chunk's hash set
// enough to defeat direct chunk-to-chunk matching.
function linkPromotionPairs(lineage) {
  const removedLazy = lineage.chunks
    .filter(chunk => chunk.relation === 'removed' && chunk.migration === 'lazy-chunk-removed')
    .map(chunk => chunk.baselineChunk);
  const addedInitial = lineage.chunks
    .filter(chunk => chunk.relation === 'added' && chunk.migration === 'new-initial-chunk')
    .map(chunk => chunk.candidateChunk);
  const result = [];
  for (const oldChunk of removedLazy) {
    for (const newChunk of addedInitial) {
      const carried = lineage.modules.filter(module =>
        module.baselineChunk === oldChunk && module.candidateChunk === newChunk);
      if (!carried.length) continue;
      const oldAsset = lineage.baseline;
      const newAsset = lineage.candidate;
      result.push({
        fromChunk: oldChunk,
        toChunk: newChunk,
        relation: 'edited-and-promoted',
        carriedSources: carried.map(module => module.source),
        // Whole-package gzip bytes are not apportioned to the carried sources;
        // report each side's real package size instead of an invented delta.
        baselinePackageGzipBytes: packageGzip(lineage, oldChunk),
        candidatePackageGzipBytes: packageGzip(lineage, newChunk),
        evidenceLimit: '块内源码有修改且经重新打包，gzip 差值无法仅归因于迁移，故并列两侧整包 gzip。',
      });
    }
  }
  return result;
}

function packageGzip(lineage, chunk) {
  const row = lineage.chunks.find(item =>
    item.baselineChunk === chunk || item.candidateChunk === chunk);
  if (!row) return null;
  return row.baselineChunk === chunk ? row.baselineGzipBytes : row.candidateGzipBytes;
}

export async function readRegressionReport(filename) {
  const report = JSON.parse(await fs.readFile(filename, 'utf8'));
  verifyRegressionReport(report);
  return report;
}

// Loads a previously retained audit report (schema 1, one or two results) and
// returns the build/evidence side that can act as a baseline, provided its own
// evidence still verifies.
export async function loadLegacyBaseline(reportPath) {
  const report = await readClassicReport(reportPath);
  verifyReport(report);
  // Prefer the split release when both are present; it is the published shape
  // the operations team retained evidence for.
  const splitIndex = report.results.findIndex(result => result.build.variant === 'split');
  const index = splitIndex === -1 ? 0 : splitIndex;
  const result = report.results[index];
  const evidence = report.evidence[index];
  return {
    manifest: evidence.manifest,
    measurements: evidence.measurements,
    scenarios: result.scenarios.map(item => item.scenario),
    browserVersion: result.scenarios[0].browserVersion,
    source: reportPath,
  };
}

function signed(value, digits = 0) {
  const rounded = Number(value.toFixed(digits));
  return (rounded > 0 ? '+' : '') + rounded;
}

export function formatRegressionReport(report) {
  const lines = [];
  lines.push('发布物回归比较报告（真实 Chromium 浏览实验）', '');
  lines.push('基线发布物: ' + report.builds.baseline.manifest.id.slice(0, 12) +
    ' (' + report.builds.baseline.root + ')');
  lines.push('候选发布物: ' + report.builds.candidate.manifest.id.slice(0, 12) +
    ' (' + report.builds.candidate.root + ')');
  lines.push('浏览器: ' + report.environment.browserVersion);
  lines.push(report.comparability.comparable
    ? '可比性闸门: 通过（同网络/终端/浏览器/轨迹，样本完整）'
    : '可比性闸门: 未通过——下列差异不得自动解释为版本回归');
  for (const warning of report.comparability.warnings) {
    lines.push('  ! ' + warning.message);
  }
  lines.push('');

  const {baseline, candidate} = report.lineage;
  lines.push('一、整包真实字节（保留打包口径，不做估算分摊）');
  lines.push('  基线 脚本解码后 ' + baseline.totalScriptBytes + ' B / gzip ' +
    baseline.totalScriptGzipBytes + ' B；首屏脚本块 ' +
    baseline.initialScriptChunks.length + ' 个，懒加载块 ' + baseline.lazyScriptChunks.length + ' 个');
  lines.push('  候选 脚本解码后 ' + candidate.totalScriptBytes + ' B / gzip ' +
    candidate.totalScriptGzipBytes + ' B；首屏脚本块 ' +
    candidate.initialScriptChunks.length + ' 个，懒加载块 ' + candidate.lazyScriptChunks.length + ' 个');
  lines.push('  整包解码后差值 ' + signed(candidate.totalScriptBytes - baseline.totalScriptBytes) +
    ' B，gzip 差值 ' + signed(candidate.totalScriptGzipBytes - baseline.totalScriptGzipBytes) + ' B');
  lines.push('  逻辑源码可归属字节外的打包门面字节: 基线 ' + baseline.unattributedBytes +
    ' B / 候选 ' + candidate.unattributedBytes + ' B（不计入任何源码）');
  lines.push('');

  lines.push('二、可确认的依赖与逻辑源码迁移');
  const printMigration = (title, items, render) => {
    lines.push(title + '（' + items.length + '）');
    if (!items.length) lines.push('  无');
    for (const item of items) lines.push('  - ' + render(item));
  };
  printMigration('  懒加载提升到首屏的逻辑源码', report.migrations.promotedSources, item =>
    item.source + ' [' + item.status + ']：' + item.fromChunk + ' -> ' + item.toChunk +
    '；基线首次观测阶段=' + String(item.baselineFirstObservedPhase) +
    '，候选=' + String(item.candidateFirstObservedPhase));
  printMigration('  随之提升的整包脚本块', report.migrations.promotedChunks, item => {
    if (item.relation === 'edited-and-promoted') {
      return item.fromChunk + ' -> ' + item.toChunk + '（修改后提升），承载逻辑源码: ' +
        item.carriedSources.join(', ') + '；整包 gzip 基线 ' + item.baselinePackageGzipBytes +
        ' B / 候选 ' + item.candidatePackageGzipBytes + ' B；' + item.evidenceLimit;
    }
    return item.fromChunk + ' -> ' + item.toChunk + '（' + item.relation +
      '），gzip ' + signed(item.gzipBytesDelta) + ' B，解码后 ' + signed(item.decodedBytesDelta) + ' B';
  });
  printMigration('  改名/并入共享包的逻辑源码', report.migrations.renamedSources, item =>
    item.baselineSource + ' -> ' + item.source + '（' + item.status + '）');
  printMigration('  原地修改的逻辑源码（功能回归由第三、四节验证）',
    report.migrations.editedSources, item => item.source);
  printMigration('  新增逻辑源码', report.migrations.addedSources, item =>
    item.source + '（' + (item.eager ? '首屏' : '懒加载') + '，首次观测阶段=' +
    String(item.firstObservedPhase) + '）');
  printMigration('  移除逻辑源码', report.migrations.removedSources, item => item.source);
  lines.push('');

  lines.push('三、按操作阶段的实际预算变化（p90，候选减基线）');
  for (const scenario of report.phaseBudgets) {
    lines.push('  场景 ' + scenario.scenario);
    for (const [metric, values] of Object.entries(scenario.metrics)) {
      lines.push('    ' + metric + ': ' + values.baselineP90 + ' -> ' + values.candidateP90 +
        '（' + signed(values.delta) + '）预算 ' + values.baselineLimit +
        (values.candidatePassed ? ' PASS' : ' FAIL'));
    }
  }
  lines.push('');

  lines.push('四、真实请求、压缩传输与覆盖执行（按阶段）');
  for (const comparison of report.phaseComparison) {
    lines.push('  场景 ' + comparison.scenario + '，轨迹阶段 ' + comparison.phases.join(' -> '));
    for (const phase of comparison.phaseComparisons) {
      lines.push('    [' + phase.phase + '] 请求 ' + phase.baseline.requests.toFixed(1) +
        ' -> ' + phase.candidate.requests.toFixed(1) +
        '；总传输 ' + signed(phase.delta.transferBytes) + ' B' +
        '；脚本 gzip 传输 ' + signed(phase.delta.scriptTransferBytes) + ' B' +
        '；脚本解码后 ' + signed(phase.delta.scriptDecodedBytes) + ' B' +
        '；数据传输 ' + signed(phase.delta.dataTransferBytes) + ' B');
      for (const request of phase.addedScriptRequests) {
        lines.push('      + 新增脚本请求 ' + request.chunk + '（gzip ' + request.gzipBytes +
          ' B）含逻辑源码: ' + request.containsSources.join(', '));
      }
      for (const request of phase.removedScriptRequests) {
        lines.push('      - 消失脚本请求 ' + request.chunk + '（gzip ' + request.gzipBytes + ' B）');
      }
      for (const coverage of phase.coverage) {
        if (coverage.candidateUsedUnits === null) continue;
        const suffix = coverage.note ? '（' + coverage.note + '）' : '';
        const paired = coverage.baselineEquivalent
          ? coverage.baselineUsedUnits + ' -> ' + coverage.candidateUsedUnits + ' UTF-16 单元' +
            (coverage.usedUnitDelta !== undefined ? '（差值 ' + signed(coverage.usedUnitDelta) + '）' : '')
          : '累计使用 ' + coverage.candidateUsedUnits + ' UTF-16 单元，无同口径基线';
        lines.push('      覆盖执行 ' + coverage.candidateChunk +
          (coverage.baselineEquivalent && coverage.baselineEquivalent !== coverage.candidateChunk
            ? '（对应基线 ' + coverage.baselineEquivalent + '）' : '') +
          ': ' + paired + suffix);
      }
      for (const note of phase.evidenceLimitations) {
        lines.push('      证据限制: ' + note);
      }
    }
    const steps = comparison.newStartupLoadSteps;
    lines.push('    短路径首屏新加载步骤: ' + (steps.length ? steps.length + ' 个' : '无'));
    for (const step of steps) {
      lines.push('      ! ' + step.chunk + ' 在首屏新增请求（' + step.evidence + '）');
    }
    for (const replaced of comparison.replacedStartupRequests ?? []) {
      lines.push('      · ' + replaced.chunk + ' 为重打包改名请求（' + replaced.evidence + '）');
    }
  }
  lines.push('');

  lines.push('五、对应功能回归结果（同轨迹、同确定性订单数据）');
  for (const comparison of report.phaseComparison) {
    for (const result of comparison.functional) {
      lines.push('  场景 ' + comparison.scenario + ' 样本 ' + result.sample + ': ' +
        (result.observableEquivalent && result.apiShapeEquivalent ? '功能等价 PASS' : '功能回归 FAIL'));
      for (const discrepancy of result.discrepancies) lines.push('    ! ' + discrepancy);
    }
  }
  lines.push('');

  lines.push('六、证据限制');
  if (!report.lineage.limitations.length) lines.push('  无');
  for (const note of report.lineage.limitations) {
    lines.push('  ! [' + note.code + '] ' + note.message +
      (note.chunk ? '（' + note.chunk + '）' : '') + (note.side ? '（' + note.side + '）' : ''));
  }
  lines.push('');
  lines.push('总体判定: ' + (report.passed ? 'PASS' : 'FAIL'));
  return lines.join('\n') + '\n';
}
