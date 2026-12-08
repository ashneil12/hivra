import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockFrom = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

import {
  approveCliDeviceSession,
  computePkceS256,
  createCliDeviceSession,
  createCliExchangeCode,
  extractCliHubToken,
  generateUserCode,
  hasCliScope,
  hashCliSecret,
  normalizeUserCode,
  pollCliDeviceSession,
  redeemCliExchangeCode,
  resolveHubUserId,
  resolvePublicHubOrigin,
  verifyPkceS256,
} from "../cli-auth";

function makeChain(result: { data?: unknown; error?: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  const methods = ["select", "insert", "update", "eq", "is", "gt", "order", "limit"];
  for (const m of methods) {
    chain[m] = jest.fn(() => chain);
  }
  chain.single = jest.fn().mockResolvedValue(result);
  chain.maybeSingle = jest.fn().mockResolvedValue(result);
  chain.then = jest.fn((resolve: (v: unknown) => void) => resolve(result));
  return chain;
}

describe("cli-auth", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  it("generates unambiguous 8-char user codes and normalizes user input", () => {
    const code = generateUserCode();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(normalizeUserCode(" abcd 2345 ")).toBe("ABCD-2345");
    expect(normalizeUserCode("0000-1111")).toBeNull();
    expect(normalizeUserCode("SHORT")).toBeNull();
  });

  it("verifies PKCE S256 challenges in constant time", () => {
    const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const challenge = computePkceS256(verifier);
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256("wrong_verifier_abcdefghijklmnopqrstuvwxyz0123456789", challenge)).toBe(false);
  });

  it("extracts hvu_ tokens from X-Hivra-Token and Authorization Bearer headers", () => {
    const req1 = new NextRequest("https://hivra.cloud/api/cli/computers", {
      headers: { "x-hivra-token": "hvu_header_secret" },
    });
    expect(extractCliHubToken(req1)).toBe("hvu_header_secret");

    const req2 = new NextRequest("https://hivra.cloud/api/cli/computers", {
      headers: { authorization: "Bearer hvu_bearer_secret" },
    });
    expect(extractCliHubToken(req2)).toBe("hvu_bearer_secret");

    const req3 = new NextRequest("https://hivra.cloud/api/cli/computers", {
      headers: { authorization: "Bearer hvn_host_token" },
    });
    expect(extractCliHubToken(req3)).toBeNull();
  });

  it("resolves public hub origin preferring NEXT_PUBLIC_APP_URL and host headers", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://hivra.cloud///";
    const req = new NextRequest("http://127.0.0.1:3000/api/cli/auth/start");
    expect(resolvePublicHubOrigin(req)).toBe("https://hivra.cloud");

    delete process.env.NEXT_PUBLIC_APP_URL;
    const req2 = new NextRequest("http://127.0.0.1:3000/api/cli/auth/start", {
      headers: { host: "selfhost.example.com", "x-forwarded-proto": "https" },
    });
    expect(resolvePublicHubOrigin(req2)).toBe("https://selfhost.example.com");
  });

  it("resolves hub user from hvu_ token without falling through to session when invalid", async () => {
    mockFrom.mockReturnValueOnce(
      makeChain({ data: { id: "00000000-0000-4000-8000-000000000010", user_id: "user_cli_1", scopes: ["computers:exec"], revoked_at: null }, error: null }),
    );
    mockFrom.mockReturnValueOnce(makeChain({ data: null, error: null }));

    const okReq = new NextRequest("https://hivra.cloud/api/cli/computers", {
      headers: { authorization: "Bearer hvu_valid_secret" },
    });
    const resolved = await resolveHubUserId(okReq);
    expect(resolved).toEqual({ userId: "user_cli_1", authMethod: "cli_token", scopes: ["computers:exec"], tokenId: "00000000-0000-4000-8000-000000000010" });
    expect(mockAuth).not.toHaveBeenCalled();

    // Invalid hvu_ token must NOT fall through to browser session cookies.
    mockFrom.mockReturnValueOnce(makeChain({ data: null, error: null }));
    mockAuth.mockResolvedValueOnce({ userId: "user_cookie_should_not_be_used" });
    const badReq = new NextRequest("https://hivra.cloud/api/cli/computers", {
      headers: { authorization: "Bearer hvu_revoked" },
    });
    expect(await resolveHubUserId(badReq)).toBeNull();
    expect(mockAuth).not.toHaveBeenCalled();

    // Absent hvu_ token falls back to Clerk/self-host auth().
    mockAuth.mockReset();
    mockAuth.mockResolvedValueOnce({ userId: "user_browser_1" });
    const browserReq = new NextRequest("https://hivra.cloud/api/cli/computers");
    expect(await resolveHubUserId(browserReq)).toEqual({ userId: "user_browser_1", authMethod: "session" });
  });

  it("runs PKCE device session create -> approve -> poll (rejecting bad verifier and minting hvu_ once)", async () => {
    const verifier = "verifier_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH";
    const challenge = computePkceS256(verifier);

    mockFrom.mockReturnValueOnce(makeChain({ data: null, error: null }));
    const started = await createCliDeviceSession({ codeChallenge: challenge, label: "T3 Code" });
    expect(started.deviceCode.startsWith("hvd_")).toBe(true);
    expect(started.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

    mockFrom.mockReturnValueOnce(makeChain({ data: { id: "00000000-0000-4000-8000-000000000011", label: "T3 Code" }, error: null }));
    const approved = await approveCliDeviceSession("user_1", started.userCode);
    expect(approved).toEqual({ ok: true, label: "T3 Code", userCode: started.userCode });

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    // Bad PKCE verifier -> 401
    mockFrom.mockReturnValueOnce(
      makeChain({
        data: {
          id: "00000000-0000-4000-8000-000000000011",
          kind: "device",
          code_challenge: challenge,
          label: "T3 Code",
          user_id: "user_1",
          approved_at: new Date().toISOString(),
          claimed_at: null,
          expires_at: futureIso,
        },
        error: null,
      }),
    );
    const badPoll = await pollCliDeviceSession({
      deviceCode: started.deviceCode,
      codeVerifier: "wrong_verifier_0123456789abcdefghijklmnopqrstuvwxyz",
    });
    expect(badPoll).toEqual({ status: "error", statusCode: 401, error: "PKCE verification failed." });

    // Good PKCE verifier -> atomic claim + hvu_ token
    mockFrom
      .mockReturnValueOnce(
        makeChain({
          data: {
            id: "00000000-0000-4000-8000-000000000011",
            kind: "device",
            code_challenge: challenge,
            label: "T3 Code",
            user_id: "user_1",
            approved_at: new Date().toISOString(),
            claimed_at: null,
            expires_at: futureIso,
          },
          error: null,
        }),
      )
      .mockReturnValueOnce(makeChain({ data: { id: "00000000-0000-4000-8000-000000000011" }, error: null }))
      .mockReturnValueOnce(
        makeChain({
          data: {
            id: "00000000-0000-4000-8000-000000000012",
            label: "T3 Code",
            scopes: ["hosts:read", "hosts:write", "computers:read", "computers:exec"],
            created_at: new Date().toISOString(),
          },
          error: null,
        }),
      );

    const okPoll = await pollCliDeviceSession({ deviceCode: started.deviceCode, codeVerifier: verifier });
    expect(okPoll.status).toBe("approved");
    if (okPoll.status === "approved") {
      expect(okPoll.token.startsWith("hvu_")).toBe(true);
      expect(hashCliSecret(okPoll.token)).toHaveLength(64);
    }
  });

  it("creates and atomically redeems single-use hvx_ exchange codes", async () => {
    mockFrom.mockReturnValueOnce(makeChain({ data: null, error: null }));
    const created = await createCliExchangeCode("user_2", "Coding Agents");
    expect(created.code.startsWith("hvx_")).toBe(true);

    mockFrom
      .mockReturnValueOnce(
        makeChain({
          data: { id: "00000000-0000-4000-8000-000000000013", user_id: "user_2", label: "Coding Agents" },
          error: null,
        }),
      )
      .mockReturnValueOnce(
        makeChain({
          data: {
            id: "00000000-0000-4000-8000-000000000014",
            label: "Hivra Mac App",
            scopes: ["computers:exec"],
            created_at: new Date().toISOString(),
          },
          error: null,
        }),
      );

    const redeemed = await redeemCliExchangeCode(created.code, "Hivra Mac App");
    expect(redeemed.ok).toBe(true);
    if (redeemed.ok) {
      expect(redeemed.token.startsWith("hvu_")).toBe(true);
      expect(redeemed.label).toBe("Hivra Mac App");
    }

    // Replayed code returns 401
    mockFrom.mockReturnValueOnce(makeChain({ data: null, error: null }));
    const replay = await redeemCliExchangeCode(created.code);
    expect(replay).toEqual({ ok: false, status: 401, error: "Connect code is invalid, expired, or already used." });
  });

  it("enforces least-privilege CLI token scopes while allowing browser sessions", () => {
    expect(hasCliScope({ userId: "u1", authMethod: "session" }, "computers:launch")).toBe(true);
    expect(hasCliScope({ userId: "u1", authMethod: "cli_token", scopes: ["computers:read"] }, "computers:read")).toBe(true);
    expect(hasCliScope({ userId: "u1", authMethod: "cli_token", scopes: ["computers:read"] }, "computers:launch")).toBe(false);
    expect(hasCliScope({ userId: "u1", authMethod: "cli_token", scopes: ["hosts:write"] }, "hosts:files")).toBe(true);
    expect(hasCliScope(null, "hosts:read")).toBe(false);
  });

  it("fails closed to empty scopes when stored CLI token scopes are null or non-array", async () => {
    mockFrom.mockReturnValueOnce(
      makeChain({ data: { id: "00000000-0000-4000-8000-000000000011", user_id: "user_cli_2", scopes: null, revoked_at: null }, error: null }),
    );
    mockFrom.mockReturnValueOnce(makeChain({ data: null, error: null }));
    const req = new NextRequest("https://hivra.cloud/api/cli/computers", {
      headers: { "x-hivra-token": "hvu_null_scopes_secret" },
    });
    const resolved = await resolveHubUserId(req);
    expect(resolved).toMatchObject({ userId: "user_cli_2", authMethod: "cli_token", scopes: [] });
    expect(hasCliScope(resolved, "computers:exec")).toBe(false);
  });
});
