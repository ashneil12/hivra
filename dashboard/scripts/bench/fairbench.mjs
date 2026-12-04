#!/usr/bin/env node
import { performance } from "node:perf_hooks";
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
    const sample = await timed(async () => {
      handle = await adapter.create();
      await adapter.exec(handle, "echo ready");
    });
    if (handle) await adapter.destroy(handle).catch(() => {});
    return sample;
  }

  if (scenario === "warm_exec") {
    const handle = await adapter.create();
    try {
      await adapter.exec(handle, "true");
      return await timed(async () => {
        await adapter.exec(handle, "echo warm");
      });
    } finally {
      await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "file_roundtrip_1mib") {
    const handle = await adapter.create();
    const payloadBytes = options.fileBytes ?? 1024 * 1024;
    const payloadB64 = Buffer.alloc(payloadBytes, 0x41).toString("base64");
    try {
      return await timed(async () => {
        await adapter.writeFile(handle, "/tmp/fairbench-1mib.bin", payloadB64);
        const got = await adapter.readFile(handle, "/tmp/fairbench-1mib.bin");
        if (got.length !== payloadB64.length) {
          throw new Error(`roundtrip length mismatch: expected ${payloadB64.length}, got ${got.length}`);
        }
      });
    } finally {
      await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "agent_loop_ops") {
    const handle = await adapter.create();
    try {
      return await timed(async () => {
        await adapter.exec(handle, "mkdir -p /tmp/agent-loop");
        await adapter.writeFile(handle, "/tmp/agent-loop/step.txt", Buffer.from("step-1").toString("base64"));
        await adapter.exec(handle, "cat /tmp/agent-loop/step.txt");
        await adapter.exec(handle, "rm -rf /tmp/agent-loop");
      });
    } finally {
      await adapter.destroy(handle).catch(() => {});
    }
  }

  if (scenario === "burst_create") {
    const burstCount = options.burstConcurrency ?? 3;
    const handles = [];
    const sample = await timed(async () => {
      const created = await Promise.all(Array.from({ length: burstCount }, () => adapter.create()));
      handles.push(...created);
      await Promise.all(created.map((h) => adapter.exec(h, "echo burst")));
    });
    await Promise.all(handles.map((h) => adapter.destroy(h).catch(() => {})));
    return sample;
  }

  throw new Error(`Unknown scenario: ${scenario}`);
}

export async function runFairBench(options = {}) {
  const seed = options.seed ?? 42;
  const rounds = options.rounds ?? 5;
  const scenarios = options.scenarios ?? [...FAIRBENCH_SCENARIOS];
  const allAdapters = options.adapters ?? createAdapters(options.env ?? process.env);
  const rng = createSeededRng(seed);

  const activeAdapters = [];
  const skippedAdapters = [];
  for (const adapter of Object.values(allAdapters)) {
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

function parseCliArgs(argv) {
  const opts = { json: false, rounds: 5, seed: 42, scenarios: [...FAIRBENCH_SCENARIOS] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--rounds" && argv[i + 1]) opts.rounds = Number(argv[++i]);
    else if (arg === "--seed" && argv[i + 1]) opts.seed = Number(argv[++i]);
    else if (arg === "--scenarios" && argv[i + 1]) opts.scenarios = argv[++i].split(",").filter(Boolean);
  }
  return opts;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseCliArgs(process.argv.slice(2));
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
}
