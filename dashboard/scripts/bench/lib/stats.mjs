/**
 * Deterministic statistics and reporting primitives for fairbench.
 * Pure ES module with zero external dependencies.
 */

export function createSeededRng(seed = 42) {
  let state = (Number(seed) >>> 0) || 1;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleDeterministic(items, rng) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length || !Number.isFinite(p)) return Number.NaN;
  if (sortedValues.length === 1) return sortedValues[0];
  const clamped = Math.max(0, Math.min(100, p));
  const idx = (clamped / 100) * (sortedValues.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedValues[lo];
  const weight = idx - lo;
  return sortedValues[lo] * (1 - weight) + sortedValues[hi] * weight;
}

export function bootstrapMedianCi(values, options = {}) {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0);
  if (!clean.length) {
    return { median: Number.NaN, low: Number.NaN, high: Number.NaN };
  }
  const iterations = options.iterations ?? 400;
  const alpha = options.alpha ?? 0.05;
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error("bootstrap iterations must be an integer >= 1");
  }
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error("bootstrap alpha must be in (0, 1)");
  }

  const rng = createSeededRng(options.seed ?? 1337);
  const sortedOrig = [...clean].sort((a, b) => a - b);
  const median = percentile(sortedOrig, 50);

  if (clean.length < 2) {
    return { median, low: Number.NaN, high: Number.NaN };
  }

  const medians = [];
  for (let i = 0; i < iterations; i += 1) {
    const resample = new Array(clean.length);
    for (let j = 0; j < clean.length; j += 1) {
      resample[j] = clean[Math.floor(rng() * clean.length)];
    }
    resample.sort((a, b) => a - b);
    medians.push(percentile(resample, 50));
  }
  medians.sort((a, b) => a - b);
  return {
    median,
    low: percentile(medians, (alpha / 2) * 100),
    high: percentile(medians, (1 - alpha / 2) * 100),
  };
}

export function summarizeSamples(samples, options = {}) {
  const count = samples.length;
  const okValues = [];
  let errorCount = 0;
  for (const s of samples) {
    if (s && s.ok && Number.isFinite(s.durationMs) && s.durationMs >= 0) {
      okValues.push(s.durationMs);
    } else {
      errorCount += 1;
    }
  }
  okValues.sort((a, b) => a - b);
  const okCount = okValues.length;
  const mean = okCount ? okValues.reduce((acc, v) => acc + v, 0) / okCount : Number.NaN;
  const ci = bootstrapMedianCi(okValues, { seed: options.seed ?? 1337, iterations: options.bootstrapIterations ?? 400 });
  return {
    count,
    okCount,
    errorCount,
    errorRate: count ? errorCount / count : 0,
    min: okCount ? okValues[0] : Number.NaN,
    p50: percentile(okValues, 50),
    p95: percentile(okValues, 95),
    p99: percentile(okValues, 99),
    max: okCount ? okValues[okCount - 1] : Number.NaN,
    mean,
    ci95Low: ci.low,
    ci95High: ci.high,
  };
}

/**
 * Pick a clear winner only when at least 2 providers are compared, both have
 * sufficient successful samples (>= minSamples) and finite 95% CIs, and the
 * fastest provider's 95% CI upper bound is strictly below the runner-up's lower
 * bound with >= minDeltaRatio (default 5%) improvement.
 */
export function pickClearWinner(summariesByProvider, options = {}) {
  const minDeltaRatio = options.minDeltaRatio ?? 0.05;
  const maxErrorRate = options.maxErrorRate ?? 0.1;
  const minSamples = options.minSamples ?? 3;

  const totalProviders = Object.keys(summariesByProvider).length;
  if (totalProviders < 2) return null;

  const eligible = Object.entries(summariesByProvider)
    .filter(
      ([, s]) =>
        s &&
        s.okCount >= minSamples &&
        Number.isFinite(s.p50) &&
        Number.isFinite(s.ci95Low) &&
        Number.isFinite(s.ci95High) &&
        s.errorRate <= maxErrorRate,
    )
    .sort((a, b) => a[1].p50 - b[1].p50);

  if (eligible.length < 2) return null;

  const [bestName, best] = eligible[0];
  const [, second] = eligible[1];

  const nonOverlapping = best.ci95High < second.ci95Low;
  const relativeDelta = second.p50 > 0 ? (second.p50 - best.p50) / second.p50 : 0;
  if (nonOverlapping && relativeDelta >= minDeltaRatio) {
    return bestName;
  }
  return null;
}

function fmtMs(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)} ms` : "n/a";
}

export function formatMarkdownTable(report) {
  const lines = [
    "| Scenario | Provider | p50 (95% CI) | p95 | p99 | Errors | Clear Winner |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const scenario of report.scenarios) {
    const winner = scenario.clearWinner ?? "tie";
    for (const [provider, summary] of Object.entries(scenario.providers)) {
      const ciStr =
        Number.isFinite(summary.p50) && Number.isFinite(summary.ci95Low) && Number.isFinite(summary.ci95High)
          ? `${fmtMs(summary.p50)} [${summary.ci95Low.toFixed(1)}–${summary.ci95High.toFixed(1)}]`
          : fmtMs(summary.p50);
      const errPct = `${(summary.errorRate * 100).toFixed(1)}%`;
      lines.push(
        `| ${scenario.name} | ${provider} | ${ciStr} | ${fmtMs(summary.p95)} | ${fmtMs(summary.p99)} | ${errPct} | ${winner === provider ? "**winner**" : winner} |`,
      );
    }
  }
  return lines.join("\n");
}
