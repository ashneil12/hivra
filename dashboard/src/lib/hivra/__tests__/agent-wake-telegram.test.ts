/** @jest-environment node */

import { NextRequest } from "next/server";
import { encryptSecret } from "@/lib/crypto";
import { createSupabaseMemoryDb, type SupabaseMemoryDb } from "@/test-utils/supabase-memory-db";
import { POST } from "@/app/api/webhooks/telegram-wake/[agentId]/route";
import { telegramWakeSecretToken } from "../telegram-wake/config";

const mockReadRow = jest.fn();
let mockChannelDb: SupabaseMemoryDb;
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table !== "hivra_agents") return mockChannelDb.db.from(table);
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq"]) q[m] = () => q;
      q.maybeSingle = () => mockReadRow();
      return q;
    },
  },
}));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());
const mockAfter = jest.fn();
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (task: () => unknown) => mockAfter(task) }));

const mockClaim = jest.fn();
const mockFinish = jest.fn();
const mockLogEvent = jest.fn();
jest.mock("../agent-sleep-store", () => ({
  ...jest.requireActual("../agent-sleep-store"),
  claimAgentWake: (...a: unknown[]) => mockClaim(...a),
  finishAgentWake: (...a: unknown[]) => mockFinish(...a),
  logAgentSleepEvent: (...a: unknown[]) => mockLogEvent(...a),
}));

const mockResolveTarget = jest.fn();
jest.mock("../agent-lifecycle-host", () => ({
  resolveHivraLifecycleTarget: (...a: unknown[]) => mockResolveTarget(...a),
}));

const mockRunScript = jest.fn();
const mockCreateSession = jest.fn();
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScript: (...a: unknown[]) => mockRunScript(...a),
  createManagedProxmoxHostScriptSession: (...a: unknown[]) => mockCreateSession(...a),
}));

const mockAcquire = jest.fn();
const mockRelease = jest.fn();
jest.mock("@/lib/proxmox/wake-admission", () => ({
  ...jest.requireActual("@/lib/proxmox/wake-admission"),
  acquireHostWakeSlot: (...a: unknown[]) => mockAcquire(...a),
  releaseHostWakeSlot: (...a: unknown[]) => mockRelease(...a),
}));

const mockLapsed = jest.fn();
jest.mock("../lapse-gate", () => ({ isStartBlockedForLapse: (...a: unknown[]) => mockLapsed(...a) }));

const mockReconcile = jest.fn();
jest.mock("../sleep-reconcile", () => ({ reconcileAgentSleep: (...a: unknown[]) => mockReconcile(...a) }));

const mockSsrfFetch = jest.fn();
jest.mock("@/lib/ssrf-safe-fetch", () => ({ ssrfSafeFetch: (...a: unknown[]) => mockSsrfFetch(...a) }));

const order: string[] = [];
const mockDisarm = jest.fn();
const mockRearm = jest.fn();
const mockSettle = jest.fn();
jest.mock("../telegram-wake/lifecycle", () => ({
  ...jest.requireActual("../telegram-wake/lifecycle"),
  disarmTelegramForWake: (...a: unknown[]) => mockDisarm(...a),
  rearmTelegramAfterFailedWake: (...a: unknown[]) => mockRearm(...a),
  settleTelegramAfterWake: (...a: unknown[]) => mockSettle(...a),
}));

import { ensureHivraAgentAwake } from "../agent-wake";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const VMID = 1234;

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: AGENT_ID,
    user_id: "user-1",
    status: "running",
    sleep_state: "napping",
    sleep_generation: 4,
    operation_id: null,
    cf_hostname: "agent-one.example.test",
    ram: 4,
    ...overrides,
  };
}

const target = {
  executionContext: {
    paths: { provisionerDirectory: "/opt/hivra/provisioner" },
    capacityPolicy: { mode: "observe", hostMemoryReserveMb: 2048, cpuCeilingDensity: 1, memoryCeilingDensity: 1 },
  },
  bindingTag: "hivra-tag-1",
  env: {},
  vmid: VMID,
};

function wakeReceipt(over: Record<string, unknown> = {}) {
  return `noise\nHIVRA_WAKE_RESULT ${JSON.stringify({
    ok: true, vmid: VMID, from: "napping", to: "awake", reason: "resumed", ms: 900, steps: { resume: 120, fixup: 300 },
    via: "socket", tries: 1, ...over,
  })}\n`;
}

const fast = { pollIntervalMs: 1 };


const disarmed = { previous: "armed", called: true, ok: true, ms: 37 };

describe("ensureHivraAgentAwake with a Telegram wake webhook", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.resetAllMocks();
    order.length = 0;
    mockChannelDb = createSupabaseMemoryDb({ tables: ["hivra_agent_telegram_wake", "hivra_agent_channel_wake", "hivra_agent_ingress", "proxmox_hosts"] });
    mockLapsed.mockResolvedValue(false);
    mockClaim.mockResolvedValue("claimed");
    mockFinish.mockResolvedValue(true);
    mockLogEvent.mockResolvedValue(true);
    mockResolveTarget.mockResolvedValue({ ok: true, target });
    mockRunScript.mockImplementation(async () => { order.push("host_script"); return { ok: true, stdout: wakeReceipt(), stderr: "" }; });
    mockAcquire.mockImplementation(async () => { order.push("admission"); return { admitted: true, freeMb: 9000, activeWakes: 0 }; });
    mockRelease.mockResolvedValue(undefined);
    mockSsrfFetch.mockResolvedValue({ status: 200 });
    mockDisarm.mockImplementation(async () => {
      // The delete must have finished before the host script starts.
      await new Promise((r) => setTimeout(r, 20));
      order.push("disarm_done");
      return disarmed;
    });
    mockRearm.mockResolvedValue(undefined);
    mockSettle.mockResolvedValue(undefined);
    mockReadRow.mockResolvedValue({ data: row(), error: null });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...saved };
  });

  it("authenticates the current Telegram arm, then leaves one failed wake ready to re-arm", async () => {
    const armId = "22222222-2222-4222-8222-222222222222";
    const staleArmId = "33333333-3333-4333-8333-333333333333";
    const signingSeed = "x".repeat(40);
    const botToken = `123456789:${"Ab_-".repeat(9)}`;
    process.env.HIVRA_TELEGRAM_WAKE_SECRET = signingSeed;
    process.env.ENCRYPTION_KEY = "ef".repeat(32);
    mockChannelDb.insertRow("hivra_agent_telegram_wake", {
      agent_id: AGENT_ID, user_id: "user-1", enabled: true, arm_id: armId, state: "armed",
      token_enc: encryptSecret(botToken), pending_since: null, next_attempt_at: null,
    });
    const lifecycle = jest.requireActual<typeof import("../telegram-wake/lifecycle")>("../telegram-wake/lifecycle");
    mockDisarm.mockImplementation(lifecycle.disarmTelegramForWake);
    mockRearm.mockImplementation(lifecycle.rearmTelegramAfterFailedWake);
    const fetchStub = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
      order.push("delete_webhook");
      return Response.json({ ok: true, result: true });
    });
    mockRunScript.mockImplementation(async () => {
      order.push("host_script");
      return { ok: true, stdout: wakeReceipt({ ok: false, to: "napping", reason: "resume_failed" }), stderr: "" };
    });
    const call = (arm: string) => POST(new NextRequest(
      `https://hooks.example.test/api/webhooks/telegram-wake/${AGENT_ID}`,
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": telegramWakeSecretToken(signingSeed, AGENT_ID, arm) },
        body: JSON.stringify({ update_id: 1 }),
      },
    ), { params: Promise.resolve({ agentId: AGENT_ID }) });

    expect((await call(staleArmId)).status).toBe(401);
    expect(mockAfter).not.toHaveBeenCalled();
    const answer = await call(armId);
    expect(answer.status).toBe(503);
    expect(answer.headers.get("Retry-After")).toBe("5");
    expect(mockAfter).toHaveBeenCalledTimes(1);
    expect(mockClaim).not.toHaveBeenCalled();
    await mockAfter.mock.calls[0][0]();

    expect(mockLapsed).toHaveBeenCalledWith(expect.objectContaining({ user_id: "user-1" }), "start");
    expect(mockClaim).toHaveBeenCalledTimes(1);
    expect(mockClaim).toHaveBeenCalledWith({ agentId: AGENT_ID, operationId: expect.any(String) });
    expect(mockFinish).toHaveBeenCalledWith({ ...mockClaim.mock.calls[0][0], result: "wake_failed" });
    expect(mockLogEvent).toHaveBeenCalledWith(expect.objectContaining({ agentId: AGENT_ID, trigger: "telegram" }));
    expect(order).toEqual(["delete_webhook", "host_script"]);
    expect(fetchStub).toHaveBeenCalledWith(
      `https://api.telegram.org/bot${botToken}/deleteWebhook`,
      expect.objectContaining({ method: "POST", body: '{"drop_pending_updates":false}' }),
    );
    expect(mockChannelDb.tables.hivra_agent_telegram_wake[0]).toMatchObject({
      state: "pending_arm", pending_since: expect.any(String), next_attempt_at: null,
    });
  });

  it("deletes the webhook after admission and before the host resumes the computer, and records the time", async () => {
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated" }), error: null });
    mockRunScript.mockImplementation(async () => {
      order.push("host_script");
      return { ok: true, stdout: wakeReceipt({ from: "hibernated", reason: "restored" }), stderr: "" };
    });
    const result = await ensureHivraAgentAwake(AGENT_ID, { trigger: "telegram", ...fast });
    expect(result.state).toBe("awake");
    expect(order).toEqual(["admission", "disarm_done", "host_script"]);
    expect(mockDisarm).toHaveBeenCalledWith(AGENT_ID);
    expect(mockRearm).not.toHaveBeenCalled();
    // The wake succeeded, so the "taken back" mark on the row is cleared.
    expect(mockSettle).toHaveBeenCalledWith(AGENT_ID, expect.objectContaining({ previous: "armed" }));
    expect(mockLogEvent).toHaveBeenCalledWith(expect.objectContaining({
      trigger: "telegram",
      detail: expect.objectContaining({ tg_disarm_ms: 37, tg_disarm_ok: true }),
    }));
  });

  it("keeps the bot armed when admission refuses the wake", async () => {
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated" }), error: null });
    mockAcquire.mockResolvedValue({ admitted: false, reason: "host_ram", freeMb: 100, activeWakes: 1, cap: 2, retryAfterSeconds: 30 });
    const result = await ensureHivraAgentAwake(AGENT_ID, { trigger: "telegram", ...fast });
    expect(result).toEqual({ state: "failed", reason: "capacity_host_ram" });
    expect(mockDisarm).not.toHaveBeenCalled();
    expect(mockRunScript).not.toHaveBeenCalled();
    expect(mockRearm).not.toHaveBeenCalled();
  });

  it.each([
    ["canary", "managed", "ssh_session", true],
    ["canary", "managed", "all", false],
    ["main", "managed", "ssh_session", false],
    ["canary", "self-managed", "ssh_session", false],
  ])("reuses the session only for explicit canonical Canary managed restore (%s %s %s)", async (ref, kind, flag, reuse) => {
    Object.assign(process.env, {
      VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
      VERCEL_GIT_COMMIT_REF: ref, VERCEL_GIT_REPO_OWNER: "ashneil12", VERCEL_GIT_REPO_SLUG: "hivra",
      HIVRA_FAST_WAKE: flag,
    });
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated" }), error: null });
    mockResolveTarget.mockResolvedValue({ ok: true, target: {
      ...target, executionContext: { ...target.executionContext, kind, provisionerChannel: "canary" },
    } });
    const run = jest.fn(async (script: string) => {
      order.push(script === "slot" || script === "release" ? script : "restore");
      return { ok: true, stdout: wakeReceipt({ from: "hibernated", reason: "restored" }), stderr: "" };
    });
    const close = jest.fn(() => order.push("close"));
    mockCreateSession.mockReturnValue({ run, close });
    mockAcquire.mockImplementation(async (_target, { runHostScript }) => {
      await runHostScript("slot");
      return { admitted: true, freeMb: 9000, activeWakes: 0 };
    });
    mockRelease.mockImplementation(async (_target, { runHostScript }) => { await runHostScript("release"); });
    mockSsrfFetch.mockImplementation(async () => { order.push("health"); return { status: 200 }; });
    await expect(ensureHivraAgentAwake(AGENT_ID, { trigger: "telegram", ...fast })).resolves.toMatchObject({ state: "awake" });
    if (reuse) {
      expect(mockCreateSession).toHaveBeenCalledTimes(1);
      expect(mockRunScript).not.toHaveBeenCalled();
      expect(order).toEqual(["slot", "disarm_done", "restore", "release", "health", "close"]);
    } else {
      expect(mockCreateSession).not.toHaveBeenCalled();
      expect(mockRunScript).toHaveBeenCalledTimes(3);
    }
  });

  it.each([
    ["host-ingress cutover without permit", { wake_ssh_session_until: null }, {}, {}, true],
    ["guest-ingress fresh VM (no ingress row)", null, {}, {}, true],
    ["rolled back clean guest route", { mode: "guest", phase: "rolled_back", wake_ssh_session_until: null }, {}, {}, true],
    ["active ingress lease", { lease_id: "lease-1" }, {}, {}, false],
    ["ingress last_error", { last_error: "cutover_failed" }, {}, {}, false],
    ["interrupted cutover", { phase: "forwarder" }, {}, {}, false],
    ["rebound route", { vmid: VMID + 1 }, {}, {}, false],
    ["wake_failed retry without permit", { wake_ssh_session_until: null }, { sleep_state: "wake_failed" }, {}, false],
    ["unknown funding", {}, { seat_funding: null }, {}, false],
    ["noncanonical", {}, {}, { VERCEL_GIT_COMMIT_REF: "main" }, false],
  ])("reuses a managed SSH session for paid Canary KVM hibernated restores (%s)", async (_case, ingressRow, agent, deployment, reuse) => {
    Object.assign(process.env, {
      VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
      VERCEL_GIT_COMMIT_REF: "canary", VERCEL_GIT_REPO_OWNER: "ashneil12", VERCEL_GIT_REPO_SLUG: "hivra",
      HIVRA_FAST_WAKE: "timing", HIVRA_HOST_INGRESS: "canary", ...deployment,
    });
    if (ingressRow !== null) {
      mockChannelDb.insertRow("hivra_agent_ingress", {
        agent_id: AGENT_ID, vmid: VMID, host_id: "pve-fixture", mode: "host", phase: "cutover",
        lease_id: null, last_error: null, generation: 3, wake_ssh_session_generation: 3,
        wake_ssh_session_until: new Date(Date.now() + 60_000).toISOString(), ...ingressRow,
      });
    }
    mockChannelDb.insertRow("proxmox_hosts", { id: "pve-fixture", ingress_mode: "canary" });
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated", seat_funding: "paid", computer_substrate: "proxmox-kvm", ...agent }), error: null });
    mockResolveTarget.mockResolvedValue({ ok: true, target: {
      ...target, executionContext: { ...target.executionContext, host: "pve-fixture", kind: "managed", provisionerChannel: "canary" },
    } });
    const hostReply = { ok: true, stdout: wakeReceipt({ from: "hibernated", reason: "restored" }), stderr: "" };
    const run = jest.fn(async (script: string) => {
      order.push(script === "slot" || script === "release" ? script : "restore");
      return { ...hostReply, sshReadyMs: script === "slot" ? 1000 : 0, sshSessionReused: script !== "slot" };
    });
    const close = jest.fn();
    mockRunScript.mockResolvedValue(hostReply);
    mockCreateSession.mockReturnValue({ run, close });
    mockAcquire.mockImplementation(async (_target, { runHostScript }) => {
      await runHostScript("slot");
      return { admitted: true, freeMb: 9000, activeWakes: 0 };
    });
    mockRelease.mockImplementation(async (_target, { runHostScript }) => { await runHostScript("release"); });
    await expect(ensureHivraAgentAwake(AGENT_ID, { trigger: "open", ...fast })).resolves.toMatchObject({ state: "awake" });
    expect(mockCreateSession).toHaveBeenCalledTimes(reuse ? 1 : 0);
    expect(mockRunScript).toHaveBeenCalledTimes(reuse ? 0 : 3);
    if (reuse) {
      expect(mockCreateSession).toHaveBeenCalledWith(target.env, expect.any(Number), { allowUnpinnedManaged: true });
      expect(order.filter(step => step !== "disarm_done")).toEqual(["slot", "restore", "release"]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(mockLogEvent).toHaveBeenCalledWith(expect.objectContaining({
        detail: expect.objectContaining({
          ssh_session_requested: true, ssh_session_reused: true, ssh_session_release_reused: true,
          ssh_ready_ms: 0, slot_release_ms: expect.any(Number),
        }),
      }));
    }
  });

  it("falls back cleanly to one-shot SSH and records telemetry when managed session creation returns null", async () => {
    Object.assign(process.env, {
      VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
      VERCEL_GIT_COMMIT_REF: "canary", VERCEL_GIT_REPO_OWNER: "ashneil12", VERCEL_GIT_REPO_SLUG: "hivra",
      HIVRA_FAST_WAKE: "timing",
    });
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated", seat_funding: "paid", computer_substrate: "proxmox-kvm" }), error: null });
    mockResolveTarget.mockResolvedValue({ ok: true, target: {
      ...target, executionContext: { ...target.executionContext, host: "pve-fixture", kind: "managed", provisionerChannel: "canary" },
    } });
    mockCreateSession.mockReturnValue(null);
    mockRunScript.mockResolvedValue({
      ok: true, stdout: wakeReceipt({ from: "hibernated", reason: "restored", steps: { slot_release: 1 } }), stderr: "", sshReadyMs: 1045,
    });
    await expect(ensureHivraAgentAwake(AGENT_ID, { trigger: "open", workDeadlineMs: Date.now() + 330_000, ...fast })).resolves.toMatchObject({ state: "awake" });
    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockRunScript).toHaveBeenCalledTimes(1);
    expect(mockRelease).not.toHaveBeenCalled();
    expect(mockLogEvent).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.objectContaining({
        ssh_session_requested: true,
        ssh_session_unavailable: true,
        ssh_session_reused: false,
        host_slot_release_requested: true,
        host_slot_release_confirmed: true,
      }),
    }));
  });

  it("closes the reused session and preserves the scoped slot on post-dispatch timeout/no-receipt failure", async () => {
    Object.assign(process.env, {
      VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
      VERCEL_GIT_COMMIT_REF: "canary", VERCEL_GIT_REPO_OWNER: "ashneil12", VERCEL_GIT_REPO_SLUG: "hivra",
      HIVRA_FAST_WAKE: "timing",
    });
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated", seat_funding: "paid", computer_substrate: "proxmox-kvm" }), error: null });
    mockResolveTarget.mockResolvedValue({ ok: true, target: {
      ...target, executionContext: { ...target.executionContext, host: "pve-fixture", kind: "managed", provisionerChannel: "canary" },
    } });
    const run = jest.fn(async (script: string) => {
      if (script === "slot") return { ok: true, stdout: "HERMES_WAKE_ADMISSION ADMIT active=0 cap=4 free_mb=9000\n", stderr: "", sshSessionReused: false };
      return { ok: false, stdout: "", stderr: "", error: "Proxmox SSH operation timed out after 120000ms", stage: "command", sshSessionReused: true };
    });
    const close = jest.fn();
    mockCreateSession.mockReturnValue({ run, close });
    mockAcquire.mockImplementation(async (_target, { runHostScript }) => {
      await runHostScript("slot");
      return { admitted: true, freeMb: 9000, activeWakes: 0 };
    });
    await expect(ensureHivraAgentAwake(AGENT_ID, { trigger: "open", workDeadlineMs: Date.now() + 330_000, ...fast })).resolves.toEqual({ state: "failed", reason: "host_script_failed" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(mockRelease).not.toHaveBeenCalled();
  });

  it.each([
    ["confirmed on host ingress", {}, { ok: true, steps: { slot_release: 0 } }, "awake", false, "inline_requested"],
    ["confirmed on fresh guest ingress (no ingress row)", null, { ok: true, steps: { slot_release: 0 } }, "awake", false, "inline_requested"],
    ["no release receipt falls back", {}, { ok: true, steps: {} }, "awake", true, "inline_requested"],
    ["capacity denied releases scoped slot", {}, { ok: false, to: "hibernated", reason: "capacity" }, "failed", true, "inline_requested"],
    ["unconfirmed start keeps slot until TTL", {}, { ok: false, to: "hibernated", reason: "start_unconfirmed" }, "failed", false, "inline_requested"],
    ["active ingress lease skips inline", { lease_id: "lease-1" }, { ok: true }, "awake", true, "route_ineligible"],
    ["interrupted cutover skips inline", { phase: "forwarder" }, { ok: true }, "awake", true, "route_ineligible"],
    ["retention enabled and saved state present", {}, { ok: true, steps: { slot_release: 0 } }, "awake", false, "inline_requested"],
    ["retention enabled and disk booted", {}, { ok: true, from: "cold", reason: "cold_started" }, "awake", true, "disk_boot"],
    ["retention enabled and unmarked stopped VM", {}, { ok: false, from: "cold", to: "cold", reason: "cold" }, "cold", true, "inline_requested"],
    ["retention enabled and disks stored", {}, { ok: false, from: "cold", to: "cold", reason: "stored" }, "failed", true, "inline_requested"],
    ["short budget", {}, { ok: true }, "awake", true, "insufficient_budget"],
  ])("releases a paid Canary restore's exact operation slot (%s)", async (_case, ingressRow, reply, state, release, decision) => {
    Object.assign(process.env, {
      VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
      VERCEL_GIT_COMMIT_REF: "canary", VERCEL_GIT_REPO_OWNER: "ashneil12", VERCEL_GIT_REPO_SLUG: "hivra",
      HIVRA_FAST_WAKE: "timing", HIVRA_HOST_INGRESS: "canary",
    });
    delete process.env.HIVRA_SLEEP_DROP_MEMORY_AFTER_DAYS;
    if (_case.startsWith("retention enabled")) process.env.HIVRA_SLEEP_DROP_MEMORY_AFTER_DAYS = "7";
    if (ingressRow !== null) {
      mockChannelDb.insertRow("hivra_agent_ingress", {
        agent_id: AGENT_ID, vmid: VMID, host_id: "pve-fixture", mode: "host", phase: "cutover",
        lease_id: null, last_error: null, generation: 3, wake_host_slot_release_generation: 3,
        wake_host_slot_release_until: new Date(Date.now() + 60_000).toISOString(), ...ingressRow,
      });
    }
    mockChannelDb.insertRow("proxmox_hosts", { id: "pve-fixture", ingress_mode: "canary" });
    mockReadRow.mockResolvedValue({ data: row({ sleep_state: "hibernated", seat_funding: "paid", computer_substrate: "proxmox-kvm" }), error: null });
    mockResolveTarget.mockResolvedValue({ ok: true, target: {
      ...target, executionContext: { ...target.executionContext, host: "pve-fixture", kind: "managed", provisionerChannel: "canary" },
    } });
    mockCreateSession.mockReturnValue(null);
    mockRunScript.mockImplementation(async () => {
      order.push("restore");
      return { ok: true, stdout: wakeReceipt({ from: "hibernated", reason: "restored", ...reply }), stderr: "" };
    });
    const scoped = decision === "inline_requested" || decision === "disk_boot";
    const budget = decision === "insufficient_budget" ? 165_000 : 330_000;
    await expect(ensureHivraAgentAwake(AGENT_ID, { trigger: "open", workDeadlineMs: Date.now() + budget, ...fast }))
      .resolves.toMatchObject({ state });
    const operationId = mockClaim.mock.calls[0][0].operationId;
    expect(mockAcquire.mock.calls[0][1].operationId).toBe(scoped ? operationId : undefined);
    expect(mockRunScript.mock.calls[0][0].includes(operationId)).toBe(scoped);
    expect(order.indexOf("admission")).toBeLessThan(order.indexOf("restore"));
    expect(mockRelease).toHaveBeenCalledTimes(release ? 1 : 0);
    if (release) expect(mockRelease.mock.calls[0][1].operationId).toBe(scoped ? operationId : undefined);
    const detail = mockLogEvent.mock.calls[0][0].detail;
    expect(detail.host_slot_release_decision).toBe(decision);
    if (scoped) expect(detail).toMatchObject({
      host_slot_release_requested: true, host_slot_release_confirmed: release === false && state === "awake",
    });
    else expect(detail).not.toHaveProperty("host_slot_release_requested");
  });

  it("keeps the bot armed when the host target cannot be resolved", async () => {
    mockResolveTarget.mockResolvedValue({ ok: false, code: "host_unknown" });
    const result = await ensureHivraAgentAwake(AGENT_ID, { trigger: "telegram", ...fast });
    expect(result.state).toBe("failed");
    expect(mockDisarm).not.toHaveBeenCalled();
  });

  it("puts the row back to waiting for the sweep when the wake fails after the delete", async () => {
    mockRunScript.mockResolvedValue({ ok: true, stdout: wakeReceipt({ ok: false, to: "napping", reason: "resume_failed" }), stderr: "" });
    const result = await ensureHivraAgentAwake(AGENT_ID, { trigger: "telegram", ...fast });
    expect(result).toEqual({ state: "failed", reason: "resume_failed" });
    expect(mockRearm).toHaveBeenCalledWith(AGENT_ID, disarmed);
    expect(mockSettle).not.toHaveBeenCalled();
  });

  it("goes on with the wake when the delete failed, and says so in the event", async () => {
    mockDisarm.mockResolvedValue({ previous: "armed", called: true, ok: false, ms: 5000 });
    const result = await ensureHivraAgentAwake(AGENT_ID, { trigger: "telegram", ...fast });
    expect(result.state).toBe("awake");
    expect(mockLogEvent).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ tg_disarm_ok: false }) }));
  });

  it("adds nothing to the event when there was no webhook, and kills stale sockets only for a wake that took a row back", async () => {
    process.env.HIVRA_TELEGRAM_WAKE = "on";
    process.env.HIVRA_TELEGRAM_WAKE_SECRET = "x".repeat(40);
    process.env.HIVRA_TELEGRAM_WAKE_BASE_URL = "https://hooks.example.test/api/webhooks/telegram-wake";
    // Configured, but this agent never opted in: its guest is left alone.
    mockDisarm.mockResolvedValue(null);
    await ensureHivraAgentAwake(AGENT_ID, { trigger: "open", ...fast });
    const detail = mockLogEvent.mock.calls[0][0].detail;
    expect(detail).not.toHaveProperty("tg_disarm_ms");
    expect(String(mockRunScript.mock.calls[0][0])).not.toContain("ss -K state established");
    mockDisarm.mockResolvedValue(disarmed);
    await ensureHivraAgentAwake(AGENT_ID, { trigger: "open", ...fast });
    expect(String(mockRunScript.mock.calls[1][0])).toContain("ss -K state established");
  });
});
