import { supabaseAdmin } from "@/lib/supabase";
import { EncryptedAccessError } from "./errors";
import {
  BREAK_GLASS_DEFAULT_TTL_SECONDS,
  BREAK_GLASS_GRANTEE_TYPES,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  BREAK_GLASS_SCOPES,
  isBreakGlassScope,
  type BreakGlassAuthMode,
  type BreakGlassGrantStatus,
  type BreakGlassGranteeType,
  type BreakGlassScope,
} from "./types";

export interface EncryptedDbQueryResult {
  data: unknown;
  error: unknown;
}

export interface EncryptedDbFilterBuilder extends PromiseLike<EncryptedDbQueryResult> {
  select(columns?: string): EncryptedDbFilterBuilder;
  eq(column: string, value: unknown): EncryptedDbFilterBuilder;
  neq(column: string, value: unknown): EncryptedDbFilterBuilder;
  in(column: string, values: readonly unknown[]): EncryptedDbFilterBuilder;
  gt(column: string, value: unknown): EncryptedDbFilterBuilder;
  order(column: string, options?: { ascending?: boolean }): EncryptedDbFilterBuilder;
  limit(count: number): EncryptedDbFilterBuilder;
  single(): PromiseLike<EncryptedDbQueryResult>;
  maybeSingle(): PromiseLike<EncryptedDbQueryResult>;
}

export interface EncryptedDbTableBuilder {
  select(columns?: string): EncryptedDbFilterBuilder;
  insert(values: Record<string, unknown>): EncryptedDbFilterBuilder;
  update(values: Record<string, unknown>): EncryptedDbFilterBuilder;
}

export interface EncryptedAccessDbClient {
  from(table: string): EncryptedDbTableBuilder;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface OwnedInstanceRow {
  id: string;
  user_id: string;
  name: string | null;
  status: string | null;
  computer_substrate: string | null;
  gvisor_sandbox_id: string | null;
  vmid: number | null;
  proxmox_host: string | null;
  created_at: string | null;
}

export interface InstanceEncryptionKeyRow {
  instance_id: string;
  user_id: string;
  encryption_tier: "standard-encrypted" | "confidential-sev-snp" | "confidential-tdx";
  storage_mode: "persistent" | "ephemeral-shred";
  kek_provider: "hivra-openbao" | "aws-kms" | "gcp-kms" | "customer-vault" | "ephemeral-none";
  kek_ref: string | null;
  luks_uuid: string | null;
  guest_pubkey_sha256: string;
  owner_auth_pubkey: string | null;
  lockdown_receipt_json: Record<string, unknown> | null;
  lockdown_verified_at: string | null;
  attestation_quote_json: Record<string, unknown> | null;
  shredded_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BreakGlassGrantRow {
  id: string;
  jti: string;
  instance_id: string;
  user_id: string;
  grantee_type: BreakGlassGranteeType;
  grantee_label: string;
  grantee_actor_id: string | null;
  scopes: string[];
  reason: string;
  auth_mode: BreakGlassAuthMode;
  status: BreakGlassGrantStatus;
  requested_ttl_seconds: number;
  max_concurrent_sessions: number;
  require_session_recording: boolean;
  approval_expires_at: string | null;
  expires_at: string;
  first_used_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  created_at: string;
}

export interface PublicBreakGlassGrantSummary {
  grantId: string;
  jti: string;
  instanceId: string;
  targetType: "computer" | "sandbox";
  status: BreakGlassGrantStatus;
  grantee: {
    type: BreakGlassGranteeType;
    label: string;
    actorId: string | null;
  };
  scopes: BreakGlassScope[];
  reason: string;
  requestedTtlSeconds: number;
  maxConcurrentSessions: number;
  requireSessionRecording: boolean;
  authMode: BreakGlassAuthMode;
  createdAt: string;
  expiresAt: string;
  approvalExpiresAt: string | null;
  firstUsedAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
}

export interface ValidatedGrantCreatePayload {
  mode: "mint" | "pending_approval";
  scopes: BreakGlassScope[];
  ttlSeconds: number;
  granteeType: BreakGlassGranteeType;
  granteeLabel: string;
  granteeActorId: string;
  reason: string;
  maxConcurrentSessions: number;
  requireSessionRecording: boolean;
  ownerChallenge: string | null;
  ownerSignatureBase64Url: string | null;
  ownerTokenGrantId: string | null;
  ownerTokenJti: string | null;
  ownerTokenIssuedAt: number | null;
  ownerTokenSignatureBase64Url: string | null;
}

export function isSandboxInstanceRow(
  row: Pick<OwnedInstanceRow, "computer_substrate" | "gvisor_sandbox_id">,
): boolean {
  return row.computer_substrate === "gvisor" || Boolean(row.gvisor_sandbox_id);
}

export function resolveInstanceTargetType(
  row: Pick<OwnedInstanceRow, "computer_substrate" | "gvisor_sandbox_id">,
): "computer" | "sandbox" {
  return isSandboxInstanceRow(row) ? "sandbox" : "computer";
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return raw.slice(0, end);
}

export function buildUpgradePath(instanceId: string): string {
  return `/dashboard/agent/${instanceId}?tab=security&upgrade=encrypted`;
}

export function buildApprovalUrl(hubOrigin: string, instanceId: string, grantId: string): string {
  return `${stripTrailingSlashes(hubOrigin)}/dashboard/agent/${instanceId}?tab=security&approveGrant=${grantId}`;
}

export function buildRevokeUrl(hubOrigin: string, grantId: string): string {
  return `${stripTrailingSlashes(hubOrigin)}/api/v1/access-grants/${grantId}`;
}

export function getEncryptedAccessDb(deps: { db?: EncryptedAccessDbClient }): EncryptedAccessDbClient {
  const client = (deps.db ?? (supabaseAdmin as unknown as EncryptedAccessDbClient | null));
  if (!client) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Database backend is temporarily unavailable. Retry shortly.",
      retryable: true,
    });
  }
  return client;
}

export function assertValidUuid(value: string, label: string): string {
  const trimmed = String(value ?? "").trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: `Invalid ${label} format.`,
    });
  }
  return trimmed;
}

export async function loadOwnedInstance(
  db: EncryptedAccessDbClient,
  userId: string,
  instanceId: string,
  expectedTargetType?: "computer" | "sandbox",
): Promise<OwnedInstanceRow> {
  const cleanId = assertValidUuid(instanceId, "instance ID");
  const { data, error } = await db
    .from("hivra_agents")
    .select("id, user_id, name, status, computer_substrate, gvisor_sandbox_id, vmid, proxmox_host, created_at")
    .eq("id", cleanId)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .maybeSingle();

  if (error) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not load instance metadata. Retry shortly.",
      retryable: true,
    });
  }
  if (!data) {
    throw new EncryptedAccessError({
      status: 404,
      code: "not_found",
      message: "Instance not found.",
    });
  }
  const row = data as OwnedInstanceRow;
  if (expectedTargetType && resolveInstanceTargetType(row) !== expectedTargetType) {
    throw new EncryptedAccessError({
      status: 404,
      code: "not_found",
      message: expectedTargetType === "sandbox" ? "Sandbox not found." : "Computer not found.",
    });
  }
  return row;
}

export async function loadInstanceEncryptionKey(
  db: EncryptedAccessDbClient,
  userId: string,
  instanceId: string,
): Promise<InstanceEncryptionKeyRow | null> {
  const { data, error } = await db
    .from("hivra_instance_encryption_keys")
    .select(
      "instance_id, user_id, encryption_tier, storage_mode, kek_provider, kek_ref, luks_uuid, guest_pubkey_sha256, owner_auth_pubkey, lockdown_receipt_json, lockdown_verified_at, attestation_quote_json, shredded_at, created_at, updated_at",
    )
    .eq("instance_id", instanceId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not load instance encryption state. Retry shortly.",
      retryable: true,
    });
  }
  return (data as InstanceEncryptionKeyRow | null) ?? null;
}

export function computeEffectiveGrantStatus(row: BreakGlassGrantRow, nowMs: number): BreakGlassGrantStatus {
  if (row.status === "revoked" || row.status === "expired") {
    return row.status;
  }
  if (row.status === "pending_approval") {
    const approvalExp = row.approval_expires_at ? Date.parse(row.approval_expires_at) : NaN;
    if (Number.isFinite(approvalExp) && approvalExp <= nowMs) {
      return "expired";
    }
    return "pending_approval";
  }
  const exp = Date.parse(row.expires_at);
  if (Number.isFinite(exp) && exp <= nowMs) {
    return "expired";
  }
  return "active";
}

export function serializeGrantRow(
  row: BreakGlassGrantRow,
  targetType: "computer" | "sandbox",
  nowMs: number,
): PublicBreakGlassGrantSummary {
  const scopes = (Array.isArray(row.scopes) ? row.scopes : []).filter((s): s is BreakGlassScope =>
    isBreakGlassScope(s),
  );
  return {
    grantId: row.id,
    jti: row.jti,
    instanceId: row.instance_id,
    targetType,
    status: computeEffectiveGrantStatus(row, nowMs),
    grantee: {
      type: row.grantee_type,
      label: row.grantee_label,
      actorId: row.grantee_actor_id ?? null,
    },
    scopes,
    reason: row.reason,
    requestedTtlSeconds: row.requested_ttl_seconds,
    maxConcurrentSessions: row.max_concurrent_sessions,
    requireSessionRecording: row.require_session_recording,
    authMode: row.auth_mode,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvalExpiresAt: row.approval_expires_at ?? null,
    firstUsedAt: row.first_used_at ?? null,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
    revokedBy: row.revoked_by ?? null,
  };
}

export function validateCreateBreakGlassGrantBody(raw: unknown): ValidatedGrantCreatePayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "Request body must be a JSON object.",
    });
  }
  const obj = raw as Record<string, unknown>;

  const modeRaw = obj.mode ?? (obj.requestOnly === true ? "pending_approval" : "mint");
  if (modeRaw !== "mint" && modeRaw !== "pending_approval") {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "mode must be 'mint' or 'pending_approval'.",
    });
  }

  // Validate scopes first with deterministic `invalid_scope` (400).
  const rawScopes = obj.scopes;
  if (!Array.isArray(rawScopes) || rawScopes.length === 0 || rawScopes.length > BREAK_GLASS_SCOPES.length) {
    throw new EncryptedAccessError({
      status: 400,
      code: "invalid_scope",
      message: `scopes must contain 1 to ${BREAK_GLASS_SCOPES.length} allowed values: ${BREAK_GLASS_SCOPES.join(", ")}.`,
      details: { allowedScopes: [...BREAK_GLASS_SCOPES] },
    });
  }
  const scopes: BreakGlassScope[] = [];
  for (const rawScope of rawScopes) {
    if (!isBreakGlassScope(rawScope)) {
      throw new EncryptedAccessError({
        status: 400,
        code: "invalid_scope",
        message: `Invalid scope '${String(rawScope)}'. Allowed scopes: ${BREAK_GLASS_SCOPES.join(", ")}.`,
        details: { invalidScope: String(rawScope), allowedScopes: [...BREAK_GLASS_SCOPES] },
      });
    }
    if (!scopes.includes(rawScope)) {
      scopes.push(rawScope);
    }
  }

  // Validate TTL bounds (300s..14400s) with deterministic `invalid_ttl` (400).
  const rawTtl = obj.ttlSeconds ?? BREAK_GLASS_DEFAULT_TTL_SECONDS;
  if (
    typeof rawTtl !== "number" ||
    !Number.isInteger(rawTtl) ||
    rawTtl < BREAK_GLASS_MIN_TTL_SECONDS ||
    rawTtl > BREAK_GLASS_MAX_TTL_SECONDS
  ) {
    throw new EncryptedAccessError({
      status: 400,
      code: "invalid_ttl",
      message: `ttlSeconds must be an integer between ${BREAK_GLASS_MIN_TTL_SECONDS} (5 minutes) and ${BREAK_GLASS_MAX_TTL_SECONDS} (4 hours).`,
      details: {
        minTtlSeconds: BREAK_GLASS_MIN_TTL_SECONDS,
        maxTtlSeconds: BREAK_GLASS_MAX_TTL_SECONDS,
      },
    });
  }

  const granteeObj =
    obj.grantee && typeof obj.grantee === "object" && !Array.isArray(obj.grantee)
      ? (obj.grantee as Record<string, unknown>)
      : null;
  const granteeTypeRaw = obj.granteeType ?? granteeObj?.type ?? "hivra_support";
  if (
    typeof granteeTypeRaw !== "string" ||
    !(BREAK_GLASS_GRANTEE_TYPES as readonly string[]).includes(granteeTypeRaw)
  ) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: `granteeType must be one of: ${BREAK_GLASS_GRANTEE_TYPES.join(", ")}.`,
    });
  }

  const granteeLabelRaw = obj.granteeLabel ?? granteeObj?.label;
  if (typeof granteeLabelRaw !== "string" || !granteeLabelRaw.trim() || granteeLabelRaw.trim().length > 120) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "granteeLabel is required and must be 1 to 120 characters.",
    });
  }

  const granteeActorIdRaw = obj.granteeActorId ?? granteeObj?.actorId;
  let granteeActorId = granteeTypeRaw;
  if (granteeActorIdRaw !== undefined && granteeActorIdRaw !== null) {
    if (
      typeof granteeActorIdRaw !== "string" ||
      !granteeActorIdRaw.trim() ||
      granteeActorIdRaw.trim().length > 120
    ) {
      throw new EncryptedAccessError({
        status: 400,
        code: "validation_error",
        message: "granteeActorId must be 1 to 120 characters when provided.",
      });
    }
    granteeActorId = granteeActorIdRaw.trim();
  }

  const reasonRaw = obj.reason;
  if (typeof reasonRaw !== "string" || !reasonRaw.trim() || reasonRaw.trim().length > 500) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "reason is required and must be 1 to 500 characters.",
    });
  }

  const maxSessionsRaw = obj.maxConcurrentSessions ?? 1;
  if (
    typeof maxSessionsRaw !== "number" ||
    !Number.isInteger(maxSessionsRaw) ||
    maxSessionsRaw < 1 ||
    maxSessionsRaw > 4
  ) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "maxConcurrentSessions must be an integer between 1 and 4.",
    });
  }

  const requireRecordingRaw = obj.requireSessionRecording ?? true;
  if (typeof requireRecordingRaw !== "boolean") {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "requireSessionRecording must be a boolean.",
    });
  }

  const ownerChallenge =
    typeof obj.ownerChallenge === "string" && obj.ownerChallenge.trim()
      ? obj.ownerChallenge.trim()
      : null;
  const ownerSignatureBase64Url =
    typeof obj.ownerSignatureBase64Url === "string" && obj.ownerSignatureBase64Url.trim()
      ? obj.ownerSignatureBase64Url.trim()
      : null;
  const ownerTokenGrantId =
    obj.ownerTokenGrantId !== undefined && obj.ownerTokenGrantId !== null
      ? assertValidUuid(String(obj.ownerTokenGrantId), "ownerTokenGrantId")
      : null;
  const ownerTokenJti =
    obj.ownerTokenJti !== undefined && obj.ownerTokenJti !== null
      ? assertValidUuid(String(obj.ownerTokenJti), "ownerTokenJti")
      : null;
  let ownerTokenIssuedAt: number | null = null;
  if (obj.ownerTokenIssuedAt !== undefined && obj.ownerTokenIssuedAt !== null) {
    if (
      typeof obj.ownerTokenIssuedAt !== "number" ||
      !Number.isInteger(obj.ownerTokenIssuedAt) ||
      obj.ownerTokenIssuedAt <= 0
    ) {
      throw new EncryptedAccessError({
        status: 400,
        code: "validation_error",
        message: "ownerTokenIssuedAt must be a positive Unix timestamp in seconds.",
      });
    }
    ownerTokenIssuedAt = obj.ownerTokenIssuedAt;
  }
  const ownerTokenSignatureBase64Url =
    typeof obj.ownerTokenSignatureBase64Url === "string" && obj.ownerTokenSignatureBase64Url.trim()
      ? obj.ownerTokenSignatureBase64Url.trim()
      : null;

  return {
    mode: modeRaw,
    scopes,
    ttlSeconds: rawTtl,
    granteeType: granteeTypeRaw as BreakGlassGranteeType,
    granteeLabel: granteeLabelRaw.trim(),
    granteeActorId,
    reason: reasonRaw.trim(),
    maxConcurrentSessions: maxSessionsRaw,
    requireSessionRecording: requireRecordingRaw,
    ownerChallenge,
    ownerSignatureBase64Url,
    ownerTokenGrantId,
    ownerTokenJti,
    ownerTokenIssuedAt,
    ownerTokenSignatureBase64Url,
  };
}
