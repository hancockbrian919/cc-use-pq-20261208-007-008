// Cross-release lineage engine.
//
// Logical source identity comes from the original source sha256 recorded in
// each manifest module, not from emitted chunk file names (which include rollup
// content hashes and change whenever any byte changes). This lets the engine
// recognise renamed files, sources merged into a new shared package, and code
// moved from a deferred chunk into the initial closure, while keeping the real
// packaged byte counts intact.

const phases = ['startup', 'filter', 'detail', 'compare'];

function scriptChunks(manifest) {
  const result = new Map();
  for (const [name, asset] of Object.entries(manifest.assets)) {
    if (asset.type === 'script') result.set(name, asset);
  }
  return result;
}

// Index every logical source module across the two releases.
function indexModules(manifest, side) {
  const entries = [];
  for (const [chunk, asset] of scriptChunks(manifest)) {
    for (const module of asset.modules) {
      entries.push({
        key: side + ':' + chunk + ':' + module.source,
        side,
        chunk,
        source: module.source,
        bytes: module.bytes,
        sha256: module.sha256,
      });
    }
  }
  return entries;
}

// Match module occurrences by stable identity. Exact (same source path and
// hash) first, then pure hash matches (renamed / relocated source), then path
// matches with a changed hash (in-place source edit). Anything left over is an
// added or removed source.
function matchModules(baselineEntries, candidateEntries) {
  const left = [...baselineEntries];
  const right = [...candidateEntries];
  const pairs = [];
  const consume = predicate => {
    for (let i = 0; i < left.length; i++) {
      const j = right.findIndex(item => predicate(left[i], item));
      if (j !== -1) {
        const [base] = left.splice(i, 1);
        const [cand] = right.splice(j, 1);
        pairs.push({base, cand});
        i--;
      }
    }
  };
  consume((a, b) => a.source === b.source && a.sha256 === b.sha256);
  consume((a, b) => a.sha256 === b.sha256);
  consume((a, b) => a.source === b.source);
  return {
    pairs,
    removed: left,
    added: right,
  };
}

// First phase in which a chunk is actually requested across the samples. A
// chunk that never appears (possible when a trajectory does not exercise it)
// stays null and is reported as an evidence limitation rather than guessed.
export function firstObservedPhase(measurements, chunk) {
  let observed = null;
  for (const measurement of measurements) {
    for (const resource of measurement.resources) {
      if (resource.name !== chunk) continue;
      observed = observed === null ? resource.phase : minPhase(observed, resource.phase);
    }
  }
  return observed;
}

function minPhase(a, b) {
  return phases.indexOf(a) <= phases.indexOf(b) ? a : b;
}

function staticEager(manifest, chunk) {
  // Mirrors build/artifacts.entryClosure without needing the manifest export.
  const visited = new Set();
  const queue = [manifest.entry];
  while (queue.length) {
    const name = queue.pop();
    if (visited.has(name)) continue;
    visited.add(name);
    const asset = manifest.assets[name];
    for (const edge of asset.imports) {
      if (edge.kind !== 'dynamic-import') queue.push(edge.name);
    }
  }
  return visited.has(chunk);
}

function chunkModules(manifest) {
  const map = new Map();
  for (const [name, asset] of scriptChunks(manifest)) {
    map.set(name, asset.modules.map(module => module.sha256).sort());
  }
  return map;
}

// Track chunks across releases by the set of logical source hashes they carry.
// Exact-set matches with different emitted file names are plain renames; subset
// relationships are shared-package merges/splits. Matching runs in strict
// stages so a zero-overlap pair can never steal a name from a real rename.
function matchChunks(baselineManifest, candidateManifest) {
  const baseChunks = [...scriptChunks(baselineManifest).keys()];
  const candChunks = [...scriptChunks(candidateManifest).keys()];
  const baseModules = chunkModules(baselineManifest);
  const candModules = chunkModules(candidateManifest);
  const usedBase = new Set();
  const usedCand = new Set();
  const matches = [];
  const setsFor = (map, name) => new Set(map.get(name));
  const pairStage = accept => {
    let best = null;
    for (const b of baseChunks) {
      if (usedBase.has(b)) continue;
      for (const c of candChunks) {
        if (usedCand.has(c)) continue;
        const decision = accept(setsFor(baseModules, b), setsFor(candModules, c));
        if (decision !== null && (!best || decision > best.score)) {
          best = {score: decision, b, c};
        }
      }
    }
    if (best) {
      usedBase.add(best.b);
      usedCand.add(best.c);
      matches.push({baseline: best.b, candidate: best.c});
    }
    return best;
  };
  // Stage 1: identical logical content (rename or same-name repackaging).
  while (pairStage((b, c) => (equalSet(b, c) ? 1000 + c.size : null))) { /* empty */ }
  // Stage 2: one set fully contains the other (merge into / split out of a
  // shared package). Prefer the smallest containing set, i.e. the closest
  // relative rather than an unrelated large chunk.
  while (pairStage((b, c) => {
    const overlap = [...b].filter(hash => c.has(hash)).length;
    if (!overlap) return null;
    if (isSubset(b, c) || isSubset(c, b)) return 500 - Math.max(b.size, c.size);
    return null;
  })) { /* empty */ }
  // Stage 3: genuine partial overlap (an edited source inside an otherwise
  // recognisable capability chunk). Require at least half of the smaller set.
  while (pairStage((b, c) => {
    const overlap = [...b].filter(hash => c.has(hash)).length;
    if (overlap && overlap >= Math.min(b.size, c.size) / 2) {
      return overlap;
    }
    return null;
  })) { /* empty */ }
  return {
    matches,
    removed: baseChunks.filter(name => !usedBase.has(name)),
    added: candChunks.filter(name => !usedCand.has(name)),
  };
}

function equalSet(a, b) {
  return a.size === b.size && [...a].every(value => b.has(value));
}

function isSubset(inner, outer) {
  return [...inner].every(value => outer.has(value));
}

function chunkKind(manifest, chunk) {
  const moduleCount = manifest.assets[chunk].modules.length;
  return moduleCount > 1 ? 'shared-package' : 'single-responsibility';
}

function reconcileBytes(manifest) {
  let moduleBytes = 0;
  let chunkBytes = 0;
  let chunkGzip = 0;
  for (const [, asset] of scriptChunks(manifest)) {
    chunkBytes += asset.bytes;
    chunkGzip += asset.gzipBytes;
    for (const module of asset.modules) moduleBytes += module.bytes;
  }
  return {
    totalScriptBytes: chunkBytes,
    totalScriptGzipBytes: chunkGzip,
    moduleSourceBytes: moduleBytes,
    // Rollup facade/import bookkeeping bytes that cannot be assigned to a
    // logical source. Kept explicit instead of being silently allocated.
    unattributedBytes: chunkBytes - moduleBytes,
  };
}

export function buildLineage({baselineManifest, candidateManifest,
  baselineMeasurements, candidateMeasurements}) {
  const baselineEntries = indexModules(baselineManifest, 'baseline');
  const candidateEntries = indexModules(candidateManifest, 'candidate');
  const matched = matchModules(baselineEntries, candidateEntries);

  const baseEager = new Set();
  for (const name of scriptChunks(baselineManifest).keys()) {
    if (staticEager(baselineManifest, name)) baseEager.add(name);
  }
  const candEager = new Set();
  for (const name of scriptChunks(candidateManifest).keys()) {
    if (staticEager(candidateManifest, name)) candEager.add(name);
  }
  const baseObserved = new Map([...scriptChunks(baselineManifest).keys()]
    .map(name => [name, firstObservedPhase(baselineMeasurements, name)]));
  const candObserved = new Map([...scriptChunks(candidateManifest).keys()]
    .map(name => [name, firstObservedPhase(candidateMeasurements, name)]));

  const modules = matched.pairs.map(({base, cand}) => {
    const baselineEager = baseEager.has(base.chunk);
    const candidateEager = candEager.has(cand.chunk);
    const samePath = base.source === cand.source;
    const sameHash = base.sha256 === cand.sha256;
    let migration = 'unchanged-placement';
    if (!baselineEager && candidateEager) migration = 'lazy-to-initial';
    else if (baselineEager && !candidateEager) migration = 'initial-to-lazy';
    else if (base.chunk !== cand.chunk) migration = 'moved-between-chunks';
    let status;
    if (samePath && sameHash) status = 'unchanged';
    else if (!samePath && sameHash) status = 'renamed';
    else if (samePath && !sameHash) status = 'modified';
    else status = 'modified-and-renamed';
    // A byte-identical source landing in a different emitted chunk is still a
    // packaging move; surface it under the rename/move evidence bucket rather
    // than implying its logic changed.
    if (status === 'unchanged' && base.chunk !== cand.chunk) {
      status = 'renamed-content-moved';
    }
    return {
      source: cand.source,
      baselineSource: base.source,
      status,
      migration,
      baselineChunk: base.chunk,
      candidateChunk: cand.chunk,
      baselineRenderedBytes: base.bytes,
      candidateRenderedBytes: cand.bytes,
      baselineEager,
      candidateEager,
      baselineFirstObservedPhase: baseObserved.get(base.chunk),
      candidateFirstObservedPhase: candObserved.get(cand.chunk),
    };
  });
  for (const module of matched.added) {
    modules.push({
      source: module.source,
      baselineSource: null,
      status: 'added',
      migration: candEager.has(module.chunk) ? 'new-initial-source' : 'new-lazy-source',
      baselineChunk: null,
      candidateChunk: module.chunk,
      baselineRenderedBytes: 0,
      candidateRenderedBytes: module.bytes,
      baselineEager: false,
      candidateEager: candEager.has(module.chunk),
      baselineFirstObservedPhase: null,
      candidateFirstObservedPhase: candObserved.get(module.chunk),
    });
  }
  for (const module of matched.removed) {
    modules.push({
      source: module.source,
      baselineSource: module.source,
      status: 'removed',
      migration: baseEager.has(module.chunk) ? 'removed-initial-source' : 'removed-lazy-source',
      baselineChunk: module.chunk,
      candidateChunk: null,
      baselineRenderedBytes: module.bytes,
      candidateRenderedBytes: 0,
      baselineEager: baseEager.has(module.chunk),
      candidateEager: false,
      baselineFirstObservedPhase: baseObserved.get(module.chunk),
      candidateFirstObservedPhase: null,
    });
  }
  modules.sort((a, b) => a.source.localeCompare(b.source));

  const chunkMatches = matchChunks(baselineManifest, candidateManifest);
  const chunks = chunkMatches.matches.map(({baseline, candidate}) => {
    const baseAsset = baselineManifest.assets[baseline];
    const candAsset = candidateManifest.assets[candidate];
    const baselineEager = baseEager.has(baseline);
    const candidateEager = candEager.has(candidate);
    let migration = 'repackaged';
    if (!baselineEager && candidateEager) migration = 'lazy-to-initial';
    else if (baselineEager && !candidateEager) migration = 'initial-to-lazy';
    else if (baseline === candidate) migration = 'same-name';
    const exact = equalSet(new Set(chunkModules(baselineManifest).get(baseline)),
      new Set(chunkModules(candidateManifest).get(candidate)));
    const relation = baseline === candidate ? 'same-name'
      : (exact ? 'renamed' : 'shared-package-shuffle');
    return {
      baselineChunk: baseline,
      candidateChunk: candidate,
      relation,
      baselineKind: chunkKind(baselineManifest, baseline),
      candidateKind: chunkKind(candidateManifest, candidate),
      migration,
      baselineBytes: baseAsset.bytes,
      candidateBytes: candAsset.bytes,
      baselineGzipBytes: baseAsset.gzipBytes,
      candidateGzipBytes: candAsset.gzipBytes,
      baselineFirstObservedPhase: baseObserved.get(baseline),
      candidateFirstObservedPhase: candObserved.get(candidate),
    };
  });
  // Unmatched chunks have no direct counterpart. Classify their placement from
  // the static graph so a removed lazy chunk whose edited replacement appears
  // as a new initial chunk still reads as a promotion event.
  for (const chunk of chunkMatches.removed) {
    const asset = baselineManifest.assets[chunk];
    chunks.push({
      baselineChunk: chunk,
      candidateChunk: null,
      relation: 'removed',
      baselineKind: chunkKind(baselineManifest, chunk),
      candidateKind: null,
      migration: baseEager.has(chunk) ? 'initial-chunk-removed' : 'lazy-chunk-removed',
      baselineBytes: asset.bytes,
      candidateBytes: 0,
      baselineGzipBytes: asset.gzipBytes,
      candidateGzipBytes: 0,
      baselineFirstObservedPhase: baseObserved.get(chunk),
      candidateFirstObservedPhase: null,
    });
  }
  for (const chunk of chunkMatches.added) {
    const asset = candidateManifest.assets[chunk];
    chunks.push({
      baselineChunk: null,
      candidateChunk: chunk,
      relation: 'added',
      baselineKind: null,
      candidateKind: chunkKind(candidateManifest, chunk),
      migration: candEager.has(chunk) ? 'new-initial-chunk' : 'new-lazy-chunk',
      baselineBytes: 0,
      candidateBytes: asset.bytes,
      baselineGzipBytes: 0,
      candidateGzipBytes: asset.gzipBytes,
      baselineFirstObservedPhase: null,
      candidateFirstObservedPhase: candObserved.get(chunk),
    });
  }
  chunks.sort((a, b) =>
    String(a.baselineChunk ?? a.candidateChunk).localeCompare(String(b.baselineChunk ?? b.candidateChunk)));

  // Byte accounting. Logical-module sums are derived once per release (each
  // source rendered in exactly one chunk), so shared packages are never double
  // counted. Gzip and facade bytes stay at chunk level with explicit limits.
  const baselineAccounting = reconcileBytes(baselineManifest);
  const candidateAccounting = reconcileBytes(candidateManifest);
  const limitations = collectLimitations({
    baselineManifest, candidateManifest, chunks,
    baselineMeasurements, candidateMeasurements,
    baseObserved, candObserved,
    baselineAccounting, candidateAccounting,
  });

  return {
    baseline: {
      buildId: baselineManifest.id,
      variant: baselineManifest.variant,
      entry: baselineManifest.entry,
      ...baselineAccounting,
      initialScriptChunks: [...baseEager].sort(),
      lazyScriptChunks: [...scriptChunks(baselineManifest).keys()]
        .filter(name => !baseEager.has(name)).sort(),
    },
    candidate: {
      buildId: candidateManifest.id,
      variant: candidateManifest.variant,
      entry: candidateManifest.entry,
      ...candidateAccounting,
      initialScriptChunks: [...candEager].sort(),
      lazyScriptChunks: [...scriptChunks(candidateManifest).keys()]
        .filter(name => !candEager.has(name)).sort(),
    },
    modules,
    chunks,
    limitations,
  };
}

function collectLimitations(context) {
  const {chunks, baselineMeasurements, candidateMeasurements,
    baseObserved, candObserved, baselineAccounting, candidateAccounting} = context;
  const notes = [];
  // Gzip is a stream-level property of the whole emitted chunk. Splitting its
  // compressed bytes across the logical sources inside a shared package would
  // invent evidence the measurement does not contain.
  for (const chunk of chunks) {
    if (chunk.candidateKind === 'shared-package' || chunk.baselineKind === 'shared-package') {
      notes.push({
        code: 'shared-package-gzip-unattributable',
        chunk: chunk.candidateChunk ?? chunk.baselineChunk,
        message: '共享包的 gzip 字节只能按整包计量，无法在其内部逻辑源码间准确分摊。',
      });
    }
  }
  // V8 precise coverage is reported per emitted script URL, i.e. per chunk, so
  // execution units for sources inside a shared chunk cannot be separated.
  for (const chunk of chunks) {
    const name = chunk.candidateChunk ?? chunk.baselineChunk;
    const manifest = chunk.candidateChunk ? context.candidateManifest : context.baselineManifest;
    if (manifest.assets[name].modules.length > 1) {
      notes.push({
        code: 'shared-package-coverage-unattributable',
        chunk: name,
        message: 'V8 覆盖按脚本 URL 统计，共享包内各逻辑源码的执行代码单元无法单独拆分。',
      });
    }
  }
  // Chunks never requested on a trajectory have no observed request phase.
  const allObserved = [
    ...[...baseObserved.entries()].map(([chunk, phase]) => ({side: 'baseline', chunk, phase})),
    ...[...candObserved.entries()].map(([chunk, phase]) => ({side: 'candidate', chunk, phase})),
  ];
  for (const item of allObserved) {
    if (item.phase === null) {
      notes.push({
        code: 'chunk-not-observed-on-trajectory',
        chunk: item.chunk,
        side: item.side,
        message: '该脚本在本次轨迹的真实浏览中从未被请求，加载阶段无观测证据，迁移结论仅依据构建期静态依赖。',
      });
    }
  }
  // Rendered module bytes exclude shared rollup facade bytes; say so when the
  // difference is non-zero.
  for (const [side, accounting] of [['baseline', baselineAccounting],
    ['candidate', candidateAccounting]]) {
    if (accounting.unattributedBytes !== 0) {
      notes.push({
        code: 'facade-bytes-unattributed',
        side,
        bytes: accounting.unattributedBytes,
        message: side === 'baseline' ? '基线整包含无法归属到逻辑源码的打包门面字节。'
          : '候选整包含无法归属到逻辑源码的打包门面字节。',
      });
    }
  }
  if (!baselineMeasurements.length || !candidateMeasurements.length) {
    notes.push({
      code: 'missing-runtime-evidence',
      message: '缺少一侧或两侧的真实浏览样本，请求与覆盖迁移无法在运行时证实。',
    });
  }
  return notes;
}
