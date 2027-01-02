import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  RECENT_PROVISIONING_CONVERGENCE_MIN_AGE_MS,
  runRecoverStuckHivraProvisioningSweep,
  STALE_DESKTOP_PREPARE_THRESHOLD_MS,
  STUCK_PROVISIONING_THRESHOLD_MS,
} from "../recover-stuck-provisioning";
import { advanceProxmoxProvisionPoll } from "@/lib/hivra/proxmox-provision-poll";
import { reconcileBankrEnvAfterHivraBoot } from "@/lib/agent-wallets/hivra-lane";
import { logHivraAgentEvent } from "@/lib/hivra/agent-events";
import { captureHivraAgentComputerReady } from "@/lib/hivra/agent-ready-telemetry";
import { deleteBoxTunnel } from "@/lib/services/cloudflare-tunnel";
import {
  hivraPrivateAccessAuthority,
  prepareHivraTailscaleForDelete,
  type HivraPrivateAccessAgentRow,
} from "@/lib/hivra/tailscale-private-access";
import {
  checkHivraAgentRecoveryAuthority,
  resolveHivraAgentExecutionContext,
  resolveHivraAgentTeardownExecutionContext,
} from "@/lib/hivra/agent-execution-context";
import {
  checkpointHivraAgentOperation,
  completeHivraAgentDelete,
  completeHivraAgentOperation,
  completeHivraAgentRunning,
  continueHivraAgentOperation,
  continueHivraAgentResizeOperation,
  claimHivraAgentOperationRecovery,
  persistHivraAgentProvisionIdentity,
  releaseHivraAgentOperation,
  requestHivraAgentDelete,
} from "@/lib/hivra/agent-operation-store";
import {
  resolveProxmoxTargetConfiguration,
  runProxmoxHostScript,
} from "@/lib/services/proxmox-instance-service";
import { supabaseAdmin } from "@/lib/supabase";
import {
  abandonDesktopPrepare,
  cancelUndispatchedDesktopPrepare,
  completeDesktopPrepare,
} from "@/lib/remote-computers/desktop-prepare-operation";

jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

const mockMarkAgentAwake = jest.fn();
jest.mock("@/lib/hivra/sleep-aware", () => ({
  markAgentAwake: (...args: unknown[]) => mockMarkAgentAwake(...args),
}));

jest.mock("@/lib/hivra/agent-events", () => ({
  logHivraAgentEvent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/hivra/agent-ready-telemetry", () => ({
  captureHivraAgentComputerReady: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/agent-wallets/hivra-lane", () => ({
  reconcileBankrEnvAfterHivraBoot: jest.fn(),
}));

jest.mock("@/lib/services/cloudflare-tunnel", () => ({
  deleteBoxTunnel: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/hivra/tailscale-private-access", () => ({
  ...jest.requireActual("@/lib/hivra/tailscale-private-access"),
  prepareHivraTailscaleForDelete: jest.fn(),
}));

jest.mock("@/lib/services/proxmox-instance-service", () => ({
  resolveProxmoxTargetConfiguration: jest.fn(),
  runProxmoxHostScript: jest.fn(),
}));

jest.mock("@/lib/hivra/agent-execution-context", () => ({
  checkHivraAgentRecoveryAuthority: jest.fn(),
  resolveHivraAgentExecutionContext: jest.fn(),
  resolveHivraAgentTeardownExecutionContext: jest.fn(),
  hivraAgentProvisionLogPath: (context: { paths: { logDirectory: string; provisionLogPrefix: string } }, vmid: number) =>
    `${context.paths.logDirectory}/${context.paths.provisionLogPrefix}${vmid}.log`,
  hivraAgentProvisionSecretPath: (_context: { kind: string }, vmid: number) =>
    `/var/lib/hivra/provision-results/${vmid}.secret`,
  hivraAgentStartLogPath: (context: { paths: { logDirectory: string; startLogPrefix: string } }, vmid: number) =>
    `${context.paths.logDirectory}/${context.paths.startLogPrefix}${vmid}.log`,
}));

jest.mock("@/lib/hivra/agent-operation-store", () => ({
  checkpointHivraAgentOperation: jest.fn(),
  completeHivraAgentDelete: jest.fn(),
  completeHivraAgentOperation: jest.fn(),
  completeHivraAgentRunning: jest.fn(),
  continueHivraAgentOperation: jest.fn(),
  continueHivraAgentResizeOperation: jest.fn(),
  claimHivraAgentOperationRecovery: jest.fn(),
  persistHivraAgentProvisionIdentity: jest.fn(),
  releaseHivraAgentOperation: jest.fn(),
  requestHivraAgentDelete: jest.fn(),
}));

jest.mock("@/lib/remote-computers/desktop-prepare-operation", () => ({
  DESKTOP_PREPARE_KIND: "desktop_prepare",
  abandonDesktopPrepare: jest.fn(),
  cancelUndispatchedDesktopPrepare: jest.fn(),
  completeDesktopPrepare: jest.fn(),
}));

jest.mock("@/lib/hivra/proxmox-provision-poll", () => ({
  advanceProxmoxProvisionPoll: jest.fn(),
}));

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: require("@/test-utils/supabase").createSupabaseMock().admin }));;

const AGENT_ID = "00000000-0000-4000-8000-000000001028";

interface RecordedUpdate {
  fields: Record<string, unknown>;
  filters: Array<[string, unknown]>;
}

function buildStuckRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: AGENT_ID,
    user_id: "user_42",
    type: "claude-code",
    computer_profile: null,
    computer_substrate: "proxmox-kvm",
    status: "provisioning",
    vmid: 1093,
    ip: "10.250.20.93",
    proxmox_host: "fixturenode21",
    deployment_mode: "hivra-managed",
    infrastructure_connection_id: null,
    deployment_target_id: null,
    infrastructure_connection_revision: null,
    infrastructure_binding_token_hash: "b".repeat(64),
    infrastructure_binding_token_enforced: true,
    cf_tunnel_id: "cf-tunnel-1",
    cf_hostname: "box-fixturecase01.hermesos.cloud",
    chat_url: null,
    api_token: "a".repeat(64),
    provisioned_at: null,
    desired_state: "running",
    operation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    operation_kind: "provision",
    operation_started_at: "2026-06-07T09:38:17Z",
    operation_payload: null,
    allocation_operation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    created_at: "2026-06-07T09:38:17Z",
    ...overrides,
  };
}

const READY_MARKER =
  `{"vmid":1093,"ip":"10.250.20.93","cores":2,"mem_mb":4096,"agent_kind":"claude","api_token":"${"a".repeat(64)}","chat_url":"https://box-fixturecase01.hermesos.cloud","ready":true}`;

describe("runRecoverStuckHivraProvisioningSweep", () => {
  const mockedFrom = (supabaseAdmin as unknown as { from: jest.Mock }).from;
  const mockedRunScript = runProxmoxHostScript as jest.MockedFunction<typeof runProxmoxHostScript>;
  const mockedResolveTarget = resolveProxmoxTargetConfiguration as jest.MockedFunction<
    typeof resolveProxmoxTargetConfiguration
  >;
  const mockedLogEvent = logHivraAgentEvent as jest.MockedFunction<typeof logHivraAgentEvent>;
  const mockedCaptureReady = captureHivraAgentComputerReady as jest.MockedFunction<
    typeof captureHivraAgentComputerReady
  >;
  const mockedResolveContext = resolveHivraAgentExecutionContext as jest.MockedFunction<
    typeof resolveHivraAgentExecutionContext
  >;
  const mockedCheckRecoveryAuthority = checkHivraAgentRecoveryAuthority as jest.MockedFunction<
    typeof checkHivraAgentRecoveryAuthority
  >;
  const mockedResolveTeardownContext = resolveHivraAgentTeardownExecutionContext as jest.MockedFunction<
    typeof resolveHivraAgentTeardownExecutionContext
  >;
  const mockedCompleteRunning = completeHivraAgentRunning as jest.MockedFunction<
    typeof completeHivraAgentRunning
  >;
  const mockedCheckpointOperation = checkpointHivraAgentOperation as jest.MockedFunction<
    typeof checkpointHivraAgentOperation
  >;
  const mockedCompleteOperation = completeHivraAgentOperation as jest.MockedFunction<
    typeof completeHivraAgentOperation
  >;
  const mockedContinueOperation = continueHivraAgentOperation as jest.MockedFunction<
    typeof continueHivraAgentOperation
  >;
  const mockedContinueResizeOperation = continueHivraAgentResizeOperation as jest.MockedFunction<
    typeof continueHivraAgentResizeOperation
  >;
  const mockedPersistIdentity = persistHivraAgentProvisionIdentity as jest.MockedFunction<
    typeof persistHivraAgentProvisionIdentity
  >;
  const mockedClaimRecovery = claimHivraAgentOperationRecovery as jest.MockedFunction<
    typeof claimHivraAgentOperationRecovery
  >;
  const mockedReleaseOperation = releaseHivraAgentOperation as jest.MockedFunction<
    typeof releaseHivraAgentOperation
  >;
  const mockedRequestDelete = requestHivraAgentDelete as jest.MockedFunction<
    typeof requestHivraAgentDelete
  >;
  const mockedCompleteDelete = completeHivraAgentDelete as jest.MockedFunction<
    typeof completeHivraAgentDelete
  >;
  const mockedPreparePrivateAccess = prepareHivraTailscaleForDelete as jest.MockedFunction<
    typeof prepareHivraTailscaleForDelete
  >;
  const mockedReconcileWallet = reconcileBankrEnvAfterHivraBoot as jest.MockedFunction<
    typeof reconcileBankrEnvAfterHivraBoot
  >;
  const mockedAdvancePoll = advanceProxmoxProvisionPoll as jest.MockedFunction<
    typeof advanceProxmoxProvisionPoll
  >;
  const realFetch = global.fetch;
  let updates: RecordedUpdate[];
  let singleResultFactory: ((filters: Array<[string, unknown]>) => Record<string, unknown> | null) | null;

  function installSupabase(
    rows: Array<Record<string, unknown>>,
    opts: {
      updateMatches?: boolean;
      privateAccess?: { data: { authority: unknown } | null; error: { message: string } | null };
    } = {},
  ) {
    // Guarded updates (.eq("status","provisioning")) report the rows they
    // actually flipped via .select(). updateMatches=false simulates losing the
    // race to a concurrent poll: the update lands on zero rows.
    const updateMatches = opts.updateMatches !== false;
    updates = [];
    mockedFrom.mockImplementation((table) => {
      const filters: Array<[string, unknown]> = [];
      let updateFields: Record<string, unknown> | null = null;
      let candidateLimit = Infinity;
      let excludesFolderRecovery = false;
      let excludesOmarchyRefresh = false;
      let excludesDesktopPrepare = false;
      let requiresOperationId = false;
      let gteStartedAt: string | null = null;
      let lteStartedAt: string | null = null;
      let ltStartedAt: string | null = null;
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = jest.fn(self);
      chain.is = jest.fn((col: string, val: unknown) => {
        filters.push([col, val]);
        return chain;
      });
      chain.not = jest.fn((col: string, op: string, val: unknown) => {
        if (col === "operation_kind") {
          expect([op, val]).toEqual(["in", "(desktop_prepare,agent_attach,agent_access_change,agent_detach,sleep,wake)"]);
          excludesDesktopPrepare = true;
          return chain;
        }
        if (col === "operation_id" && op === "is" && val === null) {
          requiresOperationId = true;
          return chain;
        }
        filters.push([`${col}:${op}`, val]);
        return chain;
      });
      chain.lt = jest.fn((col: string, val: string) => {
        if (col === "operation_started_at") ltStartedAt = val;
        return chain;
      });
      chain.gte = jest.fn((col: string, val: string) => {
        if (col === "operation_started_at") gteStartedAt = val;
        return chain;
      });
      chain.lte = jest.fn((col: string, val: string) => {
        if (col === "operation_started_at") lteStartedAt = val;
        return chain;
      });
      chain.neq = jest.fn(self);
      chain.order = jest.fn(self);
      chain.or = jest.fn((filter: string) => {
        if (filter === "computer_profile.is.null,computer_profile.eq.ubuntu-desktop") return chain;
        if (filter === "computer_substrate.is.null,computer_substrate.eq.proxmox-kvm") return chain;
        if (filter === "operation_payload->>stage.is.null,operation_payload->>stage.neq.prepared_omarchy_refresh") { excludesOmarchyRefresh = true; return chain; }
        expect(filter).toBe("operation_kind.neq.restore,operation_payload->>folderRecoveryId.is.null");
        excludesFolderRecovery = true;
        return chain;
      });
      chain.limit = jest.fn((limit: number) => { candidateLimit = limit; return chain; });
      chain.eq = jest.fn((col: string, val: unknown) => {
        filters.push([col, val]);
        return chain;
      });
      chain.update = jest.fn((fields: Record<string, unknown>) => {
        updateFields = fields;
        return chain;
      });
      chain.single = jest.fn(() =>
        Promise.resolve({ data: singleResultFactory ? singleResultFactory(filters) : null, error: null }));
      chain.maybeSingle = jest.fn(async () => {
        expect(table).toBe("hivra_private_access_connections");
        expect(filters).toEqual([["agent_id", rows[0].id], ["user_id", rows[0].user_id]]);
        return opts.privateAccess ?? { data: null, error: null };
      });
      chain.then = (resolve: (v: unknown) => unknown) => {
        if (updateFields) {
          updates.push({ fields: updateFields, filters });
          const idFilter = filters.find(([col]) => col === "id");
          return resolve({
            data: updateMatches ? [{ id: idFilter?.[1] ?? null }] : [],
            error: null,
          });
        }
        if (gteStartedAt !== null && lteStartedAt !== null) {
          // The recent closed-tab convergence pass: only rows inside [cutoffIso, now - 30s].
          const minMs = Date.parse(gteStartedAt);
          const maxMs = Date.parse(lteStartedAt);
          const recentRows = rows.filter((row) => {
            if (row.status !== "provisioning" || row.operation_kind !== "provision" || row.vmid == null) return false;
            const startedMs = Date.parse(String(row.operation_started_at ?? ""));
            return Number.isFinite(startedMs) && startedMs >= minMs && startedMs <= maxMs;
          });
          return resolve({ data: recentRows.slice(0, candidateLimit), error: null });
        }
        if (filters.some(([col, val]) => col === "operation_kind" && val === "desktop_prepare")) {
          // The dedicated desktop preparation pass: exact kind, Ubuntu desktops only.
          const prepareRows = rows.filter(row => row.operation_kind === "desktop_prepare"
            && row.type === "linux-desktop" && (row.computer_profile ?? "ubuntu-desktop") === "ubuntu-desktop");
          return resolve({ data: prepareRows.slice(0, candidateLimit), error: null });
        }
        if (filters.some(([col, val]) => col === "operation_id" && val === null)) {
          // The orphaned delete-intent pass: no lease, still marked for deletion.
          const orphanRows = rows.filter(row => row.operation_id == null
            && row.desired_state === "deleted" && row.status !== "deleted");
          return resolve({ data: orphanRows.slice(0, candidateLimit), error: null });
        }
        const eligible = (requiresOperationId ? rows.filter(row => row.operation_id != null) : rows)
          .filter((row) => {
            if (!ltStartedAt) return true;
            const startedMs = Date.parse(String(row.operation_started_at ?? ""));
            const cutoffMs = Date.parse(ltStartedAt);
            // Existing stuck tests pass historical rows; exclude rows explicitly created inside the recent window.
            return !Number.isFinite(startedMs) || startedMs < cutoffMs;
          })
          .filter(row => !excludesDesktopPrepare || !["desktop_prepare", "agent_attach", "agent_access_change", "agent_detach"]
            .includes(String(row.operation_kind)));
        const candidates = excludesFolderRecovery ? eligible.filter((row) => row.operation_kind !== "restore"
          || (row.operation_payload as Record<string, unknown> | null)?.folderRecoveryId == null) : eligible;
        const refreshFiltered = excludesOmarchyRefresh ? candidates.filter(row => (row.operation_payload as Record<string, unknown> | null)?.stage !== "prepared_omarchy_refresh") : candidates;
        return resolve({ data: refreshFiltered.slice(0, candidateLimit), error: null });
      };
      return chain;
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    singleResultFactory = null;
    mockedResolveTarget.mockReturnValue({ id: "fixturenode21", env: {} } as ReturnType<
      typeof resolveProxmoxTargetConfiguration
    >);
    mockedResolveContext.mockResolvedValue({
      kind: "managed",
      provisionerChannel: "default",
      host: "fixturenode21",
      env: { PROXMOX_VMID_START: "1000", PROXMOX_VMID_END: "1200" },
      paths: {
        provisionerDirectory: "/root/hivra-provisioner",
        logDirectory: "/root",
        provisionLogPrefix: "hivra-prov-",
        startLogPrefix: "hivra-start-",
        storage: "local-lvm",
        vmSshKeyPath: null,
      },
      infrastructureBindingTag: `hivra-bind-${"b".repeat(32)}`,
      infrastructureBindingTagEnforced: true,
    });
    mockedResolveTeardownContext.mockImplementation(mockedResolveContext);
    mockedCheckRecoveryAuthority.mockResolvedValue({ ok: true, stdout: "", stderr: "" });
    mockedCompleteRunning.mockResolvedValue(true);
    mockedCheckpointOperation.mockResolvedValue(true);
    mockedCompleteOperation.mockResolvedValue(true);
    mockedContinueOperation.mockResolvedValue(true);
    mockedContinueResizeOperation.mockResolvedValue(true);
    mockedPersistIdentity.mockResolvedValue(true);
    mockedClaimRecovery.mockResolvedValue(true);
    mockedReleaseOperation.mockResolvedValue(true);
    mockedRequestDelete.mockResolvedValue("pending");
    mockedCompleteDelete.mockResolvedValue(true);
    mockedPreparePrivateAccess.mockResolvedValue({ ok: true, disposition: "guest_logged_out" });
    mockedReconcileWallet.mockReset().mockResolvedValue({ status: "skipped" });
    global.fetch = jest.fn().mockRejectedValue(new Error("no network in tests"));
  });

  it("starts evidence-only reconciliation after the normal launch window", () => {
    expect(STUCK_PROVISIONING_THRESHOLD_MS).toBe(10 * 60 * 1000);
  });

  it("excludes prepared Omarchy refreshes before the candidate cap so they cannot enter legacy recovery", async () => {
    installSupabase([...Array.from({length:12}, (_,i) => buildStuckRow({id:`refresh-${i}`,computer_profile:"omarchy",operation_payload:{stage:"prepared_omarchy_refresh"}})), buildStuckRow()]);
    mockedClaimRecovery.mockResolvedValue(false);
    const summary=await runRecoverStuckHivraProvisioningSweep();
    expect(summary.scanned).toBe(1);expect(summary.results[0].agentId).toBe(AGENT_ID);
    const query=mockedFrom.mock.results[0].value;
    expect(query.or).toHaveBeenCalledWith("operation_payload->>stage.is.null,operation_payload->>stage.neq.prepared_omarchy_refresh");
    expect(query.or.mock.invocationCallOrder.at(-1)).toBeLessThan(query.limit.mock.invocationCallOrder[0]);
  });

  it("includes target-bound rows so owner-scoped portable recovery can reconcile them", async () => {
    installSupabase([]);

    await runRecoverStuckHivraProvisioningSweep();

    // Only the stale-lease query must stay .is-free so null provider fields
    // still reach owner-scoped recovery; the orphaned-delete pass below it
    // legitimately uses .is("operation_id", null).
    expect(mockedFrom.mock.results[0].value?.is?.mock?.calls?.length ?? 0).toBe(0);
    const query = mockedFrom.mock.results[0].value;
    expect(query.select).toHaveBeenCalledWith(expect.stringContaining("operation_id"));
    expect(query.select).toHaveBeenCalledWith(expect.stringContaining("allocation_operation_id"));
    expect(query.select).toHaveBeenCalledWith(expect.stringContaining("infrastructure_binding_token_hash"));
    expect(query.not).toHaveBeenCalledWith("operation_id", "is", null);
    expect(query.eq).not.toHaveBeenCalledWith("status", "provisioning");
    expect(query.lt).toHaveBeenCalledWith("operation_started_at", expect.any(String));
    expect(query.lt).not.toHaveBeenCalledWith("created_at", expect.anything());
  });

  it("checks owner-bound SSH authority, then claims the exact stale lease before any provider probe", async () => {
    installSupabase([buildStuckRow()]);
    mockedClaimRecovery.mockResolvedValue(false);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 0, skipped: 1 });
    expect(mockedClaimRecovery).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expectedOperationStartedAt: "2026-06-07T09:38:17Z",
    }));
    expect(mockedCheckRecoveryAuthority).toHaveBeenCalledWith(expect.objectContaining({
      infrastructureBindingTag: `hivra-bind-${"b".repeat(32)}`,
    }));
    expect(mockedCheckRecoveryAuthority.mock.invocationCallOrder[0]).toBeLessThan(
      mockedClaimRecovery.mock.invocationCallOrder[0],
    );
    expect(mockedRunScript).not.toHaveBeenCalled();
  });

  it("does not renew a stale lease when owner-bound credentials cannot be resolved", async () => {
    installSupabase([buildStuckRow({
      deployment_mode: "self-managed",
      proxmox_host: "hivra-self-managed",
      infrastructure_connection_id: "11111111-1111-4111-8111-111111111111",
      deployment_target_id: "22222222-2222-4222-8222-222222222222",
      infrastructure_connection_revision: 7,
    })]);
    mockedResolveTeardownContext.mockRejectedValue(new Error("credential decrypt failed"));

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 0, skipped: 1 });
    expect(mockedCheckRecoveryAuthority).not.toHaveBeenCalled();
    expect(mockedClaimRecovery).not.toHaveBeenCalled();
    expect(mockedRunScript).not.toHaveBeenCalled();
  });

  it("does not renew a stale lease when the exact owner-bound SSH authority is unusable", async () => {
    installSupabase([buildStuckRow({
      deployment_mode: "self-managed",
      proxmox_host: "hivra-self-managed",
      infrastructure_connection_id: "11111111-1111-4111-8111-111111111111",
      deployment_target_id: "22222222-2222-4222-8222-222222222222",
      infrastructure_connection_revision: 7,
    })]);
    mockedCheckRecoveryAuthority.mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "Permission denied (publickey)",
      error: "ssh failed",
    });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 0, skipped: 1 });
    expect(mockedCheckRecoveryAuthority).toHaveBeenCalledTimes(1);
    expect(mockedClaimRecovery).not.toHaveBeenCalled();
    expect(mockedRunScript).not.toHaveBeenCalled();
  });

  it.each(["start", "restart"])(
    "releases a pre-transition stale %s lease when the operation receipt never landed and provider state is unchanged",
    async (operationKind) => {
      installSupabase([buildStuckRow({
        status: "running",
        operation_kind: operationKind,
        allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      })]);
      mockedRunScript.mockResolvedValue({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ scanned: 1, skipped: 1 });
      expect(mockedCompleteOperation).toHaveBeenCalledWith(expect.objectContaining({
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        expectedDesiredState: "running",
        status: "running",
      }));
      expect(mockedCompleteRunning).not.toHaveBeenCalled();
    },
  );

  it("continues a pre-transition restart lease before accepting its exact start-log result", async () => {
    installSupabase([buildStuckRow({
      status: "running",
      operation_kind: "restart",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT match",
        `HIVRA_RECOVERY_MARKER ${READY_MARKER}`,
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1 });
    expect(mockedContinueOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      status: "provisioning",
    }));
    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({
      operationKind: "restart",
    }));
  });

  it("settles a stale start with a matching receipt but no healthy result from exact locked VM state", async () => {
    installSupabase([buildStuckRow({
      status: "provisioning",
      operation_kind: "start",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT match",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 1, skipped: 0 });
    expect(mockedCompleteOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expectedDesiredState: "running",
      status: "running",
    }));
    expect(mockedRunScript.mock.calls[0][0]).toContain("/run/lock/hivra-allocation.lock");
  });

  it("recovers a legacy cpu/ram-only resize with pinned maxima through the atomic envelope CAS", async () => {
    installSupabase([buildStuckRow({
      status: "running",
      operation_kind: "resize",
      operation_payload: { cpu: 2, ram: 4 },
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1 });
    expect(mockedContinueResizeOperation).toHaveBeenCalledWith(expect.objectContaining({
      status: "provisioning", cpu: 2, ram: 4, maximumCpu: 2, maximumRam: 4,
    }));
    expect(mockedContinueOperation).not.toHaveBeenCalled();
  });

  it("settles a stale resize with a matching receipt but no healthy result from exact provider configuration", async () => {
    installSupabase([buildStuckRow({
      status: "provisioning",
      operation_kind: "resize",
      operation_payload: { cpu: 2, ram: 4 },
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT match",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 1, skipped: 0 });
    expect(mockedContinueResizeOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "provisioning",
      cpu: 2, ram: 4, maximumCpu: 2, maximumRam: 4,
    }));
  });

  it("recovers an explicit resize only from its exact maximum and persists all four values atomically", async () => {
    installSupabase([buildStuckRow({
      status: "provisioning",
      operation_kind: "resize",
      operation_payload: { cpu: 2, ram: 4, maximumCpu: 4, maximumRam: 8 },
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 4 4 8192 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1 });
    expect(mockedContinueResizeOperation).toHaveBeenCalledWith(expect.objectContaining({
      cpu: 2, ram: 4, maximumCpu: 4, maximumRam: 8,
    }));
    expect(mockedCompleteOperation).toHaveBeenCalledWith(expect.not.objectContaining({ cpu: expect.anything() }));
  });

  it("converges a stale stop lease from exact stopped provider state", async () => {
    installSupabase([buildStuckRow({
      status: "running",
      desired_state: "stopped",
      operation_kind: "stop",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS stopped",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1 });
    expect(mockedCompleteOperation).toHaveBeenCalledWith(expect.objectContaining({
      expectedDesiredState: "stopped",
      status: "stopped",
    }));
  });

  it("puts a napping or hibernated agent's sleep record back to awake when its stale stop converges", async () => {
    mockMarkAgentAwake.mockResolvedValue(true);
    installSupabase([buildStuckRow({
      status: "running",
      desired_state: "stopped",
      operation_kind: "stop",
      sleep_state: "napping",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: ["HIVRA_RECOVERY_VM exists", "HIVRA_RECOVERY_VM_STATUS stopped", "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match", "HIVRA_RECOVERY_OPERATION_RECEIPT missing", ""].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    await runRecoverStuckHivraProvisioningSweep();
    expect(mockMarkAgentAwake).toHaveBeenCalledWith(AGENT_ID);
  });

  it("leaves the sleep record alone when a stale stop found the computer still running", async () => {
    installSupabase([buildStuckRow({
      status: "running",
      desired_state: "stopped",
      operation_kind: "stop",
      sleep_state: "napping",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: ["HIVRA_RECOVERY_VM exists", "HIVRA_RECOVERY_VM_STATUS running", "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match", "HIVRA_RECOVERY_OPERATION_RECEIPT missing", ""].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    await runRecoverStuckHivraProvisioningSweep();
    expect(mockMarkAgentAwake).not.toHaveBeenCalled();
  });

  // An attached agent's steps (design 5.5) hold the computer's lease until the
  // attach worker records their own receipt; this sweep never touches them.
  it.each(["folder", "desktop_prepare", "agent_attach", "agent_access_change", "agent_detach"])("does not let twelve old %s journals starve an unrelated recoverable lifecycle operation", async kind => {
    const folderRows = Array.from({ length: 12 }, (_, index) => buildStuckRow({
      id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
      operation_kind: kind === "folder" ? "restore" : kind,
      operation_payload: kind === "folder" ? { folderRecoveryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } : {},
      operation_started_at: "2026-06-01T00:00:00Z",
    }));
    installSupabase([...folderRows, buildStuckRow({ status: "running", desired_state: "stopped",
      operation_kind: "stop", allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })]);
    mockedRunScript.mockResolvedValue({ ok: true, stderr: "", stdout: [
      "HIVRA_RECOVERY_VM exists", "HIVRA_RECOVERY_VM_STATUS stopped", "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
      "HIVRA_RECOVERY_OWNERSHIP match", "HIVRA_RECOVERY_OPERATION_RECEIPT missing", "",
    ].join("\n") } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    const summary = await runRecoverStuckHivraProvisioningSweep();
    expect(summary).toMatchObject({ scanned: 1, recovered: 1, skipped: 0 });
    expect(mockedCompleteOperation).toHaveBeenCalledWith(expect.objectContaining({ agentId: AGENT_ID, status: "stopped" }));
    expect(mockedRunScript).toHaveBeenCalledTimes(1);
  });

  it.each(["start", "stop", "restart", "resize"])(
    "releases a delete-superseded %s lease only after FD8 and exact provider ownership evidence",
    async (operationKind) => {
      installSupabase([buildStuckRow({
        status: operationKind === "stop" ? "running" : "provisioning",
        desired_state: "deleted",
        operation_kind: operationKind,
        operation_payload: operationKind === "resize" ? { cpu: 2, ram: 4 } : null,
        allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      })]);
      mockedRunScript.mockResolvedValue({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT match",
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ scanned: 1, skipped: 1 });
      expect(mockedRunScript.mock.calls[0][0]).toContain("/run/lock/hivra-allocation.lock");
      expect(mockedRunScript.mock.calls[0][0]).toContain(`hivra-bind-${"b".repeat(32)}`);
      expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        markError: false,
      }));
    },
  );

  it("retains a delete-superseded lifecycle lease when provider ownership is not exact", async () => {
    installSupabase([buildStuckRow({
      desired_state: "deleted",
      operation_kind: "restart",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP mismatch",
        "HIVRA_RECOVERY_OPERATION_RECEIPT match",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, skipped: 1 });
    expect(mockedReleaseOperation).not.toHaveBeenCalled();
  });

  it("does not persist or delete a warm launch without the exact post-retag receipt", async () => {
    const generation = "11111111-1111-4111-8111-111111111111";
    installSupabase([buildStuckRow({
      type: "hermes", managed_provisioner_channel: "canary", vmid: null, ip: null,
      allocation_operation_id: null, desired_state: "deleted",
      operation_payload: { stage: "hermes_standby_allocation", hermes_standby_generation: generation },
    })]);
    mockedRunScript.mockResolvedValue({ ok: false, stdout: "", stderr: "warm receipt missing" });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, skipped: 1 });
    const probe = mockedRunScript.mock.calls[0][0];
    expect(probe).toContain(".warm-claimed");
    expect(probe).toContain(`generation=${generation}`);
    expect(probe).toContain(`hivra-bind-${"b".repeat(32)}`);
    expect(probe).not.toContain(".selected");
    expect(spawnSync("bash", ["-n"], { input: probe }).status).toBe(0);
    expect(mockedPersistIdentity).not.toHaveBeenCalled();
    expect(mockedCompleteDelete).not.toHaveBeenCalled();
  });

  it("retries and completes a stale delete only after provider and storage absence are verified", async () => {
    installSupabase([buildStuckRow({
      status: "stopped",
      desired_state: "deleted",
      operation_kind: "delete",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERED_DELETE_OK 1093\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ cancelled: 1 });
    expect(mockedRunScript).toHaveBeenCalledWith(
      expect.stringContaining("VM volumes remain after delete reconciliation"),
      expect.any(Object),
      expect.any(Object),
    );
    const cleanup = mockedRunScript.mock.calls[0][0];
    expect(cleanup).toContain("operation-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.selected");
    expect(cleanup).not.toContain("operation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.selected");
    expect(mockedCompleteDelete).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    }));
    expect(mockedPreparePrivateAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: AGENT_ID, operation_kind: "delete", computer_substrate: "proxmox-kvm" }),
      expect.objectContaining({ infrastructureBindingTagEnforced: true }),
    );
  });

  it.each([
    { connection: "absent", receipt: true, triesRelease: true, cancelled: 1, checksLogout: false },
    { connection: "absent", receipt: false, triesRelease: true, cancelled: 0, checksLogout: false },
    { connection: "mismatched", receipt: true, triesRelease: true, cancelled: 1, checksLogout: false },
    { connection: "matching", receipt: true, triesRelease: false, cancelled: 0, checksLogout: true },
    { connection: "unverified", receipt: true, triesRelease: false, cancelled: 0, checksLogout: false },
  ])("handles stale prepared delete with $connection private-access authority and release receipt=$receipt", async ({
    connection, receipt, triesRelease, cancelled, checksLogout,
  }) => {
    const prior = { ...process.env };
    process.env.HIVRA_MANAGED_PROVISIONER_CHANNEL = "canary";
    process.env.HIVRA_CANARY_PREPARED_COMPUTERS_JSON = JSON.stringify({
      windows: { host: "node-b", node: "node-b", vmid: 2098, ip: "10.240.20.98", claim: "00000000-0000-4000-8000-000000001005" },
    });
    process.env.PROXMOX_NODE_B_SSH_HOST = "198.51.100.11";
    process.env.PROXMOX_NODE_B_SSH_USER = "root";
    try {
      (resolveProxmoxTargetConfiguration as jest.Mock).mockReturnValue({ env: { SLOT: "node-b" } });
      const row = buildStuckRow({
        type: "linux-desktop", computer_profile: "windows", managed_provisioner_channel: "canary",
        proxmox_host: "node-b", vmid: 2098, ip: "10.240.20.98",
        status: "stopped", desired_state: "deleted", operation_kind: "delete", allocation_operation_id: null,
      });
      const authority = hivraPrivateAccessAuthority(row as HivraPrivateAccessAgentRow);
      installSupabase([row], {
        privateAccess: {
          data: connection === "matching" ? { authority } : connection === "mismatched" ? {
            authority: { ...authority, vmid: 2099 },
          } : null,
          error: connection === "unverified" ? { message: "Database unavailable" } : null,
        },
      });
      mockedRunScript.mockResolvedValue({
        ok: true, stdout: receipt ? "HIVRA_PREPARED_BINDING_RELEASED\n" : "", stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
      mockedPreparePrivateAccess.mockResolvedValue({
        ok: false, disposition: "unconfirmed", failureCode: "binding_unavailable",
      });

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ cancelled, skipped: 1 - cancelled });
      const scripts = mockedRunScript.mock.calls.map(([script]) => script);
      expect(scripts.some((script) => script.includes("HIVRA_PREPARED_BINDING_RELEASED"))).toBe(triesRelease);
      expect(scripts.some((script) => script.includes("qm destroy"))).toBe(false);
      expect(mockedCompleteDelete).toHaveBeenCalledTimes(cancelled);
      expect(mockedPreparePrivateAccess).toHaveBeenCalledTimes(Number(checksLogout));
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
      Object.assign(process.env, prior);
    }
  });

  it("keeps a stale prepared delete whose slot is not configured here", async () => {
    installSupabase([buildStuckRow({
      type: "linux-desktop", computer_profile: "windows", proxmox_host: "node-b", vmid: 2098, ip: "10.240.20.98",
      status: "stopped", desired_state: "deleted", operation_kind: "delete", allocation_operation_id: null,
    })]);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ skipped: 1 });
    expect(mockedRunScript.mock.calls.some(([script]) => script.includes("qm destroy"))).toBe(false);
    expect(mockedCompleteDelete).not.toHaveBeenCalled();
  });

  it("retains a stale delete when exact-bound private-access logout is unconfirmed", async () => {
    installSupabase([buildStuckRow({
      status: "stopped",
      desired_state: "deleted",
      operation_kind: "delete",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    })]);
    mockedPreparePrivateAccess.mockResolvedValue({
      ok: false, disposition: "unconfirmed", failureCode: "guest_unreachable",
    });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, skipped: 1 });
    expect(mockedRunScript).not.toHaveBeenCalledWith(
      expect.stringContaining("VM volumes remain after delete reconciliation"),
      expect.any(Object),
      expect.any(Object),
    );
    expect(mockedCompleteDelete).not.toHaveBeenCalled();
  });

  it("re-claims and finishes a delete whose intent survived its provider lease", async () => {
    const orphanRow = buildStuckRow({
      status: "stopped",
      desired_state: "deleted",
      operation_id: null,
      operation_kind: null,
      operation_started_at: null,
      operation_payload: null,
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });
    installSupabase([orphanRow]);
    let reclaimOperationId: string | null = null;
    mockedRequestDelete.mockImplementation(({ operationId }) => {
      reclaimOperationId = operationId;
      return Promise.resolve("claimed");
    });
    singleResultFactory = () => ({
      ...orphanRow,
      operation_id: reclaimOperationId,
      operation_kind: "delete",
      operation_started_at: "2026-11-15T19:12:00Z",
      desired_state: "deleted",
    });
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERED_DELETE_OK 1093\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ cancelled: 1 });
    expect(mockedRequestDelete).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user_42",
      agentId: AGENT_ID,
    }));
    expect(mockedClaimRecovery).not.toHaveBeenCalled();
    expect(mockedCompleteDelete).toHaveBeenCalledWith(expect.objectContaining({
      operationId: reclaimOperationId,
    }));
  });

  it("ignores a lease-free row that carries no delete intent", async () => {
    installSupabase([buildStuckRow({
      status: "stopped",
      desired_state: "running",
      operation_id: null,
      operation_kind: null,
      operation_started_at: null,
      operation_payload: null,
    })]);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 0 });
    expect(mockedRequestDelete).not.toHaveBeenCalled();
  });

  it("recovers a provider coordinate from the exact persistent operation intent before probing it", async () => {
    installSupabase([buildStuckRow({ vmid: null, ip: null, allocation_operation_id: null })]);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: "HIVRA_RECOVERY_INTENT 1093 10.250.20.93\n",
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>)
      .mockResolvedValueOnce({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
          `HIVRA_RECOVERY_MARKER ${READY_MARKER}`,
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(mockedPersistIdentity).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      vmid: 1093,
      ip: "10.250.20.93",
    }));
    expect(summary).toMatchObject({ recovered: 1 });
  });

  afterAll(() => {
    global.fetch = realFetch;
  });

  it("flips a stuck row to running from the orchestrator log marker", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_MARKER ${READY_MARKER}\n`,
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 1, markedError: 0, skipped: 0 });
    expect(summary.results[0]).toMatchObject({ action: "recovered_from_log" });
    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user_42",
      agentId: AGENT_ID,
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      operationKind: "provision",
      chatUrl: "https://box-fixturecase01.hermesos.cloud",
      ip: "10.250.20.93",
      apiToken: "a".repeat(64),
      provisionedAt: expect.any(String),
    }));
    expect(mockedLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "provisioned",
        agentId: AGENT_ID,
        detail: expect.objectContaining({ recovered: true, via: "log_marker" }),
      })
    );
    expect(mockedCaptureReady).toHaveBeenCalledWith({
      userId: "user_42",
      agentId: AGENT_ID,
      agentType: "claude-code",
      deploymentMode: "hivra-managed",
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      vmid: 1093,
      evidence: "recovery_log_marker",
      openId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      durationMs: expect.any(Number),
      containerToAppMs: null,
    });
    // Recovery keeps the box's tunnel — teardown is for terminal failures only.
    expect(deleteBoxTunnel).not.toHaveBeenCalled();
  });

  it("preserves an existing provisioned_at on recovery", async () => {
    installSupabase([buildStuckRow({ provisioned_at: "2026-06-01T00:00:00Z" })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_MARKER ${READY_MARKER}\n`,
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    await runRecoverStuckHivraProvisioningSweep();

    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({
      provisionedAt: "2026-06-01T00:00:00Z",
    }));
    expect(mockedCaptureReady).not.toHaveBeenCalled();
  });

  it("recovers the persistent one-shot bearer after a host reboot and consumes it", async () => {
    installSupabase([buildStuckRow({
      deployment_mode: "self-managed",
      proxmox_host: "__hivra_self_managed_no_ambient_authority__",
      infrastructure_connection_id: "11111111-1111-4111-8111-111111111111",
      deployment_target_id: "22222222-2222-4222-8222-222222222222",
      infrastructure_connection_revision: 3,
    })]);
    mockedResolveContext.mockResolvedValue({
      kind: "self-managed",
      host: "pve-user",
      env: {},
      paths: {
        provisionerDirectory: "/opt/hivra/provisioner",
        logDirectory: "/var/log/hivra",
        provisionLogPrefix: "provision-",
        startLogPrefix: "start-",
        storage: "local-lvm",
        vmSshKeyPath: "/etc/hivra/keys/vm-orchestrator",
      },
      infrastructureBindingTag: `hivra-bind-${"b".repeat(32)}`,
      infrastructureBindingTagEnforced: true,
    } as unknown as Awaited<ReturnType<typeof resolveHivraAgentExecutionContext>>);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_MARKER ${READY_MARKER}\nHIVRA_RECOVERY_SECRET ${"c".repeat(64)}\n`,
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>)
      .mockResolvedValueOnce({ ok: true, stdout: "", stderr: "" } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1 });
    expect(mockedRunScript.mock.calls[0][0]).toContain("/var/lib/hivra/provision-results/1093.secret");
    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({ apiToken: "c".repeat(64) }));
    expect(mockedRunScript.mock.calls[1][0]).toContain("rm -f -- '/var/lib/hivra/provision-results/1093.secret'");
  });

  it("recovers via tunnel healthz when the VM exists but no marker landed", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1 });
    expect(summary.results[0]).toMatchObject({ action: "recovered_via_tunnel" });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://box-fixturecase01.hermesos.cloud/healthz",
      expect.objectContaining({ redirect: "manual" })
    );
    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({
      chatUrl: "https://box-fixturecase01.hermesos.cloud",
    }));
  });

  it("consumes the one-shot bearer when tunnel healthz recovery adopts it", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_SECRET ${"d".repeat(64)}\n`,
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>)
      .mockResolvedValue({ ok: true, stdout: "", stderr: "" } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary.results[0]).toMatchObject({ action: "recovered_via_tunnel" });
    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({ apiToken: "d".repeat(64) }));
    expect(mockedRunScript.mock.calls.some(([script]) =>
      String(script).includes("rm -f -- '/var/lib/hivra/provision-results/1093.secret'"),
    )).toBe(true);
  });

  it("keeps the one-shot bearer on disk when the tunnel recovery flip is superseded", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValueOnce({
      ok: true,
      stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_SECRET ${"d".repeat(64)}\n`,
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });
    mockedCompleteRunning.mockResolvedValueOnce(false);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary.results[0]).toMatchObject({ action: "skipped" });
    expect(mockedRunScript.mock.calls.some(([script]) =>
      String(script).includes("rm -f -- '/var/lib/hivra/provision-results/1093.secret'"),
    )).toBe(false);
  });

  it("past the hard deadline, cleans up an owned VM that never produced a result and marks error", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>)
      .mockResolvedValueOnce({
        ok: true,
        stdout: "HIVRA_CANCELLED_PROVISION_CLEANED 1093\n",
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep({ now: new Date("2026-06-07T10:54:00Z") });

    expect(summary).toMatchObject({ markedError: 1, skipped: 0 });
    expect(mockedRunScript).toHaveBeenCalledTimes(2);
    expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      markError: true,
      error: expect.stringContaining("did not finish setting up in time"),
    }));
    expect(deleteBoxTunnel).toHaveBeenCalled();
  });

  it("past the hard deadline, leaves a VM without exact ownership evidence alone", async () => {
    installSupabase([buildStuckRow({ allocation_operation_id: null })]);
    mockedRunScript.mockResolvedValueOnce({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep({ now: new Date("2026-06-07T12:00:00Z") });

    expect(summary).toMatchObject({ markedError: 0, skipped: 1 });
    expect(mockedRunScript).toHaveBeenCalledTimes(1);
    expect(mockedReleaseOperation).not.toHaveBeenCalled();
  });

  it("never applies the hard deadline to a runtime update or restart on an old computer", async () => {
    installSupabase([buildStuckRow({ operation_kind: "restart" })]);
    mockedRunScript.mockResolvedValueOnce({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        "HIVRA_RECOVERY_VM_STATUS running",
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    await runRecoverStuckHivraProvisioningSweep({ now: new Date("2026-06-08T12:00:00Z") });

    expect(mockedReleaseOperation).not.toHaveBeenCalledWith(expect.objectContaining({ markError: true }));
    expect(mockedRunScript).toHaveBeenCalledTimes(1);
  });

  it("skips (no update) when the host probe fails — transient, retried next sweep", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "ssh: connect to host refused",
      error: "ssh failed",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, recovered: 0, markedError: 0, skipped: 1 });
    expect(updates).toHaveLength(0);
  });

  it.each(["running", "stopped"])("preserves an owned %s VM and its provision lease without a terminal result", async (vmStatus) => {
    installSupabase([buildStuckRow()]);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          `HIVRA_RECOVERY_VM_STATUS ${vmStatus}`,
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep({ now: new Date("2026-06-07T10:38:17Z") });

    expect(summary).toMatchObject({ markedError: 0, recovered: 0, cancelled: 0, skipped: 1 });
    expect(summary.results[0].reason).toContain("no terminal provision result");
    expect(mockedRunScript).toHaveBeenCalledTimes(1);
    expect(mockedReleaseOperation).not.toHaveBeenCalled();
    expect(mockedCompleteDelete).not.toHaveBeenCalled();
    expect(mockedCompleteRunning).not.toHaveBeenCalled();
    expect(deleteBoxTunnel).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it("completes delete with the provision lease when delete wins during exact compensation", async () => {
    const notReady = READY_MARKER.replace('"ready":true', '"ready":false');
    installSupabase([buildStuckRow()]);
    mockedCheckpointOperation.mockResolvedValue(false);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
          `HIVRA_RECOVERY_MARKER ${notReady}`,
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>)
      .mockResolvedValueOnce({
        ok: true,
        stdout: "HIVRA_CANCELLED_PROVISION_CLEANED 1093\n",
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ cancelled: 1, markedError: 0, skipped: 0 });
    expect(mockedCompleteDelete).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    }));
    expect(mockedReleaseOperation).not.toHaveBeenCalled();
    // The shared finalizer owns verified cleanup; recovery must not perform
    // best-effort cleanup after erasing those resource identities.
    expect(deleteBoxTunnel).not.toHaveBeenCalled();
  });

  it("never probes a tunnel or mutates a VM whose stable ownership tag mismatches", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP mismatch\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 0, markedError: 1, skipped: 0 });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockedCompleteRunning).not.toHaveBeenCalled();
  });

  it("marks error when the VM is gone and provisioning never completed", async () => {
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERY_VM missing\nHIVRA_RECOVERY_OWNERSHIP match\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ markedError: 1 });
    expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      markError: true,
    }));
    expect(mockedLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "failed",
        detail: expect.objectContaining({ reason: "stuck_provisioning_vm_missing" }),
      })
    );
    // Terminal failure: the named tunnel + CNAME created before kickoff would
    // otherwise be orphaned in the Cloudflare account (nothing else sweeps them).
    expect(deleteBoxTunnel).toHaveBeenCalledWith({
      tunnelId: "cf-tunnel-1",
      hostname: "box-fixturecase01.hermesos.cloud",
    });
  });

  it("leaves the tunnel alone when the error flip loses the race to a concurrent poll", async () => {
    installSupabase([buildStuckRow()], { updateMatches: false });
    mockedReleaseOperation.mockResolvedValue(false);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERY_VM missing\nHIVRA_RECOVERY_OWNERSHIP match\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    await runRecoverStuckHivraProvisioningSweep();

    // Zero rows matched the provisioning-guarded update — the row was flipped
    // (possibly to running) under us, so its tunnel belongs to a live box.
    expect(deleteBoxTunnel).not.toHaveBeenCalled();
    // A superseded row is not failed: no terminal event or error log for it.
    expect(mockedLogEvent).not.toHaveBeenCalledWith(expect.objectContaining({ event: "failed" }));
  });

  it("trusts a live tunnel over a stale ready:false marker", async () => {
    const notReady = READY_MARKER.replace('"ready":true', '"ready":false').replace(
      '"chat_url":"https://box-fixturecase01.hermesos.cloud"',
      '"chat_url":""'
    );
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_MARKER ${notReady}\n`,
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 1, markedError: 0 });
    expect(mockedCompleteRunning).toHaveBeenCalledWith(expect.objectContaining({
      chatUrl: "https://box-fixturecase01.hermesos.cloud",
      apiToken: "a".repeat(64),
    }));
  });

  it("compensates a terminal ready:false provision when the exactly owned VM still exists", async () => {
    const notReady = READY_MARKER.replace('"ready":true', '"ready":false');
    installSupabase([buildStuckRow()]);
    mockedRunScript
      .mockResolvedValueOnce({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM exists",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT match",
          `HIVRA_RECOVERY_MARKER ${notReady}`,
          "",
        ].join("\n"),
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>)
      .mockResolvedValueOnce({
        ok: true,
        stdout: "HIVRA_CANCELLED_PROVISION_CLEANED 1093\n",
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ markedError: 1, skipped: 0 });
    expect(mockedRunScript.mock.calls[1][0]).toContain("VM ownership changed during cancellation");
    expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      markError: true,
    }));
  });

  it("marks error on a ready:false marker when the tunnel is unreachable too", async () => {
    const notReady = READY_MARKER.replace(
      '"ready":true',
      '"ready":false,"error":"provisioning failed; cleanup verified; inspect the host log"',
    );
    installSupabase([buildStuckRow()]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: `HIVRA_RECOVERY_VM missing\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_MARKER ${notReady}\n`,
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ markedError: 1 });
    expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({ markError: true }));
    expect(deleteBoxTunnel).toHaveBeenCalledWith({
      tunnelId: "cf-tunnel-1",
      hostname: "box-fixturecase01.hermesos.cloud",
    });

    const probeScript = String(mockedRunScript.mock.calls[0][0]);
    const fixture = mkdtempSync(path.join(tmpdir(), "hivra-recovery-failure-marker-"));
    try {
      const logPath = path.join(fixture, "provision.log");
      writeFileSync(logPath, `${notReady}\n`);
      const markerProbe = [
        probeScript.split("\n").find((line) => line.startsWith("LOG=")),
        probeScript.split("\n").find((line) => line.startsWith("MARKER=")),
        "printf '%s\\n' \"$MARKER\"",
      ].join("\n").replace("'/root/hivra-prov-1093.log'", `'${logPath}'`);
      expect(spawnSync("bash", [], { input: markerProbe, encoding: "utf8" })).toMatchObject({
        status: 0,
        stdout: `${notReady}\n`,
        stderr: "",
      });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("releases a stale provision with no durable host allocation intent", async () => {
    installSupabase([buildStuckRow({ vmid: null })]);
    mockedRunScript.mockResolvedValue({ ok: false, stdout: "", stderr: "", error: "missing" });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, markedError: 1, skipped: 0 });
    expect(mockedRunScript).toHaveBeenCalledTimes(1);
    expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({ markError: true }));
  });

  it.each([
    { cf_tunnel_id: null },
    { operation_payload: { stage: "pre_allocation_access" }, cf_tunnel_id: null, cf_hostname: null, operation_started_at: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
    { operation_payload: { stage: "pre_allocation_access" }, desired_state: "deleted", operation_started_at: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
  ])("retains unresolved pre-allocation access state without provider mutations: %j", async (state) => {
    installSupabase([buildStuckRow({ vmid: null, ...state })]);
    const summary = await runRecoverStuckHivraProvisioningSweep();
    expect(summary).toMatchObject({ scanned: 1, markedError: 0, skipped: 1 });
    expect(mockedReleaseOperation).not.toHaveBeenCalled();
    expect(mockedCompleteDelete).not.toHaveBeenCalled();
    expect(mockedRunScript).not.toHaveBeenCalled();
    expect(deleteBoxTunnel).not.toHaveBeenCalled();
    expect(mockedClaimRecovery).not.toHaveBeenCalled();
  });

  it("reconciles pre_allocation_access rows abandoned past 60m instead of wedging forever (P1-11)", async () => {
    installSupabase([buildStuckRow({
      vmid: null,
      operation_payload: { stage: "pre_allocation_access" },
      cf_tunnel_id: null,
      cf_hostname: null,
    })]);
    const summary = await runRecoverStuckHivraProvisioningSweep();
    expect(summary).toMatchObject({ scanned: 1, markedError: 1, skipped: 0 });
    expect(mockedClaimRecovery).toHaveBeenCalledTimes(1);
    expect(mockedReleaseOperation).toHaveBeenCalledWith(expect.objectContaining({ markError: true }));
  });

  it("never probes a no-vmid row as an SSRF oracle even when a URL is persisted", async () => {
    installSupabase([buildStuckRow({ vmid: null })]);
    mockedRunScript.mockResolvedValue({ ok: false, stdout: "", stderr: "", error: "missing" });
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ recovered: 0, markedError: 1, skipped: 0 });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockedCompleteRunning).not.toHaveBeenCalled();
  });

  it("compensates a cancelled provision only through exact owner-bound cleanup", async () => {
    installSupabase([buildStuckRow({ desired_state: "deleted" })]);
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_CANCELLED_PROVISION_CLEANED 1093\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ cancelled: 1, skipped: 0 });
    const cleanupScript = mockedRunScript.mock.calls[0][0];
    expect(cleanupScript).toContain("/run/lock/hivra-allocation.lock");
    expect(cleanupScript).toContain("hivra-vm-$VMID.backup.lock");
    expect(cleanupScript.indexOf("flock -n 7")).toBeLessThan(cleanupScript.indexOf("flock -w 60 8"));
    expect(cleanupScript.indexOf("qm listsnapshot")).toBeLessThan(cleanupScript.indexOf("qm stop"));
    expect(cleanupScript).toContain(`hivra-bind-${"b".repeat(32)}`);
    expect(cleanupScript).toContain("hivra-op-aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa");
    expect(cleanupScript).toContain("VM volumes remain after cancellation");
    expect(mockedCompleteDelete).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    }));
  });

  it("unwedges a delete-requested migration-window managed provision with a VMID", async () => {
    installSupabase([buildStuckRow({
      desired_state: "deleted",
      infrastructure_binding_token_enforced: false,
      allocation_operation_id: null,
      operation_payload: { compatibility: "n_minus_one" },
    })]);
    mockedResolveTeardownContext.mockResolvedValue({
      kind: "managed",
      provisionerChannel: "default",
      host: "fixturenode21",
      env: {},
      paths: {
        provisionerDirectory: "/root/hivra-provisioner",
        logDirectory: "/root",
        provisionLogPrefix: "hivra-prov-",
        startLogPrefix: "hivra-start-",
        storage: "local-lvm",
        vmSshKeyPath: null,
      },
      infrastructureBindingTag: `hivra-bind-${"b".repeat(32)}`,
      infrastructureBindingTagEnforced: false,
    });
    mockedRunScript.mockResolvedValue({
      ok: true,
      stdout: "HIVRA_RECOVERED_DELETE_OK 1093\n",
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 1, cancelled: 1, skipped: 0 });
    const cleanupScript = mockedRunScript.mock.calls[0][0];
    expect(cleanupScript).toContain("ALLOW_MANAGED_LEGACY=1");
    expect(cleanupScript).toContain("/run/lock/hivra-allocation.lock");
    expect(cleanupScript).toContain("hivra-vm-$VMID.backup.lock");
    expect(cleanupScript.indexOf("flock -n 7")).toBeLessThan(cleanupScript.indexOf("flock -w 60 8"));
    expect(cleanupScript.indexOf("qm listsnapshot")).toBeLessThan(cleanupScript.indexOf("qm stop"));
    expect(cleanupScript).toContain("for PROC in /proc/[0-9]*");
    expect(cleanupScript).toContain("legacy provision process $PID did not stop");
    expect(cleanupScript).toContain("VM volumes remain after delete reconciliation");
    expect(mockedCompleteDelete).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    }));
  });

  it("retains the provision lease when a raced foreign VM makes cancellation cleanup fail", async () => {
    installSupabase([buildStuckRow({ desired_state: "deleted" })]);
    mockedRunScript.mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "refusing to destroy a foreign VM during cancellation",
      error: "remote command failed",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ cancelled: 0, skipped: 1 });
    expect(mockedCompleteDelete).not.toHaveBeenCalled();
    expect(mockedReleaseOperation).not.toHaveBeenCalled();
  });

  it("keeps sweeping the remaining rows when one row's recovery throws", async () => {
    installSupabase([
      buildStuckRow({ id: "11111111-1111-4111-9111-111111111111", vmid: 2100 }),
      buildStuckRow({ id: "22222222-2222-4222-9222-222222222222", vmid: 1093 }),
    ]);
    mockedRunScript
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({
        ok: true,
        stdout: `HIVRA_RECOVERY_VM exists\nHIVRA_RECOVERY_OWNERSHIP match\nHIVRA_RECOVERY_MARKER ${READY_MARKER}\n`,
        stderr: "",
      } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

    const summary = await runRecoverStuckHivraProvisioningSweep();

    expect(summary).toMatchObject({ scanned: 2, recovered: 1, skipped: 1 });
  });

  // Regression (Gap C): a box this sweep brings up after nobody polled it must
  // get the wallet row applied to its bankr.env, as a polled boot does.
  describe("wallet env after a recovered boot", () => {
    const probe = (vmStatus: string, receipt: "match" | "missing", marker = "") => ({
      ok: true,
      stdout: [
        "HIVRA_RECOVERY_VM exists",
        `HIVRA_RECOVERY_VM_STATUS ${vmStatus}`,
        "HIVRA_RECOVERY_VM_CONFIG 2 2 4096",
        "HIVRA_RECOVERY_OWNERSHIP match",
        `HIVRA_RECOVERY_OPERATION_RECEIPT ${receipt}`,
        ...(marker ? [`HIVRA_RECOVERY_MARKER ${marker}`] : []),
        "",
      ].join("\n"),
      stderr: "",
    } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    const staleStart = (overrides: Partial<Record<string, unknown>> = {}) => buildStuckRow({
      status: "provisioning",
      operation_kind: "start",
      allocation_operation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      ...overrides,
    });

    it("re-applies the wallet row once after flipping a stale start to running, without the teardown context", async () => {
      installSupabase([staleStart()]);
      mockedRunScript.mockResolvedValue(probe("running", "match", READY_MARKER));

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ recovered: 1 });
      expect(mockedReconcileWallet).toHaveBeenCalledTimes(1);
      const [call] = mockedReconcileWallet.mock.calls[0];
      expect(call).toEqual({
        userId: "user_42",
        agent: expect.objectContaining({ id: AGENT_ID, type: "claude-code", status: "running", ip: "10.250.20.93" }),
        trigger: "recovery",
      });
      expect(call.executionContext).toBeUndefined();
      expect(mockedCompleteRunning.mock.invocationCallOrder[0]).toBeLessThan(
        mockedReconcileWallet.mock.invocationCallOrder[0],
      );
    });

    it("does not touch the wallet when another poll wins the running flip", async () => {
      installSupabase([staleStart()]);
      mockedRunScript.mockResolvedValue(probe("running", "match", READY_MARKER));
      mockedCompleteRunning.mockResolvedValue(false);

      await runRecoverStuckHivraProvisioningSweep();

      expect(mockedReconcileWallet).not.toHaveBeenCalled();
    });

    it.each([
      ["settled stale start with a receipt", staleStart, "match"],
      ["stale start without a receipt", () => staleStart({ status: "running" }), "missing"],
      ["stale restart without a receipt", () => staleStart({ status: "running", operation_kind: "restart" }), "missing"],
      ["stale resize without a receipt", () => staleStart({ operation_kind: "resize", operation_payload: { cpu: 2, ram: 4 } }), "missing"],
    ] as const)("re-applies the wallet row for a %s only when the VM is running", async (_label, row, receipt) => {
      installSupabase([row()]);
      mockedRunScript.mockResolvedValue(probe("stopped", receipt));
      await runRecoverStuckHivraProvisioningSweep();
      expect(mockedCompleteOperation).toHaveBeenCalledWith(expect.objectContaining({ status: "stopped" }));
      expect(mockedReconcileWallet).not.toHaveBeenCalled();

      installSupabase([row()]);
      mockedRunScript.mockResolvedValue(probe("running", receipt));
      await runRecoverStuckHivraProvisioningSweep();
      expect(mockedCompleteOperation).toHaveBeenLastCalledWith(expect.objectContaining({ status: "running" }));
      expect(mockedReconcileWallet).toHaveBeenCalledTimes(1);
      expect(mockedReconcileWallet).toHaveBeenCalledWith(expect.objectContaining({
        userId: "user_42",
        agent: expect.objectContaining({ id: AGENT_ID, status: "running" }),
        trigger: "recovery",
      }));
    });

    it("does not re-apply after a lost lifecycle completion", async () => {
      installSupabase([staleStart({ status: "running" })]);
      mockedRunScript.mockResolvedValue(probe("running", "missing"));
      mockedCompleteOperation.mockResolvedValue(false);

      await runRecoverStuckHivraProvisioningSweep();

      expect(mockedReconcileWallet).not.toHaveBeenCalled();
    });

    it("keeps the recovery outcome when the wallet sync rejects", async () => {
      installSupabase([staleStart()]);
      mockedRunScript.mockResolvedValue(probe("running", "match", READY_MARKER));
      mockedReconcileWallet.mockRejectedValue(new Error("unexpected"));

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ scanned: 1, recovered: 1, skipped: 0 });
      expect(summary.results[0]).toMatchObject({ action: "recovered_from_log" });
      expect(mockedReconcileWallet).toHaveBeenCalledTimes(1);
    });
  });

  describe("stale desktop preparation leases", () => {
    const PREPARE_OP = "00000000-0000-4000-8000-000000002108";
    const mockedAbandon = abandonDesktopPrepare as jest.MockedFunction<typeof abandonDesktopPrepare>;
    const mockedCancelPrepare = cancelUndispatchedDesktopPrepare as jest.MockedFunction<typeof cancelUndispatchedDesktopPrepare>;
    const mockedCompletePrepare = completeDesktopPrepare as jest.MockedFunction<typeof completeDesktopPrepare>;

    // Mirrors the Canary Ubuntu fixture (2026-09-16): the row says running,
    // the VM was powered off, and the dispatched lease never got a receipt.
    function orphanedPrepareRow(overrides: Partial<Record<string, unknown>> = {}) {
      return buildStuckRow({
        type: "linux-desktop",
        computer_profile: "ubuntu-desktop",
        status: "running",
        desired_state: "running",
        vmid: 1108,
        ip: "10.250.20.58",
        operation_id: PREPARE_OP,
        operation_kind: "desktop_prepare",
        operation_started_at: "2026-09-16T22:06:43.878162Z",
        operation_payload: { desktopPrepareId: PREPARE_OP },
        allocation_operation_id: "00000000-0000-4000-8000-000000004108",
        ...overrides,
      });
    }
    function hostSays(line: string) {
      mockedRunScript.mockResolvedValue({ ok: true, stderr: "",
        stdout: `HIVRA_DESKTOP_PREPARE_RECOVERY ${line}\n` } as Awaited<ReturnType<typeof runProxmoxHostScript>>);
    }

    beforeEach(() => {
      mockedAbandon.mockReset().mockResolvedValue(true);
      mockedCancelPrepare.mockReset().mockResolvedValue(false);
      mockedCompletePrepare.mockReset().mockResolvedValue(true);
    });

    it("releases a powered-off VM's orphaned lease and reconciles the row to stopped", async () => {
      installSupabase([orphanedPrepareRow()]);
      hostSays("vm=stopped installer=powered_off");

      const summary = await runRecoverStuckHivraProvisioningSweep({ now: new Date("2026-09-24T12:00:00Z") });

      expect(summary).toMatchObject({ scanned: 1, recovered: 1, skipped: 0 });
      expect(summary.results[0]).toMatchObject({ action: "released_desktop_prepare", vmid: 1108 });
      // Owner-bound authority, then the exact-timestamp lease election, then the host.
      expect(mockedCheckRecoveryAuthority.mock.invocationCallOrder[0])
        .toBeLessThan(mockedClaimRecovery.mock.invocationCallOrder[0]);
      expect(mockedClaimRecovery).toHaveBeenCalledWith(expect.objectContaining({
        operationId: PREPARE_OP, expectedOperationStartedAt: "2026-09-16T22:06:43.878162Z" }));
      expect(mockedClaimRecovery.mock.invocationCallOrder[0]).toBeLessThan(mockedRunScript.mock.invocationCallOrder[0]);
      const script = String(mockedRunScript.mock.calls[0][0]);
      expect(script).toContain("/run/lock/hivra-allocation.lock");
      expect(script).toContain(`hivra-bind-${"b".repeat(32)}`);
      expect(script).toContain(`/var/lib/hivra/desktop-prepare-fences`);
      expect(script).toContain(PREPARE_OP);
      expect(mockedAbandon).toHaveBeenCalledWith("user_42", {
        version: 1, operationId: PREPARE_OP, computerId: AGENT_ID, vmid: 1108,
        bindingTag: `hivra-bind-${"b".repeat(32)}`, vmStatus: "stopped", guestInstaller: "powered_off",
      });
      expect(mockedCompleteOperation).not.toHaveBeenCalled();
      expect(mockedReleaseOperation).not.toHaveBeenCalled();
    });

    it("releases a running VM whose installer lock is free and keeps the row running", async () => {
      installSupabase([orphanedPrepareRow()]);
      hostSays("vm=running installer=exited");

      await runRecoverStuckHivraProvisioningSweep();

      expect(mockedAbandon).toHaveBeenCalledWith("user_42", expect.objectContaining({
        vmStatus: "running", guestInstaller: "exited" }));
    });

    it("completes from the installer's exact terminal receipt instead of abandoning", async () => {
      const receipt = { operationId: PREPARE_OP, computerId: AGENT_ID, vmid: 1108, guestIp: "10.250.20.58",
        bindingTag: `hivra-bind-${"b".repeat(32)}`, version: 1, bootId: "00000000-0000-4000-8000-000000003108", exitCode: 0 };
      installSupabase([orphanedPrepareRow()]);
      hostSays(`vm=running installer=terminal ${JSON.stringify(receipt)}`);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ recovered: 1 });
      expect(mockedCompletePrepare).toHaveBeenCalledWith("user_42", receipt);
      expect(mockedAbandon).not.toHaveBeenCalled();
    });

    it.each([
      ["vm=running installer=running", "installer running"],
      ["vm=running installer=unreachable", "guest unreachable"],
      ["vm=missing", "missing"],
      ["ownership=mismatch", "ownership mismatch"],
    ])("preserves the lease when the host reports %s", async (line, reason) => {
      installSupabase([orphanedPrepareRow()]);
      hostSays(line);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ scanned: 1, recovered: 0, skipped: 1 });
      expect(summary.results[0].reason).toContain(reason);
      expect(mockedAbandon).not.toHaveBeenCalled();
      expect(mockedCompletePrepare).not.toHaveBeenCalled();
    });

    it("preserves the lease when the host probe itself fails", async () => {
      installSupabase([orphanedPrepareRow()]);
      mockedRunScript.mockResolvedValue({ ok: false, stdout: "", stderr: "timed out waiting for desktop preparation recovery lock",
        error: "exit 1" } as Awaited<ReturnType<typeof runProxmoxHostScript>>);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary).toMatchObject({ skipped: 1 });
      expect(mockedAbandon).not.toHaveBeenCalled();
    });

    it("never probes the host when another reconciler owns the lease", async () => {
      installSupabase([orphanedPrepareRow()]);
      mockedClaimRecovery.mockResolvedValue(false);

      await runRecoverStuckHivraProvisioningSweep();

      expect(mockedRunScript).not.toHaveBeenCalled();
      expect(mockedCancelPrepare).not.toHaveBeenCalled();
      expect(mockedAbandon).not.toHaveBeenCalled();
    });

    it("cancels an undispatched journal without touching the host", async () => {
      installSupabase([orphanedPrepareRow()]);
      mockedCancelPrepare.mockResolvedValue(true);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary.results[0]).toMatchObject({ action: "released_desktop_prepare" });
      expect(mockedCancelPrepare).toHaveBeenCalledWith("user_42", PREPARE_OP);
      expect(mockedRunScript).not.toHaveBeenCalled();
    });

    it("leaves Omarchy and Windows preparation leases to their own receipts", async () => {
      installSupabase([orphanedPrepareRow({ computer_profile: "omarchy" }), orphanedPrepareRow({ computer_profile: "windows" })]);

      const summary = await runRecoverStuckHivraProvisioningSweep();

      expect(summary.scanned).toBe(0);
      expect(mockedClaimRecovery).not.toHaveBeenCalled();
      const prepareQuery = mockedFrom.mock.results[1].value;
      expect(prepareQuery.eq).toHaveBeenCalledWith("operation_kind", "desktop_prepare");
      expect(prepareQuery.eq).toHaveBeenCalledWith("type", "linux-desktop");
      expect(prepareQuery.or).toHaveBeenCalledWith("computer_profile.is.null,computer_profile.eq.ubuntu-desktop");
      expect(prepareQuery.limit).toHaveBeenCalledWith(4);
    });

    it("only observes a preparation lease after twice the bounded install window", async () => {
      installSupabase([]);
      const now = new Date("2026-09-24T12:00:00Z");

      await runRecoverStuckHivraProvisioningSweep({ now });

      expect(STALE_DESKTOP_PREPARE_THRESHOLD_MS).toBe(30 * 60 * 1000);
      expect(mockedFrom.mock.results[1].value.lt).toHaveBeenCalledWith(
        "operation_started_at", new Date(now.getTime() - STALE_DESKTOP_PREPARE_THRESHOLD_MS).toISOString());
    });
  });

  describe("fast closed-tab convergence pass", () => {
    it("converges a 60s-old provisioning row via advanceProxmoxProvisionPoll before the 10m stuck threshold", async () => {
      const now = new Date("2026-12-01T12:00:00Z");
      const recentRow = buildStuckRow({
        operation_started_at: new Date(now.getTime() - 60_000).toISOString(),
        created_at: new Date(now.getTime() - 60_000).toISOString(),
      });
      installSupabase([recentRow]);
      mockedAdvancePoll.mockResolvedValue({
        agent: { ...recentRow, status: "running", chat_url: "https://box-fixturecase01.hermesos.cloud" },
        stop: false,
      });

      const summary = await runRecoverStuckHivraProvisioningSweep({ now });

      expect(RECENT_PROVISIONING_CONVERGENCE_MIN_AGE_MS).toBe(30_000);
      expect(mockedAdvancePoll).toHaveBeenCalledTimes(1);
      expect(mockedAdvancePoll).toHaveBeenCalledWith(
        recentRow.user_id,
        recentRow,
        expect.any(Function),
      );
      expect(summary.scanned).toBe(1);
      expect(summary.recovered).toBe(1);
      expect(summary.results[0]).toMatchObject({
        agentId: AGENT_ID,
        action: "recovered_from_log",
      });
    });
  });

  describe("A2-1: stale update_runtime lease recovery", () => {
    it("settles a stale update_runtime lease from running VM state instead of looping on skipped", async () => {
      const staleRow = buildStuckRow({
        status: "provisioning",
        desired_state: "running",
        operation_kind: "update_runtime",
        operation_id: "op-update-runtime-1",
        provisioned_at: "2026-09-20T00:00:00Z",
      });
      installSupabase([staleRow]);
      mockedRunScript.mockResolvedValue({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM_EXISTS yes",
          "HIVRA_RECOVERY_VM_STATUS running",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        ].join("\n"),
        stderr: "",
      });

      const summary = await runRecoverStuckHivraProvisioningSweep({
        now: new Date("2026-09-24T12:00:00Z"),
      });

      expect(summary.recovered).toBe(1);
      expect(summary.results[0]).toMatchObject({
        agentId: AGENT_ID,
        action: "recovered_from_log",
        reason: expect.stringContaining("stale update_runtime settled from provider VM state"),
      });
      expect(mockedCompleteOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: AGENT_ID,
          operationId: "op-update-runtime-1",
          expectedDesiredState: "running",
          status: "running",
        }),
      );
    });

    it("marks error when a stale update_runtime lease finds the VM missing", async () => {
      const staleRow = buildStuckRow({
        status: "provisioning",
        desired_state: "running",
        operation_kind: "update_runtime",
        operation_id: "op-update-runtime-2",
        provisioned_at: "2026-09-20T00:00:00Z",
      });
      installSupabase([staleRow]);
      mockedRunScript.mockResolvedValue({
        ok: true,
        stdout: [
          "HIVRA_RECOVERY_VM_EXISTS no",
          "HIVRA_RECOVERY_VM_STATUS missing",
          "HIVRA_RECOVERY_OWNERSHIP match",
          "HIVRA_RECOVERY_OPERATION_RECEIPT missing",
        ].join("\n"),
        stderr: "",
      });

      const summary = await runRecoverStuckHivraProvisioningSweep({
        now: new Date("2026-09-24T12:00:00Z"),
      });

      expect(summary.markedError).toBe(1);
      expect(summary.results[0]).toMatchObject({
        agentId: AGENT_ID,
        action: "marked_error",
      });
    });
  });
});
