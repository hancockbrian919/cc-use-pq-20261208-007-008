// Phase-by-phase regression comparison over real browser samples.
// Every number is anchored in the persisted resource/coverage evidence; nothing
// here is estimated from the manifest alone.

const phases = ['startup', 'filter', 'detail', 'compare'];

function phaseSet(scenario) {
  return ['startup', ...scenario.actions];
}

// Median of already-validated finite values. p90 lives in the budget results;
// phase deltas here report both p90 and median so a single noisy sample cannot
// dominate the narrative.
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function p90(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.9) - 1];
}

function samplesFor(measurements, scenarioName) {
  return measurements.filter(item => item.scenario === scenarioName)
    .sort((a, b) => a.sample - b.sample);
}

// Sum blocking long-task time across the whole sample (same definition as the
// budget engine), then split back by phase below.
function phaseBlocking(measurement) {
  const result = {};
  for (const phase of phases) {
    result[phase] = measurement.longTasks[phase]?.blockingMs ?? 0;
  }
  return result;
}

function inferActions(measurement) {
  return phases.slice(1).filter(phase =>
    measurement.coverage.some(snapshot => snapshot.phase === phase));
}

function comparePhaseResources(baseSamples, candSamples, phase, baselineManifest,
  candidateManifest, chunkEquivalence) {
  const base = baseSamples.map(item => item.grouped[phase]).filter(Boolean);
  const cand = candSamples.map(item => item.grouped[phase]).filter(Boolean);
  const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
  const avg = (list, key) => list.length ? sum(list, key) / list.length : 0;

  // Actual requested scripts in this phase, with chunk-level evidence.
  const baseScripts = new Set(base.flatMap(item => item.scripts));
  const candScripts = new Set(cand.flatMap(item => item.scripts));
  const addedRequests = [...candScripts].filter(name => !baseScripts.has(name));
  const removedRequests = [...baseScripts].filter(name => !candScripts.has(name));

  // Mean per-sample gzip transfer for scripts in this phase (caching disabled,
  // but the mean still smooths per-request encoding variation).
  const metric = list => ({
    requests: avg(list, 'requests'),
    transferBytes: avg(list, 'transferBytes'),
    scriptTransferBytes: avg(list, 'scriptTransferBytes'),
    scriptDecodedBytes: avg(list, 'scriptDecodedBytes'),
    dataTransferBytes: avg(list, 'dataTransferBytes'),
  });
  const baseline = metric(base);
  const candidate = metric(cand);
  const delta = Object.fromEntries(Object.keys(baseline)
    .map(key => [key, candidate[key] - baseline[key]]));

  // Coverage change for scripts touched in this phase. Precise coverage is per
  // emitted script; for shared packages only chunk totals are available. A
  // candidate chunk is paired with its baseline counterpart through the lineage
  // match so renamed chunks still get an execution comparison.
  const coverageDeltas = [];
  const coverageLimitations = [];
  const basePhaseIndex = phaseIndex(baseSamples[0], phase);
  const candPhaseIndex = phaseIndex(candSamples[0], phase);
  for (const name of candScripts) {
    const baselineName = chunkEquivalence?.get(name) ??
      (baseScripts.has(name) ? name : null);
    const baseScript = baselineName
      ? averageCoverage(baseSamples, baselineName, basePhaseIndex)
      : null;
    const candScript = averageCoverage(candSamples, name, candPhaseIndex);
    const asset = candidateManifest.assets[name];
    const entry = {
      candidateChunk: name,
      candidateSourceCodeUnits: candScript?.sourceCodeUnits ?? null,
      candidateUsedUnits: candScript?.used ?? null,
      baselineEquivalent: baseScript ? baselineName : null,
      baselineUsedUnits: baseScript?.used ?? null,
      note: null,
    };
    if (asset && asset.modules.length > 1) {
      entry.note = '共享包脚本，执行单元只能按整包对比，无法归因到内部逻辑源码';
      coverageLimitations.push(entry.note);
    } else if (!baseScript) {
      entry.note = '基线同阶段未执行对应脚本，可能为提升到首屏或新增能力，无同口径执行基线';
    }
    if (baseScript && candScript &&
        baseScript.sourceCodeUnits === candScript.sourceCodeUnits) {
      entry.usedUnitDelta = candScript.used - baseScript.used;
    }
    coverageDeltas.push(entry);
  }

  return {
    phase,
    baseline,
    candidate,
    delta,
    addedScriptRequests: addedRequests.map(name => ({
      chunk: name,
      gzipBytes: candidateManifest.assets[name]?.gzipBytes ?? null,
      decodedBytes: candidateManifest.assets[name]?.bytes ?? null,
      containsSources: candidateManifest.assets[name]?.modules.map(module => module.source) ?? [],
    })),
    removedScriptRequests: removedRequests.map(name => ({
      chunk: name,
      gzipBytes: baselineManifest.assets[name]?.gzipBytes ?? null,
      decodedBytes: baselineManifest.assets[name]?.bytes ?? null,
      containsSources: baselineManifest.assets[name]?.modules.map(module => module.source) ?? [],
    })),
    coverage: coverageDeltas,
    evidenceLimitations: [...new Set(coverageLimitations)],
  };
}

function phaseIndex(measurement, phase) {
  const actions = inferActions(measurement);
  return ['startup', ...actions].indexOf(phase);
}

function averageCoverage(samples, name, phaseIndex) {
  const values = [];
  for (const sample of samples) {
    const snapshot = sample.coverage[phaseIndex];
    const script = snapshot?.cumulative.find(item => item.name === name);
    if (script) values.push(script);
  }
  if (!values.length) return null;
  return {
    sourceCodeUnits: values[0].sourceCodeUnits,
    used: Math.round(values.reduce((sum, item) => sum + item.used, 0) / values.length),
  };
}

function blockingSummary(samples, phase) {
  const values = samples.map(item => phaseBlocking(item)[phase]);
  return {median: median(values), p90: p90(values)};
}

export function compareScenario({scenario, baselineMeasurements, candidateMeasurements,
  baselineManifest, candidateManifest, chunkRelation = new Map(),
  chunkEquivalence = new Map(), baselineStartupScripts = new Set()}) {
  const baseSamples = samplesFor(baselineMeasurements, scenario.name);
  const candSamples = samplesFor(candidateMeasurements, scenario.name);
  if (!baseSamples.length || !candSamples.length) {
    throw new Error('scenario missing from one of the releases: ' + scenario.name);
  }
  const observedPhases = phaseSet(scenario);
  const phaseComparisons = observedPhases.map(phase =>
    comparePhaseResources(baseSamples, candSamples, phase, baselineManifest,
      candidateManifest, chunkEquivalence));

  // Interaction duration deltas (mark-to-mark, same definitions as the budget
  // engine). startup is navigation-origin to market-ready.
  const timing = {};
  for (const phase of observedPhases) {
    const baseValues = baseSamples.map(item => item.durations[phase]);
    const candValues = candSamples.map(item => item.durations[phase]);
    timing[phase + 'Ms'] = {
      baselineP90: p90(baseValues),
      candidateP90: p90(candValues),
      p90Delta: p90(candValues) - p90(baseValues),
      baselineMedian: median(baseValues),
      candidateMedian: median(candValues),
      medianDelta: median(candValues) - median(baseValues),
    };
  }
  const blocking = {};
  for (const phase of observedPhases) {
    const base = blockingSummary(baseSamples, phase);
    const cand = blockingSummary(candSamples, phase);
    blocking[phase] = {
      baselineP90: base.p90,
      candidateP90: cand.p90,
      p90Delta: cand.p90 - base.p90,
    };
  }

  // Functional regression: identical observable outcomes for the same
  // deterministic trajectory and the same order workload. Static asset request
  // paths carry rollup content hashes and differ by construction, so the API
  // shape comparison only considers business endpoints under /api/.
  const functional = baseSamples.map((baseSample, index) => {
    const candSample = candSamples[index];
    const sameObserved = JSON.stringify(baseSample.observed) === JSON.stringify(candSample.observed);
    const apiTrace = sample => sample.history
      .filter(item => item.path.startsWith('/api/'))
      .map(item => item.method + ' ' + item.path + ' ' + item.status);
    const baseRequests = apiTrace(baseSample);
    const candRequests = apiTrace(candSample);
    const sameApiShape = JSON.stringify(baseRequests) === JSON.stringify(candRequests);
    return {
      sample: baseSample.sample,
      observableEquivalent: sameObserved,
      apiShapeEquivalent: sameApiShape,
      baselineObserved: baseSample.observed,
      candidateObserved: candSample.observed,
      discrepancies: [
        ...(sameObserved ? [] : ['页面可见结果（订单编号/计数/详情/比选）不一致']),
        ...(sameApiShape ? [] : ['业务 API 请求轨迹（路径/方法/状态）不一致']),
      ],
    };
  });

  // New load steps on this trajectory. A hashed rename or shared-package
  // repackaging of an already-eager chunk is a replacement, not a new step.
  // Only a request that carries a logical source newly promoted into the
  // initial closure (or a wholly new initial source) counts as additional
  // loading work. The chunkRelation map is supplied by the lineage engine.
  const startupComparison = phaseComparisons.find(item => item.phase === 'startup');
  const isReplacement = request => {
    const relation = chunkRelation.get(request.chunk);
    // Identity by hash catches byte-identical moves/renames; identity by
    // source path catches in-place edits where the hash changed but the logical
    // source already existed in the baseline initial closure.
    const baselineStartup = {
      hashes: new Set(),
      sources: new Set(),
    };
    for (const name of baselineStartupScripts) {
      for (const module of baselineManifest.assets[name]?.modules ?? []) {
        baselineStartup.hashes.add(module.sha256);
        baselineStartup.sources.add(module.source);
      }
    }
    const modules = candidateManifest.assets[request.chunk]?.modules ?? [];
    const knownToBaselineStartup = module =>
      baselineStartup.hashes.has(module.sha256) ||
      baselineStartup.sources.has(module.source);
    if (relation === 'renamed' || relation === 'same-name') return true;
    // Added or reshuffled packages: a replacement when every carried source
    // already existed in the baseline initial closure (by path or hash); a new
    // load step when at least one carried source was lazy-only or brand new.
    if (relation === 'shared-package-shuffle' || relation === 'added' || relation === undefined) {
      return modules.length > 0 && modules.every(knownToBaselineStartup);
    }
    return false;
  };
  const newStartupLoadSteps = startupComparison
    .addedScriptRequests
    .filter(request => !isReplacement(request))
    .map(request => ({
      ...request,
      loadStep: 'startup',
      evidence: '候选版首屏实际发起、承载新提升或新增逻辑源码的脚本请求，构成真正的新加载步骤',
    }));
  const replacedStartupRequests = startupComparison
    .addedScriptRequests
    .filter(request => !newStartupLoadSteps.some(step => step.chunk === request.chunk))
    .map(request => ({
      chunk: request.chunk,
      gzipBytes: request.gzipBytes,
      relation: chunkRelation.get(request.chunk) ?? 'unmatched',
      evidence: '首屏请求内容对应基线已首屏加载的逻辑源码，仅文件名/打包 hash 或共享包组合变化，非新增步骤',
    }));

  return {
    scenario: scenario.name,
    phases: observedPhases,
    phaseComparisons,
    timing,
    blocking,
    functional,
    newStartupLoadSteps,
    replacedStartupRequests,
    functionalPassed: functional.every(item =>
      item.observableEquivalent && item.apiShapeEquivalent),
  };
}

export function compareReleasesRuntime({scenarios, baselineManifest, candidateManifest,
  baselineMeasurements, candidateMeasurements, lineage}) {
  // Map each candidate chunk to the relation its baseline counterpart carries,
  // so an added candidate request can be classified as a rename/repackaging of
  // an already-eager baseline chunk versus a genuinely new loading step.
  const chunkRelation = new Map();
  const chunkEquivalence = new Map();
  if (lineage) {
    for (const chunk of lineage.chunks) {
      if (chunk.candidateChunk) chunkRelation.set(chunk.candidateChunk, chunk.relation);
      // Matched pairs anchor a direct execution-coverage comparison.
      if (chunk.baselineChunk && chunk.candidateChunk) {
        chunkEquivalence.set(chunk.candidateChunk, chunk.baselineChunk);
      }
    }
    // An unmatched "added" chunk can still be the repackaged home of sources
    // that lived in an unmatched removed chunk (e.g. an edited entry chunk).
    // Pair them when they share at least one logical source path.
    const sourceToRemovedChunk = new Map();
    for (const module of lineage.modules) {
      if (module.baselineChunk && module.candidateChunk &&
          !chunkEquivalence.has(module.candidateChunk)) {
        if (!sourceToRemovedChunk.has(module.candidateChunk)) {
          sourceToRemovedChunk.set(module.candidateChunk, module.baselineChunk);
        }
      }
    }
    for (const [candidateChunk, baselineChunk] of sourceToRemovedChunk) {
      if (!chunkEquivalence.has(candidateChunk)) {
        chunkEquivalence.set(candidateChunk, baselineChunk);
      }
    }
  }
  const baselineStartupScripts = lineage
    ? new Set(lineage.baseline.initialScriptChunks)
    : new Set();
  return scenarios.map(scenario => compareScenario({
    scenario,
    baselineMeasurements,
    candidateMeasurements,
    baselineManifest,
    candidateManifest,
    chunkRelation,
    chunkEquivalence,
    baselineStartupScripts,
  }));
}
