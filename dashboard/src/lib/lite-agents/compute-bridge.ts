import "server-only";

import { execRefusalCopy, runLinkedCommand } from "@/lib/agent-links/exec";
import { loadOwnedRow } from "@/lib/agent-links/store";
import { decryptSecret } from "@/lib/crypto";
import { randomBytes, randomUUID } from "node:crypto";
import {
  executeGvisorComputerCommand,
  GvisorComputerError,
  mutateGvisorComputer,
  reserveAndDispatchManagedGvisor,
} from "@/lib/hivra/gvisor-computer-service";
import { checkManagedGvisorLaunchAuthority } from "@/lib/hivra/managed-gvisor-authority";
import { wakeAgentForUserAction } from "@/lib/hivra/sleep-aware";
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
import { loadComputer } from "@/lib/local-bridge/store";

export {
  listLiteComputeTargets,
  type LiteComputeTarget,
  type LiteComputeTargetsResult,
} from "./compute-targets";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ARGV_ITEMS = 32;
const MAX_ARG_CHARS = 4096;
const MAX_ARGV_BYTES = 16 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 8000;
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

function validateArgv(raw: unknown): string[] | null {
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

function truncateText(text: string): { value: string; truncated: boolean } {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return { value: text, truncated: false };
  return { value: text.slice(0, MAX_TOOL_OUTPUT_CHARS) + "\n...[truncated]", truncated: true };
}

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

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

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

export async function execLiteHomeComputer(input: {
  ownerId: string;
  agentId: string;
  computerId: string;
  argv: unknown;
  cwd?: unknown;
  ownerApproved: unknown;
  timeoutSeconds?: number;
}): Promise<LiteComputeExecResult> {
  if (input.ownerApproved !== true) {
    return { ok: false, status: 403, error: "owner_approval_required" };
  }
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
  ownerApproved?: unknown;
}): Promise<LiteComputeExecResult> {
  const invocation = buildCodingAgentInvocation({
    cli: input.cli,
    mode: input.mode,
    prompt: input.prompt,
    workdir: input.workdir,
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

const JOB_ID_PATTERN = /^job-[0-9a-f]{16}$/;
const DETACHED_JOB_DIR_BASE = "/tmp/hivra-lite-jobs";
const DETACHED_JOB_START_TIMEOUT_SECONDS = 25;
const DETACHED_JOB_POLL_TIMEOUT_SECONDS = 20;

export type StartLiteCloudComputerResult =
  | {
      ok: true;
      status: "ready" | "starting";
      target: LiteComputeTarget;
      message?: string;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      target?: LiteComputeTarget;
      manageUrl?: string;
      launchUrl?: string;
    };

export async function startLiteCloudComputer(
  ownerId: string,
  computerId?: string,
): Promise<StartLiteCloudComputerResult> {
  const cleanId = typeof computerId === "string" ? computerId.trim() : "";
  if (cleanId) {
    if (!UUID_PATTERN.test(cleanId)) {
      return { ok: false, status: 400, code: "invalid_computer_id", error: "invalid_computer_id" };
    }
    const row = await loadOwnedRow(ownerId, cleanId);
    if (!row) {
      return { ok: false, status: 404, code: "computer_not_found", error: "computer_not_found" };
    }
    const kind: LiteComputeTarget["kind"] =
      row.computer_substrate === "gvisor" ? "gvisor_sandbox" : "cloud_computer";
    const baseTarget: LiteComputeTarget = {
      id: row.id,
      kind,
      name: row.name?.trim() || (kind === "gvisor_sandbox" ? "Linux sandbox" : "Cloud computer"),
      label: kind === "gvisor_sandbox" ? "gVisor sandbox" : "Cloud computer",
      online: row.status === "running",
      status: row.status ?? "unknown",
    };

    if (kind === "gvisor_sandbox") {
      if (row.status === "running") {
        return { ok: true, status: "ready", target: { ...baseTarget, online: true, status: "running" } };
      }
      if (row.status === "provisioning" || row.status === "starting") {
        return {
          ok: true,
          status: "starting",
          target: baseTarget,
          message: "Your cloud sandbox is already starting up. Give it a few seconds and check again.",
        };
      }
      try {
        await mutateGvisorComputer(ownerId, row.id, { action: "start" });
        return { ok: true, status: "ready", target: { ...baseTarget, online: true, status: "running" } };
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
          return { ok: false, status, code: error.code, error: error.message, target: baseTarget };
        }
        return {
          ok: false,
          status: 503,
          code: "sandbox_start_failed",
          error: "Could not start your cloud sandbox right now.",
          target: baseTarget,
        };
      }
    }

    if (row.status === "running") {
      const wake = await wakeAgentForUserAction(row.id, { waitMs: 25_000 });
      if (wake.ok) {
        return {
          ok: true,
          status: "ready",
          target: { ...baseTarget, online: true, status: "running" },
          ...(wake.woke ? { message: "Woke your cloud computer and confirmed it is ready." } : {}),
        };
      }
      return {
        ok: false,
        status: wake.status,
        code: wake.code,
        error: wake.message,
        target: baseTarget,
      };
    }

    if (row.status === "provisioning" || row.status === "starting") {
      return {
        ok: true,
        status: "starting",
        target: baseTarget,
        message: "Your persistent cloud computer is starting up — give it ~20–40 seconds.",
      };
    }

    return {
      ok: false,
      status: 409,
      code: "computer_stopped",
      target: baseTarget,
      manageUrl: "/dashboard/computers",
      error:
        "That persistent cloud computer is powered off. Ask the owner to click Start in the Computer modal or /dashboard/computers (or use ensure_sandbox for an instant cloud Linux sandbox).",
    };
  }

  const listing = await listLiteComputeTargets(ownerId);
  const runningCloud = listing.targets.find((t) => t.kind === "cloud_computer" && t.online);
  if (runningCloud) {
    return startLiteCloudComputer(ownerId, runningCloud.id);
  }
  const startingCloud = listing.targets.find(
    (t) => t.kind === "cloud_computer" && (t.status === "provisioning" || t.status === "starting"),
  );
  if (startingCloud) {
    return {
      ok: true,
      status: "starting",
      target: startingCloud,
      message: "Your persistent cloud computer is starting up — give it ~20–40 seconds.",
    };
  }
  const stoppedCloud = listing.targets.find((t) => t.kind === "cloud_computer");
  if (stoppedCloud) {
    return {
      ok: false,
      status: 409,
      code: "computer_stopped",
      target: stoppedCloud,
      manageUrl: "/dashboard/computers",
      error:
        `${stoppedCloud.name} is powered off. Ask the owner to click Start in the Computer modal or /dashboard/computers (or use ensure_sandbox for an automatic Linux sandbox).`,
    };
  }
  return {
    ok: false,
    status: 404,
    code: "no_cloud_computer",
    launchUrl: "/dashboard/launch?kind=computer&start=1",
    error:
      "No persistent cloud computer is set up on this account yet. You can call ensure_sandbox for an automatic Linux sandbox, or send the owner to /dashboard/launch?kind=computer&start=1.",
  };
}

export type LiteDetachedJobStartResult =
  | {
      ok: true;
      jobId: string;
      targetKind: "cloud_computer" | "gvisor_sandbox";
      targetId: string;
      pid: number | null;
      status: "running";
    }
  | { ok: false; status: number; error: string };

export type LiteDetachedJobPollResult =
  | {
      ok: true;
      jobId: string;
      state: "running" | "finished" | "cancelled" | "not_found" | "exited_unknown";
      exitCode: number | null;
      output: string;
      truncated: boolean;
    }
  | { ok: false; status: number; error: string };

function cleanDetachedWorkdir(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "invalid";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_ARG_CHARS || trimmed.includes("\0")) return "invalid";
  return trimmed;
}

export async function startLiteDetachedJob(input: {
  ownerId: string;
  targetKind: unknown;
  targetId: string;
  argv: unknown;
  workdir?: unknown;
}): Promise<LiteDetachedJobStartResult> {
  if (input.targetKind !== "cloud_computer" && input.targetKind !== "gvisor_sandbox") {
    return { ok: false, status: 400, error: "detached_jobs_require_cloud_target" };
  }
  if (!UUID_PATTERN.test(input.targetId)) {
    return { ok: false, status: 400, error: "invalid_target_id" };
  }
  const argv = validateArgv(input.argv);
  if (!argv) {
    return { ok: false, status: 400, error: "invalid_argv" };
  }
  const workdir = cleanDetachedWorkdir(input.workdir);
  if (workdir === "invalid") {
    return { ok: false, status: 400, error: "invalid_workdir" };
  }

  const jobId = `job-${randomBytes(8).toString("hex")}`;
  const jobDir = `${DETACHED_JOB_DIR_BASE}/${jobId}`;
  const quotedCmd = argv.map(shellQuote).join(" ");
  const cdPart = workdir
    ? `cd ${shellQuote(workdir)} || { printf 'workdir not found: %s\\n' ${shellQuote(workdir)} >&2; printf '126\\n' > ${shellQuote(`${jobDir}/exit.tmp`)} && mv ${shellQuote(`${jobDir}/exit.tmp`)} ${shellQuote(`${jobDir}/exit`)}; exit 126; }; `
    : "";
  const innerScript = `${cdPart}${quotedCmd}; rc=$?; printf '%s\\n' "$rc" > ${shellQuote(`${jobDir}/exit.tmp`)} && mv ${shellQuote(`${jobDir}/exit.tmp`)} ${shellQuote(`${jobDir}/exit`)}`;
  const launcher = [
    "umask 077",
    `DIR=${shellQuote(jobDir)}`,
    'mkdir -p "$DIR"',
    `nohup /bin/bash -lc ${shellQuote(innerScript)} </dev/null >"$DIR/log" 2>&1 &`,
    "PID=$!",
    'printf \'%s\\n\' "$PID" > "$DIR/pid"',
    'printf \'HIVRA_DETACHED_PID=%s\\n\' "$PID"',
  ].join("; ");

  const execRes =
    input.targetKind === "cloud_computer"
      ? await execLiteCloudComputer(input.ownerId, input.targetId, ["/bin/bash", "-c", launcher], {
          timeoutSeconds: DETACHED_JOB_START_TIMEOUT_SECONDS,
        })
      : await execLiteGvisorSandbox(input.ownerId, input.targetId, ["/bin/bash", "-c", launcher]);

  if (!execRes.ok) {
    return execRes;
  }
  if (execRes.exitCode !== 0 && execRes.exitCode !== null) {
    return {
      ok: false,
      status: 500,
      error: execRes.stderr.trim() || `detached_job_start_failed (exit ${execRes.exitCode})`,
    };
  }
  const pidMatch = /HIVRA_DETACHED_PID=(\d+)/.exec(execRes.stdout);
  const pid = pidMatch ? Number.parseInt(pidMatch[1], 10) : null;
  return {
    ok: true,
    jobId,
    targetKind: input.targetKind,
    targetId: input.targetId,
    pid: Number.isFinite(pid) ? pid : null,
    status: "running",
  };
}

export async function pollLiteDetachedJob(input: {
  ownerId: string;
  targetKind: unknown;
  targetId: string;
  jobId: unknown;
  tailLines?: unknown;
  cancel?: unknown;
}): Promise<LiteDetachedJobPollResult> {
  if (input.targetKind !== "cloud_computer" && input.targetKind !== "gvisor_sandbox") {
    return { ok: false, status: 400, error: "detached_jobs_require_cloud_target" };
  }
  if (!UUID_PATTERN.test(input.targetId)) {
    return { ok: false, status: 400, error: "invalid_target_id" };
  }
  const jobId = typeof input.jobId === "string" ? input.jobId.trim() : "";
  if (!JOB_ID_PATTERN.test(jobId)) {
    return { ok: false, status: 400, error: "invalid_job_id" };
  }
  const tailLines =
    typeof input.tailLines === "number" && Number.isFinite(input.tailLines)
      ? Math.min(200, Math.max(10, Math.trunc(input.tailLines)))
      : 80;
  const cancel = input.cancel === true;
  const jobDir = `${DETACHED_JOB_DIR_BASE}/${jobId}`;

  const pollScript = [
    `DIR=${shellQuote(jobDir)}`,
    'if [ ! -d "$DIR" ]; then printf \'HIVRA_JOB_STATE=not_found\\n\'; exit 0; fi',
    'PID="$(cat "$DIR/pid" 2>/dev/null || true)"',
    cancel
      ? 'if [ ! -f "$DIR/exit" ] && [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then kill -TERM "$PID" 2>/dev/null || true; sleep 1; kill -KILL "$PID" 2>/dev/null || true; printf \'143\\n\' > "$DIR/exit.tmp" && mv "$DIR/exit.tmp" "$DIR/exit"; printf \'HIVRA_JOB_STATE=cancelled\\nHIVRA_JOB_EXIT=143\\n\'; else printf \'HIVRA_JOB_STATE=finished\\nHIVRA_JOB_EXIT=%s\\n\' "$(cat "$DIR/exit" 2>/dev/null || echo 0)"; fi'
      : 'if [ -f "$DIR/exit" ]; then printf \'HIVRA_JOB_STATE=finished\\nHIVRA_JOB_EXIT=%s\\n\' "$(cat "$DIR/exit" 2>/dev/null || echo 0)"; elif [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then printf \'HIVRA_JOB_STATE=running\\n\'; else printf \'HIVRA_JOB_STATE=exited_unknown\\n\'; fi',
    'printf \'---HIVRA_JOB_LOG---\\n\'',
    `if [ -f "$DIR/log" ]; then tail -n ${tailLines} "$DIR/log" | tail -c ${MAX_TOOL_OUTPUT_CHARS}; fi`,
  ].join("; ");

  const execRes =
    input.targetKind === "cloud_computer"
      ? await execLiteCloudComputer(input.ownerId, input.targetId, ["/bin/bash", "-c", pollScript], {
          timeoutSeconds: DETACHED_JOB_POLL_TIMEOUT_SECONDS,
        })
      : await execLiteGvisorSandbox(input.ownerId, input.targetId, ["/bin/bash", "-c", pollScript]);

  if (!execRes.ok) {
    return execRes;
  }

  const marker = "---HIVRA_JOB_LOG---\n";
  const markerIdx = execRes.stdout.indexOf(marker);
  const header = markerIdx >= 0 ? execRes.stdout.slice(0, markerIdx) : execRes.stdout;
  const rawLog = markerIdx >= 0 ? execRes.stdout.slice(markerIdx + marker.length) : "";
  const stateMatch = /HIVRA_JOB_STATE=(running|finished|cancelled|not_found|exited_unknown)/.exec(header);
  const state = (stateMatch?.[1] ?? "exited_unknown") as
    | "running"
    | "finished"
    | "cancelled"
    | "not_found"
    | "exited_unknown";
  const exitMatch = /HIVRA_JOB_EXIT=(-?\d+)/.exec(header);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : null;
  const trimmed = truncateText(rawLog);

  return {
    ok: true,
    jobId,
    state,
    exitCode: Number.isFinite(exitCode) ? exitCode : null,
    output: trimmed.value,
    truncated: trimmed.truncated || execRes.truncated,
  };
}
