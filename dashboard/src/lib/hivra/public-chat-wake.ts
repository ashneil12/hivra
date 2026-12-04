import "server-only";

import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { validateHivraChatOrigin } from "./agent-host-result";
import { HIVRA_BACKGROUND_HEADERS } from "./background-read";

const MANAGED_TUNNEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:hermesos|hivra)\.cloud$/i;
const GATEWAY_TOKEN = /^[a-f0-9]{64}$/;
const CANARY_ORIGIN = "https://canary.hermesos.cloud";
const POLL_MS = 500;
const ATTEMPT_MS = 2000;
const MAX_BODY_BYTES = 2048;
const TRANSIENT_STATUS = new Set([502, 503, 504, 530]);

export async function waitForPublicChatGateway(agent: {
  chat_url?: unknown;
  cf_hostname?: unknown;
  api_token?: unknown;
}, deadline: number, caller: AbortSignal, options: { pollMs?: number } = {}): Promise<boolean> {
  const pollMs = Math.max(10, options.pollMs ?? POLL_MS);
  const { cf_hostname: hostname, api_token: token } = agent;
  if (typeof hostname !== "string" || !MANAGED_TUNNEL.test(hostname) ||
      typeof token !== "string" || !GATEWAY_TOKEN.test(token)) return false;
  const origin = validateHivraChatOrigin(agent.chat_url, hostname);
  if (!origin) return false;

  while (!caller.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const signal = AbortSignal.any([caller, AbortSignal.timeout(Math.min(remaining, ATTEMPT_MS))]);
    try {
      const res = await ssrfSafeFetch(`${origin}/api/login/status`, {
        method: "GET", cache: "no-store", redirect: "manual", signal,
        headers: { ...HIVRA_BACKGROUND_HEADERS, Authorization: `Bearer ${token}`, Origin: CANARY_ORIGIN },
      });
      const cors = res.headers.get("access-control-allow-origin");
      if (res.status === 200 && (cors === "*" || cors === CANARY_ORIGIN) &&
          /^application\/json(?:\s*;|$)/i.test(res.headers.get("content-type") ?? "") && res.body) {
        const reader = res.body.getReader();
        try {
          const decoder = new TextDecoder();
          let value = "";
          let size = 0;
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > MAX_BODY_BYTES || signal.aborted) return false;
            value += decoder.decode(chunk.value, { stream: true });
          }
          let payload;
          try { payload = JSON.parse(value + decoder.decode()); }
          catch { return false; }
          return !signal.aborted && Date.now() < deadline && typeof payload?.loggedIn === "boolean";
        } finally {
          void reader.cancel().catch(() => undefined);
        }
      }
      void res.body?.cancel().catch(() => undefined);
      if (!TRANSIENT_STATUS.has(res.status)) return false;
    } catch {
      if (caller.aborted) return false;
    }
    if (caller.aborted || Date.now() + pollMs >= deadline) return false;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        caller.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, pollMs);
      caller.addEventListener("abort", done, { once: true });
    });
  }
  return false;
}
