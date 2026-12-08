/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";

const mockRunResumeMispausedPaidSweep = jest.fn();
jest.mock("@/lib/recovery/resume-mispaused-paid-instances", () => ({
  runResumeMispausedPaidSweep: (...args: unknown[]) => mockRunResumeMispausedPaidSweep(...args),
}));

const mockAuth = jest.fn();
jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockResolveHubUserId = jest.fn();
jest.mock("@/lib/infrastructure/cli-auth", () => ({
  resolveHubUserId: (...args: unknown[]) => mockResolveHubUserId(...args),
  hasCliScope: () => true,
  isDirectCliTokenRequest: () => false,
}));

const mockListLanHostCommands = jest.fn();
jest.mock("@/lib/infrastructure/lan-hosts", () => ({
  listLanHostCommands: (...args: unknown[]) => mockListLanHostCommands(...args),
  getLanHostCommandById: jest.fn(),
  isLanHostOnline: jest.fn(),
  queueLanHostCommand: jest.fn(),
  LanHostCommandCreateSchema: { safeParse: jest.fn() },
}));

const mockListHermesInstancesForUser = jest.fn();
jest.mock("@/lib/services/custom-services-service", () => ({
  listHermesInstancesForUser: (...args: unknown[]) => mockListHermesInstancesForUser(...args),
}));

const mockListFleetModelAccounts = jest.fn();
jest.mock("@/lib/infrastructure/fleet-os", () => ({
  isValidUuid: () => true,
  resolveSecretsForHostExecution: jest.fn(),
  listFleetModelAccounts: (...args: unknown[]) => mockListFleetModelAccounts(...args),
  createFleetModelAccount: jest.fn(),
  FleetModelAccountCreateSchema: { safeParse: jest.fn() },
  FleetHttpError: class FleetHttpError extends Error {
    statusCode: number;
    constructor(msg: string, code: number) {
      super(msg);
      this.statusCode = code;
    }
  },
}));

const mockSupabaseFrom = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
  },
}));

jest.mock("@/lib/self-host/config", () => ({
  isLocalAuthMode: () => false,
  requireLocalJwtSecret: () => "test-secret",
  SELF_HOST_SESSION_COOKIE: "hivra_session",
}));

jest.mock("@/lib/billing/withdraw-destination-notice", () => ({
  withdrawDestinationStepUpResponse: () => null,
}));

jest.mock("@/lib/billing/bankr-instance-wallets", () => ({
  setWithdrawalDestination: jest.fn(),
  instanceBankrWalletPublicSummary: jest.fn(),
  listWithdrawalRecipientsForInstance: jest.fn(),
}));

import { GET as getResumeMispaused } from "@/app/api/cron/resume-mispaused-paid-instances/route";
import { GET as getCommandApprovals } from "@/app/api/infrastructure/command-approvals/route";
import { GET as getLanHostCommands } from "@/app/api/infrastructure/lan-hosts/[id]/commands/route";
import { PUT as putWithdrawDest } from "@/app/api/instances/[id]/bankr-wallet/withdraw-destination/route";
import { GET as getCliInstances } from "@/app/api/cli/instances/route";
import { GET as getFleetModels } from "@/app/api/infrastructure/fleet/models/route";

describe("Wave 16b API route hardening", () => {
  const prevCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "test-cron-secret";
    mockAuth.mockResolvedValue({ userId: "user-123" });
    mockResolveHubUserId.mockResolvedValue({ userId: "user-123", scopes: ["*"] });
  });

  afterAll(() => {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
  });

  test("resume-mispaused-paid-instances passes limit=undefined when query param omitted (not 0)", async () => {
    mockRunResumeMispausedPaidSweep.mockResolvedValue({ resumed: 2 });
    const req = new NextRequest("https://example.test/api/cron/resume-mispaused-paid-instances", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    const res = await getResumeMispaused(req);
    expect(res.status).toBe(200);
    expect(mockRunResumeMispausedPaidSweep).toHaveBeenCalledWith({
      limit: undefined,
      dryRun: false,
    });
  });

  test("resume-mispaused-paid-instances ignores non-positive limit and truncates positive float", async () => {
    mockRunResumeMispausedPaidSweep.mockResolvedValue({ resumed: 1 });
    const reqZero = new NextRequest("https://example.test/api/cron/resume-mispaused-paid-instances?limit=-5", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    await getResumeMispaused(reqZero);
    expect(mockRunResumeMispausedPaidSweep).toHaveBeenLastCalledWith({ limit: undefined, dryRun: false });

    const reqPos = new NextRequest("https://example.test/api/cron/resume-mispaused-paid-instances?limit=7.9&dryRun=true", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    await getResumeMispaused(reqPos);
    expect(mockRunResumeMispausedPaidSweep).toHaveBeenLastCalledWith({ limit: 7, dryRun: true });
  });

  test("command-approvals GET does not leak raw Postgres error message on 500", async () => {
    const chain = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      order: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue({
        data: null,
        error: { message: "relation internal_secret_table does not exist at line 42" },
      }),
    };
    mockSupabaseFrom.mockReturnValue(chain);
    const req = new NextRequest("https://example.test/api/infrastructure/command-approvals");
    const res = await getCommandApprovals(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Failed to load command approvals.");
    expect(JSON.stringify(body)).not.toContain("internal_secret_table");
  });

  test("lan-hosts/[id]/commands clamps limit to [1, 100] and masks internal 500 error", async () => {
    const hostId = "00000000-0000-4000-8000-000000000001";
    mockListLanHostCommands.mockResolvedValue([]);
    const reqNeg = new NextRequest(`https://example.test/api/infrastructure/lan-hosts/${hostId}/commands?limit=-50`);
    await getLanHostCommands(reqNeg, { params: Promise.resolve({ id: hostId }) });
    expect(mockListLanHostCommands).toHaveBeenLastCalledWith("user-123", hostId, 1);

    const reqHuge = new NextRequest(`https://example.test/api/infrastructure/lan-hosts/${hostId}/commands?limit=999999`);
    await getLanHostCommands(reqHuge, { params: Promise.resolve({ id: hostId }) });
    expect(mockListLanHostCommands).toHaveBeenLastCalledWith("user-123", hostId, 100);

    mockListLanHostCommands.mockRejectedValueOnce(new Error("SENSITIVE_DB_STACK_TRACE"));
    const reqErr = new NextRequest(`https://example.test/api/infrastructure/lan-hosts/${hostId}/commands`);
    const resErr = await getLanHostCommands(reqErr, { params: Promise.resolve({ id: hostId }) });
    expect(resErr.status).toBe(500);
    const body = await resErr.json();
    expect(JSON.stringify(body)).not.toContain("SENSITIVE_DB_STACK_TRACE");
  });

  test("withdraw-destination PUT returns 400 on malformed JSON instead of 500", async () => {
    const chain = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: { id: "inst-1" }, error: null }),
    };
    mockSupabaseFrom.mockReturnValue(chain);
    const req = new Request("https://example.test/api/instances/inst-1/bankr-wallet/withdraw-destination", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    const res = await putWithdrawDest(req, { params: Promise.resolve({ id: "inst-1" }) });
    expect(res.status).toBe(400);
  });

  test("cli/instances GET masks raw 500 internal error messages", async () => {
    mockListHermesInstancesForUser.mockRejectedValueOnce(new Error("INTERNAL_PG_CONNECTION_STRING_LEAK"));
    const req = new NextRequest("https://example.test/api/cli/instances");
    const res = await getCliInstances(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("INTERNAL_PG_CONNECTION_STRING_LEAK");
  });

  test("fleet/models GET masks raw 500 internal error messages", async () => {
    mockListFleetModelAccounts.mockRejectedValueOnce(new Error("INTERNAL_FLEET_SECRET_LEAK"));
    const req = new NextRequest("https://example.test/api/infrastructure/fleet/models");
    const res = await getFleetModels(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("INTERNAL_FLEET_SECRET_LEAK");
  });
});
