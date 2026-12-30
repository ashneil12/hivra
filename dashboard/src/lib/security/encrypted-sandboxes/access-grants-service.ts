import { randomUUID } from "node:crypto";
import {
  pushAccessdRevocation,
  resolveBreakGlassTokenEnvironment,
  resolveControlPlaneBreakGlassPrivateKeyPem,
  type AccessdRevocationTransport,
} from "./accessd-client";
import {
  assertValidUuid,
  buildApprovalUrl,
  buildRevokeUrl,
  buildUpgradePath,
  getEncryptedAccessDb,
  isSandboxInstanceRow,
  loadInstanceEncryptionKey,
  loadOwnedInstance,
  resolveInstanceTargetType,
  serializeGrantRow,
  validateCreateBreakGlassGrantBody,
  type BreakGlassGrantRow,
  type EncryptedAccessDbClient,
  type InstanceEncryptionKeyRow,
  type OwnedInstanceRow,
  type PublicBreakGlassGrantSummary,
  type ValidatedGrantCreatePayload,
} from "./access-grants-helpers";
import {
  mintBreakGlassToken,
  type BreakGlassTokenEnvironment,
} from "./break-glass";
import { EncryptedAccessError } from "./errors";
import { BREAK_GLASS_MAX_TTL_SECONDS } from "./types";
import {
  createFailClosedLocalBreakGlassVerifier,
  type BreakGlassStepUpRequest,
  type BreakGlassStepUpVerifier,
} from "./step-up";
import {
  PENDING_APPROVAL_TTL_SECONDS,
  STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
  isBreakGlassScope,
  type BreakGlassAuthMode,
  type BreakGlassScope,
} from "./types";

export {
  assertValidUuid,
  isSandboxInstanceRow,
  loadInstanceEncryptionKey,
  loadOwnedInstance,
  resolveInstanceTargetType,
  validateCreateBreakGlassGrantBody,
  type BreakGlassGrantRow,
  type EncryptedAccessDbClient,
  type InstanceEncryptionKeyRow,
  type OwnedInstanceRow,
  type PublicBreakGlassGrantSummary,
  type ValidatedGrantCreatePayload,
};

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
  db?: EncryptedAccessDbClient;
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

export interface CreateBreakGlassGrantInput {
  request?: Request;
  userId: string;
  instanceId: string;
  expectedTargetType?: "computer" | "sandbox";
  hubOrigin: string;
  authChannel: BreakGlassStepUpRequest["authChannel"];
  sessionOrigin: BreakGlassStepUpRequest["sessionOrigin"];
  body: unknown;
}

export async function createBreakGlassGrantForOwner(
  input: CreateBreakGlassGrantInput,
  deps: AccessGrantsServiceDeps = {},
): Promise<CreateBreakGlassGrantResult> {
  const validated = validateCreateBreakGlassGrantBody(input.body);
  const db = getEncryptedAccessDb(deps);
  const nowDate = deps.now ? deps.now() : new Date();
  const nowSeconds = Math.floor(nowDate.getTime() / 1000);
  const nowMs = nowSeconds * 1000;

  const instance = await loadOwnedInstance(db, input.userId, input.instanceId, input.expectedTargetType);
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
  // Strict Owner-Key Mode or Tier 2 Confidential Compute MUST embed a verified owner
  // Ed25519 signature inside the hbg_ frame (`owner_key_and_cp`, FLAG_HAS_OWNER_SIG = 1)
  // so in-guest hivra-accessd accepts the token. Validate dual-sign inputs BEFORE
  // consuming the single-use step-up challenge so incomplete requests fail closed cleanly.
  const strictOwnerRequired =
    Boolean(encryption.owner_auth_pubkey) || encryption.encryption_tier !== "standard-encrypted";
  const wantOwnerTokenSig = strictOwnerRequired || Boolean(validated.ownerTokenSignatureBase64Url);

  if (wantOwnerTokenSig) {
    if (!encryption.owner_auth_pubkey) {
      throw new EncryptedAccessError({
        status: 403,
        code: "owner_signature_invalid",
        message:
          "Strict Owner-Key Mode requires a registered owner Ed25519 public key before minting temporary access.",
      });
    }
    if (
      !validated.ownerTokenSignatureBase64Url ||
      !validated.ownerTokenGrantId ||
      !validated.ownerTokenJti ||
      validated.ownerTokenIssuedAt === null
    ) {
      throw new EncryptedAccessError({
        status: 403,
        code: "owner_signature_invalid",
        message:
          "Strict Owner-Key Mode requires ownerTokenGrantId, ownerTokenJti, ownerTokenIssuedAt, and ownerTokenSignatureBase64Url to mint a dual-signed hbg_ token.",
      });
    }
    if (Math.abs(validated.ownerTokenIssuedAt - nowSeconds) > 60) {
      throw new EncryptedAccessError({
        status: 403,
        code: "owner_signature_invalid",
        message: "ownerTokenIssuedAt must be within 60 seconds of current server time.",
      });
    }
    if (validated.ownerTokenIssuedAt + validated.ttlSeconds > nowSeconds + BREAK_GLASS_MAX_TTL_SECONDS) {
      throw new EncryptedAccessError({
        status: 403,
        code: "owner_signature_invalid",
        message: "Break-glass token expiry must not exceed 4 hours from current server time.",
      });
    }
  }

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

  const effectiveGrantId = wantOwnerTokenSig && validated.ownerTokenGrantId ? validated.ownerTokenGrantId : grantId;
  const effectiveJti = wantOwnerTokenSig && validated.ownerTokenJti ? validated.ownerTokenJti : jti;
  const effectiveNowSeconds =
    wantOwnerTokenSig && validated.ownerTokenIssuedAt !== null ? validated.ownerTokenIssuedAt : nowSeconds;

  const tokenEnv = deps.tokenEnvironment ?? resolveBreakGlassTokenEnvironment(env);
  let minted;
  try {
    minted = mintBreakGlassToken({
      environment: tokenEnv,
      grantId: effectiveGrantId,
      jti: effectiveJti,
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
      ...(wantOwnerTokenSig
        ? {
            ownerPublicKeyPem: encryption.owner_auth_pubkey ?? undefined,
            ownerSignatureBase64Url: validated.ownerTokenSignatureBase64Url ?? undefined,
          }
        : {}),
      nowSeconds: effectiveNowSeconds,
    });
  } catch (err) {
    if (wantOwnerTokenSig) {
      throw new EncryptedAccessError({
        status: 403,
        code: "owner_signature_invalid",
        message:
          err instanceof Error && /owner/i.test(err.message)
            ? err.message
            : "Owner Ed25519 token signature verification failed.",
      });
    }
    throw err;
  }

  if (strictOwnerRequired && (minted.payload.signerMode !== "owner_key_and_cp" || !minted.ownerKeySigSha256)) {
    throw new EncryptedAccessError({
      status: 403,
      code: "owner_signature_invalid",
      message: "Strict Owner-Key Mode requires a dual-signed owner_key_and_cp break-glass token.",
    });
  }

  const ownerKeySigSha256 = minted.ownerKeySigSha256 ?? stepUpResult.ownerKeySigSha256;
  const authMode: BreakGlassAuthMode =
    minted.payload.signerMode === "owner_key_and_cp" || stepUpResult.authMode === "owner_key"
      ? "owner_key"
      : stepUpResult.authMode;
  const tokenExpiresIso = new Date(minted.payload.exp * 1000).toISOString();

  // Persist ONLY token_sha256 (never the raw hbg_ token).
  const { data, error } = await db
    .from("hivra_break_glass_grants")
    .insert({
      id: effectiveGrantId,
      jti: effectiveJti,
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
  input: {
    userId: string;
    instanceId: string;
    expectedTargetType?: "computer" | "sandbox";
    limit?: number;
  },
  deps: AccessGrantsServiceDeps = {},
): Promise<{
  instanceId: string;
  targetType: "computer" | "sandbox";
  legacyUnencrypted: boolean;
  grants: PublicBreakGlassGrantSummary[];
}> {
  const db = getEncryptedAccessDb(deps);
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const instance = await loadOwnedInstance(db, input.userId, input.instanceId, input.expectedTargetType);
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
  input: {
    userId: string;
    grantId: string;
    expectedInstanceId?: string;
    expectedTargetType?: "computer" | "sandbox";
  },
  deps: AccessGrantsServiceDeps = {},
): Promise<RevokeBreakGlassGrantResult> {
  const db = getEncryptedAccessDb(deps);
  const cleanGrantId = assertValidUuid(input.grantId, "grant ID");
  const expectedInstanceId = input.expectedInstanceId
    ? assertValidUuid(input.expectedInstanceId, "instance ID")
    : null;
  if (expectedInstanceId && input.expectedTargetType) {
    await loadOwnedInstance(db, input.userId, expectedInstanceId, input.expectedTargetType);
  }
  const nowDate = deps.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();

  type RevokeGrantRow = Pick<
    BreakGlassGrantRow,
    "id" | "jti" | "instance_id" | "user_id" | "grantee_label" | "scopes" | "status" | "expires_at" | "revoked_at"
  >;

  const loadGrantRow = async (): Promise<RevokeGrantRow> => {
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
    return existing as RevokeGrantRow;
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const row = await loadGrantRow();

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

    // Compare-and-swap on the exact observed status (`pending_approval` or `active`) so a
    // concurrent `pending_approval -> active` transition can never skip `pushAccessdRevocation`.
    const observedStatus = row.status;
    const { data: updated, error: updateError } = await db
      .from("hivra_break_glass_grants")
      .update({
        status: "revoked",
        revoked_at: nowIso,
        revoked_by: input.userId,
      })
      .eq("id", row.id)
      .eq("user_id", input.userId)
      .eq("status", observedStatus)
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

    if (!updated) {
      // Status transitioned concurrently between SELECT and UPDATE; re-fetch and handle the live state.
      continue;
    }

    const effectiveRevokedAt = String((updated as { revoked_at?: string }).revoked_at ?? nowIso);

    if (observedStatus === "pending_approval") {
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

  const finalRow = await loadGrantRow();
  if (finalRow.status === "revoked" || finalRow.status === "expired") {
    return {
      grantId: finalRow.id,
      jti: finalRow.jti,
      instanceId: finalRow.instance_id,
      status: "revoked",
      sessionsTerminated: 0,
      revokedAt: finalRow.status === "revoked" ? (finalRow.revoked_at ?? nowIso) : finalRow.expires_at,
      deliveryStatus: "delivered",
      alreadyRevoked: true,
    };
  }

  throw new EncryptedAccessError({
    status: 409,
    code: "conflict",
    message: "Temporary access grant changed state concurrently during revocation. Retry immediately.",
    retryable: true,
  });
}
