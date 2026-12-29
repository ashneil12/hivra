import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  verifyAuditChain,
  type AuditChainVerificationResult,
  type SignedAuditEntry,
} from "./audit-chain";
import { computeEd25519PublicKeySha256 } from "./break-glass";
import { EncryptedAccessError } from "./errors";
import {
  getEncryptedAccessDb,
  loadInstanceEncryptionKey,
  loadOwnedInstance,
  resolveInstanceTargetType,
  type EncryptedAccessDbClient,
} from "./access-grants-helpers";
import { AUDIT_ACTOR_CLASSES, type AuditActorClass } from "./types";

interface AuditChainDbRow {
  id: number;
  instance_id: string;
  user_id: string;
  seq: number;
  event_at: string;
  actor_class: AuditActorClass;
  grant_id: string | null;
  channel: string;
  summary_json: Record<string, unknown> | null;
  prev_hash: string;
  entry_hash: string;
  guest_sig: string;
}

interface HostAccessLogDbRow {
  hour: string;
  actor_class: "system" | "staff";
  actor_label: string;
  channel: string;
  programs: string[] | null;
  count: number;
  first_at: string;
  last_at: string;
}

export interface UnifiedAccessLogEvent {
  source: "guest_audit_chain" | "host_audit";
  eventAt: string;
  actorClass: AuditActorClass;
  channel: string;
  grantId: string | null;
  seq: number | null;
  summary: Record<string, unknown>;
  entryHash: string | null;
  prevHash: string | null;
  guestSig: string | null;
}

export interface UnifiedAccessLogResponse {
  instanceId: string;
  targetType: "computer" | "sandbox";
  encryptionTier: "legacy-unencrypted" | "standard-encrypted" | "confidential-sev-snp" | "confidential-tdx";
  guestPubkeySha256: string | null;
  staffAccessCount: number;
  breakGlassSessions: number;
  chainVerification: (AuditChainVerificationResult & { verified: boolean }) | null;
  truncated: boolean;
  chainTruncated: boolean;
  events: UnifiedAccessLogEvent[];
}

export interface AccessLogServiceDeps {
  db?: EncryptedAccessDbClient;
  guestPublicKeyPem?: string | null;
}

export function extractGuestPublicKeyPemFromReceipt(
  lockdownReceiptJson: Record<string, unknown> | null | undefined,
): string | null {
  if (!lockdownReceiptJson || typeof lockdownReceiptJson !== "object") return null;
  const direct = lockdownReceiptJson.guestPublicKeyPem;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const snake = lockdownReceiptJson.guest_public_key_pem;
  if (typeof snake === "string" && snake.trim()) {
    return snake.trim();
  }
  return null;
}

export function isValidAuditActorClass(value: unknown): value is AuditActorClass {
  return typeof value === "string" && (AUDIT_ACTOR_CLASSES as readonly string[]).includes(value);
}

export async function readUnifiedAccessLogForOwner(
  input: {
    userId: string;
    instanceId: string;
    expectedTargetType?: "computer" | "sandbox";
    verify?: boolean;
    limit?: number;
    actorClass?: AuditActorClass | null;
  },
  deps: AccessLogServiceDeps = {},
): Promise<UnifiedAccessLogResponse> {
  const db = getEncryptedAccessDb(deps);

  const instance = await loadOwnedInstance(db, input.userId, input.instanceId, input.expectedTargetType);
  const targetType = resolveInstanceTargetType(instance);
  const encryption = await loadInstanceEncryptionKey(db, input.userId, instance.id);
  const limit = Math.min(Math.max(input.limit ?? 200, 1), 1000);
  const MAX_CHAIN_ROWS = 1000;

  const [chainRes, hostRes, grantRes] = await Promise.all([
    db
      .from("hivra_access_audit_chain")
      .select("id, instance_id, user_id, seq, event_at, actor_class, grant_id, channel, summary_json, prev_hash, entry_hash, guest_sig")
      .eq("instance_id", instance.id)
      .eq("user_id", input.userId)
      .order("seq", { ascending: true })
      .limit(MAX_CHAIN_ROWS + 1),
    db
      .from("hivra_computer_access_log")
      .select("hour, actor_class, actor_label, channel, programs, count, first_at, last_at")
      .eq("agent_id", instance.id)
      .eq("user_id", input.userId)
      .order("hour", { ascending: false })
      .limit(500),
    db
      .from("hivra_break_glass_grants")
      .select("id, grantee_type, status, first_used_at")
      .eq("instance_id", instance.id)
      .eq("user_id", input.userId)
      .limit(500),
  ]);

  if (chainRes.error || hostRes.error || grantRes.error) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not read instance access log. Retry shortly.",
      retryable: true,
    });
  }

  const rawChainRows = (Array.isArray(chainRes.data) ? chainRes.data : []) as AuditChainDbRow[];
  const chainTruncated = rawChainRows.length > MAX_CHAIN_ROWS;
  const chainRows = chainTruncated ? rawChainRows.slice(0, MAX_CHAIN_ROWS) : rawChainRows;
  const hostRows = (Array.isArray(hostRes.data) ? hostRes.data : []) as HostAccessLogDbRow[];
  const grantRows = (Array.isArray(grantRes.data) ? grantRes.data : []) as Array<{
    id: string;
    grantee_type: string;
    status: string;
    first_used_at: string | null;
  }>;

  const signedEntries: SignedAuditEntry[] = chainRows.map((row) => ({
    instanceId: String(row.instance_id),
    seq: Number(row.seq),
    eventAt: String(row.event_at),
    actorClass: row.actor_class,
    grantId: row.grant_id ? String(row.grant_id) : null,
    channel: String(row.channel),
    summary: row.summary_json && typeof row.summary_json === "object" ? row.summary_json : {},
    prevHash: String(row.prev_hash),
    entryHash: String(row.entry_hash),
    guestSig: String(row.guest_sig),
  }));

  let chainVerification: (AuditChainVerificationResult & { verified: boolean }) | null = null;
  if (input.verify) {
    const guestPubKeyPem =
      deps.guestPublicKeyPem ??
      extractGuestPublicKeyPemFromReceipt(encryption?.lockdown_receipt_json);

    if (signedEntries.length === 0) {
      chainVerification = {
        verified: true,
        valid: true,
        entryCount: 0,
        latestSeq: 0,
        latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
        brokenAtSeq: null,
        reason: null,
      };
    } else if (!guestPubKeyPem) {
      chainVerification = {
        verified: true,
        valid: false,
        entryCount: signedEntries.length,
        latestSeq: 0,
        latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
        brokenAtSeq: signedEntries[0]?.seq ?? 1,
        reason: "Missing pinned guest Ed25519 public key to verify audit chain signatures.",
      };
    } else {
      let keyMatchesPin = true;
      let keyMismatchReason: string | null = null;
      if (encryption?.guest_pubkey_sha256) {
        try {
          const actualSha = computeEd25519PublicKeySha256(guestPubKeyPem);
          if (actualSha !== encryption.guest_pubkey_sha256.toLowerCase()) {
            keyMatchesPin = false;
            keyMismatchReason = "Guest public key does not match pinned guest_pubkey_sha256 fingerprint.";
          }
        } catch {
          keyMatchesPin = false;
          keyMismatchReason = "Invalid guest Ed25519 public key.";
        }
      }

      if (!keyMatchesPin) {
        chainVerification = {
          verified: true,
          valid: false,
          entryCount: signedEntries.length,
          latestSeq: 0,
          latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
          brokenAtSeq: signedEntries[0]?.seq ?? 1,
          reason: keyMismatchReason,
        };
      } else {
        const result = verifyAuditChain(signedEntries, guestPubKeyPem, {
          expectedInstanceId: instance.id,
        });
        chainVerification = {
          verified: true,
          ...result,
        };
      }
    }
  }

  const supportGrantIds = new Set(
    grantRows.filter((g) => g.grantee_type === "hivra_support").map((g) => g.id),
  );
  const hostStaffCount = hostRows
    .filter((r) => r.actor_class === "staff")
    .reduce((sum, r) => sum + (Number.isFinite(Number(r.count)) ? Number(r.count) : 0), 0);
  const guestSupportCount = signedEntries.filter(
    (e) => e.actorClass === "break_glass" && e.grantId !== null && supportGrantIds.has(e.grantId),
  ).length;
  const staffAccessCount = hostStaffCount + guestSupportCount;

  const activeOrUsedBreakGlassGrantIds = new Set<string>();
  for (const g of grantRows) {
    if (g.first_used_at || g.status === "active") {
      activeOrUsedBreakGlassGrantIds.add(g.id);
    }
  }
  for (const e of signedEntries) {
    if (e.actorClass === "break_glass" && e.grantId) {
      activeOrUsedBreakGlassGrantIds.add(e.grantId);
    }
  }

  const mergedEvents: UnifiedAccessLogEvent[] = [
    ...signedEntries.map((entry) => ({
      source: "guest_audit_chain" as const,
      eventAt: entry.eventAt,
      actorClass: entry.actorClass,
      channel: entry.channel,
      grantId: entry.grantId,
      seq: entry.seq,
      summary: entry.summary,
      entryHash: entry.entryHash,
      prevHash: entry.prevHash,
      guestSig: entry.guestSig,
    })),
    ...hostRows.map((row) => ({
      source: "host_audit" as const,
      eventAt: String(row.last_at || row.hour),
      actorClass: "host_audit" as const,
      channel: String(row.channel),
      grantId: null,
      seq: null,
      summary: {
        hour: row.hour,
        hostActorClass: row.actor_class,
        actorLabel: row.actor_label,
        count: row.count,
        programs: Array.isArray(row.programs) ? row.programs : [],
        firstAt: row.first_at,
        lastAt: row.last_at,
      },
      entryHash: null,
      prevHash: null,
      guestSig: null,
    })),
  ];

  const filteredEvents = input.actorClass
    ? mergedEvents.filter((event) => event.actorClass === input.actorClass)
    : mergedEvents;

  filteredEvents.sort((a, b) => Date.parse(b.eventAt) - Date.parse(a.eventAt));

  return {
    instanceId: instance.id,
    targetType,
    encryptionTier: encryption ? encryption.encryption_tier : "legacy-unencrypted",
    guestPubkeySha256: encryption?.guest_pubkey_sha256 ?? null,
    staffAccessCount,
    breakGlassSessions: activeOrUsedBreakGlassGrantIds.size,
    chainVerification,
    truncated: chainTruncated || filteredEvents.length > limit,
    chainTruncated,
    events: filteredEvents.slice(0, limit),
  };
}
