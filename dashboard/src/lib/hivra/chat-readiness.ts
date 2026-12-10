export type ChatReadiness = "provider_configured" | "native_connected" | "sign_in_required" | "upgrade_required" | "unavailable";

const WAKE_RECOVERY_DELAY_MS = 1000;

async function readReadiness(url: string, options: RequestInit, recover: boolean) {
  const { signal } = options;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return null;
    try {
      const response = await fetch(url, options);
      if (!recover || attempt !== 0 || ![502, 503, 504].includes(response.status)) return response;
      await response.body?.cancel?.().catch(() => {});
    } catch (error) {
      if (!recover || attempt !== 0 || !(error instanceof TypeError)) throw error;
    }
    if (signal?.aborted) return null;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, WAKE_RECOVERY_DELAY_MS);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

/** The runtime's own sign-in state. Never rejects: any failure is unavailable. */
async function inspectNativeLogin(base: string, options: RequestInit, recover: boolean): Promise<ChatReadiness> {
  try {
    const response = await readReadiness(`${base}/api/login/status`, options, recover);
    if (!response?.ok) {
      await response?.body?.cancel?.().catch(() => {});
      return "unavailable";
    }
    const state = await response.json();
    if (options.signal?.aborted) return "unavailable";
    return state?.loggedIn === true ? "native_connected" : state?.loggedIn === false ? "sign_in_required" : "unavailable";
  } catch { return "unavailable"; }
}

/** Inspect the running computer, not the saved control-plane summary. A
 * configured provider allows a first message; it is not proof of inference. */
export async function inspectChatReadiness(boxUrl: string, kind: string, token?: string | null, wakeSignal?: AbortSignal): Promise<ChatReadiness> {
  const base = boxUrl.replace(/\/$/, "");
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (wakeSignal?.aborted) return "unavailable";
  wakeSignal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 10000);
  try {
    const options = { cache: "no-store" as const, headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      redirect: "error" as const, signal: controller.signal };
    const recover = Boolean(wakeSignal && token);
    if (kind !== "codex") return await inspectNativeLogin(base, options, recover);
    // Codex asks both questions at once, so opening the page waits for one
    // round trip to the computer instead of two. The sign-in answer counts
    // only when no alternative provider is configured.
    const provider = readReadiness(`${base}/api/llm`, options, recover);
    const nativeLogin = inspectNativeLogin(base, options, recover);
    const response = await provider;
    if (!response || options.signal.aborted) { await response?.body?.cancel?.().catch(() => {}); return "unavailable"; }
    // A reachable guest that returns 404 here predates the live provider
    // capability entirely. That is a deterministic upgrade boundary, not an
    // unknown connection failure. Authentication and transient server
    // failures remain unavailable so they are never misrepresented as an
    // outdated runtime.
    if (response.status === 404) { await response.body?.cancel?.().catch(() => {}); return "upgrade_required"; }
    if (!response.ok) { await response.body?.cancel?.().catch(() => {}); return "unavailable"; }
    const state = await response.json();
    if (options.signal.aborted) return "unavailable";
    if (!state || state.agentKind !== "codex") return "unavailable";
    // Earlier guests can store the key but still spawn Codex with the removed
    // Chat Completions protocol. Presence alone is not a usable connection.
    if (state.provider === "venice") return state.providerChatProtocol === "responses-v1" ? "provider_configured" : "upgrade_required";
    if (state.provider !== null) return "unavailable";
    return await nativeLogin;
  } catch { return "unavailable"; }
  finally {
    wakeSignal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    abort();
  }
}
