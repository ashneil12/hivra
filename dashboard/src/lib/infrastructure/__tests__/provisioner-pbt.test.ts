/** @jest-environment node */
import { spawnSync } from "node:child_process";
import os from "node:os";

describe("provisioner property-based tests (hivra-wake-proxy & hivra-agent-trace)", () => {
  it("passes stdlib unittest property suite across arbitrary chunk splits and malformed frames", () => {
    const result = spawnSync("/usr/bin/python3", ["-I", "-B", "provisioner/test_hivra_provisioner_pbt.py"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 30_000,
      env: {
        NODE_ENV: "test",
        PATH: "/usr/bin:/bin",
        TZ: "UTC",
        TMPDIR: os.tmpdir(),
        HOME: os.tmpdir(),
        LANG: "C.UTF-8",
      },
    });
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: "" });
    expect(result.stderr).toMatch(/\nOK\s*$/);
  }, 45_000);
});
