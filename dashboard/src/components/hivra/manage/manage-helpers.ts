import { MAX_CPU, MAX_RAM } from "@/lib/hivra/agent-catalog";
import type { ChatReadiness } from "@/lib/hivra/chat-readiness";
import type { ComputerTemplateDefinition } from "@/lib/hivra/computer-catalog";
import type { ManageSectionId } from "@/lib/hivra/manage-sections";
import { UNREACHABLE_CARD_LINE } from "./ManageReachability";

export const PAID_PLAN_DENIAL_RE = /requires a paid plan/i;

export const CPU_OPTS = [0.5, 1, 2, 4, 6, MAX_CPU];
export const RAM_OPTS = [1, 2, 4, 8, 16, 20, MAX_RAM];

export function resourceOptions(base: readonly number[], ...saved: Array<number | null | undefined>): number[] {
  return Array.from(
    new Set([...base, ...saved.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0)]),
  ).sort((a, b) => a - b);
}

export const HEADLESS_LIFECYCLE_DETAIL: Record<string, string> = {
  start: "Hivra is powering it on and waiting for its connection. This normally takes under a minute.",
  restart: "Its terminal and files will disconnect briefly while Hivra confirms the reboot.",
  force_restart: "Hivra is switching it off at once, then starting it again. Its terminal and files disconnect until it is back.",
};

export const LIFECYCLE_PROGRESS: Record<string, { title: string; detail: string; section: ManageSectionId }> = {
  start: {
    title: "Starting the computer…",
    detail: "Hivra is powering it on and waiting for the desktop connection. This normally takes under a minute.",
    section: "overview",
  },
  stop: {
    title: "Stopping the computer…",
    detail: "Hivra is asking it to shut down and confirming that it is off.",
    section: "overview",
  },
  restart: {
    title: "Restarting the computer…",
    detail: "The desktop will disconnect briefly while Hivra confirms the reboot.",
    section: "overview",
  },
  force_stop: {
    title: "Forcing the computer off…",
    detail: "Hivra is switching it off at once and confirming that it is off.",
    section: "advanced",
  },
  force_restart: {
    title: "Forcing a restart…",
    detail: "Hivra is switching it off at once, then starting it again. The desktop disconnects until it is back.",
    section: "advanced",
  },
  "runtime-update": {
    title: "Updating the connection service…",
    detail: "Hivra is updating it in place. The computer keeps running, and this page reconnects to it when the update finishes.",
    section: "updates",
  },
  "cli-update": {
    title: "Updating the connection service…",
    detail: "Hivra is updating it in place, then updates the agent to its newest release once no reply is being written. The computer keeps running, and this page reconnects to it when the update finishes.",
    section: "updates",
  },
};

export const CHAT_RUNS_CHECK_MS = 4_000;
export type RunEndingAction = "stop" | "restart" | "resize" | "restore" | "force_stop" | "force_restart";
export type ForcePowerAction = "force_stop" | "force_restart";

export const RUN_ENDING: Record<RunEndingAction, { effect: string; proceed: string }> = {
  stop: { effect: "Stopping the computer ends", proceed: "Stop anyway" },
  restart: { effect: "Restarting the computer ends", proceed: "Restart anyway" },
  resize: { effect: "Resizing restarts the computer, which ends", proceed: "Resize anyway" },
  restore: { effect: "Restoring stops the computer, which ends", proceed: "Restore anyway" },
  force_stop: { effect: "Forcing the computer off ends", proceed: "Force off" },
  force_restart: { effect: "Forcing a restart ends", proceed: "Force restart" },
};

export const STOP_SWITCHES_OFF = "If it doesn't shut down in time, Hivra switches it off.";

export const FORCE_POWER: Record<ForcePowerAction, { button: string; title: (name: string) => string; detail: string }> = {
  force_stop: {
    button: "Force off",
    title: (name) => `Force off ${name}?`,
    detail: "This switches the computer off immediately, like pulling the plug. Anything not saved in open apps is lost. Stop already does this by itself if the computer doesn't shut down in time.",
  },
  force_restart: {
    button: "Force restart",
    title: (name) => `Force a restart of ${name}?`,
    detail: "This switches the computer off immediately, like pulling the plug, then starts it again. Anything not saved in open apps is lost.",
  },
};

export function switchedOffNotice(action: "stop" | "restart", waitedSeconds: number | null): string {
  const shutDown = waitedSeconds ? `shut down within ${waitedSeconds} seconds` : "shut down";
  return action === "stop"
    ? `The computer didn't ${shutDown}, so Hivra switched it off.`
    : `The computer didn't ${shutDown}, so Hivra switched it off before starting it again.`;
}

export type PowerNotice = { agentId: string; text: string; keepWhile: readonly string[] };
export const POWER_NOTICE_KEEP_WHILE: Record<"stop" | "restart", readonly string[]> = {
  stop: ["stopped"],
  restart: ["provisioning", "running"],
};

export function repliesInProgress(count: number): string {
  return count === 1
    ? "1 reply is still being written and will stop."
    : `${count} replies are still being written and will stop.`;
}

export function fmtNum(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

export function fmtDate(iso?: string): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return (
      d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) +
      " · " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    );
  } catch {
    return "—";
  }
}

export function computerHostingDisclaimer(template: ComputerTemplateDefinition): string {
  return `${template.summary} It runs as an isolated VM with Hivra's authenticated access and lifecycle surfaces. Credentials may be stored on the computer. Hivra administrators retain infrastructure access on Hivra-managed hosts.`;
}

export type ErrorSlot =
  | "header"
  | "power"
  | "force"
  | "updates"
  | "restore"
  | "browser"
  | "model"
  | "permissions"
  | "tools"
  | "resources"
  | "danger";

const ERROR_SLOT: Record<string, ErrorSlot> = {
  rename: "header",
  start: "power",
  stop: "power",
  restart: "power",
  force_stop: "force",
  force_restart: "force",
  "runtime-update": "updates",
  snapshot: "restore",
  restore: "restore",
  browser: "browser",
  model: "model",
  restrict: "permissions",
  "ask-first": "permissions",
  mcp: "tools",
  resize: "resources",
  destroy: "danger",
};

export const SLOT_SECTION: Record<ErrorSlot, ManageSectionId | null> = {
  header: null,
  power: "overview",
  force: "advanced",
  updates: "updates",
  restore: "recovery",
  browser: "model",
  model: "model",
  permissions: "model",
  tools: "model",
  resources: "resources",
  danger: "advanced",
};

export function errorSlot(key: string): ErrorSlot | null {
  if (key.startsWith("mcp-")) return "tools";
  return ERROR_SLOT[key] ?? null;
}

export const CHAT_READINESS_LINE: Record<ChatReadiness, string> = {
  native_connected: "Signed in",
  provider_configured: "Model connection set up in Model & tools",
  sign_in_required: "Not signed in yet: open Chat to sign in",
  upgrade_required: "Needs a connection service update (see Updates)",
  unavailable: UNREACHABLE_CARD_LINE,
};
