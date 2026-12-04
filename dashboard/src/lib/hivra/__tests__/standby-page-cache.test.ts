jest.mock("server-only", () => ({}));
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScript: jest.fn(),
  runProxmoxHostScriptWithStdin: jest.fn(),
}));

import { execFileSync } from "node:child_process";

import {
  buildPostRestoreEntropyAndClockScript,
  buildStandbyPageCacheWarmScript,
  HIVRA_PAGE_CACHE_WARM_PREFIX,
  HIVRA_RESTORE_HYGIENE_PREFIX,
  parsePostRestoreHygieneReceipt,
  parseStandbyPageCacheWarmReceipt,
  resolveRuntimePrewarmPaths,
} from "../standby-page-cache";
import {
  reseedRestoredVmEntropyAndClock,
  warmStandbyVmPageCache,
} from "../standby-two-disk-orchestrator";

describe("standby-page-cache & post-restore hygiene", () => {
  it("resolves curated runtime prewarm paths and rejects traversal", () => {
    const paths = resolveRuntimePrewarmPaths("hermes", { extraPaths: ["/opt/custom/bin"] });
    expect(paths).toContain("/usr/local/bin/hermes");
    expect(paths).toContain("/usr/bin/node");
    expect(paths).toContain("/opt/custom/bin");

    expect(() => resolveRuntimePrewarmPaths("hermes", { extraPaths: ["/opt/../etc/shadow"] })).toThrow();
    expect(() => resolveRuntimePrewarmPaths("../bad")).toThrow();
  });

  it("builds page-cache warm script with vmtouch + bounded head fallback and parses receipt", () => {
    const script = buildStandbyPageCacheWarmScript({ vmid: 205, runtimeId: "claude-code" });
    expect(script).toContain("qm guest exec 205");
    const m = script.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d/);
    expect(m).not.toBeNull();
    const decoded = Buffer.from(m![1], "base64").toString("utf8");
    expect(decoded).toContain("vmtouch -q -t");
    expect(decoded).toContain("head -c");
    expect(decoded).toContain("/usr/local/bin/claude");
    execFileSync("bash", ["-n"], { input: script, encoding: "utf8" });
    execFileSync("bash", ["-n"], { input: decoded, encoding: "utf8" });

    const receipt = parseStandbyPageCacheWarmReceipt(
      `${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":205,"runtimeId":"claude-code","method":"vmtouch","warmedCount":5,"missingCount":1,"durationMs":42}\n`,
    );
    expect(receipt).toEqual({
      ok: true,
      vmid: 205,
      runtimeId: "claude-code",
      method: "vmtouch",
      warmedCount: 5,
      missingCount: 1,
      durationMs: 42,
    });
  });

  it("reads entropy seed strictly from stdin, never in script body, and uses RNDADDENTROPY ioctl", async () => {
    const fixedSeed = "ab".repeat(64);
    const runWithStdin = jest.fn().mockResolvedValue({
      ok: true,
      stdout: `${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":true,"vmid":301,"entropyMethod":"ioctl_rndaddentropy","entropyBytes":64,"clockSynced":true,"guestEpochSeconds":1760000000}\n`,
      stderr: "",
    });

    const outcome = await reseedRestoredVmEntropyAndClock(
      { vmid: 301, epochSeconds: 1760000000 },
      {},
      { runHostScriptWithStdin: runWithStdin, generateSeedHex: () => fixedSeed },
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.receipt.entropyMethod).toBe("ioctl_rndaddentropy");
      expect(outcome.receipt.entropyBytes).toBe(64);
      expect(outcome.receipt.clockSynced).toBe(true);
    }

    expect(runWithStdin).toHaveBeenCalledTimes(1);
    const [scriptArg, stdinArg] = runWithStdin.mock.calls[0];
    expect(scriptArg).not.toContain(fixedSeed);
    expect(stdinArg).toBe(`${fixedSeed}\n`);

    const rawScript = buildPostRestoreEntropyAndClockScript({ vmid: 301 });
    const pyMatch = rawScript.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d/);
    expect(pyMatch).not.toBeNull();
    const decodedPy = Buffer.from(pyMatch![1], "base64").toString("utf8");
    expect(decodedPy).toContain("0x40085203");
    expect(decodedPy).toContain("fcntl.ioctl");
    expect(decodedPy).toContain("/dev/urandom");
    expect(decodedPy).toContain("except OSError:");
    execFileSync("bash", ["-n"], { input: rawScript, encoding: "utf8" });
    execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), '<inline>', 'exec')"], {
      input: decodedPy,
      encoding: "utf8",
    });
  });

  it("orchestrates warmStandbyVmPageCache and handles failures cleanly", async () => {
    const okRun = jest.fn().mockResolvedValue({
      ok: true,
      stdout: `${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":404,"runtimeId":"hermes","method":"head","warmedCount":4,"missingCount":2,"durationMs":19}\n`,
      stderr: "",
    });
    const okRes = await warmStandbyVmPageCache({ vmid: 404, runtimeId: "hermes" }, {}, { runHostScript: okRun });
    expect(okRes.ok).toBe(true);

    const badRun = jest.fn().mockResolvedValue({ ok: false, stdout: "", stderr: "timeout", error: "timeout" });
    const badRes = await warmStandbyVmPageCache({ vmid: 404, runtimeId: "hermes" }, {}, { runHostScript: badRun });
    expect(badRes.ok).toBe(false);
    expect(parsePostRestoreHygieneReceipt("garbage")).toBeNull();
  });
});
