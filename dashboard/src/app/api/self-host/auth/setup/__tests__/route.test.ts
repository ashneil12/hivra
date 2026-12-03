import { GET, POST } from "../route";
import {
  claimLocalOperatorCredentials,
  loadLocalOperatorAuthRecord,
} from "@/lib/self-host/operator-store";
import { SELF_HOST_SESSION_COOKIE } from "@/lib/self-host/config";

jest.mock("@/lib/self-host/operator-store", () => ({
  loadLocalOperatorAuthRecord: jest.fn(),
  claimLocalOperatorCredentials: jest.fn(),
}));

jest.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: jest.fn(() => ({ success: true, remaining: 4, reset: Date.now() + 60_000 })),
  getIP: jest.fn(() => "127.0.0.1"),
}));

describe("/api/self-host/auth/setup", () => {
  const mockedLoad = loadLocalOperatorAuthRecord as jest.MockedFunction<typeof loadLocalOperatorAuthRecord>;
  const mockedClaim = claimLocalOperatorCredentials as jest.MockedFunction<typeof claimLocalOperatorCredentials>;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      HIVRA_AUTH_MODE: "local",
      HIVRA_LOCAL_JWT_SECRET: "hivra-test-local-jwt-secret-with-at-least-32-chars",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("GET reports needsSetup true without exposing secrets or emails", async () => {
    mockedLoad.mockResolvedValue({
      source: "unconfigured",
      email: null,
      name: null,
      passwordHash: null,
    });

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ needsSetup: true, source: "unconfigured" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("GET reports needsSetup false when operator exists in database", async () => {
    mockedLoad.mockResolvedValue({
      source: "database",
      email: "admin@example.com",
      name: "Admin",
      passwordHash: "scrypt$a$b",
    });

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ needsSetup: false, source: "database" });
    expect(JSON.stringify(body)).not.toContain("admin@example.com");
    expect(JSON.stringify(body)).not.toContain("scrypt$");
  });

  it("POST rejects cross-origin setup requests with 403", async () => {
    const request = new Request("http://127.0.0.1:3000/api/self-host/auth/setup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({
        name: "Admin",
        email: "admin@example.com",
        password: "strong-operator-password",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(mockedClaim).not.toHaveBeenCalled();
  });

  it("POST rejects passwords shorter than 12 characters", async () => {
    mockedLoad.mockResolvedValue({
      source: "unconfigured",
      email: null,
      name: null,
      passwordHash: null,
    });

    const request = new Request("http://127.0.0.1:3000/api/self-host/auth/setup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        name: "Admin",
        email: "admin@example.com",
        password: "short",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(mockedClaim).not.toHaveBeenCalled();
  });

  it("POST returns 409 when setup was already completed", async () => {
    mockedLoad.mockResolvedValue({
      source: "database",
      email: "admin@example.com",
      name: "Admin",
      passwordHash: "scrypt$a$b",
    });

    const request = new Request("http://127.0.0.1:3000/api/self-host/auth/setup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        name: "Second",
        email: "second@example.com",
        password: "strong-operator-password",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(409);
    expect(mockedClaim).not.toHaveBeenCalled();
  });

  it("POST claims operator credentials and sets an HttpOnly session cookie", async () => {
    mockedLoad.mockResolvedValue({
      source: "unconfigured",
      email: null,
      name: null,
      passwordHash: null,
    });
    mockedClaim.mockResolvedValue({ claimed: true, reason: "claimed" });

    const request = new Request("http://127.0.0.1:3000/api/self-host/auth/setup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        name: "Home Operator",
        email: "operator@example.com",
        password: "super-secure-passphrase-123",
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body).toEqual({ authenticated: true, setupCompleted: true });
    expect(mockedClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "operator@example.com",
        name: "Home Operator",
        passwordHash: expect.stringMatching(/^scrypt\$/),
      }),
    );
    const setCookie = response.headers.get("set-cookie") || "";
    expect(setCookie).toContain(`${SELF_HOST_SESSION_COOKIE}=`);
    expect(setCookie.toLowerCase()).toContain("httponly");
    expect(setCookie.toLowerCase()).toContain("samesite=strict");
  });
});
