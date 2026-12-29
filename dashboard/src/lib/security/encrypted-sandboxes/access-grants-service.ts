import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase";
import {
  pushAccessdRevocation,
  resolveBreakGlassTokenEnvironment,
  resolveControlPlaneBreakGlassPrivateKeyPem,
  type AccessdRevocationTransport,
} from "./accessd-client";
import {
  mintBreakGlassToken,
  type BreakGlassTokenEnvironment,
} from "./break-glass";
import { EncryptedAccessError } from "./errors";
import {
  createFailClosedLocalBreakGlassVerifier,
  type BreakGlassStepUpRequest,
  type BreakGlassStepUpVerifier,
} from "./step-up";
import {
  BREAK_GLASS_DEFAULT_TTL_SECONDS,
  BREAK_GLASS_GRANTEE_TYPES,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  BREAK_GLASS_SCOPES,
  PENDING_APPROVAL_TTL_SECONDS,
  STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
  isBreakGlassScope,
  type BreakGlassAuthMode,
  type BreakGlassGrantStatus,
  type BreakGlassGranteeType,
  type BreakGlassScope,
} from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase admin client is untyped across service modules
type Db = any;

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

export type CreateBreakGlassGrantResult =
  | {
      kind: "active";
      status: 201;
      grant: PublicBreakGlassGrantSummary;
      token: string;
      revokeUrl: string;
      warning: string;
    }
  | {
      kind: "pending_approval";
      status: 202;
      grant: PublicBreakGlassGrantSummary;
      approvalUrl: string;
      approvalExpiresAt: string;
      message: string;
    };

export interface RevokeBreakGlassGrantResult {
  grantId: string;
  jti: string;
  instanceId: string;
  status: "revoked";
  sessionsTerminated: number;
  revokedAt: string;
  deliveryStatus: "delivered" | "instance_offline_enforced_on_wake" | "pending_canceled" | "delivery_failed";
  alreadyRevoked: boolean;
}

export interface AccessGrantsServiceDeps {
  db?: Db;
  stepUpVerifier?: BreakGlassStepUpVerifier;
  controlPlanePrivateKeyPem?: string | null;
  tokenEnvironment?: BreakGlassTokenEnvironment;
  accessdTransport?: AccessdRevocationTransport;
  onGrantEvent?: (event: {
    kind: "minted" | "pending_approval" | "revoked";
    userId: string;
    instanceId: string;
    grantId: string;
    granteeLabel: string;
    scopes: BreakGlassScope[];
    expiresAt: string;
  }) => Promise<void> | void;
  now?: () => Date;
  env?: Record<string, string | undefined>;
}

let registeredStepUpVerifier: BreakGlassStepUpVerifier | null = null;

/**
 * Allows managed deployments (`hivra-cloud`) to register the `#1198` Better Auth
 * 5-minute single-use `hvsu_` step-up verifier (`purpose: "break_glass_grant"`)
 * while keeping open-source standalone builds fail-closed with zero managed imports.
 */
export function registerBreakGlassStepUpVerifier(verifier: BreakGlassStepUpVerifier | null): void {
  registeredStepUpVerifier = verifier;
}

export function getBreakGlassStepUpVerifier(): BreakGlassStepUpVerifier {
  return registeredStepUpVerifier ?? createFailClosedLocalBreakGlassVerifier();
}

export function isSandboxInstanceRow(row: Pick<OwnedInstanceRow, "computer_substrate" | "gvisor_sandbox_id">): boolean {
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

function buildUpgradePath(instanceId: string): string {
  return `/dashboard/agent/${instanceId}?tab=security&upgrade=encrypted`;
}

function buildApprovalUrl(hubOrigin: string, instanceId: string, grantId: string): string {
  return `${stripTrailingSlashes(hubOrigin)}/dashboard/agent/${instanceId}?tab=security&approveGrant=${grantId}`;
}

function buildRevokeUrl(hubOrigin: string, grantId: string): string {
  return `${stripTrailingSlashes(hubOrigin)}/api/v1/access-grants/${grantId}`;
}

function getDb(deps: { db?: Db }): Db {
  const client = deps.db ?? supabaseAdmin;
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
  db: Db,
  userId: string,
  instanceId: string,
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
  return data as OwnedInstanceRow;
}

export async function loadInstanceEncryptionKey(
  db: Db,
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

function computeEffectiveStatus(row: BreakGlassGrantRow, nowMs: number): BreakGlassGrantStatus {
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

function serializeGrantRow(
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
    status: computeEffectiveStatus(row, nowMs),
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

export interface CreateBreakGlassGrantInput {
  request?: Request;
  userId: string;
  instanceId: string;
  hubOrigin: string;
  authChannel: BreakGlassStepUpRequest["authChannel"];
  sessionOrigin: BreakGlassStepUpRequest["sessionOrigin"];
  body: unknown;
}

interface ValidatedGrantCreatePayload {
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
  };
}

export async function createBreakGlassGrantForOwner(
  input: CreateBreakGlassGrantInput,
  deps: AccessGrantsServiceDeps = {},
): Promise<CreateBreakGlassGrantResult> {
  const validated = validateCreateBreakGlassGrantBody(input.body);
  const db = getDb(deps);
  const nowDate = deps.now ? deps.now() : new Date();
  const nowSeconds = Math.floor(nowDate.getTime() / 1000);
  const nowMs = nowSeconds * 1000;

  const instance = await loadOwnedInstance(db, input.userId, input.instanceId);
  const targetType = resolveInstanceTargetType(instance);
  const encryption = await loadInstanceEncryptionKey(db, input.userId, instance.id);

  if (!encryption) {
    throw new EncryptedAccessError({
      status: 409,
      code: "legacy_instance_unencrypted",
      message:
        "This instance uses legacy unencrypted storage. Upgrade to encrypted storage before creating temporary access grants.",
      details: {
        instanceId: instance.id,
        upgradePath: buildUpgradePath(instance.id),
      },
    });
  }

  if (encryption.shredded_at) {
    throw new EncryptedAccessError({
      status: 409,
      code: "conflict",
      message: "This instance has been cryptographically shredded and can no longer accept access grants.",
    });
  }

  if (!encryption.lockdown_verified_at) {
    throw new EncryptedAccessError({
      status: 409,
      code: "lockdown_unverified",
      message: "This instance has not completed post-bootstrap lockdown verification yet.",
    });
  }

  const grantId = randomUUID();
  const jti = randomUUID();
  const createdAtIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + validated.ttlSeconds * 1000).toISOString();

  // Pending approval path: used by CLI/MCP requests. NEVER mints or returns a raw hbg_ token.
  if (validated.mode === "pending_approval") {
    const approvalExpiresAtIso = new Date(nowMs + PENDING_APPROVAL_TTL_SECONDS * 1000).toISOString();
    const { data, error } = await db
      .from("hivra_break_glass_grants")
      .insert({
        id: grantId,
        jti,
        instance_id: instance.id,
        user_id: input.userId,
        grantee_type: validated.granteeType,
        grantee_label: validated.granteeLabel,
        grantee_actor_id: validated.granteeActorId,
        scopes: validated.scopes,
        reason: validated.reason,
        token_sha256: null,
        step_up_verification_id: null,
        owner_key_sig_sha256: null,
        auth_mode: "step_up",
        status: "pending_approval",
        requested_ttl_seconds: validated.ttlSeconds,
        max_concurrent_sessions: validated.maxConcurrentSessions,
        require_session_recording: validated.requireSessionRecording,
        approval_expires_at: approvalExpiresAtIso,
        expires_at: expiresAtIso,
        created_at: createdAtIso,
      })
      .select(
        "id, jti, instance_id, user_id, grantee_type, grantee_label, grantee_actor_id, scopes, reason, auth_mode, status, requested_ttl_seconds, max_concurrent_sessions, require_session_recording, approval_expires_at, expires_at, first_used_at, last_used_at, revoked_at, revoked_by, created_at",
      )
      .single();

    if (error || !data) {
      throw new EncryptedAccessError({
        status: 503,
        code: "service_unavailable",
        message: "Could not create pending access grant request. Retry shortly.",
        retryable: true,
      });
    }

    const summary = serializeGrantRow(data as BreakGlassGrantRow, targetType, nowMs);
    const approvalUrl = buildApprovalUrl(input.hubOrigin, instance.id, summary.grantId);

    if (deps.onGrantEvent) {
      await Promise.resolve(
        deps.onGrantEvent({
          kind: "pending_approval",
          userId: input.userId,
          instanceId: instance.id,
          grantId: summary.grantId,
          granteeLabel: summary.grantee.label,
          scopes: summary.scopes,
          expiresAt: approvalExpiresAtIso,
        }),
      ).catch(() => undefined);
    }

    return {
      kind: "pending_approval",
      status: 202,
      grant: summary,
      approvalUrl,
      approvalExpiresAt: approvalExpiresAtIso,
      message:
        "Temporary access request created. Open the approval URL in your browser and confirm it's you to mint the one-time token.",
    };
  }

  // Direct mint path: interactive step-up OR single-use owner-key signature required.
  const verifier = deps.stepUpVerifier ?? getBreakGlassStepUpVerifier();
  const dummyRequest = input.request ?? new Request("https://hivra.invalid/api/v1/access-grants");
  const stepUpResult = await verifier.verify({
    request: dummyRequest,
    userId: input.userId,
    targetId: instance.id,
    scopes: validated.scopes,
    ttlSeconds: validated.ttlSeconds,
    authChannel: input.authChannel,
    sessionOrigin: input.sessionOrigin,
    purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
    ownerPublicKeyPem: encryption.owner_auth_pubkey,
    ownerChallenge: validated.ownerChallenge,
    ownerSignatureBase64Url: validated.ownerSignatureBase64Url,
    nowSeconds,
  });

  if (!stepUpResult.ok) {
    throw new EncryptedAccessError({
      status: stepUpResult.status,
      code: stepUpResult.code,
      message: stepUpResult.message,
      details: {
        purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
        interactiveApprovalRequired: true,
      },
    });
  }

  // Strict Owner-Key Mode or Tier 2 Confidential Compute cannot silently downgrade to cp_signed without owner proof.
  const strictOwnerRequired =
    Boolean(encryption.owner_auth_pubkey) || encryption.encryption_tier !== "standard-encrypted";
  if (strictOwnerRequired && stepUpResult.authMode !== "owner_key") {
    throw new EncryptedAccessError({
      status: 403,
      code: "owner_signature_invalid",
      message:
        "This instance enforces Strict Owner-Key Mode and requires a verified owner key signature to mint temporary access.",
    });
  }

  const env = deps.env ?? process.env;
  const cpPrivateKeyPem =
    deps.controlPlanePrivateKeyPem ?? resolveControlPlaneBreakGlassPrivateKeyPem(env);
  if (!cpPrivateKeyPem) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Break-glass signing key is not configured on this control plane.",
      retryable: true,
    });
  }

  const tokenEnv = deps.tokenEnvironment ?? resolveBreakGlassTokenEnvironment(env);
  const minted = mintBreakGlassToken({
    environment: tokenEnv,
    grantId,
    jti,
    tenantId: input.userId,
    targetType,
    targetId: instance.id,
    guestPubkeySha256: encryption.guest_pubkey_sha256,
    grantee: {
      type: validated.granteeType,
      label: validated.granteeLabel,
      actorId: validated.granteeActorId,
    },
    scopes: validated.scopes,
    reason: validated.reason,
    ttlSeconds: validated.ttlSeconds,
    maxConcurrentSessions: validated.maxConcurrentSessions,
    requireSessionRecording: validated.requireSessionRecording,
    controlPlanePrivateKeyPem: cpPrivateKeyPem,
    nowSeconds,
  });

  const ownerKeySigSha256 = stepUpResult.ownerKeySigSha256 ?? minted.ownerKeySigSha256;
  const authMode: BreakGlassAuthMode =
    stepUpResult.authMode === "owner_key" || ownerKeySigSha256
      ? "owner_key"
      : stepUpResult.authMode;
  const tokenExpiresIso = new Date(minted.payload.exp * 1000).toISOString();

  // Persist ONLY token_sha256 (never the raw hbg_ token).
  const { data, error } = await db
    .from("hivra_break_glass_grants")
    .insert({
      id: grantId,
      jti,
      instance_id: instance.id,
      user_id: input.userId,
      grantee_type: validated.granteeType,
      grantee_label: validated.granteeLabel,
      grantee_actor_id: validated.granteeActorId,
      scopes: validated.scopes,
      reason: validated.reason,
      token_sha256: minted.tokenSha256,
      step_up_verification_id: stepUpResult.stepUpVerificationId,
      owner_key_sig_sha256: ownerKeySigSha256,
      auth_mode: authMode,
      status: "active",
      requested_ttl_seconds: validated.ttlSeconds,
      max_concurrent_sessions: validated.maxConcurrentSessions,
      require_session_recording: validated.requireSessionRecording,
      approval_expires_at: null,
      expires_at: tokenExpiresIso,
      created_at: createdAtIso,
    })
    .select(
      "id, jti, instance_id, user_id, grantee_type, grantee_label, grantee_actor_id, scopes, reason, auth_mode, status, requested_ttl_seconds, max_concurrent_sessions, require_session_recording, approval_expires_at, expires_at, first_used_at, last_used_at, revoked_at, revoked_by, created_at",
    )
    .single();

  if (error || !data) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not persist temporary access grant. Retry shortly.",
      retryable: true,
    });
  }

  const summary = serializeGrantRow(data as BreakGlassGrantRow, targetType, nowMs);

  if (deps.onGrantEvent) {
    await Promise.resolve(
      deps.onGrantEvent({
        kind: "minted",
        userId: input.userId,
        instanceId: instance.id,
        grantId: summary.grantId,
        granteeLabel: summary.grantee.label,
        scopes: summary.scopes,
        expiresAt: summary.expiresAt,
      }),
    ).catch(() => undefined);
  }

  return {
    kind: "active",
    status: 201,
    grant: summary,
    token: minted.token,
    revokeUrl: buildRevokeUrl(input.hubOrigin, summary.grantId),
    warning: "Shown once. Save or share this temporary access token securely.",
  };
}

export async function listBreakGlassGrantsForOwner(
  input: { userId: string; instanceId: string; limit?: number },
  deps: AccessGrantsServiceDeps = {},
): Promise<{
  instanceId: string;
  targetType: "computer" | "sandbox";
  legacyUnencrypted: boolean;
  grants: PublicBreakGlassGrantSummary[];
}> {
  const db = getDb(deps);
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const instance = await loadOwnedInstance(db, input.userId, input.instanceId);
  const targetType = resolveInstanceTargetType(instance);
  const encryption = await loadInstanceEncryptionKey(db, input.userId, instance.id);

  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const { data, error } = await db
    .from("hivra_break_glass_grants")
    .select(
      "id, jti, instance_id, user_id, grantee_type, grantee_label, grantee_actor_id, scopes, reason, auth_mode, status, requested_ttl_seconds, max_concurrent_sessions, require_session_recording, approval_expires_at, expires_at, first_used_at, last_used_at, revoked_at, revoked_by, created_at",
    )
    .eq("instance_id", instance.id)
    .eq("user_id", input.userId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not load temporary access grants. Retry shortly.",
      retryable: true,
    });
  }

  const rows = (Array.isArray(data) ? data : []) as BreakGlassGrantRow[];
  return {
    instanceId: instance.id,
    targetType,
    legacyUnencrypted: encryption === null,
    grants: rows.map((row) => serializeGrantRow(row, targetType, nowMs)),
  };
}

export async function revokeBreakGlassGrantForOwner(
  input: { userId: string; grantId: string; expectedInstanceId?: string },
  deps: AccessGrantsServiceDeps = {},
): Promise<RevokeBreakGlassGrantResult> {
  const db = getDb(deps);
  const cleanGrantId = assertValidUuid(input.grantId, "grant ID");
  const expectedInstanceId = input.expectedInstanceId
    ? assertValidUuid(input.expectedInstanceId, "instance ID")
    : null;
  const nowDate = deps.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();

  const { data: existing, error: fetchError } = await db
    .from("hivra_break_glass_grants")
    .select("id, jti, instance_id, user_id, grantee_label, scopes, status, expires_at, revoked_at")
    .eq("id", cleanGrantId)
    .eq("user_id", input.userId)
    .maybeSingle();

  if (fetchError) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not load temporary access grant. Retry shortly.",
      retryable: true,
    });
  }
  if (!existing || (expectedInstanceId && (existing as { instance_id?: string }).instance_id !== expectedInstanceId)) {
    throw new EncryptedAccessError({
      status: 404,
      code: "not_found",
      message: "Temporary access grant not found.",
    });
  }

  const row = existing as Pick<
    BreakGlassGrantRow,
    "id" | "jti" | "instance_id" | "user_id" | "grantee_label" | "scopes" | "status" | "expires_at" | "revoked_at"
  >;

  // Idempotent revocation when already revoked.
  if (row.status === "revoked") {
    return {
      grantId: row.id,
      jti: row.jti,
      instanceId: row.instance_id,
      status: "revoked",
      sessionsTerminated: 0,
      revokedAt: row.revoked_at ?? nowIso,
      deliveryStatus: "delivered",
      alreadyRevoked: true,
    };
  }

  // Expired grants are terminal in Postgres (`guard_hivra_break_glass_grant_transition`);
  // treat revocation as idempotently confirmed with 0 active sessions to kill.
  if (row.status === "expired") {
    return {
      grantId: row.id,
      jti: row.jti,
      instanceId: row.instance_id,
      status: "revoked",
      sessionsTerminated: 0,
      revokedAt: row.expires_at,
      deliveryStatus: "delivered",
      alreadyRevoked: true,
    };
  }

  const wasPending = row.status === "pending_approval";

  const { data: updated, error: updateError } = await db
    .from("hivra_break_glass_grants")
    .update({
      status: "revoked",
      revoked_at: nowIso,
      revoked_by: input.userId,
    })
    .eq("id", row.id)
    .eq("user_id", input.userId)
    .in("status", ["pending_approval", "active"])
    .select("id, revoked_at")
    .maybeSingle();

  if (updateError) {
    throw new EncryptedAccessError({
      status: 503,
      code: "service_unavailable",
      message: "Could not revoke temporary access grant. Retry shortly.",
      retryable: true,
    });
  }

  const effectiveRevokedAt = String((updated as { revoked_at?: string } | null)?.revoked_at ?? nowIso);

  if (wasPending) {
    return {
      grantId: row.id,
      jti: row.jti,
      instanceId: row.instance_id,
      status: "revoked",
      sessionsTerminated: 0,
      revokedAt: effectiveRevokedAt,
      deliveryStatus: "pending_canceled",
      alreadyRevoked: false,
    };
  }

  const pushResult = await pushAccessdRevocation({
    instanceId: row.instance_id,
    grantId: row.id,
    jti: row.jti,
    revokedAt: effectiveRevokedAt,
    controlPlanePrivateKeyPem: deps.controlPlanePrivateKeyPem,
    transport: deps.accessdTransport,
    env: deps.env,
  });

  if (deps.onGrantEvent) {
    const scopes = (Array.isArray(row.scopes) ? row.scopes : []).filter((s): s is BreakGlassScope =>
      isBreakGlassScope(s),
    );
    await Promise.resolve(
      deps.onGrantEvent({
        kind: "revoked",
        userId: input.userId,
        instanceId: row.instance_id,
        grantId: row.id,
        granteeLabel: row.grantee_label,
        scopes,
        expiresAt: effectiveRevokedAt,
      }),
    ).catch(() => undefined);
  }

  return {
    grantId: row.id,
    jti: row.jti,
    instanceId: row.instance_id,
    status: "revoked",
    sessionsTerminated: pushResult.sessionsTerminated,
    revokedAt: effectiveRevokedAt,
    deliveryStatus: pushResult.deliveryStatus,
    alreadyRevoked: false,
  };
}
