import "server-only";

import { generateKeyPairSync, sign } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { agentKeyProofMessage } from "./agent-key";
import { grantPersonalAgentOrgWrite } from "./brain-consent";
import { handleBrainMcpRequest } from "./brain-mcp";
import { resolveBrainBackendAdapter } from "./brain-runtime";
import {
  consumeBrainNonce,
  getOrgBrainConfig,
  issueBrainNonce,
  registerExternalBrainClient,
} from "./brain-store";
import type { BrainBackend } from "./brain-types";
import {
  appendAudit,
  createSupabaseAuthzStore,
  registerPrincipalKey,
  transitionPrincipal,
} from "./store";

const LITE_AGENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function liteAgentClientLabel(agentId: string): string {
  return `lite-agent:${agentId.toLowerCase()}`;
}

export interface LiteBrainPrincipalResult {
  principalId: string;
  status: "joined" | "suspended" | "left";
}

async function completePrincipalJoinWithEphemeralKey(
  db: SupabaseClient,
  input: { orgId: string; principalId: string; ownerUserId: string; nonce: string },
): Promise<void> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPublicKey = spki.subarray(spki.length - 32).toString("base64url");
  const signature = sign(
    null,
    agentKeyProofMessage({
      orgId: input.orgId,
      principalId: input.principalId,
      nonce: input.nonce,
    }),
    privateKey,
  ).toString("base64url");

  const consumed = await consumeBrainNonce(db, {
    orgId: input.orgId,
    principalId: input.principalId,
    purpose: "join",
    nonce: input.nonce,
  });
  if (!consumed) {
    throw new Error("lite brain join nonce could not be consumed");
  }

  await registerPrincipalKey(db, {
    orgId: input.orgId,
    principalId: input.principalId,
    publicKey: rawPublicKey,
    nonce: input.nonce,
    signature,
    actorUserId: input.ownerUserId,
  });

  await transitionPrincipal(db, {
    orgId: input.orgId,
    principalId: input.principalId,
    to: "joined",
    actorUserId: input.ownerUserId,
  });

  await grantPersonalAgentOrgWrite(db, {
    orgId: input.orgId,
    principalId: input.principalId,
    actorUserId: input.ownerUserId,
  });
}

/**
 * Ensures one revocable personal-org principal exists for a personal Lite Agent.
 * Honors revocation: if the owner suspended or removed the principal in Settings,
 * this returns its revoked state and never auto-rejoins it.
 */
export async function ensureLiteAgentBrainPrincipal(
  db: SupabaseClient,
  input: { orgId: string; ownerUserId: string; agentId: string },
): Promise<LiteBrainPrincipalResult> {
  if (!LITE_AGENT_ID_PATTERN.test(input.agentId)) {
    throw new Error("invalid lite agent id");
  }
  const label = liteAgentClientLabel(input.agentId);

  const { data: existingClient, error: clientError } = await db
    .from("hivra_brain_external_clients")
    .select("principal_id")
    .eq("org_id", input.orgId)
    .eq("user_id", input.ownerUserId)
    .eq("client_kind", "custom_app")
    .eq("label", label)
    .maybeSingle();

  if (clientError) {
    throw new Error(`failed to look up lite agent brain client: ${clientError.message}`);
  }

  if (existingClient?.principal_id) {
    const principalId = String(existingClient.principal_id);
    const { data: principal, error: principalError } = await db
      .from("hivra_principals")
      .select("id, state")
      .eq("org_id", input.orgId)
      .eq("id", principalId)
      .maybeSingle();

    if (principalError) {
      throw new Error(`failed to verify lite agent principal: ${principalError.message}`);
    }

    if (principal?.state === "joined") {
      return { principalId, status: "joined" };
    }
    if (principal?.state === "suspended") {
      return { principalId, status: "suspended" };
    }
    if (principal?.state === "left") {
      return { principalId, status: "left" };
    }
    if (principal?.state === "pending") {
      const issued = await issueBrainNonce(db, {
        orgId: input.orgId,
        principalId,
        purpose: "join",
      });
      await completePrincipalJoinWithEphemeralKey(db, {
        orgId: input.orgId,
        principalId,
        ownerUserId: input.ownerUserId,
        nonce: issued.nonce,
      });
      return { principalId, status: "joined" };
    }
  }

  const registered = await registerExternalBrainClient(db, {
    orgId: input.orgId,
    ownerUserId: input.ownerUserId,
    label,
    clientKind: "custom_app",
  });

  await completePrincipalJoinWithEphemeralKey(db, {
    orgId: input.orgId,
    principalId: registered.principalId,
    ownerUserId: input.ownerUserId,
    nonce: registered.nonce,
  });

  return { principalId: registered.principalId, status: "joined" };
}

async function isOrgSharedMemoryActive(db: SupabaseClient, orgId: string): Promise<boolean> {
  const { data: settings, error } = await db
    .from("hivra_org_settings")
    .select("network_enabled, paused")
    .eq("org_id", orgId)
    .is("valid_to_revision", null)
    .maybeSingle();

  if (error || !settings) return false;
  return settings.network_enabled === true && settings.paused === false;
}

/**
 * Returns the active Shared Memory backend for a user's personal org,
 * or null if the user has not opted into Shared Memory (or paused/opted out).
 */
export async function resolveUserSharedMemoryBackend(
  db: SupabaseClient,
  ownerUserId: string,
): Promise<BrainBackend | null> {
  const { data: org, error } = await db
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", ownerUserId)
    .maybeSingle();

  if (error || !org?.id) return null;
  const orgId = String(org.id);
  const [config, active] = await Promise.all([
    getOrgBrainConfig(db, orgId),
    isOrgSharedMemoryActive(db, orgId),
  ]);
  if (!active || !config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt !== null) {
    return null;
  }
  return config.backend === "gbrain" && config.gbrainEndpoint ? "gbrain" : "hivra_pg";
}

export interface LiteBrainBridgeResult {
  optedIn: boolean;
  revoked?: boolean;
  backend: BrainBackend | null;
  rpc: Awaited<ReturnType<typeof handleBrainMcpRequest>> | null;
}

export async function handleLiteBrainBridgeCall(
  db: SupabaseClient,
  input: {
    ownerUserId: string;
    agentId: string;
    rpcBody: unknown;
  },
): Promise<LiteBrainBridgeResult> {
  const { data: org, error: orgError } = await db
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", input.ownerUserId)
    .maybeSingle();

  if (orgError) {
    throw new Error(`failed to look up personal organization: ${orgError.message}`);
  }
  if (!org?.id) {
    return { optedIn: false, backend: null, rpc: null };
  }

  const orgId = String(org.id);
  const [config, active] = await Promise.all([
    getOrgBrainConfig(db, orgId),
    isOrgSharedMemoryActive(db, orgId),
  ]);
  if (!active || !config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt !== null) {
    return { optedIn: false, backend: null, rpc: null };
  }

  const principal = await ensureLiteAgentBrainPrincipal(db, {
    orgId,
    ownerUserId: input.ownerUserId,
    agentId: input.agentId,
  });
  if (principal.status !== "joined") {
    return {
      optedIn: false,
      revoked: true,
      backend: config.backend,
      rpc: null,
    };
  }

  const { backend, adapter } = resolveBrainBackendAdapter(db, config);
  const rpc = await handleBrainMcpRequest(input.rpcBody, {
    orgId,
    principalId: principal.principalId,
    authzStore: createSupabaseAuthzStore(db),
    adapter,
    appendAudit: async (entry) => {
      await appendAudit(db, {
        orgId: entry.orgId,
        action: entry.action,
        actorPrincipalId: entry.principalId,
        resource: entry.slug ? `${entry.source}/${entry.slug}` : entry.source,
        decision: entry.allowed ? "allow" : "deny",
        rule: `lite-brain-mcp:${entry.tool}`,
        reason: entry.reason,
        digest: entry.payloadSha256,
        sizeBytes: entry.payloadBytes,
        detail: {
          tool: entry.tool,
          source: entry.source,
          liteAgentId: input.agentId,
          ...(entry.slug ? { slug: entry.slug } : {}),
        },
      });
    },
  });

  return { optedIn: true, backend, rpc };
}
