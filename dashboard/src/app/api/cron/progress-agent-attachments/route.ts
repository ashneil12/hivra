import { NextRequest } from "next/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import { verifyBearerHeader } from "@/lib/bearer-auth";
import { log } from "@/lib/logger";
import { createAttachmentLifecycleStore } from "@/lib/agent-computers/attachment-lifecycle-store";
import { progressAttachmentWork, type AttachmentWorkProgress } from "@/lib/agent-computers/attachment-worker";
import { runByHostWithConcurrency } from "@/lib/recovery/host-concurrency";

/**
 * The attach worker (design 5.5): every minute, one pass over each open attach
 * step, least recently tried first (so held steps never starve a newer one):
 * claim to staging to activation to "Chat is ready", and each Change access
 * and Remove. A step whose computer stopped, or is being deleted, lets the
 * computer go and waits for it (T3). The database's compare-and-swaps make an
 * overlapping pass safe; a pass only observes what another already started.
 * Canary only: elsewhere it does nothing.
 *
 * Schedule: every minute via vercel.json.
 */
export const dynamic = "force-dynamic";

// An activation runs the enforcement probe and waits for Chat and the gateway;
// a Remove sweeps the disk. The pass has one deadline, 20 s inside the
// function's limit: each item starts a host step only if that step's own
// worst case fits before it, so a pass is never killed with a step half done.
export const maxDuration = 800;
const DEADLINE_MS = (maxDuration - 20) * 1000;
const MAX_ITEMS = 5;

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    log.error("CRON_SECRET is not configured; refusing to run", new Error("CRON_SECRET missing"), {
      source: "progress-agent-attachments", route: "/api/cron/progress-agent-attachments", method: "GET",
      failureType: "cron_secret_missing",
    });
    return apiError("Cron secret is not configured", 500);
  }
  if (!verifyBearerHeader(req, cronSecret)) return apiError("Unauthorized", 401);
  const deadline = Date.now() + DEADLINE_MS;
  try {
    const work = await createAttachmentLifecycleStore().listWork(MAX_ITEMS);
    const resultSlots: Array<AttachmentWorkProgress | undefined> = new Array(work.length);
    await runByHostWithConcurrency(
      work.map((item, index) => ({ item, index })),
      ({ item }) => item.ownerId,
      async ({ item, index }) => {
        if (Date.now() >= deadline) return;
        try {
          resultSlots[index] = await progressAttachmentWork(item, { deadline });
        } catch (error) {
          log.error("attached agent step threw", error, {
            source: "progress-agent-attachments",
            route: "/api/cron/progress-agent-attachments",
            failureType: "attachment_step_threw",
            kind: item.kind,
            id: item.id,
          });
          resultSlots[index] = { kind: item.kind, id: item.id, state: "held", reason: "worker_error" };
        }
      },
      { perHostConcurrency: 2, maxGlobalConcurrency: 8, shouldStop: () => Date.now() >= deadline },
    );
    const results = resultSlots.filter((entry): entry is AttachmentWorkProgress => entry !== undefined);
    const held = results.filter((result) => result.state === "held");
    if (held.length) {
      log.warn("attached agent steps held", { source: "progress-agent-attachments", route: "/api/cron/progress-agent-attachments",
        failureType: "attachment_steps_held", held: held.map((result) => ({ kind: result.kind, id: result.id, reason: result.reason })) });
    }
    return apiSuccess({ enabled: true, open: work.length, results });
  } catch (error) {
    return apiError("Attach worker could not read its work", 503, undefined, undefined, {
      route: "/api/cron/progress-agent-attachments", method: "GET", failureType: "attachment_worker_unavailable",
      metadata: { errorName: error instanceof Error ? error.name : typeof error } });
  }
}
