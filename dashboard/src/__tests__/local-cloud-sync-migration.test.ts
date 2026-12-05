import { execFileSync } from "node:child_process";
import path from "node:path";

describe("20261204190000_local_cloud_agent_sync_and_mesh.sql (PGlite)", () => {
  it("applies twice idempotently, locks down RLS/grants, runs all mesh & move RPCs, and cascades on erase", () => {
    const scriptPath = path.resolve(__dirname, "../../scripts/test-local-cloud-sync-migration.cjs");
    const out = execFileSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out).toContain("PASS local-cloud-sync-migration PGlite verification");
  }, 35_000);
});
