export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import {
  liteNoStoreJson,
  requireLiteAgentBrowserAccess,
} from "@/lib/lite-agents/browser-access";
import { disconnectLiteCodexAuth } from "@/lib/lite-agents/codex-inference";

export async function DELETE(request: Request) {
  const access = await requireLiteAgentBrowserAccess(request, {
    routeKey: "lite_agent_chatgpt_auth_disconnect",
    kind: "write",
    rateLimit: { limit: 10, windowMs: 60_000 },
  });
  if (!access.ok) return access.response;

  await disconnectLiteCodexAuth(access.userId);
  return liteNoStoreJson({ disconnected: true });
}
