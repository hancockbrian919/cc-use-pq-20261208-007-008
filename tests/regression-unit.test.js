import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assessScenarioSets, assessComparability, assessRuntimeEvidence} from '../src/release/comparability.js';
import {buildLineage} from '../src/release/lineage.js';
import {compareScenario} from '../src/release/phase-compare.js';

const sha = (() => {
  let counter = 0;
  return () => 'h' + String(++counter).padStart(62, '0');
})();

function moduleEntry(source, bytes) {
  return {source, bytes, sha256: sha()};
}

function scriptAsset(modules, imports = []) {
  return {type: 'script', bytes: 100, gzipBytes: 40, sha256: 'x'.repeat(64), imports, modules};
}

function manifest(id, entry, assets) {
  return {schema: 1, variant: 'split', id, entry, assets};
}

const formatHash = 'a'.repeat(64);
const detailHash = 'b'.repeat(64);
const detailHashV2 = 'c'.repeat(64);
const pageHash = 'd'.repeat(64);
const pageHashV2 = 'e'.repeat(64);
const stringsHash = 'f'.repeat(64);
const planningHash = '1'.repeat(64);

function baselineManifest() {
  const assets = {
    'assets/entry-1.js': scriptAsset(
      [{source: 'src/page.js', bytes: 50, sha256: pageHash},
        {source: 'src/state.js', bytes: 30, sha256: '2'.repeat(64)}],
      [{name: 'assets/ui-1.js', kind: 'import-statement'}]),
    'assets/ui-1.js': scriptAsset([{source: 'src/ui/format.js', bytes: 20, sha256: formatHash}]),
    'assets/detail-1.js': scriptAsset(
      [{source: 'src/detail.js', bytes: 40, sha256: detailHash}],
      [{name: 'assets/ui-1.js', kind: 'import-statement'}]),
    'assets/plan-1.js': scriptAsset([{source: 'src/planning.js', bytes: 25, sha256: planningHash}]),
  };
  assets['assets/entry-1.js'].imports.push(
    {name: 'assets/detail-1.js', kind: 'dynamic-import'},
    {name: 'assets/plan-1.js', kind: 'dynamic-import'});
  return manifest('base', 'assets/entry-1.js', assets);
}

function candidateManifest() {
  // detail becomes an eager chunk; format is renamed into a shared package with
  // a brand-new strings source; page/state are edited in place.
  const assets = {
    'assets/entry-2.js': scriptAsset(
      [{source: 'src/page.js', bytes: 52, sha256: pageHashV2},
        {source: 'src/state.js', bytes: 31, sha256: '3'.repeat(64)}],
      [{name: 'assets/shared-2.js', kind: 'import-statement'},
        {name: 'assets/detail-2.js', kind: 'import-statement'},
        {name: 'assets/plan-2.js', kind: 'dynamic-import'}]),
    'assets/shared-2.js': scriptAsset([
      {source: 'src/ui/format.js', bytes: 20, sha256: formatHash},
      {source: 'src/ui/strings.js', bytes: 12, sha256: stringsHash},
    ]),
    'assets/detail-2.js': scriptAsset(
      [{source: 'src/detail.js', bytes: 41, sha256: detailHashV2}],
      [{name: 'assets/shared-2.js', kind: 'import-statement'}]),
    'assets/plan-2.js': scriptAsset([{source: 'src/planning.js', bytes: 25, sha256: planningHash}]),
  };
  return manifest('cand', 'assets/entry-2.js', assets);
}

test('lineage recognises lazy-to-initial promotion, renames, edits and additions by source identity', () => {
  const lineage = buildLineage({
    baselineManifest: baselineManifest(),
    candidateManifest: candidateManifest(),
    baselineMeasurements: [],
    candidateMeasurements: [],
  });
  const detail = lineage.modules.find(item => item.source === 'src/detail.js');
  assert.equal(detail.migration, 'lazy-to-initial');
  assert.equal(detail.status, 'modified');
  assert.equal(detail.baselineChunk, 'assets/detail-1.js');
  assert.equal(detail.candidateChunk, 'assets/detail-2.js');
  // Byte-identical format source moved into the shared package: rename, not edit.
  const format = lineage.modules.find(item => item.source === 'src/ui/format.js');
  assert.equal(format.status, 'renamed-content-moved');
  // Same path, different hash: in-place modification.
  const page = lineage.modules.find(item => item.source === 'src/page.js');
  assert.equal(page.status, 'modified');
  // Brand new source.
  const strings = lineage.modules.find(item => item.source === 'src/ui/strings.js');
  assert.equal(strings.status, 'added');
  assert.equal(strings.migration, 'new-initial-source');
  // Planning keeps the same hash under a renamed chunk.
  const planning = lineage.modules.find(item => item.source === 'src/planning.js');
  assert.equal(planning.status, 'renamed-content-moved');
  // Whole-package byte totals are preserved from the manifest and module
  // attribution never double counts a shared source.
  const baselineChunkBytes = Object.values(baselineManifest().assets)
    .filter(asset => asset.type === 'script').reduce((sum, asset) => sum + asset.bytes, 0);
  const candidateChunkBytes = Object.values(candidateManifest().assets)
    .filter(asset => asset.type === 'script').reduce((sum, asset) => sum + asset.bytes, 0);
  assert.equal(lineage.baseline.totalScriptBytes, baselineChunkBytes);
  assert.equal(lineage.candidate.totalScriptBytes, candidateChunkBytes);
  const attributed = lineage.modules.reduce((sum, module) =>
    sum + Math.max(module.candidateRenderedBytes, 0), 0);
  assert.ok(attributed <= candidateChunkBytes + 1);
  assert.ok(lineage.baseline.unattributedBytes >= 0);
});

test('lineage flags gzip and coverage attribution limits for shared packages', () => {
  const lineage = buildLineage({
    baselineManifest: baselineManifest(),
    candidateManifest: candidateManifest(),
    baselineMeasurements: [],
    candidateMeasurements: [],
  });
  const codes = lineage.limitations.map(item => item.code);
  assert.ok(codes.includes('shared-package-gzip-unattributable'));
  assert.ok(codes.includes('shared-package-coverage-unattributable'));
  assert.ok(codes.includes('chunk-not-observed-on-trajectory'));
});

test('comparability gate blocks different network, device, actions or browser conditions', () => {
  const base = [{
    name: 'journey', orderCount: 100, sector: 'culture', actions: ['filter', 'detail'],
    latencyMs: 20, bandwidthKbps: 5000, cpuRate: 1, samples: 1,
    viewport: {width: 1024, height: 768}, detailDelayMs: 0,
  }];
  const changedNetwork = structuredClone(base);
  changedNetwork[0].latencyMs = 90;
  assert.equal(assessScenarioSets(base, changedNetwork).comparable, false);
  const changedActions = structuredClone(base);
  changedActions[0].actions = ['filter'];
  assert.equal(assessScenarioSets(base, changedActions).comparable, false);
  assert.equal(assessScenarioSets(base, structuredClone(base)).comparable, true);

  const sample = (version, scenario) => ({
    scenario, sample: 1, browserVersion: version,
    durations: {startup: 10, filter: 1, detail: 1},
    resources: [], grouped: {}, longTasks: {}, coverage: [], observed: {},
    navigation: {}, history: [],
  });
  const runtime = assessRuntimeEvidence({
    scenarios: base,
    baselineEvidence: [sample('141.0', 'journey')],
    candidateEvidence: [sample('140.0', 'journey')],
  });
  assert.equal(runtime.comparable, false);
  assert.ok(runtime.checks[0].issues.some(issue => issue.code === 'browser-version-mismatch'));
  const same = assessRuntimeEvidence({
    scenarios: base,
    baselineEvidence: [sample('141.0', 'journey')],
    candidateEvidence: [sample('141.0', 'journey')],
  });
  assert.equal(same.comparable, true);
});

test('top-level comparability never treats cross-condition observations as a regression', () => {
  const scenario = {
    name: 'journey', orderCount: 100, sector: 'culture', actions: ['filter'],
    latencyMs: 20, bandwidthKbps: 5000, cpuRate: 1, samples: 1,
    viewport: {width: 1024, height: 768}, detailDelayMs: 0,
  };
  const result = assessComparability({
    baselineScenarios: [scenario],
    candidateScenarios: [{...scenario, bandwidthKbps: 1000}],
    baselineEvidence: [],
    candidateEvidence: [],
  });
  assert.equal(result.comparable, false);
  assert.ok(result.warnings.some(w => w.code === 'non-comparable-scenario-conditions'));
});

function grouped(scripts, phase) {
  const groups = {startup: emptyGroup(), filter: emptyGroup(), detail: emptyGroup(), compare: emptyGroup()};
  groups[phase].scripts = scripts;
  groups[phase].requests = scripts.length;
  return groups;
}
function emptyGroup() {
  return {requests: 0, scriptDecodedBytes: 0, scriptTransferBytes: 0,
    transferBytes: 0, dataTransferBytes: 0, cacheHits: 0, scripts: []};
}

test('phase comparison links real requests, coverage and functional outcomes per action stage', () => {
  const baseM = baselineManifest();
  const candM = candidateManifest();
  const scenario = {name: 'journey', actions: ['filter', 'detail'], samples: 1};
  const measurement = (manifest, startupScripts, detailScripts, observed, version) => ({
    buildId: manifest.id, scenario: 'journey', sample: 1, browserVersion: version,
    durations: {startup: 100, filter: 5, detail: 20},
    resources: [],
    grouped: {
      startup: {...emptyGroup(), scripts: startupScripts, requests: startupScripts.length},
      filter: emptyGroup(),
      detail: {...emptyGroup(), scripts: detailScripts, requests: detailScripts.length},
      compare: emptyGroup(),
    },
    longTasks: {startup: {blockingMs: 0}, filter: {blockingMs: 0}, detail: {blockingMs: 0}, compare: {blockingMs: 0}},
    coverage: [
      {phase: 'startup', cumulative: startupScripts.map(name => ({name, sourceCodeUnits: 100, used: 50}))},
      {phase: 'filter', cumulative: startupScripts.map(name => ({name, sourceCodeUnits: 100, used: 60}))},
      {phase: 'detail', cumulative:
        [...startupScripts, ...detailScripts].map(name => ({name, sourceCodeUnits: 100, used: 80}))},
    ],
    observed,
    navigation: {transferBytes: 100},
    history: [{method: 'GET', path: '/api/orders', status: 200},
      {method: 'GET', path: '/api/orders/OP-1', status: 200}],
  });
  const observed = {
    initial: {count: 10, ids: ['OP-1']},
    filtered: {count: 4, ids: ['OP-1']},
    detailId: 'OP-1',
    comparisonIds: ['OP-1'],
  };
  const baseSamples = [measurement(baseM,
    ['assets/entry-1.js', 'assets/ui-1.js'], ['assets/detail-1.js'], observed, '141.0')];
  const candSamples = [measurement(candM,
    ['assets/entry-2.js', 'assets/shared-2.js', 'assets/detail-2.js'], [], observed, '141.0')];
  const lineage = buildLineage({
    baselineManifest: baseM, candidateManifest: candM,
    baselineMeasurements: baseSamples, candidateMeasurements: candSamples,
  });
  const chunkRelation = new Map(lineage.chunks
    .filter(chunk => chunk.candidateChunk)
    .map(chunk => [chunk.candidateChunk, chunk.relation]));
  const result = compareScenario({
    scenario,
    baselineMeasurements: baseSamples,
    candidateMeasurements: candSamples,
    baselineManifest: baseM,
    candidateManifest: candM,
    chunkRelation,
    baselineStartupScripts: new Set(lineage.baseline.initialScriptChunks),
  });
  // The promoted detail chunk is a real new startup step; the edited entry and
  // the shared package whose format source already ran at startup are not.
  const stepChunks = result.newStartupLoadSteps.map(step => step.chunk);
  assert.ok(stepChunks.includes('assets/detail-2.js'));
  assert.ok(!stepChunks.includes('assets/entry-2.js'));
  // Functional equivalence is established from identical observations and API traces.
  assert.equal(result.functionalPassed, true);
  assert.equal(result.functional[0].apiShapeEquivalent, true);
  // Timing deltas are surfaced per phase, not aggregated away.
  assert.equal(result.timing.detailMs.candidateP90, 20);
  assert.equal(result.timing.detailMs.p90Delta, 0);
});

test('functional regression fails when observable outcomes diverge', () => {
  const baseM = baselineManifest();
  const candM = candidateManifest();
  const scenario = {name: 'journey', actions: ['filter'], samples: 1};
  const mk = (manifest, observed, history) => ({
    buildId: manifest.id, scenario: 'journey', sample: 1, browserVersion: '141.0',
    durations: {startup: 100, filter: 5},
    resources: [],
    grouped: {startup: emptyGroup(), filter: emptyGroup(), detail: emptyGroup(), compare: emptyGroup()},
    longTasks: {startup: {blockingMs: 0}, filter: {blockingMs: 0}, detail: {blockingMs: 0}, compare: {blockingMs: 0}},
    coverage: [{phase: 'startup', cumulative: []}, {phase: 'filter', cumulative: []}],
    observed, navigation: {transferBytes: 0}, history,
  });
  const base = mk(baseM, {initial: {count: 1, ids: ['OP-1']}, filtered: {count: 1, ids: ['OP-1']}},
    [{method: 'GET', path: '/api/orders', status: 200}]);
  const cand = mk(candM, {initial: {count: 1, ids: ['OP-2']}, filtered: {count: 1, ids: ['OP-2']}},
    [{method: 'GET', path: '/api/orders', status: 200}]);
  const result = compareScenario({
    scenario, baselineMeasurements: [base], candidateMeasurements: [cand],
    baselineManifest: baseM, candidateManifest: candM,
  });
  assert.equal(result.functionalPassed, false);
  assert.ok(result.functional[0].discrepancies.length > 0);
});
