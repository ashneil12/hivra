#!/usr/bin/env node
// Parallel deterministic verification runner for synthesized catalog specs.
// Runs verify-candidate.mjs --spec <file> --prune-image across a bounded pool,
// handles honest floor-RAM bumps and loopback-origin proxy retries, deletes
// failed evidence files, and appends every outcome to candidates.jsonl.
//
// Usage:
//   node scripts/catalog-curator/verify-batch.mjs \
//     --in /tmp/specs.jsonl --accepted-out /tmp/accepted.json \
//     [--concurrency 4] [--target 100]

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.resolve(SCRIPT_DIR, "../..");
const VERIFY_SCRIPT = path.join(SCRIPT_DIR, "verify-candidate.mjs");
const EVIDENCE_DIR = path.join(DASHBOARD_DIR, "catalog-curation", "evidence");
const LEDGER_PATH = path.join(DASHBOARD_DIR, "catalog-curation", "candidates.jsonl");
const CATALOG_APP_PORT_MIN = 3200;
const CATALOG_APP_PORT_MAX = 4999;
const GITHUB_APP_HOST_PORT = 3500;

function loadRegisteredManifestState() {
  const res = spawnSync(
    process.execPath,
    ["-r", "ts-node/register/transpile-only", "scripts/catalog-curator/dump-manifest.ts", "--all"],
    {
      cwd: DASHBOARD_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        TS_NODE_TRANSPILE_ONLY: "true",
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: "commonjs", moduleResolution: "node", resolveJsonModule: true }),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const usedPorts = new Set([GITHUB_APP_HOST_PORT]);
  const existingIds = new Set();
  const existingUrls = new Set();
  if (res.status === 0) {
    for (const m of JSON.parse(res.stdout)) {
      existingIds.add(m.id.toLowerCase());
      if (m.sourceUrl) existingUrls.add(m.sourceUrl.toLowerCase());
      const p = m.runtime?.hostPort ?? m.runtime?.web?.hostPort ?? m.runtime?.webService?.hostPort;
      if (Number.isInteger(p)) usedPorts.add(p);
    }
  }
  return { usedPorts, existingIds, existingUrls };
}

let portCursor = CATALOG_APP_PORT_MIN;
function nextFreePort(usedPorts) {
  const span = CATALOG_APP_PORT_MAX - CATALOG_APP_PORT_MIN + 1;
  for (let offset = 0; offset < span; offset += 1) {
    const p = CATALOG_APP_PORT_MIN + ((portCursor - CATALOG_APP_PORT_MIN + offset) % span);
    if (p === GITHUB_APP_HOST_PORT) continue;
    if (!usedPorts.has(p)) {
      usedPorts.add(p);
      portCursor = CATALOG_APP_PORT_MIN + ((p - CATALOG_APP_PORT_MIN + 1) % span);
      return p;
    }
  }
  throw new Error("Exhausted catalog hostPort range 3200-4999");
}

function assignSpecPort(spec, port) {
  if (spec.runtime.kind === "docker-web") {
    return { ...spec, runtime: { ...spec.runtime, hostPort: port } };
  }
  if (spec.runtime.kind === "docker-stack") {
    return { ...spec, runtime: { ...spec.runtime, web: { ...spec.runtime.web, hostPort: port } } };
  }
  return spec;
}

function runVerifier(specFile, timeoutMs = 420_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [VERIFY_SCRIPT, "--spec", specFile, "--force", "--prune-image"], {
      cwd: DASHBOARD_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5000).unref();
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      let parsed = null;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        /* non-json output */
      }
      resolve({ code, parsed, stdout: stdout.slice(-800), stderr: stderr.slice(-800) });
    });
  });
}

export function bumpFloorSpec(spec) {
  const curRam = spec.floor?.ram ?? 1;
  const nextRam = curRam < 2 ? 2 : curRam < 4 ? 4 : null;
  if (!nextRam) return null;
  const floor = { cpu: Math.max(spec.floor?.cpu ?? 0.5, nextRam >= 4 ? 1 : 0.5), ram: nextRam };
  const recommended = {
    cpu: Math.max(spec.recommended?.cpu ?? 1, nextRam >= 4 ? 2 : 1),
    ram: Math.max(spec.recommended?.ram ?? 2, nextRam * 2 <= 8 ? nextRam * 2 : nextRam),
  };
  const validCandidates = Array.isArray(spec.candidates)
    ? spec.candidates.filter((c) => c && c.cpu >= floor.cpu && c.ram >= floor.ram)
    : [];
  const nextCandidates = validCandidates.length > 0
    ? validCandidates
    : (recommended.cpu === floor.cpu && recommended.ram === floor.ram ? [floor] : [recommended, floor]);
  return {
    ...spec,
    floor,
    recommended,
    ...(Array.isArray(spec.candidates) ? { candidates: nextCandidates } : {}),
  };
}

function switchProxyModeLoopback(spec) {
  if (spec.runtime.kind === "docker-web" && spec.runtime.proxyMode === "standard") {
    return { ...spec, runtime: { ...spec.runtime, proxyMode: "loopback-origin" } };
  }
  if (spec.runtime.kind === "docker-stack" && spec.runtime.web?.proxyMode === "standard") {
    return {
      ...spec,
      runtime: { ...spec.runtime, web: { ...spec.runtime.web, proxyMode: "loopback-origin" } },
    };
  }
  return null;
}

function appendLedger(spec, status, note) {
  const safeNote = String(note ?? "")
    .replace(/\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/g, "<redacted-ip>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<redacted-uuid>")
    .slice(0, 240);
  const row = {
    slug: spec.id,
    name: spec.name,
    sourceUrl: spec.sourceUrl,
    license: spec.license,
    status,
    checkedAt: new Date().toISOString(),
    note: safeNote,
  };
  appendFileSync(LEDGER_PATH, JSON.stringify(row) + "\n");
}

function removeEvidence(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9-]+$/.test(slug)) return;
  const p = path.join(EVIDENCE_DIR, `${slug}.json`);
  if (!existsSync(p)) return;
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", p], { cwd: DASHBOARD_DIR, stdio: "ignore" });
  if (tracked.status === 0) {
    spawnSync("git", ["checkout", "--", p], { cwd: DASHBOARD_DIR, stdio: "ignore" });
    return;
  }
  rmSync(p, { force: true });
}

async function verifyOneWithRetries(initialSpec) {
  const work = mkdtempSync(path.join(tmpdir(), `hivra-batch-${initialSpec.id}-`));
  let spec = initialSpec;
  try {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const specFile = path.join(work, `spec-${attempt}.json`);
      writeFileSync(specFile, JSON.stringify(spec, null, 2));
      const res = await runVerifier(specFile);
      const reasons = res.parsed?.reasons ?? [res.stderr || `exit ${res.code}`];

      if (res.code === 0 && res.parsed?.verdict === "pass") {
        appendLedger(spec, "accepted", "verified via verify-candidate (boot + stability + gateway + ui-quality + floor)");
        return { ok: true, spec };
      }

      const reasonText = reasons.join(" | ");
      if (/toomanyrequests|429 too many requests|rate limit/i.test(reasonText)) {
        removeEvidence(spec.id);
        return { ok: false, rateLimited: true, slug: spec.id, reason: reasonText };
      }

      if (attempt === 1) {
        const onlyFloor = reasons.length === 1 && reasons[0].startsWith("floor:");
        const onlyGateway = reasons.length === 1 && reasons[0].startsWith("gateway:") && /origin|host|csrf|trusted|redirect/i.test(reasons[0]);
        if (onlyFloor) {
          const bumped = bumpFloorSpec(spec);
          if (bumped) {
            spec = bumped;
            continue;
          }
        } else if (onlyGateway) {
          const switched = switchProxyModeLoopback(spec);
          if (switched) {
            spec = switched;
            continue;
          }
        }
      }

      removeEvidence(spec.id);
      appendLedger(spec, "rejected", reasonText);
      return { ok: false, slug: spec.id, reason: reasonText };
    }
    removeEvidence(spec.id);
    return { ok: false, slug: spec.id, reason: "verification failed" };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const inIdx = argv.indexOf("--in");
  const outIdx = argv.indexOf("--accepted-out");
  const concIdx = argv.indexOf("--concurrency");
  const targetIdx = argv.indexOf("--target");

  const inPath = inIdx >= 0 ? argv[inIdx + 1] : "/tmp/hivra-catalog-specs.jsonl";
  const acceptedOut = outIdx >= 0 ? argv[outIdx + 1] : "/tmp/hivra-catalog-accepted.json";
  const concurrency = Math.max(1, Math.min(8, concIdx >= 0 ? Number(argv[concIdx + 1]) : 4));
  const target = targetIdx >= 0 ? Number(argv[targetIdx + 1]) : 100;

  const specs = readFileSync(inPath, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  const accepted = existsSync(acceptedOut) ? JSON.parse(readFileSync(acceptedOut, "utf8")) : [];
  const { usedPorts, existingIds, existingUrls } = loadRegisteredManifestState();
  for (const a of accepted) {
    existingIds.add(a.id.toLowerCase());
    if (a.sourceUrl) existingUrls.add(a.sourceUrl.toLowerCase());
    const p = a.runtime?.hostPort ?? a.runtime?.web?.hostPort ?? a.runtime?.webService?.hostPort;
    if (Number.isInteger(p)) usedPorts.add(p);
  }
  const seenInBatch = new Set();
  const queue = [];
  for (const rawSpec of specs) {
    const idKey = rawSpec.id.toLowerCase();
    const urlKey = (rawSpec.sourceUrl ?? "").toLowerCase();
    if (existingIds.has(idKey) || (urlKey && existingUrls.has(urlKey)) || seenInBatch.has(idKey)) continue;
    seenInBatch.add(idKey);
    queue.push(rawSpec);
  }

  let cursor = 0;
  let failed = 0;
  let rateLimited = 0;
  let stopEarly = false;

  async function worker(workerId) {
    while (!stopEarly) {
      if (accepted.length >= target) return;
      const idx = cursor++;
      if (idx >= queue.length) return;
      const assignedPort = nextFreePort(usedPorts);
      const spec = assignSpecPort(queue[idx], assignedPort);
      process.stderr.write(`[w${workerId}] (${idx + 1}/${queue.length}, acc=${accepted.length}/${target}) verifying ${spec.id}...\n`);
      const res = await verifyOneWithRetries(spec);
      if (res.ok) {
        accepted.push(res.spec);
        writeFileSync(acceptedOut, JSON.stringify(accepted, null, 2) + "\n");
        process.stderr.write(`[w${workerId}] PASS ${spec.id} (total accepted: ${accepted.length})\n`);
      } else {
        usedPorts.delete(assignedPort);
        if (res.rateLimited) {
          rateLimited += 1;
          process.stderr.write(`[w${workerId}] RATE-LIMIT ${spec.id}: ${res.reason.slice(0, 120)}\n`);
          if (rateLimited >= 5) stopEarly = true;
        } else {
          failed += 1;
          process.stderr.write(`[w${workerId}] FAIL ${spec.id}: ${String(res.reason).slice(0, 140)}\n`);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i + 1)));

  // Prune only verifier-labeled containers and volumes — never host-wide unscoped prune.
  spawnSync("docker", ["container", "prune", "-f", "--filter", "label=hivra.verify=true"], { stdio: "ignore", timeout: 30_000 });
  spawnSync("docker", ["volume", "prune", "-f", "--filter", "label=hivra.verify=true"], { stdio: "ignore", timeout: 30_000 });

  process.stdout.write(
    JSON.stringify({ accepted: accepted.length, failed, rateLimited, acceptedOut }, null, 2) + "\n",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
