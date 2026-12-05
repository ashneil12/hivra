import { runWithAuditContext } from "@/lib/security/audit-context";

export type ChatPlatform = "slack" | "discord" | "telegram";

export type ParsedChatOpsCommand =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "host"; target: string }
  | { kind: "approve"; approvalId: string }
  | { kind: "deny"; approvalId: string }
  | { kind: "mute"; target: string; duration: string }
  | { kind: "link"; code: string }
  | { kind: "unknown"; raw: string };

const ALLOWED_MUTE_DURATIONS = new Set(["30m", "1h", "2h", "4h", "8h", "24h"]);

export function parseChatOpsCommand(rawText: string): ParsedChatOpsCommand {
  const parts = String(rawText || "").trim().split(/\s+/).filter(Boolean);
  const head = (parts[0] ?? "").toLowerCase();
  switch (head) {
    case "/help":
    case "help":
      return { kind: "help" };
    case "/status":
      return { kind: "status" };
    case "/host":
      return parts[1] ? { kind: "host", target: parts[1] } : { kind: "unknown", raw: rawText };
    case "/approve":
      return parts[1] ? { kind: "approve", approvalId: parts[1] } : { kind: "unknown", raw: rawText };
    case "/deny":
      return parts[1] ? { kind: "deny", approvalId: parts[1] } : { kind: "unknown", raw: rawText };
    case "/mute":
      if (parts[1] && parts[2] && ALLOWED_MUTE_DURATIONS.has(parts[2].toLowerCase())) {
        return { kind: "mute", target: parts[1], duration: parts[2].toLowerCase() };
      }
      return { kind: "unknown", raw: rawText };
    case "/link":
      return parts[1] ? { kind: "link", code: parts[1] } : { kind: "unknown", raw: rawText };
    default:
      return { kind: "unknown", raw: rawText };
  }
}

export interface ChatOpsExecutionContext {
  platform: ChatPlatform;
  linkedUserId: string | null;
  canManageHosts: boolean;
  onStatus: () => Promise<string>;
  onHost: (target: string) => Promise<string>;
  onApprove: (approvalId: string) => Promise<string>;
  onDeny: (approvalId: string) => Promise<string>;
  onMute: (target: string, duration: string) => Promise<string>;
  onLink: (code: string) => Promise<string>;
}

export async function executeChatOpsCommand(
  rawText: string,
  ctx: ChatOpsExecutionContext,
): Promise<{ ok: boolean; reply: string }> {
  const cmd = parseChatOpsCommand(rawText);
  if (cmd.kind === "help") {
    return {
      ok: true,
      reply: [
        "Hivra Chat Commands:",
        "/status — summary of hosts, computers, and pending approvals",
        "/host <name> — status and posture of one host",
        "/approve <id> | /deny <id> — decide a held high-risk command",
        "/mute <target> <30m|1h|2h|4h|8h|24h> — silence alerts",
        "/link <code> — link your chat account to Hivra",
      ].join("\n"),
    };
  }
  if (cmd.kind === "link") {
    return { ok: true, reply: await ctx.onLink(cmd.code) };
  }
  if (cmd.kind === "unknown") {
    return { ok: false, reply: "Unknown or incomplete command. Send /help for usage." };
  }
  if (!ctx.linkedUserId) {
    return { ok: false, reply: "Link your Hivra account first using /link <code>." };
  }
  if (cmd.kind === "status") {
    return { ok: true, reply: await ctx.onStatus() };
  }
  if (cmd.kind === "host") {
    return { ok: true, reply: await ctx.onHost(cmd.target) };
  }
  if (!ctx.canManageHosts) {
    return { ok: false, reply: "Your role does not allow mutating host actions." };
  }

  return runWithAuditContext(
    { via: "chat", actorUserId: ctx.linkedUserId, chatPlatform: ctx.platform },
    async () => {
      if (cmd.kind === "approve") return { ok: true, reply: await ctx.onApprove(cmd.approvalId) };
      if (cmd.kind === "deny") return { ok: true, reply: await ctx.onDeny(cmd.approvalId) };
      return { ok: true, reply: await ctx.onMute(cmd.target, cmd.duration) };
    },
  );
}
