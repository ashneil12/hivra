import { z } from "zod";

export const HIVRA_GVISOR_ADAPTER_VERSION = "2026.10.20.1" as const;
/**
 * Earlier adapter releases this one replaces on a host and keeps managing: a
 * sandbox created by one of them runs on its host's current adapter after
 * the host is set up again, and its owner's Update moves it to that adapter
 * (its row is re-pinned) and to HIVRA_GVISOR_IMAGE, keeping /workspace.
 */
export const HIVRA_GVISOR_PREVIOUS_ADAPTERS = [
  { version: "2026.09.15.1", sha256: "2bb8ce761b72a5fc5054b8dbf9f7c79684da478b74c5f1127a212c489539695d" },
  { version: "2026.10.20.1", sha256: "3168f185b90abfcf7b17fa603ffa31b9e780b69b0856a5b079595be8b7f63cff" },
  { version: "2026.10.20.1", sha256: "c9be8bc4eca92ac35788ad6c387cd5d96e9cbb7e28b7cf9d4f2ae7acc01d0dfa" },
  { version: "2026.10.20.1", sha256: "505bd99032c37999015c6838a4ece1cf449cc30ae5ecd3ed98fbeb60af464a8a", supportsDiskAdmission: true },
  { version: "2026.10.20.1", sha256: "22b57751da91fc893c9536f270495274efefa3799cd1749eceb7cd35e1aba7d9", supportsDiskAdmission: true },
  { version: "2026.10.20.1", sha256: "c792395f8fee5fed4ab3acb7f212fdb887cb53b06ebe4c30fbe6eeecc512f487", supportsDiskAdmission: true },
  { version: "2026.10.20.1", sha256: "eca658b24a23ed3b310ebceb8a11da748c1dc680a91371262e6d8bc8ac17856d", supportsDiskAdmission: true },
  {
    version: "2026.10.20.1",
    sha256: "bc61b325cf1cba181a4e85a54a74fbc4bf0ed1b22287ae41f5089bfd5dcecfbd",
    egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
    supportsDiskAdmission: true,
  },
  {
    version: "2026.10.20.1",
    sha256: "c4933e40559a9c788bbacbcd9684acd6ae28a7cf22467b8ac697cafbd77d0717",
    egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
    supportsDiskAdmission: true,
  },
  {
    version: "2026.10.20.1",
    sha256: "3cc5db13d64be755b125a9e23fb5a37f1603edccef158e625ed857f54404af71",
    egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
    supportsDiskAdmission: true,
    supportsCpuOvercommit: true,
  },
  {
    version: "2026.10.20.1",
    sha256: "45f988a3cfdae3a01b51e7bdb846280fbd0dc3640c4a498db70eac56fb75359b",
    egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
    supportsDiskAdmission: true,
    supportsCpuOvercommit: true,
  },
] as const;
export const HIVRA_GVISOR_CPU_OVERCOMMIT_MIN = 1 as const;
export const HIVRA_GVISOR_CPU_OVERCOMMIT_MAX = 4 as const;
export const HIVRA_GVISOR_CPU_OVERCOMMIT_STEP = 0.25 as const;
export const HIVRA_GVISOR_MANAGED_DEFAULT_CPU_OVERCOMMIT_RATIO = 3 as const;
export const HIVRA_GVISOR_SELF_MANAGED_DEFAULT_CPU_OVERCOMMIT_RATIO = 1 as const;

export const GvisorCpuOvercommitRatioSchema = z
  .number()
  .min(HIVRA_GVISOR_CPU_OVERCOMMIT_MIN)
  .max(HIVRA_GVISOR_CPU_OVERCOMMIT_MAX)
  .multipleOf(HIVRA_GVISOR_CPU_OVERCOMMIT_STEP);

export function isValidGvisorCpuOvercommitRatio(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= HIVRA_GVISOR_CPU_OVERCOMMIT_MIN
    && value <= HIVRA_GVISOR_CPU_OVERCOMMIT_MAX
    && Math.round(value * 4) === value * 4;
}
export const HIVRA_GVISOR_IMAGE = "python:3.13-slim@sha256:9d2e5553305c7c7b0097999bb17187c69b921ccd6bc9d40e4bb5ebe652c00285" as const;
export const HIVRA_GVISOR_DRIVER = "gvisor-runsc" as const;
export const HIVRA_GVISOR_ISOLATION_CLASS = "application-kernel" as const;
export const HIVRA_GVISOR_BUNDLE_URL = "https://github.com/google/gvisor/releases/download/release-20260907.0/gvisor-x86_64.tar.bz2" as const;
export const HIVRA_GVISOR_BUNDLE_SHA256 = "81416511897ab8abd4e723d66823c5b0461a2ee3311cfa70d152404ef9b860cf" as const;
export const HIVRA_GVISOR_PREFLIGHT_TTL_MS = 15 * 60_000;

/** The named stages of provisioner/gvisor/prepare-gvisor-host.sh, in the order
 * it runs them. A failed run reports the stage it stopped in; every earlier
 * stage finished. Keep in step with the script's prepare_stage values. */
export const HIVRA_GVISOR_PREPARE_STAGES = [
  "host-eligibility",
  "prerequisites",
  "bundle-download",
  "bundle-checksum",
  "bundle-validation",
  "installed-adapter-check",
  "installed-identity-check",
  "asset-installation",
  "runtime-registration",
  "sidecar-validation",
  "network-egress-guard",
  "image-pull",
  "sandbox-smoke-test",
] as const;
export type HivraGvisorPrepareStage = (typeof HIVRA_GVISOR_PREPARE_STAGES)[number];

export function isHivraGvisorPrepareStage(value: unknown): value is HivraGvisorPrepareStage {
  return typeof value === "string" && (HIVRA_GVISOR_PREPARE_STAGES as readonly string[]).includes(value);
}

export function isGvisorPreflightFresh(lastPreflightAt: string | null, now = Date.now()): boolean {
  if (!lastPreflightAt) return false;
  const observedAt = Date.parse(lastPreflightAt);
  return Number.isFinite(observedAt) && observedAt <= now && now - observedAt <= HIVRA_GVISOR_PREFLIGHT_TTL_MS;
}

export function isGvisorPendingBoundObservation(input: {
  operation: string | undefined;
  connectionStatus: string;
  connectionRevision: number;
  pendingFromRevision: number | null;
  bindingRevision: number | null;
  targetRevision: number;
}): boolean {
  return (input.operation === "status" || input.operation === "delete")
    && input.bindingRevision !== null
    && input.connectionStatus === "pending"
    && input.pendingFromRevision === input.bindingRevision
    && input.connectionRevision === input.bindingRevision + 1
    && input.targetRevision === input.bindingRevision;
}

const UuidSchema = z.string().uuid();
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const DekBase64Schema = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
export const GvisorLocalImageSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const GvisorWorkloadSchema = z.object({ kind: z.literal("claude-terminal"), image: GvisorLocalImageSchema }).strict();
export const GvisorEncryptionModeSchema = z.enum(["luks2-loopback", "ephemeral-shred"]);
export const GvisorEncryptionRequestSchema = z.object({
  mode: GvisorEncryptionModeSchema,
  workspaceSizeMb: z.number().int().min(256).max(65536).optional(),
  dekBase64: DekBase64Schema.optional(),
  allowDirectExec: z.boolean().optional(),
}).strict();
export const GvisorEncryptionReceiptSchema = z.object({
  mode: GvisorEncryptionModeSchema,
  luksUuid: UuidSchema,
  encryptedAtRest: z.literal(true),
  directExecDisabled: z.boolean(),
  shredded: z.boolean(),
}).strict();

export const GvisorComputerRequestSchema = z.object({
  operation: z.enum(["create", "status", "start", "stop", "resize", "exec", "delete", "update"]),
  ownerHash: DigestSchema,
  computerId: UuidSchema,
  sandboxId: UuidSchema,
  cpu: z.number().min(0.5).max(32).optional(),
  memoryMb: z.number().int().min(512).max(131072).optional(),
  hostMemoryReserveMb: z.number().int().min(512).max(1048576).optional(),
  cpuOvercommitRatio: GvisorCpuOvercommitRatioSchema.optional(),
  requireDiskAdmission: z.literal(true).optional(),
  workload: GvisorWorkloadSchema.optional(),
  encryption: GvisorEncryptionRequestSchema.optional(),
  argv: z.array(z.string().min(1).max(4096)).min(1).max(32).optional(),
}).strict().superRefine((value, context) => {
  if (value.requireDiskAdmission && value.operation !== "create" && value.operation !== "start") {
    context.addIssue({ code: "custom", message: "Disk admission only applies to Create and Start" });
  }
  if (value.encryption) {
    if (value.operation === "exec") {
      context.addIssue({ code: "custom", message: "Encryption options are not valid on exec" });
    }
    if (value.requireDiskAdmission) {
      context.addIssue({ code: "custom", message: "Encrypted loopback workspaces cannot combine with XFS volume admission" });
    }
    if (value.operation === "create") {
      if (value.encryption.workspaceSizeMb === undefined) {
        context.addIssue({ code: "custom", message: "Encrypted workspace size is required on create" });
      }
    } else if (value.encryption.workspaceSizeMb !== undefined || value.encryption.allowDirectExec !== undefined) {
      context.addIssue({ code: "custom", message: "workspaceSizeMb and allowDirectExec are only permitted on create" });
    }
    if (value.encryption.mode === "ephemeral-shred") {
      if (value.encryption.dekBase64 !== undefined) {
        context.addIssue({ code: "custom", message: "Ephemeral encrypted sandboxes generate RAM-only keys and must not accept a DEK" });
      }
    } else if (value.operation === "create" || value.operation === "start") {
      if (value.encryption.dekBase64 === undefined) {
        context.addIssue({ code: "custom", message: "512-bit DEK is required to create or start a luks2-loopback sandbox" });
      }
    } else if (value.encryption.dekBase64 !== undefined) {
      context.addIssue({ code: "custom", message: "Workspace key material is only permitted on create or start" });
    }
  }
  if (value.cpuOvercommitRatio !== undefined
    && value.operation !== "create" && value.operation !== "start"
    && value.operation !== "resize" && value.operation !== "update") {
    context.addIssue({ code: "custom", message: "CPU overcommit ratio only applies to Create, Start, Resize, and Update" });
  }
  if ((value.operation === "create" || value.operation === "resize")
    && (value.cpu === undefined || value.memoryMb === undefined)) {
    context.addIssue({ code: "custom", message: "Resource limits are required" });
  }
  if ((value.operation === "create" || value.operation === "start" || value.operation === "resize" || value.operation === "update")
    && value.hostMemoryReserveMb === undefined) {
    context.addIssue({ code: "custom", message: "Host memory reserve is required" });
  }
  if (value.operation === "exec" && value.argv === undefined) {
    context.addIssue({ code: "custom", message: "Command arguments are required" });
  }
  if (value.workload && value.operation === "update") {
    context.addIssue({ code: "custom", message: "Claude terminal image updates are not supported" });
  }
});

export const GvisorComputerReceiptSchema = z.object({
  version: z.literal(1),
  adapterVersion: z.enum(["2026.09.15.1", HIVRA_GVISOR_ADAPTER_VERSION]).optional(),
  computerId: UuidSchema,
  sandboxId: UuidSchema,
  state: z.enum(["running", "stopped", "absent"]),
  isolationDriver: z.literal(HIVRA_GVISOR_DRIVER).optional(),
  isolationClass: z.literal(HIVRA_GVISOR_ISOLATION_CLASS).optional(),
  outerHostBoundary: z.literal("operator-owned-host").optional(),
  runtime: z.literal("runsc").optional(),
  cpu: z.number().min(0.5).max(32).optional(),
  memoryMb: z.number().int().min(512).max(131072).optional(),
  image: z.union([z.literal(HIVRA_GVISOR_IMAGE), GvisorLocalImageSchema]).optional(),
  workload: GvisorWorkloadSchema.optional(),
  workloadReady: z.boolean().optional(),
  workspace: z.string().min(1).max(160).optional(),
  network: z.string().min(1).max(160).optional(),
  publicPorts: z.array(z.never()).optional(),
  reservationEqualsMaximum: z.literal(true).optional(),
  cpuOvercommitRatio: GvisorCpuOvercommitRatioSchema.optional(),
  encryption: GvisorEncryptionReceiptSchema.optional(),
}).strict().superRefine((receipt, context) => {
  if (receipt.state === "absent" && receipt.cpuOvercommitRatio !== undefined) {
    context.addIssue({ code: "custom", message: "Absent sandbox evidence cannot include a CPU overcommit ratio" });
  }
  if (receipt.state === "absent" && receipt.encryption !== undefined) {
    context.addIssue({ code: "custom", message: "Absent sandbox evidence cannot include encryption metadata" });
  }
  if (receipt.state !== "absent" && [receipt.adapterVersion, receipt.isolationDriver,
    receipt.isolationClass, receipt.outerHostBoundary, receipt.runtime, receipt.cpu,
    receipt.memoryMb, receipt.image, receipt.workspace, receipt.network,
    receipt.publicPorts, receipt.reservationEqualsMaximum].some(value => value === undefined)) {
    context.addIssue({ code: "custom", message: "Running computer evidence is incomplete" });
  }
  if (receipt.workload
    ? receipt.state === "absent" || receipt.image !== receipt.workload.image
      || typeof receipt.workloadReady !== "boolean" || (receipt.workloadReady && receipt.state !== "running")
    : receipt.workloadReady !== undefined || (receipt.image !== undefined && receipt.image !== HIVRA_GVISOR_IMAGE)) {
    context.addIssue({ code: "custom", message: "Sandbox workload evidence does not match its image and state" });
  }
});

export const GvisorExecReceiptSchema = z.object({
  exitCode: z.number().int().min(0).max(255),
  stdout: z.string().max(65536),
  stderr: z.string().max(65536),
}).strict();

export type GvisorComputerRequest = z.infer<typeof GvisorComputerRequestSchema>;
export type GvisorComputerReceipt = z.infer<typeof GvisorComputerReceiptSchema>;

export function gvisorIsolationDisclosure() {
  return {
    title: "Lightweight Linux sandbox",
    summary: "Runs one Linux terminal and Python application workspace with gVisor on your connected host.",
    boundary: "gVisor provides an application-kernel boundary. Your server operator still controls the host kernel.",
    limitations: [
      "Linux terminal workloads only",
      "No graphical desktop or Windows",
      "No public ports",
      "Per-sandbox CPU and memory limits are hard cgroup ceilings (RAM 1:1; host CPU may use bounded overcommit with fair scheduling)",
    ],
  } as const;
}
