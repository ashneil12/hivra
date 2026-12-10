#!/usr/bin/env node
/**
 * Audit every Docker image in Hivra's universal catalog against upstream OCI
 * registries (Docker Hub, GHCR, Quay, LSCR, custom) over HTTPS — without
 * pulling image layers — to verify:
 *   1. The tag exists and resolves cleanly.
 *   2. A `linux/amd64` manifest is published (matching Hetzner Proxmox VMs).
 *   3. The exact immutable `@sha256:...` digest (`Docker-Content-Digest`).
 *
 * Usage:
 *   node scripts/catalog-curator/audit-amd64-digests.mjs [--concurrency 10] [--limit N] [--out /tmp/audit.json] [--fail-on-missing-amd64]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../catalog-certification/certification-plan.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.resolve(__dirname, "../..");

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

function parseArgs(argv) {
  const opts = {
    concurrency: 10,
    limit: Infinity,
    out: null,
    failOnMissingAmd64: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--concurrency" && argv[i + 1]) {
      opts.concurrency = Math.max(1, Math.min(24, Number(argv[++i]) || 10));
    } else if (arg === "--limit" && argv[i + 1]) {
      opts.limit = Math.max(1, Number(argv[++i]) || Infinity);
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg === "--fail-on-missing-amd64") {
      opts.failOnMissingAmd64 = true;
    }
  }
  return opts;
}

function splitImageRef(imageRepo) {
  const parts = imageRepo.split("/");
  if (parts.length === 1) {
    return { registry: "registry-1.docker.io", repository: `library/${parts[0]}` };
  }
  const first = parts[0];
  if (first.includes(".") || first.includes(":") || first === "localhost") {
    const registry = first === "docker.io" ? "registry-1.docker.io" : first;
    let repository = parts.slice(1).join("/");
    if (registry === "registry-1.docker.io" && !repository.includes("/")) {
      repository = `library/${repository}`;
    }
    return { registry, repository };
  }
  return { registry: "registry-1.docker.io", repository: imageRepo };
}

function parseWwwAuthenticate(header) {
  if (!header || !header.toLowerCase().startsWith("bearer ")) return null;
  const params = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(header)) !== null) {
    params[m[1]] = m[2];
  }
  return params.realm ? params : null;
}

function isSafeHttpsRegistryRealm(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host === "::1" ||
    host.startsWith("[") ||
    host === "0.0.0.0"
  ) {
    return null;
  }
  return url;
}

async function fetchRegistryToken(challenge) {
  const url = isSafeHttpsRegistryRealm(challenge.realm);
  if (!url) return null;
  if (challenge.service) url.searchParams.set("service", challenge.service);
  if (challenge.scope) url.searchParams.set("scope", challenge.scope);
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  const data = await res.json();
  return data.token || data.access_token || null;
}

async function registryGet(url, token, accept) {
  const headers = { Accept: accept, "User-Agent": "hivra-catalog-auditor/1" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
  if (res.status === 401) {
    const challenge = parseWwwAuthenticate(res.headers.get("www-authenticate"));
    await res.body?.cancel().catch(() => undefined);
    if (!challenge) return { res, token: null };
    const newToken = await fetchRegistryToken(challenge);
    if (!newToken) return { res, token: null };
    res = await fetch(url, {
      headers: { ...headers, Authorization: `Bearer ${newToken}` },
      signal: AbortSignal.timeout(12_000),
    });
    return { res, token: newToken };
  }
  return { res, token };
}

export function parseImageTarget(ref) {
  const atIdx = ref.indexOf("@");
  if (atIdx > 0) {
    const repoPart = ref.slice(0, atIdx);
    const digest = ref.slice(atIdx + 1);
    const lastSlash = repoPart.lastIndexOf("/");
    const lastColon = repoPart.lastIndexOf(":");
    const imageRepo = lastColon > lastSlash ? repoPart.slice(0, lastColon) : repoPart;
    return { imageRepo, imageTag: digest };
  }
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  const imageRepo = lastColon > lastSlash ? ref.slice(0, lastColon) : ref;
  const imageTag = lastColon > lastSlash ? ref.slice(lastColon + 1) : "latest";
  return { imageRepo, imageTag };
}

export async function auditImageAmd64(imageRepo, imageTag) {
  const { registry, repository } = splitImageRef(imageRepo);
  const manifestUrl = `https://${registry}/v2/${repository}/manifests/${encodeURIComponent(imageTag)}`;
  try {
    const { res, token } = await registryGet(manifestUrl, null, MANIFEST_ACCEPT);
    if (res.status === 429) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "rate_limited", amd64: null, digest: null };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { status: `http_${res.status}`, amd64: false, digest: null };
    }
    const digest = res.headers.get("docker-content-digest") || null;
    const body = await res.json();

    if (Array.isArray(body.manifests)) {
      const platforms = body.manifests
        .map((m) => (m.platform ? `${m.platform.os}/${m.platform.architecture}` : null))
        .filter((p) => p && !p.startsWith("unknown/"));
      const hasAmd64 = platforms.includes("linux/amd64");
      return {
        status: hasAmd64 ? "ok" : "missing_amd64",
        amd64: hasAmd64,
        digest,
        platforms: [...new Set(platforms)],
      };
    }

    // Single-arch manifest: inspect config blob to verify architecture === amd64.
    const configDigest = body.config?.digest;
    if (configDigest) {
      const blobUrl = `https://${registry}/v2/${repository}/blobs/${configDigest}`;
      const { res: blobRes } = await registryGet(blobUrl, token, "*/*");
      if (blobRes.ok) {
        const cfg = await blobRes.json();
        const os = cfg.os || "linux";
        const arch = cfg.architecture || "unknown";
        const hasAmd64 = os === "linux" && arch === "amd64";
        return {
          status: hasAmd64 ? "ok" : "missing_amd64",
          amd64: hasAmd64,
          digest,
          platforms: [`${os}/${arch}`],
        };
      }
      await blobRes.body?.cancel().catch(() => undefined);
    }

    return { status: "config_unavailable", amd64: null, digest, platforms: [] };
  } catch (err) {
    return { status: "network_error", amd64: null, digest: null, error: err instanceof Error ? err.message : String(err) };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const catalog = loadCatalog(DASHBOARD_DIR);
  const targets = [];

  for (const app of catalog) {
    if (app.runtimeKind !== "docker-web" && app.runtimeKind !== "docker-stack") continue;
    for (const ref of app.runtimeRefs ?? []) {
      const parsed = parseImageTarget(ref);
      targets.push({ slug: app.id, kind: app.runtimeKind, ...parsed });
    }
  }

  const sliced = targets.slice(0, opts.limit);
  const results = new Array(sliced.length);
  let cursor = 0;

  async function worker() {
    while (cursor < sliced.length) {
      const idx = cursor++;
      const item = sliced[idx];
      const audit = await auditImageAmd64(item.imageRepo, item.imageTag);
      results[idx] = { ...item, ...audit };
    }
  }

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, sliced.length) }, () => worker()));

  const summary = {
    auditedAt: new Date().toISOString(),
    totalImages: results.length,
    amd64Ok: results.filter((r) => r.status === "ok").length,
    missingAmd64: results.filter((r) => r.status === "missing_amd64"),
    rateLimited: results.filter((r) => r.status === "rate_limited").length,
    errors: results.filter((r) => r.status !== "ok" && r.status !== "missing_amd64" && r.status !== "rate_limited"),
  };

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, JSON.stringify({ summary, results }, null, 2) + "\n", "utf8");
  }

  console.log(
    JSON.stringify(
      {
        totalImages: summary.totalImages,
        amd64Ok: summary.amd64Ok,
        missingAmd64Count: summary.missingAmd64.length,
        missingAmd64: summary.missingAmd64.map((m) => `${m.slug} (${m.imageRepo}:${m.imageTag} -> ${(m.platforms || []).join(",")})`),
        rateLimited: summary.rateLimited,
        errorCount: summary.errors.length,
        sampleErrors: summary.errors.slice(0, 10).map((e) => `${e.slug} (${e.imageRepo}:${e.imageTag}: ${e.status})`),
      },
      null,
      2,
    ),
  );

  if (opts.failOnMissingAmd64 && summary.missingAmd64.length > 0) {
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
