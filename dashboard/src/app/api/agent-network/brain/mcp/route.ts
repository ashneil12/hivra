export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import {
  createGbrainHttpBrainAdapter,
  createHivraPostgresBrainAdapter,
  type BrainBackendAdapter,
} from "@/lib/agent-network/brain-adapter";
import { handleBrainMcpRequest } from "@/lib/agent-network/brain-mcp";
import { getOrgBrainConfig } from "@/lib/agent-network/brain-store";
import {
  extractBearerBrainToken,
  verifyBrainAccessToken,
} from "@/lib/agent-network/brain-token";
import { isAgentNetworkEnabled } from "@/lib/agent-network/flag";
import {
  AgentNetworkError,
  appendAudit,
  createSupabaseAuthzStore,
} from "@/lib/agent-network/store";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(req: NextRequest) {
  if (!isAgentNetworkEnabled()) {
    return jsonNoStore({ error: "Not found" }, 404);
  }
  if (!supabaseAdmin) {
    return jsonNoStore({ error: "Database not configured" }, 503);
  }

  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) {
    return jsonNoStore({ error: "Missing bearer token" }, 401);
  }

  const verification = verifyBrainAccessToken(token);
  if (!verification.ok) {
    return jsonNoStore({ error: "Invalid bearer token", reason: verification.reason }, 401);
  }

  let rpcBody: unknown;
  try {
    rpcBody = await req.json();
  } catch {
    return jsonNoStore(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      },
      400
    );
  }

  const { orgId, principalId } = verification.claims;
  const db = supabaseAdmin;

  try {
    const config = await getOrgBrainConfig(db, orgId);
    let adapter: BrainBackendAdapter;

    if (config?.backend === "gbrain" && config.gbrainEndpoint) {
      const serverToken =
        process.env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() ||
        (typeof config.gbrainPoolProfile?.bearerToken === "string"
          ? config.gbrainPoolProfile.bearerToken.trim()
          : "");
      if (!serverToken) {
        return jsonNoStore({ error: "gbrain backend credentials are not configured" }, 503);
      }
      adapter = createGbrainHttpBrainAdapter({
        endpoint: config.gbrainEndpoint,
        bearerToken: serverToken,
      });
    } else {
      adapter = createHivraPostgresBrainAdapter(db);
    }

    const response = await handleBrainMcpRequest(rpcBody, {
      orgId,
      principalId,
      authzStore: createSupabaseAuthzStore(db),
      adapter,
      appendAudit: async (entry) => {
        await appendAudit(db, {
          orgId: entry.orgId,
          action: entry.action,
          actorPrincipalId: entry.principalId,
          resource: entry.slug ? `${entry.source}/${entry.slug}` : entry.source,
          decision: entry.allowed ? "allow" : "deny",
          rule: `brain-mcp:${entry.tool}`,
          reason: entry.reason,
          digest: entry.payloadSha256,
          sizeBytes: entry.payloadBytes,
          detail: {
            tool: entry.tool,
            source: entry.source,
            ...(entry.slug ? { slug: entry.slug } : {}),
          },
        });
      },
    });

    return jsonNoStore(response, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return jsonNoStore({ error: err.message }, err.status);
    }
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
