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
    const cleanMount = stripTrailingSlashesLinear(mountPath.trim().replace(/^\/+/, "")) || "approle";
    try {
      const res = await this.http.request<{
        auth?: {
          client_token?: string;
          policies?: string[];
          lease_duration?: number;
        };
      }>("POST", `/auth/${encodeURIComponent(cleanMount)}/login`, {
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
    const cleanMount = stripTrailingSlashesLinear(kvMount.trim().replace(/^\/+/, "")) || "secret";
    const cleanPath = stripTrailingSlashesLinear(secretPath.trim().replace(/^\/+/, ""));
    if (!cleanPath) {
      throw new ProviderError({
        provider: "OpenBao",
        code: "request_failed",
        message: "Secret path is required.",
      });
    }
    const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.http.request<{
      data?: { data?: Record<string, unknown> };
    }>("GET", `/${encodeURIComponent(cleanMount)}/data/${encodedPath}`, undefined, {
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
    const cleanMount = stripTrailingSlashesLinear(kvMount.trim().replace(/^\/+/, "")) || "secret";
    const cleanPrefix = stripTrailingSlashesLinear(prefix.trim().replace(/^\/+/, ""));
    const suffix = cleanPrefix ? `/${cleanPrefix.split("/").map(encodeURIComponent).join("/")}` : "";
    const res = await this.http.request<{ data?: { keys?: string[] } }>(
      "GET",
      `/${encodeURIComponent(cleanMount)}/metadata${suffix}?list=true`,
      undefined,
      { "X-Vault-Token": vaultToken },
    );
    return Array.isArray(res.data?.keys) ? res.data.keys : [];
  }
}
