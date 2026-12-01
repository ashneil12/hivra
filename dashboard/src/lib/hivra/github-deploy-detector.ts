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
  type GitHubDeployRuntime,
  type GitHubInspectResponse,
  type GitHubManualHints,
} from "./github-deploy";
import type { DockerStackService } from "@/lib/hivra/catalog-manifests/schema";

export const CANDIDATE_COMPOSE_PATHS = [
  "docker-compose.selfhost.yml",
  "docker-compose.selfhost.yaml",
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
  "docker/compose.yaml",
  "docker/docker-compose.yml",
  "deploy/docker-compose.yml",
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

const DB_OR_CACHE_NAMES = new Set([
  "db",
  "database",
  "postgres",
  "postgresql",
  "mysql",
  "mariadb",
  "mongo",
  "mongodb",
  "redis",
  "valkey",
  "memcached",
  "cache",
  "rabbitmq",
  "nats",
  "broker",
  "queue",
]);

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

function slugifyVolumeName(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
  if (/^[a-z0-9][a-z0-9-]{0,31}$/.test(cleaned)) return cleaned;
  return `data-${fallbackIndex}`;
}

function slugifyServiceName(raw: string, fallbackIndex: number): string {
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  if (!/^[a-z]/.test(cleaned)) cleaned = `svc-${cleaned || fallbackIndex}`;
  cleaned = cleaned.slice(0, 24).replace(/-+$/g, "");
  return /^[a-z][a-z0-9-]{0,23}$/.test(cleaned) ? cleaned : `svc-${fallbackIndex}`;
}

/** Expand Compose ${VAR:-default} / ${VAR-default} expressions using defaults. */
function expandComposeDefaults(raw: string): string {
  return raw.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}/g, "$1")
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*-([^}]*)\}/g, "$1");
}

function parseImageRef(raw: string): { imageRepo: string; imageTag: string; isPullable: boolean } | null {
  const expanded = expandComposeDefaults(raw).trim().replace(/^["']|["']$/g, "");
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

function parsePortNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
  if (typeof raw === "object" && raw !== null && "target" in raw) {
    return parsePortNumber((raw as { target?: unknown }).target);
  }
  if (typeof raw !== "string") return null;
  const expanded = expandComposeDefaults(raw).trim().replace(/\/(?:tcp|udp)$/i, "");
  const parts = expanded.split(":").filter(Boolean);
  if (parts.length === 0) return null;
  const candidate = parts[parts.length - 1];
  const n = Number(candidate);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function parseVolumeSpec(
  raw: unknown,
  usedNames: Set<string>,
  warnings: string[],
): { name: string; mountPath: string } | null {
  let source = "";
  let target = "";
  if (typeof raw === "string") {
    const expanded = expandComposeDefaults(raw).trim();
    const parts = expanded.split(":");
    if (parts.length < 2) return null;
    source = parts[0].trim();
    target = parts[1].trim();
  } else if (typeof raw === "object" && raw !== null) {
    const obj = raw as { source?: unknown; target?: unknown };
    if (typeof obj.target !== "string") return null;
    source = typeof obj.source === "string" ? expandComposeDefaults(obj.source).trim() : "";
    target = expandComposeDefaults(obj.target).trim();
  } else {
    return null;
  }

  if (!isSafeMountPath(target)) {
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
): { env: Record<string, string>; generatedSecrets: string[] } {
  const env: Record<string, string> = {};
  const generatedSecrets: string[] = [];

  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!ENV_KEY_RE.test(key)) continue;

    const expanded = rawVal === null ? "" : expandComposeDefaults(rawVal).trim();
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

    if (rawVal === null || expanded === "") continue;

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

function isDbLikeService(name: string, imageRepo: string): boolean {
  const lowerName = name.toLowerCase();
  const baseImage = imageRepo.split("/").pop()?.toLowerCase() ?? "";
  return DB_OR_CACHE_NAMES.has(lowerName) || DB_OR_CACHE_NAMES.has(baseImage);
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
): ParsedComposeResult | null {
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
    }

    const candidates: CandidateService[] = [];
    const knownSecrets = new Set<string>();
    let skippedServices = 0;

    for (const [rawName, cfg] of eligibleEntries) {
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
      const svc = cfg as Record<string, unknown>;
      const imageRaw = typeof svc.image === "string" ? svc.image : null;
      const imageParsed = imageRaw ? parseImageRef(imageRaw) : null;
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
          const port = parsePortNumber(p);
          if (port !== null && !ports.includes(port)) ports.push(port);
        }
      }

      const usedVolNames = new Set<string>();
      const volumes: { name: string; mountPath: string }[] = [];
      if (Array.isArray(svc.volumes)) {
        for (const v of svc.volumes) {
          if (volumes.length >= 8) break;
          const parsedVol = parseVolumeSpec(v, usedVolNames, warnings);
          if (parsedVol) volumes.push(parsedVol);
        }
      }

      const { env, generatedSecrets } = processEnvEntries(
        extractComposeEnvEntries(svc.environment),
        warnings,
        knownSecrets,
      );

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
      });
    }

    // Must have at least one non-DB app service to be a valid compose detection.
    const appCandidates = candidates.filter((c) => !isDbLikeService(c.name, c.imageRepo));
    if (appCandidates.length === 0) continue;

    // Pick primary web service: prefer an app service with an exposed port.
    const webService =
      appCandidates.find((c) => c.ports.length > 0) ??
      appCandidates[0];
    const containerPort = webService.ports[0] ?? dockerfileHints.port ?? 8080;

    // Cap to 6 services max (keep web service + its transitive deps + remaining up to 6).
    const selected = candidates.slice(0, 6);
    if (!selected.includes(webService)) {
      selected[selected.length - 1] = webService;
    }

    if (selected.length === 1) {
      const svc = selected[0];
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
        proxyMode: "standard" as const,
      };
      const validated = GitHubDeployRuntimeSchema.safeParse(candidateRuntime);
      if (validated.success) {
        return { runtime: validated.data, warnings, detectedFile: file.path, skippedServices };
      }
      continue;
    }

    // Multi-service docker-stack: non-web services must not use "latest" tag.
    const stackServices: DockerStackService[] = [];
    const includedNames = new Set(selected.map((s) => s.name));
    for (const svc of selected) {
      const imageTag = svc.imageTag;
      if (svc.name !== webService.name && imageTag === "latest") {
        skippedServices += 1;
        warnings.push(
          `Skipped supporting service "${svc.name}" because it uses a mutable "latest" tag; only pinned supporting images are allowed in stacks.`,
        );
        includedNames.delete(svc.name);
        continue;
      }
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

    if (stackServices.length === 1) {
      const only = stackServices[0];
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
      if (DOCKER_RUN_VALUE_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;

      const parsed = parseImageRef(tok);
      if (parsed && parsed.isPullable) {
        imageParsed = parsed;
        break;
      }
    }

    if (!imageParsed) continue;

    const knownSecrets = new Set<string>();
    const { env, generatedSecrets } = processEnvEntries(rawEnvEntries, warnings, knownSecrets);
    const finalPort = containerPort ?? dockerfileHints.port ?? 8080;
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
    return runtime.services.length >= 3 ? { cpu: 2, ram: 4 } : { cpu: 2, ram: 3 };
  }
  return { cpu: 1, ram: 2 };
}

/** Main entry point: inspect a repository snapshot and return a validated
 * deployment proposal or manual hints. */
export function detectGitHubDeployment(snapshot: GitHubRepoSnapshot): GitHubInspectResponse {
  const { repo, files } = snapshot;
  const licenseCategory = classifyGitHubLicense(repo.licenseSpdx);
  const licenseUrl = `${repo.htmlUrl}/blob/${encodeURIComponent(repo.defaultBranch)}/LICENSE`;
  const dockerfileHints = parseDockerfileHints(files.dockerfile);
  const suggestedName = formatSuggestedName(repo.name);

  const repoSummary = {
    ...repo,
    licenseUrl,
    licenseCategory,
  };

  // Strategy 1: Docker Compose (prefer complete README docker run over a partial
  // compose file that had to drop build-only or mutable supporting services).
  const composeHit = tryDetectFromCompose(files.composeFiles, dockerfileHints);
  const dockerRunHit =
    !composeHit || composeHit.skippedServices > 0
      ? tryDetectFromReadmeDockerRun(files.readme, dockerfileHints)
      : null;

  if (composeHit && !(composeHit.skippedServices > 0 && dockerRunHit)) {
    const rt = composeHit.runtime;
    const webSvc = rt.kind === "docker-stack"
      ? rt.services.find((s) => s.name === rt.web.service)
      : undefined;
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
      manualHints: {
        imageRepo: rt.kind === "docker-web" ? rt.imageRepo : webSvc?.imageRepo,
        imageTag: rt.kind === "docker-web" ? rt.imageTag : webSvc?.imageTag,
        containerPort: rt.kind === "docker-web" ? rt.containerPort : rt.web.containerPort,
        healthPath: "/",
        volumes: rt.kind === "docker-web" ? rt.volumes : [{ name: "data", mountPath: "/data" }],
        env: rt.kind === "docker-web" ? rt.env ?? {} : {},
        generatedSecrets: rt.kind === "docker-web" ? rt.generatedSecrets ?? [] : [],
      },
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
      manualHints: {
        imageRepo: dockerRunHit.runtime.kind === "docker-web" ? dockerRunHit.runtime.imageRepo : undefined,
        imageTag: dockerRunHit.runtime.kind === "docker-web" ? dockerRunHit.runtime.imageTag : undefined,
        containerPort: dockerRunHit.runtime.kind === "docker-web" ? dockerRunHit.runtime.containerPort : 8080,
        healthPath: "/",
        volumes:
          dockerRunHit.runtime.kind === "docker-web"
            ? dockerRunHit.runtime.volumes
            : [{ name: "data", mountPath: "/data" }],
        env: dockerRunHit.runtime.kind === "docker-web" ? dockerRunHit.runtime.env ?? {} : {},
        generatedSecrets: dockerRunHit.runtime.kind === "docker-web" ? dockerRunHit.runtime.generatedSecrets ?? [] : [],
      },
    };
  }

  // Strategy 3: Dockerfile + registry image in README
  const readmeImage = findRegistryImageInReadme(files.readme);
  if (readmeImage) {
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
          detectedFile: files.dockerfile ? "Dockerfile" : "README.md",
          warnings: dockerfileHints.port
            ? []
            : ["No container port was found; defaulted to 8080. Confirm or adjust before launching."],
        },
        suggestedName,
        suggestedResources: suggestResources(validated.data),
        runtime: validated.data,
        manualHints: {
          imageRepo: readmeImage.imageRepo,
          imageTag: readmeImage.imageTag,
          containerPort,
          healthPath: "/",
          volumes,
          env: {},
          generatedSecrets: [],
        },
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
