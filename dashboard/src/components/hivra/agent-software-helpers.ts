import type { AgentSoftwareUpdateReport } from "@/lib/hivra/agent-cli-status";

/** What the update Manage ran came back with (the lifecycle route's answer). */
export type AgentSoftwareUpdateOutcome =
  | { ok: true; report: AgentSoftwareUpdateReport | null }
  | { ok: false; message: string; code: string | null };

/**
 * An update's refusal in the owner's words, by the route's code: for this
 * card's Update and for Manage's Update connection service, which runs the
 * same update. Any other code keeps the route's own message.
 */
export function agentSoftwareUpdateError(code: string | null, message: string, myServer: boolean, subject: "agent" | "computer" = "agent"): string {
  switch (code) {
    case "host_not_ready":
      return myServer
        ? "Prepare My server with Hivra's current setup, then try again. Nothing was changed."
        : "Hivra hasn't finished preparing this update yet. Nothing was changed. Try again later.";
    case "busy": return `Another action is running on this ${subject}. Try again when it finishes.`;
    case "not_running": return `Start this ${subject} first.`;
    case "unverified": return "Hivra couldn't confirm the update finished. Check again in a minute.";
    default: return message;
  }
}

/**
 * Where Manage already lets the person fix a computer whose update failed and
 * could not be undone: restore points (Recovery) or Force restart (Advanced).
 */
export type SoftwareRecovery = { kind: "restore" | "force-restart"; open: () => void };
