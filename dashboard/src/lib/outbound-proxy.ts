export interface ResolvedEnvProxyConfig {
  httpProxy: string | undefined;
  httpsProxy: string | undefined;
  cacheKey: string;
}

/**
 * Resolves Node/undici env proxy configuration using the exact precedence of
 * `undici`'s `EnvHttpProxyAgent` (lowercase `http_proxy`/`https_proxy` win
 * over uppercase via `??`, so an explicit empty string masks the uppercase var).
 * Returns `null` unless `NODE_USE_ENV_PROXY === "1"` and at least one proxy URI
 * is non-empty.
 */
export function resolveEnvProxyConfig(
  env: Record<string, string | undefined> = process.env,
): ResolvedEnvProxyConfig | null {
  if (env.NODE_USE_ENV_PROXY !== "1") return null;
  const rawHttp = env.http_proxy ?? env.HTTP_PROXY;
  const rawHttps = env.https_proxy ?? env.HTTPS_PROXY;
  const httpProxy = rawHttp && rawHttp.trim().length > 0 ? rawHttp.trim() : undefined;
  const httpsProxy = rawHttps && rawHttps.trim().length > 0 ? rawHttps.trim() : undefined;
  if (!httpProxy && !httpsProxy) return null;
  return {
    httpProxy,
    httpsProxy,
    cacheKey: `${httpProxy ?? ""}\0${httpsProxy ?? ""}`,
  };
}
