import { getAuditContext, runWithAuditContext } from "../audit-context";

describe("AuditContext", () => {
  it("propagates via, actorUserId, and mcpCallId across async boundaries", async () => {
    expect(getAuditContext()).toBeUndefined();
    const observed = await runWithAuditContext(
      { via: "mcp", actorUserId: "user-42", tokenId: "tok-9", mcpCallId: "call-123" },
      async () => {
        await Promise.resolve();
        return getAuditContext();
      },
    );
    expect(observed).toMatchObject({
      via: "mcp",
      actorUserId: "user-42",
      tokenId: "tok-9",
      mcpCallId: "call-123",
    });
    expect(typeof observed?.requestId).toBe("string");
    expect(getAuditContext()).toBeUndefined();
  });
});
