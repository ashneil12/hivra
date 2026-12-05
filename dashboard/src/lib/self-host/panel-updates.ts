import "server-only";

import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { SELF_HOST_USER_ID } from "./config";

export const PANEL_VERSION_PATTERN = /^[0-9A-Za-z._-]{1,64}$/;
export const STALE_RUNNING_MS = 30 * 60 * 1000;

export const BackupScheduleSchema = z
  .object({
    frequency: z.enum(["daily", "weekly"]),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM in 24-hour UTC."),
    weekday: z.number().int().min(0).max(6).nullable().default(null),
    keep: z.number().int().min(1).max(365),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.frequency === "weekly" && val.weekday === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["weekday"],
        message: "Weekday (0-6) is required for weekly backups.",
      });
    }
  });

export type BackupSchedule = z.infer<typeof BackupScheduleSchema>;

export const DEFAULT_BACKUP_SCHEDULE: BackupSchedule = {
  frequency: "daily",
  time: "03:17",
  weekday: null,
  keep: 14,
};

export interface PanelUpdateRecord {
  id: string;
  from_version: string;
  target_version: string;
  status: "requested" | "running" | "succeeded" | "failed";
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  error_message: string | null;
}

export function isValidPanelVersion(version: string): boolean {
  return PANEL_VERSION_PATTERN.test(version.trim());
}

export async function listPanelUpdates(limit = 20): Promise<PanelUpdateRecord[]> {
  if (!supabaseAdmin) return [];
  const { data, error } = await supabaseAdmin
    .from("self_host_panel_updates")
    .select("id,from_version,target_version,status,requested_at,started_at,finished_at,error_message")
    .order("requested_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Failed to load panel updates: ${error.message}`);
  return (data ?? []) as PanelUpdateRecord[];
}

export async function requestPanelUpdate(input: {
  fromVersion: string;
  targetVersion: string;
  nowMs?: number;
}): Promise<PanelUpdateRecord> {
  if (!supabaseAdmin) throw new Error("Database is unavailable.");
  const fromVersion = input.fromVersion.trim() || "unknown";
  const targetVersion = input.targetVersion.trim();
  if (!isValidPanelVersion(targetVersion)) {
    throw new Error("Invalid target version format.");
  }

  const now = input.nowMs ?? Date.now();
  const staleCutoff = new Date(now - STALE_RUNNING_MS).toISOString();

  const { error: staleErr } = await supabaseAdmin
    .from("self_host_panel_updates")
    .update({
      status: "failed",
      finished_at: new Date(now).toISOString(),
      error_message: "Timed out waiting for host updater.",
    })
    .eq("status", "running")
    .lt("started_at", staleCutoff);
  if (staleErr) {
    throw new Error(`Failed to expire stale panel updates: ${staleErr.message}`);
  }

  const { data: active, error: activeError } = await supabaseAdmin
    .from("self_host_panel_updates")
    .select("id,status")
    .in("status", ["requested", "running"])
    .limit(1);
  if (activeError) throw new Error(`Failed to check active updates: ${activeError.message}`);
  if (active && active.length > 0) {
    throw new Error("An update is already queued or in progress.");
  }

  const { data, error } = await supabaseAdmin
    .from("self_host_panel_updates")
    .insert({
      from_version: fromVersion,
      target_version: targetVersion,
      status: "requested",
    })
    .select("id,from_version,target_version,status,requested_at,started_at,finished_at,error_message")
    .single();
  if (error || !data) {
    throw new Error(`Failed to queue panel update: ${error?.message || "unknown error"}`);
  }
  return data as PanelUpdateRecord;
}

export async function getBackupSchedule(): Promise<BackupSchedule> {
  if (!supabaseAdmin) return DEFAULT_BACKUP_SCHEDULE;
  const { data, error } = await supabaseAdmin
    .from("self_host_operator_settings")
    .select("backup_schedule")
    .eq("operator_id", SELF_HOST_USER_ID)
    .maybeSingle();
  if (error) throw new Error(`Failed to load backup schedule: ${error.message}`);
  const parsed = BackupScheduleSchema.safeParse(data?.backup_schedule);
  return parsed.success ? parsed.data : DEFAULT_BACKUP_SCHEDULE;
}

export async function saveBackupSchedule(schedule: BackupSchedule): Promise<BackupSchedule> {
  if (!supabaseAdmin) throw new Error("Database is unavailable.");
  const validated = BackupScheduleSchema.parse(schedule);
  const { error } = await supabaseAdmin
    .from("self_host_operator_settings")
    .upsert(
      {
        operator_id: SELF_HOST_USER_ID,
        backup_schedule: validated,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "operator_id" },
    );
  if (error) throw new Error(`Failed to save backup schedule: ${error.message}`);
  return validated;
}
