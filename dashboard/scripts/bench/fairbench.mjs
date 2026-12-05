#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { createAdapters } from "./adapters.mjs";
import {
  createSeededRng,
  formatMarkdownTable,
  pickClearWinner,
  shuffleDeterministic,
  summarizeSamples,
} from "./lib/stats.mjs";

export const FAIRBENCH_SCENARIOS = Object.freeze([
  "create_to_first_cmd",
  "warm_exec",
  "file_roundtrip_1mib",
  "agent_loop_ops",
  "burst_create",
]);

async function timed(fn) {
  const start = performance.now();
  try {
    await fn();
    return { ok: true, durationMs: performance.now() - start };
  } catch (err) {
    return { ok: false, durationMs: performance.now() - start, error: err instanceof Error ? err.message : String(err) };
  }
}

async function runSingleScenarioRound(scenario, adapter, options) {
  if (scenario === "create_to_first_cmd") {
    let handle = null;
    try {
      return await timed(async () => {
        handle = await adapter.create();
        await adapter.exec(handle, "echo ready");
      });
    } finally {
      if (handle) await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "warm_exec") {
    let handle = null;
    try {
      try {
        handle = await adapter.create();
        await adapter.exec(handle, "true");
      } catch (err) {
        return { ok: false, durationMs: 0, error: err instanceof Error ? err.message : String(err) };
      }
      return await timed(async () => {
        await adapter.exec(handle, "echo warm");
      });
    } finally {
      if (handle) await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "file_roundtrip_1mib") {
    let handle = null;
    const payloadBytes = options.fileBytes ?? 1024 * 1024;
    const payloadB64 = Buffer.alloc(payloadBytes, 0x41).toString("base64");
    try {
      try {
        handle = await adapter.create();
      } catch (err) {
        return { ok: false, durationMs: 0, error: err instanceof Error ? err.message : String(err) };
      }
      return await timed(async () => {
        await adapter.writeFile(handle, "/tmp/fairbench-1mib.bin", payloadB64);
        const got = await adapter.readFile(handle, "/tmp/fairbench-1mib.bin");
        if (got.length !== payloadB64.length) {
          throw new Error(`roundtrip length mismatch: expected ${payloadB64.length}, got ${got.length}`);
        }
      });
    } finally {
      if (handle) await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "agent_loop_ops") {
    let handle = null;
    try {
      try {
        handle = await adapter.create();
      } catch (err) {
        return { ok: false, durationMs: 0, error: err instanceof Error ? err.message : String(err) };
      }
      return await timed(async () => {
        await adapter.exec(handle, "mkdir -p /tmp/agent-loop");
        await adapter.writeFile(handle, "/tmp/agent-loop/step.txt", Buffer.from("step-1").toString("base64"));
        await adapter.exec(handle, "cat /tmp/agent-loop/step.txt");
        await adapter.exec(handle, "rm -rf /tmp/agent-loop");
      });
    } finally {
      if (handle) await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "burst_create") {
    const burstCount = options.burstConcurrency ?? 3;
    const handles = [];
    try {
      return await timed(async () => {
        const results = await Promise.allSettled(
          Array.from({ length: burstCount }, () =>
            adapter.create().then((h) => {
              handles.push(h);
              return h;
            }),
          ),
        );
        const firstRejected = results.find((r) => r.status === "rejected");
        if (firstRejected && firstRejected.status === "rejected") {
          throw firstRejected.reason;
        }
        const created = results.map((r) => r.value);
        await Promise.all(created.map((h) => adapter.exec(h, "echo burst")));
      });
    } finally {
      await Promise.all(handles.map((h) => adapter.destroy(h).catch(() => {})));
    }
  }

  throw new Error(`Unknown scenario: ${scenario}`);
}

export async function runFairBench(options = {}) {
  const seed = options.seed ?? 42;
  const rounds = options.rounds ?? 5;
  if (!Number.isInteger(rounds) || rounds < 1) {
    throw new Error(`Invalid rounds: must be integer >= 1 (got ${String(rounds)})`);
  }
  if (!Number.isInteger(seed)) {
    throw new Error(`Invalid seed: must be an integer (got ${String(seed)})`);
  }
  const scenarios = options.scenarios ?? [...FAIRBENCH_SCENARIOS];
  for (const sc of scenarios) {
    if (!FAIRBENCH_SCENARIOS.includes(sc)) {
      throw new Error(`Unknown scenario: ${sc}`);
    }
  }

  const allAdapters = options.adapters ?? createAdapters(options.env ?? process.env);
  const providerFilter = options.providers ? new Set(options.providers) : null;
  const rng = createSeededRng(seed);

  const activeAdapters = [];
  const skippedAdapters = [];
  for (const adapter of Object.values(allAdapters)) {
    if (providerFilter && !providerFilter.has(adapter.name)) continue;
    if (adapter.configured) activeAdapters.push(adapter);
    else skippedAdapters.push({ name: adapter.name, reason: adapter.skipReason ?? "not configured" });
  }

  const scenarioReports = [];
  for (const scenarioName of scenarios) {
    const samplesByProvider = Object.fromEntries(activeAdapters.map((a) => [a.name, []]));
    const roundOrders = [];
    for (let r = 0; r < rounds; r += 1) {
      const order = shuffleDeterministic(activeAdapters, rng);
      roundOrders.push(order.map((a) => a.name));
      for (const adapter of order) {
        const sample = await runSingleScenarioRound(scenarioName, adapter, options);
        samplesByProvider[adapter.name].push(sample);
      }
    }

    const providerSummaries = {};
    for (const adapter of activeAdapters) {
      providerSummaries[adapter.name] = summarizeSamples(samplesByProvider[adapter.name], {
        seed: seed + scenarioReports.length * 101,
        bootstrapIterations: options.bootstrapIterations ?? 400,
      });
    }

    scenarioReports.push({
      name: scenarioName,
      rounds,
      roundOrders,
      providers: providerSummaries,
      clearWinner: pickClearWinner(providerSummaries),
    });
  }

  return {
    version: 1,
    seed,
    rounds,
    skippedAdapters,
    scenarios: scenarioReports,
  };
}

export function parseCliArgs(argv) {
  const opts = { help: false, json: false, rounds: 5, seed: 42, scenarios: [...FAIRBENCH_SCENARIOS], providers: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--rounds") {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --rounds value: ${String(raw)}`);
      }
      opts.rounds = parsed;
    } else if (arg === "--seed") {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed)) {
        throw new Error(`Invalid --seed value: ${String(raw)}`);
      }
      opts.seed = parsed;
    } else if (arg === "--scenarios") {
      const raw = argv[++i];
      const list = raw ? raw.split(",").filter(Boolean) : [];
      if (!list.length || list.some((s) => !FAIRBENCH_SCENARIOS.includes(s))) {
        throw new Error(`Invalid --scenarios value: ${String(raw)}`);
      }
      opts.scenarios = list;
    } else if (arg === "--providers") {
      const raw = argv[++i];
      const list = raw ? raw.split(",").filter(Boolean) : [];
      if (!list.length) throw new Error("Invalid --providers value");
      opts.providers = list;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        "Usage: fairbench.mjs [--rounds N] [--seed N] [--scenarios s1,s2] [--providers p1,p2] [--json]\n",
      );
      process.exit(0);
    }
    const report = await runFairBench(opts);
    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatMarkdownTable(report) + "\n");
      if (report.skippedAdapters.length) {
        process.stdout.write(
          "\nSkipped unconfigured providers: " +
            report.skippedAdapters.map((s) => `${s.name} (${s.reason})`).join(", ") +
            "\n",
        );
      }
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}
