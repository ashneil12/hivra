/**
 * Cron: cold-storage retention sweep.
 *
 * Two passes per run (per docs/cold-storage-orchestration.md §5):
 *
 *   A) Mark eligible cold_archived rows as pending_deletion, setting
 *      scheduled_deletion_at = max(archived_at + retention, now + graceDays).
 *
 *   B) Purge rows whose scheduled_deletion_at has passed via purgeArchive()
 *      (moves to trash/<id>-<ts>/ on the Storage Box, flags row deleted).
 *
 * Free-tier retention: 60d. Paid (entitlement_state in cancelled/past_due): 30d.
 * Grace window before pending_deletion fires: 7d for both.
 *
 * Auth: Bearer CRON_SECRET.
 *
 * Env knobs:
 *   COLD_STORAGE_RETENTION_ENABLED            "true" to mutate; default false
 *   COLD_STORAGE_RETENTION_FREE_DAYS          default 60
 *   COLD_STORAGE_RETENTION_PAID_DAYS          default 30
 *   COLD_STORAGE_RETENTION_GRACE_DAYS         default 7
 *   COLD_STORAGE_RETENTION_BATCH_SIZE         default 100
 *   COLD_STORAGE_PURGE_HOST                   required when purging due archives
 */

import { NextRequest } from "next/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import { verifyBearerHeader } from "@/lib/bearer-auth";
import { purgeArchive, type ColdPurgeResult } from "@/lib/services/cold-storage-service";
import { log } from "@/lib/logger";
import { reportOpsEvent } from "@/lib/ops-events";
import { supabaseAdmin } from "@/lib/supabase";
import { hasAnyPaidEntitlement } from "@/lib/billing/paid-entitlement-guard";
import { runByHostWithConcurrency } from "@/lib/recovery/host-concurrency";

export const dynamic = "force-dynamic";
// Pass B makes one SSH-backed purgeArchive() per due row up to batchSize=100; a
// backlog could exceed the default function budget and be SIGTERM'd mid-loop
// with no signal. Give it a real ceiling.
export const maxDuration = 800;

const LOG_SOURCE = "cron:cold-retention-sweep";

function envBool(name: string, fallback: boolean): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  if (!v) return fallback;
  return v === "true" || v === "1" || v === "yes";
}

function envInt(name: string, fallback: number): number {
  const v = process.env[name]?.trim();
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function getSafeErrorName(err: unknown): string {
  if (err instanceof Error) return err.name;
  if (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    typeof (err as { name?: unknown }).name === "string"
  ) {
    return (err as { name: string }).name;
  }
  return typeof err;
}

function getSafeErrorCode(err: unknown): string | undefined {
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    return (err as { code: string }).code;
  }
  return undefined;
}

type RetentionRow = {
  id: string;
  user_id?: string | null;
  resource_tier: string | null;
  archived_at: string | null;
  scheduled_deletion_at: string | null;
  entitlement_state: string | null;
  lifecycle_state: string | null;
};

type PassACandidateRow = {
  id: string;
  user_id?: string | null;
  archived_at: string | null;
};

type PaidEntitlementCheck =
  | { ok: true; paid: boolean }
  | { ok: false; errorName: string };

const MAX_SCAN_PAGES = 5;
const MIN_SCAN_ROWS = 500;
const MAX_SCAN_PAGES_HARD_CAP = 50;
const MARK_CONCURRENCY = 6;

function createPaidEntitlementChecker() {
  const cache = new Map<string, Promise<PaidEntitlementCheck>>();
  return (userId: string): Promise<PaidEntitlementCheck> => {
    let pending = cache.get(userId);
    if (!pending) {
      pending = hasAnyPaidEntitlement(userId, { throwOnError: true }).then(
        (paid): PaidEntitlementCheck => ({ ok: true, paid }),
        (err): PaidEntitlementCheck => ({
          ok: false,
          errorName: getSafeErrorName(err),
        }),
      );
      cache.set(userId, pending);
    }
    return pending;
  };
}

async function handle(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return apiError("Cron secret is not configured", 500);
  if (!verifyBearerHeader(req, cronSecret)) return apiError("Unauthorized", 401);
  if (!supabaseAdmin) return apiError("Database not configured", 500);
  const db = supabaseAdmin;

  const enabled = envBool("COLD_STORAGE_RETENTION_ENABLED", false);
  // Keep archive purging explicitly gated on COLD_STORAGE_PURGE_HOST (never
  // silently fall back to COLD_STORAGE_AUDIT_HOST) and fail fast BEFORE Pass A
  // mutates cold_archived rows to pending_deletion so misconfigured runs never
  // accumulate an unpurgeable backlog.
  const purgeHost = process.env.COLD_STORAGE_PURGE_HOST?.trim();
  if (enabled && !purgeHost) {
    return apiError("COLD_STORAGE_PURGE_HOST is required when archive purging is enabled", 500);
  }

  const freeDays = Math.max(7, envInt("COLD_STORAGE_RETENTION_FREE_DAYS", 60));
  const paidDays = Math.max(7, envInt("COLD_STORAGE_RETENTION_PAID_DAYS", 30));
  const graceDays = Math.max(1, envInt("COLD_STORAGE_RETENTION_GRACE_DAYS", 7));
  const batchSize = Math.max(1, Math.min(500, envInt("COLD_STORAGE_RETENTION_BATCH_SIZE", 100)));

  const nowMs = Date.now();
  const day = 86400_000;
  const freeMarkBefore = new Date(nowMs - (freeDays - graceDays) * day).toISOString();
  const paidMarkBefore = new Date(nowMs - (paidDays - graceDays) * day).toISOString();

  const markResults = { free_marked: 0, paid_marked: 0, failed: 0 };

  if (enabled) {
    // Use a dedicated per-pass entitlement checker so Pass B always performs a
    // fresh entitlement check before destructive archive purges (avoiding stale
    // negative or transient-error cache carryover across long sweeps).
    const checkPassAPaidEntitlement = createPaidEntitlementChecker();

    type MarkTask = {
      tier: "free" | "paid";
      row: PassACandidateRow;
      archivedMs: number;
    };

    const maxScanPages = Math.min(
      MAX_SCAN_PAGES_HARD_CAP,
      Math.max(MAX_SCAN_PAGES, Math.ceil(MIN_SCAN_ROWS / batchSize)),
    );

    // Paginate with deterministic (archived_at, id) ordering before mutating so
    // active paid users holding >= batchSize old credit_base (or suspended paid)
    // cold archives cannot head-of-line starve unpaid archives behind them.
    const collectEligibleMarkTasks = async (
      tier: "free" | "paid",
    ): Promise<{ ok: true; tasks: MarkTask[] } | { ok: false; error: unknown }> => {
      const eligible: MarkTask[] = [];
      const seenIds = new Set<string>();
      let pagesScanned = 0;
      let lastPageFull = false;

      for (let page = 0; page < maxScanPages && eligible.length < batchSize; page += 1) {
        const offset = page * batchSize;
        const pageQuery =
          tier === "free"
            ? db
                .from("hermes_instances")
                .select("id, user_id, archived_at")
                .eq("lifecycle_state", "cold_archived")
                .is("lifecycle_substate", null)
                .eq("resource_tier", "credit_base")
                .lt("archived_at", freeMarkBefore)
                .is("scheduled_deletion_at", null)
                .is("deleted_at", null)
                .order("archived_at", { ascending: true })
                .order("id", { ascending: true })
                .range(offset, offset + batchSize - 1)
            : db
                .from("hermes_instances")
                .select("id, user_id, archived_at, resource_tier, entitlement_state")
                .eq("lifecycle_state", "cold_archived")
                .is("lifecycle_substate", null)
                .neq("resource_tier", "credit_base")
                .eq("entitlement_state", "suspended")
                .lt("archived_at", paidMarkBefore)
                .is("scheduled_deletion_at", null)
                .is("deleted_at", null)
                .order("archived_at", { ascending: true })
                .order("id", { ascending: true })
                .range(offset, offset + batchSize - 1);

        const { data, error } = await pageQuery;
        if (error) {
          return { ok: false, error };
        }
        pagesScanned += 1;
        const rows = (data ?? []) as PassACandidateRow[];
        lastPageFull = rows.length >= batchSize;
        const uniqueRows: PassACandidateRow[] = [];
        for (const row of rows) {
          if (!seenIds.has(row.id)) {
            seenIds.add(row.id);
            uniqueRows.push(row);
          }
        }

        const checkedSlots: Array<MarkTask | undefined> = new Array(uniqueRows.length);
        let nextCheckIndex = 0;
        const checkWorkers = Math.min(MARK_CONCURRENCY, uniqueRows.length);
        await Promise.all(
          Array.from({ length: checkWorkers }, async () => {
            while (true) {
              const i = nextCheckIndex;
              nextCheckIndex += 1;
              if (i >= uniqueRows.length) return;
              const row = uniqueRows[i];
              if (!row.archived_at) continue;
              const archivedMs = Date.parse(row.archived_at);
              if (!Number.isFinite(archivedMs)) {
                markResults.failed += 1;
                log.warn("invalid archived_at timestamp; skipping deletion mark", {
                  source: LOG_SOURCE,
                  instanceId: row.id,
                  failureType: "cold_mark_invalid_archived_at",
                  tier,
                });
                continue;
              }
              // Check paid entitlement across BOTH free (credit_base) and paid tiers
              // so active paid users' >60d credit_base archives are not marked
              // pending_deletion in Pass A only to be reverted in Pass B. Fail closed
              // if user_id is missing/blank or the entitlement lookup throws.
              const ownerId = row.user_id?.trim();
              if (!ownerId) {
                markResults.failed += 1;
                log.warn("candidate missing user_id; skipping deletion mark", {
                  source: LOG_SOURCE,
                  instanceId: row.id,
                  failureType: "cold_mark_missing_user_id",
                  tier,
                });
                continue;
              }
              const entitlement = await checkPassAPaidEntitlement(ownerId);
              if (!entitlement.ok) {
                markResults.failed += 1;
                log.warn("paid entitlement check failed; skipping deletion mark", {
                  source: LOG_SOURCE,
                  instanceId: row.id,
                  failureType: "cold_mark_entitlement_check_failed",
                  tier,
                  errorName: entitlement.errorName,
                });
                continue;
              }
              if (entitlement.paid) {
                continue;
              }
              checkedSlots[i] = { tier, row, archivedMs };
            }
          }),
        );

        for (const task of checkedSlots) {
          if (task && eligible.length < batchSize) {
            eligible.push(task);
          }
        }
        if (!lastPageFull) break;
      }

      if (pagesScanned >= maxScanPages && eligible.length < batchSize && lastPageFull) {
        log.warn("Pass A candidate scan reached page cap before filling batch", {
          source: LOG_SOURCE,
          failureType: "cold_mark_scan_cap_reached",
          tier,
          scannedPages: pagesScanned,
          eligibleCount: eligible.length,
          batchSize,
        });
      }

      return { ok: true, tasks: eligible };
    };

    const [freeScan, paidScan] = await Promise.all([
      collectEligibleMarkTasks("free"),
      collectEligibleMarkTasks("paid"),
    ]);
    if (!freeScan.ok) {
      log.error("free-tier candidate query failed", new Error("cold_mark_free_query_failed"), {
        source: LOG_SOURCE,
        failureType: "cold_mark_free_query_failed",
        errorName: getSafeErrorName(freeScan.error),
        errorCode: getSafeErrorCode(freeScan.error),
        reportOpsEvent: false,
      });
      return apiError("free-tier candidate query failed", 500);
    }
    if (!paidScan.ok) {
      log.error("paid-tier candidate query failed", new Error("cold_mark_paid_query_failed"), {
        source: LOG_SOURCE,
        failureType: "cold_mark_paid_query_failed",
        errorName: getSafeErrorName(paidScan.error),
        errorCode: getSafeErrorCode(paidScan.error),
        reportOpsEvent: false,
      });
      return apiError("paid-tier candidate query failed", 500);
    }

    const markTasks: MarkTask[] = [...freeScan.tasks, ...paidScan.tasks];

    let nextMarkIndex = 0;
    const markWorkerCount = Math.min(MARK_CONCURRENCY, markTasks.length);
    await Promise.all(
      Array.from({ length: markWorkerCount }, async () => {
        while (true) {
          const idx = nextMarkIndex;
          nextMarkIndex += 1;
          if (idx >= markTasks.length) return;
          const task = markTasks[idx];
          const retentionDays = task.tier === "free" ? freeDays : paidDays;
          // Always enforce at least the full graceDays window from now so a
          // lapsed paid user (or delayed sweep) never has scheduled_deletion_at
          // set in the past and purged immediately in Pass B with zero notice.
          const scheduled = new Date(
            Math.max(task.archivedMs + retentionDays * day, nowMs + graceDays * day),
          ).toISOString();
          try {
            let updQuery = db
              .from("hermes_instances")
              .update({
                status: "stopped",
                lifecycle_state: "pending_deletion",
                scheduled_deletion_at: scheduled,
                last_lifecycle_transition_at: new Date().toISOString(),
              })
              .eq("id", task.row.id)
              .eq("lifecycle_state", "cold_archived")
              .is("lifecycle_substate", null)
              .is("scheduled_deletion_at", null)
              .is("deleted_at", null);
            updQuery =
              task.tier === "free"
                ? updQuery.eq("resource_tier", "credit_base")
                : updQuery.neq("resource_tier", "credit_base").eq("entitlement_state", "suspended");
            const upd = await updQuery.select("id").maybeSingle();
            if (upd.error) {
              markResults.failed += 1;
              log.warn("mark for deletion failed", {
                source: LOG_SOURCE,
                instanceId: task.row.id,
                failureType: "cold_mark_failed",
                tier: task.tier,
                errorName: getSafeErrorName(upd.error),
                errorCode: getSafeErrorCode(upd.error),
              });
            } else if (upd.data) {
              if (task.tier === "free") markResults.free_marked += 1;
              else markResults.paid_marked += 1;
            }
          } catch (err) {
            markResults.failed += 1;
            log.warn("mark for deletion threw unexpected error", {
              source: LOG_SOURCE,
              instanceId: task.row.id,
              failureType: "cold_mark_threw",
              tier: task.tier,
              errorName: getSafeErrorName(err),
            });
          }
        }
      }),
    );
  }

  // Pass B: purge expired rows
  const purgeResults = {
    purged: 0,
    failed: 0,
    perInstance: [] as Array<{ id: string; ok: boolean; reason?: string }>,
  };

  const { data: dueRows, error: dueErr } = await db
    .from("hermes_instances")
    .select("id, user_id, resource_tier, archived_at, scheduled_deletion_at, entitlement_state, lifecycle_state")
    .eq("lifecycle_state", "pending_deletion")
    .lt("scheduled_deletion_at", new Date().toISOString())
    .is("deleted_at", null)
    .order("scheduled_deletion_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(batchSize);
  if (dueErr) {
    log.error("due-rows query failed", new Error("cold_purge_due_query_failed"), {
      source: LOG_SOURCE,
      failureType: "cold_purge_due_query_failed",
      errorName: getSafeErrorName(dueErr),
      errorCode: getSafeErrorCode(dueErr),
      reportOpsEvent: false,
    });
    return apiError("due-rows query failed", 500);
  }

  const dueCandidates = (dueRows ?? []) as RetentionRow[];

  if (enabled) {
    const checkPassBPaidEntitlement = createPaidEntitlementChecker();
    const perInstanceSlots: Array<{ id: string; ok: boolean; reason?: string } | undefined> =
      new Array(dueCandidates.length);
    await runByHostWithConcurrency(
      dueCandidates.map((row, index) => ({ row, index })),
      () => purgeHost!,
      async ({ row, index }) => {
        const ownerId = row.user_id?.trim();
        if (!ownerId) {
          purgeResults.failed += 1;
          perInstanceSlots[index] = {
            id: row.id,
            ok: false,
            reason: "missing_user_id",
          };
          log.warn("due row missing user_id in Pass B; refusing to purge archive", {
            source: LOG_SOURCE,
            instanceId: row.id,
            failureType: "cold_purge_missing_user_id",
          });
          return;
        }
        const entitlement = await checkPassBPaidEntitlement(ownerId);
        if (!entitlement.ok) {
          purgeResults.failed += 1;
          perInstanceSlots[index] = {
            id: row.id,
            ok: false,
            reason: "entitlement_check_failed",
          };
          log.warn("paid entitlement check failed in Pass B; refusing to purge archive", {
            source: LOG_SOURCE,
            instanceId: row.id,
            failureType: "cold_purge_entitlement_check_failed",
            errorName: entitlement.errorName,
          });
          return;
        }
        if (entitlement.paid) {
          // CAS on lifecycle_substate IS NULL so we never revert a row whose
          // archive purge is already in flight (retention_archive_purge), which
          // would wedge the row in cold_archived with a non-null substate.
          try {
            const { data: reverted, error: revertErr } = await db
              .from("hermes_instances")
              .update({
                status: "stopped",
                lifecycle_state: "cold_archived",
                scheduled_deletion_at: null,
                last_lifecycle_transition_at: new Date().toISOString(),
              })
              .eq("id", row.id)
              .eq("lifecycle_state", "pending_deletion")
              .is("lifecycle_substate", null)
              .is("deleted_at", null)
              .select("id")
              .maybeSingle();
            if (revertErr) {
              purgeResults.failed += 1;
              perInstanceSlots[index] = {
                id: row.id,
                ok: false,
                reason: "paid_entitlement_revert_failed",
              };
              log.warn("failed to revert pending_deletion row for active paid user", {
                source: LOG_SOURCE,
                instanceId: row.id,
                failureType: "cold_purge_paid_revert_failed",
                errorName: getSafeErrorName(revertErr),
                errorCode: getSafeErrorCode(revertErr),
              });
              return;
            }
            if (!reverted) {
              purgeResults.failed += 1;
              perInstanceSlots[index] = {
                id: row.id,
                ok: false,
                reason: "paid_entitlement_revert_busy",
              };
              log.warn("could not revert pending_deletion row for active paid user (row busy or changed)", {
                source: LOG_SOURCE,
                instanceId: row.id,
                failureType: "cold_purge_paid_revert_busy",
              });
              return;
            }
            perInstanceSlots[index] = {
              id: row.id,
              ok: true,
              reason: "skipped_active_paid_entitlement",
            };
            return;
          } catch (err) {
            purgeResults.failed += 1;
            perInstanceSlots[index] = {
              id: row.id,
              ok: false,
              reason: "paid_entitlement_revert_failed",
            };
            log.warn("failed to revert pending_deletion row for active paid user", {
              source: LOG_SOURCE,
              instanceId: row.id,
              failureType: "cold_purge_paid_revert_failed",
              errorName: getSafeErrorName(err),
            });
            return;
          }
        }
        let result: ColdPurgeResult;
        try {
          result = await purgeArchive(db, row.id, { hostSlug: purgeHost! });
        } catch (err) {
          purgeResults.failed += 1;
          perInstanceSlots[index] = {
            id: row.id,
            ok: false,
            reason: "purge_archive_threw",
          };
          log.warn("purge threw unexpected error", {
            source: LOG_SOURCE,
            instanceId: row.id,
            failureType: "cold_purge_threw",
            errorName: getSafeErrorName(err),
          });
          return;
        }
        if (result.ok) {
          purgeResults.purged += 1;
          perInstanceSlots[index] = { id: row.id, ok: true };
          log.info("purged cold archive", {
            source: LOG_SOURCE,
            instanceId: row.id,
            trashUri: result.trashUri,
          });
        } else {
          purgeResults.failed += 1;
          perInstanceSlots[index] = { id: row.id, ok: false, reason: result.reason };
          log.warn("purge failed", {
            source: LOG_SOURCE,
            instanceId: row.id,
            failureType: "cold_purge_failed",
            reason: result.reason,
          });
        }
      },
      { perHostConcurrency: 2, maxGlobalConcurrency: 8 },
    );
    purgeResults.perInstance = perInstanceSlots.filter(
      (entry): entry is { id: string; ok: boolean; reason?: string } => entry !== undefined,
    );
  }

  log.info("cold-retention sweep complete", {
    source: LOG_SOURCE,
    enabled,
    markedFree: markResults.free_marked,
    markedPaid: markResults.paid_marked,
    markFailed: markResults.failed,
    purged: purgeResults.purged,
    purgeFailed: purgeResults.failed,
    dueCandidates: dueCandidates.length,
  });

  // Surface Pass A and Pass B failures with static titles/messages so ops_events
  // fingerprinting deduplicates cleanly while preserving counts/reasons in metadata.
  if (markResults.failed > 0) {
    await reportOpsEvent({
      source: "cron.cold_retention_mark_failed",
      severity: "warn",
      title: "Cold-retention sweep: Pass A marking failures detected",
      message:
        "cold-retention-sweep encountered Pass A entitlement or update failures while marking cold archives for deletion. Check structured logs and metadata for affected counts.",
      route: "/api/cron/cold-retention-sweep",
      metadata: {
        enabled,
        free_marked: markResults.free_marked,
        paid_marked: markResults.paid_marked,
        failed: markResults.failed,
      },
    });
  }

  if (purgeResults.failed > 0) {
    await reportOpsEvent({
      source: "cron.cold_retention_purge_failed",
      severity: "warn",
      title: "Cold-retention sweep: Pass B purge or revert failures detected",
      message:
        "cold-retention-sweep encountered Pass B entitlement, paid-revert, or archive-purge failures. Check failed_instances in metadata, DB lifecycle state, and configured purge host health.",
      route: "/api/cron/cold-retention-sweep",
      metadata: {
        enabled,
        candidates: dueCandidates.length,
        purged: purgeResults.purged,
        failed: purgeResults.failed,
        failed_instances: purgeResults.perInstance
          .filter((r) => !r.ok)
          .map((r) => ({ id: r.id, reason: r.reason })),
      },
    });
  }

  return apiSuccess({
    ok: markResults.failed === 0 && purgeResults.failed === 0,
    mode: enabled ? "applied" : "dry_run",
    freeDays,
    paidDays,
    graceDays,
    marked: markResults,
    purge: {
      candidates: dueCandidates.length,
      purged: purgeResults.purged,
      failed: purgeResults.failed,
    },
    perInstance: purgeResults.perInstance,
  });
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
