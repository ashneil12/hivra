import { NextRequest } from "next/server";

import { clerkClient } from "@clerk/nextjs/server";

import { GET, POST } from "../route";
import { applyLiveUpdate, resolveInstanceIpv4 } from "@/lib/services/instance-orchestrator";
import type { InFlightUpdateGateReport } from "@/lib/services/inflight-update-gate";
import {
  OPERATOR_LIVE_UPDATE,
  systemLiveUpdate,
} from "@/lib/services/live-update-initiator";
import { FLEET_SYNC_SKIP_LIFECYCLE_IN_LIST } from "@/lib/instance-lifecycle";
import { supabaseAdmin } from "@/lib/supabase";
import { log } from "@/lib/logger";
import { loadBoxRelease } from "@/lib/hermes-releases/box";
import { loadReleases } from "@/lib/hermes-releases/store";
import { sshExec } from "@/lib/hetzner/ssh";
import { NOFORK_OVERLAY_REPO, NOFORK_UPSTREAM_ALIAS } from "@/lib/services/no-fork-migration-builder";
import {
  resolveProxmoxHostEnv,
  runProxmoxHostScript,
} from "@/lib/services/proxmox-instance-service";

// The DB CHECK vocabulary for hermes_instances.lifecycle_state
// (supabase/migrations/20260516123000_cold_storage_lifecycle.sql). Filtering on
// anything outside this set matches ZERO rows — silently.
const LIFECYCLE_CHECK_STATES = [
  "pending", "provisioning", "active", "paused", "suspended", "deleting",
  "deleted", "failed", "archiving", "cold_archived", "restoring", "pending_deletion",
];


jest.mock("@/lib/supabase", () => ({ supabaseAdmin: require("@/test-utils/supabase").createSupabaseMock().admin }));;

jest.mock("@clerk/nextjs/server", () => ({
  clerkClient: jest.fn(),
}));

jest.mock("@/lib/hermes-releases/box", () => ({
  loadBoxRelease: jest.fn(),
}));

jest.mock("@/lib/hermes-releases/store", () => ({
  loadReleases: jest.fn(),
}));

jest.mock("@/lib/hetzner/ssh", () => ({
  sshExec: jest.fn(),
}));

jest.mock("@/lib/services/proxmox-instance-service", () => ({
  resolveProxmoxHostEnv: jest.fn((_routing: unknown, env: Record<string, string | undefined>) => env),
  runProxmoxHostScript: jest.fn(),
}));

jest.mock("@/lib/services/instance-orchestrator", () => ({
  applyLiveUpdate: jest.fn(),
  resolveInstanceIpv4: jest.fn(),
  // The eligibility arm computes its abandoned-attempt bound from this —
  // keep it in lockstep with the real constant rather than requireActual
  // (the module's transitive graph is out of scope for this suite).
  LIVE_UPDATE_ATTEMPT_TAKEOVER_MS: 25 * 60 * 1000,
}));

const FLEET_SYNC = systemLiveUpdate("fleet_sync");

function launched(initiator = OPERATOR_LIVE_UPDATE) {
  return { applied: true as const, initiator, inFlightGate: null };
}

function busyGate(deferrals: number): InFlightUpdateGateReport {
  return {
    action: "defer",
    verdict: "busy",
    reason: "in_flight_turn",
    trigger: "fleet_sync",
    liveTurns: 1,
    unreadableMarkers: 0,
    gatewayActive: 0,
    gatewayUnknown: 0,
    deferrals,
    streakSeconds: 60,
  };
}

// The gate could not tell (stale or unreadable gateway state while it runs):
// fleet sync defers on it, but nothing says a turn is running.
function unverifiedGate(deferrals: number): InFlightUpdateGateReport {
  return {
    action: "defer",
    verdict: "unknown",
    reason: "turn_state_unknown",
    trigger: "fleet_sync",
    liveTurns: 0,
    unreadableMarkers: 0,
    gatewayActive: 0,
    gatewayUnknown: 1,
    deferrals,
    streakSeconds: 0,
  };
}

function request(body: unknown, authorization = "Bearer expected-secret") {
  return new NextRequest("http://localhost/api/cron/redeploy-webui-instances", {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function selectQuery(data: unknown[], error: Error | null = null) {
  const inMock = jest.fn().mockResolvedValue({ data, error });
  const selectMock = jest.fn().mockReturnValue({ in: inMock });
  return { select: selectMock, selectMock, inMock };
}

describe("POST /api/cron/redeploy-webui-instances", () => {
  const originalCronSecret = process.env.CRON_SECRET;
  const mockedSupabaseAdmin = supabaseAdmin as unknown as { from: jest.Mock };
  const mockedClerkClient = clerkClient as jest.MockedFunction<typeof clerkClient>;
  const mockedResolveInstanceIpv4 = resolveInstanceIpv4 as jest.MockedFunction<typeof resolveInstanceIpv4>;
  const mockedApplyLiveUpdate = applyLiveUpdate as jest.MockedFunction<typeof applyLiveUpdate>;
  let consoleErrorSpy: jest.SpyInstance;
  let consoleWarnSpy: jest.SpyInstance;
  let consoleLogSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "expected-secret";
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    mockedClerkClient.mockResolvedValue({
      users: {
        getUser: jest.fn().mockResolvedValue({ publicMetadata: { hermes: { memoryMode: "hybrid" } } }),
      },
    } as never);
    mockedResolveInstanceIpv4.mockResolvedValue("10.250.20.98");
    mockedApplyLiveUpdate.mockResolvedValue(launched());
    // By default the registry does not govern the box: the sweep behaves as before it existed.
    (loadBoxRelease as jest.Mock).mockResolvedValue(null);
    (loadReleases as jest.Mock).mockReset().mockResolvedValue([]);
    (sshExec as jest.Mock).mockReset();
    (resolveProxmoxHostEnv as jest.Mock).mockReset().mockImplementation((_routing, env) => env);
    (runProxmoxHostScript as jest.Mock).mockReset();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
    consoleLogSpy.mockRestore();
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it("fails closed when CRON_SECRET is missing", async () => {
    delete process.env.CRON_SECRET;

    const response = await POST(request({ instanceIds: ["inst-1"] }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toMatch(/cron secret is not configured/i);
    expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
  });

  it("rejects requests with the wrong bearer token", async () => {
    const response = await POST(request({ instanceIds: ["inst-1"] }, "Bearer wrong"));
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.error).toBe("Unauthorized");
    expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
  });

  it("redeploys requested webfree instances (webui AND gateway) from saved production config", async () => {
    const webuiRow = {
      id: "inst-webui",
      user_id: "user-1",
      name: "Oracle",
      status: "running",
      backend: "webui",
      provider: "crof",
      subdomain: "oracle",
      hetzner_server_id: null,
      gateway_url: "https://oracle.example.com",
      api_key_encrypted: "encrypted-provider",
      api_server_key_encrypted: "encrypted-server",
      honcho_api_key_encrypted: null,
      config: { model: "deepseek-v4-pro" },
      host_id: null,
      ipv4_address: null,
      cpu_limit: 1,
      ram_limit: 1024,
      infrastructure_provider: "proxmox",
      proxmox_vmid: 318,
    };
    const gatewayRow = { ...webuiRow, id: "inst-gateway", backend: "gateway" };
    const query = selectQuery([webuiRow, gatewayRow]);
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await POST(request({ instanceIds: ["inst-webui", "inst-gateway"] }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(query.selectMock).toHaveBeenCalledWith(expect.stringContaining("api_key_encrypted"));
    expect(query.inMock).toHaveBeenCalledWith("id", ["inst-webui", "inst-gateway"]);
    // Post gateway≡webfree collapse: BOTH the webui-backend and gateway-backend
    // rows are webfree and get redeployed (gateway is no longer skipped).
    expect(mockedResolveInstanceIpv4).toHaveBeenCalledWith(webuiRow, supabaseAdmin);
    expect(mockedResolveInstanceIpv4).toHaveBeenCalledWith(gatewayRow, supabaseAdmin);
    expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(2);
    // A targeted POST is an operator rescue: it recreates now, without the
    // in-flight turn gate the scheduled sweep uses.
    expect(mockedApplyLiveUpdate).toHaveBeenCalledWith(
      webuiRow,
      "10.250.20.98",
      expect.any(Object),
      supabaseAdmin,
      { initiator: OPERATOR_LIVE_UPDATE, imageIntent: "release" },
    );
    expect(mockedApplyLiveUpdate).toHaveBeenCalledWith(
      gatewayRow,
      "10.250.20.98",
      expect.any(Object),
      supabaseAdmin,
      { initiator: OPERATOR_LIVE_UPDATE, imageIntent: "release" },
    );
    expect(body.data).toMatchObject({
      requested: 2,
      launched: 2,
      failed: 0,
      skipped: 0,
    });
    expect(body.data.results).toEqual([
      {
        id: "inst-webui",
        name: "Oracle",
        success: true,
        status: "redeploying",
      },
      {
        id: "inst-gateway",
        name: "Oracle",
        success: true,
        status: "redeploying",
      },
    ]);
  });

  it("runs a targeted batch in concurrent waves (not one at a time) and keeps the requested order", async () => {
    // Before the fix the POST loop awaited each redeploy in turn, so 10 VMs at
    // 30-90s each could run past maxDuration. Max in-flight must now exceed 1.
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: `inst-${i}`,
      user_id: "user-1",
      name: `Box ${i}`,
      status: "running",
      backend: "webui",
      provider: "crof",
      api_key_encrypted: "encrypted-provider",
      config: {},
      infrastructure_provider: "proxmox",
      proxmox_vmid: 300 + i,
    }));
    mockedSupabaseAdmin.from.mockReturnValue(selectQuery(rows));
    let inFlight = 0;
    let maxInFlight = 0;
    mockedApplyLiveUpdate.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return launched();
    });

    const response = await POST(request({ instanceIds: rows.map((row) => row.id) }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(body.data).toMatchObject({ requested: 10, launched: 10, failed: 0, skipped: 0 });
    expect(body.data.results.map((result: { id: string }) => result.id)).toEqual(
      rows.map((row) => row.id),
    );
  });

  it("skips an intentionally-paused instance without attempting an SSH redeploy or raising an error", async () => {
    // Repro of the 2026-06-24 false positive: a runbook POST that includes a
    // paused (idle-swept) box. lifecycle_state='paused' with status drifted back
    // to 'running'. applyLiveUpdate would SSH into a powered-off VM and fail with
    // "VM not reachable over SSH", logging an error-level ops event for a box
    // that is EXPECTED to be unreachable. We must skip it instead.
    const pausedRow = {
      id: "inst-paused",
      user_id: "user-1",
      name: "Dormant",
      status: "running",
      lifecycle_state: "paused",
      backend: "webui",
      provider: "crof",
      api_key_encrypted: "encrypted-provider",
      config: {},
      infrastructure_provider: "proxmox",
      proxmox_vmid: 235,
    };
    mockedSupabaseAdmin.from.mockReturnValue(selectQuery([pausedRow]));

    const response = await POST(request({ instanceIds: ["inst-paused"] }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({ requested: 1, launched: 0, failed: 0, skipped: 1 });
    expect(body.data.results).toEqual([
      {
        id: "inst-paused",
        name: "Dormant",
        success: false,
        skipped: true,
        error: "Instance is paused (idle-swept); resume it to redeploy",
      },
    ]);
    // Skipped BEFORE any IP resolution or SSH redeploy, and with no error log.
    expect(mockedResolveInstanceIpv4).not.toHaveBeenCalled();
    expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
    const errorLogs = consoleErrorSpy.mock.calls.flat().join(" ");
    expect(errorLogs).not.toContain("webui redeploy launch failed");
  });

  it("does not expose raw launch failures in logs or response payloads", async () => {
    const webuiRow = {
      id: "inst-webui",
      user_id: "user-1",
      name: "Oracle",
      status: "running",
      backend: "webui",
      provider: "crof",
      api_key_encrypted: "encrypted-provider",
      config: {},
    };
    mockedSupabaseAdmin.from.mockReturnValue(selectQuery([webuiRow]));
    mockedApplyLiveUpdate.mockResolvedValueOnce({
      applied: false,
      error: "ssh failed with bearer super-secret-runtime-token",
      initiator: OPERATOR_LIVE_UPDATE,
    });

    const response = await POST(request({ instanceIds: ["inst-webui"] }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.failed).toBe(1);
    expect(body.data.results).toEqual([
      {
        id: "inst-webui",
        name: "Oracle",
        success: false,
        error: "Live redeploy launch failed",
      },
    ]);
    const logs = consoleErrorSpy.mock.calls.flat().join(" ");
    expect(logs).toContain("webui redeploy launch failed");
    expect(logs).not.toContain("super-secret-runtime-token");
  });

  // Prod fixturecase03 (2026-06): an owner-orphaned box, armed for deletion, was
  // "rescued" by a targeted POST. The redeploy SUCCEEDED and rewrote status to
  // 'running' — silently disarming purge-expired, whose only intake is
  // status='scheduled_for_deletion'. The row then sat a month past its deadline.
  // The GET sweep's query deny-list cannot protect this path, so the guard has
  // to live in redeployOne, on the ATTEMPT — both outcomes clobber.
  it.each([
    ["status=scheduled_for_deletion", { status: "scheduled_for_deletion", config: {} }],
    ["config.owner_orphaned (status already clobbered to failed)", { status: "failed", config: { owner_orphaned: true } }],
  ])("skips a box armed for teardown instead of disarming the purge: %s", async (_label, overrides) => {
    mockedSupabaseAdmin.from.mockReturnValue(
      selectQuery([
        {
          id: "inst-orphan",
          user_id: "user_gone",
          name: "MY_FIRST_AGENT",
          backend: "webui",
          gateway_url: "https://orphan.example",
          api_key_encrypted: "key",
          ...overrides,
        },
      ]),
    );

    const response = await POST(request({ instanceIds: ["inst-orphan"] }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.skipped).toBe(1);
    expect(body.data.failed).toBe(0);
    expect(body.data.results[0].error).toContain("scheduled for deletion");
    // The load-bearing assertion: no redeploy attempt => no status rewrite =>
    // the teardown marker survives.
    expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
  });
});

function getRequest(authorization = "Bearer expected-secret") {
  return new NextRequest("http://localhost/api/cron/redeploy-webui-instances", {
    method: "GET",
    headers: { authorization },
  });
}

function fleetSelectQuery(data: unknown[], error: Error | null = null, stampError: Error | null = null) {
  // Chain: .from().select().in("backend",...).or(...).not("lifecycle_state","in",...)
  //        .neq("status","scheduled_for_deletion").order(...).order(...).limit(...)
  // The same in/or/not/neq prefix also terminates the eligible-count query
  // (`select("id",{count,head})...`), which AWAITS it — so the neq-result must be
  // both chainable (`.order`) and awaitable (thenable resolving `{count}`).
  const limitMock = jest.fn().mockResolvedValue({ data, error });
  const orderMock: jest.Mock = jest.fn(() => ({ order: orderMock, limit: limitMock }));
  const neqResult = {
    order: orderMock,
    then: (resolve: (value: { count: number; error: Error | null }) => unknown) =>
      resolve({ count: data.length, error }),
  };
  const neqMock = jest.fn().mockReturnValue(neqResult);
  const notMock = jest.fn().mockReturnValue({ neq: neqMock });
  const orMock = jest.fn().mockReturnValue({ not: notMock });
  const backendInMock = jest.fn().mockReturnValue({ or: orMock });
  const selectMock = jest.fn().mockReturnValue({ in: backendInMock });
  // `.from()` is shared by the batch select, the eligible-count, AND the
  // fairness-cursor stamp (`update({last_sync_attempt_at}).in("id", ids)`).
  const stampInMock = jest.fn().mockResolvedValue({ error: stampError });
  // A skipped (already-current) box also marks itself synced: update({last_synced_at}).eq("id", id).
  const syncEqMock = jest.fn().mockResolvedValue({ error: null });
  const updateMock = jest.fn().mockReturnValue({ in: stampInMock, eq: syncEqMock });
  return {
    select: selectMock,
    update: updateMock,
    selectMock,
    backendInMock,
    orMock,
    notMock,
    neqMock,
    orderMock,
    limitMock,
    updateMock,
    stampInMock,
  };
}

describe("GET /api/cron/redeploy-webui-instances (scheduled fleet sweep)", () => {
  const originalCronSecret = process.env.CRON_SECRET;
  const mockedSupabaseAdmin = supabaseAdmin as unknown as { from: jest.Mock };
  const mockedClerkClient = clerkClient as jest.MockedFunction<typeof clerkClient>;
  const mockedResolveInstanceIpv4 = resolveInstanceIpv4 as jest.MockedFunction<typeof resolveInstanceIpv4>;
  const mockedApplyLiveUpdate = applyLiveUpdate as jest.MockedFunction<typeof applyLiveUpdate>;
  let consoleErrorSpy: jest.SpyInstance;
  let consoleWarnSpy: jest.SpyInstance;
  let consoleLogSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "expected-secret";
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    mockedClerkClient.mockResolvedValue({
      users: {
        getUser: jest.fn().mockResolvedValue({ publicMetadata: { hermes: {} } }),
      },
    } as never);
    mockedResolveInstanceIpv4.mockResolvedValue("10.250.21.55");
    mockedApplyLiveUpdate.mockResolvedValue(launched(FLEET_SYNC));
    (loadBoxRelease as jest.Mock).mockReset().mockResolvedValue(null);
    (loadReleases as jest.Mock).mockReset().mockResolvedValue([]);
    (sshExec as jest.Mock).mockReset();
    (resolveProxmoxHostEnv as jest.Mock).mockReset().mockImplementation((_routing, env) => env);
    (runProxmoxHostScript as jest.Mock).mockReset();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
    consoleLogSpy.mockRestore();
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it("rejects requests with the wrong bearer token", async () => {
    const response = await GET(getRequest("Bearer wrong"));
    expect(response.status).toBe(401);
    expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
  });

  it("processes all live webui instances returned by the fleet query", async () => {
    const query = fleetSelectQuery([
      {
        id: "inst-a",
        user_id: "user_a",
        name: "agent-a",
        backend: "webui",
        gateway_url: "https://a.example",
        api_key_encrypted: "key-a",
        infrastructure_provider: "proxmox",
        proxmox_vmid: 101,
      },
      {
        id: "inst-b",
        user_id: "user_b",
        name: "agent-b",
        backend: "webui",
        gateway_url: "https://b.example",
        api_key_encrypted: "key-b",
        infrastructure_provider: "proxmox",
        proxmox_vmid: 102,
      },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.mode).toBe("fleet-sync");
    expect(body.data.requested).toBe(2);
    expect(body.data.launched).toBe(2);
    expect(body.data.failed).toBe(0);
    // Confirms we queried for the right shape — webfree-backend set + active-ish lifecycle.
    expect(query.backendInMock).toHaveBeenCalledWith("backend", ["webui", "gateway"]);
    const orArg = String(query.orMock.mock.calls[0][0]);
    // lifecycle_state='active' plus the status='running' rescue arm — a
    // failed row with a non-running status has no VM the redeploy can reach,
    // and sweeping one manufactures a guaranteed daily failure (prod 2026-11).
    // The third arm re-admits exactly the reachable-failed case — plus the
    // may-have-reached one, a launch whose transport died past connect and
    // cannot prove the update never ran. A bare 'failed' arm is still NOT
    // eligible, only a row whose last update ran (or may be running) on the
    // guest (the substate applyLiveUpdate stamps on a launch failure).
    // The fourth arm re-admits the update-report degraded write: a box that
    // reported its update failed while the failed-state stamp errored is
    // left 'redeploying' with ONLY the reached marker — and only once the
    // attempt stamp is old enough to be abandoned (a fresh one could still
    // settle and must not burn a batch slot).
    expect(orArg).toContain(
      "lifecycle_state.eq.active,status.eq.running," +
        'and(lifecycle_state.eq.failed,lifecycle_substate.in.("live_update_failed_vm_reached","live_update_failed_vm_maybe_reached")),'
    );
    expect(orArg).toMatch(
      /and\(status\.eq\.redeploying,lifecycle_substate\.in\.\("live_update_failed_vm_reached","live_update_failed_vm_maybe_reached","redeploy_dispatching"\),last_lifecycle_transition_at\.lt\."\d{4}-\d{2}-\d{2}T[^"]+"\)$/,
    );
    expect(LIFECYCLE_CHECK_STATES).toContain("active");
    // ...and the deny-list is what keeps that arm from redeploying a destroyed
    // (cold_archived), mid-deletion or billing-suspended box on a stale status.
    expect(query.notMock).toHaveBeenCalledWith(
      "lifecycle_state",
      "in",
      FLEET_SYNC_SKIP_LIFECYCLE_IN_LIST
    );
    for (const denied of ["deleted", "cold_archived", "deleting", "restoring", "suspended", "paused"]) {
      expect(FLEET_SYNC_SKIP_LIFECYCLE_IN_LIST).toContain(denied);
    }
    // A row armed for teardown must never be selected: the orphan sweep sets
    // status='scheduled_for_deletion' but leaves lifecycle_state='active', so
    // the lifecycle deny-list cannot catch it and a redeploy would rewrite the
    // status — destroying purge-expired's only intake marker.
    expect(query.neqMock).toHaveBeenCalledWith("status", "scheduled_for_deletion");
    // Under-delivery must be visible: launched < eligibleTotal => more ticks needed.
    expect(body.data.eligibleTotal).toBe(2);
    // Sweep advances by least-recently-ATTEMPTED (NULLS FIRST = never-attempted
    // VMs first), id as the deterministic tiebreaker. It must NOT order by
    // last_synced_at: that is only stamped on success, so a permanently-failing
    // box would never advance and would camp the head of the queue forever.
    expect(query.orderMock).toHaveBeenNthCalledWith(1, "last_sync_attempt_at", {
      ascending: true,
      nullsFirst: true,
    });
    expect(query.orderMock).toHaveBeenNthCalledWith(2, "id", { ascending: true });
    expect(query.orderMock).not.toHaveBeenCalledWith("last_synced_at", expect.anything());
    expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(2);
    // The scheduled sweep is system-initiated, so every update passes the
    // in-flight turn gate instead of recreating mid-turn.
    for (const call of mockedApplyLiveUpdate.mock.calls) {
      expect(call[4]).toEqual({ initiator: FLEET_SYNC, imageIntent: "release" });
    }
  });

  it("recovers stale redeploy_dispatching rows in the eligibility predicate while bounding by takeover age", async () => {
    const query = fleetSelectQuery([
      {
        id: "inst-stale-dispatch",
        user_id: "user-stale",
        name: "Stale Dispatch",
        status: "redeploying",
        lifecycle_state: "provisioning",
        lifecycle_substate: "redeploy_dispatching",
        backend: "webui",
        provider: "openrouter",
        hetzner_server_id: 303,
        api_key_encrypted: "key-stale",
      },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.launched).toBe(1);
    const orArg = String(query.orMock.mock.calls[0][0]);
    expect(orArg).toContain('"redeploy_dispatching"');
    expect(orArg).toMatch(
      /and\(status\.eq\.redeploying,lifecycle_substate\.in\.\([^)]*"redeploy_dispatching"[^)]*\),last_lifecycle_transition_at\.lt\."[^"]+"\)/,
    );
    expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(1);
    expect(mockedApplyLiveUpdate.mock.calls[0][0].id).toBe("inst-stale-dispatch");
  });

  it("admits a failed row only when its last update reached — or may have reached — the guest", async () => {
    // applyLiveUpdate stamps lifecycle_substate on every launch failure:
    // 'live_update_failed_vm_reached' when the update died ON the box (a real
    // retry — recovery can restart the VM but never re-applies the release),
    // 'live_update_failed_vm_maybe_reached' when the transport died past
    // connect so the launch may already be running (dropping it would orphan
    // the row), and 'live_update_failed_vm_unreachable' when the launch
    // provably never got a command on the guest (recovery owns that row —
    // powered off, wrong VMID, dead agent channel, a connect-phase refusal).
    // The sweep's failed arm must require one of the two retry-eligible
    // markers: unreachable rows and rows predating the marker (NULL
    // substate) stay out, so the sweep cannot re-create the guaranteed daily
    // failure the live-only filter was added to stop.
    const query = fleetSelectQuery([]);
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await GET(getRequest());
    expect(response.status).toBe(200);

    const orArg = String(query.orMock.mock.calls[0][0]);
    expect(orArg).toContain(
      'and(lifecycle_state.eq.failed,lifecycle_substate.in.("live_update_failed_vm_reached","live_update_failed_vm_maybe_reached"))'
    );
    expect(orArg).not.toContain("live_update_failed_vm_unreachable");
    // No bare failed arm anywhere: 'failed' may only appear inside the
    // substate-qualified and(...) term.
    expect(orArg).not.toMatch(/(^|,)lifecycle_state\.eq\.failed(,|$)/);
    // Teardown-armed rows stay excluded regardless of any substate.
    expect(query.neqMock).toHaveBeenCalledWith("status", "scheduled_for_deletion");
  });

  describe("release registry", () => {
    const D = (n: number) => `sha256:${String(n).repeat(64)}`;
    const release = (n: number) => ({ id: `rel-${n}`, version: `1.0.${n}`, digest: D(n) });
    const state = (decision: Record<string, unknown>, governed = true) => ({ governed, decision });

    function sweep(rows: Array<{ id: string; name: string }>) {
      const query = fleetSelectQuery(rows.map((row) => ({ ...row, user_id: "u", backend: "gateway", gateway_url: "https://x.example" })));
      mockedSupabaseAdmin.from.mockReturnValue(query);
      return query;
    }

    it("leaves boxes alone that already run their target, and counts them as synced", async () => {
      const query = sweep([
        { id: "on-target", name: "a" },
        { id: "behind", name: "b" },
      ]);
      (loadBoxRelease as jest.Mock).mockImplementation(async (_db: unknown, id: string) =>
        id === "on-target"
          ? state({ target: release(2), direction: "none", autoMove: false, updateAvailable: false })
          : state({ target: release(2), direction: "upgrade", autoMove: true, updateAvailable: true })
      );

      const body = await (await GET(getRequest())).json();

      expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(1);
      expect(mockedApplyLiveUpdate.mock.calls[0][0]).toMatchObject({ id: "behind" });
      expect(body.data).toMatchObject({ requested: 2, launched: 1, skipped: 1, failed: 0 });
      expect(body.data.results).toEqual(
        expect.arrayContaining([
          { id: "on-target", name: "a", success: false, skipped: true, error: "Already on its target release" },
        ])
      );
      // The skipped box is current: its synced-at moves, so the ops staleness signal stays honest.
      expect(query.updateMock).toHaveBeenCalledWith(expect.objectContaining({ last_synced_at: expect.any(String) }));
    });

    it("retries a box whose update stack is unhealthy even when its digest already matches the target", async () => {
      // A failed or paused update can leave the target image running (digest
      // matches, direction 'none') with the roll itself still broken — the
      // box's own update stack reports update_health failed/paused. The plan
      // gives every paused, failed or rolled-back update a Try again that
      // reruns the same update, and the fleet sweep is that retry for
      // governed boxes; a healthy dashboard update is also what clears the
      // box-side pause marker. Treating the digest match as "current" would
      // never retry it AND would stamp last_synced_at over a failed update.
      sweep([
        { id: "failed-on-target", name: "a" },
        { id: "paused-on-target", name: "b" },
        { id: "healthy-on-target", name: "c" },
      ]);
      (loadBoxRelease as jest.Mock).mockImplementation(async (_db: unknown, id: string) => ({
        ...state({ target: release(2), direction: "none", autoMove: false, updateAvailable: false }),
        updateHealth:
          id === "failed-on-target" ? "failed" : id === "paused-on-target" ? "paused" : "ok",
      }));

      const body = await (await GET(getRequest())).json();

      // Both unhealthy boxes go through applyLiveUpdate (the documented Try
      // again); only the healthy one is skipped and stamped synced.
      expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(2);
      expect(mockedApplyLiveUpdate.mock.calls.map((call) => call[0].id).sort()).toEqual([
        "failed-on-target",
        "paused-on-target",
      ]);
      expect(body.data).toMatchObject({ launched: 2, skipped: 1, failed: 0 });
      expect(body.data.results).toEqual(
        expect.arrayContaining([
          { id: "healthy-on-target", name: "c", success: false, skipped: true, error: "Already on its target release" },
        ])
      );
    });

    it("does not move a box the registry offers nothing, or will not move automatically", async () => {
      sweep([
        { id: "offered-nothing", name: "a" },
        { id: "newer-than-target", name: "b" },
      ]);
      (loadBoxRelease as jest.Mock).mockImplementation(async (_db: unknown, id: string) =>
        id === "offered-nothing"
          ? state({ target: null, direction: "none", autoMove: false, updateAvailable: false })
          : state({ target: release(1), direction: "rollback", autoMove: false, updateAvailable: true })
      );

      const body = await (await GET(getRequest())).json();

      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
      expect(body.data).toMatchObject({ launched: 0, skipped: 2, failed: 0 });
    });

    it("still sweeps a box the registry does not govern, exactly as before", async () => {
      sweep([{ id: "legacy", name: "a" }]);
      (loadBoxRelease as jest.Mock).mockResolvedValue(state({ target: null, direction: "none", autoMove: false, updateAvailable: false }, false));

      const body = await (await GET(getRequest())).json();

      expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(1);
      expect(body.data).toMatchObject({ launched: 1, skipped: 0 });
    });

    it("proceeds when the release lookup fails, so applyLiveUpdate decides", async () => {
      sweep([{ id: "lookup-fails", name: "a" }]);
      (loadBoxRelease as jest.Mock).mockRejectedValue(new Error("boom"));

      const body = await (await GET(getRequest())).json();

      expect(mockedApplyLiveUpdate).toHaveBeenCalledTimes(1);
      expect(body.data).toMatchObject({ launched: 1 });
    });

    it("never applies the skip to an operator's targeted redeploy", async () => {
      (loadBoxRelease as jest.Mock).mockResolvedValue(
        state({ target: release(2), direction: "none", autoMove: false, updateAvailable: false })
      );
      // The POST path never consults the registry for a skip.
      const response = await POST(request({ instanceIds: ["inst-1"] }));
      expect(response.status).toBeLessThan(500);
      expect(loadBoxRelease).not.toHaveBeenCalled();
    });
  });

  it("defers a box with an agent turn in flight: not launched, not failed, requeued first for the next tick", async () => {
    const query = fleetSelectQuery([
      { id: "inst-busy", user_id: "user_a", name: "busy", backend: "gateway", gateway_url: "https://a.example" },
      { id: "inst-idle", user_id: "user_b", name: "idle", backend: "gateway", gateway_url: "https://b.example" },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);
    mockedApplyLiveUpdate.mockImplementation(async (row) =>
      row.id === "inst-busy"
        ? {
            applied: false,
            deferred: true,
            reason: "deferred_busy",
            error: "Deferred: an agent turn is in flight (deferral 1); the next run retries",
            initiator: FLEET_SYNC,
            inFlightGate: busyGate(1),
          }
        : launched(FLEET_SYNC),
    );

    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({ requested: 2, launched: 1, failed: 0, skipped: 0, deferred: 1 });
    expect(body.data.results).toEqual(
      expect.arrayContaining([
        {
          id: "inst-busy",
          name: "busy",
          success: false,
          deferred: true,
          deferrals: 1,
          error: "deferred_busy",
        },
      ]),
    );
    // Both rows were stamped up front; only the deferred one is put back at the
    // head of the queue (NULLS FIRST) so the next tick retries it.
    expect(query.stampInMock).toHaveBeenNthCalledWith(1, "id", ["inst-busy", "inst-idle"]);
    expect(query.updateMock).toHaveBeenCalledWith({ last_sync_attempt_at: null });
    expect(query.stampInMock).toHaveBeenLastCalledWith("id", ["inst-busy"]);
    // A deferral is routine, not a failure: no failure ops event.
    expect(consoleErrorSpy.mock.calls.flat().join(" ")).not.toContain("webui redeploy launch failed");
  });

  it("reports a deferral the gate could not verify as unverified, not as a turn in flight", async () => {
    const query = fleetSelectQuery([
      { id: "inst-busy", user_id: "user_a", name: "busy", backend: "gateway", gateway_url: "https://a.example" },
      { id: "inst-unverified", user_id: "user_b", name: "unverified", backend: "gateway", gateway_url: "https://b.example" },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);
    mockedApplyLiveUpdate.mockImplementation(async (row) =>
      row.id === "inst-busy"
        ? {
            applied: false,
            deferred: true,
            reason: "deferred_busy",
            error: "Deferred: an agent turn is in flight (deferral 1); the next run retries",
            initiator: FLEET_SYNC,
            inFlightGate: busyGate(1),
          }
        : {
            applied: false,
            deferred: true,
            reason: "deferred_unverified",
            error: "Deferred: the computer could not confirm that no agent turn is running (deferral 1); the next run retries",
            initiator: FLEET_SYNC,
            inFlightGate: unverifiedGate(1),
          },
    );
    const info = jest.spyOn(log, "info");

    const response = await GET(getRequest());
    const body = await response.json();

    // Both are deferrals (requeued, not failed), counted apart.
    expect(body.data).toMatchObject({ requested: 2, launched: 0, failed: 0, deferred: 2, deferredUnverified: 1 });
    expect(body.data.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "inst-busy", deferred: true, error: "deferred_busy" }),
        expect.objectContaining({ id: "inst-unverified", deferred: true, error: "deferred_unverified" }),
      ]),
    );
    expect(query.stampInMock).toHaveBeenLastCalledWith("id", ["inst-busy", "inst-unverified"]);
    expect(info).toHaveBeenCalledWith(
      "webui redeploy deferred: agent turn in flight",
      expect.objectContaining({
        instanceId: "inst-busy",
        failureType: "webui_redeploy_deferred_busy",
        verdict: "busy",
        gateReason: "in_flight_turn",
      }),
    );
    expect(info).toHaveBeenCalledWith(
      "webui redeploy deferred: could not confirm no agent turn is running",
      expect.objectContaining({
        instanceId: "inst-unverified",
        failureType: "webui_redeploy_deferred_unverified",
        verdict: "unknown",
        gateReason: "turn_state_unknown",
        gatewayUnknown: 1,
      }),
    );
    expect(info).not.toHaveBeenCalledWith(
      "webui redeploy deferred: agent turn in flight",
      expect.objectContaining({ instanceId: "inst-unverified" }),
    );
    info.mockRestore();
  });

  it("does not requeue anything when no box was deferred", async () => {
    const query = fleetSelectQuery([
      { id: "inst-a", user_id: "user_a", name: "agent-a", backend: "webui", gateway_url: "https://a.example" },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await GET(getRequest());
    const body = await response.json();

    expect(body.data.deferred).toBe(0);
    expect(query.updateMock).not.toHaveBeenCalledWith({ last_sync_attempt_at: null });
  });

  it("stamps the fairness cursor for every selected row BEFORE redeploying", async () => {
    const query = fleetSelectQuery([
      { id: "inst-a", user_id: "user_a", name: "agent-a", backend: "webui", gateway_url: "https://a.example" },
      { id: "inst-b", user_id: "user_b", name: "agent-b", backend: "webui", gateway_url: "https://b.example" },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);
    const callOrder: string[] = [];
    query.stampInMock.mockImplementation(async () => {
      callOrder.push("stamp");
      return { error: null };
    });
    mockedApplyLiveUpdate.mockImplementation(async () => {
      callOrder.push("redeploy");
      return launched(FLEET_SYNC);
    });

    await GET(getRequest());

    expect(query.updateMock).toHaveBeenCalledWith({
      last_sync_attempt_at: expect.any(String),
    });
    // Every row the tick SELECTED is stamped — not just the ones that succeed.
    expect(query.stampInMock).toHaveBeenCalledWith("id", ["inst-a", "inst-b"]);
    // Ordering is load-bearing: stamping up-front means a tick killed at the
    // 300s ceiling still rotates the queue instead of re-selecting the same head.
    expect(callOrder).toEqual(["stamp", "redeploy", "redeploy"]);
  });

  it("advances the fairness cursor even when every redeploy FAILS (the starvation fix)", async () => {
    // The exact prod shape: rows that fail every tick. Pre-fix they kept their
    // old last_synced_at, re-sorted to the front, and held the batch forever.
    const query = fleetSelectQuery([
      { id: "dead-1", user_id: "user_a", name: "MY_FIRST_AGENT", backend: "webui", gateway_url: "https://a.example" },
      { id: "dead-2", user_id: "user_b", name: "Kappy", backend: "webui", gateway_url: "https://b.example" },
    ]);
    mockedSupabaseAdmin.from.mockReturnValue(query);
    mockedApplyLiveUpdate.mockResolvedValue({ applied: false, error: "VM not reachable over SSH" } as never);

    const response = await GET(getRequest());
    const body = await response.json();

    expect(body.data.failed).toBe(2);
    expect(body.data.launched).toBe(0);
    // The whole point: a total-failure tick STILL rotates the queue, so these
    // two go to the back and healthy boxes get the slots next tick.
    expect(query.stampInMock).toHaveBeenCalledWith("id", ["dead-1", "dead-2"]);
    expect(response.status).toBe(200);
  });

  it("keeps sweeping when the fairness-cursor stamp fails", async () => {
    // Degrades to the old re-roll-the-same-cohort behaviour rather than
    // abandoning a tick's redeploys; must be loud, not silent.
    const query = fleetSelectQuery(
      [{ id: "inst-a", user_id: "user_a", name: "agent-a", backend: "webui", gateway_url: "https://a.example" }],
      null,
      new Error("stamp exploded"),
    );
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.launched).toBe(1);
    expect(consoleErrorSpy.mock.calls.flat().join(" ")).toContain(
      "fleet-sync attempt-cursor stamp failed",
    );
  });

  it("returns an empty result set when no live instances are returned", async () => {
    const query = fleetSelectQuery([]);
    mockedSupabaseAdmin.from.mockReturnValue(query);

    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.mode).toBe("fleet-sync");
    expect(body.data.requested).toBe(0);
    expect(body.data.results).toEqual([]);
    expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
  });

  describe("auto no-fork migration sweep", () => {
    const OVERLAY_RELEASE = {
      id: "rel-overlay-1",
      image_repo: NOFORK_OVERLAY_REPO,
      version: "v0.23.5-hivra.1-1c3295b0c10d",
      digest: `sha256:${"a".repeat(64)}`,
      channel: "stable" as const,
      rollout_percent: 100,
      pilot_instance_ids: [],
      halted: false,
      halted_reason: null,
      halted_at: null,
      halted_by: null,
      notes: null,
      created_by: "ops:test",
      created_at: "2026-12-01T00:00:00Z",
      promoted_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };

    it("launches idle-gated no-fork migration without HERMES_MIGRATE_FORCE when an overlay release is offered", async () => {
      const query = fleetSelectQuery([
        {
          id: "inst-legacy-1",
          user_id: "user_a",
          name: "Legacy Box",
          status: "running",
          lifecycle_state: "active",
          backend: "gateway",
          release_channel: "stable",
          config: {},
          gateway_url: "https://legacy.example",
        },
      ]);
      mockedSupabaseAdmin.from.mockReturnValue(query);
      (loadReleases as jest.Mock).mockResolvedValue([OVERLAY_RELEASE]);
      (sshExec as jest.Mock)
        .mockResolvedValueOnce({ ok: true, stdout: "", stderr: "" })
        .mockResolvedValueOnce({ ok: true, stdout: "started\n", stderr: "" });

      const response = await GET(getRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.data.launched).toBe(1);
      expect(body.data.failed).toBe(0);
      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
      expect(sshExec).toHaveBeenCalledTimes(2);
      const launchCommand = (sshExec as jest.Mock).mock.calls[1][1] as string;
      expect(launchCommand).toContain("hermes-nofork-migrate-inst-legacy-1");
      expect(launchCommand).not.toContain("HERMES_MIGRATE_FORCE");
    });

    it("records webuiAgentImage and agentSource when guest status.json reports done", async () => {
      const query = fleetSelectQuery([
        {
          id: "inst-done-1",
          user_id: "user_a",
          name: "Migrated Box",
          status: "running",
          lifecycle_state: "active",
          backend: "gateway",
          release_channel: "stable",
          config: { existing: true },
          gateway_url: "https://done.example",
        },
      ]);
      const eqMock = jest.fn().mockResolvedValue({ error: null });
      const updateSpy = jest.fn((payload: Record<string, unknown>) => {
        if ("config" in payload) return { eq: eqMock };
        return { in: query.stampInMock };
      });
      mockedSupabaseAdmin.from.mockReturnValue({ ...query, update: updateSpy });
      (loadReleases as jest.Mock).mockResolvedValue([OVERLAY_RELEASE]);
      (sshExec as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: JSON.stringify({ state: "done", phase: "finishing", message: "ok", updatedAt: "2026-12-01T01:00:00Z" }),
        stderr: "",
      });

      const response = await GET(getRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.data.skipped).toBe(1);
      expect(body.data.failed).toBe(0);
      expect(sshExec).toHaveBeenCalledTimes(1);
      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            existing: true,
            webuiAgentImage: NOFORK_UPSTREAM_ALIAS,
            agentSource: "upstream-overlay",
          },
          last_synced_at: expect.any(String),
        }),
      );
      expect(eqMock).toHaveBeenCalledWith("id", "inst-done-1");
    });

    it("does not relaunch when migration is already running or rolled back", async () => {
      const query = fleetSelectQuery([
        {
          id: "inst-running-1",
          user_id: "user_a",
          name: "Running Box",
          status: "running",
          lifecycle_state: "active",
          backend: "gateway",
          release_channel: "stable",
          config: {},
          gateway_url: "https://running.example",
        },
        {
          id: "inst-rolled-1",
          user_id: "user_b",
          name: "Rolled Back Box",
          status: "running",
          lifecycle_state: "active",
          backend: "gateway",
          release_channel: "stable",
          config: {},
          gateway_url: "https://rolled.example",
        },
      ]);
      mockedSupabaseAdmin.from.mockReturnValue(query);
      (loadReleases as jest.Mock).mockResolvedValue([OVERLAY_RELEASE]);
      (sshExec as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          stdout: JSON.stringify({ state: "running", phase: "switching", message: "installing", updatedAt: "2026-12-01T01:00:00Z" }),
          stderr: "",
        })
        .mockResolvedValueOnce({
          ok: true,
          stdout: JSON.stringify({ state: "rolled_back", phase: "rollback", message: "health check failed", updatedAt: "2026-12-01T01:00:00Z" }),
          stderr: "",
        });

      const response = await GET(getRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.data.skipped).toBe(1);
      expect(body.data.failed).toBe(1);
      expect(body.data.launched).toBe(0);
      expect(sshExec).toHaveBeenCalledTimes(2);
      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
    });

    it("surfaces a recent refusal reason instead of blindly relaunching within cooldown", async () => {
      const query = fleetSelectQuery([
        {
          id: "inst-refused-1",
          user_id: "user_a",
          name: "Busy Box",
          status: "running",
          lifecycle_state: "active",
          backend: "gateway",
          release_channel: "stable",
          config: {},
          gateway_url: "https://busy.example",
        },
      ]);
      mockedSupabaseAdmin.from.mockReturnValue(query);
      (loadReleases as jest.Mock).mockResolvedValue([OVERLAY_RELEASE]);
      (sshExec as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: JSON.stringify({
          state: "refused",
          phase: "preflight",
          message: "the agent was active 12 minutes ago; it moves after 45 idle minutes",
          updatedAt: new Date().toISOString(),
        }),
        stderr: "",
      });

      const response = await GET(getRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.data.skipped).toBe(1);
      expect(body.data.launched).toBe(0);
      expect(body.data.results[0].error).toContain("active 12 minutes ago");
      expect(sshExec).toHaveBeenCalledTimes(1);
    });

    it("supports POST mode=status (read-only) and mode=retry (explicit retry after failure)", async () => {
      const row = {
        id: "inst-retry-1",
        user_id: "user_a",
        name: "Retry Box",
        status: "running",
        lifecycle_state: "active",
        backend: "gateway",
        release_channel: "stable",
        config: {},
        gateway_url: "https://retry.example",
      };
      mockedSupabaseAdmin.from.mockReturnValue(selectQuery([row]));
      (loadReleases as jest.Mock).mockResolvedValue([OVERLAY_RELEASE]);
      (sshExec as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: JSON.stringify({
          state: "failed",
          phase: "rollback",
          message: "changed file: models_dev_cache.etag",
          updatedAt: new Date().toISOString(),
        }),
        stderr: "",
      });

      const statusRes = await POST(request({ instanceIds: ["inst-retry-1"], mode: "status" }));
      const statusBody = await statusRes.json();
      expect(statusRes.status).toBe(200);
      expect(statusBody.data.skipped).toBe(1);
      expect(statusBody.data.results[0].error).toContain("failed: changed file: models_dev_cache.etag");
      expect(sshExec).toHaveBeenCalledTimes(1);

      (sshExec as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          stdout: JSON.stringify({
            state: "failed",
            phase: "rollback",
            message: "changed file: models_dev_cache.etag",
            updatedAt: new Date().toISOString(),
          }),
          stderr: "",
        })
        .mockResolvedValueOnce({ ok: true, stdout: "started\n", stderr: "" });

      const retryRes = await POST(request({ instanceIds: ["inst-retry-1"], mode: "retry" }));
      const retryBody = await retryRes.json();
      expect(retryRes.status).toBe(200);
      expect(retryBody.data.launched).toBe(1);
      const launchCmd = (sshExec as jest.Mock).mock.calls[2][1] as string;
      expect(launchCmd).toContain("hermes-nofork-migrate-inst-retry-1");
      expect(launchCmd).not.toContain("HERMES_MIGRATE_FORCE");
    });

    it("supports POST mode=cleanup to reclaim unused Docker/journal disk space with zero restarts", async () => {
      const row = {
        id: "inst-clean-1",
        user_id: "user_a",
        name: "Clean Box",
        status: "running",
        lifecycle_state: "active",
        backend: "gateway",
        release_channel: "stable",
        config: {},
        gateway_url: "https://clean.example",
      };
      mockedSupabaseAdmin.from.mockReturnValue(selectQuery([row]));
      (sshExec as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: "before_mb=6100 after_mb=14200 freed_mb=8100\n",
        stderr: "",
      });

      const res = await POST(request({ instanceIds: ["inst-clean-1"], mode: "cleanup" }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.launched).toBe(1);
      expect(body.data.failed).toBe(0);
      expect(body.data.results[0].detail).toBe("before_mb=6100 after_mb=14200 freed_mb=8100");
      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
      const cmd = (sshExec as jest.Mock).mock.calls[0][1] as string;
      expect(cmd).toContain('docker image prune -af --filter "until=24h"');
      expect(cmd).toContain("fstrim -a");
    });

    it("supports POST mode=grow_disk to resize scsi0 online on Proxmox and expand the guest rootfs", async () => {
      const row = {
        id: "11111111-1111-4111-8111-111111111111",
        user_id: "user_a",
        name: "Tight Box",
        status: "running",
        lifecycle_state: "active",
        backend: "gateway",
        release_channel: "stable",
        proxmox_vmid: 908,
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 908,
            hostSlug: "fixturenodea",
          },
        },
        gateway_url: "https://tight.example",
      };
      mockedSupabaseAdmin.from.mockReturnValue(selectQuery([row]));
      (runProxmoxHostScript as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: "host_disk_gb=30->50\n",
        stderr: "",
      });
      (sshExec as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: "guest_size_mb=49152 free_mb=5120->25600\n",
        stderr: "",
      });

      const res = await POST(
        request({ instanceIds: [row.id], mode: "grow_disk", targetDiskGb: 50 }),
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.launched).toBe(1);
      expect(body.data.failed).toBe(0);
      expect(body.data.results[0].detail).toBe("host_disk_gb=30->50 guest_size_mb=49152 free_mb=5120->25600");
      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
      const hostScript = (runProxmoxHostScript as jest.Mock).mock.calls[0][0] as string;
      expect(hostScript).toContain("VMID=908");
      expect(hostScript).toContain("TARGET_GB=50");
      expect(hostScript).toContain('ID8="11111111"');
      expect(hostScript).toContain('qm resize "$VMID" scsi0 "${TARGET_GB}G"');
      expect(hostScript).toContain('discard=on,aio=threads');
      const guestCmd = (sshExec as jest.Mock).mock.calls[0][1] as string;
      expect(guestCmd).toContain("lsblk -rn -o PKNAME");
      expect(guestCmd).toContain("lsblk -rn -o PARTN");
      expect(guestCmd).toContain("LC_ALL=C growpart");
      expect(guestCmd).toContain("resize2fs");
      expect(guestCmd).toContain("fstrim -a");
    });

    it("supports POST mode=diagnose to inspect guest migration state read-only", async () => {
      const row = {
        id: "inst-diag-1",
        user_id: "user_a",
        name: "Diag Box",
        status: "running",
        lifecycle_state: "active",
        backend: "gateway",
        release_channel: "stable",
        config: {},
        gateway_url: "https://diag.example",
      };
      mockedSupabaseAdmin.from.mockReturnValue(selectQuery([row]));
      (sshExec as jest.Mock).mockResolvedValueOnce({
        ok: true,
        stdout: "===DF===\n/dev/sda1 30000 20000 9000\n===COMPOSE_CONFIG===\nok\n",
        stderr: "",
      });

      const res = await POST(request({ instanceIds: ["inst-diag-1"], mode: "diagnose" }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.launched).toBe(1);
      expect(body.data.failed).toBe(0);
      expect(body.data.results[0].detail).toContain("===DF===");
      expect(mockedApplyLiveUpdate).not.toHaveBeenCalled();
      const cmd = (sshExec as jest.Mock).mock.calls[0][1] as string;
      expect(cmd).toContain("docker compose config --quiet");
      expect(cmd).not.toContain(".env");
    });
  });
});
