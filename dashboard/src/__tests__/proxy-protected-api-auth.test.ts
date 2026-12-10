import { NextRequest } from "next/server";

const protect = jest.fn(async () => undefined);
const mockSession = { userId: null as string | null };

jest.mock("@clerk/nextjs/server", () => ({
  clerkMiddleware: jest.fn(
    (handler: (auth: unknown, request: NextRequest) => unknown) =>
      (request: NextRequest) =>
        handler(Object.assign(async () => ({ userId: mockSession.userId }), { protect }), request),
  ),
  createRouteMatcher: jest.fn(() => () => false),
}));

async function runProxy(path: string, method = "GET"): Promise<Response> {
  const { default: proxy } = await import("@/proxy");
  const request = new NextRequest(`https://hivra.cloud${path}`, {
    method,
    headers: { origin: "https://hivra.cloud", "sec-fetch-site": "same-origin" },
  });
  return (proxy as unknown as (request: NextRequest) => Promise<Response>)(request);
}

describe("proxy: unauthenticated protected API routes", () => {
  beforeEach(() => {
    protect.mockClear();
    mockSession.userId = null;
    delete process.env.HIVRA_AUTH_MODE;
  });

  it.each([
    ["/api/instances", "GET"],
    ["/api/instances/inst_1/health", "GET"],
    ["/api/conversations", "GET"],
    ["/api/conversations/conv_1", "GET"],
    ["/api/upload-migration", "POST"],
  ])("returns JSON 401 instead of invoking auth.protect() on unauthenticated %s", async (path, method) => {
    const response = await runProxy(path, method);

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(protect).not.toHaveBeenCalled();
  });

  it("still calls auth.protect() on unauthenticated page navigations", async () => {
    await runProxy("/dashboard", "GET");
    expect(protect).toHaveBeenCalledTimes(1);
  });

  it("calls auth.protect() and passes through when authenticated on protected API routes", async () => {
    mockSession.userId = "user_123";
    const response = await runProxy("/api/instances", "GET");

    expect(protect).toHaveBeenCalledTimes(1);
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });
});
