import { execFileSync } from "node:child_process";
import path from "node:path";

describe("20261208162000_mesh_moves_quota_and_search_path_hardening.sql (PGlite)", () => {
  it("enforces mesh ownership, terminal ack/move transitions, command holder tier quota, and pg_temp search_path", () => {
    const scriptPath = path.resolve(
      __dirname,
      "../../scripts/test-mesh-moves-quota-hardening-migration.cjs",
    );
    const out = execFileSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out).toContain("PASS mesh-moves-quota-hardening-migration PGlite verification");
  }, 35_000);
});
