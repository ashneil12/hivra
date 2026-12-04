import { randomBytes, randomUUID } from "crypto";
import path from "path";

import { decryptApiKey, encryptApiKey } from "@/lib/crypto";
import { trimTrailingSlashes } from "@/lib/string-utils";

export const MAX_CUSTOM_SERVICES_PER_INSTANCE = 5;
export const CUSTOM_SERVICE_TOKEN_PREFIX = "hsvc_";
export const CUSTOM_SERVICE_TOKEN_REGEX = /^hsvc_[a-f0-9]{64}$/;
export const CUSTOM_SERVICE_SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const CUSTOM_SERVICE_MIN_PORT = 1024;
export const CUSTOM_SERVICE_MAX_PORT = 65535;
export const CUSTOM_SERVICE_MAX_NAME_LENGTH = 64;
export const CUSTOM_SERVICE_MAX_COMMAND_LENGTH = 1000;
export const CUSTOM_SERVICE_DEFAULT_WORKING_DIR = "/workspace";
export const CUSTOM_SERVICE_MANIFEST_CONTAINER_DIR = "/opt/hermes-platform/custom-services";
export const CUSTOM_SERVICE_MANIFEST_CONTAINER_PATH =
  "/opt/hermes-platform/custom-services/manifest.json";

export const CUSTOM_SERVICE_RESERVED_SLUGS = new Set([
  "api",
  "dash",
  "desktop",
  "webchat",
  "vnc",
  "health",
  "login",
  "assets",
  "static",
  "services",
]);

const STATIC_RESERVED_PORTS = new Set([
  6080,
  8642,
  8787,
  8788,
  8789,
  9090,
  9119,
  9223,
  9224,
]);

export function isReservedCustomServicePort(port: number): boolean {
  if (STATIC_RESERVED_PORTS.has(port)) return true;
  // Legacy Hermes profile-port range
  if (port >= 8650 && port <= 8670) return true;
  return false;
}

export interface StoredCustomService {
  id: string;
  slug: string;
  name: string;
  port: number;
  startCommand?: string;
  workingDir?: string;
  enabled: boolean;
  authTokenEncrypted: string;
  tokenPrefix: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeCustomService {
  id: string;
  slug: string;
  name: string;
  port: number;
  startCommand?: string;
  workingDir?: string;
  enabled: boolean;
  authToken: string;
}

export interface PublicCustomService {
  id: string;
  slug: string;
  name: string;
  port: number;
  startCommand?: string;
  workingDir?: string;
  enabled: boolean;
  tokenPrefix: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomServiceInput {
  name: string;
  slug: string;
  port: number;
  startCommand?: string | null;
  workingDir?: string | null;
  enabled?: boolean;
}

export interface NormalizedCustomServiceInput {
  name: string;
  slug: string;
  port: number;
  startCommand?: string;
  workingDir: string;
  enabled: boolean;
}

export type CustomServiceValidationResult =
  | { ok: true; value: NormalizedCustomServiceInput }
  | { ok: false; error: string };

export function normalizeCustomServiceWorkingDir(
  raw: string | null | undefined,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw == null || raw.trim() === "") {
    return { ok: true, value: CUSTOM_SERVICE_DEFAULT_WORKING_DIR };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 256) {
    return { ok: false, error: "Working directory must be 256 characters or fewer." };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { ok: false, error: "Working directory contains invalid control characters." };
  }
  if (!trimmed.startsWith("/")) {
    return {
      ok: false,
      error: "Working directory must be an absolute path under /workspace or /home/hermes/.hermes.",
    };
  }
  const normalized = trimTrailingSlashes(path.posix.normalize(trimmed)) || "/";
  const inWorkspace =
    normalized === "/workspace" || normalized.startsWith("/workspace/");
  const inHermesHome =
    normalized === "/home/hermes/.hermes" ||
    normalized.startsWith("/home/hermes/.hermes/");
  if (!inWorkspace && !inHermesHome) {
    return {
      ok: false,
      error:
        "Working directory must stay inside persistent storage (/workspace or /home/hermes/.hermes).",
    };
  }
  return { ok: true, value: normalized };
}

export function validateCustomServiceInput(
  input: CustomServiceInput,
  existing: readonly Pick<StoredCustomService, "id" | "slug" | "port">[],
  options: { excludeId?: string } = {},
): CustomServiceValidationResult {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > CUSTOM_SERVICE_MAX_NAME_LENGTH) {
    return {
      ok: false,
      error: `Service name must be between 1 and ${CUSTOM_SERVICE_MAX_NAME_LENGTH} characters.`,
    };
  }
  if (/[\0\r\n]/.test(name)) {
    return { ok: false, error: "Service name contains invalid characters." };
  }

  const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
  if (!CUSTOM_SERVICE_SLUG_REGEX.test(slug)) {
    return {
      ok: false,
      error:
        "Slug must be 1-32 lowercase letters, numbers, or hyphens, starting and ending with a letter or number.",
    };
  }
  if (CUSTOM_SERVICE_RESERVED_SLUGS.has(slug)) {
    return { ok: false, error: `Slug "${slug}" is reserved by Hermes.` };
  }

  const port = Number(input.port);
  if (
    !Number.isInteger(port) ||
    port < CUSTOM_SERVICE_MIN_PORT ||
    port > CUSTOM_SERVICE_MAX_PORT
  ) {
    return {
      ok: false,
      error: `Port must be a whole number between ${CUSTOM_SERVICE_MIN_PORT} and ${CUSTOM_SERVICE_MAX_PORT}.`,
    };
  }
  if (isReservedCustomServicePort(port)) {
    return {
      ok: false,
      error: `Port ${port} is reserved for internal Hermes services. Choose another port (for example 8100 or 3000).`,
    };
  }

  let startCommand: string | undefined;
  if (input.startCommand != null) {
    const trimmed = String(input.startCommand).trim();
    if (trimmed.length > 0) {
      if (trimmed.length > CUSTOM_SERVICE_MAX_COMMAND_LENGTH) {
        return {
          ok: false,
          error: `Start command must be ${CUSTOM_SERVICE_MAX_COMMAND_LENGTH} characters or fewer.`,
        };
      }
      if (/[\0\r\n]/.test(trimmed)) {
        return {
          ok: false,
          error: "Start command must be a single-line shell command.",
        };
      }
      startCommand = trimmed;
    }
  }

  const workingDirResult = normalizeCustomServiceWorkingDir(input.workingDir);
  if (!workingDirResult.ok) {
    return workingDirResult;
  }

  const others = existing.filter((svc) => svc.id !== options.excludeId);
  if (!options.excludeId && others.length >= MAX_CUSTOM_SERVICES_PER_INSTANCE) {
    return {
      ok: false,
      error: `You can configure up to ${MAX_CUSTOM_SERVICES_PER_INSTANCE} custom services per computer.`,
    };
  }
  if (others.some((svc) => svc.slug === slug)) {
    return { ok: false, error: `A custom service with slug "${slug}" already exists.` };
  }
  if (others.some((svc) => svc.port === port)) {
    return { ok: false, error: `Port ${port} is already assigned to another custom service.` };
  }

  return {
    ok: true,
    value: {
      name,
      slug,
      port,
      ...(startCommand ? { startCommand } : {}),
      workingDir: workingDirResult.value,
      enabled: input.enabled ?? true,
    },
  };
}

export function mintCustomServiceToken(): {
  token: string;
  tokenPrefix: string;
  encrypted: string;
} {
  const token = `${CUSTOM_SERVICE_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  return {
    token,
    tokenPrefix: token.slice(0, 12),
    encrypted: encryptApiKey(token),
  };
}

export function createStoredCustomService(
  normalized: NormalizedCustomServiceInput,
  nowIso = new Date().toISOString(),
): { stored: StoredCustomService; token: string } {
  const minted = mintCustomServiceToken();
  return {
    stored: {
      id: randomUUID(),
      slug: normalized.slug,
      name: normalized.name,
      port: normalized.port,
      ...(normalized.startCommand ? { startCommand: normalized.startCommand } : {}),
      workingDir: normalized.workingDir,
      enabled: normalized.enabled,
      authTokenEncrypted: minted.encrypted,
      tokenPrefix: minted.tokenPrefix,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    token: minted.token,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getStoredCustomServices(
  config: Record<string, unknown> | undefined | null,
): StoredCustomService[] {
  const rawList = config?.customServices;
  if (!Array.isArray(rawList)) return [];
  const results: StoredCustomService[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const slug = typeof item.slug === "string" ? item.slug.trim().toLowerCase() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const port = typeof item.port === "number" ? item.port : Number.NaN;
    const authTokenEncrypted =
      typeof item.authTokenEncrypted === "string" ? item.authTokenEncrypted : "";
    const tokenPrefix =
      typeof item.tokenPrefix === "string" ? item.tokenPrefix : CUSTOM_SERVICE_TOKEN_PREFIX;
    if (
      !id ||
      !CUSTOM_SERVICE_SLUG_REGEX.test(slug) ||
      CUSTOM_SERVICE_RESERVED_SLUGS.has(slug) ||
      !name ||
      !Number.isInteger(port) ||
      port < CUSTOM_SERVICE_MIN_PORT ||
      port > CUSTOM_SERVICE_MAX_PORT ||
      isReservedCustomServicePort(port) ||
      !authTokenEncrypted
    ) {
      continue;
    }
    const workingDirCheck = normalizeCustomServiceWorkingDir(
      typeof item.workingDir === "string" ? item.workingDir : undefined,
    );
    const startCommand =
      typeof item.startCommand === "string" &&
      item.startCommand.trim().length > 0 &&
      !/[\0\r\n]/.test(item.startCommand)
        ? item.startCommand.trim().slice(0, CUSTOM_SERVICE_MAX_COMMAND_LENGTH)
        : undefined;
    results.push({
      id,
      slug,
      name: name.slice(0, CUSTOM_SERVICE_MAX_NAME_LENGTH),
      port,
      ...(startCommand ? { startCommand } : {}),
      workingDir: workingDirCheck.ok ? workingDirCheck.value : CUSTOM_SERVICE_DEFAULT_WORKING_DIR,
      enabled: item.enabled !== false,
      authTokenEncrypted,
      tokenPrefix,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
    });
  }
  return results;
}

export function toPublicCustomService(service: StoredCustomService): PublicCustomService {
  return {
    id: service.id,
    slug: service.slug,
    name: service.name,
    port: service.port,
    ...(service.startCommand ? { startCommand: service.startCommand } : {}),
    workingDir: service.workingDir ?? CUSTOM_SERVICE_DEFAULT_WORKING_DIR,
    enabled: service.enabled,
    tokenPrefix: service.tokenPrefix,
    createdAt: service.createdAt,
    updatedAt: service.updatedAt,
  };
}

export function getPublicCustomServices(
  config: Record<string, unknown> | undefined | null,
): PublicCustomService[] {
  return getStoredCustomServices(config).map(toPublicCustomService);
}

export function getRuntimeCustomServices(
  config: Record<string, unknown> | undefined | null,
): RuntimeCustomService[] {
  const stored = getStoredCustomServices(config);
  const runtime: RuntimeCustomService[] = [];
  for (const svc of stored) {
    let authToken = "";
    try {
      authToken = decryptApiKey(svc.authTokenEncrypted).trim();
    } catch {
      continue;
    }
    if (!CUSTOM_SERVICE_TOKEN_REGEX.test(authToken)) {
      continue;
    }
    runtime.push({
      id: svc.id,
      slug: svc.slug,
      name: svc.name,
      port: svc.port,
      ...(svc.startCommand ? { startCommand: svc.startCommand } : {}),
      workingDir: svc.workingDir ?? CUSTOM_SERVICE_DEFAULT_WORKING_DIR,
      enabled: svc.enabled,
      authToken,
    });
  }
  return runtime;
}

export function buildCustomServiceEndpointUrl(
  gatewayUrl: string | null | undefined,
  slug: string,
): string | null {
  if (!gatewayUrl) return null;
  const trimmed = trimTrailingSlashes(gatewayUrl.trim());
  if (!trimmed) return null;
  return `${trimmed}/services/${slug}`;
}

export function buildCustomServicesManifestJson(
  services: ReadonlyArray<
    Pick<RuntimeCustomService, "slug" | "port" | "enabled" | "startCommand" | "workingDir">
  >,
): string {
  const entries = services
    .filter(
      (svc) =>
        CUSTOM_SERVICE_SLUG_REGEX.test(svc.slug) &&
        !CUSTOM_SERVICE_RESERVED_SLUGS.has(svc.slug) &&
        Number.isInteger(svc.port) &&
        svc.port >= CUSTOM_SERVICE_MIN_PORT &&
        svc.port <= CUSTOM_SERVICE_MAX_PORT &&
        !isReservedCustomServicePort(svc.port),
    )
    .map((svc) => ({
      slug: svc.slug,
      port: svc.port,
      enabled: svc.enabled,
      ...(svc.startCommand ? { startCommand: svc.startCommand } : {}),
      workingDir: svc.workingDir ?? CUSTOM_SERVICE_DEFAULT_WORKING_DIR,
    }));

  return JSON.stringify({ version: 1, services: entries }, null, 2) + "\n";
}

export function buildCustomServicesOptionsCaddyBlock(
  services: readonly RuntimeCustomService[] | undefined,
): string {
  if (!services || services.length === 0) return "";
  return `
  @customServicesOptions {
    method OPTIONS
    path /services /services/*
  }
  handle @customServicesOptions {
    header Access-Control-Allow-Origin "*"
    header Access-Control-Allow-Methods "GET, POST, PUT, PATCH, DELETE, OPTIONS"
    header Access-Control-Allow-Headers "Content-Type, Authorization, X-Hivra-Service-Token"
    header Access-Control-Max-Age "3600"
    respond 204
  }
`;
}

export function buildCustomServicesCaddyBlock(
  containerName: string,
  services: readonly RuntimeCustomService[] | undefined,
): string {
  if (!services || services.length === 0) return "";
  const seenMatchers = new Set<string>();
  const serviceBlocks: string[] = [];

  for (const svc of services) {
    if (!svc.enabled) continue;
    if (
      !CUSTOM_SERVICE_SLUG_REGEX.test(svc.slug) ||
      CUSTOM_SERVICE_RESERVED_SLUGS.has(svc.slug) ||
      !Number.isInteger(svc.port) ||
      svc.port < CUSTOM_SERVICE_MIN_PORT ||
      svc.port > CUSTOM_SERVICE_MAX_PORT ||
      isReservedCustomServicePort(svc.port) ||
      !CUSTOM_SERVICE_TOKEN_REGEX.test(svc.authToken)
    ) {
      continue;
    }
    const safeSlug = svc.slug.replace(/[^a-z0-9]/g, "_");
    if (seenMatchers.has(safeSlug)) continue;
    seenMatchers.add(safeSlug);

    serviceBlocks.push(`  @custom_svc_${safeSlug}_bearer {
    path /services/${svc.slug} /services/${svc.slug}/*
    header Authorization "Bearer ${svc.authToken}"
  }
  handle @custom_svc_${safeSlug}_bearer {
    uri strip_prefix /services/${svc.slug}
    reverse_proxy ${containerName}-gateway:${svc.port} {
      header_up -Authorization
      header_up -X-Hivra-Service-Token
      header_up -Cookie
      header_up -Origin
      header_up X-Hivra-Service "${svc.slug}"
      header_up X-Forwarded-Prefix "/services/${svc.slug}"
      header_down -Access-Control-Allow-Origin
      header_down Access-Control-Allow-Origin "*"
      flush_interval -1
      lb_try_duration 10s
      lb_try_interval 1s
    }
  }
  @custom_svc_${safeSlug}_header {
    path /services/${svc.slug} /services/${svc.slug}/*
    header X-Hivra-Service-Token "${svc.authToken}"
  }
  handle @custom_svc_${safeSlug}_header {
    uri strip_prefix /services/${svc.slug}
    reverse_proxy ${containerName}-gateway:${svc.port} {
      header_up -Authorization
      header_up -X-Hivra-Service-Token
      header_up -Cookie
      header_up -Origin
      header_up X-Hivra-Service "${svc.slug}"
      header_up X-Forwarded-Prefix "/services/${svc.slug}"
      header_down -Access-Control-Allow-Origin
      header_down Access-Control-Allow-Origin "*"
      flush_interval -1
      lb_try_duration 10s
      lb_try_interval 1s
    }
  }`);
  }

  return `
  # Scoped custom services: each service authenticates ONLY with its own token
  # and never falls through to the agent dashboard or gateway APIs.
${serviceBlocks.join("\n")}
  @customServicesUnauthed path /services /services/*
  handle @customServicesUnauthed {
    header Access-Control-Allow-Origin "*"
    respond 401
  }
`;
}
