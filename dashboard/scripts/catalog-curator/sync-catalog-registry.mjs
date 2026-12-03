#!/usr/bin/env node
// Sync verified catalog wave manifests into the Hivra registry:
//   1. Verifies EVERY manifest has a committed verdict==="pass" evidence file.
//   2. Writes the wave to dashboard/src/lib/hivra/catalog-manifests/manifests/waves/wave-NN.json.
//   3. Regenerates imports, RAW_MANIFESTS, and UNIVERSAL_CATALOG_IDS in manifests/index.ts.
//   4. Syncs apps/shared/native-contract/route-grammar.v1.json value-set routes.
//   5. Updates docs/STATUS.md catalog entry count.
//
// Usage:
//   node scripts/catalog-curator/sync-catalog-registry.mjs --wave 1 --in /tmp/accepted.json

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.resolve(SCRIPT_DIR, "../..");
const REPO_ROOT = path.resolve(DASHBOARD_DIR, "..");
const EVIDENCE_DIR = path.join(DASHBOARD_DIR, "catalog-curation", "evidence");
const MANIFESTS_DIR = path.join(DASHBOARD_DIR, "src", "lib", "hivra", "catalog-manifests", "manifests");
const WAVES_DIR = path.join(MANIFESTS_DIR, "waves");
const INDEX_TS_PATH = path.join(MANIFESTS_DIR, "index.ts");
const ROUTE_GRAMMAR_PATH = path.join(REPO_ROOT, "apps", "shared", "native-contract", "route-grammar.v1.json");
const STATUS_MD_PATH = path.join(REPO_ROOT, "docs", "STATUS.md");
const GITHUB_APP_HOST_PORT = 3500;

export function assertVerifiedEvidence(manifests, evidenceDir = EVIDENCE_DIR) {
  const missing = [];
  for (const m of manifests) {
    const p = path.join(evidenceDir, `${m.id}.json`);
    if (!existsSync(p)) {
      missing.push(`${m.id}: missing evidence file`);
      continue;
    }
    const doc = JSON.parse(readFileSync(p, "utf8"));
    if (doc.verdict !== "pass") {
      missing.push(`${m.id}: verdict is ${doc.verdict}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Refusing to register unverified manifests:\n${missing.join("\n")}`);
  }
}

export function syncRouteGrammarDoc(grammar, catalogIds) {
  const updated = structuredClone(grammar);
  const cases = Array.isArray(updated.cases) ? updated.cases : [];
  const existing = new Set(cases.map((c) => c.input));
  for (const id of catalogIds) {
    const launchInput = `/dashboard/launch?profile=${id}&stage=choose`;
    const infraInput = `/dashboard/infrastructure?launch=${id}`;
    if (!existing.has(launchInput)) {
      cases.push({
        family: "value-set",
        input: launchInput,
        expect: launchInput,
      });
      existing.add(launchInput);
    }
    if (!existing.has(infraInput)) {
      cases.push({
        family: "value-set",
        input: infraInput,
        expect: infraInput,
      });
      existing.add(infraInput);
    }
  }
  updated.cases = cases;
  return updated;
}

export function syncStatusMdText(statusText, totalCount) {
  if (!/catalog now holds \d+ entries/.test(statusText)) {
    throw new Error("Could not find 'catalog now holds <N> entries' in docs/STATUS.md");
  }
  return statusText.replace(/catalog now holds \d+ entries/, `catalog now holds ${totalCount} entries`);
}

function listWaveFiles() {
  if (!existsSync(WAVES_DIR)) return [];
  return readdirSync(WAVES_DIR)
    .filter((f) => /^wave-\d+\.json$/.test(f))
    .sort();
}

function rewriteManifestIndex(waveFiles, allIds) {
  const waveImports = waveFiles.map((file) => {
    const num = /^wave-(\d+)\.json$/.exec(file)[1];
    return `import WAVE_${num}_MANIFESTS from "./waves/${file}";`;
  });
  const waveSpreads = waveFiles.map((file) => {
    const num = /^wave-(\d+)\.json$/.exec(file)[1];
    return `  ...(WAVE_${num}_MANIFESTS as readonly CatalogAppManifest[]),`;
  });

  const idsLines = allIds.map((id) => `  "${id}",`).join("\n");
  const content = `// Universal catalog manifest registry.
//
// Entries live in one file per category group under catalog-manifests/manifests/
// plus verified JSON wave modules under manifests/waves/; this module
// concatenates them in display order and validates every manifest at module load
// so malformed entries fail fast in tests and builds before reaching Launch or
// the guest provisioner.
//
// Adding a new open-source agent or app to Hivra means adding one validated
// entry to the right category or wave file. No SQL migration and no provisioner
// release is needed once the catalog-app runner is deployed.

import { CatalogAppManifestSchema, type CatalogAppManifest } from "../schema";
import { AI_INFRA_MANIFESTS } from "./ai-infra";
import { AI_WORKSPACE_MANIFESTS } from "./ai-workspaces";
import { CODING_AGENT_MANIFESTS } from "./coding-agents";
import { DASHBOARD_MANIFESTS } from "./dashboards";
import { DEV_TOOL_MANIFESTS } from "./dev-tools";
import { MEDIA_MANIFESTS } from "./media";
import { MONITORING_OPS_MANIFESTS } from "./monitoring-ops";
import { PERSONAL_AGENT_MANIFESTS } from "./personal-agents";
import { PRODUCTIVITY_MANIFESTS } from "./productivity";
${waveImports.join("\n")}

const RAW_MANIFESTS: readonly CatalogAppManifest[] = [
  ...PERSONAL_AGENT_MANIFESTS,
  ...CODING_AGENT_MANIFESTS,
  ...AI_WORKSPACE_MANIFESTS,
  ...AI_INFRA_MANIFESTS,
  ...DEV_TOOL_MANIFESTS,
  ...PRODUCTIVITY_MANIFESTS,
  ...DASHBOARD_MANIFESTS,
  ...MONITORING_OPS_MANIFESTS,
  ...MEDIA_MANIFESTS,
${waveSpreads.join("\n")}
];

export const UNIVERSAL_CATALOG_MANIFESTS: readonly CatalogAppManifest[] = RAW_MANIFESTS.map((entry) =>
  CatalogAppManifestSchema.parse(entry),
);

export const UNIVERSAL_CATALOG_IDS = [
${idsLines}
] as const;

export type UniversalCatalogAppId = (typeof UNIVERSAL_CATALOG_IDS)[number];

// The id list exists for the literal union type; keep it honest against the
// manifests so Launch profiles, route-grammar value sets and catalog lookups
// can never drift from what is actually registered.
{
  const manifestIds = UNIVERSAL_CATALOG_MANIFESTS.map((manifest) => manifest.id).sort();
  const listedIds = [...UNIVERSAL_CATALOG_IDS].sort();
  if (manifestIds.length !== listedIds.length || manifestIds.some((id, index) => id !== listedIds[index])) {
    throw new Error("UNIVERSAL_CATALOG_IDS is out of sync with UNIVERSAL_CATALOG_MANIFESTS");
  }
}
`;
  writeFileSync(INDEX_TS_PATH, content);
}

function readAllManifestsViaTsNode() {
  const code = `
    const { AI_INFRA_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/ai-infra.ts");
    const { AI_WORKSPACE_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/ai-workspaces.ts");
    const { CODING_AGENT_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/coding-agents.ts");
    const { DASHBOARD_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/dashboards.ts");
    const { DEV_TOOL_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/dev-tools.ts");
    const { MEDIA_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/media.ts");
    const { MONITORING_OPS_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/monitoring-ops.ts");
    const { PERSONAL_AGENT_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/personal-agents.ts");
    const { PRODUCTIVITY_MANIFESTS } = require("./src/lib/hivra/catalog-manifests/manifests/productivity.ts");
    const base = [
      ...PERSONAL_AGENT_MANIFESTS,
      ...CODING_AGENT_MANIFESTS,
      ...AI_WORKSPACE_MANIFESTS,
      ...AI_INFRA_MANIFESTS,
      ...DEV_TOOL_MANIFESTS,
      ...PRODUCTIVITY_MANIFESTS,
      ...DASHBOARD_MANIFESTS,
      ...MONITORING_OPS_MANIFESTS,
      ...MEDIA_MANIFESTS,
    ];
    process.stdout.write(JSON.stringify(base));
  `;
  const res = spawnSync(
    process.execPath,
    ["-r", "ts-node/register/transpile-only", "-e", code],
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
  if (res.status !== 0) throw new Error(`base manifest read failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function main() {
  const argv = process.argv.slice(2);
  const waveIdx = argv.indexOf("--wave");
  const inIdx = argv.indexOf("--in");
  if (waveIdx < 0 || inIdx < 0) {
    console.error("usage: sync-catalog-registry.mjs --wave <N> --in <accepted.json>");
    process.exit(2);
  }
  const waveNum = String(Number(argv[waveIdx + 1])).padStart(2, "0");
  const inPath = argv[inIdx + 1];
  const incoming = JSON.parse(readFileSync(inPath, "utf8"));
  if (!Array.isArray(incoming) || incoming.length === 0) {
    throw new Error("Input accepted.json must be a non-empty array of manifests");
  }

  assertVerifiedEvidence(incoming);

  const baseManifests = readAllManifestsViaTsNode();
  const existingWaves = listWaveFiles().filter((f) => f !== `wave-${waveNum}.json`);
  const priorWaveManifests = existingWaves.flatMap((f) => JSON.parse(readFileSync(path.join(WAVES_DIR, f), "utf8")));
  const priorAll = [...baseManifests, ...priorWaveManifests];
  const existingIds = new Set(priorAll.map((m) => m.id));
  const usedPorts = new Set([GITHUB_APP_HOST_PORT]);
  for (const m of priorAll) {
    const p = m.runtime?.hostPort ?? m.runtime?.web?.hostPort ?? m.runtime?.webService?.hostPort;
    if (Number.isInteger(p)) usedPorts.add(p);
  }

  const dedupedIncoming = [];
  for (const m of incoming) {
    if (existingIds.has(m.id)) continue;
    const p = m.runtime?.hostPort ?? m.runtime?.web?.hostPort ?? m.runtime?.webService?.hostPort;
    if (!Number.isInteger(p) || usedPorts.has(p)) {
      throw new Error(`Port collision or invalid port ${p} for ${m.id}`);
    }
    usedPorts.add(p);
    existingIds.add(m.id);
    dedupedIncoming.push(m);
  }

  mkdirSync(WAVES_DIR, { recursive: true });
  const waveFile = `wave-${waveNum}.json`;
  writeFileSync(path.join(WAVES_DIR, waveFile), JSON.stringify(dedupedIncoming, null, 2) + "\n");

  const waveFiles = listWaveFiles();
  const allManifests = [
    ...baseManifests,
    ...waveFiles.flatMap((f) => JSON.parse(readFileSync(path.join(WAVES_DIR, f), "utf8"))),
  ];
  const allIds = allManifests.map((m) => m.id);

  rewriteManifestIndex(waveFiles, allIds);

  const grammar = JSON.parse(readFileSync(ROUTE_GRAMMAR_PATH, "utf8"));
  const nextGrammar = syncRouteGrammarDoc(grammar, allIds);
  writeFileSync(ROUTE_GRAMMAR_PATH, JSON.stringify(nextGrammar, null, 2) + "\n");

  const statusText = readFileSync(STATUS_MD_PATH, "utf8");
  writeFileSync(STATUS_MD_PATH, syncStatusMdText(statusText, allIds.length));

  process.stdout.write(
    JSON.stringify({ waveFile, added: dedupedIncoming.length, totalRegistered: allIds.length }, null, 2) + "\n",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
