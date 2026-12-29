import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  verifyLockdownReceipt,
  type SignedLockdownReceipt,
  type LockdownReceiptVerificationResult,
} from "@/lib/security/encrypted-sandboxes/audit-chain";
import { supabaseAdmin } from "@/lib/supabase";

/** Exact 12 QGA RPCs permanently blacklisted after Proxmox VM bootstrap. */
export const PROXMOX_QGA_BLACKLIST_RPCS = [
  "guest-exec",
  "guest-exec-status",
  "guest-file-open",
  "guest-file-read",
  "guest-file-write",
  "guest-file-seek",
  "guest-file-flush",
  "guest-file-close",
  "guest-set-user-password",
  "guest-ssh-add-authorized-keys",
  "guest-ssh-remove-authorized-keys",
  "guest-ssh-get-authorized-keys",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface EncryptedProxmoxLaunchSecretInput {
  instanceId: string;
  tenantId: string;
  /** 64-byte (512-bit) raw DEK for LUKS2 scsi1 workspace, never placed in argv or cloud-init. */
  workspaceDek: Buffer;
  controlPlanePublicKeyPem: string;
  ownerAuthPublicKeyPem?: string | null;
}

/**
 * Builds KEY=BASE64 entries for the root-only 0600 `HIVRA_SECRET_ENV_FILE`
 * consumed and immediately unlinked by `hivra-provision-on-host.sh`.
 */
export function buildEncryptedProxmoxSecretEnvEntries(
  input: EncryptedProxmoxLaunchSecretInput,
): Record<string, string> {
  if (!UUID_RE.test(input.instanceId)) {
    throw new Error("Encrypted Proxmox launch requires a valid instance UUID.");
  }
  if (!input.tenantId.trim() || input.tenantId.includes("\n") || input.tenantId.length > 128) {
    throw new Error("Encrypted Proxmox launch requires a valid single-line tenantId.");
  }
  if (!Buffer.isBuffer(input.workspaceDek) || input.workspaceDek.length !== 64) {
    throw new Error("Encrypted Proxmox workspace DEK must be exactly 64 bytes (512-bit).");
  }
  if (!input.controlPlanePublicKeyPem.includes("BEGIN PUBLIC KEY")) {
    throw new Error("Encrypted Proxmox launch requires a PEM control-plane public key.");
  }

  const entries: Record<string, string> = {
    HIVRA_WORKSPACE_DEK_B64: input.workspaceDek.toString("base64"),
    HIVRA_LOCKDOWN_CP_PUBKEY_B64: Buffer.from(input.controlPlanePublicKeyPem.trim(), "utf8").toString("base64"),
    HIVRA_LOCKDOWN_TENANT_ID_B64: Buffer.from(input.tenantId.trim(), "utf8").toString("base64"),
    HIVRA_LOCKDOWN_INSTANCE_ID_B64: Buffer.from(input.instanceId.toLowerCase(), "utf8").toString("base64"),
  };
  if (input.ownerAuthPublicKeyPem && input.ownerAuthPublicKeyPem.trim()) {
    if (!input.ownerAuthPublicKeyPem.includes("BEGIN PUBLIC KEY")) {
      throw new Error("Invalid PEM ownerAuthPublicKeyPem.");
    }
    entries.HIVRA_LOCKDOWN_OWNER_PUBKEY_B64 = Buffer.from(
      input.ownerAuthPublicKeyPem.trim(),
      "utf8",
    ).toString("base64");
  }
  return entries;
}

export interface ParsedProxmoxLockdownResult {
  encryptedWorkspace: true;
  luksUuid: string;
  guestPubkeySha256: string;
  lockdownReceipt: SignedLockdownReceipt;
}

/**
 * Parses and cryptographically verifies the lockdown receipt emitted by
 * `hivra-provision-on-host.sh` before the control plane marks the VM `ready`.
 */
export function verifyProxmoxProvisionLockdownResult(
  rawResult: Record<string, unknown>,
  guestPublicKeyPem: string,
  expected: {
    instanceId: string;
    expectedAccessdSha256?: string;
    requireSerialConsoleDisabled?: boolean;
  },
): { ok: true; parsed: ParsedProxmoxLockdownResult } | { ok: false; reason: string } {
  if (rawResult.encrypted_workspace !== true) {
    return { ok: false, reason: "Provisioner result did not confirm encrypted_workspace=true." };
  }
  const luksUuid = typeof rawResult.luks_uuid === "string" ? rawResult.luks_uuid.toLowerCase() : "";
  if (!UUID_RE.test(luksUuid)) {
    return { ok: false, reason: "Provisioner result missing valid LUKS2 UUID." };
  }
  const guestPubkeySha256 =
    typeof rawResult.guest_pubkey_sha256 === "string"
      ? rawResult.guest_pubkey_sha256.toLowerCase()
      : "";
  if (!SHA256_RE.test(guestPubkeySha256)) {
    return { ok: false, reason: "Provisioner result missing valid guestPubkeySha256." };
  }
  const receipt = rawResult.lockdown_receipt as SignedLockdownReceipt | undefined;
  if (!receipt || typeof receipt !== "object" || !receipt.payload) {
    return { ok: false, reason: "Provisioner result missing signed lockdown_receipt." };
  }
  if ((receipt.payload.luksUuid ?? "").toLowerCase() !== luksUuid) {
    return { ok: false, reason: "Lockdown receipt luksUuid does not match provisioner luks_uuid." };
  }

  const verification: LockdownReceiptVerificationResult = verifyLockdownReceipt(
    receipt,
    guestPublicKeyPem,
    {
      instanceId: expected.instanceId,
      guestPubkeySha256,
      expectedAccessdSha256: expected.expectedAccessdSha256,
      requireSerialConsoleDisabled: expected.requireSerialConsoleDisabled,
    },
  );
  if (!verification.valid) {
    return { ok: false, reason: verification.reason ?? "Lockdown receipt verification failed." };
  }

  return {
    ok: true,
    parsed: {
      encryptedWorkspace: true,
      luksUuid,
      guestPubkeySha256,
      lockdownReceipt: receipt,
    },
  };
}

/**
 * Returns true when a computer record is an encrypted, zero-standing-access
 * Proxmox VM whose QGA `guest-exec` bridge is permanently disabled.
 */
export function isLockedDownEncryptedProxmoxRow(row: Record<string, unknown>): boolean {
  const tier = typeof row.encryption_tier === "string" ? row.encryption_tier : null;
  if (
    tier === "standard-encrypted" ||
    tier === "confidential-sev-snp" ||
    tier === "confidential-tdx"
  ) {
    return true;
  }
  if (typeof row.lockdown_verified_at === "string" && row.lockdown_verified_at.trim().length > 0) {
    return true;
  }
  return row.zero_standing_access === true;
}

export type ProxmoxEncryptionPostureCheck =
  | { status: "locked" }
  | { status: "unencrypted" }
  | { status: "lookup_failed" };

/**
 * Fail-closed check shared across all Proxmox host-exec lanes (`cloud-computer-exec`
 * and `agent-links/exec`): checks both inline row metadata and the authoritative
 * `hivra_instance_encryption_keys` table so callers selecting only `hivra_agents`
 * columns can never bypass zero-standing-access lockdown.
 */
export async function checkProxmoxInstanceEncryptionPosture(
  instanceId: string,
  row: Record<string, unknown>,
  db: typeof supabaseAdmin = supabaseAdmin,
): Promise<ProxmoxEncryptionPostureCheck> {
  if (isLockedDownEncryptedProxmoxRow(row)) {
    return { status: "locked" };
  }
  if (!db || typeof db.from !== "function") {
    return { status: "unencrypted" };
  }
  const queryBuilder = db.from("hivra_instance_encryption_keys");
  if (!queryBuilder || typeof queryBuilder.select !== "function") {
    return { status: "unencrypted" };
  }
  try {
    const res = await queryBuilder
      .select("encryption_tier,lockdown_verified_at")
      .eq("instance_id", instanceId)
      .maybeSingle();
    if (res?.error) {
      return { status: "lookup_failed" };
    }
    if (res?.data && isLockedDownEncryptedProxmoxRow(res.data as Record<string, unknown>)) {
      return { status: "locked" };
    }
    return { status: "unencrypted" };
  } catch {
    return { status: "lookup_failed" };
  }
}

/** Computes the SHA-256 digest of the checked-in `provisioner/accessd/hivra-accessd.mjs`. */
export function readPinnedAccessdSha256(dashboardRoot: string = process.cwd()): string {
  const accessdPath = path.join(dashboardRoot, "provisioner", "accessd", "hivra-accessd.mjs");
  return createHash("sha256").update(readFileSync(accessdPath)).digest("hex");
}
