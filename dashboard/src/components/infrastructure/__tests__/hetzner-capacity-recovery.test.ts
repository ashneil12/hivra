/** @jest-environment jsdom */
import fs from "node:fs";
import path from "node:path";

import { HETZNER_CLOUD_SPENDING_CONFIRMATION } from "@/lib/infrastructure/contracts";
import { FIRST_BOOT_PREPARATION_CONFIRMATION } from "@/lib/infrastructure/provider-computer-setup-contracts";

import {
  clearRecoveryRecord,
  hasSavedCapacityRequest,
  readRecoveryRecord,
  recoveryStorageKey,
  writeRecoveryRecord,
} from "../hetzner-capacity-recovery";

describe("hetzner-capacity-recovery", () => {
  const connId = "conn-hetzner-1";
  const quoteId = "00000000-0000-4000-8000-000000000001";
  const requestId = "00000000-0000-4000-8000-000000000002";

  beforeEach(() => {
    window.localStorage.clear();
  });

  it("writes, reads, detects, and clears saved capacity recovery records", () => {
    expect(hasSavedCapacityRequest(connId)).toBe(false);
    const written = writeRecoveryRecord(connId, {
      quoteId,
      idempotencyKey: requestId,
      spendingConfirmation: HETZNER_CLOUD_SPENDING_CONFIRMATION,
      preparationConfirmation: FIRST_BOOT_PREPARATION_CONFIRMATION,
    });
    expect(written).toEqual({
      version: 2,
      connectionId: connId,
      quoteId,
      idempotencyKey: requestId,
      prepare: true,
    });
    expect(hasSavedCapacityRequest(connId)).toBe(true);
    expect(readRecoveryRecord(connId)).toEqual(written);

    clearRecoveryRecord(connId, { quoteId, idempotencyKey: requestId });
    expect(hasSavedCapacityRequest(connId)).toBe(false);
  });

  it("removes corrupt or oversized localStorage records", () => {
    window.localStorage.setItem(recoveryStorageKey(connId), "x".repeat(2048));
    expect(readRecoveryRecord(connId)).toBeNull();
    expect(window.localStorage.getItem(recoveryStorageKey(connId))).toBeNull();

    window.localStorage.setItem(recoveryStorageKey(connId), JSON.stringify({ bogus: true }));
    expect(readRecoveryRecord(connId)).toBeNull();
    expect(window.localStorage.getItem(recoveryStorageKey(connId))).toBeNull();
  });

  it("keeps HetznerCloudConnectionCard decoupled from the 1,600-line HetznerCloudCapacityDialog bundle", () => {
    const cardPath = path.resolve(__dirname, "../HetznerCloudConnectionCard.tsx");
    const source = fs.readFileSync(cardPath, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\/HetznerCloudCapacityDialog["']/);
    expect(source).toContain('./hetzner-capacity-recovery');
  });
});
