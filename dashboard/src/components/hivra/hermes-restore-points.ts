/**
 * Restore points are Hermes's own checkpoints: before Hermes changes files in a
 * turn it snapshots the project, and the owner rolls back with /rollback (or
 * /undo) in any Hermes chat. Hivra only turns Hermes's setting on or off.
 * Unreleased: shown only when NEXT_PUBLIC_HIVRA_RESTORE_POINTS_ENABLED is "true".
 */
export function restorePointsEnabled(): boolean {
  return process.env.NEXT_PUBLIC_HIVRA_RESTORE_POINTS_ENABLED === "true";
}
