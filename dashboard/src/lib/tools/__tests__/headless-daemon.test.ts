import {
  HEADLESS_DAEMON_DEFAULTS,
  buildHeadlessDaemon,
  formatHeadlessDaemonSummary,
} from "../headless-daemon";
import { findBannedClaims } from "../copy-rules";

describe("buildHeadlessDaemon", () => {
  test("default produces flock-guarded claude -p wrapper and systemd timer", () => {
    const result = buildHeadlessDaemon(HEADLESS_DAEMON_DEFAULTS);
    expect(result.wrapperScript).toContain("flock -n 9");
    expect(result.wrapperScript).toContain("claude -p");
    expect(result.wrapperScript).toContain("--max-turns 25");
    expect(result.scheduleConfig).toContain("OnCalendar=*-*-* 03:00:00");
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("codex + launchd + readonly emits codex exec --sandbox read-only and plist", () => {
    const result = buildHeadlessDaemon({
      ...HEADLESS_DAEMON_DEFAULTS,
      agent: "codex",
      scheduler: "launchd",
      safety: "readonly",
      useFlock: false,
    });
    expect(result.wrapperScript).toContain("codex exec --sandbox read-only");
    expect(result.wrapperScript).not.toContain("flock -n");
    expect(result.scheduleConfig).toContain("<plist version=\"1.0\">");
    expect(result.verdict).toMatch(/asleep/i);
  });

  test("isolated-bypass routes CTA to permissions check", () => {
    const result = buildHeadlessDaemon({
      ...HEADLESS_DAEMON_DEFAULTS,
      safety: "isolated-bypass",
    });
    expect(result.wrapperScript).toContain("--dangerously-skip-permissions");
    expect(result.cta.href).toBe("/tools/claude-code-permissions-check");
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("summary stays free of banned claims", () => {
    const result = buildHeadlessDaemon(HEADLESS_DAEMON_DEFAULTS);
    const summary = formatHeadlessDaemonSummary(
      HEADLESS_DAEMON_DEFAULTS,
      result,
      "https://hivra.cloud/tools/headless-agent-daemon-builder",
    );
    expect(summary).toContain("Headless agent daemon");
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
