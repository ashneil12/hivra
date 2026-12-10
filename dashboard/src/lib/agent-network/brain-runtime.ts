import type { SupabaseClient } from "@supabase/supabase-js";

import {
  createGbrainHttpBrainAdapter,
  createHivraPostgresBrainAdapter,
  type BrainBackendAdapter,
} from "./brain-adapter";
import {
  isExactManagedGbrainEndpointForOrg,
  resolveStoredGbrainBearerToken,
} from "./brain-gbrain-credentials";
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
    const orgToken = resolveStoredGbrainBearerToken(config.gbrainPoolProfile);
    const hostingMode =
      typeof config.gbrainPoolProfile?.hostingMode === "string"
        ? config.gbrainPoolProfile.hostingMode
        : null;
    const rawManagedEndpoint = env.HIVRA_GBRAIN_MANAGED_ENDPOINT?.trim() ?? "";
    const managedOrigin = (() => {
      if (!rawManagedEndpoint) return null;
      try {
        return new URL(rawManagedEndpoint).origin;
      } catch {
        return "__invalid__";
      }
    })();
    const parsedEndpoint = (() => {
      try {
        return new URL(config.gbrainEndpoint);
      } catch {
        return null;
      }
    })();
    const endpointSafeForPlatformToken = (() => {
      if (!parsedEndpoint || !managedOrigin) return false;
      if (parsedEndpoint.username || parsedEndpoint.password || parsedEndpoint.search || parsedEndpoint.hash) {
        return false;
      }
      if (parsedEndpoint.origin !== managedOrigin) return false;
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(parsedEndpoint.pathname).toLowerCase();
      } catch {
        return false;
      }
      if (decodedPath.includes("/orgs/")) {
        return isExactManagedGbrainEndpointForOrg(config.gbrainEndpoint, config.orgId, env);
      }
      return true;
    })();
    // Never forward the platform-wide HIVRA_GBRAIN_BEARER_TOKEN to BYO/user-controlled or cross-tenant endpoints.
    const mayUsePlatformToken =
      hostingMode === "managed_pool" && endpointSafeForPlatformToken;
    const serverToken =
      orgToken ||
      (mayUsePlatformToken ? env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() : "");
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
