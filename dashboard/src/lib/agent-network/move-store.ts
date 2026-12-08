import type { SupabaseClient } from "@supabase/supabase-js";
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { AgentNetworkError } from "./store";

export const MOVE_BUNDLE_KEY_ENV = "HIVRA_MOVE_BUNDLE_KEY";
export const MOVE_BUNDLE_MAX_TTL_SECONDS = 900;
export const MOVE_BUNDLE_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB

const MIN_KEY_BYTES = 32;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+=*$/;

export type MoveDirection = "local_to_cloud" | "cloud_to_local";
export type MoveMode = "transfer" | "delegate";
export type WorkspaceStrategy = "git_patch_bundle" | "mutagen_sync";
export type SessionStrategy = "native_resume" | "shared_memory_handoff";
export type MoveState =
  | "preparing"
  | "syncing_workspace"
  | "transferring_session"
  | "resuming"
  | "active"
  | "failed"
  | "rolled_back";

export interface SessionMoveRow {
  org_id: string;
  move_id: string;
  user_id: string;
  initiated_by_principal_id: string | null;
  direction: MoveDirection;
  mode: MoveMode;
  runtime: string;
  target_computer_id: string;
  workspace_strategy: WorkspaceStrategy;
  session_strategy: SessionStrategy;
  manifest: Record<string, unknown>;
  state: MoveState;
  encrypted_bundle: string | null;
  bundle_sha256: string | null;
  bundle_expires_at: string | null;
  bundle_purged_at: string | null;
  resume_command: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionMoveRecord {
  orgId: string;
  moveId: string;
  userId: string;
  initiatedByPrincipalId: string | null;
  direction: MoveDirection;
  mode: MoveMode;
  runtime: string;
  targetComputerId: string;
  workspaceStrategy: WorkspaceStrategy;
  sessionStrategy: SessionStrategy;
  manifest: Record<string, unknown>;
  state: MoveState;
  hasBundle: boolean;
  bundleSha256: string | null;
  bundleExpiresAt: string | null;
  bundlePurgedAt: string | null;
  resumeCommand: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

function decodeKeyMaterial(raw: string): Buffer {
  if (HEX_PATTERN.test(raw) && raw.length % 2 === 0 && raw.length >= MIN_KEY_BYTES * 2) {
    return Buffer.from(raw, "hex");
  }
  if (BASE64URL_PATTERN.test(raw)) {
    const decoded = Buffer.from(raw, "base64url");
    if (decoded.length >= MIN_KEY_BYTES && decoded.toString("base64url") === raw) {
      return decoded;
    }
  }
  if (BASE64_PATTERN.test(raw)) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length >= MIN_KEY_BYTES && decoded.toString("base64") === raw) {
      return decoded;
    }
  }
  return Buffer.from(raw, "utf8");
}

function buffersEqualConstantTime(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Loads the dedicated AES-256-GCM key for ephemeral session move bundles (SM-M9).
 * Refuses equality with ENCRYPTION_KEY / ENCRYPTION_KEY_LEGACY and fails closed
 * when unconfigured or shorter than 32 bytes.
 */
export function loadMoveBundleKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env[MOVE_BUNDLE_KEY_ENV]?.trim();
  if (!raw) {
    throw new AgentNetworkError("Move bundle encryption key is not configured", 503, "MOVE_KEY_UNCONFIGURED");
  }
  const keyBuf = decodeKeyMaterial(raw);
  if (keyBuf.length < MIN_KEY_BYTES) {
    throw new AgentNetworkError("Move bundle encryption key must be at least 32 bytes", 503, "MOVE_KEY_WEAK");
  }
  for (const forbidden of [env.ENCRYPTION_KEY?.trim(), env.ENCRYPTION_KEY_LEGACY?.trim()]) {
    if (!forbidden) continue;
    const forbiddenBuf = decodeKeyMaterial(forbidden);
    if (raw === forbidden || buffersEqualConstantTime(keyBuf, forbiddenBuf)) {
      throw new AgentNetworkError(
        "HIVRA_MOVE_BUNDLE_KEY must not equal ENCRYPTION_KEY",
        503,
        "MOVE_KEY_REUSED",
      );
    }
  }
  return keyBuf.length === 32 ? keyBuf : createHash("sha256").update(keyBuf).digest();
}

export function encryptMoveBundle(
  plaintext: string,
  env: Record<string, string | undefined> = process.env,
): { encrypted: string; sha256: string } {
  const bytes = Buffer.from(plaintext, "utf8");
  if (bytes.length > MOVE_BUNDLE_MAX_BYTES) {
    throw new AgentNetworkError("Move bundle exceeds maximum allowed size (8 MiB)", 413, "HN413");
  }
  const key = loadMoveBundleKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const encrypted = `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
  return { encrypted, sha256 };
}

export function decryptMoveBundle(
  encrypted: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const parts = String(encrypted || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new AgentNetworkError("Malformed encrypted move bundle", 422, "HN422");
  }
  const key = loadMoveBundleKey(env);
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new AgentNetworkError("Malformed encrypted move bundle", 422, "HN422");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function mapSessionMoveRow(row: SessionMoveRow): SessionMoveRecord {
  const notExpired =
    Boolean(row.encrypted_bundle) &&
    !row.bundle_purged_at &&
    (!row.bundle_expires_at || Date.parse(row.bundle_expires_at) > Date.now());
  return {
    orgId: row.org_id,
    moveId: row.move_id,
    userId: row.user_id,
    initiatedByPrincipalId: row.initiated_by_principal_id ?? null,
    direction: row.direction,
    mode: row.mode,
    runtime: row.runtime,
    targetComputerId: row.target_computer_id,
    workspaceStrategy: row.workspace_strategy,
    sessionStrategy: row.session_strategy,
    manifest: (row.manifest && typeof row.manifest === "object" ? row.manifest : {}) as Record<string, unknown>,
    state: row.state,
    hasBundle: notExpired,
    bundleSha256: row.bundle_sha256 ?? null,
    bundleExpiresAt: row.bundle_expires_at ?? null,
    bundlePurgedAt: row.bundle_purged_at ?? null,
    resumeCommand: row.resume_command ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createSessionMove(
  db: SupabaseClient,
  input: {
    orgId: string;
    moveId: string;
    userId: string;
    initiatedByPrincipalId?: string | null;
    direction: MoveDirection;
    mode: MoveMode;
    runtime: string;
    targetComputerId: string;
    workspaceStrategy: WorkspaceStrategy;
    sessionStrategy: SessionStrategy;
    manifest: Record<string, unknown>;
    bundlePlaintext?: string | null;
    ttlSeconds?: number;
  },
  env: Record<string, string | undefined> = process.env,
): Promise<SessionMoveRecord> {
  let encryptedBundle: string | null = null;
  let bundleSha256: string | null = null;
  if (typeof input.bundlePlaintext === "string" && input.bundlePlaintext.length > 0) {
    const enc = encryptMoveBundle(input.bundlePlaintext, env);
    encryptedBundle = enc.encrypted;
    bundleSha256 = enc.sha256;
  }

  const { data, error } = await db.rpc("hivra_moves_create", {
    p_org_id: input.orgId,
    p_move_id: input.moveId,
    p_user_id: input.userId,
    p_initiated_by_principal_id: input.initiatedByPrincipalId ?? null,
    p_direction: input.direction,
    p_mode: input.mode,
    p_runtime: input.runtime,
    p_target_computer_id: input.targetComputerId,
    p_workspace_strategy: input.workspaceStrategy,
    p_session_strategy: input.sessionStrategy,
    p_manifest: input.manifest,
    p_encrypted_bundle: encryptedBundle,
    p_bundle_sha256: bundleSha256,
    p_bundle_ttl_seconds: Math.min(input.ttlSeconds ?? MOVE_BUNDLE_MAX_TTL_SECONDS, MOVE_BUNDLE_MAX_TTL_SECONDS),
  });
  if (error) {
    throw new AgentNetworkError(error.message || "Failed to create session move", 500, error.code);
  }
  return mapSessionMoveRow(data as SessionMoveRow);
}

export async function getSessionMoveRow(
  db: SupabaseClient,
  orgId: string,
  moveId: string,
): Promise<SessionMoveRow | null> {
  const { data, error } = await db
    .from("hivra_session_moves")
    .select("*")
    .eq("org_id", orgId)
    .eq("move_id", moveId)
    .maybeSingle();
  if (error) {
    throw new AgentNetworkError(error.message || "Failed to load session move", 500, error.code);
  }
  return (data as SessionMoveRow | null) ?? null;
}

export async function updateSessionMoveState(
  db: SupabaseClient,
  input: {
    orgId: string;
    moveId: string;
    state: MoveState;
    resumeCommand?: string | null;
    errorMessage?: string | null;
    purgeBundle?: boolean;
  },
): Promise<SessionMoveRecord> {
  const { data, error } = await db.rpc("hivra_moves_update_state", {
    p_org_id: input.orgId,
    p_move_id: input.moveId,
    p_state: input.state,
    p_resume_command: input.resumeCommand ?? null,
    p_error_message: input.errorMessage ?? null,
    p_purge_bundle: Boolean(input.purgeBundle),
  });
  if (error) {
    const status = error.code === "HN404" ? 404 : error.code === "HN409" ? 409 : error.code === "HN422" ? 422 : 500;
    throw new AgentNetworkError(error.message || "Failed to update session move", status, error.code);
  }
  return mapSessionMoveRow(data as SessionMoveRow);
}

export async function listSessionMoves(
  db: SupabaseClient,
  orgId: string,
  limit = 25,
): Promise<SessionMoveRecord[]> {
  const { data, error } = await db.rpc("hivra_moves_list", {
    p_org_id: orgId,
    p_limit: limit,
  });
  if (error) {
    throw new AgentNetworkError(error.message || "Failed to list session moves", 500, error.code);
  }
  const rows = Array.isArray(data) ? (data as SessionMoveRow[]) : [];
  return rows.map(mapSessionMoveRow);
}
