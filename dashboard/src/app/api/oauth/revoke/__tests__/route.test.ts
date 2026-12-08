import { POST } from "../route";

const mockRevokeOAuthToken = jest.fn();

jest.mock("@/lib/mcp/oauth", () => ({
  revokeOAuthToken: (...args: unknown[]) => mockRevokeOAuthToken(...args),
}));

jest.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: jest.fn(() => ({ success: true })),
  getIP: jest.fn(() => "127.0.0.1"),
}));

describe("POST /api/oauth/revoke", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRevokeOAuthToken.mockResolvedValue(undefined);
  });

  it("returns 400 invalid_request when JSON body is malformed with application/json", async () => {
    const req = new Request("https://hivra.test/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-valid-json",
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "invalid_request" });
    expect(mockRevokeOAuthToken).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_request when non-form body fails JSON.parse", async () => {
    const req = new Request("https://hivra.test/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "token=abc",
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "invalid_request" });
    expect(mockRevokeOAuthToken).not.toHaveBeenCalled();
  });

  it("revokes token for valid JSON and form-urlencoded bodies and returns 200 for empty body", async () => {
    const jsonRes = await POST(
      new Request("https://hivra.test/api/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "tok_json" }),
      }),
    );
    expect(jsonRes.status).toBe(200);
    await expect(jsonRes.json()).resolves.toEqual({ revoked: true });
    expect(mockRevokeOAuthToken).toHaveBeenCalledWith("tok_json");

    const formRes = await POST(
      new Request("https://hivra.test/api/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "token=tok_form",
      }),
    );
    expect(formRes.status).toBe(200);
    expect(mockRevokeOAuthToken).toHaveBeenCalledWith("tok_form");

    const emptyRes = await POST(
      new Request("https://hivra.test/api/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "",
      }),
    );
    expect(emptyRes.status).toBe(200);
    await expect(emptyRes.json()).resolves.toEqual({ revoked: true });
  });
});
