// Comparability gate. Observations collected under different network, device,
// viewport or browser conditions must never be silently treated as a
// regression: each mismatch is recorded and the pair is marked non-comparable.

const fingerprintFields = [
  'orderCount', 'sector', 'actions', 'latencyMs', 'bandwidthKbps',
  'cpuRate', 'viewport', 'samples', 'detailDelayMs',
];

export function scenarioFingerprint(scenario) {
  const result = {};
  for (const field of fingerprintFields) {
    result[field] = scenario[field];
  }
  return result;
}

function sameFingerprint(left, right) {
  return JSON.stringify(scenarioFingerprint(left)) ===
    JSON.stringify(scenarioFingerprint(right));
}

// Structural check before any browser run: the two releases must be exercised
// by the exact same scenario set so trajectories line up one-to-one.
export function assessScenarioPair(baselineScenario, candidateScenario) {
  const baseline = scenarioFingerprint(baselineScenario);
  const candidate = scenarioFingerprint(candidateScenario);
  const mismatches = [];
  for (const field of fingerprintFields) {
    if (JSON.stringify(baseline[field]) !== JSON.stringify(candidate[field])) {
      mismatches.push({
        field,
        baseline: baseline[field],
        candidate: candidate[field],
      });
    }
  }
  return {
    name: baselineScenario.name,
    comparable: mismatches.length === 0,
    mismatches,
    baseline: scenarioFingerprint(baselineScenario),
    candidate: scenarioFingerprint(candidateScenario),
  };
}

export function assessScenarioSets(baselineScenarios, candidateScenarios) {
  const baselineNames = baselineScenarios.map(scenario => scenario.name);
  const candidateNames = candidateScenarios.map(scenario => scenario.name);
  if (baselineNames.length !== candidateNames.length ||
      baselineNames.some((name, index) => name !== candidateNames[index])) {
    return {
      comparable: false,
      reason: 'scenario-sets-differ',
      details: {baseline: baselineNames, candidate: candidateNames},
      pairs: [],
    };
  }
  const pairs = baselineScenarios.map((scenario, index) =>
    assessScenarioPair(scenario, candidateScenarios[index]));
  return {
    comparable: pairs.every(pair => pair.comparable),
    reason: pairs.every(pair => pair.comparable) ? null : 'scenario-fingerprint-mismatch',
    pairs,
  };
}

// Runtime check over already collected samples: browser engine version has to
// match and each scenario needs the full, aligned sample population.
export function assessRuntimeEvidence({scenarios, baselineEvidence, candidateEvidence}) {
  const checks = [];
  let browserComparable = true;
  for (const scenario of scenarios) {
    const baseSamples = baselineEvidence
      .filter(item => item.scenario === scenario.name)
      .sort((a, b) => a.sample - b.sample);
    const candSamples = candidateEvidence
      .filter(item => item.scenario === scenario.name)
      .sort((a, b) => a.sample - b.sample);
    const issues = [];
    if (baseSamples.length !== scenario.samples || candSamples.length !== scenario.samples) {
      issues.push({
        code: 'incomplete-sample-population',
        baseline: baseSamples.length,
        candidate: candSamples.length,
        expected: scenario.samples,
      });
    }
    const baseVersions = new Set(baseSamples.map(item => item.browserVersion));
    const candVersions = new Set(candSamples.map(item => item.browserVersion));
    const sameBrowser = baseVersions.size === 1 && candVersions.size === 1 &&
      [...baseVersions][0] === [...candVersions][0];
    if (!sameBrowser) {
      browserComparable = false;
      issues.push({
        code: 'browser-version-mismatch',
        baseline: [...baseVersions],
        candidate: [...candVersions],
      });
    }
    if (baseSamples.some((sample, index) => sample.sample !== candSamples[index]?.sample)) {
      issues.push({code: 'sample-identity-misaligned'});
    }
    checks.push({
      scenario: scenario.name,
      comparable: issues.length === 0,
      issues,
      browserVersion: sameBrowser ? [...baseVersions][0] : null,
    });
  }
  return {
    comparable: browserComparable && checks.every(check => check.comparable),
    checks,
  };
}

// Top-level gate combining structure and runtime evidence.
export function assessComparability({baselineScenarios, candidateScenarios,
  baselineEvidence, candidateEvidence}) {
  const structure = assessScenarioSets(baselineScenarios, candidateScenarios);
  const runtime = assessRuntimeEvidence({
    scenarios: baselineScenarios,
    baselineEvidence,
    candidateEvidence,
  });
  const warnings = [];
  if (!structure.comparable) {
    warnings.push({
      code: 'non-comparable-scenario-conditions',
      message: '网络、终端或浏览动作条件不一致，对应场景的观测差异不得解释为版本回归。',
      mismatches: structure.pairs.filter(pair => !pair.comparable),
    });
  }
  if (!runtime.comparable) {
    warnings.push({
      code: 'non-comparable-runtime-conditions',
      message: '浏览器版本或样本集合不一致，时间类指标不可作为回归结论。',
      checks: runtime.checks.filter(check => !check.comparable),
    });
  }
  return {
    comparable: structure.comparable && runtime.comparable,
    structure,
    runtime,
    warnings,
  };
}
