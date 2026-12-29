/** @jest-environment node */
import { execFileSync } from "node:child_process";
import path from "node:path";

it("enforces RLS, crypto-shred, break-glass invariants, and append-only audit chain in isolated PostgreSQL", () => {
  const output = execFileSync(
    process.execPath,
    [path.resolve(__dirname, "../../scripts/test-encrypted-computers-migration.cjs")],
    { encoding: "utf8", timeout: 150_000 }
  );
  expect(output).toContain(
    "PASS encrypted computers, break-glass grants, and append-only audit chain migration"
  );
}, 160_000);
