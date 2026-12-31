import { SandboxError } from "../driver.mjs";
import { redactSecrets } from "../crypto/break-glass.mjs";
import { computePublicKeySha256, verifyAuditChain } from "../crypto/audit-chain.mjs";
import { verifySignedLockdownReceipt } from "../guest/accessd-bundle.mjs";

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const ERROR_REDACT_SLICE_LIMIT = 8192;

export function stripTrailingSlashesLinear(raw) {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return raw.slice(0, end);
}

export function isValidIpv4Address(raw) {
  if (typeof raw !== "string") return false;
  const parts = raw.trim().split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function stripTrailingDotsLinear(raw) {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return raw.slice(0, end);
}

export function isBlockedSsrfHost(hostname, { allowLoopback = false } = {}) {
  let h = stripTrailingDotsLinear(String(hostname || "").trim().toLowerCase());
  if (!h) return true;
  const isBracketed = h.startsWith("[") && h.endsWith("]");
  const unwrapped = isBracketed ? h.slice(1, -1) : h;

  // Exact loopback allow check (only when explicitly enabled)
  if (unwrapped === "127.0.0.1" || unwrapped === "::1" || unwrapped === "localhost") {
    return !allowLoopback;
  }
  if (unwrapped.endsWith(".localhost")) {
    return !allowLoopback;
  }
  // Unspecified / loopback / link-local IPv4 ranges
  if (unwrapped === "0.0.0.0" || unwrapped.startsWith("0.")) return true;
  if (unwrapped.startsWith("127.")) return !allowLoopback;
  if (unwrapped.startsWith("169.254.")) return true;
  // IPv6 unspecified, link-local fe80::/10 (fe80..febf), AWS IMDSv2 IPv6, and IPv4-mapped/compatible IPv6 (::ffff:*, 0:0:0:0:0:ffff:*)
  if (
    unwrapped === "::" ||
    unwrapped === "0:0:0:0:0:0:0:0" ||
    unwrapped === "0:0:0:0:0:0:0:1" ||
    unwrapped === "fd00:ec2::254" ||
    /^fe[89ab][0-9a-f]:/.test(unwrapped) ||
    unwrapped.startsWith("::ffff:") ||
    unwrapped.includes(":ffff:")
  ) {
    return true;
  }
  if (unwrapped === "metadata.google.internal" || unwrapped.endsWith(".internal")) return true;
  return false;
}

export function validateProviderBaseUrl(rawUrl, { allowInsecureLoopback = false, blockSsrfTargets = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new SandboxError("invalid_config", "Provider baseUrl must be a valid URL.");
  }
  const isLoopback = LOOPBACK_IPS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && allowInsecureLoopback && isLoopback)) {
    throw new SandboxError(
      "insecure_url",
      "Provider API URL must use https:// (plaintext http:// is only allowed on 127.0.0.1/::1 when explicitly enabled).",
    );
  }
  if (parsed.username || parsed.password) {
    throw new SandboxError("invalid_config", "Provider URL must not embed credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new SandboxError("invalid_config", "Provider baseUrl must not contain query parameters or fragments.");
  }
  if (blockSsrfTargets && isBlockedSsrfHost(parsed.hostname, { allowLoopback: allowInsecureLoopback })) {
    throw new SandboxError("ssrf_blocked", `Refusing blocked metadata or loopback host: ${parsed.hostname}`);
  }
  return stripTrailingSlashesLinear(parsed.toString());
}

export async function providerJsonRequest({
  provider,
  baseUrl,
  path,
  method = "GET",
  headers = {},
  body,
  fetchImpl = globalThis.fetch,
  allowInsecureLoopback = false,
  blockSsrfTargets = false,
  timeoutMs = 15000,
}) {
  const safeBase = validateProviderBaseUrl(baseUrl, { allowInsecureLoopback, blockSsrfTargets });
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${safeBase}${cleanPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      headers: {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: redactSecrets(text.slice(0, ERROR_REDACT_SLICE_LIMIT)).slice(0, 300) };
      }
    }
    if (!res.ok) {
      const rawErrorText =
        typeof parsed?.error?.message === "string" && parsed.error.message.trim()
          ? parsed.error.message
          : typeof parsed?.message === "string" && parsed.message.trim()
            ? parsed.message
            : text;
      const safeDetail = redactSecrets(rawErrorText.slice(0, ERROR_REDACT_SLICE_LIMIT)).slice(0, 200);
      throw new SandboxError(
        `provider_http_${res.status}`,
        `${provider} API ${method} ${cleanPath} failed with HTTP ${res.status}: ${safeDetail}`,
        { provider, status: res.status },
      );
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared guest `hivra-accessd` client methods used by BYO-cloud drivers
 * (Hetzner, AWS, GCP, DigitalOcean, Proxmox/bare-metal) once the encrypted
 * guest completes bootstrap and burns operator SSH keys.
 */
export function createGuestAccessdOperations({ provider, fetchImpl = globalThis.fetch, allowInsecureLoopback = false }) {
  return {
    async verifyLockdown(handle) {
      if (!handle?.accessdUrl) {
        throw new SandboxError("lockdown_unverified", `${provider} sandbox handle missing accessdUrl.`);
      }
      const resp = await providerJsonRequest({
        provider: `${provider}:accessd`,
        baseUrl: handle.accessdUrl,
        path: "/v1/lockdown-receipt",
        method: "GET",
        fetchImpl,
        allowInsecureLoopback,
        blockSsrfTargets: true,
      });
      if (!resp?.receipt || typeof resp?.guestPublicKeyPem !== "string" || !resp.guestPublicKeyPem.trim()) {
        throw new SandboxError("lockdown_unverified", "Guest accessd response missing signed lockdown receipt or public key.");
      }
      if (handle.guestPubkeySha256 || handle.guestPublicKeyPem) {
        let actualSha;
        try {
          actualSha = computePublicKeySha256(resp.guestPublicKeyPem);
        } catch {
          throw new SandboxError("lockdown_unverified", "Guest lockdown response contains invalid public key.");
        }
        if (handle.guestPubkeySha256 && actualSha !== String(handle.guestPubkeySha256).trim().toLowerCase()) {
          throw new SandboxError("lockdown_unverified", "Guest public key does not match pinned guestPubkeySha256.");
        }
        if (handle.guestPublicKeyPem) {
          let expectedSha;
          try {
            expectedSha = computePublicKeySha256(handle.guestPublicKeyPem);
          } catch {
            throw new SandboxError("lockdown_unverified", "Pinned handle.guestPublicKeyPem is invalid.");
          }
          if (actualSha !== expectedSha) {
            throw new SandboxError("lockdown_unverified", "Guest public key does not match pinned guestPublicKeyPem.");
          }
        }
      }
      const verified = verifySignedLockdownReceipt(resp.receipt, resp.guestPublicKeyPem, {
        instanceId: handle.instanceId,
        accessdSha256: handle.expectedAccessdSha256,
      });
      if (!verified.valid) {
        throw new SandboxError("lockdown_unverified", `Lockdown receipt verification failed: ${verified.reason}`);
      }
      return {
        verified: true,
        guestPublicKeyPem: resp.guestPublicKeyPem,
        receipt: resp.receipt,
      };
    },

    async exec(handle, req) {
      if (!req?.signedToken || !Array.isArray(req?.argv) || req.argv.length === 0) {
        throw new SandboxError("invalid_request", "exec requires signedToken and non-empty argv[].");
      }
      return providerJsonRequest({
        provider: `${provider}:accessd`,
        baseUrl: handle.accessdUrl,
        path: "/v1/exec",
        method: "POST",
        headers: { authorization: `Bearer ${req.signedToken}` },
        body: { argv: req.argv, cwd: req.cwd, timeoutMs: req.timeoutMs },
        fetchImpl,
        allowInsecureLoopback,
        blockSsrfTargets: true,
      });
    },

    async issueBreakGlass(handle, req) {
      if (!req?.grantId || !req?.token || !req?.payload) {
        throw new SandboxError("invalid_request", "issueBreakGlass requires minted grantId, token, and payload.");
      }
      return {
        grantId: req.grantId,
        instanceId: handle.instanceId,
        provider,
        status: "active",
        scopes: req.payload.scopes,
        expiresAt: new Date(req.payload.exp * 1000).toISOString(),
        token: req.token,
      };
    },

    async listBreakGlass() {
      throw new SandboxError(
        "capability_unsupported",
        `Provider "${provider}" uses stateless in-guest verification and does not store a remote grant list.`,
      );
    },

    async revokeBreakGlass(handle, grantId, revocationNotice) {
      const notice = revocationNotice && typeof revocationNotice === "object" ? revocationNotice : null;
      if (
        !notice ||
        typeof notice.grantId !== "string" ||
        notice.grantId !== grantId ||
        typeof notice.jti !== "string" ||
        !notice.jti ||
        typeof notice.revokedAt !== "string" ||
        !notice.revokedAt ||
        typeof notice.signature !== "string" ||
        !notice.signature
      ) {
        throw new SandboxError(
          "invalid_request",
          "revokeBreakGlass requires a signed revocationNotice ({ grantId, jti, revokedAt, signature }) matching grantId.",
        );
      }
      const resp = await providerJsonRequest({
        provider: `${provider}:accessd`,
        baseUrl: handle.accessdUrl,
        path: "/v1/revocations",
        method: "POST",
        body: {
          grantId: notice.grantId,
          jti: notice.jti,
          revokedAt: notice.revokedAt,
          signature: notice.signature,
        },
        fetchImpl,
        allowInsecureLoopback,
        blockSsrfTargets: true,
      });
      const rawTerminated = resp?.sessionsTerminated ?? resp?.killedPids ?? 0;
      const sessionsTerminated =
        typeof rawTerminated === "number" && Number.isSafeInteger(rawTerminated) && rawTerminated >= 0
          ? rawTerminated
          : 0;
      return {
        grantId,
        status: "revoked",
        sessionsTerminated,
        revokedAt: typeof resp?.revokedAt === "string" && resp.revokedAt.trim() ? resp.revokedAt : notice.revokedAt,
      };
    },

    async readAuditLog(handle, opts = {}) {
      const token =
        typeof opts.signedToken === "string" && opts.signedToken.trim()
          ? opts.signedToken.trim()
          : typeof handle?.signedToken === "string" && handle.signedToken.trim()
            ? handle.signedToken.trim()
            : null;
      if (!token) {
        throw new SandboxError(
          "unauthorized",
          "readAuditLog requires a signed workload or break-glass token (opts.signedToken or handle.signedToken) with logs:read scope.",
        );
      }
      const query = new URLSearchParams();
      if (opts.sinceSeq !== undefined && opts.sinceSeq !== null) {
        query.set("sinceSeq", String(opts.sinceSeq));
      }
      if (opts.limit !== undefined && opts.limit !== null) {
        query.set("limit", String(opts.limit));
      }
      const qs = query.toString() ? `?${query.toString()}` : "";
      const resp = await providerJsonRequest({
        provider: `${provider}:accessd`,
        baseUrl: handle.accessdUrl,
        path: `/v1/audit-log${qs}`,
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        fetchImpl,
        allowInsecureLoopback,
        blockSsrfTargets: true,
      });
      if (opts.verify) {
        if (!Array.isArray(resp?.entries)) {
          throw new SandboxError(
            "audit_chain_invalid",
            "Guest accessd audit-log response missing entries array for verification.",
          );
        }
        const pinnedKey = handle.guestPublicKeyPem || opts.guestPublicKeyPem;
        if (!pinnedKey) {
          throw new SandboxError(
            "audit_chain_invalid",
            "Pinned guestPublicKeyPem is required to verify the audit chain (refusing unpinned inline key).",
          );
        }
        const check = verifyAuditChain(resp.entries, pinnedKey, handle.instanceId);
        if (!check.valid) {
          throw new SandboxError("audit_chain_invalid", `Audit chain verification failed: ${check.reason}`, check);
        }
        return { verified: true, verification: check, entries: resp.entries };
      }
      const entries = Array.isArray(resp?.entries) ? resp.entries : [];
      return { verified: false, verification: null, entries };
    },
  };
}
