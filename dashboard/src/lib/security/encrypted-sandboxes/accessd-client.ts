import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { canonicalJson } from "./audit-chain";
import type { BreakGlassTokenEnvironment } from "./break-glass";

const REVOKE_SIGN_DOMAIN = "hivra-break-glass-revoke-v1\0";
const DEFAULT_REVOCATION_TIMEOUT_MS = 5_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface SignedAccessdRevocationPayload {
  grantId: string;
  jti: string;
  revokedAt: string;
  signature: string;
}

export interface AccessdRevocationDeliveryResult {
  delivered: boolean;
  sessionsTerminated: number;
  deliveryStatus: "delivered" | "instance_offline_enforced_on_wake" | "delivery_failed";
  reason?: string;
}

export type AccessdRevocationTransport = (params: {
  instanceId: string;
  payload: SignedAccessdRevocationPayload;
}) => Promise<AccessdRevocationDeliveryResult>;

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return raw.slice(0, end);
}

export function resolveBreakGlassTokenEnvironment(
  env: Record<string, string | undefined> = process.env,
): BreakGlassTokenEnvironment {
  if (env.HIVRA_BREAK_GLASS_ENV === "canary" || env.HIVRA_CANARY === "1") {
    return "canary";
  }
  const appUrl = (env.NEXT_PUBLIC_APP_URL ?? "").trim().toLowerCase();
  if (appUrl.includes("canary.")) {
    return "canary";
  }
  return "live";
}

export function resolveControlPlaneBreakGlassPrivateKeyPem(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const inline = (env.HIVRA_BREAK_GLASS_CP_PRIVATE_KEY_PEM ?? "").trim();
  if (inline) {
    return inline.replace(/\\n/g, "\n");
  }
  const b64 = (env.HIVRA_BREAK_GLASS_CP_PRIVATE_KEY_B64 ?? "").trim();
  if (b64) {
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf8").trim();
      return decoded || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function signAccessdRevocationPayload(params: {
  instanceId: string;
  grantId: string;
  jti: string;
  revokedAt: string;
  privateKeyPem: string;
}): SignedAccessdRevocationPayload {
  const key = createPrivateKey(params.privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Control-plane revocation signing key must be Ed25519.");
  }
  const message = Buffer.from(
    `${REVOKE_SIGN_DOMAIN}${canonicalJson({
      grantId: params.grantId,
      instanceId: params.instanceId,
      jti: params.jti,
      revokedAt: params.revokedAt,
    })}`,
    "utf8",
  );
  const signature = cryptoSign(null, message, key).toString("base64url");
  return {
    grantId: params.grantId,
    jti: params.jti,
    revokedAt: params.revokedAt,
    signature,
  };
}

function isLoopbackOrInternalHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1") {
    return true;
  }
  if (
    normalized.endsWith(".internal") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".lan")
  ) {
    return true;
  }
  // Single-label container/service DNS names (e.g., Docker Compose / OpenShip internal service names)
  if (/^[a-z0-9][a-z0-9-]*$/i.test(normalized)) {
    return true;
  }
  const ipv4 = normalized.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function resolveConfiguredAccessdBaseUrl(
  env: Record<string, string | undefined> = process.env,
): URL | null {
  const raw = (env.HIVRA_ACCESSD_GATEWAY_URL ?? "").trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return null;
    }
    if (parsed.protocol === "http:" && !isLoopbackOrInternalHost(parsed.hostname)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Pushes a signed revocation notice to `hivra-accessd` (`POST /v1/revocations`).
 * Uses an injectable transport when provided (tests / host tunnel adapter), or
 * the operator-configured `HIVRA_ACCESSD_GATEWAY_URL` (strictly validated).
 * When no live transport is configured or the guest is offline/sleeping, returns
 * `instance_offline_enforced_on_wake` while the DB revocation remains authoritative.
 */
export async function pushAccessdRevocation(params: {
  instanceId: string;
  grantId: string;
  jti: string;
  revokedAt: string;
  controlPlanePrivateKeyPem?: string | null;
  transport?: AccessdRevocationTransport;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<AccessdRevocationDeliveryResult> {
  const env = params.env ?? process.env;
  const privateKeyPem =
    params.controlPlanePrivateKeyPem ?? resolveControlPlaneBreakGlassPrivateKeyPem(env);
  if (!privateKeyPem) {
    return {
      delivered: false,
      sessionsTerminated: 0,
      deliveryStatus: "instance_offline_enforced_on_wake",
      reason: "revocation_signer_not_configured",
    };
  }

  const payload = signAccessdRevocationPayload({
    instanceId: params.instanceId,
    grantId: params.grantId,
    jti: params.jti,
    revokedAt: params.revokedAt,
    privateKeyPem,
  });

  if (params.transport) {
    try {
      return await params.transport({ instanceId: params.instanceId, payload });
    } catch {
      return {
        delivered: false,
        sessionsTerminated: 0,
        deliveryStatus: "delivery_failed",
        reason: "accessd_transport_error",
      };
    }
  }

  const baseUrl = resolveConfiguredAccessdBaseUrl(env);
  if (!baseUrl) {
    return {
      delivered: false,
      sessionsTerminated: 0,
      deliveryStatus: "instance_offline_enforced_on_wake",
      reason: "accessd_gateway_unconfigured",
    };
  }

  if (!UUID_PATTERN.test(params.instanceId)) {
    return {
      delivered: false,
      sessionsTerminated: 0,
      deliveryStatus: "delivery_failed",
      reason: "invalid_instance_id",
    };
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const basePathPrefix = stripTrailingSlashes(baseUrl.pathname);
  const targetUrl = new URL(
    `${basePathPrefix}/instances/${encodeURIComponent(params.instanceId)}/v1/revocations`,
    `${stripTrailingSlashes(baseUrl.origin)}/`,
  ).toString();
  try {
    const res = await fetchImpl(targetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_REVOCATION_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        delivered: false,
        sessionsTerminated: 0,
        deliveryStatus: res.status === 502 || res.status === 503 || res.status === 504
          ? "instance_offline_enforced_on_wake"
          : "delivery_failed",
        reason: `accessd_http_${res.status}`,
      };
    }
    const body = (await res.json().catch(() => ({}))) as { killedPids?: unknown; sessionsTerminated?: unknown };
    const terminated =
      typeof body.sessionsTerminated === "number" && Number.isInteger(body.sessionsTerminated) && body.sessionsTerminated >= 0
        ? body.sessionsTerminated
        : typeof body.killedPids === "number" && Number.isInteger(body.killedPids) && body.killedPids >= 0
          ? body.killedPids
          : 0;
    return {
      delivered: true,
      sessionsTerminated: terminated,
      deliveryStatus: "delivered",
    };
  } catch {
    return {
      delivered: false,
      sessionsTerminated: 0,
      deliveryStatus: "instance_offline_enforced_on_wake",
      reason: "accessd_unreachable",
    };
  }
}
