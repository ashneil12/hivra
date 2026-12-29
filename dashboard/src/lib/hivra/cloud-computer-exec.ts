import "server-only";

import {
  buildLinkExecHostScript,
  buildLinkExecPayload,
  LINK_EXEC_COMMAND_MAX,
  LINK_EXEC_STDIN_MAX,
  LINK_EXEC_TIMEOUT_MAX_SECONDS,
  parseLinkExecOutput,
  validExecRequest,
} from "@/lib/agent-links/exec-program";
import { resolveHivraAgentExecutionContext } from "@/lib/hivra/agent-execution-context";
import { executeGvisorComputerCommand, GvisorComputerError } from "@/lib/hivra/gvisor-computer-service";
import { isLockedDownEncryptedProxmoxRow } from "@/lib/hivra/proxmox-lockdown";
import { wakeForUserAction } from "@/lib/hivra/sleep-aware";
import { log } from "@/lib/logger";
import { runProxmoxHostScriptWithStdin } from "@/lib/services/proxmox-instance-service";
import { supabaseAdmin } from "@/lib/supabase";

const GVISOR_STDIN_MAX = 2 * 1024;
const GVISOR_ARGV_ITEM_MAX = 4096;
const DEFAULT_EXEC_TIMEOUT_SECONDS = 60;

export class CloudComputerExecError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = "CloudComputerExecError";
    this.code = code;
    this.statusCode = statusCode ?? statusForErrorCode(code);
  }
}

function statusForErrorCode(code: string): number {
  switch (code) {
    case "not_found":
      return 404;
    case "plan_required":
      return 402;
    case "invalid_request":
      return 400;
    case "stdin_too_large":
      return 413;
    case "conflict":
    case "not_ready":
    case "not_running":
    case "unsupported":
    case "accessd_required":
      return 409;
    default:
      return 503;
  }
}

export function supportsCloudComputerExecRow(row: Record<string, unknown>): boolean {
  if (Boolean(row.gvisor_sandbox_id) || row.computer_substrate === "gvisor") {
    return true;
  }
  const substrate = typeof row.computer_substrate === "string" ? row.computer_substrate : null;
  if (substrate !== null && substrate !== "proxmox-kvm") {
    return false;
  }
  return row.vmid != null && Number.isSafeInteger(Number(row.vmid)) && Number(row.vmid) >= 100 && row.infrastructure_binding_token_enforced !== false;
}

export function isProxmoxCloudComputerRow(row: Record<string, unknown>): boolean {
  if (Boolean(row.gvisor_sandbox_id) || row.computer_substrate === "gvisor") {
    return false;
  }
  const substrate = typeof row.computer_substrate === "string" ? row.computer_substrate : null;
  if (substrate !== null && substrate !== "proxmox-kvm") {
    return false;
  }
  return row.vmid != null && Number.isSafeInteger(Number(row.vmid)) && Number(row.vmid) >= 100;
}

function shellQuoteArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function argvToShellCommand(argv: string[]): string {
  if (argv.length === 3 && (argv[0] === "/bin/sh" || argv[0] === "/bin/bash") && argv[1] === "-lc") {
    return argv[2];
  }
  return argv.map(shellQuoteArg).join(" ");
}

export interface CloudComputerExecOptions {
  argv?: string[];
  command?: string;
  stdin?: Buffer;
  timeoutSeconds?: number;
  computerRow?: Record<string, unknown>;
}

export interface CloudComputerExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  timedOut?: boolean;
  durationMs?: number;
  substrate?: "gvisor" | "proxmox-kvm";
}

function maybeLookupOwnedComputer(userId: string, computerId: string) {
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return null;
  const queryBuilder = supabaseAdmin.from("hivra_agents");
  if (!queryBuilder || typeof queryBuilder.select !== "function") return null;
  return queryBuilder
    .select("*")
    .eq("id", computerId)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .maybeSingle();
}

function maybeLookupInstanceEncryptionPosture(computerId: string) {
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return null;
  const queryBuilder = supabaseAdmin.from("hivra_instance_encryption_keys");
  if (!queryBuilder || typeof queryBuilder.select !== "function") return null;
  return queryBuilder
    .select("encryption_tier,lockdown_verified_at")
    .eq("instance_id", computerId)
    .maybeSingle();
}

export async function executeCloudComputerCommand(
  userId: string,
  computerId: string,
  options: CloudComputerExecOptions,
): Promise<CloudComputerExecResult> {
  const timeoutSeconds = Math.max(
    1,
    Math.min(LINK_EXEC_TIMEOUT_MAX_SECONDS, Math.trunc(options.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_SECONDS)),
  );
  const stdin = options.stdin ?? Buffer.alloc(0);
  if (stdin.length > LINK_EXEC_STDIN_MAX) {
    throw new CloudComputerExecError("stdin_too_large", "Stdin exceeds 512 KB maximum.", 413);
  }

  const rawArgv = Array.isArray(options.argv) && options.argv.length > 0 ? options.argv : null;
  const shellCommand =
    typeof options.command === "string" && options.command.trim()
      ? options.command
      : rawArgv
        ? argvToShellCommand(rawArgv)
        : "";

  if (!shellCommand.trim()) {
    throw new CloudComputerExecError("invalid_request", "Provide a command or argv array.", 400);
  }
  if (Buffer.byteLength(shellCommand, "utf8") > LINK_EXEC_COMMAND_MAX || shellCommand.includes("\0")) {
    throw new CloudComputerExecError("invalid_request", "Command exceeds 16 KB limit or contains NUL bytes.", 400);
  }

  let row: Record<string, unknown> | null = null;
  let error: { message?: string } | null = null;
  if (options.computerRow) {
    row = options.computerRow;
  } else {
    const lookupPromise = maybeLookupOwnedComputer(userId, computerId);
    if (!lookupPromise) {
      const argv = rawArgv ?? ["/bin/sh", "-lc", shellCommand];
      const gvisorRes = (await executeGvisorComputerCommand(userId, computerId, argv)) as Record<string, unknown>;
      return {
        exitCode: Number.isInteger(gvisorRes?.exitCode) ? Number(gvisorRes.exitCode) : 0,
        stdout: typeof gvisorRes?.stdout === "string" ? gvisorRes.stdout : "",
        stderr: typeof gvisorRes?.stderr === "string" ? gvisorRes.stderr : "",
        substrate: "gvisor",
      };
    }
    const res = await lookupPromise;
    row = (res.data as Record<string, unknown> | null) ?? null;
    error = res.error;
  }
  if (error) {
    throw new CloudComputerExecError("database_failed", "Failed to inspect cloud computer.", 500);
  }
  if (!row) {
    throw new CloudComputerExecError("not_found", "Computer not found.", 404);
  }

  const record = row as Record<string, unknown>;
  const isGvisor = Boolean(record.gvisor_sandbox_id) || record.computer_substrate === "gvisor";
  if (isGvisor) {
    let argv: string[];
    if (stdin.length > 0) {
      if (stdin.length > GVISOR_STDIN_MAX) {
        throw new CloudComputerExecError("stdin_too_large", "Stdin exceeds 2 KB gVisor limit; send smaller chunks.", 413);
      }
      if (Buffer.byteLength(shellCommand, "utf8") > GVISOR_ARGV_ITEM_MAX) {
        throw new CloudComputerExecError("invalid_request", "Command exceeds 4 KB gVisor argv limit.", 400);
      }
      argv = [
        "/bin/bash",
        "-c",
        'printf %s "$1" | base64 -d | timeout -k 5 "$2" /bin/bash -lc "$0"',
        shellCommand,
        stdin.toString("base64"),
        String(timeoutSeconds),
      ];
    } else if (rawArgv) {
      for (const item of rawArgv) {
        if (Buffer.byteLength(item, "utf8") > GVISOR_ARGV_ITEM_MAX) {
          throw new CloudComputerExecError("invalid_request", "Command argument exceeds 4 KB gVisor limit.", 400);
        }
      }
      argv = options.timeoutSeconds !== undefined && timeoutSeconds !== DEFAULT_EXEC_TIMEOUT_SECONDS
        ? ["timeout", "-k", "5", String(timeoutSeconds), ...rawArgv]
        : rawArgv;
    } else {
      if (Buffer.byteLength(shellCommand, "utf8") > GVISOR_ARGV_ITEM_MAX) {
        throw new CloudComputerExecError("invalid_request", "Command exceeds 4 KB gVisor argv limit.", 400);
      }
      argv = options.timeoutSeconds !== undefined && timeoutSeconds !== DEFAULT_EXEC_TIMEOUT_SECONDS
        ? ["timeout", "-k", "5", String(timeoutSeconds), "/bin/sh", "-lc", shellCommand]
        : ["/bin/sh", "-lc", shellCommand];
    }
    try {
      const gvisorRes = (await executeGvisorComputerCommand(userId, computerId, argv)) as Record<string, unknown>;
      return {
        exitCode: Number.isInteger(gvisorRes?.exitCode) ? Number(gvisorRes.exitCode) : 0,
        stdout: typeof gvisorRes?.stdout === "string" ? gvisorRes.stdout : "",
        stderr: typeof gvisorRes?.stderr === "string" ? gvisorRes.stderr : "",
        substrate: "gvisor",
      };
    } catch (err) {
      if (typeof GvisorComputerError === "function" && err instanceof GvisorComputerError) throw err;
      throw new CloudComputerExecError("exec_failed", err instanceof Error ? err.message : "Sandbox execution failed.", 503);
    }
  }

  const substrate = typeof record.computer_substrate === "string" ? record.computer_substrate : null;
  if (substrate !== null && substrate !== "proxmox-kvm") {
    throw new CloudComputerExecError(
      "unsupported",
      `Command execution via CLI/preview proxy is not supported on ${substrate} computers yet.`,
      409,
    );
  }

  if (isLockedDownEncryptedProxmoxRow(record)) {
    throw new CloudComputerExecError(
      "accessd_required",
      "This encrypted computer has zero standing host access; execute commands through in-guest hivra-accessd with an owner workload or temporary access token.",
      409,
    );
  }
  const encryptionLookup = maybeLookupInstanceEncryptionPosture(computerId);
  if (encryptionLookup) {
    const encRes = await encryptionLookup;
    if (encRes?.error) {
      throw new CloudComputerExecError(
        "database_failed",
        "Failed to verify computer encryption posture before execution.",
        500,
      );
    }
    if (
      encRes?.data &&
      isLockedDownEncryptedProxmoxRow(encRes.data as Record<string, unknown>)
    ) {
      throw new CloudComputerExecError(
        "accessd_required",
        "This encrypted computer has zero standing host access; execute commands through in-guest hivra-accessd with an owner workload or temporary access token.",
        409,
      );
    }
  }

  if (record.status !== "running") {
    throw new CloudComputerExecError(
      "not_ready",
      `Computer is currently ${String(record.status || "unavailable")}. Wait for it to finish starting or start it first.`,
      409,
    );
  }

  const request = {
    command: shellCommand,
    ...(stdin.length > 0 ? { stdin } : {}),
    timeoutSeconds,
  };
  if (!validExecRequest(request)) {
    throw new CloudComputerExecError("invalid_request", "Command payload is invalid or exceeds limits.", 400);
  }

  const wake = await wakeForUserAction(record);
  if (!wake.ok) {
    throw new CloudComputerExecError(
      "not_ready",
      wake.message || "Computer is asleep and could not be woken.",
      wake.status || 503,
    );
  }
  const activeRow = wake.woke
    ? ((await maybeLookupOwnedComputer(userId, computerId))?.data as Record<string, unknown> | null) ?? record
    : record;

  const vmid = Number(activeRow.vmid);
  if (!Number.isSafeInteger(vmid) || vmid < 100 || activeRow.infrastructure_binding_token_enforced === false) {
    throw new CloudComputerExecError(
      "unsupported",
      "Computer lacks a verified VMID binding tag for remote command execution.",
      409,
    );
  }

  const context = await resolveHivraAgentExecutionContext(userId, activeRow);
  if (!context.infrastructureBindingTagEnforced) {
    throw new CloudComputerExecError("conflict", "Computer binding authority could not be verified.", 409);
  }

  const script = buildLinkExecHostScript(
    { vmid, bindingTag: context.infrastructureBindingTag },
    timeoutSeconds,
  );
  const result = await runProxmoxHostScriptWithStdin(script, buildLinkExecPayload(request), context.env, {
    timeoutMs: (timeoutSeconds + 60) * 1000,
    maxOutputBytes: 2 * 1024 * 1024,
  });

  const parsed = parseLinkExecOutput(result.stdout || "");
  if (!parsed) {
    log.warn("cloud computer exec produced unrecognized output", {
      source: "hivra/cloud-computer-exec",
      failureType: "cloud_computer_exec_unrecognized",
      userId,
      computerId,
      ok: result.ok,
      errorMessage: result.error ?? null,
    });
    throw new CloudComputerExecError("not_ready", "Guest agent did not answer yet; retry shortly.", 503);
  }

  if (parsed.status === "refused") {
    const retryable = parsed.reason === "guest_unreachable" || parsed.reason === "computer_asleep";
    throw new CloudComputerExecError(
      retryable ? "not_ready" : parsed.reason === "computer_not_running" ? "not_running" : "exec_refused",
      `Computer refused execution (${parsed.reason}).`,
      retryable ? 503 : parsed.reason === "computer_not_running" ? 409 : 502,
    );
  }

  return {
    exitCode: parsed.exitCode,
    stdout: parsed.stdout.toString("utf8"),
    stderr: parsed.stderr.toString("utf8"),
    stdoutTruncated: parsed.stdoutTruncated,
    stderrTruncated: parsed.stderrTruncated,
    timedOut: parsed.timedOut,
    durationMs: parsed.durationMs,
    substrate: "proxmox-kvm",
  };
}
