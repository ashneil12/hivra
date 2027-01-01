import "server-only";

import {
  hasTokenTierInGrace,
  resolveEffectiveSubscription,
  resolveWorkspaceCloudEntitlement,
} from "@/lib/billing/instance-entitlement";
import { supabaseAdmin } from "@/lib/supabase";

const HOLDER_V2_TIERS = ["prime_v2", "pro_v2", "max_v2"] as const;

type PaidEntitlementDb = NonNullable<typeof supabaseAdmin>;

function isMissingSchemaObjectError(error: { code?: string } | null | undefined): boolean {
  const code = error?.code;
  return code === "42P01" || code === "PGRST205" || code === "42703" || code === "PGRST204";
}

function isEligiblePrimaryWalletRow(row: {
  verification_method?: unknown;
  metadata?: unknown;
}): boolean {
  const method = typeof row.verification_method === "string" ? row.verification_method : null;
  const meta =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : null;
  const bankr =
    meta?.bankr && typeof meta.bankr === "object" && !Array.isArray(meta.bankr)
      ? (meta.bankr as Record<string, unknown>)
      : null;
  const purpose =
    typeof bankr?.purpose === "string"
      ? bankr.purpose
      : typeof meta?.purpose === "string"
        ? meta.purpose
        : null;
  if (method === "signature" || method === "admin") return true;
  if (method === "bankr") return !purpose || purpose === "hermesos_lock";
  return !purpose;
}

/**
 * Checks whether the user currently holds an active, unexpired 30-day Base USDC Pass.
 * Tolerates missing-table/column errors (`42P01`/`PGRST205`/`42703`/`PGRST204`) on
 * self-host OSS or pre-migration deployments while throwing on real DB errors so
 * destructive retention sweeps fail closed.
 */
export async function hasActiveUsdcPassEntitlement(
  userId: string,
  options?: { db?: PaidEntitlementDb | null; now?: Date },
): Promise<boolean> {
  const db = options?.db !== undefined ? options.db : supabaseAdmin;
  if (!db) {
    throw new Error("Supabase admin client unavailable");
  }
  const now = options?.now ?? new Date();
  const { data, error } = await db
    .from("hivra_usdc_passes")
    .select("id")
    .eq("user_id", userId)
    .eq("status", "active")
    .gt("ends_at", now.toISOString())
    .limit(1);
  if (error) {
    if (isMissingSchemaObjectError(error)) return false;
    throw new Error(`USDC pass entitlement could not be read: ${error.message}`);
  }
  return Array.isArray(data) && data.length > 0;
}

/**
 * Checks whether the user currently holds an admitted Phase-1 v2 token-holder seat
 * (`prime_v2` / `pro_v2` / `max_v2`) backed by a verified primary EVM wallet and an
 * active unsuspended qualification row. Tolerates missing-schema errors on self-host
 * OSS or pre-migration deployments while throwing on real DB errors.
 */
export async function hasActiveHolderV2SeatEntitlement(
  userId: string,
  options?: { db?: PaidEntitlementDb | null },
): Promise<boolean> {
  const db = options?.db !== undefined ? options.db : supabaseAdmin;
  if (!db) {
    throw new Error("Supabase admin client unavailable");
  }
  const { data: admissionData, error: admissionError } = await db
    .from("holder_admissions")
    .select("tier, token_key")
    .eq("user_id", userId)
    .eq("state", "admitted")
    .eq("legacy_frozen", false)
    .in("tier", [...HOLDER_V2_TIERS])
    .maybeSingle();

  if (admissionError) {
    if (isMissingSchemaObjectError(admissionError)) return false;
    throw new Error(`Holder v2 admission could not be read: ${admissionError.message}`);
  }
  if (!admissionData || typeof admissionData !== "object") return false;

  const admission = admissionData as { tier?: unknown; token_key?: unknown };
  const tier =
    admission.tier === "prime_v2" || admission.tier === "pro_v2" || admission.tier === "max_v2"
      ? admission.tier
      : null;
  const tokenKey =
    typeof admission.token_key === "string" && admission.token_key.trim().length > 0
      ? admission.token_key.trim()
      : null;
  if (!tier || !tokenKey) return false;

  const [walletRes, qualRes] = await Promise.all([
    db
      .from("user_wallets")
      .select("id, verification_method, metadata")
      .eq("user_id", userId)
      .eq("chain_type", "evm")
      .eq("is_primary", true)
      .not("verified_at", "is", null)
      .limit(5),
    db
      .from("token_tier_qualifications")
      .select("id")
      .eq("user_id", userId)
      .eq("tier", tier)
      .eq("token_key", tokenKey)
      .eq("currently_eligible", true)
      .is("last_suspend_at", null)
      .limit(1),
  ]);

  if (walletRes.error) {
    if (isMissingSchemaObjectError(walletRes.error)) return false;
    throw new Error(`Primary wallet verification could not be read: ${walletRes.error.message}`);
  }
  if (qualRes.error) {
    if (isMissingSchemaObjectError(qualRes.error)) return false;
    throw new Error(`Holder v2 qualification could not be read: ${qualRes.error.message}`);
  }

  const wallets = Array.isArray(walletRes.data)
    ? (walletRes.data as Array<{ verification_method?: unknown; metadata?: unknown }>)
    : [];
  const hasPrimaryWallet = wallets.some((row) => isEligiblePrimaryWalletRow(row));
  if (!hasPrimaryWallet) return false;

  return Array.isArray(qualRes.data) && qualRes.data.length > 0;
}

/**
 * Fail-closed 7-lane payer guard (Stripe, Apple IAP, Yearly Token, legacy Token Tier
 * + requalification grace, Workspace Cloud, 30-day Base USDC Pass, and Phase-1 v2
 * holder seats). By default returns true if the user holds any active paid entitlement
 * OR if any lookup fails so destructive sweeps never touch a paying account during a
 * transient DB outage. Callers that need to distinguish a lookup outage from a
 * confirmed paid user (to avoid mutating rows on transient errors) may pass
 * `{ throwOnError: true }`.
 */
export async function hasAnyPaidEntitlement(
  userId: string | null | undefined,
  options?: { throwOnError?: boolean; db?: PaidEntitlementDb | null; now?: Date },
): Promise<boolean> {
  const normalizedUserId = userId?.trim();
  if (!normalizedUserId) return false;
  try {
    const sub = await resolveEffectiveSubscription(normalizedUserId, { strict: true });
    if (sub && sub.source !== "free" && sub.plan !== "free" && sub.instance_limit > 0) {
      return true;
    }
    if (await hasTokenTierInGrace(normalizedUserId)) {
      return true;
    }
    const wsSub = await resolveWorkspaceCloudEntitlement(normalizedUserId, { strict: true });
    if (wsSub && wsSub.instance_limit > 0) {
      return true;
    }
    if (await hasActiveUsdcPassEntitlement(normalizedUserId, { db: options?.db, now: options?.now })) {
      return true;
    }
    if (await hasActiveHolderV2SeatEntitlement(normalizedUserId, { db: options?.db })) {
      return true;
    }
    return false;
  } catch (err) {
    if (options?.throwOnError) {
      throw err;
    }
    return true;
  }
}
