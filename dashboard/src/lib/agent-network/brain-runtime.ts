import type { SupabaseClient } from "@supabase/supabase-js";

import {
  createGbrainHttpBrainAdapter,
  createHivraPostgresBrainAdapter,
  type BrainBackendAdapter,
} from "./brain-adapter";
import type { BrainBackend, OrgBrainConfig } from "./brain-types";
import { AgentNetworkError } from "./store";

export interface ResolvedBrainBackend {
  backend: BrainBackend;
  adapter: BrainBackendAdapter;
}

/**
 * Resolves the live Brain backend adapter for an organization from its
 * `hivra_org_brain_config` row. Shared by `/api/agent-network/brain/mcp` and
 * `/api/internal/lite-brain` so external agents, cloud VMs, and personal Lite
 * Agents switch between Tier A (Postgres) and Tier B (gbrain) identically.
 */
export function resolveBrainBackendAdapter(
  db: SupabaseClient,
  config: OrgBrainConfig | null,
  env: Record<string, string | undefined> = process.env,
): ResolvedBrainBackend {
  if (config?.backend === "gbrain" && config.gbrainEndpoint) {
    const serverToken =
      env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() ||
      (typeof config.gbrainPoolProfile?.bearerToken === "string"
        ? config.gbrainPoolProfile.bearerToken.trim()
        : "");
    if (!serverToken) {
      throw new AgentNetworkError("gbrain backend credentials are not configured", 503);
    }
    return {
      backend: "gbrain",
      adapter: createGbrainHttpBrainAdapter({
        endpoint: config.gbrainEndpoint,
        bearerToken: serverToken,
        overlayDb: db,
      }),
    };
  }
  return {
    backend: "hivra_pg",
    adapter: createHivraPostgresBrainAdapter(db),
  };
}
