/** @jest-environment node */
import fs from "node:fs";
import path from "node:path";

const REPO_DASHBOARD_ROOT = path.resolve(__dirname, "../../../..");

const PINNED_FILES = [
  "src/lib/services/config-snapshot.ts",
  "src/lib/hivra/agent-bootstrap.ts",
  "src/lib/hivra/tool-mcp-seed.ts",
  "src/lib/hivra/bankr-skills-seed.ts",
  "src/lib/hivra/computer-contract-seed.ts",
  "src/lib/services/workspace-cloud-provisioner.ts",
  "src/app/api/hivra/agents/[id]/action/route.ts",
  "src/lib/recovery/recover-orphan-provisioning.ts",
  "src/app/api/cron/daily-vm-backups/route.ts",
  "src/app/api/cron/daily-instance-backups/route.ts",
];

describe("Proxmox guest SSH host-key pinning contract", () => {
  for (const rel of PINNED_FILES) {
    it(`${rel} never uses StrictHostKeyChecking=no or empty-mktemp accept-new`, () => {
      const src = fs.readFileSync(path.join(REPO_DASHBOARD_ROOT, rel), "utf8");
      expect(src).not.toMatch(/StrictHostKeyChecking=no/);
      expect(src).not.toMatch(/StrictHostKeyChecking=accept-new/);
    });
  }

  it("daily-instance-backups RESTIC_BACKUP_SCRIPT_B64 pins guest SSH via QGA and uses safe rsync flags", () => {
    const src = fs.readFileSync(
      path.join(REPO_DASHBOARD_ROOT, "src/app/api/cron/daily-instance-backups/route.ts"),
      "utf8",
    );
    const match = src.match(/const RESTIC_BACKUP_SCRIPT_B64 = "([A-Za-z0-9+/=]+)";/);
    expect(match).not.toBeNull();
    const decoded = Buffer.from(match![1], "base64").toString("utf8");
    expect(decoded).not.toContain("StrictHostKeyChecking=no");
    expect(decoded).toContain("StrictHostKeyChecking=yes");
    expect(decoded).toContain("qm guest exec");
    expect(decoded).toContain("--no-devices");
    expect(decoded).toContain("--no-specials");
    expect(decoded).toContain("--no-super");
    expect(decoded).toContain("--safe-links");
    expect(decoded).toContain("--chmod=Fugo-s");
  });
});
