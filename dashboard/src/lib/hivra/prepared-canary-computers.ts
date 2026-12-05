import "server-only";
import { randomUUID } from "node:crypto";
import { trimTrailingSlashes } from "@/lib/string-utils";

import { z } from "zod";
import {
  DEFAULT_PREPARED_CLEAN_SNAPSHOT,
  PREPARED_OMARCHY_REFRESH_STAGE,
  PreparedDesktopSlotSchema,
  preparedOmarchyRefreshPending,
  slotForReservationRpc,
  type OmarchyRefreshRelease,
} from "./prepared-omarchy-refresh-contract";
import { advancePreparedOmarchyRefresh, latestPreparedOmarchyRelease } from "./prepared-omarchy-refresh";
import { resolvePlanAgentSlots } from "./resource-gate";

import { shellQuote } from "@/lib/hivra/proxmox-target";
import {
  resolveProxmoxTargetConfiguration,
  runProxmoxHostScript,
  type HostScriptResult,
} from "@/lib/services/proxmox-instance-service";
import { supabaseAdmin } from "@/lib/supabase";
import type { ComputerTemplateId } from "./computer-catalog";
import { managedHivraProvisionerChannelForServerEnvironment } from "./managed-provisioner-channel";

const Slot = PreparedDesktopSlotSchema;
const Slots = z.object({ omarchy: Slot.optional(), windows: Slot.optional() }).strict()
  .refine((slots) => slots.omarchy !== undefined || slots.windows !== undefined, {
    message: "A prepared-computer configuration needs at least one profile.",
  });
export type PreparedCanaryProfile = "omarchy" | "windows";
export type PreparedCanarySlot = z.infer<typeof Slot>;
export type PreparedCanaryLifecycleAction = "start" | "stop" | "restart" | "force_stop" | "force_restart";

const PREPARED_PROFILES: readonly PreparedCanaryProfile[] = ["omarchy", "windows"];

/** The guest name the host scripts assert before they touch anything. */
export function preparedSlotName(profile: PreparedCanaryProfile, slot: PreparedCanarySlot): string {
  return slot.name ?? `hivra-${profile}-canary`;
}

/** The verified clean base snapshot rolled back on Delete and before every new claim. */
export function preparedCleanSnapshotName(slot: PreparedCanarySlot): string {
  return slot.cleanSnapshot ?? DEFAULT_PREPARED_CLEAN_SNAPSHOT;
}

type PreparedCanaryComputerRow = {
  type?: unknown;
  computer_profile?: unknown;
  managed_provisioner_channel?: unknown;
  proxmox_host?: unknown;
  vmid?: unknown;
  ip?: unknown;
};

/**
 * Prepared desktop fixtures are deliberately outside the Ubuntu provisioner.
 * Only the exact server-configured slot may enter their lifecycle adapter.
 */
export function matchPreparedCanaryComputer(
  row: PreparedCanaryComputerRow,
  env: NodeJS.ProcessEnv = process.env,
): { profile: PreparedCanaryProfile; slot: PreparedCanarySlot } | null {
  const profile = row.computer_profile;
  if (profile !== "omarchy" && profile !== "windows") return null;
  const slot = readPreparedSlot(profile, env);
  const channel = deploymentChannel(env);
  if (!slot
    || !channel
    || row.type !== "linux-desktop"
    || row.managed_provisioner_channel !== channel
    || row.proxmox_host !== slot.host
    || row.vmid !== slot.vmid
    || row.ip !== slot.ip) return null;
  return { profile, slot };
}

/**
 * Exact-identity lifecycle script for the two retained Canary desktop guests.
 * Persisted desired power state is mirrored into Proxmox `onboot`, so a host
 * restart cannot silently invert a user's stopped/running choice. This helper
 * never invokes the Ubuntu/Hermes guest provisioner.
 */
export function preparedCanaryLifecycleScript(
  profile: PreparedCanaryProfile,
  slot: PreparedCanarySlot,
  action: PreparedCanaryLifecycleAction,
): string {
  const encodedMarker = `hivra-${profile}-operation%3A${slot.claim}`;
  const plainMarker = `hivra-${profile}-operation:${slot.claim}`;
  const desiredOnboot = action === "stop" || action === "force_stop" ? 0 : 1;
  // Stop and Restart ask the computer to shut down and switch it off only if
  // it hasn't after 60 s, and say which (HIVRA_STOP_MODE, with the wait
  // measured on the host and that 60 s budget: a shutdown can also fail
  // sooner). Force off and Force restart switch it off at once.
  const shutdown = `if [ "$CURRENT_STATUS" != stopped ]; then
  SHUTDOWN_STARTED="$(date +%s)"
  if qm shutdown "$VMID" --timeout 60; then
    echo "HIVRA_STOP_MODE graceful"
  else
    SHUTDOWN_WAITED="$(( $(date +%s) - SHUTDOWN_STARTED ))"
    [ "$SHUTDOWN_WAITED" -ge 0 ] || SHUTDOWN_WAITED=0
    qm stop "$VMID"
    echo "HIVRA_STOP_MODE forced $SHUTDOWN_WAITED 60"
  fi
fi`;
  const switchOff = `if [ "$CURRENT_STATUS" != stopped ]; then
  qm stop "$VMID" --overrule-shutdown 1 --timeout 30 || qm stop "$VMID" --timeout 30
fi`;
  const transition = action === "stop"
    ? `${shutdown}
EXPECTED_STATUS=stopped`
    : action === "force_stop"
      ? `${switchOff}
EXPECTED_STATUS=stopped`
      : action === "restart" || action === "force_restart"
        ? `${action === "restart" ? shutdown : switchOff}
qm start "$VMID" 8>&-
EXPECTED_STATUS=running`
        : `if [ "$CURRENT_STATUS" = stopped ]; then qm start "$VMID" 8>&-; fi
EXPECTED_STATUS=running`;
  return `set -euo pipefail
VMID=${slot.vmid}
install -d -m 0755 /run/lock
exec 8>/run/lock/hivra-prepared-${slot.vmid}.lock
flock -w 60 8 || { echo "prepared computer lifecycle is busy" >&2; exit 70; }
CONFIG="$(qm config "$VMID")"
case "$CONFIG" in *${shellQuote(encodedMarker)}*|*${shellQuote(plainMarker)}*) ;; *) exit 71 ;; esac
printf '%s\\n' "$CONFIG" | grep -F -- ${shellQuote(`name: ${preparedSlotName(profile, slot)}`)} >/dev/null || exit 72
qm set "$VMID" --onboot ${desiredOnboot} --startup order=30,up=15,down=60 >/dev/null
CURRENT_STATUS="$(qm status "$VMID" | awk '{print $2}')"
${transition}
for _ in $(seq 1 90); do
  CURRENT_STATUS="$(qm status "$VMID" | awk '{print $2}')"
  [ "$CURRENT_STATUS" = "$EXPECTED_STATUS" ] && {
    printf 'HIVRA_PREPARED_LIFECYCLE %s %s %s\\n' ${shellQuote(profile)} ${shellQuote(action)} "$CURRENT_STATUS"
    exit 0
  }
  sleep 1
done
echo "prepared computer did not reach $EXPECTED_STATUS" >&2
exit 73`;
}

export function preparedConsoleHostPreparationScript(profile: PreparedCanaryProfile, vmid: number): string {
  const displayWake = profile === "omarchy" ? `qm sendkey ${vmid} ctrl-alt-f1\nsleep 1` : ":";
  return `STATUS="$(qm status ${vmid} | awk '{print $2}')"
if [ "$STATUS" = stopped ]; then qm start ${vmid} >/dev/null; fi
for _ in $(seq 1 20); do
  [ "$(qm status ${vmid} | awk '{print $2}')" = running ] && break
  sleep 1
done
[ "$(qm status ${vmid} | awk '{print $2}')" = running ]
${displayWake}`;
}

/**
 * The prepared desktop slots this deployment can manage, or null when it
 * manages none. Slot identity is not proof that the guest is clean.
 */
export function readPreparedSlots(
  env: NodeJS.ProcessEnv = process.env,
): Partial<Record<PreparedCanaryProfile, PreparedCanarySlot>> | null {
  const raw = env.HIVRA_PREPARED_COMPUTERS_JSON ?? env.HIVRA_CANARY_PREPARED_COMPUTERS_JSON;
  if (!raw) return null;
  let parsed: z.infer<typeof Slots>;
  try {
    parsed = Slots.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  const usable: Partial<Record<PreparedCanaryProfile, PreparedCanarySlot>> = {};
  for (const profile of PREPARED_PROFILES) {
    const slot = parsed[profile];
    if (slot && proxmoxHostConfigured(env, slot.host)) usable[profile] = slot;
  }
  return usable;
}

export function readPreparedSlot(
  profile: PreparedCanaryProfile,
  env: NodeJS.ProcessEnv = process.env,
): PreparedCanarySlot | null {
  return readPreparedSlots(env)?.[profile] ?? null;
}

/** The profiles this deployment can claim, for the surfaces that offer them. */
export function preparedProfilesForDeployment(
  env: NodeJS.ProcessEnv = process.env,
): PreparedCanaryProfile[] {
  const slots = readPreparedSlots(env);
  if (!slots) return [];
  return PREPARED_PROFILES.filter((profile) => slots[profile] !== undefined);
}

/** A slot host is usable only where this deployment holds that host's own
 * credentials. An unknown host must never fall back to another host's key, so
 * the per-host pair is required and there is no generic fallback. */
function proxmoxHostConfigured(env: NodeJS.ProcessEnv, host: string): boolean {
  const upper = host.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return Boolean(env[`PROXMOX_${upper}_SSH_HOST`]?.trim() && env[`PROXMOX_${upper}_SSH_USER`]?.trim());
}

/** The delivery lane this deployment provisions on. A prepared row carries it
 * so the deployment recognises its own fixture; an unreadable lane matches
 * nothing rather than guessing. */
function deploymentChannel(env: NodeJS.ProcessEnv): "default" | "canary" | null {
  try {
    return managedHivraProvisionerChannelForServerEnvironment(env as Record<string, string | undefined>);
  } catch {
    return null;
  }
}

/**
 * The gateway origin an admitted desktop console may be opened through. Only a
 * Hivra console host is accepted, and an unset or foreign origin fails closed.
 */
export function preparedConsoleOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = trimTrailingSlashes(
    (env.HIVRA_PREPARED_CONSOLE_ORIGIN ?? env.HIVRA_CANARY_CONSOLE_ORIGIN ?? "").trim()
  );
  if (!/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.hermesos\.cloud$/i.test(raw)) {
    return null;
  }
  return raw;
}

type AgentRow = Record<string, unknown> & {
  id: string;
  user_id: string;
  computer_profile: ComputerTemplateId | null;
  proxmox_host: string;
  vmid: number | null;
  infrastructure_binding_token_hash?: unknown;
  infrastructure_binding_token_enforced?: unknown;
};

export type PreparedCanaryAgentRow = AgentRow;

async function findPreparedSlotOwner(slot: PreparedCanarySlot): Promise<AgentRow | null> {
  if (!supabaseAdmin) throw new Error("database_unavailable");
  const { data, error } = await supabaseAdmin.from("hivra_agents").select("*")
    .eq("proxmox_host", slot.host).eq("vmid", slot.vmid).neq("status", "deleted").maybeSingle();
  if (error) throw error;
  return data as AgentRow | null;
}

export function preparedCanaryBindingScript(
  profile: PreparedCanaryProfile,
  slot: PreparedCanarySlot,
  bindingHash: string,
): string {
  if (!/^[a-f0-9]{64}$/.test(bindingHash)) throw new Error("prepared_binding_unavailable");
  const encodedMarker = `hivra-${profile}-operation%3A${slot.claim}`;
  const plainMarker = `hivra-${profile}-operation:${slot.claim}`;
  const bindingTag = `hivra-bind-${bindingHash.slice(0, 32)}`;
  return `set -euo pipefail
VMID=${slot.vmid}
CONFIG="$(qm config "$VMID")"
case "$CONFIG" in *${shellQuote(encodedMarker)}*|*${shellQuote(plainMarker)}*) ;; *) exit 41 ;; esac
printf '%s\n' "$CONFIG" | grep -F -- ${shellQuote(`name: ${preparedSlotName(profile, slot)}`)} >/dev/null || exit 42
TAGS="$(printf '%s\n' "$CONFIG" | sed -n 's/^tags:[[:space:]]*//p')"
EXPECTED_TAG=${shellQuote(bindingTag)}
if printf '%s\n' "$TAGS" | tr ';' '\n' | grep -Fxq "$EXPECTED_TAG"; then
  :
elif printf '%s\n' "$TAGS" | tr ';' '\n' | grep -Eq '^hivra-bind-[a-f0-9]{32}$'; then
  exit 43
else
  NEW_TAGS="$EXPECTED_TAG"
  [ -z "$TAGS" ] || NEW_TAGS="$TAGS;$EXPECTED_TAG"
  qm set "$VMID" --tags "$NEW_TAGS" >/dev/null
fi
qm config "$VMID" | sed -n 's/^tags:[[:space:]]*//p' | tr ';' '\n' | grep -Fxq "$EXPECTED_TAG"
echo HIVRA_PREPARED_BINDING_READY`;
}

/**
 * Fail-closed clean-snapshot rollback executed before any new claim is
 * admitted. Refuses if the slot is currently bound to any claim (exit 63),
 * if the verified clean snapshot is missing (exit 64), if Proxmox config does
 * not confirm `parent: <cleanSnapshot>` after rollback (exit 65), or if QGA
 * does not report healthy after boot (exit 66).
 */
export function preparedCanaryCleanResetScript(
  profile: PreparedCanaryProfile,
  slot: PreparedCanarySlot,
): string {
  const encodedMarker = `hivra-${profile}-operation%3A${slot.claim}`;
  const plainMarker = `hivra-${profile}-operation:${slot.claim}`;
  const cleanSnap = preparedCleanSnapshotName(slot);
  return `set -euo pipefail
VMID=${slot.vmid}
CLEAN_SNAP=${shellQuote(cleanSnap)}
install -d -m 0755 /run/lock
exec 8>/run/lock/hivra-prepared-${slot.vmid}.lock
flock -x -w 60 8 || { echo "prepared computer lifecycle is busy" >&2; exit 60; }
CONFIG="$(qm config "$VMID")"
case "$CONFIG" in *${shellQuote(encodedMarker)}*|*${shellQuote(plainMarker)}*) ;; *) echo "prepared computer identity mismatch" >&2; exit 61 ;; esac
printf '%s\\n' "$CONFIG" | grep -F -- ${shellQuote(`name: ${preparedSlotName(profile, slot)}`)} >/dev/null \\
  || { echo "prepared computer name mismatch" >&2; exit 62; }
TAGS="$(printf '%s\\n' "$CONFIG" | sed -n 's/^tags:[[:space:]]*//p')"
for TAG in $(printf '%s' "$TAGS" | tr ';,' '  '); do
  case "$TAG" in hivra-bind-*) echo "prepared computer is still bound to a claim" >&2; exit 63 ;; esac
done
qm listsnapshot "$VMID" | awk -v snap="$CLEAN_SNAP" '
  {
    for (i = 1; i <= NF; i++) {
      if ($i == snap) { found = 1; exit 0 }
    }
  }
  END { exit(found ? 0 : 1) }
' || { echo "prepared_clean_snapshot_missing" >&2; exit 64; }
STATUS="$(qm status "$VMID" | awk '{print $2}')"
if [ "$STATUS" != stopped ]; then
  qm stop "$VMID" --timeout 30 >/dev/null 2>&1 || true
  for _ in $(seq 1 15); do
    [ "$(qm status "$VMID" | awk '{print $2}')" = stopped ] && break
    sleep 1
  done
fi
qm rollback "$VMID" "$CLEAN_SNAP" >/dev/null
POST_CONFIG="$(qm config "$VMID")"
POST_TAGS="$(printf '%s\\n' "$POST_CONFIG" | sed -n 's/^tags:[[:space:]]*//p')"
KEEP=""; STALE_BIND=""
for TAG in $(printf '%s' "$POST_TAGS" | tr ';,' '  '); do
  case "$TAG" in hivra-bind-*) STALE_BIND=1; continue ;; esac
  KEEP="\${KEEP:+$KEEP;}$TAG"
done
if [ -n "$STALE_BIND" ]; then
  if [ -n "$KEEP" ]; then qm set "$VMID" --tags "$KEEP" >/dev/null; else qm set "$VMID" --delete tags >/dev/null; fi
  POST_CONFIG="$(qm config "$VMID")"
fi
printf '%s\\n' "$POST_CONFIG" | grep -Eq "^parent:[[:space:]]*${cleanSnap}[[:space:]]*$" \\
  || { echo "prepared computer rollback parent unverified" >&2; exit 65; }
qm set "$VMID" --onboot 1 --startup order=30,up=15,down=60 >/dev/null
qm start "$VMID" 8>&- >/dev/null
for _ in $(seq 1 45); do
  if [ "$(qm status "$VMID" | awk '{print $2}')" = running ] \\
    && qm agent "$VMID" ping >/dev/null 2>&1; then
    echo HIVRA_PREPARED_GUEST_RESET_VERIFIED
    exit 0
  fi
  sleep 1
done
echo "prepared computer guest agent is unavailable after reset" >&2
exit 66`;
}

/**
 * Deleting a claim releases the prepared computer instead of destroying it
 * (docs/release/OMARCHY-PREPARED-REFRESH.md): under the slot's VM lock, the
 * claim's own binding tag is removed and every other tag is kept. When the
 * verified clean base snapshot exists, the VM is also immediately rolled back
 * to that snapshot so departing user data is cleared at delete time. A slot
 * bound to another claim is refused, and a retried delete succeeds unchanged.
 */
export function preparedCanaryReleaseScript(
  profile: PreparedCanaryProfile,
  slot: PreparedCanarySlot,
  bindingHash: string | null,
): string {
  if (bindingHash !== null && !/^[a-f0-9]{64}$/.test(bindingHash)) throw new Error("prepared_binding_unavailable");
  const encodedMarker = `hivra-${profile}-operation%3A${slot.claim}`;
  const plainMarker = `hivra-${profile}-operation:${slot.claim}`;
  const bindingTag = bindingHash ? `hivra-bind-${bindingHash.slice(0, 32)}` : "";
  const cleanSnap = preparedCleanSnapshotName(slot);
  return `set -euo pipefail
VMID=${slot.vmid}
CLEAN_SNAP=${shellQuote(cleanSnap)}
install -d -m 0755 /run/lock
exec 8>/run/lock/hivra-prepared-${slot.vmid}.lock
flock -x -w 60 8 || { echo "prepared computer lifecycle is busy" >&2; exit 50; }
CONFIG="$(qm config "$VMID")"
case "$CONFIG" in *${shellQuote(encodedMarker)}*|*${shellQuote(plainMarker)}*) ;; *) echo "prepared computer identity mismatch" >&2; exit 51 ;; esac
printf '%s\\n' "$CONFIG" | grep -F -- ${shellQuote(`name: ${preparedSlotName(profile, slot)}`)} >/dev/null \\
  || { echo "prepared computer name mismatch" >&2; exit 52; }
TAGS="$(printf '%s\\n' "$CONFIG" | sed -n 's/^tags:[[:space:]]*//p')"
EXPECTED_TAG=${shellQuote(bindingTag)}
HELD=""; OTHER=""; KEEP=""
for TAG in $(printf '%s' "$TAGS" | tr ';,' '  '); do
  if [ -n "$EXPECTED_TAG" ] && [ "$TAG" = "$EXPECTED_TAG" ]; then HELD=1; continue; fi
  case "$TAG" in hivra-bind-*) OTHER=1 ;; esac
  KEEP="\${KEEP:+$KEEP;}$TAG"
done
if [ -n "$OTHER" ]; then
  echo "prepared computer is bound to another claim" >&2
  exit 53
fi
if [ -n "$HELD" ]; then
  if [ -n "$KEEP" ]; then qm set "$VMID" --tags "$KEEP" >/dev/null; else qm set "$VMID" --delete tags >/dev/null; fi
  AFTER="$(qm config "$VMID" | sed -n 's/^tags:[[:space:]]*//p')"
  for TAG in $(printf '%s' "$AFTER" | tr ';,' '  '); do
    [ "$TAG" != "$EXPECTED_TAG" ] || { echo "prepared computer binding was not released" >&2; exit 54; }
  done
  if qm listsnapshot "$VMID" 2>/dev/null | awk -v snap="$CLEAN_SNAP" '
    {
      for (i = 1; i <= NF; i++) {
        if ($i == snap) { found = 1; exit 0 }
      }
    }
    END { exit(found ? 0 : 1) }
  '; then
    STATUS="$(qm status "$VMID" | awk '{print $2}')"
    if [ "$STATUS" != stopped ]; then
      qm stop "$VMID" --timeout 30 >/dev/null 2>&1 || true
      for _ in $(seq 1 15); do
        [ "$(qm status "$VMID" | awk '{print $2}')" = stopped ] && break
        sleep 1
      done
    fi
    qm rollback "$VMID" "$CLEAN_SNAP" >/dev/null
    POST_CONFIG="$(qm config "$VMID")"
    POST_TAGS="$(printf '%s\\n' "$POST_CONFIG" | sed -n 's/^tags:[[:space:]]*//p')"
    POST_KEEP=""; STALE_BIND=""
    for TAG in $(printf '%s' "$POST_TAGS" | tr ';,' '  '); do
      case "$TAG" in hivra-bind-*) STALE_BIND=1; continue ;; esac
      POST_KEEP="\${POST_KEEP:+$POST_KEEP;}$TAG"
    done
    if [ -n "$STALE_BIND" ]; then
      if [ -n "$POST_KEEP" ]; then qm set "$VMID" --tags "$POST_KEEP" >/dev/null; else qm set "$VMID" --delete tags >/dev/null; fi
      POST_CONFIG="$(qm config "$VMID")"
    fi
    printf '%s\\n' "$POST_CONFIG" | grep -Eq "^parent:[[:space:]]*${cleanSnap}[[:space:]]*$" \\
      || { echo "prepared computer rollback parent unverified" >&2; exit 55; }
    echo HIVRA_PREPARED_GUEST_RESET_VERIFIED
  fi
fi
echo HIVRA_PREPARED_BINDING_RELEASED`;
}

/**
 * Which prepared slot a Hivra-managed prepared-profile row's Delete must
 * release: the matched slot, "unconfigured" when the row matches no slot
 * configured here (Delete must then keep the VM and refuse), or null for any
 * other row (including a self-managed Windows computer), which owns its VM.
 */
export function preparedComputerForDelete(
  row: PreparedCanaryComputerRow & { deployment_mode?: unknown },
  env: NodeJS.ProcessEnv = process.env,
): { profile: PreparedCanaryProfile; slot: PreparedCanarySlot } | "unconfigured" | null {
  if (row.deployment_mode !== "hivra-managed") return null;
  if (row.computer_profile !== "omarchy" && row.computer_profile !== "windows") return null;
  return matchPreparedCanaryComputer(row, env) ?? "unconfigured";
}

/** Deleting a prepared claim releases its binding and keeps the VM. */
export async function releasePreparedComputerClaim(
  row: { infrastructure_binding_token_hash?: unknown },
  prepared: { profile: PreparedCanaryProfile; slot: PreparedCanarySlot },
  runHost: (script: string, slot: PreparedCanarySlot) => Promise<HostScriptResult> = (script, slot) => runProxmoxHostScript(
    script,
    resolveProxmoxTargetConfiguration(process.env, slot.host).env,
    { timeoutMs: 90_000, maxOutputBytes: 16_384 },
  ),
): Promise<HostScriptResult> {
  const bindingHash = typeof row.infrastructure_binding_token_hash === "string"
    && /^[a-f0-9]{64}$/.test(row.infrastructure_binding_token_hash)
    ? row.infrastructure_binding_token_hash
    : null;
  const result = await runHost(preparedCanaryReleaseScript(prepared.profile, prepared.slot, bindingHash), prepared.slot);
  if (result.ok && !result.stdout.split(/\r?\n/).includes("HIVRA_PREPARED_BINDING_RELEASED")) {
    return { ...result, ok: false, error: "prepared computer release was not confirmed" };
  }
  return result;
}

type Dependencies = {
  runHost: (script: string, slot: PreparedCanarySlot) => Promise<HostScriptResult>;
  findOwnerProfile: (userId: string, profile: PreparedCanaryProfile) => Promise<AgentRow | null>;
  findSlotOwner: (slot: PreparedCanarySlot) => Promise<AgentRow | null>;
  checkPlanAccess: (userId: string) => Promise<void>;
  insert: (row: Record<string, unknown>) => Promise<AgentRow>;
  markBindingEnforced: (row: AgentRow) => Promise<AgentRow>;
  latestRelease: () => Promise<OmarchyRefreshRelease>;
  reserveRefresh: (
    row: Record<string, unknown>,
    release: OmarchyRefreshRelease,
    slot: ReturnType<typeof slotForReservationRpc>,
  ) => Promise<AgentRow>;
  advanceRefresh: (userId: string, row: AgentRow) => Promise<AgentRow>;
};

async function insertPreparedRow(
  row: Record<string, unknown>,
  release?: OmarchyRefreshRelease,
  slot?: ReturnType<typeof slotForReservationRpc>,
): Promise<AgentRow> {
  if (!supabaseAdmin) throw new Error("database_unavailable");
  const access = await resolvePlanAgentSlots(String(row.user_id));
  if (!access) throw new Error("plan_access_required");
  if (access.freeAccount) throw new Error("hosted_compute_requires_plan");
  const { data, error } = await supabaseAdmin.rpc(release ? "reserve_hivra_prepared_omarchy" : "insert_hivra_managed_agent", {
    p_row: row, p_agent_limit: access.agentLimit, ...(release ? { p_release: release, p_slot: slot } : {}),
  });
  if (error) throw error;
  const result = data as { status?: unknown; row?: unknown } | null;
  if (result?.status === "plan_agent_limit") throw new Error("plan_agent_limit");
  if (result?.status === "prepared_slot_claimed") throw new Error("prepared_slot_claimed");
  if (result?.status !== "inserted" || !result.row || typeof result.row !== "object") throw new Error("insert_unconfirmed");
  return result.row as AgentRow;
}

const defaults: Dependencies = {
  latestRelease: latestPreparedOmarchyRelease,
  reserveRefresh: (row, release, slot) => insertPreparedRow(row, release, slot),
  advanceRefresh: (userId, row) => advancePreparedOmarchyRefresh(userId, row),
  checkPlanAccess: async (userId) => {
    const access = await resolvePlanAgentSlots(userId);
    if (!access) throw new Error("plan_access_required");
    if (access.freeAccount) throw new Error("hosted_compute_requires_plan");
  },
  runHost: (script, slot) => runProxmoxHostScript(
    script,
    resolveProxmoxTargetConfiguration(process.env, slot.host).env,
    { timeoutMs: 90_000, maxOutputBytes: 16_384 },
  ),
  findOwnerProfile: async (userId, profile) => {
    if (!supabaseAdmin) throw new Error("database_unavailable");
    const { data, error } = await supabaseAdmin.from("hivra_agents").select("*")
      .eq("user_id", userId).eq("computer_profile", profile).neq("status", "deleted")
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data as AgentRow | null;
  },
  findSlotOwner: findPreparedSlotOwner,
  insert: (row) => insertPreparedRow(row),
  markBindingEnforced: async (row) => {
    if (!supabaseAdmin) throw new Error("database_unavailable");
    const { data, error } = await supabaseAdmin.from("hivra_agents")
      .update({ infrastructure_binding_token_enforced: true })
      .eq("id", row.id).eq("user_id", row.user_id).eq("proxmox_host", row.proxmox_host)
      .eq("vmid", row.vmid).eq("infrastructure_binding_token_hash", row.infrastructure_binding_token_hash)
      .eq("infrastructure_binding_token_enforced", false).select().single();
    if (error || !data) throw error ?? new Error("binding_update_unconfirmed");
    return data as AgentRow;
  },
};

export async function enforcePreparedCanaryBinding(
  row: AgentRow,
  profile: PreparedCanaryProfile,
  slot: PreparedCanarySlot,
  deps: Dependencies = defaults,
): Promise<AgentRow> {
  if (row.infrastructure_binding_token_enforced === true) return row;
  const bindingHash = typeof row.infrastructure_binding_token_hash === "string"
    ? row.infrastructure_binding_token_hash : "";
  const script = preparedCanaryBindingScript(profile, slot, bindingHash);
  const verified = await deps.runHost(script, slot);
  if (!verified.ok || !verified.stdout.split(/\r?\n/).includes("HIVRA_PREPARED_BINDING_READY")) {
    throw new Error("prepared_binding_unavailable");
  }
  return deps.markBindingEnforced(row);
}

/**
 * Claims an available prepared computer after proving a clean-snapshot rollback
 * on the Proxmox host, or resumes the caller's existing claim without wiping it.
 */
export async function claimPreparedCanaryComputer(
  input: { userId: string; profile: PreparedCanaryProfile; name: string; operator?: boolean },
  dependencies: Partial<Dependencies> = {},
): Promise<AgentRow> {
  const deps = { ...defaults, ...dependencies };
  const slot = readPreparedSlot(input.profile);
  if (!slot) throw new Error("prepared_profile_unavailable");
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error("invalid_name");

  const prior = await deps.findOwnerProfile(input.userId, input.profile);
  if (prior) {
    if (prior.proxmox_host !== slot.host || prior.vmid !== slot.vmid) throw new Error("profile_already_claimed");
    return preparedOmarchyRefreshPending(prior)
      ? deps.advanceRefresh(input.userId, prior)
      : enforcePreparedCanaryBinding(prior, input.profile, slot, deps);
  }
  const currentOwner = await deps.findSlotOwner(slot);
  if (currentOwner) {
    if (currentOwner.user_id !== input.userId || currentOwner.computer_profile !== input.profile) {
      throw new Error("prepared_slot_claimed");
    }
    return preparedOmarchyRefreshPending(currentOwner)
      ? deps.advanceRefresh(input.userId, currentOwner)
      : enforcePreparedCanaryBinding(currentOwner, input.profile, slot, deps);
  }

  const channel = deploymentChannel(process.env);
  if (!channel) throw new Error("prepared_profile_unavailable");

  await deps.checkPlanAccess(input.userId);

  let release: OmarchyRefreshRelease | null = null;
  if (input.profile === "omarchy") {
    try { release = await deps.latestRelease(); } catch { throw new Error("prepared_omarchy_release_unavailable"); }
  }

  const reset = await deps.runHost(preparedCanaryCleanResetScript(input.profile, slot), slot);
  if (!reset.ok || !reset.stdout.split(/\r?\n/).includes("HIVRA_PREPARED_GUEST_RESET_VERIFIED")) {
    throw new Error("prepared_guest_reset_unverified");
  }

  if (input.profile === "omarchy" && release) {
    const operationId = randomUUID();
    const reserved = await deps.reserveRefresh({
      user_id: input.userId, type: "linux-desktop", computer_profile: "omarchy", name,
      status: "provisioning", desired_state: "running", deployment_mode: "hivra-managed", computer_substrate: "proxmox-kvm",
      managed_provisioner_channel: channel, proxmox_host: slot.host, vmid: slot.vmid, ip: slot.ip, cpu: 4, ram: 8,
      operation_id: operationId, allocation_operation_id: operationId, operation_kind: "provision", operation_started_at: new Date().toISOString(),
      operation_payload: { stage: PREPARED_OMARCHY_REFRESH_STAGE, refreshId: operationId }, infrastructure_binding_token_enforced: false,
    }, release, slotForReservationRpc(slot));
    try { return await deps.advanceRefresh(input.userId, reserved); } catch { return reserved; }
  }

  const inserted = await deps.insert({
    user_id: input.userId,
    type: "linux-desktop",
    computer_profile: input.profile,
    name,
    status: "running",
    desired_state: "running",
    deployment_mode: "hivra-managed",
    computer_substrate: "proxmox-kvm",
    managed_provisioner_channel: channel,
    proxmox_host: slot.host,
    vmid: slot.vmid,
    ip: slot.ip,
    cpu: 4,
    ram: 8,
    provisioned_at: new Date().toISOString(),
    infrastructure_binding_token_enforced: false,
  });
  return enforcePreparedCanaryBinding(inserted, input.profile, slot, deps);
}

/** Read-only lookup for resuming an already-owned prepared computer row. */
export async function resumePreparedCanaryComputer(
  input: { userId: string; profile: PreparedCanaryProfile; operator?: boolean },
  findSlotOwner = findPreparedSlotOwner,
): Promise<AgentRow> {
  const slot = readPreparedSlot(input.profile);
  if (!slot) throw new Error("prepared_profile_unavailable");
  const row = await findSlotOwner(slot);
  if (!row || row.status === "deleted") throw new Error("prepared_profile_unavailable");
  if (row.user_id !== input.userId) throw new Error("prepared_slot_claimed");
  if (row.deployment_mode !== "hivra-managed" || row.computer_profile !== input.profile
    || !matchPreparedCanaryComputer(row)
    || row.operation_kind === "delete" || row.desired_state === "deleted"
    || (row.infrastructure_binding_token_enforced !== true
      && !(row.status === "provisioning" && preparedOmarchyRefreshPending(row)))) {
    throw new Error("prepared_profile_unavailable");
  }
  return row;
}
