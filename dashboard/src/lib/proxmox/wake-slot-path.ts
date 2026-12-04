export const WAKE_SLOT_DIR = "/run/hermes-wake-slots";

export function operationWakeSlotKey(operationId: string): string {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId)) {
    throw new Error("Invalid wake slot operation");
  }
  return `operation-${operationId}`;
}
