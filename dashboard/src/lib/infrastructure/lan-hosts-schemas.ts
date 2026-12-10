import { z } from "zod";
import { LanHostSettingsPatchSchema, type LanHostSettings } from "./lan-host-policy";

export const LanHostCapabilitiesSchema = z
  .object({
    cpuCores: z.number().int().min(1).max(1024).optional(),
    memoryGb: z.number().min(0.5).max(16384).optional(),
    diskFreeGb: z.number().min(0).max(1_000_000).optional(),
    dockerAvailable: z.boolean().optional(),
    wslAvailable: z.boolean().optional(),
    lidClosedAwake: z.boolean().optional(),
    sunshineAvailable: z.boolean().optional(),
    sunshinePort: z.number().int().min(1).max(65535).optional(),
    screenCaptureAvailable: z.boolean().optional(),
    installedTools: z.array(z.string().trim().min(1).max(40)).max(32).optional(),
    daemonVersion: z.string().trim().min(1).max(64).optional(),
    supportedCommands: z.array(z.string().trim().min(1).max(48)).max(64).optional(),
    gpu: z.object({
      vendor: z.string().trim().min(1).max(32),
      name: z.string().trim().min(1).max(120),
      vramGb: z.number().min(0).max(4096).nullable().optional(),
    }).optional(),
    localLlmRuntimes: z.array(z.object({
      name: z.string().trim().min(1).max(32),
      port: z.number().int().min(1).max(65535),
      models: z.array(z.string().trim().min(1).max(120)).max(25).default([]),
    })).max(8).optional(),
    tailnet: z.object({
      active: z.boolean(),
      ipv4: z.string().trim().max(64).nullable().optional(),
      dnsName: z.string().trim().max(255).nullable().optional(),
      tailnetName: z.string().trim().max(120).nullable().optional(),
    }).optional(),
    nasMounts: z.array(z.object({
      filesystem: z.string().trim().min(1).max(256),
      mountPoint: z.string().trim().min(1).max(256),
      sizeGb: z.number().min(0).max(1_000_000),
      availGb: z.number().min(0).max(1_000_000),
    })).max(16).optional(),
  });

export const LanHostCommandKindSchema = z.enum([
  "shell",
  "screenshot",
  "input",
  "desktop_stream_info",
  "power",
  "file_read",
  "file_write",
  "job_start",
  "job_status",
  "job_logs",
  "job_kill",
  "service_list",
  "sync_apply",
  "sync_status",
  "sync_pause",
  "sync_resume",
  "sync_terminate",
  "http_proxy",
  "nas_mount",
  "nas_status",
]);

export type LanHostCommandKind = z.infer<typeof LanHostCommandKindSchema>;

export const LanHostCommandCreateSchema = z
  .object({
    kind: LanHostCommandKindSchema.default("shell"),
    command: z.string().max(393_216).default(""),
    cwd: z.string().trim().max(512).optional(),
    timeoutSeconds: z.number().int().min(5).max(300).default(60),
    secretsEnv: z.string().trim().max(40).optional(),
    projectSlug: z.string().trim().toLowerCase().max(48).optional(),
  })
  .refine(
    (v) => v.kind === "file_write" || v.command.length <= 16_384,
    "Command payload exceeds 16 KB limit (only file_write allows up to 384 KB).",
  );

export const LanHostCommandResultSchema = z
  .object({
    status: z.enum(["completed", "failed", "timed_out"]),
    exitCode: z.number().int().min(-255).max(65535).nullable().optional(),
    stdout: z.string().max(65536).default(""),
    stderr: z.string().max(65536).default(""),
    resultJson: z.record(z.string(), z.unknown()).nullable().optional(),
  });

export interface LanHostCommandSummary {
  id: string;
  hostNodeId: string;
  kind: LanHostCommandKind;
  command: string;
  cwd: string | null;
  timeoutSeconds: number;
  status: "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  resultJson: Record<string, unknown> | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export const LanHostRegisterSchema = z
  .object({
    nodeId: z.string().trim().min(3).max(80).regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().trim().min(1).max(80),
    hostname: z.string().trim().min(1).max(255),
    platform: z.enum(["windows", "darwin", "linux"]),
    arch: z.string().trim().min(1).max(32).default("x64"),
    lanAddresses: z.array(z.string().trim().min(7).max(45)).max(16).default([]),
    daemonPort: z.number().int().min(1).max(65535).default(41235),
    sshPort: z.number().int().min(1).max(65535).default(22),
    sshHostFingerprintSha256: z.string().trim().max(128).nullable().optional(),
    daemonVersion: z.string().trim().min(1).max(64).optional(),
    supportedCommands: z.array(z.string().trim().min(1).max(48)).max(64).optional(),
    capabilities: LanHostCapabilitiesSchema.default({}),
    settings: LanHostSettingsPatchSchema.optional(),
  });

export const LanHostHeartbeatSchema = z
  .object({
    nodeId: z.string().trim().min(3).max(80),
    daemonVersion: z.string().trim().min(1).max(64).optional(),
    supportedCommands: z.array(z.string().trim().min(1).max(48)).max(64).optional(),
    lanAddresses: z.array(z.string().trim().min(7).max(45)).max(16).optional(),
    daemonPort: z.number().int().min(1).max(65535).optional(),
    capabilities: LanHostCapabilitiesSchema.optional(),
  });

export const LanHostPairRequestSchema = z
  .object({
    address: z.string().trim().min(7).max(45),
    port: z.number().int().min(1).max(65535).default(41235),
    pairingCode: z.string().trim().min(4).max(32),
    name: z.string().trim().min(1).max(80).optional(),
  });

export type LanHostCapabilities = z.infer<typeof LanHostCapabilitiesSchema>;

export interface LanHostNodeSummary {
  id: string;
  nodeId: string;
  name: string;
  hostname: string;
  platform: "windows" | "darwin" | "linux";
  arch: string;
  lanAddresses: string[];
  daemonPort: number;
  sshPort: number;
  sshHostFingerprintSha256: string | null;
  capabilities: LanHostCapabilities;
  settings: LanHostSettings;
  status: "online" | "offline" | "revoked";
  lastSeenAt: string;
  createdAt: string;
}

export interface DiscoveredLanHost {
  nodeId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  address: string;
  lanAddresses: string[];
  daemonPort: number;
  sshPort: number;
  pairingHint: string;
  capabilities: LanHostCapabilities;
}
