import "server-only";

import { computerKindLabel, linkTarget, type LinkRow } from "@/lib/agent-links/eligibility";
import { resolveHolderPerks } from "@/lib/billing/holder-perks";
import { hostRelayStatus } from "@/lib/infrastructure/host-relay";
import { resolveHostRelayEntitlement } from "@/lib/infrastructure/host-relay-entitlement";
import { isLocalBridgeEnabled } from "@/lib/local-bridge/flag";
import { loadComputers } from "@/lib/local-bridge/store";
import { supabaseAdmin } from "@/lib/supabase";

export interface LiteComputeTarget {
  id: string;
  kind: "home_computer" | "gvisor_sandbox" | "cloud_computer";
  name: string;
  label?: string;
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
          label: "Home computer",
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
        .select(
          "id, name, type, status, computer_profile, computer_substrate, infrastructure_binding_token_enforced, sleep_state",
        )
        .eq("user_id", ownerId)
        .neq("status", "deleted")
        .order("created_at", { ascending: false })
        .limit(30);

      if (Array.isArray(rows)) {
        for (const raw of rows as Array<Record<string, unknown>>) {
          if (typeof raw.id !== "string" || !raw.id) continue;
          const row: LinkRow = {
            id: raw.id,
            name: typeof raw.name === "string" ? raw.name : null,
            type: typeof raw.type === "string" ? raw.type : null,
            status: typeof raw.status === "string" ? raw.status : null,
            computer_profile: typeof raw.computer_profile === "string" ? raw.computer_profile : null,
            computer_substrate: typeof raw.computer_substrate === "string" ? raw.computer_substrate : null,
            infrastructure_binding_token_enforced:
              typeof raw.infrastructure_binding_token_enforced === "boolean"
                ? raw.infrastructure_binding_token_enforced
                : null,
          };
          const side = linkTarget(row);
          if (!side.ok) continue;
          const status = row.status ?? "unknown";
          const fallbackName = side.lane === "gvisor" ? "Linux sandbox" : computerKindLabel(row);
          const name = row.name && row.name.trim() ? row.name.trim() : fallbackName;
          targets.push({
            id: row.id,
            kind: side.lane === "gvisor" ? "gvisor_sandbox" : "cloud_computer",
            name,
            label: side.lane === "gvisor" ? "gVisor sandbox" : computerKindLabel(row),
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
