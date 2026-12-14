export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 60;

import { NextResponse, type NextRequest } from "next/server";

import { handleBrainMcpRequest } from "@/lib/agent-network/brain-mcp";
import { resolveBrainBackendAdapter } from "@/lib/agent-network/brain-runtime";
import { getOrgBrainConfig } from "@/lib/agent-network/brain-store";
import {
  extractBearerBrainToken,
  verifyBrainAccessToken,
} from "@/lib/agent-network/brain-token";
import {
  AgentNetworkError,
  appendAudit,
  createSupabaseAuthzStore,
} from "@/lib/agent-network/store";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(req: NextRequest) {
  const rl = enforceRateLimit(`brain_mcp_${getIP(req)}`, { limit: 180, windowMs: 60_000 });
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);
  const cl = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > 512 * 1024) return jsonNoStore({ error: "Payload too large" }, 413);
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
    const { adapter } = resolveBrainBackendAdapter(db, config);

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
