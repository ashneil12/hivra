import "server-only";

import { randomBytes } from "node:crypto";
import { linkTarget } from "@/lib/agent-links/eligibility";
import { loadOwnedRow } from "@/lib/agent-links/store";
import { GvisorComputerError, mutateGvisorComputer } from "@/lib/hivra/gvisor-computer-service";
import { wakeAgentForUserAction } from "@/lib/hivra/sleep-aware";
import {
  execLiteCloudComputer,
  execLiteGvisorSandbox,
  listLiteComputeTargets,
  MAX_ARG_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  truncateComputeOutput,
  UUID_PATTERN,
  validateComputeArgv,
  type LiteComputeTarget,
} from "./compute-bridge";

const JOB_ID_PATTERN = /^job-[0-9a-f]{16}$/;
const DETACHED_JOB_DIR_BASE = "/tmp/hivra-lite-jobs";
const DETACHED_JOB_START_TIMEOUT_SECONDS = 25;
const DETACHED_JOB_POLL_TIMEOUT_SECONDS = 20;

const DETACHED_LAUNCHER_SCRIPT = [
  "set -e",
  "umask 077",
  'DIR="$1"; USE_WORKDIR="$2"; WORKDIR="$3"; shift 3',
  'mkdir -p "$DIR"',
  'RUN_INNER=\'DIR="$1"; USE_WORKDIR="$2"; WORKDIR="$3"; shift 3; if [ "$USE_WORKDIR" = "1" ]; then cd -- "$WORKDIR" || { printf "workdir not found: %s\\n" "$WORKDIR" >&2; printf "126\\n" > "$DIR/exit.tmp" && mv "$DIR/exit.tmp" "$DIR/exit"; exit 126; }; fi; ( "$@" ); rc=$?; printf "%s\\n" "$rc" > "$DIR/exit.tmp" && mv "$DIR/exit.tmp" "$DIR/exit"\'',
  'if command -v setsid >/dev/null 2>&1; then setsid /bin/bash -lc "$RUN_INNER" _ "$DIR" "$USE_WORKDIR" "$WORKDIR" "$@" </dev/null >"$DIR/log" 2>&1 & else nohup /bin/bash -lc "$RUN_INNER" _ "$DIR" "$USE_WORKDIR" "$WORKDIR" "$@" </dev/null >"$DIR/log" 2>&1 & fi',
  "PID=$!",
  'printf "%s\\n" "$PID" > "$DIR/pid"',
  'printf "HIVRA_DETACHED_PID=%s\\n" "$PID"',
].join("\n");

const DETACHED_POLL_SCRIPT = [
  'DIR="$1"; TAIL_LINES="$2"; MAX_BYTES="$3"; DO_CANCEL="$4"',
  'if [ ! -d "$DIR" ]; then printf "HIVRA_JOB_STATE=not_found\\n"; exit 0; fi',
  'RAW_PID="$(cat "$DIR/pid" 2>/dev/null || true)"',
  'PID=""',
  'case "$RAW_PID" in [1-9]*) if [ "$RAW_PID" -gt 1 ] 2>/dev/null; then PID="$RAW_PID"; fi ;; esac',
  'if [ "$DO_CANCEL" = "1" ]; then',
  '  if [ -f "$DIR/exit" ]; then',
  '    printf "HIVRA_JOB_STATE=finished\\nHIVRA_JOB_EXIT=%s\\n" "$(cat "$DIR/exit" 2>/dev/null || true)"',
  '  elif [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then',
  '    kill -TERM -- "-$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true',
  '    sleep 1',
  '    kill -KILL -- "-$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || true',
  '    printf "143\\n" > "$DIR/exit.tmp" && mv "$DIR/exit.tmp" "$DIR/exit"',
  '    printf "HIVRA_JOB_STATE=cancelled\\nHIVRA_JOB_EXIT=143\\n"',
  '  else',
  '    printf "HIVRA_JOB_STATE=exited_unknown\\n"',
  '  fi',
  'else',
  '  if [ -f "$DIR/exit" ]; then',
  '    printf "HIVRA_JOB_STATE=finished\\nHIVRA_JOB_EXIT=%s\\n" "$(cat "$DIR/exit" 2>/dev/null || true)"',
  '  elif [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then',
  '    printf "HIVRA_JOB_STATE=running\\n"',
  '  else',
  '    printf "HIVRA_JOB_STATE=exited_unknown\\n"',
  '  fi',
  'fi',
  'printf -- "---HIVRA_JOB_LOG---\\n"',
  'if [ -f "$DIR/log" ]; then tail -n "$TAIL_LINES" "$DIR/log" | tail -c "$MAX_BYTES"; fi',
].join("\n");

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
    const side = linkTarget(row);
    if (!side.ok) {
      return { ok: false, status: 400, code: "unsupported_target", error: side.reason };
    }
    const kind: LiteComputeTarget["kind"] =
      side.lane === "gvisor" ? "gvisor_sandbox" : "cloud_computer";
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
  const argv = validateComputeArgv(input.argv);
  if (!argv) {
    return { ok: false, status: 400, error: "invalid_argv" };
  }
  const workdir = cleanDetachedWorkdir(input.workdir);
  if (workdir === "invalid") {
    return { ok: false, status: 400, error: "invalid_workdir" };
  }
  if (argv.length > 25) {
    return { ok: false, status: 400, error: "invalid_argv" };
  }

  const jobId = `job-${randomBytes(8).toString("hex")}`;
  const jobDir = `${DETACHED_JOB_DIR_BASE}/${jobId}`;
  const execArgv = [
    "/bin/bash",
    "-c",
    DETACHED_LAUNCHER_SCRIPT,
    "_",
    jobDir,
    workdir ? "1" : "0",
    workdir ?? ".",
    ...argv,
  ];

  const execRes =
    input.targetKind === "cloud_computer"
      ? await execLiteCloudComputer(input.ownerId, input.targetId, execArgv, {
          timeoutSeconds: DETACHED_JOB_START_TIMEOUT_SECONDS,
        })
      : await execLiteGvisorSandbox(input.ownerId, input.targetId, execArgv);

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
  if (pid === null || !Number.isFinite(pid) || pid <= 1) {
    return { ok: false, status: 500, error: "detached_job_pid_missing" };
  }
  return {
    ok: true,
    jobId,
    targetKind: input.targetKind,
    targetId: input.targetId,
    pid,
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
  const execArgv = [
    "/bin/bash",
    "-c",
    DETACHED_POLL_SCRIPT,
    "_",
    jobDir,
    String(tailLines),
    String(MAX_TOOL_OUTPUT_CHARS),
    cancel ? "1" : "0",
  ];

  const execRes =
    input.targetKind === "cloud_computer"
      ? await execLiteCloudComputer(input.ownerId, input.targetId, execArgv, {
          timeoutSeconds: DETACHED_JOB_POLL_TIMEOUT_SECONDS,
        })
      : await execLiteGvisorSandbox(input.ownerId, input.targetId, execArgv);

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
  const trimmed = truncateComputeOutput(rawLog);

  return {
    ok: true,
    jobId,
    state,
    exitCode: Number.isFinite(exitCode) ? exitCode : null,
    output: trimmed.value,
    truncated: trimmed.truncated || execRes.truncated,
  };
}
