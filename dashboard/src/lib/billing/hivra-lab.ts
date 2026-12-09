import "server-only";

import { resolveHolderPerks } from "@/lib/billing/holder-perks";
import { supabaseAdmin } from "@/lib/supabase";

export interface HivraLabPreviewItem {
  id: string;
  name: string;
  status: "Private preview";
  summary: string;
}

export const HIVRA_LAB_PREVIEWS: readonly HivraLabPreviewItem[] = [
  {
    id: "omarchy-desktop",
    name: "Omarchy desktop",
    status: "Private preview",
    summary: "An Arch-based Linux desktop you open in your browser with full window controls.",
  },
  {
    id: "windows-proxmox",
    name: "Windows guest on your own Proxmox",
    status: "Private preview",
    summary: "Run a Windows desktop computer on Proxmox hardware you own and control.",
  },
  {
    id: "macos-alpha",
    name: "macOS desktop app",
    status: "Private preview",
    summary: "Native macOS shell for watching and stepping into your agents without opening a browser.",
  },
] as const;

export interface HivraLabStatus {
  eligible: boolean;
  enabled: boolean;
  enrolledAt: string | null;
  previews: readonly HivraLabPreviewItem[];
}

export async function resolveHivraLabStatus(userId: string): Promise<HivraLabStatus> {
  const perks = await resolveHolderPerks(userId);
  const eligible = perks.hivraLabEligible;

  let enabled = false;
  let enrolledAt: string | null = null;
  if (supabaseAdmin && eligible) {
    try {
      const { data, error } = await supabaseAdmin
        .from("hivra_lab_enrollments")
        .select("enabled, enrolled_at")
        .eq("user_id", userId)
        .maybeSingle();
      if (!error) {
        const row = data as { enabled?: boolean; enrolled_at?: string | null } | null;
        if (row) {
          enabled = row.enabled === true;
          enrolledAt = enabled ? (row.enrolled_at ?? null) : null;
        }
      }
    } catch {
      // Missing table or read error: default to opted out.
    }
  }

  return {
    eligible,
    enabled: eligible && enabled,
    enrolledAt: eligible && enabled ? enrolledAt : null,
    previews: HIVRA_LAB_PREVIEWS,
  };
}

export async function setHivraLabOptIn(userId: string, enabled: boolean): Promise<HivraLabStatus> {
  const perks = await resolveHolderPerks(userId);
  if (!perks.hivraLabEligible) {
    return {
      eligible: false,
      enabled: false,
      enrolledAt: null,
      previews: HIVRA_LAB_PREVIEWS,
    };
  }

  if (!supabaseAdmin) {
    throw new Error("Could not save Hivra Lab preference");
  }
  const now = new Date().toISOString();
  const enrolledAt = enabled ? now : null;
  const { error } = await supabaseAdmin
    .from("hivra_lab_enrollments")
    .upsert(
      {
        user_id: userId,
        enabled,
        enrolled_at: enrolledAt,
        updated_at: now,
      },
      { onConflict: "user_id" },
    );
  if (error) {
    throw new Error("Could not save Hivra Lab preference");
  }

  return {
    eligible: true,
    enabled,
    enrolledAt: enabled ? now : null,
    previews: HIVRA_LAB_PREVIEWS,
  };
}
