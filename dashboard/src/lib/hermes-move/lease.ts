import { log } from "@/lib/logger";
import type { MoveDeps, MovePatch, MoveRow, MoveStore } from "@/lib/hermes-move/orchestrator";

export const LEASE_MS = 2 * 60_000;
export const LAUNCH_LEASE_MS = 10 * 60_000;

export class MoveLeaseLostError extends Error {
  constructor(moveId: string) {
    super(`move lease lost for ${moveId}`);
    this.name = "MoveLeaseLostError";
  }
}

export async function patchFencedOrThrow(
  store: MoveStore,
  moveId: string,
  leaseToken: string,
  patch: MovePatch,
): Promise<void> {
  const updated = await store.patchMoveIfLease(moveId, leaseToken, patch);
  if (!updated) throw new MoveLeaseLostError(moveId);
}

export async function assertLeaseHeld(
  store: MoveStore,
  moveId: string,
  leaseToken: string,
  now: Date,
): Promise<void> {
  await patchFencedOrThrow(store, moveId, leaseToken, { updated_at: now.toISOString() });
}

export async function runWithMoveLease(
  moveId: string,
  deps: MoveDeps,
  handlers: {
    isActive: (row: MoveRow) => boolean;
    runStep: (row: MoveRow, deps: MoveDeps, leaseToken: string) => Promise<MovePatch>;
    handleStepError: (row: MoveRow, err: unknown, deps: MoveDeps) => Promise<MovePatch>;
  },
): Promise<MoveRow | null> {
  const current = await deps.store.getMove(moveId);
  if (!current || !handlers.isActive(current)) return current;
  const claimNow = deps.now();
  const leaseMs =
    current.state === "queued" || (current.state === "launching" && current.step === "creating")
      ? LAUNCH_LEASE_MS
      : LEASE_MS;
  const leaseUntil = new Date(claimNow.getTime() + leaseMs).toISOString();
  const claimed = await deps.store.claimLease(moveId, leaseUntil, claimNow.toISOString());
  if (!claimed) return (await deps.store.getMove(moveId)) ?? current;
  const leaseToken = claimed.lease_until ?? leaseUntil;

  let patch: MovePatch;
  try {
    patch = await handlers.runStep(claimed, deps, leaseToken);
  } catch (err) {
    if (err instanceof MoveLeaseLostError) {
      log.warn("hermes move lease lost during step", {
        source: "hermes-move",
        moveId,
        state: claimed.state,
        step: claimed.step,
      });
      return deps.store.getMove(moveId);
    }
    patch = await handlers.handleStepError(claimed, err, deps);
  }
  const done = { ...patch, lease_until: null, updated_at: deps.now().toISOString() };
  const committed = await deps.store.patchMoveIfLease(moveId, leaseToken, done);
  if (!committed) {
    log.warn("hermes move lease lost before step commit", {
      source: "hermes-move",
      moveId,
      state: claimed.state,
      step: claimed.step,
    });
    return deps.store.getMove(moveId);
  }
  return { ...claimed, ...done };
}
