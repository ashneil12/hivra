import { scryptSync } from "node:crypto";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

export type ProviderErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "unavailable"
  | "invalid_response"
  | "request_failed";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number | null;
  readonly provider: string;
  readonly retryable: boolean;

  constructor(params: {
    provider: string;
    code: ProviderErrorCode;
    message: string;
    status?: number | null;
    retryable?: boolean;
  }) {
    super(params.message);
    this.name = "ProviderError";
    this.provider = params.provider;
    this.code = params.code;
    this.status = params.status ?? null;
    this.retryable = params.retryable ?? false;
  }
}

export function stripTrailingSlashesLinear(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return raw.slice(0, end);
}

export function fingerprintProviderCredential(provider: string, secret: string): string {
  return scryptSync(secret.trim(), `${provider.trim().toLowerCase()}:v1`, 32).toString("hex");
}

export interface ProviderHttpClientOptions {
  provider: string;
  baseUrl: string;
  headers: Record<string, string>;
  allowInsecureHttp?: boolean;
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 3;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ProviderHttpClient {
  private readonly provider: string;
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options: ProviderHttpClientOptions) {
    const parsed = new URL(options.baseUrl);
    const protocolAllowed =
      parsed.protocol === "https:" || (options.allowInsecureHttp === true && parsed.protocol === "http:");
    if (!protocolAllowed) {
      throw new ProviderError({
        provider: options.provider,
        code: "request_failed",
        message: `Unsupported protocol for ${options.provider}: ${parsed.protocol}`,
      });
    }
    if (options.allowPrivateNetwork !== true) {
      const safety = checkOutboundUrlSafety(parsed.origin, { allowPrivateNetwork: false });
      if (!safety.ok) {
        throw new ProviderError({
          provider: options.provider,
          code: "request_failed",
          message: `Refused private or reserved address for ${options.provider}.`,
        });
      }
    }
    this.provider = options.provider;
    this.baseUrl = stripTrailingSlashesLinear(`${parsed.origin}${parsed.pathname}`);
    this.headers = { ...options.headers };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.fetchImpl =
      options.fetchImpl ??
      (options.allowPrivateNetwork === true
        ? globalThis.fetch
        : ((input, init) =>
            ssrfSafeFetch(typeof input === "string" ? input : input.toString(), init)));
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
  }

  async request<T = unknown>(
    method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;
    const isIdempotent = method === "GET" || method === "HEAD";

    let lastError: ProviderError | null = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method,
          redirect: "error",
          headers: {
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...this.headers,
            ...(extraHeaders ?? {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        if (res.ok) {
          let text: string;
          try {
            text = await res.text();
          } finally {
            clearTimeout(timer);
          }
          if (!text.trim()) return {} as T;
          try {
            return JSON.parse(text) as T;
          } catch {
            throw new ProviderError({
              provider: this.provider,
              code: "invalid_response",
              status: res.status,
              message: `${this.provider} returned invalid JSON.`,
            });
          }
        }

        clearTimeout(timer);
        await res.body?.cancel().catch(() => {});
        const err = this.mapHttpError(res.status);
        if (isIdempotent && err.retryable && attempt < this.maxAttempts) {
          lastError = err;
          await this.sleepImpl(Math.min(8000, 250 * 2 ** (attempt - 1)));
          continue;
        }
        throw err;
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof ProviderError) {
          throw error;
        }
        const netErr = new ProviderError({
          provider: this.provider,
          code: "unavailable",
          message: `Could not reach ${this.provider}. Check the endpoint and try again.`,
          retryable: isIdempotent,
        });
        if (isIdempotent && attempt < this.maxAttempts) {
          lastError = netErr;
          await this.sleepImpl(Math.min(8000, 250 * 2 ** (attempt - 1)));
          continue;
        }
        throw netErr;
      }
    }

    throw (
      lastError ??
      new ProviderError({
        provider: this.provider,
        code: "unavailable",
        message: `${this.provider} request failed.`,
      })
    );
  }

  private mapHttpError(status: number): ProviderError {
    if (status === 401) {
      return new ProviderError({
        provider: this.provider,
        code: "unauthorized",
        status,
        message: `${this.provider} rejected the credentials. Verify the API token and try again.`,
      });
    }
    if (status === 403) {
      return new ProviderError({
        provider: this.provider,
        code: "forbidden",
        status,
        message: `${this.provider} denied permission for this action. Check token scopes/privileges.`,
      });
    }
    if (status === 404) {
      return new ProviderError({
        provider: this.provider,
        code: "not_found",
        status,
        message: `The requested resource was not found on ${this.provider}.`,
      });
    }
    if (status === 429) {
      return new ProviderError({
        provider: this.provider,
        code: "rate_limited",
        status,
        retryable: true,
        message: `${this.provider} rate-limited the request. Try again shortly.`,
      });
    }
    if (status >= 500) {
      return new ProviderError({
        provider: this.provider,
        code: "unavailable",
        status,
        retryable: true,
        message: `${this.provider} returned server error HTTP ${status}.`,
      });
    }
    return new ProviderError({
      provider: this.provider,
      code: "request_failed",
      status,
      message: `${this.provider} rejected the request (HTTP ${status}).`,
    });
  }
}
