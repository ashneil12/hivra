import { execFileSync } from "node:child_process";
import path from "node:path";

describe("check-audit-coverage CI guard", () => {
  it("passes with explicit AUDIT_POLICY declarations on all guarded mutating routes", () => {
    const script = path.resolve(__dirname, "../../../../scripts/check-audit-coverage.cjs");
    const stdout = execFileSync("node", [script], { encoding: "utf8" });
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.status).toBe("pass");
    expect(parsed.auditedCount).toBeGreaterThanOrEqual(4);
  });
});
