import fs from "node:fs";
import path from "node:path";

describe("Wave 23a provisioner & script hardening regressions", () => {
  test("hivra-self-host.mjs and audit-apiserverkey-drift.cjs enforce redirect: error on Supabase service-role fetches", () => {
    const selfHostSrc = fs.readFileSync(path.join(process.cwd(), "scripts/hivra-self-host.mjs"), "utf8");
    const driftSrc = fs.readFileSync(path.join(process.cwd(), "scripts/audit-apiserverkey-drift.cjs"), "utf8");
    expect((selfHostSrc.match(/redirect:\s*"error"/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(driftSrc).toMatch(/redirect:\s*"error"/);
    expect(driftSrc).toMatch(/AbortSignal\.timeout\(/);
  });

  test("synthesize-manifest and build-hivra-airdrop linearize trailing trimming without polynomial regexes", async () => {
    const synthSrc = fs.readFileSync(path.join(process.cwd(), "scripts/catalog-curator/synthesize-manifest.mjs"), "utf8");
    const airdropSrc = fs.readFileSync(path.join(process.cwd(), "scripts/token/build-hivra-airdrop.mjs"), "utf8");
    const actSrc = fs.readFileSync(path.join(process.cwd(), "scripts/token/prepare-hivra-activation.mjs"), "utf8");
    expect(synthSrc).not.toMatch(/\.replace\(\/\^?-\+/);
    expect(airdropSrc).not.toMatch(/\.replace\(\/0\+\$\//);
    expect(actSrc).not.toMatch(/\.replace\(\/0\+\$\//);
  });
});
