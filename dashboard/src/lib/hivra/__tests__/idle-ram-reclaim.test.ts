import { execFileSync } from "node:child_process";
import {
  DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS,
  DEFAULT_IDLE_RAM_RECLAIM_THRESHOLD_MS,
  DEFAULT_PAGE_REPORTING_ORDER,
  IDLE_RAM_RECLAIM_RESULT_PREFIX,
  IDLE_RAM_RECLAIM_ROLLBACK_PREFIX,
  TARGET_PAGE_REPORTING_ORDER,
  buildIdleRamReclaimHostScript,
  buildIdleRamReclaimRollbackScript,
  evaluateIdleRamReclaimEligibility,
  isIdleRamReclaimEnabled,
  parseIdleRamReclaimReceipt,
  parseIdleRamReclaimRollbackReceipt,
  resolveIdleRamReclaimConfig,
  type IdleRamReclaimCandidate,
} from "../idle-ram-reclaim";

const NOW = Date.UTC(2026, 10, 30, 16, 0, 0);
const minsAgo = (minutes: number) => NOW - minutes * 60 * 1000;

function eligibleCandidate(
  overrides: Partial<IdleRamReclaimCandidate> = {},
): IdleRamReclaimCandidate {
  return {
    status: "running",
    operation_kind: null,
    sleep_state: "awake",
    proxmox_host: "pve-canary-1",
    vmid: 1100,
    lastActivityAt: minsAgo(20),
    lastReclaimedAt: null,
    activeTurn: false,
    provisioning: false,
    ...overrides,
  };
}

function assertValidBashSyntax(script: string): void {
  execFileSync("bash", ["-n"], { input: script, encoding: "utf8" });
}

describe("idle-ram-reclaim feature flag & config", () => {
  it("defaults HIVRA_IDLE_RAM_RECLAIM_ENABLED to false", () => {
    expect(isIdleRamReclaimEnabled({})).toBe(false);
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: "" })).toBe(false);
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: "0" })).toBe(false);
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: "false" })).toBe(false);
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: "yes" })).toBe(false);
  });

  it("enables only for explicit 1 or true (case-insensitive)", () => {
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: "1" })).toBe(true);
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: "true" })).toBe(true);
    expect(isIdleRamReclaimEnabled({ HIVRA_IDLE_RAM_RECLAIM_ENABLED: " TRUE " })).toBe(true);
  });

  it("uses 15 min idle threshold and 60 min cooldown defaults", () => {
    const cfg = resolveIdleRamReclaimConfig({});
    expect(cfg).toEqual({
      enabled: false,
      idleThresholdMs: DEFAULT_IDLE_RAM_RECLAIM_THRESHOLD_MS,
      reclaimCooldownMs: DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS,
    });
    expect(cfg.idleThresholdMs).toBe(15 * 60 * 1000);
    expect(cfg.reclaimCooldownMs).toBe(60 * 60 * 1000);
  });

  it("accepts bounded env overrides and ignores invalid/out-of-range values", () => {
    const valid = resolveIdleRamReclaimConfig({
      HIVRA_IDLE_RAM_RECLAIM_ENABLED: "1",
      HIVRA_IDLE_RAM_RECLAIM_IDLE_THRESHOLD_MS: String(20 * 60 * 1000),
      HIVRA_IDLE_RAM_RECLAIM_COOLDOWN_MS: String(90 * 60 * 1000),
    });
    expect(valid).toEqual({
      enabled: true,
      idleThresholdMs: 20 * 60 * 1000,
      reclaimCooldownMs: 90 * 60 * 1000,
    });

    const invalid = resolveIdleRamReclaimConfig({
      HIVRA_IDLE_RAM_RECLAIM_ENABLED: "1",
      HIVRA_IDLE_RAM_RECLAIM_IDLE_THRESHOLD_MS: "500", // below 60s minimum
      HIVRA_IDLE_RAM_RECLAIM_COOLDOWN_MS: "not-a-number",
    });
    expect(invalid.idleThresholdMs).toBe(DEFAULT_IDLE_RAM_RECLAIM_THRESHOLD_MS);
    expect(invalid.reclaimCooldownMs).toBe(DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS);
  });
});

describe("evaluateIdleRamReclaimEligibility", () => {
  const enabledEnv = { HIVRA_IDLE_RAM_RECLAIM_ENABLED: "1" };

  it("accepts an idle, awake, running managed Proxmox KVM when enabled", () => {
    const res = evaluateIdleRamReclaimEligibility(eligibleCandidate(), {
      nowMs: NOW,
      env: enabledEnv,
    });
    expect(res).toEqual({
      eligible: true,
      reasons: [],
      idleMs: 20 * 60 * 1000,
      cooldownRemainingMs: 0,
      vmid: 1100,
      proxmoxHost: "pve-canary-1",
    });
  });

  it("accepts numeric string vmid and ISO/Date timestamps", () => {
    const res = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({
        vmid: "2045",
        lastActivityAt: new Date(minsAgo(15)).toISOString(),
        lastReclaimedAt: new Date(minsAgo(60)),
      }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(res.eligible).toBe(true);
    expect(res.vmid).toBe(2045);
    expect(res.idleMs).toBe(15 * 60 * 1000);
    expect(res.cooldownRemainingMs).toBe(0);
  });

  it("refuses when feature flag is disabled (default)", () => {
    const res = evaluateIdleRamReclaimEligibility(eligibleCandidate(), {
      nowMs: NOW,
      env: {},
    });
    expect(res.eligible).toBe(false);
    expect(res.reasons).toEqual(["feature_disabled"]);
  });

  it.each([
    ["stopped", "not_running"],
    ["provisioning", "not_running"],
    ["error", "not_running"],
    [null, "not_running"],
  ] as const)("refuses when status is %p", (status, expectedReason) => {
    const res = evaluateIdleRamReclaimEligibility(eligibleCandidate({ status }), {
      nowMs: NOW,
      env: enabledEnv,
    });
    expect(res.eligible).toBe(false);
    expect(res.reasons).toContain(expectedReason);
  });

  it("refuses when an operation_kind is in flight", () => {
    const res = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ operation_kind: "resize" }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(res.eligible).toBe(false);
    expect(res.reasons).toContain("operation_in_flight");
  });

  it.each(["napping", "hibernated", "waking", null, undefined] as const)(
    "refuses when sleep_state is %p",
    (sleep_state) => {
      const res = evaluateIdleRamReclaimEligibility(eligibleCandidate({ sleep_state }), {
        nowMs: NOW,
        env: enabledEnv,
      });
      expect(res.eligible).toBe(false);
      expect(res.reasons).toContain("not_awake");
    },
  );

  it("refuses when proxmox_host is missing or blank", () => {
    const res = evaluateIdleRamReclaimEligibility(eligibleCandidate({ proxmox_host: "   " }), {
      nowMs: NOW,
      env: enabledEnv,
    });
    expect(res.eligible).toBe(false);
    expect(res.reasons).toContain("unmanaged_host");
    expect(res.proxmoxHost).toBeNull();
  });

  it.each([null, undefined, 0, 99, -10, 123.4, "abc", "99", ""] as const)(
    "refuses invalid vmid %p",
    (vmid) => {
      const res = evaluateIdleRamReclaimEligibility(eligibleCandidate({ vmid }), {
        nowMs: NOW,
        env: enabledEnv,
      });
      expect(res.eligible).toBe(false);
      expect(res.reasons).toContain("invalid_vmid");
      expect(res.vmid).toBeNull();
    },
  );

  it("refuses when VM is in active turn or provisioning", () => {
    const activeRes = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ activeTurn: true }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(activeRes.eligible).toBe(false);
    expect(activeRes.reasons).toContain("active_turn");

    const provRes = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ provisioning: true }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(provRes.eligible).toBe(false);
    expect(provRes.reasons).toContain("provisioning");
  });

  it("enforces idleThresholdMs and fails closed on missing or future lastActivityAt", () => {
    const tooRecent = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ lastActivityAt: minsAgo(14) }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(tooRecent.eligible).toBe(false);
    expect(tooRecent.reasons).toContain("idle_threshold_not_met");
    expect(tooRecent.idleMs).toBe(14 * 60 * 1000);

    const missing = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ lastActivityAt: null }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(missing.eligible).toBe(false);
    expect(missing.reasons).toContain("unknown_last_activity");
    expect(missing.idleMs).toBeNull();

    const future = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ lastActivityAt: NOW + 5 * 60 * 1000 }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(future.eligible).toBe(false);
    expect(future.reasons).toContain("unknown_last_activity");
  });

  it("enforces reclaimCooldownMs so an idle VM is never trimmed in a tight loop", () => {
    const inCooldown = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ lastReclaimedAt: minsAgo(25) }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(inCooldown.eligible).toBe(false);
    expect(inCooldown.reasons).toContain("cooldown_active");
    expect(inCooldown.cooldownRemainingMs).toBe(35 * 60 * 1000);

    const afterCooldown = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ lastReclaimedAt: minsAgo(61) }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(afterCooldown.eligible).toBe(true);
    expect(afterCooldown.cooldownRemainingMs).toBe(0);

    const badTimestamp = evaluateIdleRamReclaimEligibility(
      eligibleCandidate({ lastReclaimedAt: "not-a-date" }),
      { nowMs: NOW, env: enabledEnv },
    );
    expect(badTimestamp.eligible).toBe(false);
    expect(badTimestamp.reasons).toContain("invalid_last_reclaimed_at");
  });
});

describe("buildIdleRamReclaimHostScript", () => {
  it("generates syntactically valid bash with all HIVR-52 safety checks", () => {
    const script = buildIdleRamReclaimHostScript({
      vmid: 1100,
      bindingTag: "hivra-agent-abc123",
    });

    assertValidBashSyntax(script);

    // KSM must be off
    expect(script).toContain("/sys/kernel/mm/ksm/run");
    expect(script).toContain("ksm_enabled");

    // Host PSI & iowait pressure checks
    expect(script).toContain("/proc/pressure/io");
    expect(script).toContain("/proc/pressure/memory");
    expect(script).toContain("/proc/stat");
    expect(script).toContain("host_io_pressure");
    expect(script).toContain("host_memory_pressure");
    expect(script).toContain("host_iowait_pressure");

    // QEMU cmdline free-page-reporting=on & smaps_rollup Pss read
    expect(script).toContain("free-page-reporting=on");
    expect(script).toContain("free_page_reporting_disabled");
    expect(script).toContain("/proc/$QEMU_PID/smaps_rollup");
    expect(script).toContain('awk \'$1=="Pss:"');

    // Bounded QGA guest exec (zero downtime)
    expect(script).toContain("qm guest exec");
    expect(script).toContain("/sys/module/page_reporting/parameters/page_reporting_order");
    expect(script).toContain(`if [ "$ORDER_BEFORE" != "${TARGET_PAGE_REPORTING_ORDER}" ]`);
    expect(script).toContain("echo 1 > /proc/sys/vm/drop_caches");

    // Structured JSON receipt
    expect(script).toContain(IDLE_RAM_RECLAIM_RESULT_PREFIX.trim());
    expect(script).toContain('"beforePssKib":');
    expect(script).toContain('"orderBefore":');
    expect(script).toContain('"orderAfter":');
    expect(script).toContain('"cacheDropped":');
    expect(script).toContain('"skippedReason":');
  });

  it("never mutates balloon minimum/target, swap/zram, or runs compact_memory", () => {
    const script = buildIdleRamReclaimHostScript({ vmid: 1100 });

    // Never changes balloon config or QMP target
    expect(script).not.toMatch(/\bqm\s+set\b/);
    expect(script).not.toMatch(/--balloon\b/);
    expect(script).not.toMatch(/\bqmp\b.*balloon/i);

    // Never touches swap/zram or compaction
    expect(script).not.toMatch(/\bswapon\b|\bswapoff\b|\bzram\b|\bswappiness\b/);
    expect(script).not.toContain("compact_memory");
    // Never drops dentries/inodes (only clean page cache `echo 1`)
    expect(script).not.toMatch(/echo\s+[23]\s*>\s*\/proc\/sys\/vm\/drop_caches/);
    // Never stops or restarts the VM (zero downtime)
    expect(script).not.toMatch(/\bqm\s+(stop|shutdown|reboot|reset|suspend)\b/);
  });

  it("works for existing KVMs without a binding tag and supports disabling cache drop", () => {
    const script = buildIdleRamReclaimHostScript({
      vmid: 1105,
      bindingTag: null,
      dropCleanCache: false,
    });
    assertValidBashSyntax(script);
    expect(script).toContain("EXPECTED_BINDING_TAG=''");
    expect(script).not.toContain("echo 1 > /proc/sys/vm/drop_caches");
  });

  it("rejects invalid inputs before emitting any script", () => {
    expect(() => buildIdleRamReclaimHostScript({ vmid: 50 })).toThrow(/VMID/i);
    expect(() => buildIdleRamReclaimHostScript({ vmid: 1100, bindingTag: "bad tag; rm -rf /" })).toThrow(/binding tag/i);
    expect(() => buildIdleRamReclaimHostScript({ vmid: 1100, targetOrder: 12 })).toThrow(/page_reporting_order/i);
    expect(() => buildIdleRamReclaimHostScript({ vmid: 1100, qgaTimeoutSeconds: 0 })).toThrow(/timeout/i);
  });
});

describe("buildIdleRamReclaimRollbackScript", () => {
  it("generates syntactically valid bash that restores page_reporting_order to 9", () => {
    const script = buildIdleRamReclaimRollbackScript({
      vmid: 1100,
      bindingTag: "hivra-agent-abc123",
    });

    assertValidBashSyntax(script);
    expect(script).toContain(`RESTORE_ORDER=${DEFAULT_PAGE_REPORTING_ORDER}`);
    expect(script).toContain("/sys/module/page_reporting/parameters/page_reporting_order");
    expect(script).toContain(`if [ "$ORDER_BEFORE" != "${DEFAULT_PAGE_REPORTING_ORDER}" ]`);
    expect(script).toContain(`echo "${DEFAULT_PAGE_REPORTING_ORDER}" > "$PARAM"`);
    expect(script).toContain("qm guest exec");
    expect(script).toContain(IDLE_RAM_RECLAIM_ROLLBACK_PREFIX.trim());
    // Rollback never drops caches or stops VM
    expect(script).not.toContain("drop_caches");
    expect(script).not.toMatch(/\bqm\s+(stop|shutdown|reboot|reset|set)\b/);
  });

  it("rejects invalid inputs", () => {
    expect(() => buildIdleRamReclaimRollbackScript({ vmid: 99 })).toThrow(/VMID/i);
    expect(() => buildIdleRamReclaimRollbackScript({ vmid: 1100, restoreOrder: -1 })).toThrow(/page_reporting_order/i);
  });
});

describe("receipt parsers", () => {
  it("parses a valid reclaim success receipt (9 -> 2, cache dropped)", () => {
    const stdout = [
      "some diagnostic line",
      `${IDLE_RAM_RECLAIM_RESULT_PREFIX}{"ok":true,"vmid":1100,"beforePssKib":4186112,"orderBefore":9,"orderAfter":2,"cacheDropped":true,"skippedReason":null}`,
    ].join("\n");

    expect(parseIdleRamReclaimReceipt(stdout, 1100)).toEqual({
      ok: true,
      vmid: 1100,
      beforePssKib: 4186112,
      orderBefore: 9,
      orderAfter: 2,
      cacheDropped: true,
      skippedReason: null,
    });
  });

  it("parses an idempotent receipt when order was already 2", () => {
    const stdout = `${IDLE_RAM_RECLAIM_RESULT_PREFIX}{"ok":true,"vmid":1100,"beforePssKib":1925120,"orderBefore":2,"orderAfter":2,"cacheDropped":true,"skippedReason":null}`;
    const parsed = parseIdleRamReclaimReceipt(stdout, 1100);
    expect(parsed?.ok).toBe(true);
    expect(parsed?.orderBefore).toBe(2);
    expect(parsed?.orderAfter).toBe(2);
  });

  it("parses a skipped safety-guard receipt", () => {
    const stdout = `${IDLE_RAM_RECLAIM_RESULT_PREFIX}{"ok":false,"vmid":1100,"beforePssKib":null,"orderBefore":null,"orderAfter":null,"cacheDropped":false,"skippedReason":"ksm_enabled"}`;
    expect(parseIdleRamReclaimReceipt(stdout, 1100)).toEqual({
      ok: false,
      vmid: 1100,
      beforePssKib: null,
      orderBefore: null,
      orderAfter: null,
      cacheDropped: false,
      skippedReason: "ksm_enabled",
    });
  });

  it("rejects malformed, duplicate, or mismatched-VMID reclaim receipts", () => {
    const valid = `${IDLE_RAM_RECLAIM_RESULT_PREFIX}{"ok":true,"vmid":1100,"beforePssKib":1000,"orderBefore":9,"orderAfter":2,"cacheDropped":true,"skippedReason":null}`;
    expect(parseIdleRamReclaimReceipt(valid, 1101)).toBeNull();
    expect(parseIdleRamReclaimReceipt(`${valid}\n${valid}`, 1100)).toBeNull();
    expect(parseIdleRamReclaimReceipt(`${IDLE_RAM_RECLAIM_RESULT_PREFIX}{not-json}`)).toBeNull();
    expect(parseIdleRamReclaimReceipt("no receipt here")).toBeNull();
  });

  it("parses valid rollback receipts and rejects malformed/mismatched ones", () => {
    const okLine = `${IDLE_RAM_RECLAIM_ROLLBACK_PREFIX}{"ok":true,"vmid":1100,"orderBefore":2,"orderAfter":9,"restored":true,"skippedReason":null}`;
    expect(parseIdleRamReclaimRollbackReceipt(okLine, 1100)).toEqual({
      ok: true,
      vmid: 1100,
      orderBefore: 2,
      orderAfter: 9,
      restored: true,
      skippedReason: null,
    });

    const skipLine = `${IDLE_RAM_RECLAIM_ROLLBACK_PREFIX}{"ok":false,"vmid":1100,"orderBefore":null,"orderAfter":null,"restored":false,"skippedReason":"vm_not_running"}`;
    expect(parseIdleRamReclaimRollbackReceipt(skipLine, 1100)).toEqual({
      ok: false,
      vmid: 1100,
      orderBefore: null,
      orderAfter: null,
      restored: false,
      skippedReason: "vm_not_running",
    });

    expect(parseIdleRamReclaimRollbackReceipt(okLine, 1101)).toBeNull();
    expect(parseIdleRamReclaimRollbackReceipt(`${okLine}\n${okLine}`, 1100)).toBeNull();
  });
});
