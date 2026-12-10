import "server-only";

import { execRefusalCopy, runLinkedCommand } from "@/lib/agent-links/exec";
import { linkTarget } from "@/lib/agent-links/eligibility";
import { loadOwnedRow } from "@/lib/agent-links/store";
import { decryptSecret } from "@/lib/crypto";
import { createHash, randomUUID } from "node:crypto";
import {
  executeGvisorComputerCommand,
  GvisorComputerError,
  mutateGvisorComputer,
  reserveAndDispatchManagedGvisor,
} from "@/lib/hivra/gvisor-computer-service";
import { checkManagedGvisorLaunchAuthority } from "@/lib/hivra/managed-gvisor-authority";
import {
  buildCodingAgentInvocation,
  detectMissingCodingCliHint,
} from "./coding-agent";
import { listLiteComputeTargets, type LiteComputeTarget } from "./compute-targets";
import {
  execViaRelay,
  HostRelayError,
  mintBridgeTicket,
} from "@/lib/infrastructure/host-relay";
import { resolveHostRelayEntitlement } from "@/lib/infrastructure/host-relay-entitlement";
import { isLocalBridgeEnabled } from "@/lib/local-bridge/flag";
import { findAllowance, loadComputer, loadRequestForAgent, transition } from "@/lib/local-bridge/store";

export {
  listLiteComputeTargets,
  type LiteComputeTarget,
  type LiteComputeTargetsResult,
} from "./compute-targets";

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ARGV_ITEMS = 32;
export const MAX_ARG_CHARS = 4096;
const MAX_ARGV_BYTES = 16 * 1024;
export const MAX_TOOL_OUTPUT_CHARS = 8000;
const HOME_TIMEOUT_SECONDS = 30;
const HOME_MAX_TIMEOUT_SECONDS = 75;
const CLOUD_DEFAULT_TIMEOUT_SECONDS = 45;
const CLOUD_MAX_TIMEOUT_SECONDS = 55;
const HOME_MAX_OUTPUT_BYTES = 65_536;

export type LiteComputeExecResult =
  | {
      ok: true;
      kind: "gvisor_sandbox" | "cloud_computer" | "home_computer";
      stdout: string;
      stderr: string;
      exitCode: number | null;
      truncated: boolean;
      durationMs?: number;
      hint?: string;
    }
  | { ok: false; status: number; error: string };

export function validateComputeArgv(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_ARGV_ITEMS) return null;
  let totalBytes = 0;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length < 1 || item.length > MAX_ARG_CHARS) return null;
    totalBytes += Buffer.byteLength(item, "utf8");
    if (totalBytes > MAX_ARGV_BYTES) return null;
    out.push(item);
  }
  return out;
}

const validateArgv = validateComputeArgv;

export function truncateComputeOutput(text: string): { value: string; truncated: boolean } {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return { value: text, truncated: false };
  return { value: text.slice(0, MAX_TOOL_OUTPUT_CHARS) + "\n...[truncated]", truncated: true };
}

const truncateText = truncateComputeOutput;

export async function execLiteGvisorSandbox(
  ownerId: string,
  sandboxId: string,
  rawArgv: unknown,
): Promise<LiteComputeExecResult> {
  if (!UUID_PATTERN.test(sandboxId)) {
    return { ok: false, status: 400, error: "invalid_sandbox_id" };
  }
  const argv = validateArgv(rawArgv);
  if (!argv) {
    return { ok: false, status: 400, error: "invalid_argv" };
  }

  try {
    const receipt = (await executeGvisorComputerCommand(ownerId, sandboxId, argv)) as Record<string, unknown> | null;
    const rawStdout = typeof receipt?.stdout === "string" ? receipt.stdout : "";
    const rawStderr = typeof receipt?.stderr === "string" ? receipt.stderr : "";
    const exitCode =
      typeof receipt?.exitCode === "number"
        ? receipt.exitCode
        : typeof receipt?.exit_code === "number"
          ? receipt.exit_code
          : 0;
    const out = truncateText(rawStdout);
    const err = truncateText(rawStderr);
    return {
      ok: true,
      kind: "gvisor_sandbox",
      stdout: out.value,
      stderr: err.value,
      exitCode,
      truncated: out.truncated || err.truncated || receipt?.truncated === true,
    };
  } catch (error) {
    if (error instanceof GvisorComputerError) {
      const status =
        error.code === "not_found"
          ? 404
          : error.code === "plan_required"
            ? 402
            : error.code === "conflict"
              ? 409
              : 503;
      return { ok: false, status, error: error.message };
    }
    return { ok: false, status: 500, error: "sandbox_exec_failed" };
  }
}

export function shellQuoteArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

const shellQuote = shellQuoteArg;

export async function execLiteCloudComputer(
  ownerId: string,
  computerId: string,
  rawArgv: unknown,
  options?: { timeoutSeconds?: number },
): Promise<LiteComputeExecResult> {
  if (!UUID_PATTERN.test(computerId)) {
    return { ok: false, status: 400, error: "invalid_computer_id" };
  }
  const argv = validateArgv(rawArgv);
  if (!argv) {
    return { ok: false, status: 400, error: "invalid_argv" };
  }

  try {
    const row = await loadOwnedRow(ownerId, computerId);
    if (!row) {
      return { ok: false, status: 404, error: "computer_not_found" };
    }
    if (row.computer_substrate === "gvisor") {
      return { ok: false, status: 400, error: "target_kind_mismatch" };
    }
    const side = linkTarget(row);
    if (!side.ok || side.lane !== "proxmox") {
      return { ok: false, status: 400, error: "unsupported_target" };
    }
    const command = argv.map(shellQuote).join(" ");
    const timeoutSeconds =
      typeof options?.timeoutSeconds === "number" && Number.isFinite(options.timeoutSeconds)
        ? Math.min(CLOUD_MAX_TIMEOUT_SECONDS, Math.max(5, Math.trunc(options.timeoutSeconds)))
        : CLOUD_DEFAULT_TIMEOUT_SECONDS;
    const outcome = await runLinkedCommand(ownerId, row, { command, timeoutSeconds });
    if (outcome.status === "refused") {
      const status =
        outcome.reason === "computer_not_running" || outcome.reason === "computer_asleep"
          ? 409
          : outcome.reason === "not_supported" || outcome.reason === "request_invalid"
            ? 400
            : 503;
      return { ok: false, status, error: execRefusalCopy(outcome.reason) };
    }
    const out = truncateText(outcome.stdout.toString("utf8"));
    const err = truncateText(outcome.stderr.toString("utf8"));
    return {
      ok: true,
      kind: "cloud_computer",
      stdout: out.value,
      stderr: err.value,
      exitCode: outcome.exitCode,
      truncated: out.truncated || err.truncated || outcome.stdoutTruncated || outcome.stderrTruncated,
      durationMs: outcome.durationMs,
    };
  } catch {
    return { ok: false, status: 500, error: "cloud_computer_exec_failed" };
  }
}

export async function authorizeHomeBridgeExecution(input: {
  ownerId: string;
  agentId: string;
  computerId: string;
  argv: string[];
  cwd: string | null;
  approvalId?: unknown;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const allowance = await findAllowance(input.ownerId, input.agentId, input.computerId);
  if (allowance && Date.parse(allowance.expires_at) > Date.now()) {
    return { ok: true };
  }
  const approvalId = typeof input.approvalId === "string" ? input.approvalId.trim() : "";
  if (!UUID_PATTERN.test(approvalId)) {
    return { ok: false, status: 403, error: "owner_approval_required" };
  }
  const reqRow = await loadRequestForAgent(input.ownerId, input.agentId, approvalId);
  const argvSha = createHash("sha256").update(JSON.stringify(input.argv)).digest("hex");
  if (
    !reqRow ||
    reqRow.status !== "approved" ||
    reqRow.computer_id !== input.computerId ||
    reqRow.argv_sha256 !== argvSha ||
    (reqRow.cwd ?? null) !== input.cwd ||
    Date.parse(reqRow.expires_at) <= Date.now()
  ) {
    return { ok: false, status: 403, error: "owner_approval_required" };
  }
  const claimed = await transition(reqRow.id, "approved", {
    status: "running",
    started_at: new Date().toISOString(),
  });
  if (!claimed) {
    return { ok: false, status: 409, error: "approval_already_used" };
  }
  return { ok: true };
}

export async function execLiteHomeComputer(input: {
  ownerId: string;
  agentId: string;
  computerId: string;
  argv: unknown;
  cwd?: unknown;
  ownerApproved?: unknown;
  approvalId?: unknown;
  timeoutSeconds?: number;
}): Promise<LiteComputeExecResult> {
  if (!isLocalBridgeEnabled()) {
    return { ok: false, status: 404, error: "local_bridge_disabled" };
  }
  const relayEntitlement = await resolveHostRelayEntitlement(input.ownerId);
  if (!relayEntitlement.allowed) {
    return { ok: false, status: 403, error: "builder_tier_required" };
  }
  if (!UUID_PATTERN.test(input.computerId) || !UUID_PATTERN.test(input.agentId)) {
    return { ok: false, status: 400, error: "invalid_target_id" };
  }
  const argv = validateArgv(input.argv);
  if (!argv) {
    return { ok: false, status: 400, error: "invalid_argv" };
  }
  const cwd =
    typeof input.cwd === "string" && input.cwd.trim() && input.cwd.trim().length <= 4096
      ? input.cwd.trim()
      : null;

  const authResult = await authorizeHomeBridgeExecution({
    ownerId: input.ownerId,
    agentId: input.agentId,
    computerId: input.computerId,
    argv,
    cwd,
    approvalId: input.approvalId,
  });
  if (!authResult.ok) return authResult;

  const computer = await loadComputer(input.ownerId, input.computerId);
  if (!computer || computer.revoked_at || !computer.bridge_key_encrypted) {
    return { ok: false, status: 404, error: "computer_not_found" };
  }

  const timeoutSeconds =
    typeof input.timeoutSeconds === "number" && Number.isFinite(input.timeoutSeconds)
      ? Math.min(HOME_MAX_TIMEOUT_SECONDS, Math.max(5, Math.trunc(input.timeoutSeconds)))
      : HOME_TIMEOUT_SECONDS;

  try {
    const ticket = mintBridgeTicket(decryptSecret(computer.bridge_key_encrypted), {
      ownerId: input.ownerId,
      agentId: input.agentId,
      computerId: computer.id,
      argv,
      cwd,
      timeoutSeconds,
      maxOutputBytes: HOME_MAX_OUTPUT_BYTES,
    });
    const reply = await execViaRelay(computer.id, ticket, {
      argv,
      ...(cwd ? { cwd } : {}),
      timeoutSeconds,
      maxOutputBytes: HOME_MAX_OUTPUT_BYTES,
    });
    if (!reply.ok) {
      return { ok: false, status: 409, error: reply.message || reply.error || "bridge_refused" };
    }
    const out = truncateText(reply.stdout ?? "");
    const err = truncateText(reply.stderr ?? "");
    return {
      ok: true,
      kind: "home_computer",
      stdout: out.value,
      stderr: err.value,
      exitCode: reply.exitCode,
      truncated: reply.truncated || out.truncated || err.truncated,
      durationMs: reply.durationMs,
    };
  } catch (error) {
    if (error instanceof HostRelayError) {
      return {
        ok: false,
        status: error.code === "host_offline" ? 409 : 503,
        error: error.message,
      };
    }
    return { ok: false, status: 500, error: "home_exec_failed" };
  }
}

export async function execLiteCodingAgent(input: {
  ownerId: string;
  agentId: string;
  targetKind: unknown;
  targetId: string;
  cli: unknown;
  mode?: unknown;
  prompt: unknown;
  workdir?: unknown;
  maxTurns?: unknown;
  ownerApproved?: unknown;
  approvalId?: unknown;
}): Promise<LiteComputeExecResult> {
  const invocation = buildCodingAgentInvocation({
    cli: input.cli,
    mode: input.mode,
    prompt: input.prompt,
    workdir: input.workdir,
    maxTurns: input.maxTurns,
  });
  if (!invocation.ok) {
    return { ok: false, status: 400, error: invocation.error };
  }

  let res: LiteComputeExecResult;
  if (input.targetKind === "cloud_computer") {
    res = await execLiteCloudComputer(input.ownerId, input.targetId, invocation.argv, {
      timeoutSeconds: CLOUD_MAX_TIMEOUT_SECONDS,
    });
  } else if (input.targetKind === "gvisor_sandbox") {
    res = await execLiteGvisorSandbox(input.ownerId, input.targetId, invocation.argv);
  } else if (input.targetKind === "home_computer") {
    res = await execLiteHomeComputer({
      ownerId: input.ownerId,
      agentId: input.agentId,
      computerId: input.targetId,
      argv: invocation.argv,
      cwd: invocation.workdir || undefined,
      ownerApproved: input.ownerApproved,
      approvalId: input.approvalId,
      timeoutSeconds: HOME_MAX_TIMEOUT_SECONDS,
    });
  } else {
    return { ok: false, status: 400, error: "invalid_target_kind" };
  }

  if (res.ok) {
    const hint = detectMissingCodingCliHint(res.stderr, res.exitCode);
    if (hint) {
      return { ...res, hint };
    }
  }
  return res;
}

export type EnsureLiteSandboxResult =
  | {
      ok: true;
      status: "ready" | "provisioning";
      created: boolean;
      target: LiteComputeTarget;
      message?: string;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

function buildSandboxName(rawAgentName?: string): string {
  const cleaned = (rawAgentName ?? "")
    .replace(/[^A-Za-z0-9 _-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 42);
  return cleaned ? `${cleaned} Sandbox` : "Personal Agent Sandbox";
}

const inFlightSandboxEnsures = new Map<string, Promise<EnsureLiteSandboxResult>>();

export async function ensureLiteCloudSandbox(
  ownerId: string,
  agentName?: string,
): Promise<EnsureLiteSandboxResult> {
  const pending = inFlightSandboxEnsures.get(ownerId);
  if (pending) return pending;
  const task = ensureLiteCloudSandboxInner(ownerId, agentName).finally(() => {
    if (inFlightSandboxEnsures.get(ownerId) === task) {
      inFlightSandboxEnsures.delete(ownerId);
    }
  });
  inFlightSandboxEnsures.set(ownerId, task);
  return task;
}

async function ensureLiteCloudSandboxInner(
  ownerId: string,
  agentName?: string,
): Promise<EnsureLiteSandboxResult> {
  const existing = await listLiteComputeTargets(ownerId);
  const runningSandbox = existing.targets.find(
    (t) => (t.kind === "gvisor_sandbox" || t.kind === "cloud_computer") && t.online,
  );
  if (runningSandbox) {
    return { ok: true, status: "ready", created: false, target: runningSandbox };
  }

  const provisioningSandbox = existing.targets.find(
    (t) =>
      (t.kind === "gvisor_sandbox" || t.kind === "cloud_computer") &&
      (t.status === "provisioning" || t.status === "starting"),
  );
  if (provisioningSandbox) {
    return {
      ok: true,
      status: "provisioning",
      created: false,
      target: provisioningSandbox,
      message: "Your cloud sandbox is already starting up. Give it a few seconds and try again.",
    };
  }

  const stoppedSandbox = existing.targets.find(
    (t) => t.kind === "gvisor_sandbox" && (t.status === "stopped" || t.status === "sleeping"),
  );
  if (stoppedSandbox) {
    try {
      await mutateGvisorComputer(ownerId, stoppedSandbox.id, { action: "start" });
      return {
        ok: true,
        status: "ready",
        created: false,
        target: { ...stoppedSandbox, online: true, status: "running" },
      };
    } catch (error) {
      if (error instanceof GvisorComputerError) {
        const status =
          error.code === "plan_required"
            ? 402
            : error.code === "capacity_limit"
              ? 403
              : error.code === "conflict"
                ? 409
                : 503;
        return { ok: false, status, code: error.code, error: error.message };
      }
      return {
        ok: false,
        status: 503,
        code: "sandbox_start_failed",
        error: "Could not wake your existing cloud sandbox right now. Try again in a moment.",
      };
    }
  }

  const gate = await checkManagedGvisorLaunchAuthority(ownerId);
  if (gate.ok === false) {
    return {
      ok: false,
      status: gate.status,
      code: gate.code,
      error: gate.message,
    };
  }

  const name = buildSandboxName(agentName);
  const launchRequestId = randomUUID();
  const cpu = Math.min(1, Math.max(0.5, gate.authority.maxCpu || 1));
  const ramGb = Math.min(2, Math.max(1, Math.floor((gate.authority.maxRamMb || 2048) / 1024) || 1));

  try {
    const result = await reserveAndDispatchManagedGvisor({
      userId: ownerId,
      launchRequestId,
      name,
      cpu,
      ramGb,
      authority: gate.authority,
    });
    if (result.state === "cleaned") {
      return {
        ok: false,
        status: 409,
        code: "managed_gvisor_cleaned",
        error: "Could not start a cloud sandbox right now. Try again in a moment.",
      };
    }
    const isReady = result.state === "ready";
    return {
      ok: true,
      status: isReady ? "ready" : "provisioning",
      created: true,
      target: {
        id: result.computerId,
        kind: "gvisor_sandbox",
        name,
        label: "gVisor sandbox",
        online: isReady,
        status: isReady ? "running" : "provisioning",
      },
      ...(isReady
        ? {}
        : { message: "Spinning up your Linux cloud sandbox now — it takes ~15–30 seconds." }),
    };
  } catch (error) {
    if (error instanceof GvisorComputerError) {
      const status =
        error.code === "plan_required"
          ? 402
          : error.code === "capacity_limit"
            ? 403
            : error.code === "conflict"
              ? 409
              : 503;
      return { ok: false, status, code: error.code, error: error.message };
    }
    return {
      ok: false,
      status: 500,
      code: "sandbox_provision_failed",
      error: "Could not spin up a cloud sandbox right now.",
    };
  }
}

