import {
  WEBHOOK_DEBUGGER_CTA,
  WEBHOOK_DEBUGGER_DEFAULTS,
  buildEchoCurl,
  buildLocalCatcherScript,
  formatWebhookSummary,
} from "../webhook-debugger";
import { findBannedClaims } from "../copy-rules";

describe("webhook-debugger helpers", () => {
  test("buildEchoCurl targets /api/public/echo with JSON payload", () => {
    const cmd = buildEchoCurl("github-push", "https://hivra.cloud");
    expect(cmd).toContain("https://hivra.cloud/api/public/echo?preset=github-push");
    expect(cmd).toContain("X-GitHub-Event: push");
  });

  test("buildLocalCatcherScript generates zero-dependency Python and Node listeners", () => {
    const py = buildLocalCatcherScript("python", 8787);
    expect(py).toContain("http.server");
    expect(py).toContain("8787");

    const node = buildLocalCatcherScript("node", 9090);
    expect(node).toContain('require("http")');
    expect(node).toContain("9090");
  });

  test("copy stays free of banned claims", () => {
    expect(findBannedClaims(WEBHOOK_DEBUGGER_CTA.body)).toEqual([]);
    const summary = formatWebhookSummary(
      WEBHOOK_DEBUGGER_DEFAULTS,
      "https://hivra.cloud/tools/agent-webhook-debugger",
    );
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
