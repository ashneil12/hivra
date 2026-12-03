import "server-only";

import { supabaseAdmin } from "@/lib/supabase";

/** Hard cap on the stored blob so one account can't bloat every box's USER.md. */
export const MAX_ACCOUNT_MEMORY_LEN = 4000;

/**
 * Strict read of account-level shared memory for user-facing editor routes.
 * Throws if the DB client is unavailable or the query errors so the UI never
 * mistakes a transient DB failure for an empty memory blob.
 */
export async function getAccountMemoryStrict(userId: string): Promise<string> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  if (!userId) throw new Error("Missing userId");
  const { data, error } = await supabaseAdmin
    .from("user_memory")
    .select("content")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message || "Failed to load account memory");
  if (!data) return "";
  return typeof data.content === "string" ? data.content : "";
}

/**
 * The user's account-level shared memory, or "" if there is no row, no DB
 * client, or the read fails. Never throws — bootstrap folds treat "" as
 * "no shared memory" and seed the box without blocking provisioning.
 */
export async function getAccountMemory(userId: string): Promise<string> {
  if (!supabaseAdmin || !userId) return "";
  try {
    return await getAccountMemoryStrict(userId);
  } catch {
    return "";
  }
}

/**
 * Upsert the user's account-level shared memory. Trims and clamps to
 * MAX_ACCOUNT_MEMORY_LEN before storing and returns the canonical stored value.
 */
export async function setAccountMemory(userId: string, content: string): Promise<string> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  if (!userId) throw new Error("Missing userId");
  const clamped = (content || "").trim().slice(0, MAX_ACCOUNT_MEMORY_LEN);
  const { error } = await supabaseAdmin
    .from("user_memory")
    .upsert(
      { user_id: userId, content: clamped, updated_at: new Date().toISOString() },
      { onConflict: "user_id" },
    );
  if (error) throw new Error(error.message);
  return clamped;
}
