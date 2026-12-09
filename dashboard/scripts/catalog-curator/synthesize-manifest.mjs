#!/usr/bin/env node
// Synthesize schema-valid CatalogAppManifest specs from discovered GitHub repos.
// Uses the same Compose + README docker-run detector as Hivra's GitHub Link
// deploy flow, pre-checks linux/amd64 container image availability, allocates
// unique ports in 3200..4999 (skipping 3500 reserved for github-app), and
// validates every manifest against CatalogAppManifestSchema.
//
// Usage:
//   node scripts/catalog-curator/synthesize-manifest.mjs \
//     --in /tmp/queue.jsonl --out /tmp/specs.jsonl [--offset 0] [--limit 150] [--concurrency 6]

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectDockerImage } from "./verify-candidate.mjs";

const DASHBOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const CATALOG_APP_PORT_MIN = 3200;
export const CATALOG_APP_PORT_MAX = 4999;
export const GITHUB_APP_HOST_PORT = 3500;

const ACCENT_PALETTE = [
  "#0ea5e9", "#6366f1", "#10b981", "#f59e0b", "#ec4899",
  "#8b5cf6", "#14b8a6", "#f97316", "#3b82f6", "#22c55e",
];

const NON_WEB_DEFAULT_TAGS = {
  postgres: "16-alpine",
  "library/postgres": "16-alpine",
  redis: "7-alpine",
  "library/redis": "7-alpine",
  valkey: "8-alpine",
  "valkey/valkey": "8-alpine",
  mariadb: "11",
  mysql: "8.4",
  mongo: "7",
  "library/mongo": "7",
  memcached: "1.6-alpine",
  "rabbitmq": "3-management-alpine",
  "minio/minio": "RELEASE.2025-02-07T23-21-09Z",
};

export function allocateNextPort(usedPorts) {
  for (let port = CATALOG_APP_PORT_MIN; port <= CATALOG_APP_PORT_MAX; port += 1) {
    if (port === GITHUB_APP_HOST_PORT) continue;
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
  throw new Error("Exhausted catalog hostPort range 3200-4999");
}

export function toCatalogSlug(repoName, existingSlugs) {
  const trimHyphens = (s) => {
    let a = 0, b = s.length;
    while (a < b && s.charCodeAt(a) === 45) a += 1;
    while (b > a && s.charCodeAt(b - 1) === 45) b -= 1;
    return s.slice(a, b);
  };
  let base = trimHyphens(
    String(repoName ?? "")
      .toLowerCase()
      .replace(/^docker-/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-{2,}/g, "-"),
  );
  if (!/^[a-z]/.test(base)) base = `app-${base}`;
  if (base.length < 3) base = `${base}-app`;
  if (base.length > 36) base = trimHyphens(base.slice(0, 36));
  if (!existingSlugs.has(base)) return base;
  for (let n = 2; n < 20; n += 1) {
    const candidate = `${base.slice(0, 33)}-${n}`;
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return null;
}

const DANGLING_END_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "with", "for", "of", "to", "in", "on",
  "at", "by", "from", "into", "onto", "that", "which", "who", "as", "is", "are",
  "be", "been", "being", "it", "its", "this", "these", "those", "your", "our",
  "their", "via", "using", "without", "within", "about", "through", "over",
]);

export function cleanProse(text, maxLen, fallback) {
  let out = String(text ?? "")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\bself-managed\b/gi, "self-hosted")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length < 10) out = fallback;
  if (out.length > maxLen) {
    const window = out.slice(0, maxLen);
    // Prefer ending at a full sentence boundary when it keeps enough substance.
    const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
    if (sentenceEnd >= Math.min(36, Math.floor(maxLen * 0.45))) {
      out = window.slice(0, sentenceEnd + 1).trim();
    } else {
      const cut = out.slice(0, maxLen - 1);
      const lastSpace = cut.lastIndexOf(" ");
      out = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
      const words = out.split(" ");
      while (words.length > 4 && DANGLING_END_WORDS.has(words[words.length - 1].toLowerCase().replace(/[^a-z]/g, ""))) {
        words.pop();
      }
      const joined = words.join(" ");
      let endIdx = joined.length;
      while (endIdx > 0 && ",;:- \t\r\n".includes(joined[endIdx - 1])) endIdx -= 1;
      out = joined.slice(0, endIdx);
      if (!/[.!?]$/.test(out)) out = `${out}.`;
    }
  }
  return out;
}

function classifyRepo(candidate) {
  const hay = `${candidate.fullName} ${candidate.description} ${(candidate.topics ?? []).join(" ")}`.toLowerCase();
  const isAgent = /\b(ai[- ]agent|coding[- ]agent|autonomous[- ]agent|llm[- ]agent|chatbot|llm[- ]ui|rag|agentic|mcp)\b/.test(hay);
  const jobs = new Set(["self-hosted"]);
  let icon = "globe";
  let badge = "Self-Hosted";

  if (isAgent) {
    jobs.add("assistant");
    icon = "bot";
    badge = "AI Agent";
  }
  if (/\b(workflow|automation|cron|pipeline|orchestrat|scheduler)\b/.test(hay)) {
    jobs.add("automation");
    icon = "workflow";
    badge = "Automation";
  }
  if (/\b(git|ci\/cd|code|ide|developer|api|swagger|database|sql|debug|devops)\b/.test(hay)) {
    jobs.add("coding");
    if (icon === "globe") icon = "code";
    if (badge === "Self-Hosted") badge = "Dev Tool";
  }
  if (/\b(monitor|uptime|metrics|observability|status|telemetry|log|trace)\b/.test(hay)) {
    jobs.add("automation");
    icon = "activity";
    badge = "Monitoring";
  }
  if (/\b(chat|forum|mail|messaging|social|irc|matrix|comment)\b/.test(hay)) {
    jobs.add("messages");
    if (badge === "Self-Hosted") badge = "Messaging";
  }
  if (/\b(wiki|notes|search|knowledge|bookmark|rss|research|analytics|bi)\b/.test(hay)) {
    jobs.add("research");
    if (icon === "globe") icon = "layers";
    if (badge === "Self-Hosted") badge = "Knowledge";
  }

  return {
    category: isAgent ? "agent" : "app",
    jobs: [...jobs].slice(0, 4),
    icon,
    badge,
  };
}

const SHARED_MEMORY_AGENT_INTENT_RE =
  /\b(ai agents?|coding agents?|software engineering agent|marketing agent|general-purpose .* agent|autonomous(?:,\s*persistent)?(?: personal)? ai agents?|multi-agent|agent orchestrat\w*|agent framework|farm of .* agents|team of ai bots|personal ai assistant|ai assistant|ai companion|ai home companion|ai chat assistant|ai chat workspace|open-source chatgpt|ai workspace for ai agents|control plane for ai agents|remote control for your coding agents|build ai agents|self-hosted ai agent|pi coding agent|llm chat|chat interface for llms|claude code|openclaw|codex|hermes)\b/i;

const SHARED_MEMORY_NON_AGENT_EXCLUDE_RE =
  /\b(vector database|vector search|model server|api server|api proxy|api2api|2api|router|gateway|load balancer|media server|jellyfin|plex|latex|file browser|file server|smb|sftp|podcast|supermarket|meal planner|recipe|email testing|smtp|rss|atom|feed manager|analytics|visibility tracking|artifact server|web search|tavily|design editor|kubernetes|note-taking|evernote|obsidian|google keep|jira alternative|stock portfolio|contact management|file and note sharing|langfuse|monitoring and management of ai|nutrition|gym|workout|uptime|monitor|torrent|download|music|book|comic|manga|calendar|finance|budget|invoice|erp|crm|cms|blog|search and research infrastructure|agent infrastructure|business os|persistent memory for ai|graphics card|run large ai chat models)\b/i;

function inferSharedMemoryMode(name, tagline) {
  const summary = `${name || ""} — ${tagline || ""}`;
  if (SHARED_MEMORY_NON_AGENT_EXCLUDE_RE.test(summary)) return "none";
  return SHARED_MEMORY_AGENT_INTENT_RE.test(summary) ? "compatible" : "none";
}

function buildKeywords(slug, candidate) {
  const raw = [
    slug,
    candidate.name.toLowerCase(),
    "self-hosted",
    "open-source",
    ...(candidate.topics ?? []),
  ];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 36);
    if (clean.length >= 2 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    if (out.length >= 10) break;
  }
  while (out.length < 2) out.push("docker");
  return out;
}

function dedupVolumes(volumes) {
  const seenPath = new Set();
  const seenName = new Set();
  const out = [];
  for (const v of volumes ?? []) {
    if (!v || !v.mountPath || seenPath.has(v.mountPath)) continue;
    let name = v.name || "data";
    let n = 2;
    while (seenName.has(name)) { name = `${(v.name || "data").slice(0, 26)}-${n++}`; }
    seenPath.add(v.mountPath);
    seenName.add(name);
    out.push({ name, mountPath: v.mountPath });
    if (out.length >= 8) break;
  }
  return out;
}

function sanitizeDetectedRuntime(runtime, hostPort) {
  if (!runtime) return null;
  if (runtime.kind === "docker-web") {
    const deduped = dedupVolumes(runtime.volumes);
    const volumes = deduped.length > 0 ? deduped : [{ name: "data", mountPath: "/data" }];
    return {
      ...runtime,
      hostPort,
      volumes,
      proxyMode: runtime.proxyMode ?? "standard",
    };
  }
  if (runtime.kind === "docker-stack") {
    const webName = runtime.web?.service;
    const services = (runtime.services ?? []).map((svc) => {
      if (svc.name !== webName && svc.imageTag === "latest") {
        const pinned = NON_WEB_DEFAULT_TAGS[svc.imageRepo] ?? null;
        if (!pinned) return null;
        return { ...svc, imageTag: pinned };
      }
      return svc;
    });
    if (services.some((s) => !s)) return null;
    return {
      ...runtime,
      services,
      web: {
        ...runtime.web,
        hostPort,
        proxyMode: runtime.web?.proxyMode ?? "standard",
      },
    };
  }
  return null;
}

function runDetectorBatch(candidates) {
  // Execute the real TypeScript inspectPublicGitHubRepo in one Node child
  // process so we share 100% of the Compose + README docker-run detection logic.
  const helperCode = `
    const { inspectPublicGitHubRepo } = require("./src/app/api/hivra/github-deploy/inspect/route.ts");
    const fs = require("node:fs");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const token = process.env.GITHUB_TOKEN || null;
    (async () => {
      const results = new Array(input.length);
      let cursor = 0;
      async function worker() {
        while (true) {
          const i = cursor++;
          if (i >= input.length) return;
          const item = input[i];
          try {
            const det = await inspectPublicGitHubRepo("https://github.com/" + item.fullName, { githubToken: token });
            results[i] = { fullName: item.fullName, ok: true, det };
          } catch (err) {
            results[i] = { fullName: item.fullName, ok: false, error: String(err && err.message ? err.message : err) };
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(5, input.length) }, () => worker()));
      process.stdout.write(JSON.stringify(results));
    })();
  `;
  const res = spawnSync(
    process.execPath,
    ["-r", "ts-node/register/transpile-only", "-r", "tsconfig-paths/register", "-e", helperCode],
    {
      cwd: DASHBOARD_DIR,
      input: JSON.stringify(candidates),
      encoding: "utf8",
      timeout: 300_000,
      env: {
        ...process.env,
        TS_NODE_TRANSPILE_ONLY: "true",
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: "commonjs", moduleResolution: "node", resolveJsonModule: true }),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (res.status !== 0) {
    throw new Error(`detector batch failed: ${(res.stderr || res.stdout || "").slice(0, 400)}`);
  }
  return JSON.parse(res.stdout);
}

function validateManifestsWithSchema(manifests) {
  const code = `
    const { CatalogAppManifestSchema } = require("./src/lib/hivra/catalog-manifests/schema.ts");
    const fs = require("node:fs");
    const items = JSON.parse(fs.readFileSync(0, "utf8"));
    const out = items.map((m) => {
      const parsed = CatalogAppManifestSchema.safeParse(m);
      return parsed.success ? { ok: true, data: parsed.data } : { ok: false, id: m.id, error: parsed.error.issues.map((i) => i.path.join(".") + ": " + i.message).join("; ") };
    });
    process.stdout.write(JSON.stringify(out));
  `;
  const res = spawnSync(
    process.execPath,
    ["-r", "ts-node/register/transpile-only", "-r", "tsconfig-paths/register", "-e", code],
    {
      cwd: DASHBOARD_DIR,
      input: JSON.stringify(manifests),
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
  if (res.status !== 0) {
    throw new Error(`schema validation failed: ${(res.stderr || res.stdout || "").slice(0, 400)}`);
  }
  return JSON.parse(res.stdout);
}

function loadExistingState() {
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
  if (res.status !== 0) throw new Error(`dump-manifest failed: ${res.stderr}`);
  const manifests = JSON.parse(res.stdout);
  const usedPorts = new Set([GITHUB_APP_HOST_PORT]);
  const existingSlugs = new Set();
  for (const m of manifests) {
    existingSlugs.add(m.id);
    const port = m.runtime?.hostPort ?? m.runtime?.web?.hostPort ?? m.runtime?.webService?.hostPort;
    if (Number.isInteger(port)) usedPorts.add(port);
  }
  return { usedPorts, existingSlugs };
}

function formatDisplayName(repoName) {
  return String(repoName ?? "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim()
    .slice(0, 56);
}

async function precheckImages(runtime) {
  if (runtime.kind === "docker-web") {
    const res = await inspectDockerImage(runtime.imageRepo, runtime.imageTag);
    return res.ok;
  }
  if (runtime.kind === "docker-stack") {
    for (const svc of runtime.services) {
      const res = await inspectDockerImage(svc.imageRepo, svc.imageTag);
      if (!res.ok) return false;
    }
    return true;
  }
  return false;
}

async function main() {
  const argv = process.argv.slice(2);
  const inIdx = argv.indexOf("--in");
  const outIdx = argv.indexOf("--out");
  const offsetIdx = argv.indexOf("--offset");
  const limitIdx = argv.indexOf("--limit");
  const inPath = inIdx >= 0 ? argv[inIdx + 1] : "/tmp/hivra-catalog-queue.jsonl";
  const outPath = outIdx >= 0 ? argv[outIdx + 1] : "/tmp/hivra-catalog-specs.jsonl";
  const offset = offsetIdx >= 0 ? Number(argv[offsetIdx + 1]) : 0;
  const limit = limitIdx >= 0 ? Number(argv[limitIdx + 1]) : 160;
  const skipImageCheck = argv.includes("--skip-image-check");
  const nonDockerHubOnly = argv.includes("--non-dockerhub-only");

  const isNonDockerHubRepo = (repo) =>
    /^(ghcr\.io|lscr\.io|quay\.io|gcr\.io|registry\.|public\.ecr\.aws|docker\.n8n\.io|codeberg\.org|mcr\.microsoft\.com)\//i.test(repo) &&
    !/^docker\.io\//i.test(repo);

  const runtimeIsNonDockerHub = (rt) => {
    if (rt.kind === "docker-web") return isNonDockerHubRepo(rt.imageRepo);
    if (rt.kind === "docker-stack") return rt.services.every((s) => isNonDockerHubRepo(s.imageRepo));
    return false;
  };

  const lines = readFileSync(inPath, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  const slice = lines.slice(offset, offset + limit);
  const { usedPorts, existingSlugs } = loadExistingState();

  // Pass GITHUB_TOKEN from `gh auth token` so detector gets 5000 req/hr.
  if (!process.env.GITHUB_TOKEN) {
    const tok = spawnSync("gh", ["auth", "token"], { encoding: "utf8", timeout: 10_000 });
    if (tok.status === 0 && tok.stdout.trim()) process.env.GITHUB_TOKEN = tok.stdout.trim();
  }

  const draftManifests = [];
  const chunkSize = 20;
  for (let i = 0; i < slice.length; i += chunkSize) {
    const chunk = slice.slice(i, i + chunkSize);
    process.stderr.write(`[synthesize] detecting ${i + 1}..${i + chunk.length}/${slice.length}...\n`);
    let detections;
    try {
      detections = runDetectorBatch(chunk);
    } catch (err) {
      process.stderr.write(`[synthesize] skipping chunk ${i + 1}..${i + chunk.length}: ${err.message}\n`);
      continue;
    }
    for (let j = 0; j < chunk.length; j += 1) {
      const candidate = chunk[j];
      const result = detections[j];
      if (!result?.ok || !result.det?.runtime) continue;
      if (result.det.repo?.licenseCategory !== "osi-approved") continue;

      const slug = toCatalogSlug(candidate.name, existingSlugs);
      if (!slug) continue;

      const hostPort = allocateNextPort(usedPorts);
      const runtime = sanitizeDetectedRuntime(result.det.runtime, hostPort);
      if (!runtime || (nonDockerHubOnly && !runtimeIsNonDockerHub(runtime))) {
        usedPorts.delete(hostPort);
        continue;
      }

      if (!skipImageCheck) {
        const imgOk = await precheckImages(runtime);
        if (!imgOk) {
          usedPorts.delete(hostPort);
          continue;
        }
      }

      existingSlugs.add(slug);
      const displayName = formatDisplayName(candidate.name);
      const vendor = String(candidate.owner ?? displayName).slice(0, 56);
      const cls = classifyRepo(candidate);
      const accent = ACCENT_PALETTE[draftManifests.length % ACCENT_PALETTE.length];
      const desc = cleanProse(
        candidate.description,
        195,
        `Self-hosted open-source ${displayName} web application running on a private cloud computer.`,
      );
      const tagline = cleanProse(
        candidate.description,
        170,
        `Run ${displayName} on your own isolated cloud computer with persistent storage.`,
      );
      const isStack = runtime.kind === "docker-stack";
      const floor = isStack ? { cpu: 1, ram: 2 } : { cpu: 0.5, ram: 1 };
      const recommended = isStack ? { cpu: 2, ram: 4 } : { cpu: 1, ram: 2 };

      const liveLicense = result.det.repo?.licenseSpdx ?? candidate.license;
      draftManifests.push({
        id: slug,
        name: displayName,
        vendor,
        category: cls.category,
        license: liveLicense,
        sourceUrl: `https://github.com/${candidate.fullName}`,
        tagline,
        description: desc,
        capabilityLine: cleanProse(
          `${displayName} web interface, persistent data storage, terminal and files.`,
          210,
          `${displayName} web interface, persistent storage, terminal and files.`,
        ),
        badge: cls.badge,
        accent,
        icon: cls.icon,
        jobs: cls.jobs,
        keywords: buildKeywords(slug, candidate),
        talk: `In ${displayName}'s web interface.`,
        firstTasks: [
          {
            title: `Open ${displayName}`,
            prompt: `Open ${displayName} and complete the initial setup for your workspace.`,
          },
        ],
        minPlan: "pro",
        weight: isStack ? 2 : 1,
        floor,
        recommended,
        candidates: isStack ? [{ cpu: 2, ram: 4 }, { cpu: 1, ram: 2 }] : [{ cpu: 1, ram: 2 }, { cpu: 0.5, ram: 1 }],
        cpuOptions: [0.5, 1, 2, 4, 8],
        ramOptions: [1, 2, 4, 8, 16],
        managedVenice: false,
        sharedMemory: inferSharedMemoryMode(displayName, tagline),
        runtime,
        seo: {
          metaTitle: cleanProse(`${displayName} Hosting: Self-Hosted Open-Source App`, 88, `${displayName} Self-Hosted Cloud App`),
          metaDescription: cleanProse(
            `Run the ${liveLicense}-licensed ${displayName} on an isolated cloud computer with persistent storage and private access.`,
            165,
            `Run ${displayName} on an isolated cloud computer with persistent storage and private access.`,
          ),
          summary: cleanProse(
            `Run the official ${liveLicense}-licensed ${displayName} container on an isolated cloud computer with persistent storage.`,
            300,
            `Run ${displayName} on an isolated cloud computer with persistent storage.`,
          ),
        },
      });
    }
  }

  const validated = draftManifests.length ? validateManifestsWithSchema(draftManifests) : [];
  const validSpecs = validated.filter((v) => v.ok).map((v) => v.data);
  const invalidCount = validated.length - validSpecs.length;

  writeFileSync(outPath, validSpecs.map((s) => JSON.stringify(s)).join("\n") + (validSpecs.length ? "\n" : ""));
  process.stdout.write(JSON.stringify({ outPath, inputCount: slice.length, synthesized: validSpecs.length, invalidCount }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
