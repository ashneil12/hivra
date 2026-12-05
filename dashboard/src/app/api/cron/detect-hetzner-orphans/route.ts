import { NextRequest } from "next/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import { verifyBearerHeader } from "@/lib/bearer-auth";
import { log } from "@/lib/logger";
import { reportOpsEvent } from "@/lib/ops-events";
import { runHetznerOrphanSweep } from "@/lib/recovery/hetzner-orphan-detection";

/**
 * Cron-triggered detect-only sweep for hermes-deploy Hetzner servers that no live
 * row points at (F090). See src/lib/recovery/hetzner-orphan-detection.ts.
 *
 * This route never deletes a server or a row. It reports each orphan to the ops
 * feed so a person can check it in the Hetzner console and remove it.
 *
 * Schedule: daily via vercel.json. A leaked server bills until someone acts, and
 * the two-hour age floor means a daily look is enough.
 *
 * Gate: HETZNER_ORPHAN_SWEEP_ENABLED="true" turns the sweep on; default off, so
 * merging does not start provider reads or alerts.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const ROUTE = "/api/cron/detect-hetzner-orphans";
/** ops-events keeps at most 25 array items, so each alert carries one batch. */
const ORPHAN_ALERT_BATCH_SIZE = 25;

function sweepEnabled(): boolean {
  const v = process.env.HETZNER_ORPHAN_SWEEP_ENABLED?.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    log.error(
      "CRON_SECRET is not configured; refusing to run",
      new Error("CRON_SECRET missing"),
      {
        source: "detect-hetzner-orphans",
        route: ROUTE,
        method: "GET",
        failureType: "cron_secret_missing",
      },
    );
    return apiError("Cron secret is not configured", 500);
  }
  if (!verifyBearerHeader(req, cronSecret)) {
    return apiError("Unauthorized", 401);
  }

  if (!sweepEnabled()) {
    return apiSuccess({
      skipped: "hetzner_orphan_sweep_disabled",
      serversScanned: 0,
      liveServers: 0,
      youngServers: 0,
      orphans: [],
    });
  }

  try {
    const summary = await runHetznerOrphanSweep();

    const count = summary.orphans.length;
    const batches = Math.ceil(count / ORPHAN_ALERT_BATCH_SIZE);
    const BATCH_CONCURRENCY = 4;
    for (let start = 0; start < batches; start += BATCH_CONCURRENCY) {
      const slice = Array.from(
        { length: Math.min(BATCH_CONCURRENCY, batches - start) },
        (_, offset) => start + offset,
      );
      await Promise.all(
        slice.map((batch) => {
          const orphans = summary.orphans.slice(
            batch * ORPHAN_ALERT_BATCH_SIZE,
            (batch + 1) * ORPHAN_ALERT_BATCH_SIZE,
          );
          const batchLabel = batches > 1 ? ` (batch ${batch + 1} of ${batches})` : "";
          return reportOpsEvent({
            source: "synthetic.hetzner-orphan-server",
            severity: "warn",
            title: `Hetzner hermes-deploy servers with no live row: ${count}${batchLabel}`,
            message:
              `detect-hetzner-orphans found ${count} hermes-deploy server(s) that no live instance or host ` +
              `row points at. Nothing was deleted. Each one bills until it is removed: check it in the ` +
              `Hetzner console and delete it by hand if it is not an intended server.`,
            route: ROUTE,
            metadata: {
              orphan_count: count,
              servers_scanned: summary.serversScanned,
              batch: batch + 1,
              batches,
              orphans: orphans.map((orphan) => ({
                server_id: orphan.serverId,
                age_hours: orphan.ageHours,
                reason: orphan.reason,
                instance_id: orphan.instanceId,
              })),
            },
          });
        }),
      );
    }

    return apiSuccess(summary);
  } catch (err) {
    log.error("hetzner orphan sweep failed", err, {
      source: "detect-hetzner-orphans",
      route: ROUTE,
      method: "GET",
      failureType: "hetzner_orphan_sweep_failed",
    });
    const message = err instanceof Error ? err.message : "Hetzner orphan sweep failed";
    return apiError(message, 500);
  }
}
