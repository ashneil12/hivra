import { readInstanceLiveMutationBlock } from "../instance-live-mutation";
import { SupabaseClient } from "@supabase/supabase-js";

import { sshExec } from "@/lib/hetzner/ssh";
import { decryptApiKey } from "@/lib/crypto";
import { getProxmoxInfrastructure, resolveProxmoxHostEnv, runProxmoxHostScript } from "@/lib/services/proxmox-instance-service";
import { applyLiveUpdate, liveUpdateLaunchReach, resolveBankrRuntimeEnvPlanForUpdate, resolveInstanceIpv4 } from "../instance-orchestrator";
import { getProfileDeploymentState } from "@/lib/profile-deployment";
import { validateProviderApiKey } from "@/lib/services/provider-validation";
import { buildAgentDeployScript, getHetznerInstanceStatus, resolveGatewayConfiguration } from "@/lib/services/hetzner-instance-service";
import { buildWebUIBootstrapScript, buildWebUIProvisioningArtifacts } from "@/lib/services/webui-instance-builder";
import { resolveProviderBaseUrl } from "@/lib/services/provider-config";
import { decryptMemorySystemSecrets, getAutoUpdateConfig, getRuntimeAgentSettings } from "@/lib/instance-settings";
import { getPersonaSoulPrompt } from "@/lib/persona-souls-accessor";
import { resolveCodexDeploymentSecret } from "@/lib/codex-oauth";
import { resolveNousDeploymentSecret } from "@/lib/nous-oauth";
import {
  buildInstanceBankrAgentConfig,
  getBankrWalletForInstance,
} from "@/lib/billing/bankr-instance-wallets";
import { isProTierUser } from "@/lib/billing/pro-tier";
import { log } from "@/lib/logger";
import {
  OPERATOR_LIVE_UPDATE,
  USER_LIVE_UPDATE,
  systemLiveUpdate,
} from "@/lib/services/live-update-initiator";
import {
  INFLIGHT_UPDATE_GATE_BUDGET_SECONDS,
  INFLIGHT_UPDATE_GATE_SLACK_SECONDS,
  buildInFlightUpdateGateScript,
} from "@/lib/services/inflight-update-gate";
import { buildIdleGatedUpdateProvisioningScript } from "@/lib/services/idle-gated-update-builder";
import { spawnSync } from "child_process";
import { resolveUpdateImagePolicy } from "@/lib/hermes-releases/live-update";
import { resolveInstanceAgentImageRepo } from "@/lib/services/webui-instance-builder";

jest.mock("../instance-live-mutation", () => ({
  ...jest.requireActual("../instance-live-mutation"),
  readInstanceLiveMutationBlock: jest.fn(async () => null),
}));

jest.mock("@/lib/hetzner/ssh", () => ({
  sshExec: jest.fn(),
}));

jest.mock("@/lib/crypto", () => ({
  decryptApiKey: jest.fn(),
}));

jest.mock("@/lib/codex-oauth", () => ({
  resolveCodexDeploymentSecret: jest.fn(),
}));

jest.mock("@/lib/nous-oauth", () => ({
  resolveNousDeploymentSecret: jest.fn(),
}));

jest.mock("@/lib/profile-deployment", () => ({
  getProfileDeploymentState: jest.fn(),
}));

jest.mock("@/lib/services/provider-validation", () => ({
  validateProviderApiKey: jest.fn(),
}));

jest.mock("@/lib/services/hetzner-instance-service", () => ({
  buildAgentDeployScript: jest.fn(),
  getHetznerInstanceStatus: jest.fn(),
  resolveGatewayConfiguration: jest.fn(),
}));

jest.mock("@/lib/services/proxmox-instance-service", () => ({
  buildProxmoxTenantIsolationGuard: jest.fn(
    () => 'echo "HERMES_TEST_TENANT_ISOLATION_GUARD"\n'
  ),
  getProxmoxInfrastructure: jest.fn(),
  resolveProxmoxHostEnv: jest.fn((_config, baseEnv) => ({ ...baseEnv })),
  runProxmoxHostScript: jest.fn(),
  // Site-3 guard (d00745a7c): applyLiveUpdate derives gateway_url via these
  // two instead of raw templating `https://${gatewayHost}`. Default: pass
  // hostConfig through unchanged so callers asserting on
  // getProxmoxHostRoutingConfigFromInfrastructure's inputs still work; real
  // gateway derivation exercises resolveProxmoxGatewayUrlFromSubdomain's
  // actual subdomain-based logic below rather than stubbing it opaque.
  getProxmoxHostRoutingConfigFromInfrastructure: jest.fn((infrastructure, row) => {
    const hostId = infrastructure?.hostId ?? row?.host_id ?? null;
    const hostSlug = infrastructure?.hostSlug ?? infrastructure?.node ?? null;
    const envPrefix = infrastructure?.hostEnvPrefix ?? null;
    if (!hostId && !hostSlug && !envPrefix) return null;
    return { hostId, hostSlug, hostEnvPrefix: envPrefix };
  }),
  resolveProxmoxGatewayUrlFromSubdomain: jest.fn(({ subdomain }) => {
    // No subdomain => can't derive, matches the real function's contract
    // (never fall back to the untrusted gatewayHost).
    if (!subdomain) return null;
    return `https://${subdomain}.hermesos.cloud`;
  }),
}));

jest.mock("@/lib/services/webui-instance-builder", () => ({
  buildWebUIBootstrapScript: jest.fn(),
  buildWebUIProvisioningArtifacts: jest.fn(),
  resolveInstanceAgentImageRepo: jest.fn(() => null),
}));
// The release registry does not govern these test boxes: updates follow the floating tag as before.
jest.mock("@/lib/hermes-releases/live-update", () => ({
  resolveUpdateImagePolicy: jest.fn(async () => ({ policy: undefined, state: null })),
}));

jest.mock("@/lib/services/provider-config", () => ({
  PROVIDER_ID_MAP: {
    openai: "openai",
    custom_llm: "custom",
    nous: "nous",
  },
  resolveProviderBaseUrl: jest.fn(),
}));

jest.mock("@/lib/instance-settings", () => ({
  decryptMemorySystemSecrets: jest.fn(),
  getAutoUpdateConfig: jest.fn(),
  getRuntimeAgentSettings: jest.fn(),
}));

jest.mock("@/lib/billing/bankr-instance-wallets", () => {
  // The custody predicates are pure: keep them real so the clear/replace
  // decisions below run the production rules, not a stub.
  const actual = jest.requireActual("@/lib/billing/bankr-instance-wallets");
  return {
    buildInstanceBankrAgentConfig: jest.fn(),
    getBankrWalletForInstance: jest.fn(),
    bankrRuntimeWalletAddressHistory: actual.bankrRuntimeWalletAddressHistory,
    isRevokedUserConnectedWallet: actual.isRevokedUserConnectedWallet,
    isUserConnectedWalletRecord: actual.isUserConnectedWalletRecord,
  };
});

jest.mock("@/lib/billing/pro-tier", () => ({
  isProTierUser: jest.fn(),
}));

function stringifyMockCalls(spy: jest.SpyInstance): string {
  return spy.mock.calls
    .flat()
    .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
    .join(" ");
}

interface LiveUpdateWrite {
  patch: Record<string, unknown>;
  filters: Array<[string, ...unknown[]]>;
}

/**
 * PostgREST-shaped hermes_instances fake for applyLiveUpdate's row writes:
 * the pre-launch attempt claim (update … .select("id").maybeSingle()), the
 * launch-failure stamp, the defer-revert and the last_synced_at bump — plus
 * the pre-claim state snapshot read (select … .eq("id").maybeSingle()).
 *
 * - `snapshot` is the row the pre-claim SELECT returns.
 * - Each `update()` call consumes one `updates` entry: `match` is what the
 *   chain's maybeSingle/await resolves (`null` simulates the ownership
 *   predicates filtering the row out — the write no-ops), `error` the
 *   PostgREST error. Entries repeat the last one once exhausted.
 */
function liveUpdateDb(options: {
  snapshot?: Record<string, unknown> | null;
  snapshotError?: { message: string } | null;
  updates?: Array<{ match?: Record<string, unknown> | null; error?: { message: string } | null }>;
} = {}) {
  const snapshot =
    options.snapshot === undefined
      ? {
          status: "running",
          lifecycle_state: "active",
          last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
          paused_reason: null,
          gateway_url: "https://agent.example.com",
        }
      : options.snapshot;
  const updateSpecs = options.updates ?? [{ match: { id: "row-1" }, error: null }];
  const writes: LiveUpdateWrite[] = [];
  const selectCalls: Array<{ columns: string; filters: Array<[string, ...unknown[]]> }> = [];
  let updateIdx = 0;

  const makeChain = (
    record: (method: string, args: unknown[]) => void,
    resolve: () => { data: unknown; error: unknown },
  ) => {
    const chain: Record<string, unknown> = {};
    for (const method of [
      "select", "eq", "is", "or", "not", "gt", "gte", "lt", "lte", "in", "neq", "order", "limit",
    ]) {
      chain[method] = (...args: unknown[]) => {
        record(method, args);
        return chain;
      };
    }
    chain.maybeSingle = jest.fn(async () => resolve());
    chain.single = chain.maybeSingle;
    // Bare `await builder` (the revert and the last_synced bump never select):
    // a PostgREST chain is thenable, so the mock must be too.
    chain.then = (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onFulfilled, onRejected);
    return chain;
  };

  const update = jest.fn((patch: Record<string, unknown>) => {
    const spec = updateSpecs[Math.min(updateIdx++, updateSpecs.length - 1)] ?? {};
    const write: LiveUpdateWrite = { patch, filters: [] };
    writes.push(write);
    return makeChain(
      (method, args) => write.filters.push([method, ...args]),
      () => ({ data: spec.match ?? null, error: spec.error ?? null }),
    );
  });

  const select = jest.fn((columns: string) => {
    const call = { columns, filters: [] as Array<[string, ...unknown[]]> };
    selectCalls.push(call);
    return makeChain(
      (method, args) => call.filters.push([method, ...args]),
      () => ({ data: snapshot, error: options.snapshotError ?? null }),
    );
  });

  const captured = {
    get patch() {
      return writes[writes.length - 1]?.patch;
    },
    get filters() {
      return writes.flatMap((write) => write.filters);
    },
  };

  return {
    writes,
    selectCalls,
    captured,
    update,
    supabase: {
      from: jest.fn(() => ({ select, update })),
    } as unknown as SupabaseClient,
  };
}

/**
 * The launch-failure stamp fake: the pre-launch claim matches (the attempt
 * owns the row), and `match`/`error` steer the failed stamp's own write —
 * `match: null` simulates the ownership predicates filtering the row out.
 */
function failedStampDb(options: {
  match?: Record<string, unknown> | null;
  error?: { message: string } | null;
} = {}) {
  return liveUpdateDb({
    updates: [
      { match: { id: "row-claim" }, error: null },
      { match: options.match === undefined ? { id: "row-1" } : options.match, error: options.error ?? null },
    ],
  });
}

function extractEmbeddedScript(script: string, path: string): string {
  const escapedPath = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = script.match(new RegExp(`printf '%s' '([^']+)' \\| base64 -d > ${escapedPath}`));
  if (!match?.[1]) {
    throw new Error(`Unable to extract embedded script for ${path}`);
  }

  return Buffer.from(match[1], "base64").toString("utf8");
}

describe("applyLiveUpdate", () => {
  beforeEach(() => {
    jest.clearAllMocks();

    (decryptApiKey as jest.Mock).mockReturnValue("plain-api-key");
    (resolveCodexDeploymentSecret as jest.Mock).mockReturnValue({ apiKey: "", authBundle: undefined });
    (resolveNousDeploymentSecret as jest.Mock).mockReturnValue({ apiKey: "plain-api-key", authBundle: undefined });
    (getAutoUpdateConfig as jest.Mock).mockReturnValue({ enabled: false, time: "06:00" });
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({});
    (getBankrWalletForInstance as jest.Mock).mockResolvedValue(null);
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(null);
    (isProTierUser as jest.Mock).mockResolvedValue({ ok: true, tier: "operator" });
    delete process.env.HERMES_BROWSER_SIDECAR_DEPLOY_ENABLED;
    (decryptMemorySystemSecrets as jest.Mock).mockReturnValue(undefined);
    (validateProviderApiKey as jest.Mock).mockResolvedValue({ valid: true });
    (getProfileDeploymentState as jest.Mock).mockResolvedValue({
      profileRoutes: [],
      profilesToRestore: [],
    });
    (resolveGatewayConfiguration as jest.Mock).mockReturnValue({
      fqdn: "agent.example.com",
      gatewayUrl: "https://agent.example.com",
    });
    (buildAgentDeployScript as jest.Mock).mockReturnValue("#!/bin/bash\necho ok\n");
    (buildWebUIProvisioningArtifacts as jest.Mock).mockReturnValue({
      composeYaml: "compose",
      caddyfile: "caddy",
      envFile: "env",
      configYaml: "config",
      hermesEnvFile: "hermesenv",
    });
    (buildWebUIBootstrapScript as jest.Mock).mockReturnValue("#!/bin/bash\necho webui ok\n");
    (resolveProviderBaseUrl as jest.Mock).mockReturnValue(undefined);
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(null);
    (runProxmoxHostScript as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "4242\n",
      stderr: "",
    });
  });

  it("refuses an archived computer before decrypting secrets or changing lifecycle", async () => {
    (readInstanceLiveMutationBlock as jest.Mock).mockResolvedValueOnce("Restore the computer first");
    const from = jest.fn();
    const result = await applyLiveUpdate({
      id: "archived-computer", user_id: "u1", provider: "openai", api_key_encrypted: "enc-key",
      config: { infrastructure: { provider: "proxmox", vmid: 201 } },
    }, "10.250.0.1", {}, { from } as unknown as SupabaseClient, { initiator: USER_LIVE_UPDATE });
    expect(result).toMatchObject({ applied: false, error: "Restore the computer first" });
    expect(decryptApiKey).not.toHaveBeenCalled();
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it("rechecks lifecycle before launch and preserves a computer archived during script construction", async () => {
    (readInstanceLiveMutationBlock as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce("Restore the computer first");
    const from = jest.fn();
    const result = await applyLiveUpdate({
      id: "archived-during-update", user_id: "u1", provider: "openai", api_key_encrypted: "enc-key",
      hetzner_server_id: 1, config: {},
    }, "127.0.0.1", {}, { from } as unknown as SupabaseClient, { initiator: USER_LIVE_UPDATE });
    expect(result).toMatchObject({ applied: false, error: "Restore the computer first" });
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it("does not stamp an archive failed when it moved lifecycle during the SSH attempt", async () => {
    (readInstanceLiveMutationBlock as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce("Restore the computer first");
    (sshExec as jest.Mock).mockResolvedValueOnce({ ok: false, stderr: "VM missing", stdout: "" });
    const { supabase, writes } = liveUpdateDb();
    const result = await applyLiveUpdate({
      id: "archived-during-ssh", user_id: "u1", provider: "openai", api_key_encrypted: "enc-key",
      hetzner_server_id: 1, config: {},
    }, "127.0.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE });
    expect(result).toMatchObject({ applied: false, error: "Restore the computer first" });
    expect(sshExec).toHaveBeenCalledTimes(1);
    // The pre-launch attempt claim is the only write — the completion block
    // fired before the launch-failure stamp, so nothing marks the row failed
    // over its new owner.
    expect(writes).toHaveLength(1);
    expect(writes[0].patch).toMatchObject({ status: "redeploying" });
  });

  it("refuses a stale active snapshot after restoration before decrypting or contacting the old guest", async () => {
    const current = { lifecycle_state: "active", status: "running", proxmox_vmid: 202,
      config: { infrastructure: { provider: "proxmox", vmid: 202, node: "restored-host", privateIpv4: "10.250.0.2" } } };
    const { supabase, update } = liveUpdateDb({ snapshot: current });
    (readInstanceLiveMutationBlock as jest.Mock).mockImplementationOnce(
      jest.requireActual("../instance-live-mutation").readInstanceLiveMutationBlock,
    );
    const result = await applyLiveUpdate({
      id: "moved-computer", user_id: "u1", provider: "openai", api_key_encrypted: "enc-key", proxmox_vmid: 201,
      config: { infrastructure: { provider: "proxmox", vmid: 201, node: "old-host", privateIpv4: "10.250.0.1" } },
    }, "10.250.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE });
    expect(result).toMatchObject({ applied: false, error: expect.stringMatching(/moved or was restored/) });
    expect(decryptApiKey).not.toHaveBeenCalled();
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("does not stamp a restored active computer failed from an earlier guest's failed update", async () => {
    const current = { lifecycle_state: "active", status: "running", hetzner_server_id: 2, config: {} };
    const { supabase, writes } = liveUpdateDb({ snapshot: current });
    (readInstanceLiveMutationBlock as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockImplementationOnce(
      jest.requireActual("../instance-live-mutation").readInstanceLiveMutationBlock,
    );
    (sshExec as jest.Mock).mockResolvedValueOnce({ ok: false, stderr: "Old guest missing", stdout: "" });
    const result = await applyLiveUpdate({
      id: "moved-during-ssh", user_id: "u1", provider: "openai", api_key_encrypted: "enc-key", hetzner_server_id: 1, config: {},
    }, "127.0.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE });
    expect(result).toMatchObject({ applied: false, error: expect.stringMatching(/moved or was restored/) });
    // The pre-launch attempt claim is the only write: the completion block
    // saw the row move before the launch-failure stamp, so nothing marks it
    // failed over its new owner.
    expect(writes).toHaveLength(1);
    expect(writes[0].patch).toMatchObject({ status: "redeploying" });
  });

  it("redacts secrets from SSH launch failures before logging them", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "client_secret=super-secret",
      error: "",
    });

    // The launch-failure path now stamps lifecycle_state='failed' before
    // returning, so it needs a working supabase mock (an empty {} throws).
    const { supabase } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-123",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    const consoleOutput = stringifyMockCalls(consoleErrorSpy);

    expect(result).toEqual({
      applied: false,
      error: "client_secret=super-secret",
      initiator: USER_LIVE_UPDATE,
    });
    expect(consoleOutput).toContain("[REDACTED]");
    expect(consoleOutput).not.toContain("super-secret");

    consoleErrorSpy.mockRestore();
  });

  it("stamps lifecycle_state='failed' on a redeploy launch failure so recover-stuck-instances re-drives the row", async () => {
    // Regression for #133 (2026-06-09): a launch failure here returns BEFORE the
    // redeploying patch below, so without this stamp a previously-active row is
    // left orphaned with no recovery path — the cause of the 7 stuck instances
    // when a whole fleet-sync wave failed on a shared host. recover-stuck-instances
    // only selects lifecycle_state IN ('failed','provisioning'), so the row must be
    // marked 'failed' before we bail for the cron to ever re-drive it.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "VM 4242 is not reachable over SSH",
      error: "",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-launch-fail",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    // We bail with applied:false, but only AFTER stamping the row failed.
    expect(result).toEqual({
      applied: false,
      error: "VM 4242 is not reachable over SSH",
      initiator: USER_LIVE_UPDATE,
    });
    // The failed-stamp is the only write on this path (we return before the
    // redeploying patch) and it must target THIS row with lifecycle_state='failed'
    // so recover-stuck-instances picks it back up.
    expect(captured.patch).toMatchObject({
      status: "failed",
      lifecycle_state: "failed",
      // The launch never reached the guest, so the fleet-sync sweep's
      // reachable-failed arm must NOT pick this row up — recovery owns it.
      lifecycle_substate: "live_update_failed_vm_unreachable",
    });
    expect(captured.filters).toContainEqual(["eq", "id", "inst-launch-fail"]);

    consoleErrorSpy.mockRestore();
  });

  it("marks a launch failure that reached the guest so the fleet sweep keeps retrying the row", async () => {
    // An update that died ON the box (image pull, update script, health wait)
    // leaves a live VM behind. The fleet-sync sweep re-admits exactly that
    // case on lifecycle_substate='live_update_failed_vm_reached': recover-
    // stuck can restart the box but never re-applies the release, so the
    // sweep is the only path that finishes the update.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      // Guest-side output: no refused/unreachable marker, so the command ran
      // on the box and failed there.
      stderr: "docker: Error response from daemon: manifest not found",
      error: "",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-guest-fail",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(captured.patch).toMatchObject({
      status: "failed",
      lifecycle_state: "failed",
      lifecycle_substate: "live_update_failed_vm_reached",
    });

    consoleErrorSpy.mockRestore();
  });

  it("treats a transport-level launch failure with no guest output as unreachable", async () => {
    // sshExec reports a dead channel as `error` with empty stderr — the box
    // may be fine, but nothing proves the update ran on it, so the sweep
    // must not sweep it (recovery's gateway probe + restart owns the row).
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "",
      error: "All configured authentication methods failed",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-transport-fail",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(captured.patch).toMatchObject({
      lifecycle_substate: "live_update_failed_vm_unreachable",
    });

    consoleErrorSpy.mockRestore();
  });

  it("classifies the VMID-bound refusal marker as never having reached the guest", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      // The prelude's refusal line — a missing, stopped, or misidentified VM.
      stderr: "VMID-bound SSH refused: VM 4242 is not running",
      error: "",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-refused",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(captured.patch).toMatchObject({
      lifecycle_substate: "live_update_failed_vm_unreachable",
    });

    consoleErrorSpy.mockRestore();
  });

  it("keeps a launch whose SSH timed out past connect retry-eligible for the fleet sweep", async () => {
    // The reported case: sshExec's global timer can fire AFTER the command
    // channel opened — the deploy script may already be running on the box
    // (the classic channel hang: remote exits but the channel waits on
    // inherited FDs). A binary "not proven reached ⇒ unreachable" stamped
    // that row unreachable and dropped it out of the redeploy sweep while
    // its update was mid-flight. With the attempt's own stage carried on the
    // result, the honest stamp is maybe_reached — which the sweep retries
    // like a reached box.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "",
      error: "SSH operation timed out after 30000ms",
      stage: "command",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-timeout",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(captured.patch).toMatchObject({
      status: "failed",
      lifecycle_state: "failed",
      // Retry-eligible like "reached": the fleet sweep's failed arm selects
      // both substates. Claiming reached would overstate the evidence —
      // the stamp says exactly what the transport could prove.
      lifecycle_substate: "live_update_failed_vm_maybe_reached",
    });

    consoleErrorSpy.mockRestore();
  });

  it("still stamps an instrumented connect-phase timeout unreachable — the command provably never ran", async () => {
    // The one timeout that IS honest 'unreachable': the stage says the SSH
    // handshake never completed, so nothing was dispatched. Recovery owns
    // the row (it probes the gateway and restarts the VM), and the sweep
    // must not manufacture its guaranteed daily failure.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "",
      error: "SSH operation timed out after 30000ms",
      stage: "connect",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-connect-timeout",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(captured.patch).toMatchObject({
      lifecycle_substate: "live_update_failed_vm_unreachable",
    });

    consoleErrorSpy.mockRestore();
  });

  it("keeps an uninstrumented operation timeout retry-eligible instead of claiming unreachability", async () => {
    // Results without a stage — the spawned host-script path or shapes
    // written before instrumentation — still cannot prove a bare operation
    // timeout never dispatched. The safe stamp is maybe_reached, not the
    // unreachable that removed these rows from the sweep.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "",
      error: "SSH operation timed out after 30000ms",
    });

    const { supabase, captured } = failedStampDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-bare-timeout",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(captured.patch).toMatchObject({
      lifecycle_substate: "live_update_failed_vm_maybe_reached",
    });

    consoleErrorSpy.mockRestore();
  });

  it("predicates the launch-failure stamp on the state and guest identity this attempt verified", async () => {
    // The completionBlock read is advisory — a racing update attempt or
    // lifecycle operation can move the row between it and this write, and a
    // stamp by id alone would clobber that newer state (another attempt's
    // 'redeploying' marker, a restore, a delete) or resurrect one its owner
    // already resolved. The write is scoped to the row still in-flight under
    // THIS attempt: blocked-lifecycle exclusions, status='redeploying' with
    // this attempt's transition stamp, plus the guest coordinates this
    // attempt launched against.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "VM missing",
      error: "",
    });

    const { supabase, writes } = failedStampDb();
    const result = await applyLiveUpdate(
      {
        id: "inst-owned",
        user_id: "user-123",
        provider: "openai",
        status: "running",
        lifecycle_state: "active",
        hetzner_server_id: 7,
        proxmox_vmid: 201,
        proxmox_node: "pve-1",
        host_id: "host-9",
        ipv4_address: "10.250.0.1",
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(writes).toHaveLength(2);
    // Write 0 is the pre-launch attempt claim: it verifies the snapshot the
    // boundary read just confirmed — status, lifecycle, transition and the
    // guest coordinates — before stamping this attempt's transition marker.
    const claim = writes[0];
    expect(claim.patch).toMatchObject({
      status: "redeploying",
      lifecycle_state: "provisioning",
    });
    expect(claim.filters).toContainEqual(["eq", "status", "running"]);
    expect(claim.filters).toContainEqual(["eq", "lifecycle_state", "active"]);
    expect(claim.filters).toContainEqual(["eq", "proxmox_vmid", 201]);
    expect(claim.filters).toContainEqual(["eq", "proxmox_node", "pve-1"]);
    expect(claim.filters).toContainEqual(["eq", "host_id", "host-9"]);
    expect(claim.filters).toContainEqual(["eq", "hetzner_server_id", 7]);
    expect(claim.filters).toContainEqual(["eq", "ipv4_address", "10.250.0.1"]);
    const attemptStamp = claim.patch.last_lifecycle_transition_at;
    expect(typeof attemptStamp).toBe("string");

    const failed = writes[1];
    expect(failed.patch).toMatchObject({
      status: "failed",
      lifecycle_state: "failed",
    });
    const filters = failed.filters;
    // Neither the pre-launch claim nor the launch-failure stamp may use .or()
    // alongside .select("id") (PostgREST < v14.4 #3707/#4619 42703).
    expect(claim.filters.some(([op]) => op === "or")).toBe(false);
    expect(filters.some(([op]) => op === "or")).toBe(false);
    // Still in-flight under THIS attempt: redeploying + provisioning with this
    // attempt's transition stamp — strictly excluding deleted, blocked
    // lifecycles, and failed-archive rows in a single .eq() query.
    expect(filters).toContainEqual(["eq", "status", "redeploying"]);
    expect(filters).toContainEqual(["eq", "lifecycle_state", "provisioning"]);
    expect(filters).toContainEqual(["eq", "last_lifecycle_transition_at", attemptStamp]);
    // The guest-identity coordinates the boundary reads compared.
    expect(filters).toContainEqual(["eq", "proxmox_vmid", 201]);
    expect(filters).toContainEqual(["eq", "proxmox_node", "pve-1"]);
    expect(filters).toContainEqual(["eq", "host_id", "host-9"]);
    expect(filters).toContainEqual(["eq", "hetzner_server_id", 7]);
    expect(filters).toContainEqual(["eq", "ipv4_address", "10.250.0.1"]);

    consoleErrorSpy.mockRestore();
  });

  it("pins the null archive pointer (and uses zero .or()) when claiming a failed row without a proxmox_vmid", async () => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase, writes } = liveUpdateDb({
      snapshot: {
        status: "failed",
        lifecycle_state: "failed",
        last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
        paused_reason: null,
        gateway_url: "https://agent.example.com",
        archive_uri: null,
        archive_sha256: "abc",
        proxmox_vmid: null,
      },
    });

    const result = await applyLiveUpdate(
      {
        id: "inst-failed-no-vmid",
        user_id: "user-123",
        provider: "openai",
        status: "failed",
        lifecycle_state: "failed",
        proxmox_vmid: null,
        hetzner_server_id: 7,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(true);
    expect(writes[0].filters).toContainEqual(["eq", "lifecycle_state", "failed"]);
    expect(writes[0].filters).toContainEqual(["is", "proxmox_vmid", null]);
    expect(writes[0].filters).toContainEqual(["is", "archive_uri", null]);
    expect(writes[0].filters.some(([op]) => op === "or")).toBe(false);
  });

  it("refuses before claiming when the fresh pre-attempt snapshot moved into a blocked failed-archive state", async () => {
    const { supabase, update } = liveUpdateDb({
      snapshot: {
        status: "failed",
        lifecycle_state: "failed",
        last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
        paused_reason: null,
        gateway_url: "https://agent.example.com",
        archive_uri: "s3://cold/archive.tar.zst",
        archive_sha256: "deadbeef",
        proxmox_vmid: null,
      },
    });

    const result = await applyLiveUpdate(
      {
        id: "inst-failed-archived",
        user_id: "user-123",
        provider: "openai",
        status: "failed",
        lifecycle_state: "failed",
        proxmox_vmid: null,
        hetzner_server_id: 7,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
  });

  it("prefers fresh preAttemptRow.proxmox_vmid and refuses coordinate drift before attempting claim", async () => {
    const { supabase: sb1, update: update1 } = liveUpdateDb({
      snapshot: {
        status: "failed",
        lifecycle_state: "failed",
        last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
        paused_reason: null,
        gateway_url: "https://agent.example.com",
        archive_uri: "s3://cold/archive.tar.zst",
        archive_sha256: "deadbeef",
        proxmox_vmid: 201,
      },
    });
    const res1 = await applyLiveUpdate(
      {
        id: "inst-null-vs-vmid",
        user_id: "user-123",
        provider: "openai",
        status: "failed",
        lifecycle_state: "failed",
        proxmox_vmid: null,
        hetzner_server_id: 7,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      sb1,
      { initiator: USER_LIVE_UPDATE }
    );
    expect(res1).toMatchObject({
      applied: false,
      error: expect.stringContaining("moved or was restored"),
    });
    expect(update1).not.toHaveBeenCalled();

    const { supabase: sb2, update: update2 } = liveUpdateDb({
      snapshot: {
        status: "failed",
        lifecycle_state: "failed",
        last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
        paused_reason: null,
        gateway_url: "https://agent.example.com",
        archive_uri: "s3://cold/archive.tar.zst",
        archive_sha256: "deadbeef",
        proxmox_vmid: null,
      },
    });
    const res2 = await applyLiveUpdate(
      {
        id: "inst-vmid-vs-null",
        user_id: "user-123",
        provider: "openai",
        status: "failed",
        lifecycle_state: "failed",
        proxmox_vmid: 201,
        hetzner_server_id: 7,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      sb2,
      { initiator: USER_LIVE_UPDATE }
    );
    expect(res2).toMatchObject({
      applied: false,
      error: expect.stringContaining("moved or was restored"),
    });
    expect(update2).not.toHaveBeenCalled();
  });

  it("leaves the row's new owner alone when the launch-failure stamp matches nothing", async () => {
    // The row moved between the advisory read and the stamp — another
    // attempt's 'redeploying' marker, a restore, a delete. The predicated
    // write no-ops (error-free zero-match) and the stale failure stands
    // down: the launch failure is still reported, but nothing overwrites
    // the row's new owner.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(log, "warn").mockImplementation(() => undefined);
    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "VM missing",
      error: "",
    });

    const { supabase, captured } = failedStampDb({ match: null });
    const result = await applyLiveUpdate(
      {
        id: "inst-moved",
        user_id: "user-123",
        provider: "openai",
        status: "running",
        lifecycle_state: "active",
        hetzner_server_id: 7,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({
      applied: false,
      error: "VM missing",
      initiator: USER_LIVE_UPDATE,
    });
    expect(captured.patch).toMatchObject({ lifecycle_state: "failed" });
    expect(warnSpy).toHaveBeenCalledWith(
      "update launch failed but the row moved before the failed stamp; leaving the row's new owner alone",
      expect.objectContaining({ failureType: "live_update_state_write_superseded" })
    );

    consoleErrorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("reads the Proxmox host-script timeout by its stage, not by the error string alone", () => {
    // The Proxmox launch path (runProxmoxHostScript) stamps the same stage
    // contract: a 90 s cap firing past connect cannot prove the launch
    // script never ran on the host — while a connect-phase cap can.
    expect(
      liveUpdateLaunchReach({
        stdout: "",
        stderr: "",
        error: "Proxmox SSH operation timed out after 90000ms",
        stage: "command",
      })
    ).toBe("maybe_reached");
    expect(
      liveUpdateLaunchReach({
        stdout: "",
        stderr: "",
        error: "Proxmox SSH operation timed out after 90000ms",
        stage: "ready",
      })
    ).toBe("maybe_reached");
    expect(
      liveUpdateLaunchReach({
        stdout: "",
        stderr: "",
        error: "Proxmox SSH operation timed out after 90000ms",
        stage: "connect",
      })
    ).toBe("unreachable");
    // A host-script non-zero exit proves the script ran on the HOST — but a
    // bare exit line without guest stderr cannot prove it got past the
    // VMID-bound prelude onto the guest, so the honest stamp is
    // maybe_reached, not reached. (The direct-SSH "Command exited with code"
    // string IS guest evidence and still reads reached.)
    expect(
      liveUpdateLaunchReach({
        stdout: "",
        stderr: "",
        error: "Proxmox host script exited with code 3",
      })
    ).toBe("maybe_reached");
    expect(
      liveUpdateLaunchReach({
        stdout: "",
        stderr: "",
        error: "Command exited with code 1",
      })
    ).toBe("reached");
    // The refusal markers still outrank everything — they are proof the
    // launch never got a command on a guest.
    expect(
      liveUpdateLaunchReach({
        stdout: "",
        stderr: "VMID-bound SSH refused: VM 4242 is not running",
        error: "",
        stage: "command",
      })
    ).toBe("unreachable");
  });

  it("passes Nous vault bundles through live updates without forcing an OPENAI key", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("serialized-nous-session")
      .mockReturnValueOnce("gateway-secret");
    (resolveNousDeploymentSecret as jest.Mock).mockReturnValue({
      apiKey: "",
      authBundle: {
        portalBaseUrl: "https://portal.nousresearch.com",
        inferenceBaseUrl: "https://inference-api.nousresearch.com/v1",
        clientId: "hermes-cli",
        accessToken: "access-token",
        refreshToken: "refresh-token",
      },
    });
    // A shared-host row must fail closed even if stale/user-controlled settings
    // request root access. The host Docker socket would cross tenant boundaries.
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({ enableRootAccess: true });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "4242\n",
      stderr: "",
    });

    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-456",
        user_id: "user-123",
        provider: "nous",
        host_id: "shared-host-1",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-nous",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    // The Nous OAuth bundle still resolves through resolveProviderDeploymentSecret
    // regardless of backend, so an empty session never forces an OPENAI key.
    expect(resolveNousDeploymentSecret).toHaveBeenCalledWith("serialized-nous-session");
    // Post gateway≡webfree collapse: a backend-unset row is webfree, so the WebUI
    // builder runs (not the legacy gateway buildAgentDeployScript). The resolved
    // empty Nous key flows through as an empty llmApiKey with inferenceProvider="nous"
    // — the "no forced OPENAI key" guarantee now lives on the WebUI path.
    expect(buildAgentDeployScript).not.toHaveBeenCalled();
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        inferenceProvider: "nous",
        llmApiKey: "",
        gatewayDockerAccess: false,
      })
    );
    expect(validateProviderApiKey).not.toHaveBeenCalled();
  });

  it("grants opted-in Docker access on a direct dedicated Hetzner VM", async () => {
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({ enableRootAccess: true });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "4242\n",
      stderr: "",
    });

    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-dedicated-hetzner",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 101,
        host_id: null,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayDockerAccess: true,
      })
    );
  });

  it("redacts provider validation errors before writing them to deploy logs", async () => {
    const consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    (validateProviderApiKey as jest.Mock).mockResolvedValue({
      valid: false,
      error: "request to https://generativelanguage.googleapis.com/v1beta/models?key=super-secret failed",
    });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "4242\n",
      stderr: "",
    });

    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-123",
        user_id: "user-123",
        provider: "gemini",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    const consoleOutput = stringifyMockCalls(consoleWarnSpy);

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    expect(consoleOutput).toContain("key=[REDACTED]");
    expect(consoleOutput).not.toContain("super-secret");

    consoleWarnSpy.mockRestore();
  });

  it("streams large Hetzner update bootstraps over SSH stdin instead of shell argv", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    const largeBootstrapScript = [
      "#!/bin/bash",
      ...Array.from({ length: 20_000 }, () => "echo oversized update payload"),
    ].join("\n");
    (buildWebUIBootstrapScript as jest.Mock).mockReturnValue(largeBootstrapScript);
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "4242\n",
      stderr: "",
    });

    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-large",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });

    const [, launchCommand, launchOptions] = (sshExec as jest.Mock).mock.calls[0];
    expect(launchCommand).toBe("bash -s");
    expect(String(launchCommand).length).toBeLessThan(100);
    expect(launchOptions).toEqual(
      expect.objectContaining({
        timeoutMs: 30_000,
        stdin: expect.any(String),
      })
    );
    expect(launchOptions.stdin).toContain("/tmp/hermes-update-inst-large.sh");
    expect(launchOptions.stdin).toContain("/tmp/hermes-update-wrapper-inst-large.sh");
  });

  it("marks rows redeploying with lifecycle_state=provisioning so the recovery cron picks them up", async () => {
    // Regression for 2026-05-17 incident: the inline status write here was
    // missing lifecycle_state, so recover-stuck-instances (filtered by
    // lifecycle_state IN failed/provisioning) never saw the 124 rows the
    // fleet-sync cron had marked redeploying. Locks in that the patch we
    // send carries both status AND lifecycle_state from buildInstanceLifecyclePatch.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });

    const { supabase, writes } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-lifecycle",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    expect(writes).toHaveLength(2);
    // The pre-launch attempt claim carries the redeploying lifecycle patch —
    // status AND lifecycle_state from buildInstanceLifecyclePatch — so the
    // row shows progress before the wrapper can possibly call back.
    expect(writes[0].patch).toMatchObject({
      status: "redeploying",
      lifecycle_state: "provisioning",
      gateway_url: "https://agent.example.com",
    });
    expect(writes[0].patch).toHaveProperty("updated_at");
    expect(writes[0].patch).toHaveProperty("last_lifecycle_transition_at");
    // The same attempt stamp the wrapper reports back as `a=` is what the
    // update-report route matches — the claim must carry it, not a later write.
    const attemptStamp = writes[0].patch.last_lifecycle_transition_at;
    expect(typeof attemptStamp).toBe("string");
    expect(writes[0].filters).toContainEqual(["eq", "last_lifecycle_transition_at", "2026-01-01T00:00:00.000Z"]);
    // Stamp the fleet-sync cursor on launch success so the daily :stable
    // sweep advances to the next-oldest cohort instead of re-rolling this
    // VM — guarded on this attempt still owning the row AND on a status
    // that still means the update is live: a box-side failed verdict that
    // landed mid-launch keeps this attempt's stamp but flips status to
    // 'failed', and that box must NOT be counted synced on stale evidence.
    expect(writes[1].patch).toEqual({ last_synced_at: expect.any(String), lifecycle_substate: null });
    expect(writes[1].filters).toContainEqual(["eq", "last_lifecycle_transition_at", attemptStamp]);
    expect(writes[1].filters).toContainEqual(["or", "status.eq.redeploying,status.eq.running"]);
  });

  it("has the attempt stamp down before launch, matching the wrapper's a= report key", async () => {
    // The fast-callback race: a wrapper report used to be able to land
    // while last_lifecycle_transition_at still carried the PREVIOUS
    // transition — the update-report route matches the report's `a` to
    // that column, so the callback could never attach to its attempt. The
    // claim must commit BEFORE the box receives the wrapper, and carry
    // the exact attempt stamp the callback URL echoes back.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });

    const { supabase, writes, update } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-attempt-stamp",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    // The claim write ran before the launch SSH — its invocation order
    // strictly precedes sshExec's, so no callback can outrun the stamp.
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      (sshExec as jest.Mock).mock.invocationCallOrder[0],
    );
    const attemptStamp = writes[0].patch.last_lifecycle_transition_at;
    expect(typeof attemptStamp).toBe("string");
    // …and it is the same stamp the wrapper reports back as `a`.
    const innerScript = String((sshExec as jest.Mock).mock.calls[0][2]?.stdin ?? "");
    const wrapperScript = extractEmbeddedScript(
      innerScript,
      "/tmp/hermes-update-wrapper-inst-attempt-stamp.sh"
    );
    expect(wrapperScript).toContain(`a=${attemptStamp}`);
  });

  it("refuses to claim a row whose 'redeploying' stamp is fresh — an in-flight attempt owns it", async () => {
    // Regression: the claim's compare-and-swap verifies the snapshot it
    // read, so a second launch reading the row ALREADY 'redeploying' used
    // to adopt the first attempt's stamp as its expected value and claim
    // the row out from under it — two wrappers on one guest. A fresh
    // 'redeploying' stamp means that attempt may still be running:
    // ordinary launches stand down before the claim write, before SSH.
    const infoSpy = jest.spyOn(log, "info").mockImplementation(() => undefined);
    const { supabase, update } = liveUpdateDb({
      snapshot: {
        status: "redeploying",
        lifecycle_state: "provisioning",
        last_lifecycle_transition_at: new Date(Date.now() - 60_000).toISOString(),
        paused_reason: null,
        gateway_url: "https://agent.example.com",
      },
    });

    const result = await applyLiveUpdate(
      {
        id: "inst-in-flight",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({
      applied: false,
      error: expect.stringContaining("already in flight"),
      initiator: USER_LIVE_UPDATE,
    });
    // Refused before the claim: no row write, no launch.
    expect(update).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      "live update refused: an attempt is already in flight",
      expect.objectContaining({ instanceId: "inst-in-flight" }),
    );
    infoSpy.mockRestore();
  });

  it("takes over a 'redeploying' row whose attempt stamp is old enough to be abandoned", async () => {
    // The recovery half of the in-flight gate: a launcher that died after
    // stamping leaves the row 'redeploying' forever. Past the takeover
    // bound the stamp is presumed abandoned — this attempt claims the row
    // (still compare-and-swapped on the abandoned snapshot, so a stamp
    // that lands in between still wins the row back) and launches.
    const abandonedStamp = new Date(Date.now() - 26 * 60 * 1000).toISOString();
    const { supabase, writes } = liveUpdateDb({
      snapshot: {
        status: "redeploying",
        lifecycle_state: "provisioning",
        last_lifecycle_transition_at: abandonedStamp,
        paused_reason: null,
        gateway_url: "https://agent.example.com",
      },
    });
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });

    const result = await applyLiveUpdate(
      {
        id: "inst-abandoned",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    // The takeover claim still pins the abandoned attempt's exact state —
    // a concurrent report or claim moving the row stands this attempt
    // down instead of sharing the guest.
    expect(writes[0].filters).toContainEqual(["eq", "status", "redeploying"]);
    expect(writes[0].filters).toContainEqual(["eq", "lifecycle_state", "provisioning"]);
    expect(writes[0].filters).toContainEqual(["eq", "last_lifecycle_transition_at", abandonedStamp]);
    // …and stamps THIS attempt's own identity, so the abandoned wrapper's
    // `a=` can never correlate again.
    const attemptStamp = writes[0].patch.last_lifecycle_transition_at;
    expect(attemptStamp).not.toBe(abandonedStamp);
    expect(sshExec).toHaveBeenCalled();
  });

  it("preserves the attempt stamp through the launch-failure patch so a late wrapper verdict still correlates", async () => {
    // Regression: the failure patch wrote a FRESH
    // last_lifecycle_transition_at, replacing the attempt stamp — but an
    // SSH that timed out past connect may have the wrapper still running
    // on the box, and its `ru` callback correlates by that stamp. The
    // report could never attach: the row sat failed while the box may
    // have finished the update. The failed stamp keeps THIS attempt's
    // stamp; updated_at records when the transition landed.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (sshExec as jest.Mock).mockResolvedValue({
      ok: false,
      stdout: "",
      stderr: "",
      error: "SSH operation timed out after 30000ms",
      stage: "command",
    });

    const { supabase, writes } = failedStampDb();
    const result = await applyLiveUpdate(
      {
        id: "inst-stamp-kept",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result.applied).toBe(false);
    const attemptStamp = writes[0].patch.last_lifecycle_transition_at;
    expect(writes[1].patch).toMatchObject({
      status: "failed",
      lifecycle_state: "failed",
      lifecycle_substate: "live_update_failed_vm_maybe_reached",
      last_lifecycle_transition_at: attemptStamp,
    });
    consoleErrorSpy.mockRestore();
  });

  it("hands the deferred row its exact snapshot back — including the substate the claim cleared", async () => {
    // The claim clears lifecycle_substate (the last failure's reach marker
    // describes ITS launch, not this one); the deferral contract is that
    // nothing changed, so the revert restores the snapshot's value — and
    // may only land while the row is still the claimed attempt itself:
    // 'redeploying' + 'provisioning' + this attempt's stamp. An orphan
    // cleanup moving the row to scheduled_for_deletion between the
    // completion read and the revert must not be undone.
    const snapshot = {
      status: "running",
      lifecycle_state: "active",
      lifecycle_substate: "live_update_failed_vm_reached",
      last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
      paused_reason: null,
      gateway_url: "https://agent.example.com",
    };
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout:
        `HERMES_INFLIGHT_GATE action=defer verdict=busy reason=in_flight_turn trigger=fleet_sync live=1 unreadable=0 gateway_active=0 gateway_unknown=0 deferrals=1 streak_s=60\n`,
      stderr: "",
    });
    const { supabase, writes } = liveUpdateDb({ snapshot });
    const FLEET_SYNC = systemLiveUpdate("fleet_sync");

    const result = await applyLiveUpdate(
      {
        id: "inst-defer-revert",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: FLEET_SYNC }
    );

    expect(result).toMatchObject({ applied: false, deferred: true, reason: "deferred_busy" });
    expect(writes).toHaveLength(2);
    // The claim replaced the stale reach marker with redeploy_dispatching…
    expect(writes[0].patch).toMatchObject({ lifecycle_substate: "redeploy_dispatching" });
    const attemptStamp = writes[0].patch.last_lifecycle_transition_at;
    // …the revert restores the whole snapshot, substate included…
    expect(writes[1].patch).toMatchObject({
      status: "running",
      lifecycle_state: "active",
      lifecycle_substate: "live_update_failed_vm_reached",
      last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
    });
    // …and only while the row is still exactly the claimed attempt —
    // stamp alone cannot resurrect a teardown or a settled verdict.
    expect(writes[1].filters).toContainEqual(["eq", "status", "redeploying"]);
    expect(writes[1].filters).toContainEqual(["eq", "lifecycle_state", "provisioning"]);
    expect(writes[1].filters).toContainEqual(["eq", "last_lifecycle_transition_at", attemptStamp]);
  });

  it("stamps redeploy_dispatching in the pre-launch CAS and clears it once SSH dispatch succeeds", async () => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase, writes } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-dispatching-substate",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: OPERATOR_LIVE_UPDATE }
    );

    expect(result).toMatchObject({ applied: true });
    expect(writes).toHaveLength(2);
    expect(writes[0].patch).toMatchObject({
      status: "redeploying",
      lifecycle_state: "provisioning",
      lifecycle_substate: "redeploy_dispatching",
    });
    expect(writes[1].patch).toMatchObject({
      lifecycle_substate: null,
      last_synced_at: expect.any(String),
    });
  });

  it("stands down before launch when the attempt claim matches nothing — the row moved under it", async () => {
    // The claim is a compare-and-swap: a racing attempt's stamp, a restore
    // or a delete between the snapshot read and this write zero-matches —
    // and now that the stamp is the pre-launch marker, matching nothing
    // must stop the launch itself, not just the later writes.
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(log, "warn").mockImplementation(() => undefined);
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });

    const { supabase, writes } = liveUpdateDb({
      updates: [{ match: null, error: null }],
    });

    const result = await applyLiveUpdate(
      {
        id: "inst-claim-lost",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({
      applied: false,
      error: "This computer moved or was restored since it was loaded. Refresh before updating.",
      initiator: USER_LIVE_UPDATE,
    });
    expect(sshExec).not.toHaveBeenCalled();
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "update attempt stamp matched nothing; the row moved before launch",
      expect.objectContaining({ failureType: "live_update_state_write_superseded" }),
    );
    consoleErrorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("fails before launch when the attempt claim write errors — no un-stamped box gets a callback URL", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });

    const { supabase } = liveUpdateDb({
      updates: [{ match: null, error: { message: "statement timeout" } }],
    });

    const result = await applyLiveUpdate(
      {
        id: "inst-claim-error",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({
      applied: false,
      error: "statement timeout",
      initiator: USER_LIVE_UPDATE,
    });
    expect(sshExec).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("still reports the launch when the post-launch row write fails, and logs the stale row", async () => {
    const logError = jest.spyOn(log, "error").mockImplementation(() => undefined);
    // Regression for an unchecked write: the update was launched on the box, but a
    // failed row write used to be ignored silently. The launch is real, so the
    // result stays applied (a caller seeing applied:false could start a second
    // update), and the failed write is logged.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });

    const { supabase } = liveUpdateDb({
      updates: [
        // The pre-launch claim lands; the last_synced bump's await fails.
        { match: { id: "row-claim" }, error: null },
        { match: null, error: { message: "statement timeout" } },
      ],
    });

    const result = await applyLiveUpdate(
      {
        id: "inst-state-write-fail",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toMatchObject({ applied: true, initiator: USER_LIVE_UPDATE });
    expect(logError).toHaveBeenCalledWith(
      "live update launched but the synced marker write failed",
      expect.any(Error),
      expect.objectContaining({ failureType: "live_update_state_write_failed", instanceId: "inst-state-write-fail" }),
    );
    logError.mockRestore();
  });

  it("wraps background manual updates with dashboard status reporting", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "4242\n",
      stderr: "",
    });

    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "inst-789",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });

    const [, launchCommand, launchOptions] = (sshExec as jest.Mock).mock.calls[0];
    expect(launchCommand).toBe("bash -s");
    const innerScript = String(launchOptions?.stdin ?? "");
    const wrapperScript = extractEmbeddedScript(
      innerScript,
      "/tmp/hermes-update-wrapper-inst-789.sh"
    );

    expect(wrapperScript).toContain("/api/u/inst-789");
    expect(wrapperScript).toContain('--data-urlencode "r=$2"');
    expect(wrapperScript).toContain("?s=$1&t=manual");
    // The outcome the update script left behind (kind, digests, reason) rides on the report.
    expect(wrapperScript).toContain('ru "succeeded" "completed" "" "$(hermes_result_extras)" || true');
    expect(wrapperScript).toContain(
      'ru "failed" "${reason:-exit_status_${status}}" "/tmp/hermes-update-inst-789.log" "$(hermes_result_extras)" || true'
    );
    expect(wrapperScript).toContain("echo W >&2");
  });

  it("launches Proxmox-backed live updates through the Proxmox host into the guest VM", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 201,
      privateIpv4: "10.250.20.51",
      gatewayHost: "agent-proxmox.example.com",
    });

    const { supabase, writes } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-a8e7efa045b5",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: null,
        host_id: null,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 201,
            privateIpv4: "10.250.20.51",
            gatewayHost: "agent-proxmox.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    expect(sshExec).not.toHaveBeenCalled();
    expect(runProxmoxHostScript).toHaveBeenCalledWith(
      expect.stringContaining("10.250.20.51"),
      expect.anything(),
      90_000
    );
    expect(runProxmoxHostScript).toHaveBeenCalledWith(
      expect.stringContaining("VMID='201'"),
      expect.anything(),
      90_000
    );
    // Post gateway≡webfree collapse: a backend-unset Proxmox row is webfree, so the
    // WebUI builder runs (not the legacy gateway buildAgentDeployScript). The guest
    // VM's inner Caddy must bind plain :80, so the WebUI builder gets fqdn="localhost"
    // (public TLS lives on the Proxmox host Caddy; using the public hostname here loops
    // /health on a 308 HTTPS redirect).
    expect(buildAgentDeployScript).not.toHaveBeenCalled();
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        fqdn: "localhost",
      })
    );
    // Both row writes (the pre-launch attempt claim and the last_synced bump)
    // are scoped to this instance.
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      expect(write.filters).toContainEqual(["eq", "id", "00000000-0000-4000-8000-a8e7efa045b5"]);
    }

    // Single-tenant VM guard must be present in the wrapper that lands in the guest
    // VM, so a misrouted deploy aborts before it can drop a peer Caddyfile alongside
    // the legitimate tenant's. Decode bastion → inner → wrapper to inspect.
    const bastionScript = String((runProxmoxHostScript as jest.Mock).mock.calls[0][0]);
    const innerB64 = bastionScript.match(/printf '%s' '([^']+)' \| base64 -d \| "\$\{GUEST_SSH\[@\]\}"/)?.[1];
    const innerScript = innerB64 ? Buffer.from(innerB64, "base64").toString("utf8") : "";
    const wrapperScript = extractEmbeddedScript(
      innerScript,
      "/tmp/hermes-update-wrapper-00000000-0000-4000-8000-a8e7efa045b5.sh"
    );
    expect(wrapperScript).toContain("/opt/hermes/instances");
    expect(wrapperScript).toContain("! -name \"00000000-0000-4000-8000-a8e7efa045b5\"");
    expect(wrapperScript).toContain('ru "failed" "stray_tenant_dir_collision"');
  });

  it("keeps the SSH readiness wait inside the host-script timeout so the unreachable-VM diagnostic can fire", async () => {
    // A powered-off VM drops packets instead of sending RST, so every readiness
    // probe burns its full ConnectTimeout. If the loop's worst case outruns the
    // runProxmoxHostScript cap, the cap fires first and `applyLiveUpdate` reports
    // "Proxmox SSH operation timed out after 90000ms" — hiding the "VM <id> is not
    // reachable over SSH at <ip>" message that actually names the fault. That is
    // what happened on 2026-07-16: measured against a real stopped VM the old
    // `seq 1 12` loop took 97s against a 90s cap, so the diagnostic was dead code
    // and a powered-off VM looked like a Proxmox SSH fault. Derive the budget from
    // the emitted script rather than hard-coding it, so retuning the loop must keep
    // the invariant true.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 201,
      privateIpv4: "10.250.20.51",
      gatewayHost: "agent-proxmox.example.com",
    });

    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-a8e7efa045b5",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: null,
        host_id: null,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 201,
            privateIpv4: "10.250.20.51",
            gatewayHost: "agent-proxmox.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    const call = (runProxmoxHostScript as jest.Mock).mock.calls[0];
    const script = String(call[0]);
    const timeoutMs = Number(call[2]);

    const attempts = Number(script.match(/SSH_READY_ATTEMPTS=(\d+)/)?.[1]);
    const connectTimeoutS = Number(script.match(/ConnectTimeout=(\d+)/)?.[1]);
    const sleepS = Number(script.match(/-lt "\$SSH_READY_ATTEMPTS" \]; then sleep (\d+)/)?.[1]);
    expect(attempts).toBeGreaterThan(0);
    expect(connectTimeoutS).toBeGreaterThan(0);
    expect(sleepS).toBeGreaterThan(0);
    // Before any SSH the host waits for the VM's guest agent, which attests the
    // host key the connection is pinned to; that wait shares the same cap.
    const agentAttempts = Number(script.match(/HERMES_GUEST_AGENT_ATTEMPTS=(\d+)/)?.[1]);
    const agentPingS = Number(script.match(/timeout (\d+) qm guest cmd "\$VMID" ping/)?.[1]);
    const agentSleepS = Number(script.match(/-lt "\$HERMES_GUEST_AGENT_ATTEMPTS" \]; then sleep (\d+)/)?.[1]);
    expect(agentAttempts).toBeGreaterThan(0);
    expect(agentPingS).toBeGreaterThan(0);
    expect(agentSleepS).toBeGreaterThan(0);

    // No sleep after the final attempt — it would only delay the diagnostic.
    // 10s is left for the qm config/status/guest exec calls between the waits.
    const agentWorstCaseS = agentAttempts * agentPingS + (agentAttempts - 1) * agentSleepS;
    const sshWorstCaseS = attempts * connectTimeoutS + (attempts - 1) * sleepS;
    expect((agentWorstCaseS + sshWorstCaseS + 10) * 1000).toBeLessThan(timeoutMs);

    // The diagnostic the budget exists to protect must still be emitted, and must
    // name the VM and IP rather than leaving the caller with a bare timeout.
    expect(script).toContain('echo "VM $VMID is not reachable over SSH at $PRIVATE_IP" >&2');
  });

  it("resolves the bastion host env from the instance's host (not HERMES_PROXMOX_TARGET)", async () => {
    // Without per-instance host binding, runProxmoxHostScript falls back to the
    // single global HERMES_PROXMOX_TARGET. With fixturenodea+fixturenodea sharing 10.250.20.0/24
    // and overlapping VMIDs, that misroutes updates to the wrong VM.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 304,
      privateIpv4: "10.250.20.84",
      gatewayHost: "agent-fixturenode1.example.com",
      hostSlug: "fixturenode1",
    });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-038497fcf02a",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: null,
        host_id: null,
        proxmox_node: "fixturenode1",
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 304,
            privateIpv4: "10.250.20.84",
            hostSlug: "fixturenode1",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    // resolveProxmoxHostEnv should have been asked to resolve the env for fixturenodea's
    // routing (slug/hostId/envPrefix derived from the instance, not from the
    // global HERMES_PROXMOX_TARGET env). `failClosed:true` so a slug that has
    // no matching PROXMOX_<SLUG>_* env throws instead of silently inheriting
    // the ambient PROXMOX_* values (2026-05-17 `fixturelegacy` regression).
    expect(resolveProxmoxHostEnv).toHaveBeenCalledWith(
      expect.objectContaining({ hostSlug: "fixturenode1", failClosed: true }),
      expect.anything()
    );
    // The env passed to runProxmoxHostScript must be the resolved one (object
    // returned from resolveProxmoxHostEnv), not raw process.env, so the
    // downstream call uses fixturenodea's PROXMOX_SSH_HOST instead of falling back
    // through resolveProxmoxTargetConfigurationUnlessHostResolved.
    const [, scriptEnv] = (runProxmoxHostScript as jest.Mock).mock.calls[0];
    expect(scriptEnv).not.toBe(process.env);
  });

  it("surfaces a structured error when the host slug has no matching PROXMOX_<SLUG>_* env", async () => {
    // Regression for 2026-05-17: eleven fixturenodea webui rows had `config.infrastructure.node="fixturelegacy"`
    // (a slug that never existed in Vercel env). With the old `failClosed:false`, resolveProxmoxHostEnv
    // silently returned process.env unchanged, runProxmoxHostScript then offered the stale ambient
    // PROXMOX_SSH_PRIVATE_KEY_B64 (last rotated 17d ago, pre the 2026-05-15 fixturenodea keyrotation), and
    // every redeploy returned "Live redeploy launch failed" — the underlying ssh2 "All configured
    // authentication methods failed" never reached the caller because it was masked by SSH-layer
    // language. With `failClosed:true`, the bad routing throws BEFORE the SSH attempt and we return
    // `{applied:false, error: "...has no matching environment overrides"}` synchronously.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 308,
      privateIpv4: "10.250.20.88",
      gatewayHost: "agent-fixturelegacy.example.com",
      node: "fixturelegacy",
    });
    (resolveProxmoxHostEnv as jest.Mock).mockImplementationOnce(() => {
      throw new Error(
        "Proxmox host routing config for fixturelegacy has no matching environment overrides"
      );
    });

    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-cf441605fbb0",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: null,
        host_id: null,
        proxmox_node: null,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 308,
            privateIpv4: "10.250.20.88",
            gatewayHost: "agent-fixturelegacy.example.com",
            node: "fixturelegacy",
          },
        },
      },
      "10.250.20.88",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toMatchObject({ applied: false, error: expect.stringContaining("fixturelegacy") });
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
  });

  it("does not emit the single-tenant guard for non-Proxmox (multi-tenant) hosts", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(null);


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "inst-hetzner",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    const innerScript = String((sshExec as jest.Mock).mock.calls[0]?.[2]?.stdin ?? "");
    const wrapperScript = extractEmbeddedScript(
      innerScript,
      "/tmp/hermes-update-wrapper-inst-hetzner.sh"
    );
    expect(wrapperScript).not.toContain("stray_tenant_dir_collision");
  });

  it("uses the WebUI bootstrap (not the gateway agent script) when instance.backend === 'webui'", async () => {
    // Regression for the auto-update gap surfaced 2026-05-01: applyLiveUpdate
    // was Proxmox-aware but always built the legacy gateway-agent deploy
    // script, so clicking "Update" on a WebUI-backed instance would have
    // deployed the wrong containers (`agent` + `agent-web` instead of
    // `webui` + `sidecar`) and broken the running agent. The fix branches
    // on instance.backend so WebUI runtimes get the right bootstrap.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 205,
      privateIpv4: "10.250.20.55",
      gatewayHost: "agent-webui.example.com",
    });
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({
      tavilyApiKey: "tav-key",
      firecrawlApiKey: "fc-key",
      enableRootAccess: true,
      terminalBackend: "docker",
    });
    const bankrAgentConfig = {
      walletAddress: "0x000000000000000000000000000000000000ba5e",
      apiKey: "bk_agent_wallet_key",
      walletId: "wlt_agent_123",
      withdrawalDestination: null,
    };
    (getBankrWalletForInstance as jest.Mock).mockResolvedValue({ id: "wallet-row" });
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(bankrAgentConfig);


    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-06dc49908569",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        cpu_limit: 2,
        ram_limit: 4096,
        config: {
          model: "kimi-k2.5",
          infrastructure: {
            provider: "proxmox",
            vmid: 205,
            privateIpv4: "10.250.20.55",
            gatewayHost: "agent-webui.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    // Critically: the WebUI builder must run; the gateway builder must NOT.
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledTimes(1);
    expect(buildWebUIBootstrapScript).toHaveBeenCalledTimes(1);
    expect(buildAgentDeployScript).not.toHaveBeenCalled();
    expect((runProxmoxHostScript as jest.Mock).mock.calls[0]?.[0]).toContain(
      "HERMES_TEST_TENANT_ISOLATION_GUARD"
    );

    // The WebUI builder must receive the right shape: stable webui password
    // (so already-issued bearer tokens keep working), per-row container
    // name, and the agent settings the row carries. For Proxmox specifically
    // the guest VM's inner Caddy must bind plain :80; TLS lives on the
    // public Proxmox host Caddy, so using the public hostname here causes
    // Caddy to issue a 308 HTTPS redirect loop for /health.
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceId: "00000000-0000-4000-8000-06dc49908569",
        containerName: "agent-00000000-0000-4000-8000-06dc49908569",
        fqdn: "localhost",
        cpuLimit: 2,
        ramLimit: 4096,
        defaultModel: "kimi-k2.5",
        webuiPassword: "gateway-secret",
        tavilyApiKey: "tav-key",
        firecrawlApiKey: "fc-key",
        bankr: bankrAgentConfig,
        gatewayDockerAccess: true,
        terminalBackend: "docker",
      })
    );
  });

  it("nulls personaSoulPrompt and pins the persisted operatoros image for an Operator OS WebUI update", async () => {
    // Regression for the Operator OS reversion bug: applyLiveUpdate resolved a
    // persona soul from the stored systemPrompt with no operatoros gate (a
    // leaked Bea soul would be re-seeded over the box's autonomy SOUL) and
    // passed no agentImage, so resolveWebUIAgentImage fell back to the env
    // default and every update regenerated compose on the vanilla image.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 206,
      privateIpv4: "10.250.20.56",
      gatewayHost: "agent-operatoros.example.com",
    });
    // A REAL authored soul as the stored prompt base — the un-gated path would
    // resolve it (persona-souls-accessor is unmocked here), so personaSoulPrompt
    // coming back null proves the flavor gate, not an unresolvable prompt.
    const beaSoul = getPersonaSoulPrompt("bea");
    expect(beaSoul.trim().length).toBeGreaterThan(500);
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({ systemPrompt: beaSoul });


    const { supabase } = liveUpdateDb();

    const result = await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-729aa83986c8",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          agentFlavor: "operatoros",
          webuiAgentImage: "ghcr.io/ashneil12/operatoros-agent:stable",
          infrastructure: {
            provider: "proxmox",
            vmid: 206,
            privateIpv4: "10.250.20.56",
            gatewayHost: "agent-operatoros.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        personaSoulPrompt: null,
        agentImage: "ghcr.io/ashneil12/operatoros-agent:stable",
      }),
      "update"
    );
  });

  it("fails closed when a legacy Operator OS row has no pinned image", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 208,
      privateIpv4: "10.250.20.58",
      gatewayHost: "agent-operatoros-noimage.example.com",
    });
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({ systemPrompt: "" });


    const { supabase } = liveUpdateDb();

    await expect(applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-729aa83986c8-noimage",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          agentFlavor: "operatoros",
          infrastructure: {
            provider: "proxmox",
            vmid: 208,
            privateIpv4: "10.250.20.58",
            gatewayHost: "agent-operatoros-noimage.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    )).rejects.toThrow("missing its pinned runtime image");

    expect(buildWebUIProvisioningArtifacts).not.toHaveBeenCalled();
  });

  it("still resolves the welcome persona soul on update for a non-operatoros WebUI row", async () => {
    // Companion guard: the operatoros gate must not over-fire — a plain
    // persona box keeps its authored soul re-seeded on the update path.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 207,
      privateIpv4: "10.250.20.57",
      gatewayHost: "agent-bea.example.com",
    });
    const beaSoul = getPersonaSoulPrompt("bea");
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({ systemPrompt: beaSoul });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "inst-bea",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 207,
            privateIpv4: "10.250.20.57",
            gatewayHost: "agent-bea.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        personaSoulPrompt: beaSoul,
      })
    );
    // No persisted image → no override; resolveWebUIAgentImage keeps its
    // existing env-fallback behavior for vanilla boxes.
    const webUIParams = (buildWebUIProvisioningArtifacts as jest.Mock).mock.calls[0][0];
    expect(webUIParams.agentImage).toBeUndefined();
  });

  it("drops persisted browser-sidecar opt-in during WebUI live update unless the deployment gate is enabled", async () => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({
      browserSidecarEnabled: true,
    });
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-06dc49908569-sidecar-gated",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          model: "kimi-k2.5",
        },
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(isProTierUser).not.toHaveBeenCalled();
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSidecarEnabled: false,
      })
    );
  });

  it("keeps persisted browser-sidecar opt-in during WebUI live update when the deployment gate is enabled", async () => {
    process.env.HERMES_BROWSER_SIDECAR_DEPLOY_ENABLED = "1";
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({
      browserSidecarEnabled: true,
    });
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-06dc49908569-sidecar-enabled",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          model: "kimi-k2.5",
        },
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(isProTierUser).toHaveBeenCalledWith("user-123");
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSidecarEnabled: true,
      })
    );
  });

  it("drops persisted browser-sidecar opt-in during WebUI live update when the tier no longer qualifies", async () => {
    process.env.HERMES_BROWSER_SIDECAR_DEPLOY_ENABLED = "1";
    (isProTierUser as jest.Mock).mockResolvedValue({
      ok: false,
      tier: "credit_base",
      reason: "tier_not_eligible",
    });
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({
      browserSidecarEnabled: true,
    });
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-06dc49908569-sidecar-tier-dropped",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {
          model: "kimi-k2.5",
        },
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(isProTierUser).toHaveBeenCalledWith("user-123");
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSidecarEnabled: false,
      })
    );
  });

  it("enables browser-sidecar by DEFAULT for a Pro+ WebUI instance with no explicit opt-in", async () => {
    process.env.HERMES_BROWSER_SIDECAR_DEPLOY_ENABLED = "1";
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    // getRuntimeAgentSettings defaults to {} in beforeEach → no explicit opt-in.
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-06dc49908569-sidecar-default",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: { model: "kimi-k2.5" },
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(isProTierUser).toHaveBeenCalledWith("user-123");
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({ browserSidecarEnabled: true })
    );
  });

  it("honors an explicit opt-out (browserSidecarEnabled: false) on a Pro+ WebUI instance", async () => {
    process.env.HERMES_BROWSER_SIDECAR_DEPLOY_ENABLED = "1";
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({ browserSidecarEnabled: false });
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "00000000-0000-4000-8000-06dc49908569-sidecar-optout",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: { model: "kimi-k2.5" },
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    // Opt-out short-circuits before the tier check and disables the sidecar.
    expect(isProTierUser).not.toHaveBeenCalled();
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({ browserSidecarEnabled: false })
    );
  });

  it("keeps Codex OAuth bundles when a WebUI row stores the openai-codex provider alias", async () => {
    const codexBundle = {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      lastRefresh: "2026-05-06T12:00:00.000Z",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("serialized-codex-session")
      .mockReturnValueOnce("gateway-secret");
    (resolveCodexDeploymentSecret as jest.Mock).mockReturnValue({
      apiKey: "",
      authBundle: codexBundle,
    });
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "inst-codex-webui",
        user_id: "user-123",
        provider: "openai-codex",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-codex",
        api_server_key_encrypted: "enc-gateway",
        config: {
          model: "gpt-5.5",
        },
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(resolveCodexDeploymentSecret).toHaveBeenCalledWith("serialized-codex-session");
    expect(buildWebUIProvisioningArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({
        inferenceProvider: "openai-codex",
        llmApiKey: "",
        codexAuthBundle: codexBundle,
      })
    );
    expect(validateProviderApiKey).not.toHaveBeenCalled();
  });

  it.each([undefined, false, true])("only synchronizes native terminal YAML for explicit apply intent %s", async (applyTerminalBackend) => {
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });
    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "inst-terminal-intent",
        user_id: "user-123",
        provider: "openai",
        backend: "webui",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      applyTerminalBackend === undefined
        ? { initiator: USER_LIVE_UPDATE }
        : { initiator: USER_LIVE_UPDATE, applyTerminalBackend },
    );

    expect(buildWebUIBootstrapScript).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      applyTerminalBackend === true
        ? { mode: "update", applyTerminalBackend: true, additionalProvisioningScript: expect.any(String) }
        : { mode: "update", additionalProvisioningScript: expect.any(String) },
    );
  });

  it("routes a backend-unset row through the WebUI (webfree) builder after the gateway≡webfree collapse", async () => {
    // Rows that pre-date the addition of the `backend` column have it unset/null,
    // which resolves to "gateway". Post gateway≡webfree collapse, isWebfreeBackend
    // returns true for "gateway" too, so the WebUI builder now runs for these rows
    // and the legacy gateway buildAgentDeployScript path is dormant (no backend value
    // routes to it). A "gateway"/unset box is treated identically to a "webui" box.
    (decryptApiKey as jest.Mock)
      .mockReturnValueOnce("plain-api-key")
      .mockReturnValueOnce("gateway-secret");
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });


    const { supabase } = liveUpdateDb();

    await applyLiveUpdate(
      {
        id: "inst-legacy",
        user_id: "user-123",
        provider: "openai",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        // No `backend` field — legacy row.
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );

    expect(buildWebUIBootstrapScript).toHaveBeenCalledTimes(1);
    expect(buildAgentDeployScript).not.toHaveBeenCalled();
  });
});

const USER_CONNECTED = "user_owned_bankr_account";
const HIVRA_PROVISIONED = "bankr_custodied_agent_wallet";
const bankrConfig = {
  walletAddress: "0x00000000000000000000000000000000000c0ffe",
  apiKey: "bk_test_runtime_key",
  walletId: "user:0x00000000000000000000000000000000000c0ffe",
  withdrawalDestination: null,
};

const USER_WALLET_ADDRESS = "0x00000000000000000000000000000000000c0ffe";
// Wallets from the user's own Bankr account that later reconnects replaced,
// oldest first, and the Hivra-created wallet the first connect replaced.
const K1_WALLET_ADDRESS = "0x0000000000000000000000000000000000000a11";
const OLDER_WALLET_ADDRESS = "0x0000000000000000000000000000000000000b22";
const HIVRA_WALLET_ADDRESS = "0x000000000000000000000000000000000000ba5e";

function walletRow(
  custodyModel: string,
  status: "active" | "pending" | "failed" | "revoked",
  overrides: Record<string, unknown> = {}
) {
  // A disconnect keeps the row's address; only the key is dropped.
  return {
    id: "wallet-row-1",
    status,
    evmAddress: USER_WALLET_ADDRESS,
    normalizedEvmAddress: USER_WALLET_ADDRESS,
    metadata: { custodyModel },
    ...overrides,
  };
}

describe("applyLiveUpdate release registry", () => {
  const instance = {
    id: "inst-rel",
    user_id: "user-123",
    provider: "openai",
    hetzner_server_id: 1,
    api_key_encrypted: "enc-api-key",
    api_server_key_encrypted: "enc-gateway",
    config: {},
  };
  const { supabase } = liveUpdateDb();
  const digest = `sha256:${"d".repeat(64)}`;

  beforeEach(() => {
    jest.clearAllMocks();
    (decryptApiKey as jest.Mock).mockReturnValue("plain-api-key");
    (resolveCodexDeploymentSecret as jest.Mock).mockReturnValue({ apiKey: "", authBundle: undefined });
    (resolveNousDeploymentSecret as jest.Mock).mockReturnValue({ apiKey: "plain-api-key", authBundle: undefined });
    (getAutoUpdateConfig as jest.Mock).mockReturnValue({ enabled: false, time: "06:00" });
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({});
    (getBankrWalletForInstance as jest.Mock).mockResolvedValue(null);
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(null);
    (isProTierUser as jest.Mock).mockResolvedValue({ ok: true, tier: "operator" });
    (decryptMemorySystemSecrets as jest.Mock).mockReturnValue(undefined);
    (validateProviderApiKey as jest.Mock).mockResolvedValue({ valid: true });
    (getProfileDeploymentState as jest.Mock).mockResolvedValue({ profileRoutes: [], profilesToRestore: [] });
    (resolveGatewayConfiguration as jest.Mock).mockReturnValue({ fqdn: "agent.example.com", gatewayUrl: "https://agent.example.com" });
    (buildWebUIProvisioningArtifacts as jest.Mock).mockReturnValue({ composeYaml: "c", caddyfile: "c", envFile: "e", configYaml: "c", hermesEnvFile: "h" });
    (buildWebUIBootstrapScript as jest.Mock).mockReturnValue("#!/bin/bash\necho webui ok\n");
    (resolveProviderBaseUrl as jest.Mock).mockReturnValue(undefined);
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(null);
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    (resolveUpdateImagePolicy as jest.Mock).mockResolvedValue({ policy: undefined, state: null });
    (resolveInstanceAgentImageRepo as jest.Mock).mockReturnValue(null);
  });

  const lastBootstrapOptions = () => (buildWebUIBootstrapScript as jest.Mock).mock.calls.at(-1)?.[2];

  it("asks the registry with the caller's intent and hands the chosen image to the update script", async () => {
    (resolveUpdateImagePolicy as jest.Mock).mockResolvedValueOnce({
      policy: { kind: "pinned", ref: `ghcr.io/o/n@${digest}`, digest },
      state: null,
    });

    const result = await applyLiveUpdate(instance, "127.0.0.1", {}, supabase, {
      initiator: USER_LIVE_UPDATE,
      imageIntent: "release",
    });

    expect(result.applied).toBe(true);
    expect(resolveUpdateImagePolicy).toHaveBeenCalledWith(supabase, "inst-rel", "release");
    expect(lastBootstrapOptions()).toMatchObject({
      mode: "update",
      imagePolicy: { kind: "pinned", ref: `ghcr.io/o/n@${digest}`, digest },
    });
  });

  it("leaves the image alone for updates that are not release updates (config redeploys, resizes, recovery)", async () => {
    await applyLiveUpdate(instance, "127.0.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE });
    expect(resolveUpdateImagePolicy).toHaveBeenCalledWith(supabase, "inst-rel", "current");
  });

  it("passes no policy for a box the registry does not govern, so it follows its floating tag as before", async () => {
    await applyLiveUpdate(instance, "127.0.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE, imageIntent: "release" });
    expect(lastBootstrapOptions()).not.toHaveProperty("imagePolicy");
  });

  it("does not launch an update it cannot place on a release", async () => {
    (resolveUpdateImagePolicy as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const result = await applyLiveUpdate(instance, "127.0.0.1", {}, supabase, {
      initiator: USER_LIVE_UPDATE,
      imageIntent: "release",
    });

    expect(result).toEqual({ applied: false, error: "Could not look up the release for this update", initiator: USER_LIVE_UPDATE });
    expect(sshExec).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("points the box's roller at the image repository its compose actually runs", async () => {
    (resolveInstanceAgentImageRepo as jest.Mock).mockReturnValueOnce("ghcr.io/example/agent-canary");
    await applyLiveUpdate(instance, "127.0.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE });
    const additional = lastBootstrapOptions().additionalProvisioningScript as string;
    const roller = Buffer.from(
      /printf '%s' '([^']+)' \| base64 -d(?: \| gunzip)? > \/usr\/local\/bin\/hermes-roll-inst-rel\.hermes-new/.exec(additional)![1],
      "base64"
    );
    const text = require("zlib").gunzipSync(roller).toString("utf8");
    expect(text).toContain('REPO="ghcr.io/example/agent-canary"');
  });
});

describe("applyLiveUpdate in-flight turn gate", () => {
  const FLEET_SYNC = systemLiveUpdate("fleet_sync");

  function supabaseCapturing() {
    const { supabase, writes } = liveUpdateDb();
    return { supabase, writes };
  }

  const row = (id: string) => ({
    id,
    user_id: "user-123",
    provider: "openai",
    backend: "gateway" as const,
    hetzner_server_id: 1,
    api_key_encrypted: "enc-api-key",
    api_server_key_encrypted: "enc-gateway",
    config: {},
  });

  function launchedInnerScript(): string {
    return String((sshExec as jest.Mock).mock.calls[0]?.[2]?.stdin ?? "");
  }

  function gateReport(fields: string) {
    return `HERMES_INFLIGHT_GATE ${fields}\n`;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (decryptApiKey as jest.Mock).mockReturnValue("plain-api-key");
    (getAutoUpdateConfig as jest.Mock).mockReturnValue({ enabled: false, time: "06:00" });
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({});
    (getBankrWalletForInstance as jest.Mock).mockResolvedValue(null);
    (isProTierUser as jest.Mock).mockResolvedValue({ ok: false, reason: "not_pro" });
    (validateProviderApiKey as jest.Mock).mockResolvedValue({ valid: true });
    (getProfileDeploymentState as jest.Mock).mockResolvedValue({ profileRoutes: [], profilesToRestore: [] });
    (resolveGatewayConfiguration as jest.Mock).mockReturnValue({
      fqdn: "agent.example.com",
      gatewayUrl: "https://agent.example.com",
    });
    (buildWebUIProvisioningArtifacts as jest.Mock).mockReturnValue({ configYaml: "config" });
    (buildWebUIBootstrapScript as jest.Mock).mockReturnValue("#!/bin/bash\necho webui ok\n");
    (resolveProviderBaseUrl as jest.Mock).mockReturnValue(undefined);
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(null);
  });

  it("checks the box for an in-flight turn before a system update writes or launches anything", async () => {
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout:
        gateReport(
          "action=proceed verdict=idle reason=no_turn_in_flight trigger=fleet_sync live=0 unreadable=0 gateway_active=0 gateway_unknown=0 deferrals=0 streak_s=0"
        ) + "4242\n",
      stderr: "",
    });
    const { supabase } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-gate-order"), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });

    expect(result).toMatchObject({ applied: true, initiator: FLEET_SYNC });
    const inner = launchedInnerScript();
    const gateScript = extractEmbeddedScript(inner, "/tmp/hermes-update-gate-inst-gate-order.sh");
    expect(gateScript).toBe(
      buildInFlightUpdateGateScript({
        instanceId: "inst-gate-order",
        trigger: "fleet_sync",
        budgetSeconds: INFLIGHT_UPDATE_GATE_BUDGET_SECONDS,
      })
    );
    const gateIdx = inner.indexOf('hermes_update_gate_report="$(bash /tmp/hermes-update-gate-inst-gate-order.sh');
    const deferExitIdx = inner.indexOf('*"action=defer"*) exit 0');
    const clearIdx = inner.indexOf("rm -f '/var/lib/hermes-update-deferrals-inst-gate-order.'*");
    const writeIdx = inner.indexOf("> /tmp/hermes-update-inst-gate-order.sh");
    const launchIdx = inner.indexOf("nohup bash /tmp/hermes-update-wrapper-inst-gate-order.sh");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(deferExitIdx).toBeGreaterThan(gateIdx);
    // A launched update ends every caller's streak, after the gate let it through.
    expect(clearIdx).toBeGreaterThan(deferExitIdx);
    expect(writeIdx).toBeGreaterThan(clearIdx);
    expect(launchIdx).toBeGreaterThan(writeIdx);
  });

  it.each([
    ["pending-resize sweep", "pending_resize_sweep" as const],
    ["unhealthy-box recovery", "unhealthy_recovery" as const],
  ])("runs the gate with the %s's own policy", async (_label, trigger) => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase } = supabaseCapturing();

    await applyLiveUpdate(row("inst-gate-trigger"), "127.0.0.1", {}, supabase, {
      initiator: systemLiveUpdate(trigger),
    });

    const gateScript = extractEmbeddedScript(launchedInnerScript(), "/tmp/hermes-update-gate-inst-gate-trigger.sh");
    expect(gateScript).toBe(
      buildInFlightUpdateGateScript({
        instanceId: "inst-gate-trigger",
        trigger,
        budgetSeconds: INFLIGHT_UPDATE_GATE_BUDGET_SECONDS,
      })
    );
    expect(gateScript).toContain(`TRIGGER='${trigger}'`);
  });

  // The gate runs inside the launch's SSH session. Its worst case (the probe's
  // budget plus slack, bounded in inflight-update-gate.test.ts) must come on top
  // of the lane's own launch time, or a slow Docker on the box would turn a
  // system update into a failed launch.
  it("gives a gated Hetzner launch its 30 s plus the gate's worst case", async () => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase } = supabaseCapturing();

    await applyLiveUpdate(row("inst-gate-hetzner"), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });

    const [, , options] = (sshExec as jest.Mock).mock.calls[0];
    expect(options.timeoutMs).toBeGreaterThanOrEqual(
      30_000 + (INFLIGHT_UPDATE_GATE_BUDGET_SECONDS + INFLIGHT_UPDATE_GATE_SLACK_SECONDS) * 1000
    );
    expect(options.timeoutMs).toBe(48_000);
  });

  it("gives a gated Proxmox launch its 90 s plus the gate's worst case", async () => {
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue({
      provider: "proxmox",
      vmid: 201,
      privateIpv4: "10.250.20.51",
      gatewayHost: "agent-proxmox.example.com",
    });
    (runProxmoxHostScript as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase } = supabaseCapturing();

    await applyLiveUpdate(
      {
        ...row("00000000-0000-4000-8000-5dae837fb4ed"),
        hetzner_server_id: null,
        host_id: null,
        config: {
          infrastructure: {
            provider: "proxmox",
            vmid: 201,
            privateIpv4: "10.250.20.51",
            gatewayHost: "agent-proxmox.example.com",
          },
        },
      },
      "",
      {},
      supabase,
      { initiator: FLEET_SYNC }
    );

    expect(runProxmoxHostScript).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      90_000 + (INFLIGHT_UPDATE_GATE_BUDGET_SECONDS + INFLIGHT_UPDATE_GATE_SLACK_SECONDS) * 1000
    );
  });

  it.each([
    ["user", USER_LIVE_UPDATE],
    ["operator", OPERATOR_LIVE_UPDATE],
  ])("keeps the lane's own launch timeout when the %s asked for the update (no gate to wait for)", async (_label, initiator) => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase } = supabaseCapturing();

    await applyLiveUpdate(row("inst-ungated"), "127.0.0.1", {}, supabase, { initiator });

    expect((sshExec as jest.Mock).mock.calls[0][2].timeoutMs).toBe(30_000);
  });

  it.each([
    ["defer", false],
    ["proceed", true],
  ])("the launch script writes and launches only when the gate does not defer (gate says %s)", (action, launches) => {
    // Run the launch script's own control flow with the gate swapped for a stub
    // that prints the given verdict, and the write/launch replaced by a marker.
    const id = `inst-gate-flow-${action}`;
    return (async () => {
      (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
      const { supabase } = supabaseCapturing();
      await applyLiveUpdate(row(id), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });
      const inner = launchedInnerScript();
      const stub = `#!/usr/bin/env bash\necho "HERMES_INFLIGHT_GATE action=${action} verdict=busy reason=in_flight_turn trigger=fleet_sync live=1 unreadable=0 gateway_active=0 gateway_unknown=0 deferrals=1 streak_s=0"\n`;
      const writeIdx = inner.indexOf(`printf '%s' '`, inner.indexOf("esac"));
      const gatePortion = inner
        .slice(0, writeIdx)
        .replace(/printf '%s' '[^']+' \| base64 -d > (\/tmp\/hermes-update-gate-[^\n]+)/, `printf '%s' '${Buffer.from(stub).toString("base64")}' | base64 -d > $1`);
      const run = spawnSync("bash", ["-c", `${gatePortion}\necho LAUNCHED`], { encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(`HERMES_INFLIGHT_GATE action=${action}`);
      expect(run.stdout.includes("LAUNCHED")).toBe(launches);
    })();
  });

  it("reports deferred_busy and leaves the row untouched when a turn is in flight", async () => {
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: gateReport(
        "action=defer verdict=busy reason=in_flight_turn trigger=fleet_sync live=1 unreadable=0 gateway_active=0 gateway_unknown=0 deferrals=2 streak_s=900"
      ),
      stderr: "",
    });
    const info = jest.spyOn(log, "info");
    const { supabase, writes } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-busy"), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });

    expect(result).toEqual({
      applied: false,
      deferred: true,
      reason: "deferred_busy",
      error: expect.stringContaining("in flight"),
      initiator: FLEET_SYNC,
      inFlightGate: {
        action: "defer",
        verdict: "busy",
        reason: "in_flight_turn",
        trigger: "fleet_sync",
        liveTurns: 1,
        unreadableMarkers: 0,
        gatewayActive: 0,
        gatewayUnknown: 0,
        deferrals: 2,
        streakSeconds: 900,
      },
    });
    // The pre-launch claim stamped the row, then the defer handed it the
    // snapshot back — net effect: no lifecycle patch and no last_synced_at.
    expect(writes).toHaveLength(2);
    expect(writes[0].patch).toMatchObject({ status: "redeploying" });
    const attemptStamp = writes[0].patch.last_lifecycle_transition_at;
    expect(writes[1].patch).toMatchObject({
      status: "running",
      lifecycle_state: "active",
      last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
    });
    expect(writes[1].patch).not.toHaveProperty("last_synced_at");
    expect(writes[1].filters).toContainEqual(["eq", "last_lifecycle_transition_at", attemptStamp]);
    expect(info).toHaveBeenCalledWith(
      "system live update deferred: agent turn in flight",
      expect.objectContaining({ instanceId: "inst-busy", trigger: "fleet_sync", deferrals: 2 })
    );
    info.mockRestore();
  });

  it("proceeds loudly once the deferral cap is reached", async () => {
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout:
        gateReport(
          "action=proceed verdict=busy reason=deferral_cap trigger=fleet_sync live=1 unreadable=0 gateway_active=0 gateway_unknown=0 deferrals=2 streak_s=172900"
        ) + "4242\n",
      stderr: "",
    });
    const warn = jest.spyOn(log, "warn");
    const { supabase, writes } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-capped"), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });

    expect(result).toMatchObject({
      applied: true,
      initiator: FLEET_SYNC,
      inFlightGate: { action: "proceed", reason: "deferral_cap", deferrals: 2 },
    });
    expect(writes[0].patch).toMatchObject({ status: "redeploying" });
    expect(writes[1].patch).toEqual({ last_synced_at: expect.any(String), lifecycle_substate: null });
    expect(warn).toHaveBeenCalledWith(
      "system live update proceeding past the in-flight gate",
      expect.objectContaining({ instanceId: "inst-capped", gateReason: "deferral_cap" })
    );
    warn.mockRestore();
  });

  it("says a deferral on an unknown verdict could not confirm the box was idle", async () => {
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: gateReport(
        "action=defer verdict=unknown reason=turn_state_unknown trigger=fleet_sync live=0 unreadable=0 gateway_active=0 gateway_unknown=1 deferrals=1 streak_s=0"
      ),
      stderr: "",
    });
    const info = jest.spyOn(log, "info");
    const warn = jest.spyOn(log, "warn");
    const { supabase, writes } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-unknown"), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });

    expect(result).toMatchObject({
      applied: false,
      deferred: true,
      reason: "deferred_unverified",
      error: expect.stringContaining("could not confirm that no agent turn is running"),
      inFlightGate: { verdict: "unknown", gatewayUnknown: 1 },
    });
    // Claim-then-revert: the row's state is what the snapshot read, untouched.
    expect(writes).toHaveLength(2);
    expect(writes[0].patch).toMatchObject({ status: "redeploying" });
    expect(writes[1].patch).toMatchObject({
      status: "running",
      lifecycle_state: "active",
      last_lifecycle_transition_at: "2026-01-01T00:00:00.000Z",
    });
    // Not a turn in flight: possibly a gateway that is failing, so it is loud.
    expect(warn).toHaveBeenCalledWith(
      "system live update deferred: could not confirm no agent turn is running",
      expect.objectContaining({
        instanceId: "inst-unknown",
        failureType: "live_update_deferred_unverified",
        verdict: "unknown",
        gatewayUnknown: 1,
      })
    );
    expect(info).not.toHaveBeenCalledWith("system live update deferred: agent turn in flight", expect.anything());
    info.mockRestore();
    warn.mockRestore();
  });

  it("warns when unhealthy-box recovery proceeds on an unknown verdict", async () => {
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout:
        gateReport(
          "action=proceed verdict=unknown reason=turn_state_unknown trigger=unhealthy_recovery live=- unreadable=- gateway_active=- gateway_unknown=- deferrals=0 streak_s=0"
        ) + "4242\n",
      stderr: "",
    });
    const warn = jest.spyOn(log, "warn");
    const { supabase, writes } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-recover-unknown"), "127.0.0.1", {}, supabase, {
      initiator: systemLiveUpdate("unhealthy_recovery"),
    });

    expect(result).toMatchObject({ applied: true, inFlightGate: { action: "proceed", verdict: "unknown" } });
    expect(writes[0].patch).toMatchObject({ status: "redeploying" });
    expect(warn).toHaveBeenCalledWith(
      "system live update proceeding past the in-flight gate",
      expect.objectContaining({
        instanceId: "inst-recover-unknown",
        trigger: "unhealthy_recovery",
        failureType: "live_update_gate_unverified",
      })
    );
    warn.mockRestore();
  });

  it("says so when a gated launch printed no gate report", async () => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const warn = jest.spyOn(log, "warn");
    const { supabase } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-noreport"), "127.0.0.1", {}, supabase, { initiator: FLEET_SYNC });

    expect(result).toMatchObject({
      applied: true,
      inFlightGate: { action: "proceed", verdict: "unknown", reason: "gate_report_missing" },
    });
    expect(warn).toHaveBeenCalledWith(
      "system live update launched without an in-flight gate report",
      expect.objectContaining({ instanceId: "inst-noreport" })
    );
    warn.mockRestore();
  });

  it.each([
    ["user", USER_LIVE_UPDATE],
    ["operator", OPERATOR_LIVE_UPDATE],
  ])("a %s-initiated update skips the gate but ends any deferral streak", async (_label, initiator) => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase } = supabaseCapturing();

    const result = await applyLiveUpdate(row("inst-user"), "127.0.0.1", {}, supabase, { initiator });

    expect(result).toEqual({ applied: true, initiator, inFlightGate: null });
    const inner = launchedInnerScript();
    expect(inner).not.toContain("hermes-update-gate-");
    expect(inner.split("\n")[0]).toBe("rm -f '/var/lib/hermes-update-deferrals-inst-user.'*");
  });

  it("refreshes the idle-gated update stack only where the box already runs it", async () => {
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "4242\n", stderr: "" });
    const { supabase } = supabaseCapturing();

    await applyLiveUpdate(row("inst-stack"), "127.0.0.1", {}, supabase, { initiator: USER_LIVE_UPDATE });

    const options = (buildWebUIBootstrapScript as jest.Mock).mock.calls[0][2];
    const refresh = String(options.additionalProvisioningScript);
    expect(refresh.startsWith("# Refresh the idle-gated update stack only where it is already installed.\nif [ -x '/usr/local/bin/hermes-roll-inst-stack' ]; then\n")).toBe(true);
    expect(refresh).toContain(
      buildIdleGatedUpdateProvisioningScript({ instanceId: "inst-stack", backend: "gateway" })
    );
    expect(refresh.trimEnd().endsWith("fi")).toBe(true);
    const syntax = spawnSync("bash", ["-n"], { input: refresh, encoding: "utf8" });
    expect(syntax.status).toBe(0);
  });
});

describe("resolveBankrRuntimeEnvPlanForUpdate", () => {
  const db = {} as SupabaseClient;
  let warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    warnSpy = jest.spyOn(log, "warn").mockImplementation(() => {});
    infoSpy = jest.spyOn(log, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it("preserves the box's key when the wallet lookup fails, with today's warning", async () => {
    (getBankrWalletForInstance as jest.Mock).mockRejectedValueOnce(new Error("connection reset"));

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "preserve",
      reason: "lookup_failed",
    });
    expect(buildInstanceBankrAgentConfig).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      "bankr agent config unavailable during live update",
      expect.objectContaining({ failureType: "bankr_agent_config_update_unavailable", instanceId: "inst-1" })
    );
  });

  it("preserves when there is no wallet row", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(null);

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "preserve",
      reason: "no_wallet",
    });
    expect(buildInstanceBankrAgentConfig).not.toHaveBeenCalled();
  });

  it("clears only a user-connected wallet the user disconnected, without decrypting anything", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(walletRow(USER_CONNECTED, "revoked"));

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "clear",
      reason: "user_disconnected",
      walletAddresses: [USER_WALLET_ADDRESS],
    });
    expect(buildInstanceBankrAgentConfig).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ instanceId: "inst-1", walletRowId: "wallet-row-1", bankrRuntimeEnv: "clear" })
    );
  });

  it("hands the update the disconnected wallet's address, lower-cased, so it clears only that wallet's values", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(
      walletRow(USER_CONNECTED, "revoked", {
        evmAddress: "0x00000000000000000000000000000000000C0FFE",
        normalizedEvmAddress: undefined,
      })
    );

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toMatchObject({
      action: "clear",
      walletAddresses: [USER_WALLET_ADDRESS],
    });
  });

  it("clears every wallet the row has delivered, not only its current one", async () => {
    // K1 was delivered with a restart; the user then reconnected (twice)
    // without one, so the box can still hold any earlier wallet.
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(
      walletRow(USER_CONNECTED, "revoked", {
        metadata: {
          custodyModel: USER_CONNECTED,
          priorUserConnectedAddresses: [OLDER_WALLET_ADDRESS, "0x0000000000000000000000000000000000000A11", "junk"],
          replacedProvisionedWallet: { bankrWalletId: "wlt_1", evmAddress: HIVRA_WALLET_ADDRESS },
        },
      })
    );

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "clear",
      reason: "user_disconnected",
      // Current first, then the most recent earlier wallet, then the Hivra one.
      walletAddresses: [USER_WALLET_ADDRESS, K1_WALLET_ADDRESS, OLDER_WALLET_ADDRESS, HIVRA_WALLET_ADDRESS],
    });
    expect(buildInstanceBankrAgentConfig).not.toHaveBeenCalled();
  });

  it("still clears the row's earlier wallets when its current address is unusable", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(
      walletRow(USER_CONNECTED, "revoked", {
        evmAddress: "",
        normalizedEvmAddress: null,
        metadata: { custodyModel: USER_CONNECTED, priorUserConnectedAddresses: [K1_WALLET_ADDRESS] },
      })
    );

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "clear",
      reason: "user_disconnected",
      walletAddresses: [K1_WALLET_ADDRESS],
    });
  });

  it("preserves, and warns, when a disconnected wallet row has no usable address", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(
      walletRow(USER_CONNECTED, "revoked", { evmAddress: "", normalizedEvmAddress: "not-an-address" })
    );

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "preserve",
      reason: "disconnected_address_unknown",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ failureType: "bankr_runtime_env_clear_without_address", instanceId: "inst-1" })
    );
  });

  it("upserts an active Hivra-provisioned wallet with no address set (today's script)", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(walletRow(HIVRA_PROVISIONED, "active"));
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValueOnce(bankrConfig);

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "upsert",
      config: bankrConfig,
      userConnected: false,
    });
  });

  it("upserts an active user-connected wallet with every address the row has delivered", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(
      walletRow(USER_CONNECTED, "active", {
        metadata: { custodyModel: USER_CONNECTED, priorUserConnectedAddresses: [OLDER_WALLET_ADDRESS, K1_WALLET_ADDRESS] },
      })
    );
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValueOnce(bankrConfig);

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "upsert",
      config: bankrConfig,
      userConnected: true,
      walletAddresses: [USER_WALLET_ADDRESS, K1_WALLET_ADDRESS, OLDER_WALLET_ADDRESS],
    });
  });

  it("puts the delivered wallet in the set once, so a new key for the same wallet refreshes profile copies", async () => {
    // K1 -> K2 on one address: nothing earlier to remember, but the set still
    // names the delivered wallet.
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(walletRow(USER_CONNECTED, "active"));
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValueOnce({
      ...bankrConfig,
      apiKey: "bk_test_runtime_key_k2",
      walletAddress: "0x00000000000000000000000000000000000C0FFE",
    });

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toMatchObject({
      action: "upsert",
      userConnected: true,
      walletAddresses: [USER_WALLET_ADDRESS],
    });
  });

  it("preserves when decrypting the key throws", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(walletRow(USER_CONNECTED, "active"));
    (buildInstanceBankrAgentConfig as jest.Mock).mockRejectedValueOnce(new Error("bad ciphertext"));

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "preserve",
      reason: "lookup_failed",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "bankr agent config unavailable during live update",
      expect.objectContaining({ failureType: "bankr_agent_config_update_unavailable" })
    );
  });

  it.each(["revoked", "pending", "failed"] as const)(
    "never clears a Hivra-provisioned wallet in status %s",
    async (status) => {
      (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce(walletRow(HIVRA_PROVISIONED, status));
      (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValueOnce(null);

      await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
        action: "preserve",
        reason: "not_deliverable",
      });
    }
  );

  it("never clears a row whose custody is unknown or missing", async () => {
    (getBankrWalletForInstance as jest.Mock).mockResolvedValueOnce({ id: "wallet-row", status: "revoked" });
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValueOnce(null);

    await expect(resolveBankrRuntimeEnvPlanForUpdate("inst-1", db)).resolves.toEqual({
      action: "preserve",
      reason: "not_deliverable",
    });
  });
});

describe("applyLiveUpdate BANKR_* reconcile flag", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (decryptApiKey as jest.Mock).mockReturnValue("plain-api-key");
    (getRuntimeAgentSettings as jest.Mock).mockReturnValue({});
    (getBankrWalletForInstance as jest.Mock).mockResolvedValue(null);
    (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(null);
    (isProTierUser as jest.Mock).mockResolvedValue({ ok: false, tier: "free" });
    (validateProviderApiKey as jest.Mock).mockResolvedValue({ valid: true });
    (getProfileDeploymentState as jest.Mock).mockResolvedValue({ profileRoutes: [], profilesToRestore: [] });
    (resolveGatewayConfiguration as jest.Mock).mockReturnValue({
      fqdn: "agent.example.com",
      gatewayUrl: "https://agent.example.com",
    });
    (buildWebUIProvisioningArtifacts as jest.Mock).mockReturnValue({
      composeYaml: "compose",
      caddyfile: "caddy",
      envFile: "env",
      configYaml: "config",
      hermesEnvFile: "hermesenv",
    });
    (buildWebUIBootstrapScript as jest.Mock).mockReturnValue("#!/bin/bash\necho webui ok\n");
    (resolveProviderBaseUrl as jest.Mock).mockReturnValue(undefined);
    (getProxmoxInfrastructure as jest.Mock).mockReturnValue(null);
    (sshExec as jest.Mock).mockResolvedValue({ ok: true, stdout: "1\n", stderr: "" });
  });

  async function webUIParamsFor(setup: () => void): Promise<Record<string, unknown>> {
    setup();
    const { supabase } = liveUpdateDb();
    const result = await applyLiveUpdate(
      {
        id: "inst-webfree",
        user_id: "user-123",
        provider: "openai",
        backend: "gateway",
        hetzner_server_id: 1,
        api_key_encrypted: "enc-api-key",
        api_server_key_encrypted: "enc-gateway",
        config: {},
      },
      "127.0.0.1",
      {},
      supabase,
      { initiator: USER_LIVE_UPDATE }
    );
    expect(result).toEqual({ applied: true, initiator: USER_LIVE_UPDATE, inFlightGate: null });
    const params = (buildWebUIProvisioningArtifacts as jest.Mock).mock.calls[0][0];
    // The bootstrap builder must see the very same params.
    expect((buildWebUIBootstrapScript as jest.Mock).mock.calls[0][1]).toBe(params);
    return params;
  }

  it("asks for a BANKR_* clear only for a disconnected user-connected wallet", async () => {
    const params = await webUIParamsFor(() => {
      (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(USER_CONNECTED, "revoked"));
    });

    expect(params.bankrRuntimeReconcile).toEqual({
      action: "clear_user_disconnected",
      walletAddresses: [USER_WALLET_ADDRESS],
    });
    expect(params.bankr).toBeNull();
  });

  it("hands the update script every wallet a disconnected row has delivered", async () => {
    const params = await webUIParamsFor(() => {
      (getBankrWalletForInstance as jest.Mock).mockResolvedValue(
        walletRow(USER_CONNECTED, "revoked", {
          metadata: { custodyModel: USER_CONNECTED, priorUserConnectedAddresses: [K1_WALLET_ADDRESS] },
        })
      );
    });

    expect(params.bankrRuntimeReconcile).toEqual({
      action: "clear_user_disconnected",
      walletAddresses: [USER_WALLET_ADDRESS, K1_WALLET_ADDRESS],
    });
  });

  it("asks for the yaml strip when a user-connected key is delivered", async () => {
    const params = await webUIParamsFor(() => {
      (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(USER_CONNECTED, "active"));
      (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(bankrConfig);
    });

    expect(params.bankrRuntimeReconcile).toEqual({ action: "replace_user_connected", walletAddresses: [USER_WALLET_ADDRESS] });
    expect(params.bankr).toBe(bankrConfig);
  });

  it("hands a connect every wallet the row has delivered, so profile copies of any of them are replaced", async () => {
    const params = await webUIParamsFor(() => {
      (getBankrWalletForInstance as jest.Mock).mockResolvedValue(
        walletRow(USER_CONNECTED, "active", {
          metadata: {
            custodyModel: USER_CONNECTED,
            priorUserConnectedAddresses: [K1_WALLET_ADDRESS],
            replacedProvisionedWallet: { evmAddress: HIVRA_WALLET_ADDRESS },
          },
        })
      );
      (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(bankrConfig);
    });

    expect(params.bankrRuntimeReconcile).toEqual({
      action: "replace_user_connected",
      walletAddresses: [USER_WALLET_ADDRESS, K1_WALLET_ADDRESS, HIVRA_WALLET_ADDRESS],
    });
  });

  it.each([
    ["the wallet lookup fails", () => (getBankrWalletForInstance as jest.Mock).mockRejectedValue(new Error("timeout"))],
    ["there is no wallet", () => (getBankrWalletForInstance as jest.Mock).mockResolvedValue(null)],
    [
      "the key can't be decrypted",
      () => {
        (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(USER_CONNECTED, "active"));
        (buildInstanceBankrAgentConfig as jest.Mock).mockRejectedValue(new Error("bad ciphertext"));
      },
    ],
    [
      "an active Hivra-provisioned wallet is delivered",
      () => {
        (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(HIVRA_PROVISIONED, "active"));
        (buildInstanceBankrAgentConfig as jest.Mock).mockResolvedValue(bankrConfig);
      },
    ],
    ["a Hivra-provisioned wallet is revoked", () => (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(HIVRA_PROVISIONED, "revoked"))],
    ["a Hivra-provisioned wallet is pending", () => (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(HIVRA_PROVISIONED, "pending"))],
    [
      "a disconnected user wallet has no usable address",
      () => (getBankrWalletForInstance as jest.Mock).mockResolvedValue(walletRow(USER_CONNECTED, "revoked", { evmAddress: "", normalizedEvmAddress: null })),
    ],
  ])("passes no flag (today's script) when %s", async (_label, setup) => {
    const warnSpy = jest.spyOn(log, "warn").mockImplementation(() => {});
    try {
      const params = await webUIParamsFor(setup);
      expect("bankrRuntimeReconcile" in params).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("resolveInstanceIpv4", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns the cached instance ipv4 without querying supabase or hetzner", async () => {
    const from = jest.fn();
    const supabase = { from } as unknown as SupabaseClient;

    await expect(
      resolveInstanceIpv4(
        {
          id: "inst-123",
          user_id: "user-123",
          provider: "openai",
          api_key_encrypted: "enc",
          ipv4_address: "203.0.113.10",
        },
        supabase
      )
    ).resolves.toBe("203.0.113.10");

    expect(from).not.toHaveBeenCalled();
    expect(getHetznerInstanceStatus).not.toHaveBeenCalled();
  });

  // F090: a provisioning row whose Hetzner server id is only a creation receipt
  // (no gateway yet) must not be read as the instance's live server.
  it("does not treat a creation receipt's server as the live server", async () => {
    (getHetznerInstanceStatus as jest.Mock).mockResolvedValue({ status: "provisioning", ipv4: "203.0.113.77" });

    await expect(
      resolveInstanceIpv4(
        {
          id: "inst-123",
          user_id: "user-123",
          provider: "openai",
          api_key_encrypted: "enc",
          status: "provisioning",
          hetzner_server_id: 42,
          gateway_url: null,
        },
        undefined
      )
    ).resolves.toBe("");

    expect(getHetznerInstanceStatus).not.toHaveBeenCalled();
  });
});
