import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(async () => ({ userId: "user_admin_1" })),
  currentUser: jest.fn(async () => ({ id: "user_admin_1", primaryEmailAddressId: "e1", emailAddresses: [{ id: "e1", emailAddress: "ops@example.com", verification: { status: "verified" } }] })),
}));

jest.mock("@/lib/ops-access", () => ({
  isOpsAdminUser: jest.fn(() => true),
  verifiedPrimaryEmailOf: jest.fn(() => "ops@example.com"),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      insert: jest.fn(() => ({ select: jest.fn(() => ({ single: jest.fn(async () => ({ data: { id: "11111111-1111-4111-8111-111111111111" }, error: null })) })) })),
      update: jest.fn(() => ({ eq: jest.fn(() => ({ select: jest.fn(() => ({ maybeSingle: jest.fn(async () => ({ data: { id: "11111111-1111-4111-8111-111111111111" }, error: null })) })) })) })),
    })),
  },
}));

jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("@/lib/ops-events", () => ({
  reportOpsEvent: jest.fn(async () => {}),
  sanitizeOpsMetadata: (x: unknown) => x,
}));

jest.mock("@/lib/hivra/gvisor-computer-service", () => ({
  GvisorComputerError: class extends Error { code = "not_found"; },
  GvisorPreparationError: class extends Error { code = "failed"; stage = "x"; },
  observeGvisorComputer: jest.fn(async () => ({ ok: true })),
  sleepManagedGvisorTier: jest.fn(async () => {}),
  executeGvisorComputerCommand: jest.fn(async () => ({ exitCode: 0 })),
  prepareGvisorHost: jest.fn(async () => ({ runId: "r1", connectionRevision: 1 })),
}));

jest.mock("@/lib/infrastructure/gvisor-target", () => ({
  GvisorTargetError: class extends Error { code = "not_found"; },
  preflightGvisorTarget: jest.fn(async () => ({ ready: true })),
}));

jest.mock("@/lib/infrastructure/fleet-os", () => ({
  FleetHttpError: class extends Error { statusCode = 400; },
  FleetDispatchSchema: { safeParse: () => ({ success: true, data: { command: "echo ok" } }) },
  FleetProjectActionSchema: { safeParse: () => ({ success: true, data: { action: "sync" } }) },
  isValidUuid: () => true,
  dispatchFleetWorkload: jest.fn(async () => { throw new Error("secret postgres connection string leaked"); }),
  triggerFleetProjectAction: jest.fn(async () => { throw new Error("secret internal table schema leaked"); }),
  deleteFleetProject: jest.fn(async () => true),
}));

jest.mock("@/lib/infrastructure/cli-auth", () => ({
  resolveHubUserId: jest.fn(async () => ({ userId: "user_1", authMethod: "cli_token" })),
  hasCliScope: jest.fn(() => true),
  isDirectCliTokenRequest: jest.fn(() => true),
}));

describe("Wave 26a API, admin, gVisor, fleet, and agent-api hardening", () => {
  const prevSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    process.env.CRON_SECRET = "test-cron-secret-wave26a";
  });

  afterAll(() => {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  });

  it("enforces same-origin CSRF check on Clerk-authenticated admin status-incidents mutations and UUID id on PATCH", async () => {
    const { POST, PATCH } = await import("@/app/api/admin/status-incidents/route");

    const crossOriginPost = new NextRequest("https://app.example.com/api/admin/status-incidents", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example.com" },
      body: JSON.stringify({ title: "Outage", severity: "down" }),
    });
    const r1 = await POST(crossOriginPost);
    expect(r1.status).toBe(403);
    expect(r1.headers.get("cache-control")).toBe("no-store");

    const badUuidPatch = new NextRequest("https://app.example.com/api/admin/status-incidents", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-cron-secret-wave26a",
      },
      body: JSON.stringify({ id: "not-a-uuid", resolve: true }),
    });
    const r2 = await PATCH(badUuidPatch);
    expect(r2.status).toBe(400);
    expect(r2.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects oversized body and sets no-store on admin restore-batch", async () => {
    const { POST } = await import("@/app/api/admin/restore-batch/route");
    const req = new NextRequest("https://app.example.com/api/admin/restore-batch", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-cron-secret-wave26a",
      },
      body: "x".repeat(9000),
    });
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("sets Cache-Control: no-store on admin reencrypt-cold-archives and all gVisor routes", async () => {
    const reencrypt = await import("@/app/api/admin/reencrypt-cold-archives/route");
    const r0 = await reencrypt.POST(new NextRequest("https://app.example.com/api/admin/reencrypt-cold-archives", { method: "POST" }));
    expect(r0.headers.get("cache-control")).toBe("no-store");

    const gvisor = await import("@/app/api/hivra/agents/[id]/gvisor/route");
    const r1 = await gvisor.GET(new NextRequest("https://app.example.com/api/hivra/agents/a/gvisor"), { params: Promise.resolve({ id: "a" }) });
    expect(r1.headers.get("cache-control")).toBe("no-store");

    const gvisorExec = await import("@/app/api/hivra/agents/[id]/gvisor/exec/route");
    const r2 = await gvisorExec.POST(new NextRequest("https://app.example.com/api/hivra/agents/a/gvisor/exec", { method: "POST" }), { params: Promise.resolve({ id: "a" }) });
    expect(r2.headers.get("cache-control")).toBe("no-store");

    const preflight = await import("@/app/api/infrastructure/connections/[id]/gvisor/preflight/route");
    const r3 = await preflight.POST(new NextRequest("https://app.example.com/api/infrastructure/connections/a/gvisor/preflight", { method: "POST" }), { params: Promise.resolve({ id: "a" }) });
    expect(r3.headers.get("cache-control")).toBe("no-store");

    const prepare = await import("@/app/api/infrastructure/connections/[id]/gvisor/prepare/route");
    const r4 = await prepare.POST(new NextRequest("https://app.example.com/api/infrastructure/connections/a/gvisor/prepare", { method: "POST" }), { params: Promise.resolve({ id: "a" }) });
    expect(r4.headers.get("cache-control")).toBe("no-store");
  });

  it("masks raw 500 error messages on fleet dispatch and fleet project action routes", async () => {
    const dispatch = await import("@/app/api/infrastructure/fleet/dispatch/route");
    const dRes = await dispatch.POST(new NextRequest("https://app.example.com/api/infrastructure/fleet/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo ok" }),
    }));
    expect(dRes.status).toBe(500);
    const dJson = await dRes.json();
    expect(dJson.error).toBe("Failed to dispatch fleet workload.");
    expect(dJson.error).not.toContain("secret postgres");

    const proj = await import("@/app/api/infrastructure/fleet/projects/[id]/route");
    const pRes = await proj.POST(new NextRequest("https://app.example.com/api/infrastructure/fleet/projects/11111111-1111-4111-8111-111111111111", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "sync" }),
    }), { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) });
    expect(pRes.status).toBe(500);
    const pJson = await pRes.json();
    expect(pJson.error).toBe("Failed to run project sync action.");
    expect(pJson.error).not.toContain("secret internal");
  });

  it("routes all boxBase fetches in agent-api.ts through boxFetch (redirect: error + timeout)", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "src/lib/hivra/agent-api.ts"), "utf8");
    const rawBoxFetches = src.match(/\bfetch\(`\$\{boxBase\(boxUrl\)\}/g) ?? [];
    expect(rawBoxFetches).toHaveLength(0);
    const wrappedBoxFetches = src.match(/\bboxFetch\(`\$\{boxBase\(boxUrl\)\}/g) ?? [];
    expect(wrappedBoxFetches.length).toBeGreaterThanOrEqual(35);
  });
});
