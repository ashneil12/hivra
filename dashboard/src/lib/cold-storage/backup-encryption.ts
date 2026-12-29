/**
 * Optional `age` encryption at rest for whole-VM backups sent to the cold
 * Storage Box (daily vzdump backups, cold archives, Hivra parked archives).
 *
 * Off by default: with the switch off every command and script is byte-for-byte
 * what it was before this module existed.
 *
 * Env (all read from the dashboard process env, never from a host):
 *   HERMES_BACKUP_ENCRYPTION      "on" enables encryption of NEW backups.
 *   HERMES_BACKUP_AGE_RECIPIENT   age1... PUBLIC key. All backing up needs.
 *   HERMES_BACKUP_AGE_IDENTITY    AGE-SECRET-KEY-1... secret. Used ONLY when a
 *                                 restore must decrypt an encrypted archive.
 *
 * The recipient is public and may appear in argv. The identity must never
 * appear in argv, in an env assignment on a command line, or in a log: it is
 * delivered inside the script that goes over SSH stdin, in a quoted heredoc
 * that writes a 0600 mktemp file, removed by an EXIT trap.
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { OpenBaoClient } from "@/lib/infrastructure/openbao-client";

type EnvLike = Record<string, string | undefined>;

/** Deterministic per-tenant OpenBao Transit KEK name (`kek_<32-hex>`). */
export function tenantColdBackupKekName(tenantId: string): string {
  const trimmed = tenantId.trim();
  if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed)) {
    throw new Error("Invalid tenantId for per-tenant cold-storage KEK derivation.");
  }
  const digest = createHash("sha256")
    .update(`hivra-tenant-kek-v1\0${trimmed}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `kek_${digest}`;
}

/** age X25519 public recipient: "age1" + 58 bech32 chars. */
export const AGE_RECIPIENT_RE = /^age1[0-9a-z]{58}$/;
/** age X25519 secret identity: "AGE-SECRET-KEY-1" + 58 upper-case bech32 chars. */
export const AGE_IDENTITY_RE = /^AGE-SECRET-KEY-1[0-9A-Z]{58}$/;

export type BackupEncryption =
  | { enabled: false }
  | { enabled: true; ok: true; recipient: string }
  | { enabled: true; ok: false; error: string };

const ON_VALUES = new Set(["on", "1", "true", "yes"]);
const OFF_VALUES = new Set(["", "off", "0", "false", "no"]);

/**
 * Resolve the encryption switch. An unrecognised switch value is treated as
 * "enabled but misconfigured" so a typo can never silently upload plaintext.
 */
export function resolveBackupEncryption(env: EnvLike = process.env): BackupEncryption {
  const raw = (env.HERMES_BACKUP_ENCRYPTION ?? "").trim().toLowerCase();
  if (OFF_VALUES.has(raw)) return { enabled: false };
  if (!ON_VALUES.has(raw)) {
    return {
      enabled: true,
      ok: false,
      error:
        "HERMES_BACKUP_ENCRYPTION has an unrecognised value; set it to \"on\" or leave it unset. " +
        "Refusing to run backups until the switch is unambiguous.",
    };
  }
  const recipient = (env.HERMES_BACKUP_AGE_RECIPIENT ?? "").trim();
  if (!AGE_RECIPIENT_RE.test(recipient)) {
    return {
      enabled: true,
      ok: false,
      error:
        "HERMES_BACKUP_ENCRYPTION is on but HERMES_BACKUP_AGE_RECIPIENT is missing or is not a valid " +
        "age public key (age1...). Refusing to run backups; plaintext would otherwise be uploaded.",
    };
  }
  return { enabled: true, ok: true, recipient };
}

/**
 * Env assignments to prefix a backup script invocation with ("" when off).
 * Only the public recipient is ever put on a command line.
 */
export function backupEncryptionEnvPrefix(encryption: BackupEncryption): string {
  if (!encryption.enabled || !encryption.ok) return "";
  return `HERMES_BACKUP_ENCRYPTION=on HERMES_BACKUP_AGE_RECIPIENT=${encryption.recipient} `;
}

export type AgeIdentity =
  | { present: true; identity: string }
  | { present: false; error: string };

/** The decryption identity from env, validated strictly (it is placed in a heredoc). */
export function resolveAgeIdentity(env: EnvLike = process.env): AgeIdentity {
  const identity = (env.HERMES_BACKUP_AGE_IDENTITY ?? "").trim();
  if (!identity) {
    return {
      present: false,
      error:
        "This archive is age-encrypted but HERMES_BACKUP_AGE_IDENTITY is not configured, so it cannot be " +
        "decrypted. Nothing was restored and nothing was deleted.",
    };
  }
  if (!AGE_IDENTITY_RE.test(identity)) {
    return {
      present: false,
      error:
        "HERMES_BACKUP_AGE_IDENTITY is not a valid age secret key (AGE-SECRET-KEY-1...). " +
        "Nothing was restored and nothing was deleted.",
    };
  }
  return { present: true, identity };
}

/** True for a Storage Box path of an age-encrypted archive. */
export function isAgeEncryptedPath(path: string): boolean {
  return path.endsWith(".age");
}

/** True for a Storage Box path encrypted with a per-tenant envelope key. */
export function isTenantEnvelopeEncryptedPath(path: string): boolean {
  return path.endsWith(".enc");
}

export type ColdStorageKekProvider =
  | "hivra-openbao"
  | "aws-kms"
  | "gcp-kms"
  | "customer-vault";

export type TenantColdBackupPolicy =
  | {
      mode: "tenant-envelope";
      kekProvider: ColdStorageKekProvider;
      kekRef: string;
      archiveSuffix: ".enc";
    }
  | { mode: "legacy-age"; recipient: string; archiveSuffix: ".age" }
  | { mode: "plaintext-legacy"; archiveSuffix: "" };

/**
 * Resolves the cold-storage encryption policy for an archive operation.
 *
 * For encrypted instances (`encryptedInstance: true`, default on all new
 * computers & sandboxes), per-tenant envelope encryption is ALWAYS mandatory
 * and never downgrades to plaintext or a shared operator `age` key.
 */
export function resolveTenantColdBackupPolicy(params: {
  tenantId: string;
  encryptedInstance: boolean;
  kekProvider?: ColdStorageKekProvider;
  kekRef?: string;
  env?: EnvLike;
}): { ok: true; policy: TenantColdBackupPolicy } | { ok: false; error: string } {
  if (params.encryptedInstance) {
    const provider: ColdStorageKekProvider = params.kekProvider ?? "hivra-openbao";
    const kekRef = (params.kekRef ?? "").trim() || tenantColdBackupKekName(params.tenantId);
    if (!kekRef || kekRef.length > 256 || /\s/.test(kekRef)) {
      return {
        ok: false,
        error: "Encrypted cold backup requires a valid per-tenant KEK reference; refusing plaintext archive.",
      };
    }
    return {
      ok: true,
      policy: {
        mode: "tenant-envelope",
        kekProvider: provider,
        kekRef,
        archiveSuffix: ".enc",
      },
    };
  }

  const legacy = resolveBackupEncryption(params.env ?? process.env);
  if (!legacy.enabled) {
    return { ok: true, policy: { mode: "plaintext-legacy", archiveSuffix: "" } };
  }
  if (!legacy.ok) {
    return { ok: false, error: legacy.error };
  }
  return {
    ok: true,
    policy: { mode: "legacy-age", recipient: legacy.recipient, archiveSuffix: ".age" },
  };
}

export interface TenantEnvelopeBackupMetadata {
  encryption: "tenant-envelope";
  kekProvider: ColdStorageKekProvider;
  kekRef: string;
  wrappedDek: string;
  plainSha256: string;
  archiveSha256: string;
}

const TENANT_ENVELOPE_MAGIC = Buffer.from("HVCE1", "ascii"); // Hivra Cold Envelope v1 (5 bytes)
const TENANT_ENVELOPE_IV_BYTES = 12;
const TENANT_ENVELOPE_TAG_BYTES = 16;

function buildColdEnvelopeAad(params: {
  instanceId: string;
  tenantId: string;
  archivePath: string;
}): Buffer {
  for (const [label, value] of [
    ["instanceId", params.instanceId],
    ["tenantId", params.tenantId],
    ["archivePath", params.archivePath],
  ] as const) {
    if (!value || value.includes("\0") || value.length > 512) {
      throw new Error(`Invalid cold-archive AAD field: ${label}`);
    }
  }
  return Buffer.from(
    `hivra-cold-envelope-v1\0${params.instanceId}\0${params.tenantId}\0${params.archivePath}`,
    "utf8",
  );
}

/**
 * Encrypts a cold-storage archive payload with a fresh 512-bit DEK wrapped by
 * the tenant's OpenBao Transit KEK (never a shared operator key), deriving a
 * scoped 256-bit AES-256-GCM key via HKDF-SHA256 bound to (instanceId, tenantId, archivePath).
 */
export async function encryptColdArchiveWithTenantKek(params: {
  plaintext: Buffer;
  instanceId: string;
  tenantId: string;
  archivePath: string;
  vaultToken: string;
  transitMount?: string;
  openbao: Pick<OpenBaoClient, "ensureTransitKey" | "wrapDek">;
}): Promise<{ ciphertext: Buffer; metadata: TenantEnvelopeBackupMetadata }> {
  const transitMount = params.transitMount ?? "transit";
  const kekRef = tenantColdBackupKekName(params.tenantId);
  await params.openbao.ensureTransitKey(transitMount, kekRef, params.vaultToken);
  const plainSha256 = createHash("sha256").update(params.plaintext).digest("hex");
  const dek = randomBytes(64);
  const iv = randomBytes(TENANT_ENVELOPE_IV_BYTES);
  const aad = buildColdEnvelopeAad({
    instanceId: params.instanceId,
    tenantId: params.tenantId,
    archivePath: params.archivePath,
  });

  let wrappedDek: string;
  let encryptedBody: Buffer;
  let authTag: Buffer;
  let aesKey: Buffer | null = null;
  try {
    const wrapped = await params.openbao.wrapDek(transitMount, kekRef, dek, params.vaultToken);
    wrappedDek = wrapped.ciphertext;
    aesKey = Buffer.from(hkdfSync("sha256", dek, iv, aad, 32));
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(aad);
    encryptedBody = Buffer.concat([cipher.update(params.plaintext), cipher.final()]);
    authTag = cipher.getAuthTag();
  } finally {
    dek.fill(0);
    aesKey?.fill(0);
  }

  const ciphertext = Buffer.concat([TENANT_ENVELOPE_MAGIC, iv, authTag, encryptedBody]);
  const archiveSha256 = createHash("sha256").update(ciphertext).digest("hex");
  return {
    ciphertext,
    metadata: {
      encryption: "tenant-envelope",
      kekProvider: "hivra-openbao",
      kekRef,
      wrappedDek,
      plainSha256,
      archiveSha256,
    },
  };
}

/**
 * Decrypts and integrity-verifies a per-tenant envelope-encrypted cold archive.
 * Verifies ciphertext SHA-256, AAD binding (instanceId + tenantId + archivePath),
 * GCM tag, and decrypted plainSha256 before returning bytes.
 */
export async function decryptColdArchiveWithTenantKek(params: {
  ciphertext: Buffer;
  instanceId: string;
  tenantId: string;
  archivePath: string;
  metadata: TenantEnvelopeBackupMetadata;
  vaultToken: string;
  transitMount?: string;
  openbao: Pick<OpenBaoClient, "unwrapDek">;
}): Promise<Buffer> {
  const actualArchiveSha = createHash("sha256").update(params.ciphertext).digest("hex");
  if (actualArchiveSha !== params.metadata.archiveSha256.toLowerCase()) {
    throw new Error("Encrypted cold archive SHA-256 mismatch; refusing to decrypt.");
  }
  const minLen =
    TENANT_ENVELOPE_MAGIC.length + TENANT_ENVELOPE_IV_BYTES + TENANT_ENVELOPE_TAG_BYTES;
  if (
    params.ciphertext.length < minLen ||
    !params.ciphertext.subarray(0, TENANT_ENVELOPE_MAGIC.length).equals(TENANT_ENVELOPE_MAGIC)
  ) {
    throw new Error("Invalid per-tenant cold archive envelope header.");
  }

  const ivStart = TENANT_ENVELOPE_MAGIC.length;
  const tagStart = ivStart + TENANT_ENVELOPE_IV_BYTES;
  const bodyStart = tagStart + TENANT_ENVELOPE_TAG_BYTES;
  const iv = params.ciphertext.subarray(ivStart, tagStart);
  const authTag = params.ciphertext.subarray(tagStart, bodyStart);
  const body = params.ciphertext.subarray(bodyStart);

  if (params.metadata.kekProvider !== "hivra-openbao") {
    throw new Error(
      `Unsupported cold-archive KEK provider for OpenBao decrypt: ${params.metadata.kekProvider}`,
    );
  }
  const expectedKekRef = tenantColdBackupKekName(params.tenantId);
  if (params.metadata.kekRef !== expectedKekRef) {
    throw new Error("Tenant KEK reference mismatch on cold archive decrypt.");
  }

  const transitMount = params.transitMount ?? "transit";
  const aad = buildColdEnvelopeAad({
    instanceId: params.instanceId,
    tenantId: params.tenantId,
    archivePath: params.archivePath,
  });
  const dek = await params.openbao.unwrapDek(
    transitMount,
    params.metadata.kekRef,
    params.metadata.wrappedDek,
    params.vaultToken,
  );
  let plaintext: Buffer;
  let aesKey: Buffer | null = null;
  try {
    if (dek.length !== 64) {
      throw new Error("Unwrapped cold-archive DEK has invalid length.");
    }
    aesKey = Buffer.from(hkdfSync("sha256", dek, iv, aad, 32));
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
  } finally {
    dek.fill(0);
    aesKey?.fill(0);
  }

  const actualPlainSha = createHash("sha256").update(plaintext).digest("hex");
  if (actualPlainSha !== params.metadata.plainSha256.toLowerCase()) {
    throw new Error("Decrypted cold archive plainSha256 mismatch.");
  }
  return plaintext;
}

const IDENTITY_HEREDOC_MARKER = "HERMES_BACKUP_AGE_IDENTITY_EOF";

/**
 * Shell that writes the identity to a fresh 0600 mktemp file and exports its
 * PATH as HERMES_BACKUP_AGE_IDENTITY_FILE, removing the file on exit. It must
 * be part of the script sent over SSH stdin (the identity is inside the quoted
 * heredoc, so it is never in argv or in a shell variable that could be
 * exported or echoed), and the command that needs the file must run as a child
 * of that shell so the EXIT trap outlives it.
 *
 * `removeOnExit: false` is for a detached job that outlives this shell: the
 * job then owns removal of the file.
 */
export function buildAgeIdentityPrelude(identity: string, opts: { removeOnExit?: boolean } = {}): string {
  if (!AGE_IDENTITY_RE.test(identity)) {
    throw new Error("buildAgeIdentityPrelude: not a valid age secret key");
  }
  const removeOnExit = opts.removeOnExit !== false;
  return [
    `__age_id_file="$(mktemp "\${HERMES_AGE_ID_DIR:-/run}/hermes-age-identity.XXXXXXXX")" || { echo "[age] cannot create identity file" >&2; exit 1; }`,
    ...(removeOnExit ? [`trap 'rm -f -- "$__age_id_file"' EXIT`] : []),
    `chmod 0600 "$__age_id_file" || { rm -f -- "$__age_id_file"; echo "[age] cannot protect identity file" >&2; exit 1; }`,
    `cat > "$__age_id_file" <<'${IDENTITY_HEREDOC_MARKER}'`,
    identity,
    IDENTITY_HEREDOC_MARKER,
    `export HERMES_BACKUP_AGE_IDENTITY_FILE="$__age_id_file"`,
  ].join("\n");
}
