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

const UNSAFE_PATH_SEGMENT_RE = /[/\\%?#\x00-\x1f\x7f]/;

export function encodePathSegment(value, label = "id") {
  const clean = String(value ?? "").trim();
  if (!clean || clean === "." || clean === ".." || UNSAFE_PATH_SEGMENT_RE.test(clean)) {
    throw new SandboxError("invalid_request", `Invalid path segment for ${label}.`);
  }
  return encodeURIComponent(clean);
}

function parseFlexibleIpv4Octets(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const parts = raw.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    let val;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      val = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      val = Number.parseInt(part, 8);
    } else if (/^(?:0|[1-9][0-9]*)$/.test(part)) {
      val = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isSafeInteger(val) || val < 0) return null;
    nums.push(val);
  }
  const lastIdx = nums.length - 1;
  for (let i = 0; i < lastIdx; i += 1) {
    if (nums[i] > 255) return null;
  }
  const maxLast = 256 ** (4 - lastIdx);
  if (nums[lastIdx] >= maxLast) return null;
  let combined = nums[lastIdx];
  for (let i = 0; i < lastIdx; i += 1) {
    combined += nums[i] * 256 ** (3 - i);
  }
  return [
    (combined >>> 24) & 0xff,
    (combined >>> 16) & 0xff,
    (combined >>> 8) & 0xff,
    combined & 0xff,
  ];
}

function isBlockedIpv4Octets(a, b, c, d, { allowLoopback = false } = {}) {
  // Unspecified / "this network" 0.0.0.0/8
  if (a === 0) return true;
  // Loopback 127.0.0.0/8
  if (a === 127) return !allowLoopback;
  // Link-local & AWS/GCP/Azure/Oracle/DO/Hetzner IMDS 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  // Alibaba Cloud IMDS 100.100.100.200
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  // Multicast & reserved 224.0.0.0/3
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw) {
  if (!raw || raw !== raw.trim() || raw.includes("%") || /\s/.test(raw)) return null;
  let body = raw;
  let embeddedIpv4Groups = null;
  const lastColon = body.lastIndexOf(":");
  if (lastColon === -1) return null;
  const tail = body.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (tail !== tail.trim() || !isValidIpv4Address(tail)) return null;
    const octets = tail.split(".").map(Number);
    embeddedIpv4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    body = body.slice(0, lastColon);
    if (body === ":") {
      body = "::";
    } else if (body.endsWith(":")) {
      body = `${body}:`;
    }
  }
  const doubleColonParts = body.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (segment) => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const nums = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(Number.parseInt(tok, 16));
    }
    return nums;
  };

  const left = parseSide(doubleColonParts[0]);
  if (!left) return null;
  const right = doubleColonParts.length === 2 ? parseSide(doubleColonParts[1]) : [];
  if (!right) return null;
  if (embeddedIpv4Groups) {
    right.push(...embeddedIpv4Groups);
  }

  if (doubleColonParts.length === 1) {
    const combined = [...left, ...right];
    return combined.length === 8 ? combined : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isBlockedSsrfHost(hostname, { allowLoopback = false } = {}) {
  const raw = String(hostname || "").trim().toLowerCase();
  if (!raw || /\s/.test(raw) || raw.startsWith(".") || raw.includes("..")) return true;
  const h = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (!h) return true;

  // Any bracketed host or host containing ':' MUST parse strictly as IPv6 (fail closed otherwise)
  if (h.startsWith("[") || h.endsWith("]") || h.includes(":")) {
    const isBracketed = h.startsWith("[") && h.endsWith("]");
    if ((h.startsWith("[") || h.endsWith("]")) && !isBracketed) return true;
    const unwrapped = isBracketed ? h.slice(1, -1) : h;
    const g = parseIpv6Groups(unwrapped);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
    // Unspecified ::
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) {
      return true;
    }
    // Loopback ::1
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return !allowLoopback;
    }
    // Deprecated IPv4-compatible IPv6 ::/96 (e.g. ::169.254.169.254 / ::a9fe:a9fe)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return true;
    }
    // IPv4-mapped IPv6 ::ffff:0:0/96
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return true;
    }
    // IPv4-translated IPv6 ::ffff:0:0:0/96
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return true;
    }
    // NAT64 Well-Known Prefix 64:ff9b::/96 & Local-Use 64:ff9b:1::/48
    if (
      g0 === 0x0064 &&
      g1 === 0xff9b &&
      ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
    ) {
      return true;
    }
    // Teredo 2001:0000::/32 (embeds inverted client IPv4)
    if (g0 === 0x2001 && g1 === 0x0000) {
      return true;
    }
    // 6to4 2002::/16 embedding a blocked IPv4 address
    if (g0 === 0x2002) {
      const a = (g1 >> 8) & 0xff;
      const b = g1 & 0xff;
      const c = (g2 >> 8) & 0xff;
      const d = g2 & 0xff;
      if (isBlockedIpv4Octets(a, b, c, d, { allowLoopback: false })) {
        return true;
      }
    }
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) {
      return true;
    }
    // Multicast ff00::/8
    if ((g0 & 0xff00) === 0xff00) {
      return true;
    }
    // AWS EC2 internal IPv6 prefix fd00:ec2::/32 (includes IMDSv2 fd00:ec2::254 & VPC DNS fd00:ec2::253)
    if (g0 === 0xfd00 && g1 === 0x0ec2) {
      return true;
    }
    return false;
  }

  // Loopback hostnames and standard Linux /etc/hosts loopback aliases
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "localhost.localdomain" ||
    h === "ip6-localhost" ||
    h === "ip6-loopback"
  ) {
    return !allowLoopback;
  }
  // Cloud metadata hostnames (GCP, AWS, Tencent, Equinix/Packet, generic internal)
  if (
    h === "metadata" ||
    h === "metadata.goog" ||
    h.endsWith(".metadata.goog") ||
    h === "metadata.google.internal" ||
    h === "metadata.tencentyun.com" ||
    h === "metadata.platformequinix.com" ||
    h === "metadata.packet.net" ||
    h === "instance-data" ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  // IPv4 (canonical dotted-quad plus octal/hex/decimal/shorthand inet_aton forms)
  const ipv4Octets = parseFlexibleIpv4Octets(h);
  if (ipv4Octets) {
    return isBlockedIpv4Octets(ipv4Octets[0], ipv4Octets[1], ipv4Octets[2], ipv4Octets[3], { allowLoopback });
  }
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
