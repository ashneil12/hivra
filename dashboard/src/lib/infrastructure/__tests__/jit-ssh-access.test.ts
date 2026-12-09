import {
  buildGrantAuthorizedKeyLine,
  buildInstallGrantCommand,
  buildRevokeGrantCommand,
  isGrantExpired,
  parseSshPublicKey,
} from "../jit-ssh-access";

function buildFakeEd25519Key(comment = "ash@macbook"): string {
  const typeBuf = Buffer.from("ssh-ed25519", "utf8");
  const keyBuf = Buffer.alloc(32, 0x42);
  const blob = Buffer.alloc(4 + typeBuf.length + 4 + keyBuf.length);
  blob.writeUInt32BE(typeBuf.length, 0);
  typeBuf.copy(blob, 4);
  blob.writeUInt32BE(keyBuf.length, 4 + typeBuf.length);
  keyBuf.copy(blob, 8 + typeBuf.length);
  return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}

describe("jit-ssh-access", () => {
  it("parses valid OpenSSH wire-format keys and rejects forged type prefixes", () => {
    const parsed = parseSshPublicKey(buildFakeEd25519Key("ops@laptop"));
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe("ssh-ed25519");
    expect(parsed?.comment).toBe("ops@laptop");
    expect(parsed?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);

    // Mismatched declared type prefix must fail
    const bad = buildFakeEd25519Key().replace("ssh-ed25519 ", "ssh-rsa ");
    expect(parseSshPublicKey(bad)).toBeNull();
    expect(parseSshPublicKey("ssh-dss AAAAnotallowed")).toBeNull();
  });

  it("builds safe install/revoke commands and checks expiry", () => {
    const parsed = parseSshPublicKey(buildFakeEd25519Key());
    expect(parsed).not.toBeNull();
    if (!parsed) return;

    const line = buildGrantAuthorizedKeyLine({ id: "grant_123", keyType: parsed.type, keyBody: parsed.keyBody });
    expect(line).toContain("hivra-jit:grant_123");
    expect(buildInstallGrantCommand({ id: "grant_123", loginUser: "ubuntu", keyType: parsed.type, keyBody: parsed.keyBody })).toContain("authorized_keys");
    const installCmd = buildInstallGrantCommand({ id: "grant_123", loginUser: "ubuntu", keyType: parsed.type, keyBody: parsed.keyBody });
    expect(installCmd).not.toContain(":-$HOME");
    expect(installCmd).toContain("User not found");
    expect(installCmd).toContain("chown -R 'ubuntu'");
    expect(buildRevokeGrantCommand("grant_123")).toContain("grep -vE '[[:space:]]hivra-jit:grant_123$'");
    expect(() => buildGrantAuthorizedKeyLine({ id: "grant_123", keyType: "ssh-ed25519;id" as unknown as Parameters<typeof buildGrantAuthorizedKeyLine>[0]["keyType"], keyBody: parsed.keyBody })).toThrow();
    expect(() => buildGrantAuthorizedKeyLine({ id: "grant_123", keyType: parsed.type, keyBody: "bad key body!" })).toThrow();

    const now = Date.parse("2026-12-04T22:00:00.000Z");
    expect(isGrantExpired({ status: "active", expiresAt: "2026-12-05T22:00:00.000Z" }, now)).toBe(false);
    expect(isGrantExpired({ status: "active", expiresAt: "2026-12-04T21:00:00.000Z" }, now)).toBe(true);
    expect(isGrantExpired({ status: "revoked", expiresAt: "2026-12-05T22:00:00.000Z" }, now)).toBe(true);
  });
});
