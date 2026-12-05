import { HETZNER_CLOUD_SPENDING_CONFIRMATION } from "@/lib/infrastructure/contracts";
import {
  FIRST_BOOT_PREPARATION_CONFIRMATION,
  PreparedCapacityCreateRequestSchema,
  type PreparedCapacityCreateRequest,
} from "@/lib/infrastructure/provider-computer-setup-contracts";

export const RECOVERY_RECORD_VERSION = 2 as const;
export const RECOVERY_STORAGE_PREFIX = "hivra:hetzner-capacity-recovery:";
export const MAX_RECOVERY_RECORD_BYTES = 1_024;

export type CapacityRecoveryRecord = {
  version: typeof RECOVERY_RECORD_VERSION;
  connectionId: string;
  quoteId: string;
  idempotencyKey: string;
  prepare: boolean;
};

export function recoveryStorageKey(connectionId: string): string {
  return `${RECOVERY_STORAGE_PREFIX}${connectionId}`;
}

export function readRecoveryRecord(connectionId: string): CapacityRecoveryRecord | null {
  try {
    const key = recoveryStorageKey(connectionId);
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    if (raw.length > MAX_RECOVERY_RECORD_BYTES) {
      window.localStorage.removeItem(key);
      return null;
    }
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      window.localStorage.removeItem(key);
      return null;
    }
    const candidate = value as Record<string, unknown>;
    const keys = Object.keys(candidate).sort();
    const expectedKeys = [
      "connectionId",
      "idempotencyKey",
      ...(candidate.version === 2 ? ["prepare"] : []),
      "quoteId",
      "version",
    ];
    const request = PreparedCapacityCreateRequestSchema.safeParse({
      quoteId: candidate.quoteId,
      idempotencyKey: candidate.idempotencyKey,
      spendingConfirmation: HETZNER_CLOUD_SPENDING_CONFIRMATION,
    });
    if (
      keys.length !== expectedKeys.length
      || keys.some((entry, index) => entry !== expectedKeys[index])
      || (candidate.version !== 1 && candidate.version !== RECOVERY_RECORD_VERSION)
      || (candidate.version === 2 && typeof candidate.prepare !== "boolean")
      || candidate.connectionId !== connectionId
      || !request.success
    ) {
      window.localStorage.removeItem(key);
      return null;
    }
    return {
      version: RECOVERY_RECORD_VERSION,
      connectionId,
      quoteId: request.data.quoteId,
      idempotencyKey: request.data.idempotencyKey,
      prepare: candidate.version === 2 && candidate.prepare === true,
    };
  } catch {
    return null;
  }
}

/** Whether this browser holds an unresolved creation request for the project,
 * so its card can offer the saved-request check instead of a new purchase. */
export function hasSavedCapacityRequest(connectionId: string): boolean {
  if (typeof window === "undefined") return false;
  return readRecoveryRecord(connectionId) !== null;
}

export function writeRecoveryRecord(
  connectionId: string,
  request: PreparedCapacityCreateRequest,
): CapacityRecoveryRecord {
  const validated = PreparedCapacityCreateRequestSchema.parse(request);
  const record: CapacityRecoveryRecord = {
    version: RECOVERY_RECORD_VERSION,
    connectionId,
    quoteId: validated.quoteId,
    idempotencyKey: validated.idempotencyKey,
    prepare: validated.preparationConfirmation === FIRST_BOOT_PREPARATION_CONFIRMATION,
  };
  const serialized = JSON.stringify(record);
  if (serialized.length > MAX_RECOVERY_RECORD_BYTES) {
    throw new Error("The recovery record exceeded its safe browser-storage limit.");
  }
  window.localStorage.setItem(recoveryStorageKey(connectionId), serialized);
  return record;
}

export function clearRecoveryRecord(connectionId: string, expected?: { quoteId: string; idempotencyKey: string }): void {
  try {
    if (expected) {
      const current = readRecoveryRecord(connectionId);
      if (!current || current.quoteId !== expected.quoteId || current.idempotencyKey !== expected.idempotencyKey) return;
    }
    window.localStorage.removeItem(recoveryStorageKey(connectionId));
  } catch {
    // A terminal provider result remains authoritative even when browser
    // storage cleanup is blocked. The stale record is strictly parsed and an
    // idempotent replay cannot create a second order.
  }
}
