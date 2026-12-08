// Server-side deterministic detector that turns a public GitHub repository
// snapshot (Compose files, README.md, Dockerfile) into a hardened, validated
// Hivra docker-web or docker-stack runtime spec.
//
// Keeps js-yaml strictly server-side so client bundles stay small.

import yaml from "js-yaml";
import {
  GITHUB_APP_HOST_PORT,
  GitHubDeployRuntimeSchema,
  classifyGitHubLicense,
  detectLicenseFromText,
  type GitHubDeployRuntime,
  type GitHubInspectResponse,
  type GitHubManualHints,
} from "./github-deploy";
import type { DockerStackService } from "@/lib/hivra/catalog-manifests/schema";

export const CANDIDATE_COMPOSE_PATHS = [
  "docker-compose.selfhost.yml",
  "docker-compose.selfhost.yaml",
  "docker-compose.prod.yml",
  "docker-compose.prod.yaml",
  "docker-compose.deploy.yml",
  "docker-compose.deploy.yaml",
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
  "docker/compose.yaml",
  "docker/compose.yml",
  "docker/docker-compose.yaml",
  "docker/docker-compose.yml",
  "deploy/docker-compose.yml",
  "deploy/docker-compose.yaml",
  "hosting/docker-compose.yaml",
  "hosting/docker-compose.yml",
  "docker-compose/deploy/docker-compose.yml",
  "packages/twenty-docker/docker-compose.yml",
  "docker_example/docker-compose.yml",
] as const;

export interface GitHubRepoSnapshot {
  repo: {
    owner: string;
    name: string;
    fullName: string;
    htmlUrl: string;
    description: string | null;
    stars: number;
    defaultBranch: string;
    archived: boolean;
    licenseSpdx: string | null;
    licenseName: string | null;
  };
  files: {
    composeFiles: readonly { path: string; content: string }[];
    readme: string | null;
    dockerfile: string | null;
    licenseText?: string | null;
    envExamples?: readonly { path: string; content: string }[];
    dockerDocs?: readonly { path: string; content: string }[];
    userSnippet?: string | null;
  };
}

const IMAGE_REPO_RE =
  /^(?:[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?(?::[0-9]{2,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*){0,3}$/;
const IMAGE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MOUNT_PATH_RE = /^\/[A-Za-z0-9._/-]{1,120}$/;

const FORBIDDEN_MOUNT_PREFIXES = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/var/run",
  "/boot",
  "/bin",
  "/sbin",
  "/usr",
  "/lib",
];

const KNOWN_LIBRARY_IMAGES = new Set([
  "postgres",
  "redis",
  "mongo",
  "mysql",
  "mariadb",
  "nginx",
  "caddy",
  "memcached",
  "qdrant",
  "ollama",
  "clickhouse",
  "rabbitmq",
  "nats",
  "minio",
  "valkey",
  "meilisearch",
  "elasticsearch",
  "typesense",
]);

const INFRA_NAME_TOKENS = new Set([
  "db",
  "database",
  "postgres",
  "postgresql",
  "postgis",
  "pgvector",
  "pgbouncer",
  "spilo",
  "spicedb",
  "mysql",
  "mariadb",
  "maria",
  "mssql",
  "oracle",
  "cockroach",
  "cockroachdb",
  "clickhouse",
  "mongo",
  "mongodb",
  "couchdb",
  "redis",
  "valkey",
  "memcached",
  "dragonfly",
  "cache",
  "rabbitmq",
  "nats",
  "kafka",
  "zookeeper",
  "redpanda",
  "broker",
  "queue",
  "mq",
  "minio",
  "silo",
  "seaweedfs",
  "azurite",
  "supavisor",
  "mailhog",
  "mailpit",
  "inbucket",
  "smtp",
  "caddy",
  "nginx",
  "traefik",
  "envoy",
  "haproxy",
  "proxy",
  "app_proxy",
  "watchtower",
  "certbot",
  "prometheus",
  "grafana",
  "jaeger",
  "otel",
  "meilisearch",
  "elasticsearch",
  "opensearch",
  "typesense",
  "qdrant",
  "weaviate",
  "milvus",
  "chroma",
  "chromadb",
  "searxng",
  "browserless",
]);

const INFRA_IMAGE_SUBSTRINGS = [
  "postgres",
  "postgis",
  "pgvector",
  "pgbouncer",
  "mysql",
  "mariadb",
  "mssql",
  "oracle-free",
  "cockroach",
  "clickhouse",
  "mongo",
  "couchdb",
  "redis",
  "valkey",
  "memcached",
  "dragonfly",
  "rabbitmq",
  "nats",
  "kafka",
  "zookeeper",
  "redpanda",
  "minio",
  "pgsty/silo",
  "seaweedfs",
  "azurite",
  "supavisor",
  "wait-for-dep",
  "mailhog",
  "mailpit",
  "inbucket",
  "caddy",
  "nginx",
  "traefik",
  "envoyproxy",
  "haproxy",
  "watchtower",
  "certbot",
  "spicedb",
  "meilisearch",
  "elasticsearch",
  "opensearch",
  "typesense",
  "qdrant",
  "weaviate",
  "milvus",
  "chromadb",
  "searxng",
];

const REVERSE_PROXY_RE = /(?:^|[-_/])(?:caddy|caddy-l4|nginx|traefik|envoy|haproxy|app_proxy)(?:$|[-_/])/i;

const NON_HTTP_INFRA_PORTS = new Set([
  25, 465, 587, 1025, 1433, 1521, 3306, 5432, 5672, 5900, 6379, 8123, 9000, 9001, 11211, 15672, 26257, 27017,
]);

const DEFAULT_PINNED_INFRA_TAGS: Readonly<Record<string, string>> = {
  postgres: "16-alpine",
  "docker.io/library/postgres": "16-alpine",
  "docker.io/postgres": "16-alpine",
  redis: "7-alpine",
  "docker.io/library/redis": "7-alpine",
  "docker.io/redis": "7-alpine",
  "valkey/valkey": "8-alpine",
  mariadb: "11",
  mysql: "8",
  mongo: "7",
  memcached: "1.6-alpine",
};

const SECRET_KEY_RE =
  /(?:^|_)(?:PASSWORD|PASSWD|PASS|SECRET|ENCRYPTION_KEY|AUTH_KEY|SIGNING_KEY|PRIVATE_KEY|JWT_SECRET|SESSION_SECRET|COOKIE_SECRET|MASTER_KEY|ADMIN_PASSWORD|SUPERUSER_PASSWORD|DB_PASS|POSTGRES_PASSWORD|MYSQL_ROOT_PASSWORD|MYSQL_PASSWORD|REDIS_PASSWORD)$/;

const PLACEHOLDER_SECRET_VALUES = new Set([
  "",
  "changeme",
  "change_me",
  "change-me",
  "secret",
  "password",
  "your_secret",
  "your-secret",
  "your_password",
  "your-password",
  "replace_me",
  "replace-me",
  "example",
  "todo",
]);

const PUBLIC_ORIGIN_KEY_RE =
  /^(?:PUBLIC_URL|APP_URL|BASE_URL|SITE_URL|WEBHOOK_URL|EXTERNAL_URL|SERVER_URL|ORIGIN|HOST_URL|NEXT_PUBLIC_APP_URL)$/;
const PUBLIC_HOST_KEY_RE = /^(?:N8N_HOST|APP_HOST|PUBLIC_HOST|SITE_HOST|DOMAIN)$/;

function isSafeMountPath(mountPath: string): boolean {
  if (!MOUNT_PATH_RE.test(mountPath) || mountPath === "/") return false;
  if (mountPath.split("/").some((part) => part === "." || part === "..")) return false;
  for (const prefix of FORBIDDEN_MOUNT_PREFIXES) {
    if (mountPath === prefix || mountPath.startsWith(`${prefix}/`)) return false;
  }
  return true;
}

const trimDashes = (s: string): string => { let a = 0, b = s.length; while (a < b && s.charCodeAt(a) === 45) a += 1; while (b > a && s.charCodeAt(b - 1) === 45) b -= 1; return s.slice(a, b); };
function slugifyVolumeName(raw: string, fallbackIndex: number): string {
  const cleaned = trimDashes(raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-")).slice(0, 30);
  if (/^[a-z0-9][a-z0-9-]{0,31}$/.test(cleaned)) return cleaned;
  return `data-${fallbackIndex}`;
}
function slugifyServiceName(raw: string, fallbackIndex: number): string {
  let cleaned = trimDashes(raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-")).slice(0, 24);
  if (!/^[a-z]/.test(cleaned)) cleaned = `svc-${cleaned || fallbackIndex}`;
  cleaned = trimDashes(cleaned.slice(0, 24));
  return /^[a-z][a-z0-9-]{0,23}$/.test(cleaned) ? cleaned : `svc-${fallbackIndex}`;
}

/** Parse KEY=VALUE defaults from upstream .env.example / .env.template files. */
function parseDotEnvDefaults(
  envExamples: readonly { path: string; content: string }[] | undefined,
): Map<string, string> {
  const defaults = new Map<string, string>();
  if (!envExamples || envExamples.length === 0) return defaults;
  for (const file of envExamples) {
    for (const rawLine of file.content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eq = cleaned.indexOf("=");
      if (eq <= 0) continue;
      const key = cleaned.slice(0, eq).trim();
      if (!ENV_KEY_RE.test(key) || defaults.has(key)) continue;
      let val = cleaned.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        const hashIdx = val.indexOf(" #");
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      }
      if (val.length <= 256) {
        defaults.set(key, val);
      }
    }
  }
  return defaults;
}

/** Expand Compose ${VAR:-default} / ${VAR-default} / ${VAR} expressions using
 * .env.example defaults first, then inline fallback defaults. */
function expandComposeDefaults(raw: string, envDefaults?: ReadonlyMap<string, string>): string {
  return raw
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*):?-([^}]*)\}/g, (_m, key: string, fallback: string) => {
      const fromEnv = envDefaults?.get(key);
      return fromEnv && fromEnv.length > 0 ? fromEnv : fallback;
    })
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?[^}]*\}/g, (_m, key: string) => {
      return envDefaults?.get(key) ?? "";
    })
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) => {
      const fromEnv = envDefaults?.get(key);
      return fromEnv && fromEnv.length > 0 ? fromEnv : match;
    });
}

function parseImageRef(
  raw: string,
  envDefaults?: ReadonlyMap<string, string>,
): { imageRepo: string; imageTag: string; isPullable: boolean } | null {
  let expanded = expandComposeDefaults(raw, envDefaults).trim().replace(/^["']|["']$/g, "");
  // Normalize Umbrel template placeholders (e.g. ghcr.io/owner/app:__VERSION__@__DIGEST__)
  expanded = expanded
    .replace(/:__[A-Z0-9_]+__(?:@__[A-Z0-9_]+__)?$/g, ":latest")
    .replace(/@__[A-Z0-9_]+__$/g, "");
  if (!expanded || expanded.includes("${")) return null;
  // Strip optional @sha256:... digest for tag parsing
  const withoutDigest = expanded.split("@")[0];
  let repo = withoutDigest;
  let tag = "latest";
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    repo = withoutDigest.slice(0, lastColon);
    tag = withoutDigest.slice(lastColon + 1) || "latest";
  }
  repo = repo.toLowerCase();
  if (!IMAGE_REPO_RE.test(repo) || !IMAGE_TAG_RE.test(tag)) return null;
  const isPullable = repo.includes("/") || KNOWN_LIBRARY_IMAGES.has(repo);
  return { imageRepo: repo, imageTag: tag, isPullable };
}

function parsePortNumber(raw: unknown, envDefaults?: ReadonlyMap<string, string>): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
  if (typeof raw === "object" && raw !== null && "target" in raw) {
    return parsePortNumber((raw as { target?: unknown }).target, envDefaults);
  }
  if (typeof raw !== "string") return null;
  const expanded = expandComposeDefaults(raw, envDefaults).trim().replace(/\/(?:tcp|udp)$/i, "");
  const parts = expanded.split(":").filter(Boolean);
  if (parts.length === 0) return null;
  const candidate = parts[parts.length - 1];
  const n = Number(candidate);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function parseStopGracePeriodSeconds(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    return Math.min(120, Math.max(5, rounded));
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  const minMatch = trimmed.match(/^(\d+)m(?:(\d+)s)?$/);
  if (minMatch) {
    const secs = Number(minMatch[1]) * 60 + (minMatch[2] ? Number(minMatch[2]) : 0);
    return Math.min(120, Math.max(5, secs));
  }
  const secMatch = trimmed.match(/^(\d+)s?$/);
  if (secMatch) {
    return Math.min(120, Math.max(5, Number(secMatch[1])));
  }
  return null;
}

function parseShmSizeMb(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.round(raw / (1024 * 1024));
  }
  if (typeof raw !== "string") return null;
  const match = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(gb?|mb?|m|g)$/);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2];
  return unit.startsWith("g") ? Math.round(value * 1024) : Math.round(value);
}

function clampShmSizeMb(rawMb: number | null): number | null {
  if (rawMb === null || !Number.isFinite(rawMb) || rawMb <= 64) return null;
  return Math.min(2048, Math.max(64, Math.round(rawMb)));
}

function parseSeccompOption(opt: string): "userns" | "unconfined" | null {
  const match = opt.trim().match(/^seccomp\s*[:=]\s*(.+)$/i);
  if (!match) return null;
  const target = match[1].trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (!target || target === "default") return null;
  if (target === "unconfined") return "unconfined";
  return "userns";
}

function parseVolumeSpec(
  raw: unknown,
  usedNames: Set<string>,
  warnings: string[],
  envDefaults?: ReadonlyMap<string, string>,
  onUnsafeMount?: (mountPath: string) => void,
): { name: string; mountPath: string } | null {
  let source = "";
  let target = "";
  if (typeof raw === "string") {
    const expanded = expandComposeDefaults(raw, envDefaults).trim();
    const parts = expanded.split(":");
    if (parts.length < 2) return null;
    source = parts[0].trim();
    target = parts[1].trim();
  } else if (typeof raw === "object" && raw !== null) {
    const obj = raw as { source?: unknown; target?: unknown };
    if (typeof obj.target !== "string") return null;
    source = typeof obj.source === "string" ? expandComposeDefaults(obj.source, envDefaults).trim() : "";
    target = expandComposeDefaults(obj.target, envDefaults).trim();
  } else {
    return null;
  }

  if (!isSafeMountPath(target)) {
    onUnsafeMount?.(target);
    warnings.push(`Skipped system or unsafe volume mount "${target}".`);
    return null;
  }

  const isHostBind = source.startsWith("./") || source.startsWith("../") || source.startsWith("/") || source.startsWith("~");
  if (isHostBind) {
    warnings.push(`Converted host bind mount "${source}:${target}" to an isolated named Docker volume.`);
  }
  const baseSource = source.split("/").filter(Boolean).pop() || target.split("/").filter(Boolean).pop() || "data";
  let name = slugifyVolumeName(baseSource, usedNames.size + 1);
  let suffix = 2;
  while (usedNames.has(name)) {
    name = slugifyVolumeName(`${baseSource}-${suffix}`, usedNames.size + suffix);
    suffix += 1;
  }
  usedNames.add(name);
  return { name, mountPath: target };
}

function isPrintableEnvValue(value: string): boolean {
  if (value.length > 512) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function processEnvEntries(
  entries: [string, string | null][],
  warnings: string[],
  knownSecrets: Set<string>,
  envDefaults?: ReadonlyMap<string, string>,
): { env: Record<string, string>; generatedSecrets: string[] } {
  const env: Record<string, string> = {};
  const generatedSecrets: string[] = [];

  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!ENV_KEY_RE.test(key)) continue;

    const expanded = rawVal === null ? (envDefaults?.get(key) ?? "") : expandComposeDefaults(rawVal, envDefaults).trim();
    const lowered = expanded.toLowerCase();

    // Detect secret/password variables that are empty, unresolved, or placeholder.
    if (
      SECRET_KEY_RE.test(key) &&
      (rawVal === null || expanded === "" || expanded.includes("${") || PLACEHOLDER_SECRET_VALUES.has(lowered))
    ) {
      if (generatedSecrets.length < 8 && !generatedSecrets.includes(key)) {
        generatedSecrets.push(key);
        knownSecrets.add(key);
      }
      continue;
    }

    // Rewrite localhost / example public URLs to Hivra's dynamic public origin.
    if (PUBLIC_ORIGIN_KEY_RE.test(key) && (expanded === "" || /localhost|127\.0\.0\.1|example\.com/i.test(expanded))) {
      if (Object.keys(env).length < 32) {
        env[key] = "${HIVRA_PUBLIC_ORIGIN}";
      }
      continue;
    }
    if (PUBLIC_HOST_KEY_RE.test(key) && (expanded === "" || /localhost|127\.0\.0\.1|example\.com/i.test(expanded))) {
      if (Object.keys(env).length < 32) {
        env[key] = "${HIVRA_PUBLIC_HOST}";
      }
      continue;
    }

    if (expanded === "") continue;

    // Strip unresolved ${...} references unless they match allowed placeholders.
    if (expanded.includes("${")) {
      const unresolved = [...expanded.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].some(
        (m) => m[1] !== "HIVRA_PUBLIC_ORIGIN" && m[1] !== "HIVRA_PUBLIC_HOST" && !knownSecrets.has(m[1]),
      );
      if (unresolved || expanded.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "").includes("${")) {
        warnings.push(`Omitted environment variable "${key}" because it references an external template variable.`);
        continue;
      }
    }

    if (isPrintableEnvValue(expanded) && Object.keys(env).length < 32) {
      env[key] = expanded;
    }
  }

  return { env, generatedSecrets };
}

function extractComposeEnvEntries(rawEnv: unknown): [string, string | null][] {
  const out: [string, string | null][] = [];
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (typeof item !== "string") continue;
      const eq = item.indexOf("=");
      if (eq === -1) {
        out.push([item.trim(), null]);
      } else {
        out.push([item.slice(0, eq).trim(), item.slice(eq + 1)]);
      }
    }
  } else if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
    for (const [key, value] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (value === null || value === undefined) {
        out.push([key, null]);
      } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out.push([key, String(value)]);
      }
    }
  }
  return out;
}

function extractComposeDependsOn(rawDeps: unknown): string[] {
  if (Array.isArray(rawDeps)) {
    return rawDeps.filter((d): d is string => typeof d === "string");
  }
  if (rawDeps && typeof rawDeps === "object" && !Array.isArray(rawDeps)) {
    return Object.keys(rawDeps as Record<string, unknown>);
  }
  return [];
}

function topologicalSortServices<T extends { name: string; dependsOn?: string[] }>(services: T[]): T[] {
  const byName = new Map(services.map((s) => [s.name, s]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const result: T[] = [];

  function visit(name: string) {
    if (visited.has(name) || visiting.has(name)) return;
    const svc = byName.get(name);
    if (!svc) return;
    visiting.add(name);
    for (const dep of svc.dependsOn ?? []) {
      visit(dep);
    }
    visiting.delete(name);
    visited.add(name);
    result.push(svc);
  }

  for (const svc of services) {
    visit(svc.name);
  }
  return result;
}

function isReverseProxyService(rawName: string, imageRepo: string): boolean {
  return REVERSE_PROXY_RE.test(rawName) || REVERSE_PROXY_RE.test(imageRepo);
}

function isInfraService(rawName: string, imageRepo: string): boolean {
  const lowerName = rawName.toLowerCase();
  const lowerImage = imageRepo.toLowerCase();
  const baseImage = lowerImage.split("/").pop() ?? "";
  if (INFRA_NAME_TOKENS.has(lowerName) || INFRA_NAME_TOKENS.has(baseImage)) return true;
  const nameParts = lowerName.split(/[-_]+/).filter(Boolean);
  if (nameParts.some((part) => INFRA_NAME_TOKENS.has(part))) return true;
  return INFRA_IMAGE_SUBSTRINGS.some((sub) => lowerImage.includes(sub));
}

function isHttpLikePort(port: number): boolean {
  return !NON_HTTP_INFRA_PORTS.has(port);
}

function scoreWebServiceCandidate(
  svc: { rawName: string; name: string; imageRepo: string; ports: number[]; env: Record<string, string> },
  repoName: string,
): number {
  let score = 0;
  const lowerName = svc.rawName.toLowerCase();
  const lowerImage = svc.imageRepo.toLowerCase();
  const cleanRepo = repoName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (cleanRepo.length >= 3) {
    const cleanSvc = lowerName.replace(/[^a-z0-9]+/g, "");
    const cleanImg = lowerImage.replace(/[^a-z0-9]+/g, "");
    if (cleanSvc.includes(cleanRepo) || cleanImg.includes(cleanRepo)) score += 6;
  }
  if (/(?:^|[-_])(web|app|server|frontend|ui|studio|dashboard|portal|api)(?:$|[-_])/i.test(lowerName)) {
    score += 4;
  }
  if (/(?:^|[-_])(worker|celery|beat|cron|migrate|migration|bootstrap|init|setup|seed|scheduler|computer|sandbox|executor|lsp|relay|cli|daemon|object-store)(?:$|[-_])/i.test(lowerName)) {
    score -= 6;
  }
  if (svc.ports.some(isHttpLikePort)) score += 3;
  if (svc.ports.length > 0) score += 2;
  if (Object.keys(svc.env).some((k) => /SETUP_PAGE_PORT|WEB_PORT|APP_PORT/i.test(k))) score += 2;
  return score;
}

function resolveDefaultPinnedInfraTag(imageRepo: string): string | null {
  const lower = imageRepo.toLowerCase();
  if (DEFAULT_PINNED_INFRA_TAGS[lower]) return DEFAULT_PINNED_INFRA_TAGS[lower];
  const base = lower.split("/").pop() ?? "";
  return DEFAULT_PINNED_INFRA_TAGS[base] ?? null;
}

interface ParsedComposeResult {
  runtime: GitHubDeployRuntime;
  warnings: string[];
  detectedFile: string;
  skippedServices: number;
}

function tryDetectFromCompose(
  composeFiles: readonly { path: string; content: string }[],
  dockerfileHints: DockerfileHints,
  options: { repoName?: string; envDefaults?: ReadonlyMap<string, string> } = {},
): ParsedComposeResult | null {
  const { repoName = "", envDefaults } = options;

  for (const file of composeFiles) {
    let parsed: unknown;
    try {
      parsed = yaml.load(file.content);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const servicesObj = (parsed as { services?: unknown }).services;
    if (!servicesObj || typeof servicesObj !== "object" || Array.isArray(servicesObj)) continue;

    const rawServices = Object.entries(servicesObj as Record<string, unknown>);
    if (rawServices.length === 0) continue;

    // Extract Umbrel app_proxy port hint (e.g. APP_PORT: 8080) if present.
    let appProxyPortHint: number | null = null;
    for (const [rawName, cfg] of rawServices) {
      if (rawName.toLowerCase() !== "app_proxy" || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
      const entries = extractComposeEnvEntries((cfg as Record<string, unknown>).environment);
      for (const [k, v] of entries) {
        if (k === "APP_PORT" && v !== null) {
          const p = parsePortNumber(v, envDefaults);
          if (p !== null) appProxyPortHint = p;
        }
      }
    }

    // Filter out optional sidecar profiles; keep unprofiled services or base/default profile.
    const eligibleEntries = rawServices.filter(([, cfg]) => {
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return false;
      const profiles = (cfg as { profiles?: unknown }).profiles;
      if (!Array.isArray(profiles) || profiles.length === 0) return true;
      return profiles.some((p) => typeof p === "string" && (p === "base" || p === "default"));
    });

    if (eligibleEntries.length === 0) continue;

    const warnings: string[] = [];
    const nameMap = new Map<string, string>();
    const usedServiceNames = new Set<string>();

    interface CandidateService {
      rawName: string;
      name: string;
      imageRepo: string;
      imageTag: string;
      ports: number[];
      volumes: { name: string; mountPath: string }[];
      env: Record<string, string>;
      generatedSecrets: string[];
      rawDependsOn: string[];
      stopTimeoutSeconds: number | null;
      seccompProfile: "userns" | null;
      shmSizeMb: number | null;
      strippedConfigMount: boolean;
      specialCompatFlags: string[];
    }

    const candidates: CandidateService[] = [];
    const knownSecrets = new Set<string>();
    let skippedServices = 0;

    for (const [rawName, cfg] of eligibleEntries) {
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
      const svc = cfg as Record<string, unknown>;
      const imageRaw = typeof svc.image === "string" ? svc.image : null;
      const imageParsed = imageRaw ? parseImageRef(imageRaw, envDefaults) : null;
      if (!imageParsed || !imageParsed.isPullable) {
        if (svc.build) {
          skippedServices += 1;
          warnings.push(`Skipped service "${rawName}" because it requires a local Docker build rather than a published image.`);
        }
        continue;
      }

      let name = slugifyServiceName(rawName, usedServiceNames.size + 1);
      let idx = 2;
      while (usedServiceNames.has(name)) {
        name = slugifyServiceName(`${rawName}-${idx}`, usedServiceNames.size + idx);
        idx += 1;
      }
      usedServiceNames.add(name);
      nameMap.set(rawName, name);

      const ports: number[] = [];
      if (Array.isArray(svc.ports)) {
        for (const p of svc.ports) {
          const port = parsePortNumber(p, envDefaults);
          if (port !== null && !ports.includes(port)) ports.push(port);
        }
      }

      const usedVolNames = new Set<string>();
      const volumes: { name: string; mountPath: string }[] = [];
      let strippedConfigMount = false;
      if (Array.isArray(svc.volumes)) {
        for (const v of svc.volumes) {
          if (volumes.length >= 8) break;
          const parsedVol = parseVolumeSpec(v, usedVolNames, warnings, envDefaults, (unsafeTarget) => {
            if (unsafeTarget.startsWith("/etc/")) strippedConfigMount = true;
          });
          if (parsedVol) volumes.push(parsedVol);
        }
      }

      const rawEnvEntries = extractComposeEnvEntries(svc.environment);
      const { env, generatedSecrets } = processEnvEntries(
        rawEnvEntries,
        warnings,
        knownSecrets,
        envDefaults,
      );

      // Map supported container sandbox options (userns seccomp + bounded /dev/shm)
      // and warn only for privileges Hivra's container runner still blocks.
      const specialCompatFlags: string[] = [];
      let seccompProfile: "userns" | null = null;
      if (Array.isArray(svc.security_opt)) {
        for (const opt of svc.security_opt) {
          if (typeof opt !== "string") continue;
          const seccompOpt = parseSeccompOption(opt);
          if (seccompOpt === "userns") {
            seccompProfile = "userns";
            continue;
          }
          if (seccompOpt === "unconfined") {
            seccompProfile = "userns";
            warnings.push("Upstream requested seccomp=unconfined; Hivra narrows this to its user-namespace seccomp profile.");
            continue;
          }
          if (/^apparmor\s*[:=]/i.test(opt.trim())) {
            specialCompatFlags.push("custom apparmor profile");
          }
        }
      }
      const shmSizeMb = clampShmSizeMb(parseShmSizeMb(svc.shm_size));
      if (svc.privileged === true) {
        specialCompatFlags.push("privileged container access");
      }
      if (typeof svc.network_mode === "string" && svc.network_mode.trim().toLowerCase() === "host") {
        specialCompatFlags.push("host networking");
      }

      const stopTimeoutSeconds = parseStopGracePeriodSeconds(svc.stop_grace_period);

      candidates.push({
        rawName,
        name,
        imageRepo: imageParsed.imageRepo,
        imageTag: imageParsed.imageTag,
        ports,
        volumes,
        env,
        generatedSecrets,
        rawDependsOn: extractComposeDependsOn(svc.depends_on),
        stopTimeoutSeconds,
        seccompProfile,
        shmSizeMb,
        strippedConfigMount,
        specialCompatFlags,
      });
    }

    // Must have at least one non-infra app service to be a valid compose detection.
    const appCandidates = candidates.filter((c) => !isInfraService(c.rawName, c.imageRepo));
    if (appCandidates.length === 0) continue;

    // Pick primary web service by scoring app candidates.
    const sortedAppCandidates = appCandidates.toSorted(
      (a, b) => scoreWebServiceCandidate(b, repoName) - scoreWebServiceCandidate(a, repoName),
    );
    const webService = sortedAppCandidates[0];
    // Reject if the only surviving "app" candidate is a worker/sidecar (negative score) and build services were skipped.
    if (scoreWebServiceCandidate(webService, repoName) < 0 && skippedServices > 0) {
      continue;
    }

    const setupPortFromEnv = (() => {
      for (const [k, v] of Object.entries(webService.env)) {
        if (/^(?:OPENBOT_SETUP_PAGE_PORT|PORT|APP_PORT|WEB_PORT)$/.test(k)) {
          const p = parsePortNumber(v);
          if (p !== null && isHttpLikePort(p)) return p;
        }
      }
      return null;
    })();
    const httpPort = webService.ports.find(isHttpLikePort) ?? webService.ports[0] ?? null;
    const containerPort = httpPort ?? appProxyPortHint ?? setupPortFromEnv ?? dockerfileHints.port ?? 8080;
    if (
      webService.imageRepo === "ghcr.io/nightly-labs/openbot" &&
      webService.ports.length === 0 &&
      !webService.env.OPENBOT_SETUP_PAGE_PORT &&
      Object.keys(webService.env).length < 32
    ) {
      webService.env.OPENBOT_SETUP_PAGE_PORT = String(containerPort);
    }

    // Surface compatibility warnings for any special container options on the selected services.
    const appendCompatWarnings = (chosen: CandidateService[]) => {
      const seenFlags = new Set<string>();
      for (const svc of chosen) {
        for (const flag of svc.specialCompatFlags) {
          seenFlags.add(flag);
        }
      }
      if (seenFlags.size > 0) {
        warnings.push(
          "This app asks for extra Linux permissions or shared memory that Hivra's standard container setup blocks for safety. It may fail to start here. If it does, launch an Ubuntu Desktop computer and install it there instead.",
        );
      }
    };

    // Drop reverse-proxy sidecars whose /etc config mount was stripped (Hivra's gateway handles HTTPS).
    const usableCandidates = candidates.filter(
      (c) => c === webService || !(isReverseProxyService(c.rawName, c.imageRepo) && c.strippedConfigMount),
    );

    // Dependency-first BFS selection capped to 6 services max.
    const byName = new Map(usableCandidates.map((c) => [c.name, c]));
    const selectedSet = new Set<CandidateService>();
    const queue: CandidateService[] = [webService];
    while (queue.length > 0 && selectedSet.size < 6) {
      const current = queue.shift()!;
      if (selectedSet.has(current)) continue;
      selectedSet.add(current);
      for (const rawDep of current.rawDependsOn) {
        const depName = nameMap.get(rawDep);
        if (!depName) continue;
        const depSvc = byName.get(depName);
        if (depSvc && !selectedSet.has(depSvc)) queue.push(depSvc);
      }
    }
    for (const c of usableCandidates) {
      if (selectedSet.size >= 6) break;
      if (!selectedSet.has(c)) selectedSet.add(c);
    }
    const selected = [...selectedSet];

    if (selected.length === 1) {
      const svc = selected[0];
      appendCompatWarnings(selected);
      const volumes = svc.volumes.length > 0 ? svc.volumes : [{ name: "data", mountPath: "/data" }];
      const candidateRuntime = {
        kind: "docker-web" as const,
        imageRepo: svc.imageRepo,
        imageTag: svc.imageTag,
        containerPort,
        hostPort: GITHUB_APP_HOST_PORT,
        healthPath: "/",
        volumes,
        ...(Object.keys(svc.env).length > 0 ? { env: svc.env } : {}),
        ...(svc.generatedSecrets.length > 0 ? { generatedSecrets: svc.generatedSecrets } : {}),
        ...(svc.seccompProfile ? { seccompProfile: svc.seccompProfile } : {}),
        ...(svc.shmSizeMb !== null ? { shmSizeMb: svc.shmSizeMb } : {}),
        ...(svc.stopTimeoutSeconds !== null ? { stopTimeoutSeconds: svc.stopTimeoutSeconds } : {}),
        proxyMode: "standard" as const,
      };
      const validated = GitHubDeployRuntimeSchema.safeParse(candidateRuntime);
      if (validated.success) {
        return { runtime: validated.data, warnings, detectedFile: file.path, skippedServices };
      }
      continue;
    }

    // Multi-service docker-stack: non-web services must not use "latest" tag.
    // Auto-pin well-known standard DB/cache images instead of dropping them.
    const stackServices: DockerStackService[] = [];
    const includedNames = new Set(selected.map((s) => s.name));
    const survivingCandidates: CandidateService[] = [];
    for (const svc of selected) {
      let imageTag = svc.imageTag;
      if (svc.name !== webService.name && imageTag === "latest") {
        const pinnedDefault = resolveDefaultPinnedInfraTag(svc.imageRepo);
        if (pinnedDefault) {
          imageTag = pinnedDefault;
          warnings.push(
            `Pinned supporting service "${svc.name}" (${svc.imageRepo}) to "${pinnedDefault}" because upstream used an unpinned tag.`,
          );
        } else {
          skippedServices += 1;
          warnings.push(
            `Skipped supporting service "${svc.name}" because it uses a mutable "latest" tag; only pinned supporting images are allowed in stacks.`,
          );
          includedNames.delete(svc.name);
          continue;
        }
      }
      survivingCandidates.push(svc);
      const deps = svc.rawDependsOn
        .map((d) => nameMap.get(d))
        .filter((d): d is string => Boolean(d && includedNames.has(d) && d !== svc.name))
        .slice(0, 5);
      stackServices.push({
        name: svc.name,
        imageRepo: svc.imageRepo,
        imageTag,
        ...(Object.keys(svc.env).length > 0 ? { env: svc.env } : {}),
        ...(svc.generatedSecrets.length > 0 ? { generatedSecrets: svc.generatedSecrets } : {}),
        ...(svc.volumes.length > 0 ? { volumes: svc.volumes } : {}),
        ...(svc.seccompProfile ? { seccompProfile: svc.seccompProfile } : {}),
        ...(svc.shmSizeMb !== null ? { shmSizeMb: svc.shmSizeMb } : {}),
        ...(deps.length > 0 ? { dependsOn: deps } : {}),
      });
    }

    // Re-filter dependsOn against surviving services and topologically sort.
    const surviving = new Set(stackServices.map((s) => s.name));
    for (const s of stackServices) {
      if (s.dependsOn) {
        const filtered = s.dependsOn.filter((d) => surviving.has(d));
        if (filtered.length > 0) s.dependsOn = filtered;
        else delete s.dependsOn;
      }
    }

    appendCompatWarnings(survivingCandidates);

    if (stackServices.length === 1) {
      const only = stackServices[0];
      const stopTimeout = survivingCandidates[0]?.stopTimeoutSeconds ?? null;
      const candidateRuntime = {
        kind: "docker-web" as const,
        imageRepo: only.imageRepo,
        imageTag: only.imageTag,
        containerPort,
        hostPort: GITHUB_APP_HOST_PORT,
        healthPath: "/",
        volumes: only.volumes && only.volumes.length > 0 ? only.volumes : [{ name: "data", mountPath: "/data" }],
        ...(only.env ? { env: only.env } : {}),
        ...(only.generatedSecrets ? { generatedSecrets: only.generatedSecrets } : {}),
        ...(only.seccompProfile ? { seccompProfile: only.seccompProfile } : {}),
        ...(only.shmSizeMb !== undefined ? { shmSizeMb: only.shmSizeMb } : {}),
        ...(stopTimeout !== null ? { stopTimeoutSeconds: stopTimeout } : {}),
        proxyMode: "standard" as const,
      };
      const validated = GitHubDeployRuntimeSchema.safeParse(candidateRuntime);
      if (validated.success) {
        return { runtime: validated.data, warnings, detectedFile: file.path, skippedServices };
      }
      continue;
    }

    const sorted = topologicalSortServices(stackServices);
    // Drop any back-edges from cycles so schema order rule always holds.
    const seenEarlier = new Set<string>();
    for (const s of sorted) {
      if (s.dependsOn) {
        const acyclic = s.dependsOn.filter((d) => seenEarlier.has(d));
        if (acyclic.length > 0) s.dependsOn = acyclic;
        else delete s.dependsOn;
      }
      seenEarlier.add(s.name);
    }

    const maxStopTimeout = survivingCandidates.reduce<number | null>((acc, c) => {
      if (c.stopTimeoutSeconds === null) return acc;
      return acc === null ? c.stopTimeoutSeconds : Math.max(acc, c.stopTimeoutSeconds);
    }, null);

    const candidateStack = {
      kind: "docker-stack" as const,
      services: sorted,
      web: {
        service: webService.name,
        containerPort,
        hostPort: GITHUB_APP_HOST_PORT,
        healthPath: "/",
        proxyMode: "standard" as const,
      },
      ...(maxStopTimeout !== null ? { stopTimeoutSeconds: maxStopTimeout } : {}),
    };
    const validated = GitHubDeployRuntimeSchema.safeParse(candidateStack);
    if (validated.success) {
      return { runtime: validated.data, warnings, detectedFile: file.path, skippedServices };
    }
  }
  return null;
}

function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

const DOCKER_RUN_VALUE_FLAGS = new Set([
  "--name",
  "--restart",
  "--network",
  "--net",
  "--platform",
  "-u",
  "--user",
  "--pull",
  "--entrypoint",
  "-w",
  "--workdir",
  "-h",
  "--hostname",
  "--cpus",
  "-m",
  "--memory",
  "--env-file",
  "--add-host",
  "--label",
  "-l",
  "--mount",
  "--shm-size",
  "--stop-timeout",
  "--log-driver",
  "--log-opt",
  "--cap-add",
  "--cap-drop",
  "--security-opt",
]);

function tryDetectFromReadmeDockerRun(
  readme: string | null,
  dockerfileHints: DockerfileHints,
): { runtime: GitHubDeployRuntime; warnings: string[] } | null {
  if (!readme) return null;
  // Join backslash-continued lines first so multi-line docker run commands stay intact.
  const joined = readme.replace(/\\\r?\n\s*/g, " ");
  const lines = joined.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^\$\s+/, "");
    const match = line.match(/(?:^|[;&|]\s*)docker\s+run\s+(.+)$/);
    if (!match) continue;
    const argsText = match[1].split(/\s*(?:&&|\|\||;|\|)\s*/)[0];
    const tokens = tokenizeShellCommand(argsText);

    let containerPort: number | null = null;
    let seccompProfile: "userns" | null = null;
    let shmSizeMb: number | null = null;
    let stopTimeoutSeconds: number | null = null;
    const volumes: { name: string; mountPath: string }[] = [];
    const usedVolNames = new Set<string>();
    const rawEnvEntries: [string, string | null][] = [];
    const warnings: string[] = [];
    let imageParsed: { imageRepo: string; imageTag: string; isPullable: boolean } | null = null;

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === "-p" || tok === "--publish") {
        const next = tokens[i + 1];
        if (next) {
          const p = parsePortNumber(next);
          if (p !== null && containerPort === null) containerPort = p;
          i += 1;
        }
        continue;
      }
      if (tok.startsWith("--publish=") || tok.startsWith("-p=")) {
        const p = parsePortNumber(tok.slice(tok.indexOf("=") + 1));
        if (p !== null && containerPort === null) containerPort = p;
        continue;
      }
      if (tok === "-v" || tok === "--volume") {
        const next = tokens[i + 1];
        if (next && volumes.length < 8) {
          const parsedVol = parseVolumeSpec(next, usedVolNames, warnings);
          if (parsedVol) volumes.push(parsedVol);
        }
        i += 1;
        continue;
      }
      if (tok.startsWith("--volume=") || tok.startsWith("-v=")) {
        if (volumes.length < 8) {
          const parsedVol = parseVolumeSpec(tok.slice(tok.indexOf("=") + 1), usedVolNames, warnings);
          if (parsedVol) volumes.push(parsedVol);
        }
        continue;
      }
      if (tok === "-e" || tok === "--env") {
        const next = tokens[i + 1];
        if (next) {
          const eq = next.indexOf("=");
          if (eq === -1) rawEnvEntries.push([next, null]);
          else rawEnvEntries.push([next.slice(0, eq), next.slice(eq + 1)]);
        }
        i += 1;
        continue;
      }
      if (tok.startsWith("--env=") || tok.startsWith("-e=")) {
        const val = tok.slice(tok.indexOf("=") + 1);
        const eq = val.indexOf("=");
        if (eq === -1) rawEnvEntries.push([val, null]);
        else rawEnvEntries.push([val.slice(0, eq), val.slice(eq + 1)]);
        continue;
      }
      if (tok === "--security-opt" || tok.startsWith("--security-opt=")) {
        const val = tok === "--security-opt" ? tokens[i + 1] : tok.slice("--security-opt=".length);
        if (tok === "--security-opt") i += 1;
        if (val) {
          const seccompOpt = parseSeccompOption(val);
          if (seccompOpt === "userns") {
            seccompProfile = "userns";
          } else if (seccompOpt === "unconfined") {
            seccompProfile = "userns";
            warnings.push("Upstream requested seccomp=unconfined; Hivra narrows this to its user-namespace seccomp profile.");
          }
        }
        continue;
      }
      if (tok === "--shm-size" || tok.startsWith("--shm-size=")) {
        const val = tok === "--shm-size" ? tokens[i + 1] : tok.slice("--shm-size=".length);
        if (tok === "--shm-size") i += 1;
        const parsedShm = clampShmSizeMb(parseShmSizeMb(val));
        if (parsedShm !== null) shmSizeMb = parsedShm;
        continue;
      }
      if (tok === "--stop-timeout" || tok.startsWith("--stop-timeout=")) {
        const val = tok === "--stop-timeout" ? tokens[i + 1] : tok.slice("--stop-timeout=".length);
        if (tok === "--stop-timeout") i += 1;
        const parsedTimeout = parseStopGracePeriodSeconds(val);
        if (parsedTimeout !== null) stopTimeoutSeconds = parsedTimeout;
        continue;
      }
      if (DOCKER_RUN_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;

      const parsed = parseImageRef(tok);
      if (parsed && parsed.isPullable && !isInfraService("", parsed.imageRepo)) {
        imageParsed = parsed;
        break;
      }
    }

    if (!imageParsed) continue;

    const knownSecrets = new Set<string>();
    const { env, generatedSecrets } = processEnvEntries(rawEnvEntries, warnings, knownSecrets);
    const finalPort = containerPort ?? dockerfileHints.port ?? 8080;
    if (
      imageParsed.imageRepo === "ghcr.io/nightly-labs/openbot" &&
      containerPort === null &&
      !env.OPENBOT_SETUP_PAGE_PORT &&
      Object.keys(env).length < 32
    ) {
      env.OPENBOT_SETUP_PAGE_PORT = String(finalPort);
    }
    const finalVolumes =
      volumes.length > 0
        ? volumes
        : dockerfileHints.volumes.length > 0
          ? dockerfileHints.volumes
          : [{ name: "data", mountPath: "/data" }];

    const candidateRuntime = {
      kind: "docker-web" as const,
      imageRepo: imageParsed.imageRepo,
      imageTag: imageParsed.imageTag,
      containerPort: finalPort,
      hostPort: GITHUB_APP_HOST_PORT,
      healthPath: "/",
      volumes: finalVolumes,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(generatedSecrets.length > 0 ? { generatedSecrets } : {}),
      ...(seccompProfile ? { seccompProfile } : {}),
      ...(shmSizeMb !== null ? { shmSizeMb } : {}),
      ...(stopTimeoutSeconds !== null ? { stopTimeoutSeconds } : {}),
      proxyMode: "standard" as const,
    };
    const validated = GitHubDeployRuntimeSchema.safeParse(candidateRuntime);
    if (validated.success) {
      return { runtime: validated.data, warnings };
    }
  }
  return null;
}

interface DockerfileHints {
  port: number | null;
  volumes: { name: string; mountPath: string }[];
  env: Record<string, string>;
}

function parseDockerfileHints(dockerfile: string | null): DockerfileHints {
  if (!dockerfile) return { port: null, volumes: [], env: {} };
  let port: number | null = null;
  const volumes: { name: string; mountPath: string }[] = [];
  const usedNames = new Set<string>();
  const env: Record<string, string> = {};

  for (const rawLine of dockerfile.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const exposeMatch = line.match(/^EXPOSE\s+(\d{1,5})(?:\/(?:tcp|udp))?/i);
    if (exposeMatch && port === null) {
      const p = Number(exposeMatch[1]);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      continue;
    }

    const volumeMatch = line.match(/^VOLUME\s+(.+)$/i);
    if (volumeMatch && volumes.length < 4) {
      const rest = volumeMatch[1].trim();
      const paths: string[] = [];
      if (rest.startsWith("[")) {
        try {
          const parsed = JSON.parse(rest);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === "string") paths.push(item);
            }
          }
        } catch {
          // ignore malformed JSON VOLUME
        }
      } else {
        paths.push(...rest.split(/\s+/));
      }
      for (const mp of paths) {
        if (volumes.length >= 4) break;
        if (!isSafeMountPath(mp)) continue;
        const base = mp.split("/").filter(Boolean).pop() || "data";
        let name = slugifyVolumeName(base, usedNames.size + 1);
        while (usedNames.has(name)) name = `${name}-${usedNames.size + 1}`;
        usedNames.add(name);
        volumes.push({ name, mountPath: mp });
      }
    }
  }

  return { port, volumes, env };
}

function findRegistryImageInReadme(readme: string | null): { imageRepo: string; imageTag: string } | null {
  if (!readme) return null;
  const patterns = [
    /docker\s+pull\s+([a-z0-9._/-]+(?::[A-Za-z0-9._-]+)?)/i,
    /hub\.docker\.com\/r\/([a-z0-9._-]+\/[a-z0-9._-]+)/i,
    /(ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._-]+(?::[A-Za-z0-9._-]+)?)/i,
    /(quay\.io\/[a-z0-9._-]+\/[a-z0-9._-]+(?::[A-Za-z0-9._-]+)?)/i,
  ];
  for (const re of patterns) {
    const m = readme.match(re);
    if (!m) continue;
    const parsed = parseImageRef(m[1]);
    if (parsed && parsed.isPullable) {
      return { imageRepo: parsed.imageRepo, imageTag: parsed.imageTag };
    }
  }
  return null;
}

function formatSuggestedName(repoName: string): string {
  const clean = repoName
    .replace(/[-_]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .slice(0, 60);
  return clean.length >= 2 ? clean : "GitHub App";
}

function suggestResources(runtime: GitHubDeployRuntime | null): { cpu: number; ram: number } {
  if (!runtime) return { cpu: 1, ram: 2 };
  if (runtime.kind === "docker-stack") {
    const needsSandboxHeadroom = runtime.services.some(
      (svc) => svc.seccompProfile === "userns" || (svc.shmSizeMb ?? 0) >= 512,
    );
    return runtime.services.length >= 3 || needsSandboxHeadroom ? { cpu: 2, ram: 4 } : { cpu: 2, ram: 3 };
  }
  if (runtime.seccompProfile === "userns" || (runtime.shmSizeMb ?? 0) >= 512) {
    return { cpu: 2, ram: 4 };
  }
  return { cpu: 1, ram: 2 };
}

function buildManualHintsFromRuntime(rt: GitHubDeployRuntime): GitHubManualHints {
  if (rt.kind === "docker-web") {
    return {
      imageRepo: rt.imageRepo,
      imageTag: rt.imageTag,
      containerPort: rt.containerPort,
      healthPath: rt.healthPath,
      volumes: rt.volumes,
      env: rt.env ?? {},
      generatedSecrets: rt.generatedSecrets ?? [],
    };
  }
  const webSvc = rt.services.find((s) => s.name === rt.web.service);
  return {
    imageRepo: webSvc?.imageRepo,
    imageTag: webSvc?.imageTag,
    containerPort: rt.web.containerPort,
    healthPath: rt.web.healthPath,
    volumes: webSvc?.volumes && webSvc.volumes.length > 0 ? webSvc.volumes : [{ name: "data", mountPath: "/data" }],
    env: webSvc?.env ?? {},
    generatedSecrets: webSvc?.generatedSecrets ?? [],
  };
}

function buildRepoSummary(snapshot: GitHubRepoSnapshot) {
  const { repo, files } = snapshot;
  const licenseCategory = classifyGitHubLicense(repo.licenseSpdx);
  const licenseUrl = `${repo.htmlUrl}/blob/${encodeURIComponent(repo.defaultBranch)}/LICENSE`;

  let licenseName = repo.licenseName;
  let nonCommercialOnly: boolean | undefined;
  if ((!repo.licenseSpdx || repo.licenseSpdx === "NOASSERTION") && files.licenseText) {
    const detected = detectLicenseFromText(files.licenseText);
    if (detected) {
      licenseName = detected.label;
      if (detected.nonCommercialOnly) nonCommercialOnly = true;
    }
  }

  return {
    ...repo,
    licenseName,
    licenseUrl,
    licenseCategory,
    ...(nonCommercialOnly ? { nonCommercialOnly } : {}),
  };
}

/** Parse a user-supplied docker-compose.yml or `docker run ...` snippet against
 * a verified GitHub repo snapshot. */
export function detectFromUserSnippet(
  snapshot: GitHubRepoSnapshot,
  snippet: string,
): GitHubInspectResponse {
  const repoSummary = buildRepoSummary(snapshot);
  const dockerfileHints = parseDockerfileHints(snapshot.files.dockerfile);
  const envDefaults = parseDotEnvDefaults(snapshot.files.envExamples);
  const suggestedName = formatSuggestedName(snapshot.repo.name);
  const trimmed = snippet.trim();

  const composeHit = tryDetectFromCompose(
    [{ path: "pasted-compose.yml", content: trimmed }],
    dockerfileHints,
    { repoName: snapshot.repo.name, envDefaults },
  );
  if (composeHit) {
    return {
      repo: repoSummary,
      detection: {
        source: "pasted-snippet",
        confidence: "high",
        detectedFile: "Pasted Compose",
        warnings: composeHit.warnings,
      },
      suggestedName,
      suggestedResources: suggestResources(composeHit.runtime),
      runtime: composeHit.runtime,
      manualHints: buildManualHintsFromRuntime(composeHit.runtime),
    };
  }

  const dockerRunHit = tryDetectFromReadmeDockerRun(trimmed, dockerfileHints);
  if (dockerRunHit) {
    return {
      repo: repoSummary,
      detection: {
        source: "pasted-snippet",
        confidence: "high",
        detectedFile: "Pasted docker run",
        warnings: dockerRunHit.warnings,
      },
      suggestedName,
      suggestedResources: suggestResources(dockerRunHit.runtime),
      runtime: dockerRunHit.runtime,
      manualHints: buildManualHintsFromRuntime(dockerRunHit.runtime),
    };
  }

  return {
    repo: repoSummary,
    detection: {
      source: "manual",
      confidence: "low",
      detectedFile: null,
      warnings: [
        "Could not detect a published container image from the pasted snippet. Paste a full docker-compose.yml or docker run command, or fill in the container settings below.",
      ],
    },
    suggestedName,
    suggestedResources: { cpu: 1, ram: 2 },
    runtime: null,
    manualHints: {
      containerPort: dockerfileHints.port ?? 8080,
      healthPath: "/",
      volumes: dockerfileHints.volumes.length > 0 ? dockerfileHints.volumes : [{ name: "data", mountPath: "/data" }],
      env: dockerfileHints.env,
      generatedSecrets: [],
    },
  };
}

/** Main entry point: inspect a repository snapshot and return a validated
 * deployment proposal or manual hints. */
export function detectGitHubDeployment(snapshot: GitHubRepoSnapshot): GitHubInspectResponse {
  const { repo, files } = snapshot;
  if (files.userSnippet && files.userSnippet.trim().length > 0) {
    return detectFromUserSnippet(snapshot, files.userSnippet);
  }

  const repoSummary = buildRepoSummary(snapshot);
  const dockerfileHints = parseDockerfileHints(files.dockerfile);
  const envDefaults = parseDotEnvDefaults(files.envExamples);
  const suggestedName = formatSuggestedName(repo.name);

  // Strategy 1: Docker Compose (prefer complete README docker run over a partial
  // compose file that had to drop build-only or mutable supporting services).
  const composeHit = tryDetectFromCompose(files.composeFiles, dockerfileHints, {
    repoName: repo.name,
    envDefaults,
  });
  const dockerRunHit =
    !composeHit || composeHit.skippedServices > 0
      ? tryDetectFromReadmeDockerRun(files.readme, dockerfileHints)
      : null;

  if (composeHit && !(composeHit.skippedServices > 0 && dockerRunHit)) {
    const rt = composeHit.runtime;
    return {
      repo: repoSummary,
      detection: {
        source: "compose",
        confidence: "high",
        detectedFile: composeHit.detectedFile,
        warnings: composeHit.warnings,
      },
      suggestedName,
      suggestedResources: suggestResources(rt),
      runtime: rt,
      manualHints: buildManualHintsFromRuntime(rt),
    };
  }

  // Strategy 2: README docker run
  if (dockerRunHit) {
    return {
      repo: repoSummary,
      detection: {
        source: "readme-docker-run",
        confidence: "high",
        detectedFile: "README.md",
        warnings: dockerRunHit.warnings,
      },
      suggestedName,
      suggestedResources: suggestResources(dockerRunHit.runtime),
      runtime: dockerRunHit.runtime,
      manualHints: buildManualHintsFromRuntime(dockerRunHit.runtime),
    };
  }

  // Strategy 2b: Docker docs (docs/docker.md, docs/self-hosting.md, docker/README.md)
  if (files.dockerDocs && files.dockerDocs.length > 0) {
    for (const doc of files.dockerDocs) {
      const docRunHit = tryDetectFromReadmeDockerRun(doc.content, dockerfileHints);
      if (docRunHit) {
        return {
          repo: repoSummary,
          detection: {
            source: "readme-docker-run",
            confidence: "high",
            detectedFile: doc.path,
            warnings: docRunHit.warnings,
          },
          suggestedName,
          suggestedResources: suggestResources(docRunHit.runtime),
          runtime: docRunHit.runtime,
          manualHints: buildManualHintsFromRuntime(docRunHit.runtime),
        };
      }
    }
  }

  // Strategy 3: Dockerfile + registry image in README or Docker docs
  const readmeImageSource: { image: { imageRepo: string; imageTag: string }; file: string } | null = (() => {
    const fromReadme = findRegistryImageInReadme(files.readme);
    if (fromReadme) return { image: fromReadme, file: files.dockerfile ? "Dockerfile" : "README.md" };
    for (const doc of files.dockerDocs ?? []) {
      const fromDoc = findRegistryImageInReadme(doc.content);
      if (fromDoc) return { image: fromDoc, file: files.dockerfile ? "Dockerfile" : doc.path };
    }
    return null;
  })();

  if (readmeImageSource) {
    const { image: readmeImage, file: detectedFile } = readmeImageSource;
    const volumes = dockerfileHints.volumes.length > 0 ? dockerfileHints.volumes : [{ name: "data", mountPath: "/data" }];
    const containerPort = dockerfileHints.port ?? 8080;
    const candidateRuntime = {
      kind: "docker-web" as const,
      imageRepo: readmeImage.imageRepo,
      imageTag: readmeImage.imageTag,
      containerPort,
      hostPort: GITHUB_APP_HOST_PORT,
      healthPath: "/",
      volumes,
      proxyMode: "standard" as const,
    };
    const validated = GitHubDeployRuntimeSchema.safeParse(candidateRuntime);
    if (validated.success) {
      return {
        repo: repoSummary,
        detection: {
          source: "dockerfile-image",
          confidence: "medium",
          detectedFile,
          warnings: dockerfileHints.port
            ? []
            : ["No container port was found; defaulted to 8080. Confirm or adjust before launching."],
        },
        suggestedName,
        suggestedResources: suggestResources(validated.data),
        runtime: validated.data,
        manualHints: buildManualHintsFromRuntime(validated.data),
      };
    }
  }

  // Fallback: Manual hints populated from Dockerfile (if present)
  const manualHints: GitHubManualHints = {
    containerPort: dockerfileHints.port ?? 8080,
    healthPath: "/",
    volumes: dockerfileHints.volumes.length > 0 ? dockerfileHints.volumes : [{ name: "data", mountPath: "/data" }],
    env: dockerfileHints.env,
    generatedSecrets: [],
  };

  return {
    repo: repoSummary,
    detection: {
      source: "manual",
      confidence: "low",
      detectedFile: files.dockerfile ? "Dockerfile" : null,
      warnings: [
        "No published Docker image or Compose file was automatically detected. Enter the container image and port below to deploy on your Hivra computer.",
      ],
    },
    suggestedName,
    suggestedResources: { cpu: 1, ram: 2 },
    runtime: null,
    manualHints,
  };
}
