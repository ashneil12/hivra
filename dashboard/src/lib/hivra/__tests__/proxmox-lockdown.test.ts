/** @jest-environment node */

import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const mockFrom = jest.fn();
const mockRunProxmoxStdin = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScriptWithStdin: (...args: unknown[]) => mockRunProxmoxStdin(...args),
}));

import {
  buildEncryptedProxmoxSecretEnvEntries,
  isLockedDownEncryptedProxmoxRow,
  PROXMOX_QGA_BLACKLIST_RPCS,
  readPinnedAccessdSha256,
  verifyProxmoxProvisionLockdownResult,
} from "../proxmox-lockdown";
import { CloudComputerExecError, executeCloudComputerCommand } from "../cloud-computer-exec";
import { signLockdownReceipt } from "@/lib/security/encrypted-sandboxes/audit-chain";

const INSTANCE_ID = "00000000-0000-4000-8000-000000000c01";
const LUKS_UUID = "00000000-0000-4000-8000-000000000c02";

function generateEd25519Fixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubkeySha256 = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }) as Buffer)
    .digest("hex");
  return { publicKeyPem, privateKeyPem, pubkeySha256 };
}

function makeMaybeSingleChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ["select", "eq", "neq"]) chain[m] = jest.fn(() => chain);
  chain.maybeSingle = jest.fn().mockResolvedValue(result);
  return chain;
}

describe("proxmox-lockdown", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("keeps PROXMOX_QGA_BLACKLIST_RPCS aligned with hivra-proxmox-lockdown.py", () => {
    const pySource = readFileSync(
      path.join(process.cwd(), "provisioner", "accessd", "hivra-proxmox-lockdown.py"),
      "utf8",
    );
    expect(PROXMOX_QGA_BLACKLIST_RPCS).toHaveLength(12);
    for (const rpc of PROXMOX_QGA_BLACKLIST_RPCS) {
      expect(pySource).toContain(`"${rpc}"`);
    }
  });

  it("encodes 512-bit DEK and public keys for 0600 SECRET_ENV_FILE and rejects malformed inputs", () => {
    const cp = generateEd25519Fixture();
    const owner = generateEd25519Fixture();
    const dek = randomBytes(64);
    const entries = buildEncryptedProxmoxSecretEnvEntries({
      instanceId: INSTANCE_ID,
      tenantId: "user_abc",
      workspaceDek: dek,
      controlPlanePublicKeyPem: cp.publicKeyPem,
      ownerAuthPublicKeyPem: owner.publicKeyPem,
    });

    expect(Buffer.from(entries.HIVRA_WORKSPACE_DEK_B64, "base64").equals(dek)).toBe(true);
    expect(Buffer.from(entries.HIVRA_LOCKDOWN_CP_PUBKEY_B64, "base64").toString("utf8")).toBe(
      cp.publicKeyPem.trim(),
    );
    expect(Buffer.from(entries.HIVRA_LOCKDOWN_OWNER_PUBKEY_B64, "base64").toString("utf8")).toBe(
      owner.publicKeyPem.trim(),
    );
    expect(Buffer.from(entries.HIVRA_LOCKDOWN_TENANT_ID_B64, "base64").toString("utf8")).toBe(
      "user_abc",
    );
    expect(Buffer.from(entries.HIVRA_LOCKDOWN_INSTANCE_ID_B64, "base64").toString("utf8")).toBe(
      INSTANCE_ID,
    );

    expect(() =>
      buildEncryptedProxmoxSecretEnvEntries({
        instanceId: INSTANCE_ID,
        tenantId: "user_abc",
        workspaceDek: randomBytes(32),
        controlPlanePublicKeyPem: cp.publicKeyPem,
      }),
    ).toThrow(/64 bytes/);
    expect(() =>
      buildEncryptedProxmoxSecretEnvEntries({
        instanceId: "not-a-uuid",
        tenantId: "user_abc",
        workspaceDek: dek,
        controlPlanePublicKeyPem: cp.publicKeyPem,
      }),
    ).toThrow(/UUID/);
  });

  it("verifies a genuine Ed25519-signed Proxmox lockdown receipt and rejects tampered receipts", () => {
    const guest = generateEd25519Fixture();
    const accessdSha = readPinnedAccessdSha256();
    const receipt = signLockdownReceipt(
      {
        lockdownVersion: 1,
        instanceId: INSTANCE_ID,
        recordedAt: "2026-12-29T07:20:00.000Z",
        luksActive: true,
        luksUuid: LUKS_UUID,
        sshKeysPurged: true,
        cloudInitDisabled: true,
        qgaExecDisabled: true,
        serialConsoleDisabled: true,
        accessdSha256: accessdSha,
        guestPubkeySha256: guest.pubkeySha256,
      },
      guest.privateKeyPem,
    );

    const okRes = verifyProxmoxProvisionLockdownResult(
      {
        encrypted_workspace: true,
        luks_uuid: LUKS_UUID,
        guest_pubkey_sha256: guest.pubkeySha256,
        lockdown_receipt: receipt,
      },
      guest.publicKeyPem,
      { instanceId: INSTANCE_ID, expectedAccessdSha256: accessdSha },
    );
    expect(okRes.ok).toBe(true);

    // Negative: mismatched accessd SHA-256 fails closed.
    const badDigest = verifyProxmoxProvisionLockdownResult(
      {
        encrypted_workspace: true,
        luks_uuid: LUKS_UUID,
        guest_pubkey_sha256: guest.pubkeySha256,
        lockdown_receipt: receipt,
      },
      guest.publicKeyPem,
      { instanceId: INSTANCE_ID, expectedAccessdSha256: "f".repeat(64) },
    );
    expect(badDigest.ok).toBe(false);

    // Negative: forged signature with a different guest key fails closed.
    const attacker = generateEd25519Fixture();
    const badSig = verifyProxmoxProvisionLockdownResult(
      {
        encrypted_workspace: true,
        luks_uuid: LUKS_UUID,
        guest_pubkey_sha256: guest.pubkeySha256,
        lockdown_receipt: receipt,
      },
      attacker.publicKeyPem,
      { instanceId: INSTANCE_ID, expectedAccessdSha256: accessdSha },
    );
    expect(badSig.ok).toBe(false);

    // Negative: qgaExecDisabled=false fails closed even with valid signature.
    const unblacklisted = signLockdownReceipt(
      { ...receipt.payload, qgaExecDisabled: false },
      guest.privateKeyPem,
    );
    const badQga = verifyProxmoxProvisionLockdownResult(
      {
        encrypted_workspace: true,
        luks_uuid: LUKS_UUID,
        guest_pubkey_sha256: guest.pubkeySha256,
        lockdown_receipt: unblacklisted,
      },
      guest.publicKeyPem,
      { instanceId: INSTANCE_ID, expectedAccessdSha256: accessdSha },
    );
    expect(badQga.ok).toBe(false);
  });

  it("blocks host-root QGA exec fail-closed on encrypted Proxmox computers (row metadata & DB posture)", async () => {
    expect(isLockedDownEncryptedProxmoxRow({ encryption_tier: "standard-encrypted" })).toBe(true);
    expect(isLockedDownEncryptedProxmoxRow({ lockdown_verified_at: "2026-12-29T07:00:00Z" })).toBe(true);
    expect(isLockedDownEncryptedProxmoxRow({ computer_substrate: "proxmox-kvm", vmid: 500 })).toBe(false);

    // 1. Direct row indicator blocks before any Proxmox SSH call.
    await expect(
      executeCloudComputerCommand("user_1", INSTANCE_ID, {
        command: "whoami",
        computerRow: {
          id: INSTANCE_ID,
          user_id: "user_1",
          status: "running",
          computer_substrate: "proxmox-kvm",
          vmid: 501,
          encryption_tier: "standard-encrypted",
        },
      }),
    ).rejects.toMatchObject({ code: "accessd_required", statusCode: 409 });
    expect(mockRunProxmoxStdin).not.toHaveBeenCalled();

    // 2. DB hivra_instance_encryption_keys posture row also blocks host-root QGA exec.
    mockFrom
      .mockReturnValueOnce(
        makeMaybeSingleChain({
          data: {
            id: INSTANCE_ID,
            user_id: "user_1",
            status: "running",
            computer_substrate: "proxmox-kvm",
            vmid: 502,
            infrastructure_binding_token_enforced: true,
          },
          error: null,
        }),
      )
      .mockReturnValueOnce(
        makeMaybeSingleChain({
          data: {
            encryption_tier: "standard-encrypted",
            lockdown_verified_at: "2026-12-29T07:00:00Z",
          },
          error: null,
        }),
      );

    await expect(
      executeCloudComputerCommand("user_1", INSTANCE_ID, { command: "id" }),
    ).rejects.toBeInstanceOf(CloudComputerExecError);
    expect(mockRunProxmoxStdin).not.toHaveBeenCalled();
  });
});
