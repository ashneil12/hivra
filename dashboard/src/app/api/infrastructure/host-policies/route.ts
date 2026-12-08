import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  DEFAULT_HOST_POLICY_SETTINGS,
  resolveHostPolicy,
  type HostPolicyRecord,
  type HostPolicyRule,
  type HostPolicySettings,
} from "@/lib/infrastructure/host-policies";
import { computeHostFactsHash, renderHostReadmeMarkdown } from "@/lib/infrastructure/host-readme";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import {
  isLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=infrastructure.host_policy */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveUserId(request: NextRequest): Promise<string | null> {
  if (isLocalAuthMode()) {
    const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({
      token: cookieToken,
      secret: requireLocalJwtSecret(),
    });
    return claims?.sub ?? null;
  }
  const session = await auth();
  return session.userId ?? null;
}

function toPolicyRecord(row: Record<string, unknown>): HostPolicyRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    isDefault: Boolean(row.is_default),
    position: typeof row.position === "number" ? row.position : 100,
    matchRules: Array.isArray(row.match_rules) ? (row.match_rules as HostPolicyRule[]) : [],
    settings: {
      ...DEFAULT_HOST_POLICY_SETTINGS,
      ...(row.settings && typeof row.settings === "object" ? (row.settings as Partial<HostPolicySettings>) : {}),
    },
  };
}

async function handleGET(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const { data, error } = await supabaseAdmin
    .from("host_policies")
    .select("id, name, is_default, position, match_rules, settings, created_at, updated_at")
    .eq("user_id", userId)
    .order("position", { ascending: true });
  if (error) { logger.warn("infrastructure.host_policy.list_failed", { source: "infrastructure/host-policies", userId, code: error.code }); return NextResponse.json({ error: "Failed to list host policies." }, { status: 500 }); }

  const policies = (data ?? []).map((r) => toPolicyRecord(r as Record<string, unknown>));
  const hostNodeId = request.nextUrl.searchParams.get("hostNodeId")?.trim();
  if (!hostNodeId) {
    return NextResponse.json({ policies }, { status: 200 });
  }
  if (!UUID_PATTERN.test(hostNodeId)) {
    return NextResponse.json({ error: "Invalid hostNodeId UUID." }, { status: 400 });
  }

  const { data: hostRow, error: hostErr } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id, name, platform, capabilities")
    .eq("id", hostNodeId)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .maybeSingle();
  if (hostErr) { logger.warn("infrastructure.host_policy.host_lookup_failed", { source: "infrastructure/host-policies", userId, code: hostErr.code }); return NextResponse.json({ error: "Failed to load host node." }, { status: 500 }); }
  if (!hostRow) return NextResponse.json({ error: "Host node not found." }, { status: 404 });

  const resolved = resolveHostPolicy(
    { id: String(hostRow.id), platform: typeof hostRow.platform === "string" ? hostRow.platform : null },
    policies,
  );
  const includeReadme = request.nextUrl.searchParams.get("readme") === "1";
  if (!includeReadme) {
    return NextResponse.json({ policies, resolved }, { status: 200 });
  }

  const caps = (hostRow.capabilities && typeof hostRow.capabilities === "object"
    ? hostRow.capabilities
    : {}) as Record<string, unknown>;
  const gpu = caps.gpu && typeof caps.gpu === "object" ? (caps.gpu as { name?: string; vramGb?: number }) : null;
  const facts = {
    name: String(hostRow.name || hostRow.id),
    platform: typeof hostRow.platform === "string" ? hostRow.platform : "linux",
    arch: typeof caps.arch === "string" ? caps.arch : "unknown",
    cpus: typeof caps.cpuCores === "number" ? caps.cpuCores : 1,
    memoryGb: typeof caps.memoryGb === "number" ? caps.memoryGb : 1,
    gpuName: gpu?.name ?? null,
    gpuVramGb: gpu?.vramGb ?? null,
    workspaceRoots: resolved.settings.allowedWorkspaceRoots,
    policyName: resolved.policy?.name ?? "Default",
    policy: resolved.settings,
  };
  return NextResponse.json(
    {
      policies,
      resolved,
      factsHash: computeHostFactsHash(facts),
      readme: renderHostReadmeMarkdown(facts),
    },
    { status: 200 },
  );
}

async function handlePOST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 32_768);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!name) return NextResponse.json({ error: "Policy name is required." }, { status: 400 });
  const isDefault = body.isDefault === true;
  const position = typeof body.position === "number" && Number.isInteger(body.position) ? body.position : 100;
  const matchRules = Array.isArray(body.matchRules) ? body.matchRules.slice(0, 20) : [];
  const settings: HostPolicySettings = {
    ...DEFAULT_HOST_POLICY_SETTINGS,
    ...(body.settings && typeof body.settings === "object" ? (body.settings as Partial<HostPolicySettings>) : {}),
  };

  const { data, error } = await supabaseAdmin
    .from("host_policies")
    .insert({
      user_id: userId,
      name,
      is_default: isDefault,
      position,
      match_rules: matchRules,
      settings,
    })
    .select("id, name, is_default, position, match_rules, settings, created_at")
    .single();
  if (error) { logger.warn("infrastructure.host_policy.create_failed", { source: "infrastructure/host-policies", userId, code: error.code }); return NextResponse.json({ error: "Failed to create host policy." }, { status: 500 }); }

  logger.info("infrastructure.host_policy.created", {
    source: "infrastructure/host-policies",
    userId,
    policyId: data.id,
  });
  return NextResponse.json({ policy: toPolicyRecord(data as Record<string, unknown>) }, { status: 201 });
}

async function handleDELETE(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const id = request.nextUrl.searchParams.get("id")?.trim() || "";
  if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Valid id UUID query parameter is required." }, { status: 400 });

  const { data, error } = await supabaseAdmin
    .from("host_policies")
    .delete()
    .eq("id", id)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) { logger.warn("infrastructure.host_policy.delete_failed", { source: "infrastructure/host-policies", userId, code: error.code }); return NextResponse.json({ error: "Failed to delete host policy." }, { status: 500 }); }
  if (!data) return NextResponse.json({ error: "Host policy not found." }, { status: 404 });

  logger.info("infrastructure.host_policy.deleted", { source: "infrastructure/host-policies", userId, policyId: id });
  return NextResponse.json({ ok: true }, { status: 200 });
}

export async function GET(request: NextRequest) {
  const res = await handleGET(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handlePOST(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function DELETE(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handleDELETE(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
