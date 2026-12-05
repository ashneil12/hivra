import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSchedulerHeartbeat, recordSchedulerHeartbeat } from "../scheduler-heartbeat";

describe("scheduler-heartbeat", () => {
  it("reports missing, ok, and stale states accurately", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-hb-"));
    try {
      const filePath = path.join(dir, "heartbeat.json");
      expect(readSchedulerHeartbeat({ filePath }).status).toBe("missing");

      const t0 = Date.parse("2026-12-04T22:00:00.000Z");
      recordSchedulerHeartbeat({ filePath, nowMs: t0 });
      expect(readSchedulerHeartbeat({ filePath, nowMs: t0 + 30_000 })).toMatchObject({
        status: "ok",
        ageSeconds: 30,
      });
      expect(readSchedulerHeartbeat({ filePath, nowMs: t0 + 400_000 })).toMatchObject({
        status: "stale",
        ageSeconds: 400,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
