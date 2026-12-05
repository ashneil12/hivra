import { SecretRedactor } from "@/lib/support-bundle/redactor";

export const ALLOWED_FIX_ACTION_TYPES = [
  "restart_service",
  "reload_service",
  "clear_tmp",
  "restart_stale",
  "run_healthcheck",
] as const;

export type FixActionType = (typeof ALLOWED_FIX_ACTION_TYPES)[number];
export type FixProposalState = "needs_approval" | "running" | "fixed" | "failed" | "declined" | "nothing_to_do";

export interface FixEvidenceInput {
  hostName: string;
  serviceKey?: string | null;
  recentLogs: string[];
  failedJobs: Array<{ id: string; kind: string; exitCode: number | null; stderr: string }>;
  managedServices: string[];
  operatorNote?: string | null;
}

export interface ProposedFixAction {
  type: FixActionType;
  service?: string;
  why: string;
}

export const MAX_FIX_STEPS = 5;

export function buildFixEvidencePacket(input: FixEvidenceInput): Record<string, unknown> {
  const redactor = SecretRedactor.fromEnv();
  return redactor.redactValue({
    hostName: input.hostName,
    serviceKey: input.serviceKey ?? null,
    managedServices: input.managedServices.slice(0, 50),
    recentLogs: input.recentLogs.slice(-80).map((l) => l.slice(0, 400)),
    failedJobs: input.failedJobs.slice(-10).map((j) => ({
      id: j.id,
      kind: j.kind,
      exitCode: j.exitCode,
      stderr: j.stderr.slice(0, 500),
    })),
    operatorNote: input.operatorNote ? input.operatorNote.slice(0, 600) : null,
  });
}

export function sanitizeProposedFixActions(
  rawSteps: unknown,
  managedServices: readonly string[],
): ProposedFixAction[] {
  if (!Array.isArray(rawSteps)) return [];
  const managedSet = new Set(managedServices);
  const out: ProposedFixAction[] = [];

  for (const raw of rawSteps) {
    if (out.length >= MAX_FIX_STEPS) break;
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const type = typeof rec.type === "string" ? (rec.type.trim() as FixActionType) : null;
    if (!type || !ALLOWED_FIX_ACTION_TYPES.includes(type)) continue;

    const why = typeof rec.why === "string" && rec.why.trim() ? rec.why.trim().slice(0, 240) : "Remediation step.";
    if (type === "restart_service" || type === "reload_service") {
      const svc = typeof rec.service === "string" ? rec.service.trim() : "";
      if (!svc || !managedSet.has(svc)) continue;
      out.push({ type, service: svc, why });
    } else {
      out.push({ type, why });
    }
  }
  return out;
}

export function buildFixDiagnosisPrompt(evidence: Record<string, unknown>): string {
  return [
    "Diagnose the host/service failure from the JSON evidence below.",
    "Only propose steps from the strict allowlist: " + ALLOWED_FIX_ACTION_TYPES.join(", ") + ".",
    "Never invent arbitrary shell commands or touch unmanaged services. Return JSON with title, cause, explanation, confidence (low|medium|high), and steps[].",
    "",
    JSON.stringify(evidence, null, 2),
  ].join("\n");
}

export function transitionFixProposal(
  currentState: FixProposalState,
  event: "approve" | "decline" | "step_succeeded_all" | "step_failed",
): { ok: true; nextState: FixProposalState } | { ok: false; error: string } {
  if (event === "approve") {
    if (currentState !== "needs_approval") {
      return { ok: false, error: "Fix proposal is not awaiting approval." };
    }
    return { ok: true, nextState: "running" };
  }
  if (event === "decline") {
    if (currentState !== "needs_approval") {
      return { ok: false, error: "Fix proposal is not awaiting approval." };
    }
    return { ok: true, nextState: "declined" };
  }
  if (currentState !== "running") {
    return { ok: false, error: "Fix proposal is not currently running." };
  }
  return { ok: true, nextState: event === "step_succeeded_all" ? "fixed" : "failed" };
}
