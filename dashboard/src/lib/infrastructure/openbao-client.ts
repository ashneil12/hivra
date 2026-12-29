import {
  ProviderError,
  ProviderHttpClient,
  stripTrailingSlashesLinear,
} from "./provider-http-client";

export interface OpenBaoClientOptions {
  baseUrl: string;
  namespace?: string;
  allowInsecureHttp?: boolean;
  allowPrivateNetwork?: boolean;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const OPENBAO_MOUNT_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const OPENBAO_PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9._:@+-]{1,128}$/;
const OPENBAO_TRANSIT_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const OPENBAO_TRANSIT_CIPHERTEXT_PATTERN = /^vault:v[1-9][0-9]*:[A-Za-z0-9+/=]{16,4096}$/;
const TRANSIT_DEK_BYTES = 64;

function normalizeOpenBaoTransitKeyName(raw: string): string {
  const trimmed = raw.trim();
  if (!OPENBAO_TRANSIT_KEY_PATTERN.test(trimmed)) {
    throw new ProviderError({
      provider: "OpenBao",
      code: "request_failed",
      message: "Invalid OpenBao Transit key name.",
    });
  }
  return encodeURIComponent(trimmed);
}

function validateTransitCiphertext(ciphertext: string): string {
  const trimmed = String(ciphertext ?? "").trim();
  if (!OPENBAO_TRANSIT_CIPHERTEXT_PATTERN.test(trimmed)) {
    throw new ProviderError({
      provider: "OpenBao",
      code: "request_failed",
      message: "Invalid OpenBao Transit ciphertext format.",
    });
  }
  return trimmed;
}

function encodeTransitContext(context?: string): string | undefined {
  if (context === undefined) return undefined;
  const trimmed = context.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new ProviderError({
      provider: "OpenBao",
      code: "request_failed",
      message: "Invalid OpenBao Transit key derivation context.",
    });
  }
  return Buffer.from(trimmed, "utf8").toString("base64");
}

function normalizeOpenBaoMount(raw: string, fallback: string): string {
  const trimmed = stripTrailingSlashesLinear(raw.trim().replace(/^\/+/, ""));
  const value = trimmed || fallback;
  const segments = value.split("/");
  if (
    segments.some(
      (seg) => !seg || seg === "." || seg === ".." || !OPENBAO_MOUNT_SEGMENT_PATTERN.test(seg),
    )
  ) {
    throw new ProviderError({
      provider: "OpenBao",
      code: "request_failed",
      message: "Invalid OpenBao mount path.",
    });
  }
  return segments.map(encodeURIComponent).join("/");
}

function normalizeOpenBaoPathSegments(raw: string, required: boolean): string {
  const trimmed = stripTrailingSlashesLinear(raw.trim().replace(/^\/+/, ""));
  if (!trimmed) {
    if (required) {
      throw new ProviderError({
        provider: "OpenBao",
        code: "request_failed",
        message: "Secret path is required.",
      });
    }
    return "";
  }
  const segments = trimmed.split("/");
  if (
    segments.some(
      (seg) =>
        !seg ||
        seg === "." ||
        seg === ".." ||
        seg.includes("\\") ||
        !OPENBAO_PATH_SEGMENT_PATTERN.test(seg),
    )
  ) {
    throw new ProviderError({
      provider: "OpenBao",
      code: "request_failed",
      message: "Invalid OpenBao secret path.",
    });
  }
  return segments.map(encodeURIComponent).join("/");
}

export function normalizeOpenBaoUrl(raw: string): string {
  const trimmed = stripTrailingSlashesLinear(raw.trim());
  if (trimmed.endsWith("/v1")) {
    return stripTrailingSlashesLinear(trimmed.slice(0, -3));
  }
  return trimmed;
}

export class OpenBaoClient {
  private readonly http: ProviderHttpClient;

  constructor(options: OpenBaoClientOptions) {
    const baseUrl = normalizeOpenBaoUrl(options.baseUrl);
    const headers: Record<string, string> = {};
    if (options.namespace?.trim()) headers["X-Vault-Namespace"] = options.namespace.trim();
    this.http = new ProviderHttpClient({
      provider: "OpenBao",
      baseUrl: `${baseUrl}/v1`,
      headers,
      allowInsecureHttp: options.allowInsecureHttp,
      allowPrivateNetwork: options.allowPrivateNetwork,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
    });
  }

  async health(): Promise<{ initialized: boolean; sealed: boolean; version: string | null }> {
    const res = await this.http.request<{
      initialized?: boolean;
      sealed?: boolean;
      version?: string;
    }>("GET", "/sys/health?standbyok=true&perfstandbyok=true&sealedcode=200&uninitcode=200");
    return {
      initialized: Boolean(res.initialized),
      sealed: Boolean(res.sealed),
      version: typeof res.version === "string" ? res.version : null,
    };
  }

  async loginAppRole(
    roleId: string,
    secretId: string,
    mountPath = "approle",
  ): Promise<{ clientToken: string; policies: string[]; leaseDurationSeconds: number }> {
    const cleanMount = normalizeOpenBaoMount(mountPath, "approle");
    try {
      const res = await this.http.request<{
        auth?: {
          client_token?: string;
          policies?: string[];
          lease_duration?: number;
        };
      }>("POST", `/auth/${cleanMount}/login`, {
        role_id: roleId.trim(),
        secret_id: secretId.trim(),
      });
      const token = res.auth?.client_token;
      if (!token) {
        throw new ProviderError({
          provider: "OpenBao",
          code: "invalid_response",
          message: "OpenBao AppRole login did not return a client token.",
        });
      }
      return {
        clientToken: token,
        policies: Array.isArray(res.auth?.policies) ? res.auth.policies : [],
        leaseDurationSeconds: typeof res.auth?.lease_duration === "number" ? res.auth.lease_duration : 0,
      };
    } catch (error) {
      if (error instanceof ProviderError && (error.status === 403 || error.status === 404)) {
        throw new ProviderError({
          provider: "OpenBao",
          code: "not_found",
          status: error.status,
          message: `OpenBao has no AppRole mount at auth/${cleanMount}. Enable AppRole or check your auth mount path.`,
        });
      }
      if (error instanceof ProviderError && error.status === 400) {
        throw new ProviderError({
          provider: "OpenBao",
          code: "unauthorized",
          status: 400,
          message: "OpenBao rejected the AppRole role_id or secret_id.",
        });
      }
      throw error;
    }
  }

  async readKvV2Secret(
    kvMount: string,
    secretPath: string,
    vaultToken: string,
  ): Promise<Record<string, string>> {
    const cleanMount = normalizeOpenBaoMount(kvMount, "secret");
    const encodedPath = normalizeOpenBaoPathSegments(secretPath, true);
    const res = await this.http.request<{
      data?: { data?: Record<string, unknown> };
    }>("GET", `/${cleanMount}/data/${encodedPath}`, undefined, {
      "X-Vault-Token": vaultToken,
    });
    const rawData = res.data?.data ?? {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawData)) {
      if (v === null || v === undefined) continue;
      out[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
    }
    return out;
  }

  async listKvV2Keys(kvMount: string, prefix: string, vaultToken: string): Promise<string[]> {
    const cleanMount = normalizeOpenBaoMount(kvMount, "secret");
    const encodedPrefix = normalizeOpenBaoPathSegments(prefix, false);
    const suffix = encodedPrefix ? `/${encodedPrefix}` : "";
    const res = await this.http.request<{ data?: { keys?: string[] } }>(
      "GET",
      `/${cleanMount}/metadata${suffix}?list=true`,
      undefined,
      { "X-Vault-Token": vaultToken },
    );
    return Array.isArray(res.data?.keys) ? res.data.keys : [];
  }

  /**
   * Ensures a per-tenant non-exportable Transit KEK exists (`aes256-gcm96`).
   */
  async ensureTransitKey(
    transitMount: string,
    keyName: string,
    vaultToken: string,
    options: { derived?: boolean; type?: "aes256-gcm96" | "chacha20-poly1305" } = {},
  ): Promise<{ mount: string; keyName: string; keyRef: string }> {
    const cleanMount = normalizeOpenBaoMount(transitMount, "transit");
    const encodedKey = normalizeOpenBaoTransitKeyName(keyName);
    await this.http.request(
      "POST",
      `/${cleanMount}/keys/${encodedKey}`,
      {
        type: options.type ?? "aes256-gcm96",
        derived: options.derived === true,
        exportable: false,
        allow_plaintext_backup: false,
      },
      { "X-Vault-Token": vaultToken },
    );
    return {
      mount: cleanMount,
      keyName: keyName.trim(),
      keyRef: `${cleanMount}/keys/${keyName.trim()}`,
    };
  }

  /**
   * Wraps a 512-bit (64-byte) LUKS2 DEK using OpenBao Transit.
   * Plaintext DEKs are strictly validated and never embedded in error messages.
   */
  async wrapDek(
    transitMount: string,
    keyName: string,
    dek: Buffer,
    vaultToken: string,
    options: { context?: string } = {},
  ): Promise<{ ciphertext: string; keyVersion: number | null }> {
    if (!Buffer.isBuffer(dek) || dek.length !== TRANSIT_DEK_BYTES) {
      throw new ProviderError({
        provider: "OpenBao",
        code: "request_failed",
        message: `LUKS2 DEK must be exactly ${TRANSIT_DEK_BYTES} bytes.`,
      });
    }
    const cleanMount = normalizeOpenBaoMount(transitMount, "transit");
    const encodedKey = normalizeOpenBaoTransitKeyName(keyName);
    const encodedContext = encodeTransitContext(options.context);
    const body: Record<string, unknown> = {
      plaintext: dek.toString("base64"),
      ...(encodedContext ? { context: encodedContext } : {}),
    };
    const res = await this.http.request<{
      data?: { ciphertext?: string; key_version?: number };
    }>("POST", `/${cleanMount}/encrypt/${encodedKey}`, body, {
      "X-Vault-Token": vaultToken,
    });
    const ciphertext = res.data?.ciphertext;
    if (typeof ciphertext !== "string" || !OPENBAO_TRANSIT_CIPHERTEXT_PATTERN.test(ciphertext)) {
      throw new ProviderError({
        provider: "OpenBao",
        code: "invalid_response",
        message: "OpenBao Transit encrypt did not return a valid vault ciphertext.",
      });
    }
    return {
      ciphertext,
      keyVersion: typeof res.data?.key_version === "number" ? res.data.key_version : null,
    };
  }

  /**
   * Unwraps a Transit-wrapped 512-bit (64-byte) LUKS2 DEK.
   * Callers MUST zeroize the returned Buffer immediately after sealing/unlock.
   */
  async unwrapDek(
    transitMount: string,
    keyName: string,
    ciphertext: string,
    vaultToken: string,
    options: { context?: string } = {},
  ): Promise<Buffer> {
    const cleanMount = normalizeOpenBaoMount(transitMount, "transit");
    const encodedKey = normalizeOpenBaoTransitKeyName(keyName);
    const validCiphertext = validateTransitCiphertext(ciphertext);
    const encodedContext = encodeTransitContext(options.context);
    const body: Record<string, unknown> = {
      ciphertext: validCiphertext,
      ...(encodedContext ? { context: encodedContext } : {}),
    };
    const res = await this.http.request<{
      data?: { plaintext?: string };
    }>("POST", `/${cleanMount}/decrypt/${encodedKey}`, body, {
      "X-Vault-Token": vaultToken,
    });
    const encodedPlaintext = res.data?.plaintext;
    if (typeof encodedPlaintext !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(encodedPlaintext)) {
      throw new ProviderError({
        provider: "OpenBao",
        code: "invalid_response",
        message: "OpenBao Transit decrypt did not return valid 512-bit plaintext key material.",
      });
    }
    const dek = Buffer.from(encodedPlaintext, "base64");
    if (dek.length !== TRANSIT_DEK_BYTES) {
      dek.fill(0);
      throw new ProviderError({
        provider: "OpenBao",
        code: "invalid_response",
        message: `Unwrapped LUKS2 DEK has unexpected length (expected ${TRANSIT_DEK_BYTES} bytes).`,
      });
    }
    return dek;
  }

  /**
   * Re-wraps an existing Transit ciphertext under the latest KEK version without
   * exposing plaintext DEK material to the control plane.
   */
  async rewrapDek(
    transitMount: string,
    keyName: string,
    ciphertext: string,
    vaultToken: string,
    options: { context?: string } = {},
  ): Promise<{ ciphertext: string; keyVersion: number | null }> {
    const cleanMount = normalizeOpenBaoMount(transitMount, "transit");
    const encodedKey = normalizeOpenBaoTransitKeyName(keyName);
    const validCiphertext = validateTransitCiphertext(ciphertext);
    const encodedContext = encodeTransitContext(options.context);
    const body: Record<string, unknown> = {
      ciphertext: validCiphertext,
      ...(encodedContext ? { context: encodedContext } : {}),
    };
    const res = await this.http.request<{
      data?: { ciphertext?: string; key_version?: number };
    }>("POST", `/${cleanMount}/rewrap/${encodedKey}`, body, {
      "X-Vault-Token": vaultToken,
    });
    const rewrapped = res.data?.ciphertext;
    if (typeof rewrapped !== "string" || !OPENBAO_TRANSIT_CIPHERTEXT_PATTERN.test(rewrapped)) {
      throw new ProviderError({
        provider: "OpenBao",
        code: "invalid_response",
        message: "OpenBao Transit rewrap did not return a valid vault ciphertext.",
      });
    }
    return {
      ciphertext: rewrapped,
      keyVersion: typeof res.data?.key_version === "number" ? res.data.key_version : null,
    };
  }

  /**
   * Rotates a per-tenant Transit KEK to a new key version.
   */
  async rotateTransitKey(
    transitMount: string,
    keyName: string,
    vaultToken: string,
  ): Promise<void> {
    const cleanMount = normalizeOpenBaoMount(transitMount, "transit");
    const encodedKey = normalizeOpenBaoTransitKeyName(keyName);
    await this.http.request(
      "POST",
      `/${cleanMount}/keys/${encodedKey}/rotate`,
      {},
      { "X-Vault-Token": vaultToken },
    );
  }
}
