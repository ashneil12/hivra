import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAdapters, createHttpSandboxAdapter } from "./adapters.mjs";
import { FAIRBENCH_SCENARIOS, parseCliArgs, runFairBench } from "./fairbench.mjs";
import {
  bootstrapMedianCi,
  createSeededRng,
  formatMarkdownTable,
  percentile,
  pickClearWinner,
  shuffleDeterministic,
  summarizeSamples,
} from "./lib/stats.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

test("deterministic PRNG, shuffle, percentiles, and bootstrap 95% CI edge cases", () => {
  const a = shuffleDeterministic(["a", "b", "c", "d"], createSeededRng(99));
  const b = shuffleDeterministic(["a", "b", "c", "d"], createSeededRng(99));
  assert.deepEqual(a, b);

  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48);
  assert.ok(Number.isNaN(percentile([10, 20], Number.NaN)));

  const ciSingle = bootstrapMedianCi([10], { seed: 7, iterations: 100 });
  assert.equal(ciSingle.median, 10);
  assert.ok(Number.isNaN(ciSingle.low) && Number.isNaN(ciSingle.high));

  const ci = bootstrapMedianCi([10, 11, 12, 13, 14, 15], { seed: 7, iterations: 200 });
  assert.ok(ci.low <= ci.median && ci.median <= ci.high);

  const negFiltered = summarizeSamples([
    { ok: true, durationMs: -5 },
    { ok: true, durationMs: 10 },
  ]);
  assert.equal(negFiltered.okCount, 1);
  assert.equal(negFiltered.errorCount, 1);
});

test("pickClearWinner requires >=2 providers, >=3 samples, non-overlapping 95% CIs, and >=5% delta", () => {
  const fast = summarizeSamples([10, 11, 10, 12, 11, 10].map((d) => ({ ok: true, durationMs: d })));
  const slow = summarizeSamples([50, 52, 51, 53, 50, 51].map((d) => ({ ok: true, durationMs: d })));
  assert.equal(pickClearWinner({ fast, slow }), "fast");
  assert.equal(pickClearWinner({ fast }), null);

  const n1Fast = summarizeSamples([{ ok: true, durationMs: 5 }]);
  const n1Slow = summarizeSamples([{ ok: true, durationMs: 500 }]);
  assert.equal(pickClearWinner({ n1Fast, n1Slow }), null);

  const closeA = summarizeSamples([20, 25, 30, 35, 40].map((d) => ({ ok: true, durationMs: d })));
  const closeB = summarizeSamples([22, 26, 31, 34, 39].map((d) => ({ ok: true, durationMs: d })));
  assert.equal(pickClearWinner({ closeA, closeB }), null);
});

test("runFairBench executes all 5 scenarios, skips unconfigured adapters, and renders markdown", async () => {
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

test("burst_create partial failure destroys created sandboxes and create() errors record as ok:false", async () => {
  let createCalls = 0;
  const destroyed = [];
  const flaky = {
    name: "flaky",
    configured: true,
    skipReason: null,
    async create() {
      createCalls += 1;
      if (createCalls === 2) throw new Error("boom on second create");
      return { id: `sb-${createCalls}` };
    },
    async exec() {
      return { stdout: "" };
    },
    async writeFile() {},
    async readFile() {
      return "";
    },
    async destroy(h) {
      destroyed.push(h.id);
    },
  };

  const report = await runFairBench({
    adapters: { flaky },
    scenarios: ["burst_create", "warm_exec"],
    rounds: 1,
    burstConcurrency: 3,
    bootstrapIterations: 20,
  });

  // In burst_create, creates #1 and #3 succeeded while #2 threw -> both #1 and #3 must be destroyed!
  assert.deepEqual(destroyed.slice(0, 2).sort(), ["sb-1", "sb-3"]);
  assert.equal(report.scenarios[0].providers.flaky.errorCount, 1);
});

test("createHttpSandboxAdapter rejects missing sandbox id and non-zero exec exitCode", async () => {
  const missingIdAdapter = createHttpSandboxAdapter("test", "https://api.example.com/", "key", {
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  await assert.rejects(() => missingIdAdapter.create(), /missing sandbox id/);

  const nonZeroExecAdapter = createHttpSandboxAdapter("test", "https://api.example.com", "key", {
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ exitCode: 127, stdout: "" }) }),
  });
  await assert.rejects(() => nonZeroExecAdapter.exec({ id: "sb-1" }, "missing"), /exited with code 127/);
});

test("CLI validates invalid flags and exits 2", () => {
  assert.throws(() => parseCliArgs(["--rounds", "abc"]), /Invalid --rounds/);
  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown argument/);
  const res = spawnSync(process.execPath, [path.join(__dirname, "fairbench.mjs"), "--rounds", "abc"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 2);
});
