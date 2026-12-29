/** @jest-environment node */

const mockReadInstanceAttestation = jest.fn();
const mockListBreakGlassGrants = jest.fn();
const mockReadUnifiedAccessLog = jest.fn();
const mockRevokeBreakGlassGrant = jest.fn();
const mockCreateBreakGlassGrant = jest.fn();

jest.mock("@/lib/security/encrypted-sandboxes", () => {
  const actual = jest.requireActual("@/lib/security/encrypted-sandboxes");
  return {
    ...actual,
    readInstanceAttestationForOwner: (...args: unknown[]) => mockReadInstanceAttestation(...args),
    listBreakGlassGrantsForOwner: (...args: unknown[]) => mockListBreakGlassGrants(...args),
    readUnifiedAccessLogForOwner: (...args: unknown[]) => mockReadUnifiedAccessLog(...args),
    revokeBreakGlassGrantForOwner: (...args: unknown[]) => mockRevokeBreakGlassGrant(...args),
    createBreakGlassGrantForOwner: (...args: unknown[]) => mockCreateBreakGlassGrant(...args),
  };
});

import {
  CLI_MCP_TOOLS,
  handleCliMcpPayload,
  handleCliMcpRequest,
} from "@/lib/infrastructure/cli-mcp";
import { BREAK_GLASS_TOKEN_PATTERN } from "@/lib/security/encrypted-sandboxes";

const COMPUTER_ID = "11111111-1111-4111-8111-111111111111";
const SANDBOX_ID = "22222222-2222-4222-8222-222222222222";
const GRANT_ID = "33333333-3333-4333-8333-333333333333";

function parseToolText(rpcResponse: Record<string, unknown> | null): Record<string, unknown> {
  const result = rpcResponse?.result as { content?: Array<{ text: string }> } | undefined;
  return JSON.parse(result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("MCP encrypted access & break-glass tools", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("advertises all 5 encrypted access tools with consistent targetType/targetId and enforces scope gating", async () => {
    const names = CLI_MCP_TOOLS.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "hivra_get_encryption_posture",
        "hivra_list_access_grants",
        "hivra_read_access_log",
        "hivra_revoke_access_grant",
        "hivra_request_access_grant",
      ]),
    );

    const readOnlyCtx = {
      resolved: {
        userId: "user_1",
        authMethod: "cli_token" as const,
        scopes: ["computers:read"],
        tokenId: "tok_read",
      },
      hubUrl: "https://hivra.cloud",
    };

    const listRes = await handleCliMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      readOnlyCtx,
    );
    const visible = ((listRes?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(visible).toContain("hivra_get_encryption_posture");
    expect(visible).toContain("hivra_list_access_grants");
    expect(visible).toContain("hivra_read_access_log");
    expect(visible).not.toContain("hivra_revoke_access_grant");
    expect(visible).not.toContain("hivra_request_access_grant");

    // Calling manage tool with read-only scope fails closed
    const denied = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "hivra_request_access_grant",
          arguments: {
            targetType: "sandbox",
            targetId: SANDBOX_ID,
            scopes: ["logs:read"],
            granteeLabel: "Support",
            reason: "Check logs",
          },
        },
      },
      readOnlyCtx,
    );
    expect((denied?.result as { isError?: boolean }).isError).toBe(true);
    expect(mockCreateBreakGlassGrant).not.toHaveBeenCalled();
  });

  it("executes posture, list, read_access_log (batch read-only), revoke, and request_access_grant without ever returning raw hbg_ tokens", async () => {
    const manageCtx = {
      resolved: {
        userId: "user_1",
        authMethod: "cli_token" as const,
        scopes: ["computers:read", "computers:manage"],
        tokenId: "tok_manage",
      },
      hubUrl: "https://hivra.cloud",
    };

    mockReadInstanceAttestation.mockResolvedValue({
      instanceId: COMPUTER_ID,
      targetType: "computer",
      encryptionTier: "standard-encrypted",
      encryptedAtRest: true,
      zeroStandingAccess: true,
      hardwareMemoryEncryption: false,
      lockdownVerified: true,
      activeBreakGlassGrants: 0,
    });
    mockListBreakGlassGrants.mockResolvedValue({
      instanceId: SANDBOX_ID,
      targetType: "sandbox",
      legacyUnencrypted: false,
      grants: [],
    });
    mockReadUnifiedAccessLog.mockResolvedValue({
      instanceId: COMPUTER_ID,
      targetType: "computer",
      encryptionTier: "standard-encrypted",
      staffAccessCount: 0,
      breakGlassSessions: 0,
      chainVerification: { verified: true, valid: true, entryCount: 0, latestSeq: 0 },
      events: [],
    });

    // Read-only batch executes cleanly
    const batch = await handleCliMcpPayload(
      [
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "hivra_get_encryption_posture",
            arguments: { targetType: "computer", targetId: COMPUTER_ID },
          },
        },
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "hivra_list_access_grants",
            arguments: { targetType: "sandbox", targetId: SANDBOX_ID },
          },
        },
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "hivra_read_access_log",
            arguments: { targetType: "computer", targetId: COMPUTER_ID, verify: true },
          },
        },
      ],
      manageCtx,
    );
    expect(Array.isArray(batch)).toBe(true);
    const batchArr = batch as Array<Record<string, unknown>>;
    expect(parseToolText(batchArr[0]).encryptionTier).toBe("standard-encrypted");
    expect(parseToolText(batchArr[1]).grants).toEqual([]);
    expect(parseToolText(batchArr[2]).chainVerification).toMatchObject({ valid: true });
    expect(mockReadInstanceAttestation).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: COMPUTER_ID, expectedTargetType: "computer" }),
    );
    expect(mockListBreakGlassGrants).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: SANDBOX_ID, expectedTargetType: "sandbox" }),
    );
    expect(mockReadUnifiedAccessLog).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: COMPUTER_ID, expectedTargetType: "computer" }),
    );

    // hivra_request_access_grant forces mode=pending_approval and NEVER returns raw hbg_ tokens
    mockCreateBreakGlassGrant.mockResolvedValue({
      kind: "pending_approval",
      status: 202,
      approvalUrl: `https://hivra.cloud/dashboard/agent/${SANDBOX_ID}?tab=security&approveGrant=${GRANT_ID}`,
      approvalExpiresAt: "2026-12-29T07:15:00.000Z",
      message: "Temporary access request created. Open the approval URL in your browser.",
      grant: {
        grantId: GRANT_ID,
        jti: "44444444-4444-4444-8444-444444444444",
        instanceId: SANDBOX_ID,
        targetType: "sandbox",
        status: "pending_approval",
        grantee: { type: "hivra_support", label: "Hivra Support", actorId: "hivra_support" },
        scopes: ["logs:read"],
        reason: "Investigate test failure",
        requestedTtlSeconds: 1800,
      },
    });

    const reqRes = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "hivra_request_access_grant",
          arguments: {
            targetType: "sandbox",
            targetId: SANDBOX_ID,
            scopes: ["logs:read"],
            ttlSeconds: 1800,
            granteeLabel: "Hivra Support",
            reason: "Investigate test failure",
          },
        },
      },
      manageCtx,
    );
    expect(mockCreateBreakGlassGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTargetType: "sandbox",
        authChannel: "mcp",
        body: expect.objectContaining({ mode: "pending_approval" }),
      }),
    );
    const reqText = JSON.stringify(reqRes);
    expect(BREAK_GLASS_TOKEN_PATTERN.test(reqText)).toBe(false);
    const reqPayload = parseToolText(reqRes);
    expect(reqPayload).toMatchObject({
      grantId: GRANT_ID,
      status: "pending_approval",
      approvalUrl: `https://hivra.cloud/dashboard/agent/${SANDBOX_ID}?tab=security&approveGrant=${GRANT_ID}`,
    });
    expect(reqPayload.token).toBeUndefined();

    // Defense in depth: if service ever unexpectedly returned an active mint to MCP, refuse it!
    mockCreateBreakGlassGrant.mockResolvedValueOnce({
      kind: "active",
      status: 201,
      token: `hbg_live_${"x".repeat(48)}`,
      grant: { grantId: GRANT_ID, status: "active" },
    });
    const refusedActive = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "hivra_request_access_grant",
          arguments: {
            targetType: "sandbox",
            targetId: SANDBOX_ID,
            scopes: ["logs:read"],
            granteeLabel: "Support",
            reason: "Should never leak",
          },
        },
      },
      manageCtx,
    );
    expect((refusedActive?.result as { isError?: boolean }).isError).toBe(true);
    expect(BREAK_GLASS_TOKEN_PATTERN.test(JSON.stringify(refusedActive))).toBe(false);

    // hivra_revoke_access_grant works immediately
    mockRevokeBreakGlassGrant.mockResolvedValue({
      grantId: GRANT_ID,
      jti: "44444444-4444-4444-8444-444444444444",
      instanceId: SANDBOX_ID,
      status: "revoked",
      sessionsTerminated: 1,
      revokedAt: "2026-12-29T07:05:00.000Z",
      deliveryStatus: "delivered",
      alreadyRevoked: false,
    });
    const revRes = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "hivra_revoke_access_grant",
          arguments: { grantId: GRANT_ID, targetType: "sandbox", targetId: SANDBOX_ID },
        },
      },
      manageCtx,
    );
    expect(parseToolText(revRes)).toMatchObject({
      grantId: GRANT_ID,
      status: "revoked",
      sessionsTerminated: 1,
    });
  });
});
