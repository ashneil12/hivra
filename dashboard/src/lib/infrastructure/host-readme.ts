import { createHash } from "node:crypto";
import type { PostureGrade } from "./host-posture";
import type { HostPolicySettings } from "./host-policies";

export interface HostReadmeFacts {
  name: string;
  platform: string;
  arch: string;
  cpus: number;
  memoryGb: number;
  gpuName?: string | null;
  gpuVramGb?: number | null;
  localModels?: string[];
  listeningPorts?: Array<{ port: number; process?: string | null }>;
  workspaceRoots?: string[];
  postureGrade?: PostureGrade | null;
  policyName?: string | null;
  policy?: Partial<HostPolicySettings> | null;
}

export function computeHostFactsHash(facts: HostReadmeFacts): string {
  const canonical = JSON.stringify({
    name: facts.name,
    platform: facts.platform,
    arch: facts.arch,
    cpus: facts.cpus,
    memoryGb: facts.memoryGb,
    gpuName: facts.gpuName ?? null,
    gpuVramGb: facts.gpuVramGb ?? null,
    localModels: [...(facts.localModels ?? [])].sort(),
    listeningPorts: [...(facts.listeningPorts ?? [])]
      .map((p) => `${p.port}:${p.process ?? ""}`)
      .sort(),
    workspaceRoots: [...(facts.workspaceRoots ?? [])].sort(),
    postureGrade: facts.postureGrade ?? null,
    policyName: facts.policyName ?? null,
    egressMode: facts.policy?.egressMode ?? null,
    daemonUpdates: facts.policy?.daemonUpdates ?? null,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function renderHostReadmeMarkdown(facts: HostReadmeFacts): string {
  const lines: string[] = [
    `# Host: ${facts.name}`,
    "",
    "## Hardware & Runtime",
    `- OS / Arch: ${facts.platform} (${facts.arch})`,
    `- Compute: ${facts.cpus} vCPU, ${facts.memoryGb} GB RAM`,
    `- GPU: ${facts.gpuName ? `${facts.gpuName}${facts.gpuVramGb ? ` (${facts.gpuVramGb} GB VRAM)` : ""}` : "None detected"}`,
    `- Security Posture: ${facts.postureGrade ? `Grade ${facts.postureGrade}` : "Pending"}`,
    "",
  ];

  if (facts.localModels && facts.localModels.length > 0) {
    lines.push("## Local AI Models", ...facts.localModels.map((m) => "- `" + m + "`"), "");
  }

  if (facts.workspaceRoots && facts.workspaceRoots.length > 0) {
    lines.push("## Allowed Workspace Roots", ...facts.workspaceRoots.map((r) => "- `" + r + "`"), "");
  }

  if (facts.listeningPorts && facts.listeningPorts.length > 0) {
    lines.push(
      "## Listening Services",
      ...facts.listeningPorts.map((p) => `- Port ${p.port}${p.process ? ` (${p.process})` : ""}`),
      "",
    );
  }

  if (facts.policyName || facts.policy) {
    lines.push(
      "## Active Policy",
      `- Policy: ${facts.policyName ?? "Default"}`,
      `- Egress Mode: ${facts.policy?.egressMode ?? "open"}`,
      `- Daemon Updates: ${facts.policy?.daemonUpdates ?? "automatic"}`,
      "",
    );
  }

  return lines.join("\n");
}
