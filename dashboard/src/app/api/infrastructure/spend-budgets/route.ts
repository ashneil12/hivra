import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { evaluateSpendCircuitBreaker } from "@/lib/agents/spend-breaker";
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
/** @hivra-audit audited event=infrastructure.spend_budget */

const VALID_SCOPE_TYPES = new Set(["user", "agent", "host", "computer"]);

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

async function handleGET(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const { data, error } = await supabaseAdmin
    .from("agent_spend_budgets")
    .select("id, scope_type, scope_id, window_period, max_usd, max_tokens, max_wall_seconds, used_usd, used_tokens, used_wall_seconds, halted_at, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(100);
  if (error) {
    logger.warn("infrastructure.spend_budget.list_failed", {
      source: "infrastructure/spend-budgets",
      userId,
      code: error.code,
    });
    return NextResponse.json({ error: "Failed to load spend budgets." }, { status: 500 });
  }

  const budgets = (data ?? []).map((row) => ({
    ...row,
    evaluation: evaluateSpendCircuitBreaker(
      {
        maxUsd: row.max_usd !== null ? Number(row.max_usd) : null,
        maxTokens: row.max_tokens !== null ? Number(row.max_tokens) : null,
        maxWallSeconds: row.max_wall_seconds !== null ? Number(row.max_wall_seconds) : null,
      },
      {
        usedUsd: Number(row.used_usd ?? 0),
        usedTokens: Number(row.used_tokens ?? 0),
        usedWallSeconds: Number(row.used_wall_seconds ?? 0),
      },
    ),
  }));

  return NextResponse.json({ budgets }, { status: 200 });
}

async function handlePOST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 16_384);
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

  const scopeType = typeof body.scopeType === "string" ? body.scopeType.trim() : "user";
  const scopeId = typeof body.scopeId === "string" && body.scopeId.trim() ? body.scopeId.trim().slice(0, 128) : userId;
  const windowPeriod = typeof body.windowPeriod === "string" && body.windowPeriod.trim()
    ? body.windowPeriod.trim().slice(0, 32)
    : new Date().toISOString().slice(0, 10);

  if (!VALID_SCOPE_TYPES.has(scopeType)) {
    return NextResponse.json({ error: "scopeType must be user, agent, host, or computer." }, { status: 400 });
  }

  const parseOptionalPositiveLimit = (
    v: unknown,
    field: string,
  ): { ok: true; value: number | null } | { ok: false; error: string } => {
    if (v === undefined || v === null) return { ok: true, value: null };
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      return { ok: false, error: `${field} must be a positive number.` };
    }
    return { ok: true, value: v };
  };
  const nonNeg = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;

  const parsedMaxUsd = parseOptionalPositiveLimit(body.maxUsd, "maxUsd");
  if (!parsedMaxUsd.ok) {
    return NextResponse.json({ error: parsedMaxUsd.error }, { status: 400 });
  }
  const parsedMaxTokens = parseOptionalPositiveLimit(body.maxTokens, "maxTokens");
  if (!parsedMaxTokens.ok) {
    return NextResponse.json({ error: parsedMaxTokens.error }, { status: 400 });
  }
  const parsedMaxWallSeconds = parseOptionalPositiveLimit(body.maxWallSeconds, "maxWallSeconds");
  if (!parsedMaxWallSeconds.ok) {
    return NextResponse.json({ error: parsedMaxWallSeconds.error }, { status: 400 });
  }

  const { data: existingBudget, error: existingBudgetError } = await supabaseAdmin
    .from("agent_spend_budgets")
    .select("used_usd, used_tokens, used_wall_seconds, halted_at")
    .eq("user_id", userId)
    .eq("scope_type", scopeType)
    .eq("scope_id", scopeId)
    .eq("window_period", windowPeriod)
    .maybeSingle();
  if (existingBudgetError) {
    return NextResponse.json({ error: "Failed to load current spend budget." }, { status: 500 });
  }

  const maxUsd = parsedMaxUsd.value;
  const maxTokens = parsedMaxTokens.value;
  const maxWallSeconds = parsedMaxWallSeconds.value;
  const existingUsedUsd = nonNeg(existingBudget?.used_usd != null ? Number(existingBudget.used_usd) : 0);
  const existingUsedTokens = Math.floor(nonNeg(existingBudget?.used_tokens != null ? Number(existingBudget.used_tokens) : 0));
  const existingUsedWallSeconds = Math.floor(nonNeg(existingBudget?.used_wall_seconds != null ? Number(existingBudget.used_wall_seconds) : 0));
  const usedUsd = body.usedUsd !== undefined ? Math.max(existingUsedUsd, nonNeg(body.usedUsd)) : existingUsedUsd;
  const usedTokens = body.usedTokens !== undefined ? Math.max(existingUsedTokens, Math.floor(nonNeg(body.usedTokens))) : existingUsedTokens;
  const usedWallSeconds = body.usedWallSeconds !== undefined ? Math.max(existingUsedWallSeconds, Math.floor(nonNeg(body.usedWallSeconds))) : existingUsedWallSeconds;

  const evaluation = evaluateSpendCircuitBreaker(
    { maxUsd, maxTokens, maxWallSeconds },
    { usedUsd, usedTokens, usedWallSeconds },
  );

  const { data, error } = await supabaseAdmin
    .from("agent_spend_budgets")
    .upsert(
      {
        user_id: userId,
        scope_type: scopeType,
        scope_id: scopeId,
        window_period: windowPeriod,
        max_usd: maxUsd,
        max_tokens: maxTokens !== null ? Math.floor(maxTokens) : null,
        max_wall_seconds: maxWallSeconds !== null ? Math.floor(maxWallSeconds) : null,
        used_usd: usedUsd,
        used_tokens: usedTokens,
        used_wall_seconds: usedWallSeconds,
        halted_at: evaluation.action === "halt" ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,scope_type,scope_id,window_period" },
    )
    .select("id, scope_type, scope_id, window_period, max_usd, max_tokens, max_wall_seconds, used_usd, used_tokens, used_wall_seconds, halted_at")
    .single();
  if (error) {
    logger.warn("infrastructure.spend_budget.upsert_failed", {
      source: "infrastructure/spend-budgets",
      userId,
      code: error.code,
    });
    return NextResponse.json({ error: "Failed to save spend budget." }, { status: 500 });
  }

  logger.info("infrastructure.spend_budget.upsert", {
    source: "infrastructure/spend-budgets",
    userId,
    budgetId: data.id,
    action: evaluation.action,
  });
  return NextResponse.json({ budget: data, evaluation }, { status: 200 });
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
