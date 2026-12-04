import assert from "node:assert/strict";
import test from "node:test";
import { createAdapters } from "./adapters.mjs";
import { FAIRBENCH_SCENARIOS, runFairBench } from "./fairbench.mjs";
import {
  bootstrapMedianCi,
  createSeededRng,
  formatMarkdownTable,
  percentile,
  pickClearWinner,
  shuffleDeterministic,
  summarizeSamples,
} from "./lib/stats.mjs";

function makeMockAdapter(name, baseDelayMs) {
  let seq = 0;
  const files = new Map();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  return {
    name,
    configured: true,
    skipReason: null,
    async create() {
      await sleep(baseDelayMs);
      return { id: `${name}-${++seq}` };
    },
    async exec(handle, cmd) {
      await sleep(Math.max(1, Math.floor(baseDelayMs / 2)));
      return { stdout: `${handle.id}:${cmd}` };
    },
    async writeFile(handle, guestPath, contentBase64) {
      await sleep(1);
      files.set(`${handle.id}:${guestPath}`, contentBase64);
    },
    async readFile(handle, guestPath) {
      await sleep(1);
      return files.get(`${handle.id}:${guestPath}`) ?? "";
    },
    async destroy() {},
  };
}

test("deterministic PRNG, shuffle, percentiles, and bootstrap 95% CI", () => {
  const a = shuffleDeterministic(["a", "b", "c", "d"], createSeededRng(99));
  const b = shuffleDeterministic(["a", "b", "c", "d"], createSeededRng(99));
  assert.deepEqual(a, b);

  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48);

  const ci = bootstrapMedianCi([10, 11, 12, 13, 14, 15], { seed: 7, iterations: 200 });
  assert.ok(ci.low <= ci.median && ci.median <= ci.high);
});

test("pickClearWinner requires non-overlapping 95% CIs and >=5% delta", () => {
  const fast = summarizeSamples([10, 11, 10, 12, 11, 10].map((d) => ({ ok: true, durationMs: d })));
  const slow = summarizeSamples([50, 52, 51, 53, 50, 51].map((d) => ({ ok: true, durationMs: d })));
  assert.equal(pickClearWinner({ fast, slow }), "fast");

  const closeA = summarizeSamples([20, 25, 30, 35, 40].map((d) => ({ ok: true, durationMs: d })));
  const closeB = summarizeSamples([22, 26, 31, 34, 39].map((d) => ({ ok: true, durationMs: d })));
  assert.equal(pickClearWinner({ closeA, closeB }), null);
});

test("runFairBench executes all 5 interleaved scenarios, skips unconfigured adapters, and renders markdown", async () => {
  const adapters = {
    hivra: makeMockAdapter("hivra", 2),
    other: makeMockAdapter("other", 15),
    e2b: { ...createAdapters({}).e2b },
  };

  const report = await runFairBench({
    adapters,
    scenarios: [...FAIRBENCH_SCENARIOS],
    rounds: 3,
    seed: 123,
    fileBytes: 1024,
    burstConcurrency: 2,
    bootstrapIterations: 100,
  });

  assert.equal(report.scenarios.length, 5);
  assert.equal(report.skippedAdapters.length, 1);
  assert.equal(report.skippedAdapters[0].name, "e2b");
  for (const sc of report.scenarios) {
    assert.equal(sc.roundOrders.length, 3);
    assert.equal(sc.providers.hivra.okCount, 3);
    assert.equal(sc.providers.other.okCount, 3);
    assert.equal(sc.providers.hivra.errorRate, 0);
  }

  const md = formatMarkdownTable(report);
  assert.ok(md.includes("| Scenario | Provider |"));
  assert.ok(md.includes("create_to_first_cmd"));
  assert.ok(md.includes("burst_create"));
});
