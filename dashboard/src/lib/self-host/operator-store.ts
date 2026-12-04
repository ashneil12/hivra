import "server-only";

import { supabaseAdmin } from "@/lib/supabase";

import {
  localOperatorEmail,
  localOperatorName,
  SELF_HOST_USER_ID,
} from "./config";

export interface LocalOperatorState {
  publicMetadata: Record<string, unknown>;
  updatedAt: string;
  email?: string | null;
  displayName?: string | null;
}

export type LocalOperatorAuthRecord =
  | {
      source: "env";
      email: string;
      name: string;
      passwordHash: string;
    }
  | {
      source: "database";
      email: string;
      name: string;
      passwordHash: string;
    }
  | {
      source: "unconfigured";
      email: null;
      name: null;
      passwordHash: null;
    };

export interface ClaimLocalOperatorResult {
  claimed: boolean;
  reason: "claimed" | "already_configured";
}

const EMPTY_STATE: LocalOperatorState = {
  publicMetadata: {},
  updatedAt: new Date(0).toISOString(),
  email: null,
  displayName: null,
};

function envPasswordHash(): string {
  return process.env.HIVRA_OPERATOR_PASSWORD_HASH?.trim() || "";
}

export async function loadLocalOperatorState(): Promise<LocalOperatorState> {
  if (!supabaseAdmin) return EMPTY_STATE;
  const { data, error } = await supabaseAdmin
    .from("self_host_operator_settings")
    .select("public_metadata,updated_at,email,display_name")
    .eq("operator_id", SELF_HOST_USER_ID)
    .maybeSingle();
  if (error) throw new Error(`Failed to load local operator settings: ${error.message}`);
  if (!data) return EMPTY_STATE;
  const publicMetadata = data.public_metadata;
  return {
    publicMetadata:
      publicMetadata && typeof publicMetadata === "object" && !Array.isArray(publicMetadata)
        ? publicMetadata as Record<string, unknown>
        : {},
    updatedAt: typeof data.updated_at === "string" ? data.updated_at : EMPTY_STATE.updatedAt,
    email: typeof data.email === "string" && data.email.trim() ? data.email.trim().toLowerCase() : null,
    displayName: typeof data.display_name === "string" && data.display_name.trim() ? data.display_name.trim() : null,
  };
}

export async function loadLocalOperatorAuthRecord(): Promise<LocalOperatorAuthRecord> {
  const fromEnv = envPasswordHash();
  if (fromEnv) {
    return {
      source: "env",
      email: localOperatorEmail(),
      name: localOperatorName(),
      passwordHash: fromEnv,
    };
  }

  if (!supabaseAdmin) {
    return {
      source: "unconfigured",
      email: null,
      name: null,
      passwordHash: null,
    };
  }

  const { data, error } = await supabaseAdmin
    .from("self_host_operator_settings")
    .select("email,display_name,password_hash")
    .eq("operator_id", SELF_HOST_USER_ID)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to load local operator credentials: ${error.message}`);
  }

  const dbEmail = typeof data?.email === "string" ? data.email.trim().toLowerCase() : "";
  const dbHash = typeof data?.password_hash === "string" ? data.password_hash.trim() : "";
  const dbName = typeof data?.display_name === "string" && data.display_name.trim()
    ? data.display_name.trim()
    : "Operator";

  if (dbEmail && dbHash) {
    return {
      source: "database",
      email: dbEmail,
      name: dbName,
      passwordHash: dbHash,
    };
  }

  return {
    source: "unconfigured",
    email: null,
    name: null,
    passwordHash: null,
  };
}

export async function claimLocalOperatorCredentials(input: {
  email: string;
  name: string;
  passwordHash: string;
}): Promise<ClaimLocalOperatorResult> {
  if (envPasswordHash()) {
    return { claimed: false, reason: "already_configured" };
  }
  if (!supabaseAdmin) {
    throw new Error("Local database is not configured; operator setup cannot be completed.");
  }

  const { data, error } = await supabaseAdmin.rpc("claim_self_host_operator", {
    p_email: input.email.trim().toLowerCase(),
    p_display_name: input.name.trim(),
    p_password_hash: input.passwordHash.trim(),
  });
  if (error) {
    throw new Error(`Failed to save local operator credentials: ${error.message}`);
  }

  return data === true
    ? { claimed: true, reason: "claimed" }
    : { claimed: false, reason: "already_configured" };
}

export async function saveLocalOperatorMetadata(
  publicMetadata: Record<string, unknown>,
): Promise<LocalOperatorState> {
  if (!supabaseAdmin) {
    throw new Error("Local Supabase is not configured; operator settings cannot be saved.");
  }
  const state: LocalOperatorState = {
    publicMetadata,
    updatedAt: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin
    .from("self_host_operator_settings")
    .upsert({
      operator_id: SELF_HOST_USER_ID,
      public_metadata: publicMetadata,
      updated_at: state.updatedAt,
    }, { onConflict: "operator_id" });
  if (error) throw new Error(`Failed to save local operator settings: ${error.message}`);
  return state;
}
