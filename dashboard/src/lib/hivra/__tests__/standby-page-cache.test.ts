jest.mock("server-only", () => ({}));
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScript: jest.fn(),
  runProxmoxHostScriptWithStdin: jest.fn(),
}));

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

function withFakeQm(qmBody: string, fn: (env: NodeJS.ProcessEnv) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-fake-qm-"));
  try {
    const qmPath = path.join(dir, "qm");
    fs.writeFileSync(qmPath, qmBody, { mode: 0o755 });
    const timeoutPath = path.join(dir, "timeout");
    fs.writeFileSync(timeoutPath, "#!/usr/bin/env bash\nshift\nexec \"$@\"\n", { mode: 0o755 });
    fn({ ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("standby-page-cache & post-restore hygiene", () => {
  it("resolves curated runtime prewarm paths and rejects traversal", () => {
    const paths = resolveRuntimePrewarmPaths("hermes", { extraPaths: ["/opt/custom/bin"] });
    expect(paths).toContain("/usr/local/bin/hermes");
    expect(paths).toContain("/usr/bin/node");
    expect(paths).toContain("/opt/custom/bin");

    expect(() => resolveRuntimePrewarmPaths("hermes", { extraPaths: ["/opt/../etc/shadow"] })).toThrow();
    expect(() => resolveRuntimePrewarmPaths("../bad")).toThrow();
  });

  it("builds valid page-cache warm script with BusyBox date guard and parses receipt", () => {
    const script = buildStandbyPageCacheWarmScript({ vmid: 205, runtimeId: "claude-code" });
    expect(script).toContain("qm guest exec 205 --timeout 25");
    const m = script.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d \| \/bin\/bash/);
    expect(m).not.toBeNull();
    const decoded = Buffer.from(m![1], "base64").toString("utf8");
    expect(decoded).toContain("vmtouch -q -t");
    expect(decoded).toContain("head -c");
    expect(decoded).toContain("*[!0-9]*) START_MS=0");
    execFileSync("bash", ["-n"], { input: script, encoding: "utf8" });
    execFileSync("bash", ["-n"], { input: decoded, encoding: "utf8" });

    const receipt = parseStandbyPageCacheWarmReceipt(
      `${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":205,"runtimeId":"claude-code","method":"vmtouch","warmedCount":5,"missingCount":1,"durationMs":42}\n`,
    );
    expect(receipt?.method).toBe("vmtouch");
    expect(
      parseStandbyPageCacheWarmReceipt(
        `log noise ${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":205,"runtimeId":"claude-code","method":"vmtouch","warmedCount":1,"missingCount":0,"durationMs":1}\n`,
      ),
    ).toBeNull();
    expect(
      parseStandbyPageCacheWarmReceipt(
        `${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":205,"runtimeId":"claude-code","method":"bogus","warmedCount":1,"missingCount":0,"durationMs":1}\n`,
      ),
    ).toBeNull();
  });

  it("executes host wrapper against fake qm: propagates guest exitcode!=0 and ignores qm stderr warnings", () => {
    const script = buildStandbyPageCacheWarmScript({ vmid: 205, runtimeId: "hermes" });

    const failQga = JSON.stringify({ exited: 1, exitcode: 2, "out-data": "", "err-data": "boom" });
    withFakeQm(`#!/usr/bin/env bash\necho "perl warning on stderr" >&2\ncat <<'EOF'\n${failQga}\nEOF\n`, (env) => {
      const res = spawnSync("bash", ["-s"], { input: script, env, encoding: "utf8" });
      expect(res.status).toBe(1);
      const receipt = parseStandbyPageCacheWarmReceipt(res.stdout);
      expect(receipt).toMatchObject({ ok: false, vmid: 205, reason: "qga_guest_exit_2" });
    });

    const okQga = JSON.stringify({
      exited: 1,
      exitcode: 0,
      "out-data": `${HIVRA_PAGE_CACHE_WARM_PREFIX}${JSON.stringify({ ok: true, vmid: 205, runtimeId: "hermes", method: "head", warmedCount: 3, missingCount: 1, durationMs: 12 })}\n`,
    });
    withFakeQm(`#!/usr/bin/env bash\necho "qm stderr warning" >&2\ncat <<'EOF'\n${okQga}\nEOF\n`, (env) => {
        const res = spawnSync("bash", ["-s"], { input: script, env, encoding: "utf8" });
        expect(res.status).toBe(0);
        const receipt = parseStandbyPageCacheWarmReceipt(res.stdout);
        expect(receipt).toMatchObject({ ok: true, vmid: 205, method: "head", warmedCount: 3 });
      },
    );
  });

  it("reads entropy seed strictly from stdin, rejects ms epochSeconds, scales timeout, and checks vmid", async () => {
    expect(() => buildPostRestoreEntropyAndClockScript({ vmid: 301, epochSeconds: Date.now() })).toThrow();

    const fixedSeed = "ab".repeat(64);
    const runWithStdin = jest.fn().mockResolvedValue({
      ok: true,
      stdout: `${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":true,"vmid":301,"entropyMethod":"ioctl_rndaddentropy","entropyBytes":64,"clockSynced":true,"guestEpochSeconds":1760000000}\n`,
      stderr: "",
    });

    const outcome = await reseedRestoredVmEntropyAndClock(
      { vmid: 301, epochSeconds: 1760000000, qgaTimeoutSeconds: 60 },
      {},
      { runHostScriptWithStdin: runWithStdin, generateSeedHex: () => fixedSeed },
    );
    expect(outcome.ok).toBe(true);
    const [scriptArg, stdinArg, , optsArg] = runWithStdin.mock.calls[0];
    expect(scriptArg).not.toContain(fixedSeed);
    expect(stdinArg).toBe(`${fixedSeed}\n`);
    expect(optsArg).toEqual({ timeoutMs: 75_000 });

    const mismatchRun = jest.fn().mockResolvedValue({
      ok: true,
      stdout: `${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":true,"vmid":999,"entropyMethod":"ioctl_rndaddentropy","entropyBytes":64,"clockSynced":true,"guestEpochSeconds":1760000000}\n`,
      stderr: "",
    });
    const mismatchOutcome = await reseedRestoredVmEntropyAndClock(
      { vmid: 301, epochSeconds: 1760000000 },
      {},
      { runHostScriptWithStdin: mismatchRun, generateSeedHex: () => fixedSeed },
    );
    expect(mismatchOutcome.ok).toBe(false);

    const rawScript = buildPostRestoreEntropyAndClockScript({ vmid: 301 });
    const pyMatch = rawScript.match(/python3 -c "\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"/);
    expect(pyMatch).not.toBeNull();
    const decodedPy = Buffer.from(pyMatch![1], "base64").toString("utf8");
    expect(decodedPy).toContain("0x40085203");
    expect(decodedPy).toContain("ok = bool(clock_synced and method != 'failed')");
    expect(decodedPy).toContain("except (OSError, subprocess.TimeoutExpired):");
    execFileSync("bash", ["-n"], { input: rawScript, encoding: "utf8" });
    execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), '<inline>', 'exec')"], {
      input: decodedPy,
      encoding: "utf8",
    });
  });

  it("orchestrates warmStandbyVmPageCache with scaled timeout and vmid check", async () => {
    const okRun = jest.fn().mockResolvedValue({
      ok: true,
      stdout: `${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":404,"runtimeId":"hermes","method":"head","warmedCount":4,"missingCount":2,"durationMs":19}\n`,
      stderr: "",
    });
    const okRes = await warmStandbyVmPageCache(
      { vmid: 404, runtimeId: "hermes", qgaTimeoutSeconds: 45 },
      {},
      { runHostScript: okRun },
    );
    expect(okRes.ok).toBe(true);
    expect(okRun.mock.calls[0][2]).toEqual({ timeoutMs: 60_000 });
    expect(parsePostRestoreHygieneReceipt("garbage")).toBeNull();
  });
});
