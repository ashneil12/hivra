import {
  claimLocalOperatorCredentials,
  loadLocalOperatorAuthRecord,
} from "../operator-store";
import { supabaseAdmin } from "@/lib/supabase";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(),
    rpc: jest.fn(),
  },
}));

describe("self-host operator store", () => {
  const mockedAdmin = supabaseAdmin as unknown as {
    from: jest.Mock;
    rpc: jest.Mock;
  };
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.HIVRA_OPERATOR_PASSWORD_HASH;
    delete process.env.HIVRA_OPERATOR_EMAIL;
    delete process.env.HIVRA_OPERATOR_NAME;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("prefers environment credentials when HIVRA_OPERATOR_PASSWORD_HASH is set", async () => {
    process.env.HIVRA_OPERATOR_PASSWORD_HASH = "scrypt$salt$digest";
    process.env.HIVRA_OPERATOR_EMAIL = "env@example.com";
    process.env.HIVRA_OPERATOR_NAME = "Env Operator";

    const record = await loadLocalOperatorAuthRecord();

    expect(record).toEqual({
      source: "env",
      email: "env@example.com",
      name: "Env Operator",
      passwordHash: "scrypt$salt$digest",
    });
    expect(mockedAdmin.from).not.toHaveBeenCalled();
  });

  it("falls back to database credentials when env password hash is absent", async () => {
    mockedAdmin.from.mockReturnValue({
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          maybeSingle: jest.fn().mockResolvedValue({
            data: {
              email: "DB@Example.com",
              display_name: "Home Admin",
              password_hash: "scrypt$db-salt$db-digest",
            },
            error: null,
          }),
        }),
      }),
    });

    const record = await loadLocalOperatorAuthRecord();

    expect(record).toEqual({
      source: "database",
      email: "db@example.com",
      name: "Home Admin",
      passwordHash: "scrypt$db-salt$db-digest",
    });
  });

  it("reports unconfigured when neither env nor database has credentials", async () => {
    mockedAdmin.from.mockReturnValue({
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
        }),
      }),
    });

    const record = await loadLocalOperatorAuthRecord();

    expect(record).toEqual({
      source: "unconfigured",
      email: null,
      name: null,
      passwordHash: null,
    });
  });

  it("refuses claimLocalOperatorCredentials when env credentials already exist", async () => {
    process.env.HIVRA_OPERATOR_PASSWORD_HASH = "scrypt$salt$digest";

    const result = await claimLocalOperatorCredentials({
      email: "new@example.com",
      name: "New",
      passwordHash: "scrypt$new$hash",
    });

    expect(result).toEqual({ claimed: false, reason: "already_configured" });
    expect(mockedAdmin.rpc).not.toHaveBeenCalled();
  });

  it("claims credentials atomically via claim_self_host_operator RPC", async () => {
    mockedAdmin.rpc.mockResolvedValue({ data: true, error: null });

    const result = await claimLocalOperatorCredentials({
      email: "Admin@Example.com",
      name: "  Admin  ",
      passwordHash: "scrypt$abc$def",
    });

    expect(result).toEqual({ claimed: true, reason: "claimed" });
    expect(mockedAdmin.rpc).toHaveBeenCalledWith("claim_self_host_operator", {
      p_email: "admin@example.com",
      p_display_name: "Admin",
      p_password_hash: "scrypt$abc$def",
    });
  });

  it("returns already_configured when the RPC reports another operator already claimed setup", async () => {
    mockedAdmin.rpc.mockResolvedValue({ data: false, error: null });

    const result = await claimLocalOperatorCredentials({
      email: "second@example.com",
      name: "Second",
      passwordHash: "scrypt$abc$def",
    });

    expect(result).toEqual({ claimed: false, reason: "already_configured" });
  });
});
