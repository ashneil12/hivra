#!/usr/bin/env node

import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC_SUPABASE_DEFAULT_JWT_SECRET =
  "super-secret-jwt-token-with-at-least-32-characters-long";

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function createServiceRoleJwt(jwtSecret, issuedAtSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof jwtSecret !== "string" || jwtSecret.length < 32) {
    throw new Error("POSTGREST_JWT_SECRET must be at least 32 characters.");
  }
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      role: "service_role",
      iss: "hivra-self-host",
      iat: issuedAtSeconds,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = base64UrlEncode(
    createHmac("sha256", jwtSecret).update(signingInput).digest(),
  );
  return `${signingInput}.${signature}`;
}

const DEFAULT_HIVRA_IMAGE = "ghcr.io/ashneil12/hivra:latest";
const DOMAIN_LABEL_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

export function validateDomain(domain) {
  const trimmed = String(domain || "").trim();
  if (!trimmed) return "";
  if (trimmed.length > 253 || /[\s\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid domain: ${domain}`);
  }
  const labels = trimmed.split(".");
  if (labels.some((label) => !DOMAIN_LABEL_PATTERN.test(label))) {
    throw new Error(`Invalid domain: ${domain}`);
  }
  return trimmed;
}

export function validateImage(image) {
  const trimmed = String(image || "").trim();
  if (!trimmed || /[\s\r\n\0"']/.test(trimmed)) {
    throw new Error(`Invalid image reference: ${image}`);
  }
  return trimmed;
}

export function parseEnvText(text) {
  const values = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value
        .slice(1, -1)
        .replace(/\\([\\"$nrt])/g, (_, ch) => {
          if (ch === "n") return "\n";
          if (ch === "r") return "\r";
          if (ch === "t") return "\t";
          return ch;
        });
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function generateHexSecret(bytes = 32) {
  return randomBytes(bytes).toString("hex");
}

function formatEnvValue(value) {
  const str = String(value ?? "");
  if (/[\s#"'\\$\r\n\t]/.test(str)) {
    const escaped = str
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
    return `"${escaped}"`;
  }
  return str;
}

function formatEnvFile(entries) {
  const lines = [
    "# Hivra self-host environment (generated automatically; mode 0600).",
    "# Re-running install.sh preserves existing secret values.",
    "",
  ];
  for (const [key, value] of Object.entries(entries)) {
    lines.push(`${key}=${formatEnvValue(value)}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function ensureSelfHostEnvFile({
  envFile,
  port,
  domain,
  image,
  tunnelToken = "",
  setupCodeRequired = "",
} = {}) {
  if (!envFile) {
    throw new Error("An --env-file path is required.");
  }

  const resolvedPath = path.resolve(envFile);
  const existing = existsSync(resolvedPath)
    ? parseEnvText(readFileSync(resolvedPath, "utf8"))
    : {};

  const generatedKeys = [];
  const keepOrGenerate = (key, generator, minLength = 1) => {
    const current = existing[key]?.trim();
    if (current && current !== PUBLIC_SUPABASE_DEFAULT_JWT_SECRET && current.length >= minLength) {
      return current;
    }
    generatedKeys.push(key);
    return generator();
  };

  const postgresPassword = keepOrGenerate("POSTGRES_PASSWORD", () => generateHexSecret(24));
  const postgrestJwtSecret = keepOrGenerate("POSTGREST_JWT_SECRET", () => generateHexSecret(32), 32);
  const serviceRoleKey =
    existing.SUPABASE_SERVICE_ROLE_KEY?.trim() && !generatedKeys.includes("POSTGREST_JWT_SECRET")
      ? existing.SUPABASE_SERVICE_ROLE_KEY.trim()
      : (() => {
          generatedKeys.push("SUPABASE_SERVICE_ROLE_KEY");
          return createServiceRoleJwt(postgrestJwtSecret);
        })();

  let localJwtSecret = keepOrGenerate("HIVRA_LOCAL_JWT_SECRET", () => generateHexSecret(32), 32);
  if (localJwtSecret === postgrestJwtSecret) {
    localJwtSecret = generateHexSecret(32);
    if (!generatedKeys.includes("HIVRA_LOCAL_JWT_SECRET")) {
      generatedKeys.push("HIVRA_LOCAL_JWT_SECRET");
    }
  }

  const encryptionKey = keepOrGenerate("ENCRYPTION_KEY", () => generateHexSecret(32));
  const chatEncryptionKey = keepOrGenerate("CHAT_ENCRYPTION_KEY", () => generateHexSecret(32));
  const apiServerKey = keepOrGenerate("API_SERVER_KEY", () => generateHexSecret(32));
  const cronSecret = keepOrGenerate("CRON_SECRET", () => generateHexSecret(32));
  const launchFingerprintKey = keepOrGenerate("LAUNCH_FINGERPRINT_KEY", () => generateHexSecret(32));

  const rawDomain = domain !== undefined ? domain : (existing.HIVRA_DOMAIN || "");
  const normalizedDomain = validateDomain(rawDomain);
  const effectivePortRaw =
    port !== undefined && port !== null && String(port).trim() !== ""
      ? port
      : existing.HIVRA_PORT !== undefined && existing.HIVRA_PORT !== ""
        ? existing.HIVRA_PORT
        : 3000;
  const normalizedPort = Number(effectivePortRaw);
  if (!Number.isInteger(normalizedPort) || normalizedPort < 1 || normalizedPort > 65535) {
    throw new Error(`Invalid port: ${effectivePortRaw}`);
  }
  const effectiveImage = validateImage(
    image !== undefined && image !== null && String(image).trim() !== ""
      ? image
      : existing.HIVRA_IMAGE || DEFAULT_HIVRA_IMAGE,
  );

  const appUrl = normalizedDomain
    ? `https://${normalizedDomain}`
    : `http://127.0.0.1:${normalizedPort}`;

  const effectiveTunnelToken = String(tunnelToken || existing.CLOUDFLARE_TUNNEL_TOKEN || "").trim();
  if (/[\r\n]/.test(effectiveTunnelToken) || /[\r\n]/.test(normalizedDomain) || /[\r\n]/.test(String(image))) {
    throw new Error("Environment values must not contain newline characters.");
  }
  const explicitSetupCodeRequired = String(setupCodeRequired || "").trim();
  const existingSetupCodeRequired = String(existing.HIVRA_SETUP_CODE_REQUIRED || "").trim();
  const effectiveSetupCodeRequired =
    explicitSetupCodeRequired ||
    existingSetupCodeRequired ||
    (normalizedDomain || effectiveTunnelToken ? "1" : "0");

  const merged = {
    ...existing,
    HIVRA_IMAGE: effectiveImage,
    HIVRA_PORT: String(normalizedPort),
    HIVRA_BIND_HOST: existing.HIVRA_BIND_HOST || "127.0.0.1",
    HIVRA_DOMAIN: normalizedDomain,
    HIVRA_CADDY_ADDRESS: effectiveTunnelToken ? ":80" : (normalizedDomain || ":80"),
    NEXT_PUBLIC_APP_URL: appUrl,
    NEXT_PUBLIC_SITE_URL: appUrl,
    HIVRA_SETUP_CODE_REQUIRED: effectiveSetupCodeRequired,
    ...(effectiveTunnelToken ? { CLOUDFLARE_TUNNEL_TOKEN: effectiveTunnelToken } : {}),
    POSTGRES_USER: existing.POSTGRES_USER || "postgres",
    POSTGRES_DB: existing.POSTGRES_DB || "hivra",
    POSTGRES_PASSWORD: postgresPassword,
    POSTGREST_JWT_SECRET: postgrestJwtSecret,
    SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
    HIVRA_LOCAL_JWT_SECRET: localJwtSecret,
    ENCRYPTION_KEY: encryptionKey,
    CHAT_ENCRYPTION_KEY: chatEncryptionKey,
    API_SERVER_KEY: apiServerKey,
    CRON_SECRET: cronSecret,
    LAUNCH_FINGERPRINT_KEY: launchFingerprintKey,
  };

  mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  const tempPath = `${resolvedPath}.tmp.${process.pid}`;
  writeFileSync(tempPath, formatEnvFile(merged), { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, resolvedPath);
  chmodSync(resolvedPath, 0o600);

  return {
    envFile: resolvedPath,
    appUrl,
    port: normalizedPort,
    domain: normalizedDomain || null,
    generatedKeys,
    preserved: generatedKeys.length === 0,
  };
}

function parseCliArgs(argv) {
  const options = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (
      arg === "--out" ||
      arg === "--env-file" ||
      arg === "--port" ||
      arg === "--domain" ||
      arg === "--image" ||
      arg === "--tunnel-token" ||
      arg === "--setup-code-required"
    ) {
      const value = argv[i + 1];
      if (!value) throw new Error(`Missing value for ${arg}`);
      const key =
        arg === "--out" || arg === "--env-file"
          ? "envFile"
          : arg === "--tunnel-token"
            ? "tunnelToken"
            : arg === "--setup-code-required"
              ? "setupCodeRequired"
              : arg.slice(2);
      options[key] = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = ensureSelfHostEnvFile(options);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(
        `READY ${result.envFile} (generated ${result.generatedKeys.length} keys, url ${result.appUrl})\n`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Failed to generate self-host secrets.");
    process.exitCode = 1;
  }
}
