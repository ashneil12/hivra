import { log } from "@/lib/logger";
// The owner's two sleep settings for one agent: "Sleep when idle" (sleep_policy
// full or off) and "Keep awake" (always_on). Nothing here puts an agent to sleep.
// Opting out of sleep (Keep awake on, or Sleep when idle off) does wake an agent
// that is asleep right now: the sweep leaves an opted-out agent alone, so nothing
// else would, and its channels and scheduled jobs would stay stopped.

export const runtime = "nodejs";
// Turning a sleeping agent's settings off wakes it, and that work runs after the answer.
export const maxDuration = 350;

import { after, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { supabaseAdmin } from "@/lib/supabase";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { ensureHivraAgentAwake, MANAGED_WAKE_WORK_BUDGET_MS } from "@/lib/hivra/agent-wake";
import {
  alwaysOnLimitMessage,
  countAlwaysOnAgents,
  loadLadderEntitlement,
} from "@/lib/billing/plan-ladder-entitlement";
import { CARD_TRIAL_KEEP_AWAKE_MESSAGE, isInCardTrial } from "@/lib/billing/card-trial";
import {
  effectiveAlwaysOn,
  effectiveSleepPolicy,
  HOLDER_SLEEP_REQUIRED_MESSAGE,
  isHolderFundedSeat,
} from "@/lib/hivra/seat-funding";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const workDeadlineMs = Date.now() + MANAGED_WAKE_WORK_BUDGET_MS;
  try {
    const { id } = await params;
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 500);
    if (!isSameOriginMutationRequest(req)) return apiError("Same-origin request required.", 403);
    const limited = enforceAuthenticatedRouteRateLimit(req, {
      routeKey: "hivra_agent_sleep_settings",
      userId,
      limit: 30,
      windowMs: 5 * 60_000,
    });
    if (limited) return limited;

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return apiError("Send the settings to change.", 400);

    const patch: { always_on?: boolean; sleep_policy?: "off" | "full" } = {};
    if ("always_on" in body) {
      if (typeof body.always_on !== "boolean") return apiError("Keep awake must be on or off.", 400);
      patch.always_on = body.always_on;
    }
    if ("sleep_policy" in body) {
      if (body.sleep_policy !== "off" && body.sleep_policy !== "full") return apiError("Sleep when idle must be on or off.", 400);
      patch.sleep_policy = body.sleep_policy;
    }
    if (Object.keys(patch).length === 0) return apiError("Send the settings to change.", 400);

    // Seat funding is authoritative per computer. Load it before entitlement or
    // billing reads, and before any write or wake: a holder-funded seat rejects
    // always-on/override attempts before any side effect, while a paid seat
    // keeps every existing control even when its owner separately holds tokens.
    let seatQuery = supabaseAdmin
      .from("hivra_agents")
      .select("id, seat_funding, always_on, sleep_policy")
      .eq("id", id)
      .eq("user_id", userId);
    if (typeof seatQuery.neq === "function") seatQuery = seatQuery.neq("status", "deleted");
    const { data: seat, error: seatError } = await seatQuery.maybeSingle();
    if (seatError) {
      if (["PGRST116", "22P02"].includes(seatError.code)) return apiError("Agent not found", 404);
      return apiError("Could not save this setting.", 503);
    }
    if (!seat) return apiError("Agent not found", 404);
    const holderSeat = isHolderFundedSeat(seat);
    if (holderSeat && (patch.always_on === true || patch.sleep_policy === "off")) {
      return apiError(HOLDER_SLEEP_REQUIRED_MESSAGE, 403, undefined, { reason: "holder_sleep_required" });
    }
    // Valid holder writes are idempotent confirmations. Normalize stale rows so
    // direct pre-admission values cannot linger beside the authoritative seat cohort.
    if (holderSeat) {
      patch.always_on = false;
      patch.sleep_policy = "full";
    }

    // A trial's agents always sleep when idle; that is what keeps the trial cheap.
    if ((patch.always_on === true || patch.sleep_policy === "off") && (await isInCardTrial(userId))) {
      return apiError(CARD_TRIAL_KEEP_AWAKE_MESSAGE, 403, undefined, { reason: "card_trial_sleep_required" });
    }

    // Plans bought on the plan ladder include a set number of agents kept
    // awake. Plans from before the ladder have no such limit.
    const enablingAwake = patch.always_on === true || patch.sleep_policy === "off";
    const ladder = enablingAwake ? await loadLadderEntitlement(userId) : null;
    if (enablingAwake && ladder) {
      const awake = await countAlwaysOnAgents(userId, id);
      if (awake >= ladder.alwaysOnLimit) {
        return apiError(alwaysOnLimitMessage(ladder.name, ladder.alwaysOnLimit), 403, undefined, {
          reason: "always_on_limit",
          alwaysOnLimit: ladder.alwaysOnLimit,
        });
      }
    }

    let updateQuery = supabaseAdmin
      .from("hivra_agents")
      .update(patch)
      .eq("id", id)
      .eq("user_id", userId);
    if (typeof updateQuery.neq === "function") updateQuery = updateQuery.neq("status", "deleted");
    const { data, error } = await updateQuery
      .select("id, always_on, sleep_policy, seat_funding")
      .maybeSingle();
    if (error) {
      if (["PGRST116", "22P02"].includes(error.code)) return apiError("Agent not found", 404);
      return apiError("Could not save this setting.", 503);
    }
    if (!data) return apiError("Agent not found", 404);
    if (enablingAwake && ladder) {
      const postAwake = await countAlwaysOnAgents(userId, id);
      if (postAwake >= ladder.alwaysOnLimit) {
        const revertPatch: Record<string, unknown> = {};
        if ("always_on" in patch) revertPatch.always_on = (seat as { always_on?: boolean }).always_on ?? false;
        if ("sleep_policy" in patch) revertPatch.sleep_policy = (seat as { sleep_policy?: string }).sleep_policy ?? "full";
        const { error: revertErr } = await supabaseAdmin.from("hivra_agents").update(revertPatch).eq("id", id).eq("user_id", userId);
        if (revertErr) {
          log.error("[sleep-settings] failed to revert always-on limit breach", revertErr, { source: "sleep-settings", agentId: id, code: revertErr.code });
        }
        return apiError(alwaysOnLimitMessage(ladder.name, ladder.alwaysOnLimit), 403, undefined, {
          reason: "always_on_limit",
          alwaysOnLimit: ladder.alwaysOnLimit,
        });
      }
    }
    const effective = { always_on: effectiveAlwaysOn(data), sleep_policy: effectiveSleepPolicy(data) };
    if (effective.always_on === true || effective.sleep_policy === "off") {
      // A no-op for an awake agent (one read). The wake itself carries on after the answer.
      try {
        await ensureHivraAgentAwake(String(data.id), {
          trigger: "action",
          waitMs: 0,
          workDeadlineMs,
          onBackground: (work) => after(() => work),
        });
      } catch {
        // The setting is saved; the agent wakes on its next use.
      }
    }
    const response = apiSuccess({ ...effective, seat_funding: data.seat_funding ?? null });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
