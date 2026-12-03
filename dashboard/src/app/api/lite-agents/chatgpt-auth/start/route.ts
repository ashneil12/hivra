export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import {
  liteNoStoreJson,
  requireLiteAgentBrowserAccess,
} from "@/lib/lite-agents/browser-access";
import { startLiteCodexDeviceAuth } from "@/lib/lite-agents/codex-inference";

export async function POST(request: Request) {
  const access = await requireLiteAgentBrowserAccess(request, {
    routeKey: "lite_agent_chatgpt_auth_start",
    kind: "write",
    rateLimit: { limit: 6, windowMs: 60_000 },
  });
  if (!access.ok) return access.response;

  const result = await startLiteCodexDeviceAuth(access.userId);
  if (!result.ok) {
    return liteNoStoreJson({ error: result.error }, result.status);
  }
  return liteNoStoreJson({
    verificationUrl: result.verificationUrl,
    userCode: result.userCode,
    stateToken: result.stateToken,
    intervalSeconds: result.intervalSeconds,
    expiresInSeconds: result.expiresInSeconds,
  });
}
