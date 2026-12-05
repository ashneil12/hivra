import { getAuditContext } from "@/lib/security/audit-context";
import { executeChatOpsCommand } from "../chat-ops";

describe("chat-ops", () => {
  it("enforces linked account + RBAC on mutating commands and sets AuditContext via=chat", async () => {
    let observedVia: string | undefined;
    const baseCtx = {
      platform: "slack" as const,
      linkedUserId: null as string | null,
      canManageHosts: false,
      onStatus: async () => "2 hosts online",
      onHost: async (t: string) => `host ${t}: ok`,
      onApprove: async (id: string) => {
        observedVia = getAuditContext()?.via;
        return `approved ${id}`;
      },
      onDeny: async (id: string) => `denied ${id}`,
      onMute: async (t: string, d: string) => `muted ${t} for ${d}`,
      onLink: async () => "linked",
    };

    expect((await executeChatOpsCommand("/status", baseCtx)).ok).toBe(false);
    expect((await executeChatOpsCommand("/approve cmd-1", baseCtx)).ok).toBe(false);

    const authed = { ...baseCtx, linkedUserId: "user-1", canManageHosts: true };
    const approved = await executeChatOpsCommand("/approve cmd-1", authed);
    expect(approved).toEqual({ ok: true, reply: "approved cmd-1" });
    expect(observedVia).toBe("chat");
  });
});
