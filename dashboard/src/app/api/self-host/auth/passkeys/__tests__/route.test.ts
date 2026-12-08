import { NextRequest } from "next/server";

import { DELETE, GET, POST } from "../route";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

describe("/api/self-host/auth/passkeys", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.HIVRA_AUTH_MODE;
    delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("returns 404 on GET, POST, and DELETE when not in local auth mode", async () => {
    const getRes = await GET(new NextRequest("http://localhost:3000/api/self-host/auth/passkeys"));
    expect(getRes.status).toBe(404);
    await expect(getRes.json()).resolves.toEqual({ error: "Not found" });

    const postRes = await POST(
      new NextRequest("http://localhost:3000/api/self-host/auth/passkeys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "verify" }),
      }),
    );
    expect(postRes.status).toBe(404);
    await expect(postRes.json()).resolves.toEqual({ error: "Not found" });

    const deleteRes = await DELETE(
      new NextRequest("http://localhost:3000/api/self-host/auth/passkeys?id=11111111-1111-4111-8111-111111111111", {
        method: "DELETE",
      }),
    );
    expect(deleteRes.status).toBe(404);
    await expect(deleteRes.json()).resolves.toEqual({ error: "Not found" });
  });

  it("returns 401 when in local auth mode without a valid session cookie", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    process.env.HIVRA_LOCAL_JWT_SECRET = "hivra-passkey-test-secret-that-is-32-chars";

    const getRes = await GET(new NextRequest("http://localhost:3000/api/self-host/auth/passkeys"));
    expect(getRes.status).toBe(401);
  });
});
