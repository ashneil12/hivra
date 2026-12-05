import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildSupportBundleZip } from "../bundle";

describe("buildSupportBundleZip", () => {
  it("produces a valid ZIP archive with redacted logs and zero leaked env secrets", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-bundle-"));
    const logPath = path.join(tmpDir, "hivra.log");
    const runtimeSecret = ["runtime", "secret", "value", "998877"].join("-");
    try {
      writeFileSync(logPath, `boot ok\nleaked=${runtimeSecret}\n`, "utf8");
      const zip = buildSupportBundleZip({
        env: {
          HIVRA_AUTH_MODE: "local",
          ENCRYPTION_KEY: runtimeSecret,
          NODE_ENV: "production",
        },
        logPath,
      });

      // ZIP local file header signature PK
      expect(zip.subarray(0, 4).toString("hex")).toBe("504b0304");
      expect(zip.toString("latin1")).toContain("summary.json");
      expect(zip.toString("latin1")).toContain("logs-tail.txt");
      expect(zip.toString("latin1")).not.toContain(runtimeSecret);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
