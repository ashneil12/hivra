import { GET } from "../route";
import { supabaseAdmin } from "@/lib/supabase";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

describe("GET /api/self-host/health", () => {
  const mockedAdmin = supabaseAdmin as unknown as { from: jest.Mock };
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, HIVRA_AUTH_MODE: "local" };
    delete process.env.HIVRA_OPERATOR_PASSWORD_HASH;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("returns 404 when not in local auth mode", async () => {
    delete process.env.HIVRA_AUTH_MODE;
    delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;

    const response = await GET();
    expect(response.status).toBe(404);
  });

  it("returns 200 healthy and needsSetup true when DB is up and no operator exists", async () => {
    mockedAdmin.from.mockReturnValue({
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
        }),
      }),
    });

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("healthy");
    expect(body.mode).toBe("self-host");
    expect(body.db.status).toBe("up");
    expect(body.setup.needsSetup).toBe(true);
  });

  it("returns 503 unhealthy when DB probe fails", async () => {
    mockedAdmin.from.mockReturnValue({
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          maybeSingle: jest.fn().mockResolvedValue({
            data: null,
            error: { message: "connection refused" },
          }),
        }),
      }),
    });

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.status).toBe("unhealthy");
    expect(body.db.status).toBe("down");
  });
});
