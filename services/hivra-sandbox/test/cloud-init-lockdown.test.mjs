import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { LOCKED_DOWN_QGA_RPCS, buildEncryptedCloudInit } from "../src/guest/cloud-init.mjs";

test("cloud-init lockdown burns SSH keys, blacklists all 12 QGA RPCs, disables cloud-init, and refuses plaintext DEK", () => {
  const cp = generateKeyPairSync("ed25519");
  const cpPubPem = cp.publicKey.export({ type: "spki", format: "pem" }).toString();
  const instanceId = "11111111-1111-4111-8111-111111111111";
  const accessdSha = "c".repeat(64);

  const built = buildEncryptedCloudInit({
    instanceId,
    workspaceDevice: "/dev/sdb",
    accessdSha256: accessdSha,
    controlPlanePublicKeyPem: cpPubPem,
    enrollmentUrl: "https://enroll.example.com/v1/dek",
  });

  assert.ok(built.userData.startsWith("#cloud-config\n"));
  assert.ok(built.userData.includes("/etc/ssh/sshd_config.d/00-hivra-lockdown.conf"));
  assert.ok(built.userData.includes("DenyUsers *"));
  assert.ok(built.userData.includes("cloud-init.disabled"));
  assert.ok(built.userData.includes("authorized_keys"));
  assert.ok(built.userData.includes(accessdSha));
  for (const rpc of LOCKED_DOWN_QGA_RPCS) {
    assert.ok(built.userData.includes(rpc), `missing QGA blacklist RPC: ${rpc}`);
  }

  // Ephemeral-shred mode uses RAM-only tmpfs LUKS2 key, opens, formats, mounts, and shreds keyfile
  const eph = buildEncryptedCloudInit({
    instanceId,
    workspaceDevice: "/dev/vdb",
    accessdSha256: accessdSha,
    controlPlanePublicKeyPem: cpPubPem,
    ephemeralShred: true,
  });
  assert.ok(eph.userData.includes('cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512'));
  assert.ok(eph.userData.includes('cryptsetup luksOpen --key-file "$EPH_KEY" -- "$WORKSPACE_DEV" hivra_workspace'));
  assert.ok(eph.userData.includes("mount -o nodev,nosuid /dev/mapper/hivra_workspace /var/lib/hivra-workspace"));
  assert.ok(eph.userData.includes("systemctl try-restart qemu-guest-agent"));
  assert.ok(eph.userData.includes("systemctl mask --now serial-getty@ttyS0.service"));

  // Negative checks: refuse plaintext DEK, root OS disk, shell-injecting URLs, YAML CR injection, and plaintext remote HTTP enrollment URL
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: cpPubPem,
        enrollmentUrl: "https://enroll.example.com/v1/';id;'",
      }),
    /unsafe or disallowed/,
  );
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: `${cpPubPem}\r  - path: /etc/evil`,
        ephemeralShred: true,
      }),
    /LF-only|valid PEM/,
  );
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: cpPubPem,
        enrollmentUrl: "https://enroll.example.com/v1/dek",
        plaintextDek: "secret",
      }),
    /plaintext DEK/,
  );
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sda",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: cpPubPem,
        ephemeralShred: true,
      }),
    /root workspace block device/,
  );
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: cpPubPem,
        enrollmentUrl: "http://enroll.example.com/v1/dek",
      }),
    /https:\/\//,
  );
  // Refuse SSRF / cloud-metadata / loopback enrollment URLs and bare trailing '#'
  for (const blockedEnrollmentUrl of [
    "https://169.254.169.254/latest/meta-data",
    "https://metadata.google.internal/v1",
    "https://metadata.goog/computeMetadata/v1/",
    "https://metadata/computeMetadata/v1/",
    "https://[fd00:ec2::254]/dek",
    "https://[::169.254.169.254]/dek",
    "https://[::a9fe:a9fe]/dek",
    "https://[::ffff:169.254.169.254]/dek",
    "https://[64:ff9b::169.254.169.254]/dek",
    "https://[64:ff9b::a9fe:a9fe]/dek",
    "https://[64:ff9b:1::169.254.169.254]/dek",
    "https://100.100.100.200/latest/meta-data/",
    "https://127.0.0.1/dek",
    "https://enroll.example.com/v1/dek#",
  ]) {
    assert.throws(
      () =>
        buildEncryptedCloudInit({
          instanceId,
          workspaceDevice: "/dev/sdb",
          accessdSha256: accessdSha,
          controlPlanePublicKeyPem: cpPubPem,
          enrollmentUrl: blockedEnrollmentUrl,
        }),
      /blocked|metadata|fragment/,
      `expected rejection for ${blockedEnrollmentUrl}`,
    );
  }
  // Refuse Ed25519 private key PEM, multi-key PEM bundle, and trailing CRLF
  const cpPrivPem = cp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: cpPrivPem,
        ephemeralShred: true,
      }),
    /not a private key/,
  );
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: `${cpPubPem}\n${cpPubPem}`,
        ephemeralShred: true,
      }),
    /single Ed25519 SPKI/,
  );
  assert.throws(
    () =>
      buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: "/dev/sdb",
        accessdSha256: accessdSha,
        controlPlanePublicKeyPem: `${cpPubPem.trim()}\r\n`,
        ephemeralShred: true,
      }),
    /LF-only/,
  );
});
