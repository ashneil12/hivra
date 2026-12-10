import "server-only";

import { activityControlOrigin } from "@/lib/activity-observability/collectors";
import { resolveHivraAgentExecutionContext } from "@/lib/hivra/agent-execution-context";
import { buildPinnedGuestHostScript, resolvePinnedGuestTarget } from "@/lib/hivra/pinned-guest-seed";
import { log } from "@/lib/logger";
import { runProxmoxHostScript } from "@/lib/services/proxmox-instance-service";
import { supabaseAdmin } from "@/lib/supabase";
import { INBOX_PLUGIN_FILES, INBOX_PLUGIN_VERSION } from "./plugin-bundle.generated";
import { inboxAnswersEnabled } from "./prompts";

/**
 * Puts the hivra-inbox plugin on running Hermes computers, once per plugin
 * version, and turns it on with Hermes's own `hermes plugins enable`. The
 * gateway reloads the plugin in place and confirms the inbox hooks before
 * we record the version as installed.
 */

const SOURCE = "agent-inbox-install";
export const INSTALLED_MARKER = "HIVRA_INBOX_INSTALLED";
const PLUGIN_NAME = "hivra-inbox";
const MAX_PER_RUN = 3;
const GUEST_TIMEOUT_MS = 150_000;

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** Root script for the computer (run through the pinned guest route). */
export function buildInboxInstallGuestScript(origin: string, files = INBOX_PLUGIN_FILES, version = INBOX_PLUGIN_VERSION): string {
  if (!/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/.test(origin)) throw new Error("invalid Hivra origin");
  if (!/^[0-9a-f]{16}$/.test(version)) throw new Error("invalid plugin version");
  const writes = Object.entries(files).map(([name, body]) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || !/^[A-Za-z0-9+/=]+$/.test(body)) throw new Error("invalid plugin file");
    return `ubux sh -ec 'umask 022; tmp="$(mktemp "$1/.hivra-tmp.XXXXXX")"; printf "%s" "$2" | base64 -d > "$tmp"; chmod 0644 "$tmp"; mv -fT -- "$tmp" "$3"' _ "$P" '${body}' "$P/${name}"`;
  });
  return `set -euo pipefail
export LC_ALL=C
H=/home/bux
id bux >/dev/null 2>&1 || { echo "no agent user" >&2; exit 3; }
uid="$(id -u bux)"
ubux() {
  timeout -k 10 120 sudo -u bux -H env HOME="$H" HERMES_HOME="$H/.hermes" XDG_RUNTIME_DIR="/run/user/$uid" \\
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" PATH="$H/.local/bin:/usr/local/bin:/usr/bin:/bin" "$@"
}
[ "$(head -c 64 "$H/.hivra/agent-kind" 2>/dev/null | tr -d '[:space:]')" = hermes ] || { echo "not a Hermes computer" >&2; exit 3; }
[ -s "$H/.hivra/api-token" ] || { echo "no box token" >&2; exit 3; }
HERMES="$H/.local/bin/hermes"
[ -x "$HERMES" ] || { echo "Hermes is not installed" >&2; exit 3; }
P="$H/.hermes/plugins/${PLUGIN_NAME}"
ubux install -d -m 0755 "$H/.hermes" "$H/.hermes/plugins" "$P" "$H/.hivra"
${writes.join("\n")}
ubux sh -ec 'umask 022; tmp="$(mktemp "$1/.hivra-ver.XXXXXX")"; printf "%s\n" "$2" > "$tmp"; chmod 0644 "$tmp"; mv -fT -- "$tmp" "$1/.hivra-version"' _ "$P" '${version}'
ubux sh -ec 'umask 022; tmp="$(mktemp "$1/.hivra-origin.XXXXXX")"; printf "%s" "$2" | base64 -d > "$tmp"; chmod 0644 "$tmp"; mv -fT -- "$tmp" "$1/control-origin"' _ "$H/.hivra" '${b64(origin)}'
ubux "$HERMES" plugins enable ${PLUGIN_NAME} </dev/null >/dev/null
HERMES_RELOAD="$(cat <<'HIVRA_INBOX_RELOAD'
import sys
from pathlib import Path

home = Path(sys.argv[1])
try:
    sys.path.insert(0, str(home / "hermes-agent"))
    import hermes_bootstrap
    from gateway.control_socket import reload_gateway_plugins
    receipt = reload_gateway_plugins(home)
except (ImportError, OSError, RuntimeError):
    raise SystemExit("Hermes live plugin control client is unavailable") from None

if not receipt or receipt.get("reloaded") is not True:
    raise SystemExit("Hermes gateway did not confirm the plugin reload")

required = {"pre_approval_request", "post_approval_response", "on_human_input_request", "on_human_input_resolved"}
for entry in receipt.get("activations") or []:
    if entry.get("name") != "${PLUGIN_NAME}" or entry.get("load_error") or entry.get("missing_dependencies"):
        continue
    if required.issubset((entry.get("activated_now") or {}).get("hooks") or []):
        break
else:
    raise SystemExit("Hermes gateway did not confirm the Needs you hooks")
HIVRA_INBOX_RELOAD
)"
ubux /usr/bin/python3 -I -B - "$HERMES" "$H/.hermes" "$HERMES_RELOAD" >/dev/null <<'HIVRA_INBOX_RUNTIME'
import json
import os
import subprocess
import sys

launcher, home, reload_code = sys.argv[1:]
try:
    command = json.loads(subprocess.check_output(
        [launcher, "--print-runtime-command"], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20,
    ))
    if not isinstance(command, list) or not command or not isinstance(command[0], str) or not os.path.isabs(command[0]):
        raise ValueError
    python = command[0]
    os.execv(python, [python, "-I", "-B", "-c", reload_code, home])
except (OSError, ValueError, subprocess.SubprocessError):
    raise SystemExit("Hermes launcher did not provide a usable runtime") from None
HIVRA_INBOX_RUNTIME
echo ${INSTALLED_MARKER} ${version}
`;
}

export interface InstallRow { agent_id: string; version: string | null; attempted_at: string | null; attempts: number }

/** Minutes to wait before trying a computer again: 15, 30, 60 ... up to 6 hours. */
export function retryAfterMinutes(attempts: number): number {
  return Math.min(15 * 2 ** Math.max(attempts - 1, 0), 360);
}

export function needsInstall(install: InstallRow | undefined, now: number, version = INBOX_PLUGIN_VERSION): boolean {
  if (!install) return true;
  if (install.version === version) return false;
  if (!install.attempted_at || install.attempts <= 0) return true;
  return now - Date.parse(install.attempted_at) >= retryAfterMinutes(install.attempts) * 60_000;
}

export type InstallSweepResult =
  | { state: "off" | "no_origin" }
  | { state: "ran"; tried: number; installed: number; failed: number };

export async function sweepInboxInstalls(now = new Date()): Promise<InstallSweepResult> {
  if (!inboxAnswersEnabled()) return { state: "off" };
  const origin = activityControlOrigin();
  if (!origin) return { state: "no_origin" };
  if (!supabaseAdmin) throw new Error("Database not configured");
  const db = supabaseAdmin;

  const PAGE_SIZE = 200;
  const MAX_PAGES = 5;
  const due: Record<string, unknown>[] = [];
  const byAgent = new Map<string, InstallRow>();
  for (let page = 0; page < MAX_PAGES && due.length < MAX_PER_RUN; page += 1) {
    const baseQuery = db
      .from("hivra_agents")
      .select("*")
      .eq("type", "hermes")
      .eq("status", "running")
      // A sleeping computer cannot take an install, and a try on one would count as a failed attempt.
      .eq("sleep_state", "awake")
      .order("created_at", { ascending: false });
    const queryWithWindow =
      page === 0 || typeof baseQuery.range !== "function"
        ? baseQuery.limit(PAGE_SIZE)
        : baseQuery.range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
    const { data: agents, error } = await queryWithWindow;
    if (error) throw new Error(`could not list Hermes computers: ${error.message}`);
    const rows = (agents ?? []) as Record<string, unknown>[];
    if (rows.length === 0) break;

    const { data, error: installError } = await db
      .from("agent_inbox_installs")
      .select("agent_id, version, attempted_at, attempts")
      .in("agent_id", rows.map((row) => String(row.id)));
    if (installError) throw new Error(`could not read installs: ${installError.message}`);
    for (const inst of (data ?? []) as InstallRow[]) {
      byAgent.set(inst.agent_id, inst);
    }
    for (const row of rows) {
      if (needsInstall(byAgent.get(String(row.id)), now.getTime())) {
        due.push(row);
        if (due.length >= MAX_PER_RUN) break;
      }
    }
    if (rows.length < PAGE_SIZE || typeof baseQuery.range !== "function") break;
  }

  let installed = 0;
  let failed = 0;
  for (const agent of due) {
    const agentId = String(agent.id);
    const attempts = (byAgent.get(agentId)?.attempts ?? 0) + 1;
    const { error: attemptErr } = await db.from("agent_inbox_installs").upsert({ agent_id: agentId, attempted_at: now.toISOString(), attempts }, { onConflict: "agent_id" });
    if (attemptErr) log.warn("could not stamp Needs you install attempt", { source: SOURCE, failureType: "inbox_attempt_stamp_failed", agentId });
    let outcome: { ok: boolean; detail: string };
    try {
      outcome = await runOnComputer(String(agent.user_id), agent, buildInboxInstallGuestScript(origin));
    } catch (cause) {
      outcome = { ok: false, detail: cause instanceof Error ? cause.message : String(cause) };
    }
    if (outcome.ok) {
      const { error: stampErr } = await db.from("agent_inbox_installs").update({
        version: INBOX_PLUGIN_VERSION, installed_at: new Date().toISOString(), attempts: 0, last_error: null,
      }).eq("agent_id", agentId);
      if (stampErr) {
        failed += 1;
        log.error("could not record Needs you add-on version", new Error(stampErr.message), { source: SOURCE, failureType: "inbox_version_stamp_failed", agentId });
      } else {
        installed += 1;
      }
    } else {
      failed += 1;
      const { error: errStampErr } = await db.from("agent_inbox_installs").update({ last_error: outcome.detail.slice(0, 300) }).eq("agent_id", agentId);
      if (errStampErr) log.warn("could not record Needs you add-on failure", { source: SOURCE, failureType: "inbox_error_stamp_failed", agentId });
      log.warn("could not put the Needs you add-on on a Hermes computer", {
        source: SOURCE, failureType: "inbox_install_failed", agentId, attempts,
      });
    }
  }
  return { state: "ran", tried: due.length, installed, failed };
}

/** Runs a root script on the computer through the pinned guest route; ok when stdout carries `expect`. */
export async function runOnComputer(userId: string, agent: Record<string, unknown>, guestScript: string, expect = `${INSTALLED_MARKER} ${INBOX_PLUGIN_VERSION}`): Promise<{ ok: boolean; detail: string }> {
  const context = await resolveHivraAgentExecutionContext(userId, agent as unknown as Parameters<typeof resolveHivraAgentExecutionContext>[1]);
  const pinned = resolvePinnedGuestTarget({ ip: agent.ip as string | null, vmid: agent.vmid as number | null }, context);
  if (!pinned.ok) return { ok: false, detail: `computer identity not verified (${pinned.reason})` };
  const result = await runProxmoxHostScript(buildPinnedGuestHostScript(pinned.target, guestScript), context.env, GUEST_TIMEOUT_MS);
  const stdout = result.stdout ?? "";
  if (result.ok && stdout.includes(expect)) return { ok: true, detail: "" };
  const stderr = ((result as { stderr?: string }).stderr ?? "").trim().split("\n").slice(-2).join(" ");
  return { ok: false, detail: stderr || (result as { error?: string }).error || "install did not finish" };
}
