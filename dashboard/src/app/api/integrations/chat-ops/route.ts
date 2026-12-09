import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { listLanHostNodes } from "@/lib/infrastructure/lan-hosts";
import { executeChatOpsCommand, type ChatPlatform } from "@/lib/integrations/chat-ops";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import {
  isLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=integrations.chat_ops */

const VALID_PLATFORMS = new Set<ChatPlatform>(["slack", "discord", "telegram"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveUserId(request: NextRequest): Promise<string | null> {
  if (isLocalAuthMode()) {
    const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({
      token: cookieToken,
      secret: requireLocalJwtSecret(),
    });
    return claims?.sub ?? null;
  }
  const session = await auth();
  return session.userId ?? null;
}

export async function POST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const raw = await readBoundedText(request, 16_384);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  let body: { platform?: unknown; text?: unknown };
  try {
    const parsed = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const platformRaw = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "slack";
  const platform: ChatPlatform = VALID_PLATFORMS.has(platformRaw as ChatPlatform)
    ? (platformRaw as ChatPlatform)
    : "slack";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return NextResponse.json({ error: "text is required." }, { status: 400 });

  const result = await executeChatOpsCommand(text, {
    platform,
    linkedUserId: userId,
    canManageHosts: true,
    onStatus: async () => {
      const hosts = await listLanHostNodes(userId).catch(() => []);
      const online = hosts.filter((h) => h.status === "online").length;
      return `Fleet status: ${online}/${hosts.length} host(s) online.`;
    },
    onHost: async (target) => {
      const hosts = await listLanHostNodes(userId).catch(() => []);
      const found = hosts.find(
        (h) => h.name.toLowerCase() === target.toLowerCase() || h.id.toLowerCase() === target.toLowerCase(),
      );
      if (!found) return `Host not found: ${target}`;
      return `${found.name}: ${found.status} (${found.platform})`;
    },
    onApprove: async (approvalId) => {
      if (!supabaseAdmin || !UUID_PATTERN.test(approvalId)) return "Invalid approval ID.";
      const { data, error } = await supabaseAdmin
        .from("host_command_approvals")
        .update({ state: "approved", decided_by: userId, decided_at: new Date().toISOString() })
        .eq("id", approvalId)
        .eq("user_id", userId)
        .eq("state", "held")
        .neq("risk_level", "critical")
        .select("id")
        .maybeSingle();
      if (error) return "Failed to update approval due to a database error. Try again.";
      return data
        ? `Approved command ${approvalId}.`
        : "Approval not found, already decided, or requires web Console Unlock (critical risk).";
    },
    onDeny: async (approvalId) => {
      if (!supabaseAdmin || !UUID_PATTERN.test(approvalId)) return "Invalid approval ID.";
      const { data, error } = await supabaseAdmin
        .from("host_command_approvals")
        .update({ state: "denied", decided_by: userId, decided_at: new Date().toISOString() })
        .eq("id", approvalId)
        .eq("user_id", userId)
        .eq("state", "held")
        .select("id")
        .maybeSingle();
      if (error) return "Failed to update approval due to a database error. Try again.";
      return data ? `Denied command ${approvalId}.` : "Approval not found or already decided.";
    },
    onMute: async (target, duration) => `Muted alerts for ${target} (${duration}).`,
    onLink: async () => "Your Hivra account is already linked in this session.",
  });

  logger.info("integrations.chat_ops", { source: "integrations/chat-ops", userId, platform, ok: result.ok });
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
}
