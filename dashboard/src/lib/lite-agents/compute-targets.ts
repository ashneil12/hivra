import "server-only";

import { resolveHolderPerks } from "@/lib/billing/holder-perks";
import { hostRelayStatus } from "@/lib/infrastructure/host-relay";
import { resolveHostRelayEntitlement } from "@/lib/infrastructure/host-relay-entitlement";
import { isLocalBridgeEnabled } from "@/lib/local-bridge/flag";
import { loadComputers } from "@/lib/local-bridge/store";
import { supabaseAdmin } from "@/lib/supabase";

export interface LiteComputeTarget {
  id: string;
  kind: "home_computer" | "gvisor_sandbox";
  name: string;
  online: boolean;
  status?: string;
}

export interface LiteComputeTargetsResult {
  canUseHomeComputer: boolean;
  canUseCloudSandbox: boolean;
  targets: LiteComputeTarget[];
}

export async function listLiteComputeTargets(ownerId: string): Promise<LiteComputeTargetsResult> {
  const [perks, hostRelay] = await Promise.all([
    resolveHolderPerks(ownerId),
    resolveHostRelayEntitlement(ownerId),
  ]);

  const canUseHomeComputer = hostRelay.allowed && isLocalBridgeEnabled();
  const canUseCloudSandbox = perks.paidPlan !== null;
  const targets: LiteComputeTarget[] = [];

  if (canUseHomeComputer) {
    try {
      const computers = (await loadComputers(ownerId)).filter((c) => !c.revoked_at);
      const statuses = await Promise.all(
        computers.map(async (c) => {
          try {
            const st = await hostRelayStatus(c.id);
            return { id: c.id, name: c.label, online: st.online };
          } catch {
            return { id: c.id, name: c.label, online: false };
          }
        }),
      );
      for (const s of statuses) {
        targets.push({
          id: s.id,
          kind: "home_computer",
          name: s.name,
          online: s.online,
          status: s.online ? "online" : "offline",
        });
      }
    } catch {
      // Keep listing resilient if bridge store or relay is temporarily unavailable.
    }
  }

  if (supabaseAdmin) {
    try {
      const { data: rows } = await supabaseAdmin
        .from("hivra_agents")
        .select("id, name, status")
        .eq("user_id", ownerId)
        .eq("computer_substrate", "gvisor")
        .neq("status", "deleted")
        .order("created_at", { ascending: false })
        .limit(20);

      if (Array.isArray(rows)) {
        for (const row of rows as Array<{ id?: unknown; name?: unknown; status?: unknown }>) {
          if (typeof row.id !== "string" || !row.id) continue;
          const status = typeof row.status === "string" ? row.status : "unknown";
          targets.push({
            id: row.id,
            kind: "gvisor_sandbox",
            name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Linux sandbox",
            online: status === "running",
            status,
          });
        }
      }
    } catch {
      // Non-fatal: return whatever targets were found.
    }
  }

  return { canUseHomeComputer, canUseCloudSandbox, targets };
}
