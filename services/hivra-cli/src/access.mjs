import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { loadCliConfig, stripTrailingSlashes } from "./config.mjs";
import { tryOpenBrowserUrl } from "./hub-client.mjs";

export const DEFAULT_ACCESS_HUB_URL = "https://hivra.cloud";
export const DEFAULT_ACCESS_TIMEOUT_MS = 30_000;
export const ACCESS_MIN_TTL_SECONDS = 300;
export const ACCESS_DEFAULT_TTL_SECONDS = 1_800;
export const ACCESS_MAX_TTL_SECONDS = 14_400;

export const ACCESS_SCOPES = Object.freeze([
  "logs:read",
  "files:read",
  "exec:bounded",
  "shell:interactive",
  "network:diag",
]);

export const ACCESS_GRANTEE_TYPES = Object.freeze([
  "hivra_support",
  "team_member",
  "external_auditor",
  "owner_debug",
]);

const ACCESS_SCOPE_SET = new Set(ACCESS_SCOPES);
const ACCESS_GRANTEE_TYPE_SET = new Set(ACCESS_GRANTEE_TYPES);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const LOCKDOWN_RECEIPT_DOMAIN = "hivra-lockdown-receipt-v1\0";

export const ACCESS_HELP_TEXT = [
  "hivra access - Manage temporary break-glass access grants and tamper-evident access logs",
  "",
  "Usage:",
  "  hivra access grant <id> --scope <s1,s2> [--ttl 30m] --for <label> --reason <text>",
  "                     [--grantee-type hivra_support|team_member|external_auditor|owner_debug]",
  "                     [--type computer|sandbox | --sandbox] [--no-browser] [--url <hub-url>] [--json]",
  "  hivra access list <id> [--type computer|sandbox | --sandbox] [--limit <1-100>] [--url <hub-url>] [--json]",
  "  hivra access revoke <grant-id> [--url <hub-url>] [--json]",
  "  hivra access log <id> [--verify] [--actor <class>] [--limit <1-1000>]",
  "                   [--type computer|sandbox | --sandbox] [--url <hub-url>] [--json]",
  "",
  "Allowed scopes:",
  `  ${ACCESS_SCOPES.join(", ")}`,
  "",
  "TTL bounds:",
  "  5m (300s) to 4h (14400s). Default: 30m.",
  "",
  "Examples:",
  '  hivra access grant 11111111-1111-4111-8111-111111111111 --scope logs:read,shell:interactive --ttl 30m --for "Hivra Support" --reason "Debug failing build"',
  "  hivra access list 11111111-1111-4111-8111-111111111111 --json",
  "  hivra access revoke 22222222-2222-4222-8222-222222222222 --json",
  "  hivra access log 11111111-1111-4111-8111-111111111111 --verify --json",
].join("\n");

export const ATTESTATION_HELP_TEXT = [
  "hivra attestation - Verify encryption posture, lockdown receipts, and hardware attestation quotes",
  "",
  "Usage:",
  "  hivra attestation verify <id> [--type computer|sandbox | --sandbox] [--url <hub-url>] [--json]",
  "",
  "Examples:",
  "  hivra attestation verify 11111111-1111-4111-8111-111111111111",
  "  hivra attestation verify 11111111-1111-4111-8111-111111111111 --sandbox --json",
].join("\n");

function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function sanitizeAccessMessage(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/\r\n/g, "\n");
  text = text.replace(/\n\s+at\s+[^\n]+/g, "");
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  text = text.replace(/\bhvk_(?:live|test)_[A-Za-z0-9_-]{4,}\b/g, "hvk_[redacted]");
  text = text.replace(/\bhvu_[A-Za-z0-9_-]{4,}\b/g, "hvu_[redacted]");
  text = text.replace(/\bhbg_(?:live|canary)_[A-Za-z0-9_-]{12,}\b/g, "hbg_[redacted]");
  return text.replace(/\s+/g, " ").trim();
}

export function parseAccessTtlSeconds(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, ttlSeconds: ACCESS_DEFAULT_TTL_SECONDS };
  }
  const text = String(raw).trim().toLowerCase();
  const match = text.match(/^(\d+)(s|m|h)?$/);
  if (!match) {
    return {
      ok: false,
      code: "invalid_ttl",
      message: "Invalid --ttl value. Use formats like 5m, 30m, 1h, 4h, or seconds (300 to 14400).",
    };
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2] || "s";
  const multiplier = unit === "h" ? 3600 : unit === "m" ? 60 : 1;
  const ttlSeconds = amount * multiplier;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < ACCESS_MIN_TTL_SECONDS ||
    ttlSeconds > ACCESS_MAX_TTL_SECONDS
  ) {
    return {
      ok: false,
      code: "invalid_ttl",
      message: `TTL must be between ${ACCESS_MIN_TTL_SECONDS}s (5m) and ${ACCESS_MAX_TTL_SECONDS}s (4h).`,
    };
  }
  return { ok: true, ttlSeconds };
}

export function parseAccessScopes(rawFlag) {
  const values = Array.isArray(rawFlag) ? rawFlag : rawFlag === undefined ? [] : [rawFlag];
  const scopes = [];
  for (const entry of values) {
    if (typeof entry !== "string") continue;
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!ACCESS_SCOPE_SET.has(trimmed)) {
        return {
          ok: false,
          code: "invalid_scope",
          message: `Invalid scope '${trimmed}'. Allowed scopes: ${ACCESS_SCOPES.join(", ")}.`,
        };
      }
      if (!scopes.includes(trimmed)) {
        scopes.push(trimmed);
      }
    }
  }
  if (scopes.length === 0) {
    return {
      ok: false,
      code: "invalid_scope",
      message: `At least one --scope is required (${ACCESS_SCOPES.join(", ")}).`,
    };
  }
  return { ok: true, scopes };
}

function resolveTargetResourceSegment(flags) {
  if (flags.sandbox === true || flags.sandbox === "true") {
    return "sandboxes";
  }
  const rawType = typeof flags.type === "string" ? flags.type.trim().toLowerCase() : "computer";
  if (rawType === "sandbox" || rawType === "sandboxes") return "sandboxes";
  if (rawType === "computer" || rawType === "computers") return "computers";
  return null;
}

function isLoopbackHost(hostname) {
  const normalized = String(hostname || "").trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function isSameOriginApprovalUrl(rawUrl, expectedBaseUrl) {
  try {
    const candidate = new URL(String(rawUrl || "").trim());
    const expected = new URL(expectedBaseUrl);
    if (candidate.protocol !== "https:" && !(candidate.protocol === "http:" && isLoopbackHost(candidate.hostname))) {
      return false;
    }
    return candidate.origin === expected.origin;
  } catch {
    return false;
  }
}

function resolveAccessAuth({ flags, stateDir, env }) {
  const saved = loadCliConfig(stateDir);
  const explicitUrl = typeof flags.url === "string" ? stripTrailingSlashes(flags.url.trim()) : "";
  const envUrl = stripTrailingSlashes(
    (typeof env?.HIVRA_HUB_URL === "string" && env.HIVRA_HUB_URL.trim()) ||
      (typeof env?.HIVRA_API_URL === "string" && env.HIVRA_API_URL.trim()) ||
      (typeof env?.HIVRA_URL === "string" && env.HIVRA_URL.trim()) ||
      "",
  );
  const savedUrl = stripTrailingSlashes(saved?.url || "");
  const baseUrl = explicitUrl || envUrl || savedUrl || DEFAULT_ACCESS_HUB_URL;

  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new Error("invalid protocol");
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error("credentials not allowed in URL");
    }
    if (parsedUrl.protocol === "http:" && !isLoopbackHost(parsedUrl.hostname)) {
      return {
        ok: false,
        message: "Refusing to send credentials over plaintext http:// to a non-loopback host. Use https://.",
      };
    }
  } catch {
    return { ok: false, message: "Invalid hub URL. Pass an https:// origin (or loopback http://)." };
  }

  let sameOriginAsSaved = false;
  if (savedUrl) {
    try {
      const parsedSaved = new URL(savedUrl);
      sameOriginAsSaved = parsedSaved.origin !== "null" && parsedSaved.origin === parsedUrl.origin;
    } catch {
      sameOriginAsSaved = false;
    }
  }

  const envApiKey = typeof env?.HIVRA_API_KEY === "string" ? env.HIVRA_API_KEY.trim() : "";
  const envToken = typeof env?.HIVRA_TOKEN === "string" ? env.HIVRA_TOKEN.trim() : "";
  const savedToken = sameOriginAsSaved && typeof saved?.token === "string" ? saved.token.trim() : "";
  const token = envApiKey || envToken || savedToken;

  if (!token) {
    return {
      ok: false,
      message: "Not authenticated for this hub origin. Run `hivra login --url <url>` or set HIVRA_API_KEY first.",
    };
  }

  return {
    ok: true,
    baseUrl: stripTrailingSlashes(parsedUrl.origin),
    token,
  };
}

async function apiRequest({ baseUrl, token, pathname, method = "GET", body, fetchImpl }) {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  let response;
  try {
    response = await fetchImpl(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_ACCESS_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      code: "network_error",
      message: sanitizeAccessMessage(err instanceof Error ? err.message : "Network request failed."),
    };
  }
  const parsed = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
    const code =
      (typeof errObj?.code === "string" && errObj.code.trim()) ||
      `http_${response.status}`;
    const message = sanitizeAccessMessage(
      (typeof errObj?.message === "string" && errObj.message) ||
        (typeof parsed?.error === "string" && parsed.error) ||
        `Request failed (${response.status}).`,
    );
    return {
      ok: false,
      status: response.status,
      code,
      message,
      details: errObj?.details ?? null,
    };
  }
  return { ok: true, status: response.status, data: parsed };
}

export function verifyAttestationOffline(posture, options = {}) {
  if (!posture || typeof posture !== "object") {
    return { valid: false, reason: "Missing attestation response." };
  }
  const expectedInstanceId =
    typeof options?.expectedInstanceId === "string" && options.expectedInstanceId.trim()
      ? options.expectedInstanceId.trim()
      : null;
  if (expectedInstanceId && posture.instanceId !== expectedInstanceId) {
    return {
      valid: false,
      reason: "Attestation response instanceId does not match requested target ID.",
    };
  }
  if (posture.encryptionTier === "legacy-unencrypted") {
    return {
      valid: false,
      reason: "Instance uses legacy unencrypted storage. Upgrade to encrypted storage first.",
    };
  }
  if (posture.encryptedAtRest !== true) {
    return { valid: false, reason: "Instance is not encrypted at rest." };
  }

  // Fail closed unless a cryptographically signed Lockdown Receipt, guest Ed25519
  // public key, and pinned guestPubkeySha256 fingerprint are all present and verified.
  if (!posture.lockdownReceipt || typeof posture.lockdownReceipt !== "object") {
    return {
      valid: false,
      reason:
        posture.lockdownVerificationReason ||
        "Missing signed lockdown receipt for offline cryptographic verification.",
    };
  }
  if (typeof posture.guestPublicKeyPem !== "string" || !posture.guestPublicKeyPem.trim()) {
    return {
      valid: false,
      reason: "Missing guest Ed25519 public key for offline lockdown receipt verification.",
    };
  }
  if (
    typeof posture.guestPubkeySha256 !== "string" ||
    !SHA256_HEX_REGEX.test(posture.guestPubkeySha256)
  ) {
    return {
      valid: false,
      reason: "Missing or malformed pinned guestPubkeySha256 fingerprint.",
    };
  }

  const receipt = posture.lockdownReceipt;
  const payload = receipt?.payload;
  if (!payload || payload.lockdownVersion !== 1) {
    return { valid: false, reason: "Unsupported lockdown receipt version." };
  }
  if (payload.instanceId !== posture.instanceId) {
    return { valid: false, reason: "Lockdown receipt instanceId mismatch." };
  }
  if (expectedInstanceId && payload.instanceId !== expectedInstanceId) {
    return { valid: false, reason: "Lockdown receipt instanceId does not match requested target ID." };
  }
  if (
    !payload.luksActive ||
    !payload.sshKeysPurged ||
    !payload.cloudInitDisabled ||
    !payload.qgaExecDisabled
  ) {
    return { valid: false, reason: "Lockdown receipt indicates incomplete lockdown controls." };
  }
  if (
    typeof payload.guestPubkeySha256 !== "string" ||
    payload.guestPubkeySha256.toLowerCase() !== posture.guestPubkeySha256.toLowerCase()
  ) {
    return { valid: false, reason: "Lockdown receipt guestPubkeySha256 does not match pinned fingerprint." };
  }
  let pubKey;
  try {
    pubKey = createPublicKey(posture.guestPublicKeyPem);
  } catch {
    return { valid: false, reason: "Invalid guest Ed25519 public key in attestation payload." };
  }
  if (pubKey.asymmetricKeyType !== "ed25519") {
    return { valid: false, reason: "Guest public key is not Ed25519." };
  }
  const pubSha = createHash("sha256")
    .update(pubKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  if (pubSha !== posture.guestPubkeySha256.toLowerCase()) {
    return { valid: false, reason: "Guest public key does not match pinned guestPubkeySha256." };
  }
  const sigBytes = Buffer.from(String(receipt.guestSig ?? ""), "base64url");
  if (sigBytes.length !== 64 || sigBytes.toString("base64url") !== String(receipt.guestSig ?? "")) {
    return { valid: false, reason: "Malformed lockdown receipt signature." };
  }
  const message = Buffer.from(`${LOCKDOWN_RECEIPT_DOMAIN}${canonicalJson(payload)}`, "utf8");
  if (!cryptoVerify(null, message, pubKey, sigBytes)) {
    return { valid: false, reason: "Lockdown receipt Ed25519 signature verification failed." };
  }

  if (
    posture.encryptionTier === "confidential-sev-snp" ||
    posture.encryptionTier === "confidential-tdx"
  ) {
    const quote = posture.attestation;
    const expectedHardware =
      posture.encryptionTier === "confidential-tdx" ? "intel-tdx" : "amd-sev-snp";
    if (!quote || typeof quote !== "object") {
      return { valid: false, reason: "Missing hardware attestation quote." };
    }
    if (quote.hardware !== expectedHardware) {
      return { valid: false, reason: `Hardware mismatch: expected ${expectedHardware}.` };
    }
    if (quote.debugDisabled !== true) {
      return { valid: false, reason: "Confidential compute debug bit is enabled." };
    }
    if (
      typeof quote.measurementDigest !== "string" ||
      !/^[0-9a-f]{64,128}$/i.test(quote.measurementDigest)
    ) {
      return { valid: false, reason: "Invalid hardware measurement digest." };
    }
    if (typeof quote.rawQuoteBase64 !== "string" || quote.rawQuoteBase64.length < 32) {
      return { valid: false, reason: "Missing raw hardware attestation quote." };
    }
    if (typeof quote.verifiedAt !== "string" || !Number.isFinite(Date.parse(quote.verifiedAt))) {
      return { valid: false, reason: "Missing or invalid hardware attestation verification timestamp." };
    }
    if (posture.attestationVerified !== true) {
      return {
        valid: false,
        reason: posture.attestationVerificationReason || "Hardware attestation quote is unverified.",
      };
    }
    return {
      valid: true,
      reason: null,
      lockdownReceiptVerifiedOffline: true,
      tier2QuoteVerifiedOffline: false,
      note: "Tier 1 lockdown receipt verified cryptographically offline; Tier 2 hardware quote status reflects control-plane verification.",
    };
  }

  return { valid: true, reason: null, lockdownReceiptVerifiedOffline: true };
}

function writeOutput(payload, { json, stdout, stderr, lines, isError = false }) {
  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const stream = isError ? stderr : stdout;
  for (const line of lines) {
    stream.write(`${line}\n`);
  }
}

export async function runAccessCommand({
  positionals,
  flags,
  json,
  stateDir,
  stdout,
  stderr,
  fetchImpl = globalThis.fetch,
  env = process.env,
  openBrowserImpl = tryOpenBrowserUrl,
}) {
  const sub = String(positionals[1] || "").trim().toLowerCase();
  if (!sub || sub === "help" || flags.help) {
    stdout.write(`${ACCESS_HELP_TEXT}\n`);
    return 0;
  }

  const auth = resolveAccessAuth({ flags, stateDir, env });
  if (!auth.ok) {
    writeOutput({ ok: false, error: auth.message }, {
      json,
      stdout,
      stderr,
      lines: [`Error: ${auth.message}`],
      isError: true,
    });
    return 1;
  }

  if (sub === "grant") {
    const targetId = String(positionals[2] || "").trim();
    if (!UUID_REGEX.test(targetId)) {
      const msg = "Valid target computer or sandbox UUID is required. Usage: hivra access grant <id> --scope ... --for ... --reason ...";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const resource = resolveTargetResourceSegment(flags);
    if (!resource) {
      const msg = "Invalid --type value. Expected 'computer' or 'sandbox'.";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const scopesParsed = parseAccessScopes(flags.scope ?? flags.scopes);
    if (!scopesParsed.ok) {
      writeOutput({ ok: false, code: scopesParsed.code, error: scopesParsed.message }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${scopesParsed.message}`],
        isError: true,
      });
      return 1;
    }
    const ttlParsed = parseAccessTtlSeconds(flags.ttl);
    if (!ttlParsed.ok) {
      writeOutput({ ok: false, code: ttlParsed.code, error: ttlParsed.message }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${ttlParsed.message}`],
        isError: true,
      });
      return 1;
    }
    const granteeLabel = String(flags.for ?? flags.grantee ?? "").trim();
    if (!granteeLabel || granteeLabel.length > 120) {
      const msg = "--for <grantee-label> is required (1 to 120 characters).";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const granteeType = String(flags["grantee-type"] ?? "hivra_support").trim();
    if (!ACCESS_GRANTEE_TYPE_SET.has(granteeType)) {
      const msg = `Invalid --grantee-type '${granteeType}'. Allowed: ${ACCESS_GRANTEE_TYPES.join(", ")}.`;
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const reason = String(flags.reason ?? "").trim();
    if (!reason || reason.length > 500) {
      const msg = "--reason <text> is required (1 to 500 characters).";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }

    const res = await apiRequest({
      baseUrl: auth.baseUrl,
      token: auth.token,
      pathname: `/api/v1/${resource}/${encodeURIComponent(targetId)}/access-grants`,
      method: "POST",
      body: {
        mode: "pending_approval",
        scopes: scopesParsed.scopes,
        ttlSeconds: ttlParsed.ttlSeconds,
        granteeType,
        granteeLabel,
        reason,
      },
      fetchImpl,
    });
    if (!res.ok) {
      writeOutput({ ok: false, code: res.code, error: res.message, ...(res.details ? { details: res.details } : {}) }, {
        json,
        stdout,
        stderr,
        lines: [`Error (${res.code}): ${res.message}`],
        isError: true,
      });
      return 1;
    }

    const shouldOpenBrowser = !json && flags["no-browser"] !== true && flags["no-browser"] !== "true";
    const browserOpened =
      shouldOpenBrowser &&
      typeof res.data?.approvalUrl === "string" &&
      isSameOriginApprovalUrl(res.data.approvalUrl, auth.baseUrl)
        ? Boolean(openBrowserImpl(res.data.approvalUrl))
        : false;

    const output = { ok: true, ...res.data, browserOpened };
    writeOutput(output, {
      json,
      stdout,
      stderr,
      lines: [
        `Grant request created (${res.data.status || "pending_approval"}).`,
        `Grant ID: ${res.data.grantId}`,
        `Scopes:   ${scopesParsed.scopes.join(", ")}`,
        `TTL:      ${ttlParsed.ttlSeconds}s`,
        `Approve:  ${res.data.approvalUrl}`,
        `Expires:  ${res.data.approvalExpiresAt}`,
      ],
    });
    return 0;
  }

  if (sub === "list" || sub === "ls") {
    const targetId = String(positionals[2] || "").trim();
    if (!UUID_REGEX.test(targetId)) {
      const msg = "Valid target computer or sandbox UUID is required. Usage: hivra access list <id>";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const resource = resolveTargetResourceSegment(flags);
    if (!resource) {
      const msg = "Invalid --type value. Expected 'computer' or 'sandbox'.";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const query = new URLSearchParams();
    if (flags.limit !== undefined) query.set("limit", String(flags.limit));
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await apiRequest({
      baseUrl: auth.baseUrl,
      token: auth.token,
      pathname: `/api/v1/${resource}/${encodeURIComponent(targetId)}/access-grants${qs}`,
      method: "GET",
      fetchImpl,
    });
    if (!res.ok) {
      writeOutput({ ok: false, code: res.code, error: res.message }, {
        json,
        stdout,
        stderr,
        lines: [`Error (${res.code}): ${res.message}`],
        isError: true,
      });
      return 1;
    }

    const grants = Array.isArray(res.data?.grants) ? res.data.grants : [];
    const lines =
      grants.length === 0
        ? ["No temporary access grants found."]
        : grants.map(
            (g) =>
              `${g.grantId}  [${g.status}]  ${g.grantee?.label || "unknown"}  scopes=${(g.scopes || []).join(",")}  expires=${g.expiresAt}`,
          );
    writeOutput({ ok: true, ...res.data }, { json, stdout, stderr, lines });
    return 0;
  }

  if (sub === "revoke") {
    const grantId = String(positionals[2] || "").trim();
    if (!UUID_REGEX.test(grantId)) {
      const msg = "Valid grant UUID is required. Usage: hivra access revoke <grant-id>";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const res = await apiRequest({
      baseUrl: auth.baseUrl,
      token: auth.token,
      pathname: `/api/v1/access-grants/${encodeURIComponent(grantId)}`,
      method: "DELETE",
      fetchImpl,
    });
    if (!res.ok) {
      writeOutput({ ok: false, code: res.code, error: res.message }, {
        json,
        stdout,
        stderr,
        lines: [`Error (${res.code}): ${res.message}`],
        isError: true,
      });
      return 1;
    }
    writeOutput({ ok: true, ...res.data }, {
      json,
      stdout,
      stderr,
      lines: [
        `Grant ${res.data.grantId} revoked (${res.data.revokedAt}).`,
        `Sessions terminated: ${res.data.sessionsTerminated ?? 0}`,
      ],
    });
    return 0;
  }

  if (sub === "log") {
    const targetId = String(positionals[2] || "").trim();
    if (!UUID_REGEX.test(targetId)) {
      const msg = "Valid target computer or sandbox UUID is required. Usage: hivra access log <id> [--verify]";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const resource = resolveTargetResourceSegment(flags);
    if (!resource) {
      const msg = "Invalid --type value. Expected 'computer' or 'sandbox'.";
      writeOutput({ ok: false, code: "validation_error", error: msg }, {
        json,
        stdout,
        stderr,
        lines: [`Error: ${msg}`],
        isError: true,
      });
      return 1;
    }
    const verify = flags.verify === true || flags.verify === "true";
    const query = new URLSearchParams();
    if (verify) query.set("verify", "true");
    if (flags.limit !== undefined) query.set("limit", String(flags.limit));
    if (typeof flags.actor === "string" && flags.actor.trim()) {
      query.set("actorClass", flags.actor.trim());
    }
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await apiRequest({
      baseUrl: auth.baseUrl,
      token: auth.token,
      pathname: `/api/v1/${resource}/${encodeURIComponent(targetId)}/access-log${qs}`,
      method: "GET",
      fetchImpl,
    });
    if (!res.ok) {
      writeOutput({ ok: false, code: res.code, error: res.message }, {
        json,
        stdout,
        stderr,
        lines: [`Error (${res.code}): ${res.message}`],
        isError: true,
      });
      return 1;
    }

    const chainOk = !verify || res.data?.chainVerification?.valid === true;
    const events = Array.isArray(res.data?.events) ? res.data.events : [];
    const lines = [
      `Instance: ${res.data.instanceId} (${res.data.encryptionTier})`,
      `Staff accesses: ${res.data.staffAccessCount ?? 0}  Break-glass sessions: ${res.data.breakGlassSessions ?? 0}`,
      ...(verify
        ? [
            chainOk
              ? `Chain verified: PASS (${res.data.chainVerification?.entryCount ?? 0} entries)`
              : `Chain verified: FAILED (${res.data.chainVerification?.reason || "integrity mismatch"})`,
          ]
        : []),
      ...events.slice(0, 20).map(
        (e) => `${e.eventAt}  [${e.actorClass}]  ${e.channel}  ${e.grantId ? `grant=${e.grantId}` : ""}`.trim(),
      ),
    ];

    writeOutput({ ok: chainOk, ...res.data }, { json, stdout, stderr, lines, isError: !chainOk });
    return chainOk ? 0 : 1;
  }

  const msg = `Unknown access action: ${sub}. Expected grant, list, revoke, or log.`;
  writeOutput({ ok: false, code: "validation_error", error: msg }, {
    json,
    stdout,
    stderr,
    lines: [`Error: ${msg}`, ACCESS_HELP_TEXT],
    isError: true,
  });
  return 1;
}

export async function runAttestationCommand({
  positionals,
  flags,
  json,
  stateDir,
  stdout,
  stderr,
  fetchImpl = globalThis.fetch,
  env = process.env,
}) {
  const sub = String(positionals[1] || "").trim().toLowerCase();
  if (!sub || sub === "help" || flags.help) {
    stdout.write(`${ATTESTATION_HELP_TEXT}\n`);
    return 0;
  }

  if (sub !== "verify") {
    const msg = `Unknown attestation action: ${sub}. Expected 'verify'.`;
    writeOutput({ ok: false, code: "validation_error", error: msg }, {
      json,
      stdout,
      stderr,
      lines: [`Error: ${msg}`, ATTESTATION_HELP_TEXT],
      isError: true,
    });
    return 1;
  }

  const targetId = String(positionals[2] || "").trim();
  if (!UUID_REGEX.test(targetId)) {
    const msg = "Valid target computer or sandbox UUID is required. Usage: hivra attestation verify <id>";
    writeOutput({ ok: false, code: "validation_error", error: msg }, {
      json,
      stdout,
      stderr,
      lines: [`Error: ${msg}`],
      isError: true,
    });
    return 1;
  }

  const resource = resolveTargetResourceSegment(flags);
  if (!resource) {
    const msg = "Invalid --type value. Expected 'computer' or 'sandbox'.";
    writeOutput({ ok: false, code: "validation_error", error: msg }, {
      json,
      stdout,
      stderr,
      lines: [`Error: ${msg}`],
      isError: true,
    });
    return 1;
  }

  const auth = resolveAccessAuth({ flags, stateDir, env });
  if (!auth.ok) {
    writeOutput({ ok: false, error: auth.message }, {
      json,
      stdout,
      stderr,
      lines: [`Error: ${auth.message}`],
      isError: true,
    });
    return 1;
  }

  const res = await apiRequest({
    baseUrl: auth.baseUrl,
    token: auth.token,
    pathname: `/api/v1/${resource}/${encodeURIComponent(targetId)}/attestation`,
    method: "GET",
    fetchImpl,
  });
  if (!res.ok) {
    writeOutput({ ok: false, code: res.code, error: res.message }, {
      json,
      stdout,
      stderr,
      lines: [`Error (${res.code}): ${res.message}`],
      isError: true,
    });
    return 1;
  }

  const offline = verifyAttestationOffline(res.data, { expectedInstanceId: targetId });
  const lines = [
    `Instance:    ${res.data.instanceId}`,
    `Tier:        ${res.data.encryptionTier}`,
    `Encrypted:   ${res.data.encryptedAtRest ? "yes" : "no"}`,
    `Lockdown:    ${res.data.lockdownVerified ? "verified" : "unverified"}`,
    `HW Memory:   ${res.data.hardwareMemoryEncryption ? "yes" : "no"}`,
    `Offline Ver: ${offline.valid ? "PASS" : `FAILED (${offline.reason})`}`,
  ];
  writeOutput(
    {
      ok: offline.valid,
      offlineVerification: offline,
      ...res.data,
    },
    { json, stdout, stderr, lines, isError: !offline.valid },
  );
  return offline.valid ? 0 : 1;
}
