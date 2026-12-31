import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  computePublicKeySha256,
  createSignedAuditEntry,
  verifyAuditChain,
} from "../src/crypto/audit-chain.mjs";
import { createSignedLockdownReceipt, verifySignedLockdownReceipt } from "../src/guest/accessd-bundle.mjs";

test("tamper-evident SHA-256 hash chain detects deletion, reordering, summary mutation, and forged guest signatures", () => {
  const guest = generateKeyPairSync("ed25519");
  const rogue = generateKeyPairSync("ed25519");
  const guestPriv = guest.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const guestPub = guest.publicKey.export({ type: "spki", format: "pem" }).toString();
  const roguePriv = rogue.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const instanceId = "11111111-1111-4111-8111-111111111111";

  const e1 = createSignedAuditEntry({
    instanceId,
    seq: 1,
    actorClass: "system",
    channel: "lockdown",
    summary: { event: "lockdown_complete" },
    prevHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
    guestPrivateKeyPem: guestPriv,
  });
  const e2 = createSignedAuditEntry({
    instanceId,
    seq: 2,
    actorClass: "break_glass",
    grantId: "bg_1",
    channel: "exec",
    summary: { argv: ["journalctl", "-n", "20"] },
    prevHash: e1.entryHash,
    guestPrivateKeyPem: guestPriv,
  });
  const e3 = createSignedAuditEntry({
    instanceId,
    seq: 3,
    actorClass: "owner",
    channel: "revoke",
    summary: { grantId: "bg_1", killedPids: 1 },
    prevHash: e2.entryHash,
    guestPrivateKeyPem: guestPriv,
  });

  // Valid 3-entry chain passes
  const ok = verifyAuditChain([e1, e2, e3], guestPub, instanceId);
  assert.equal(ok.valid, true);
  assert.equal(ok.entryCount, 3);
  assert.equal(ok.latestSeq, 3);

  // 1. Deleted middle entry -> sequence gap caught
  const deleted = verifyAuditChain([e1, e3], guestPub, instanceId);
  assert.equal(deleted.valid, false);
  assert.equal(deleted.reason, "sequence_gap_or_reorder");
  assert.equal(deleted.brokenAtSeq, 2);

  // 2. Reordered entries -> caught
  const reordered = verifyAuditChain([e2, e1, e3], guestPub, instanceId);
  assert.equal(reordered.valid, false);

  // 3. Mutated summary -> entry_hash_mismatch caught
  const mutated = verifyAuditChain(
    [e1, { ...e2, summary: { argv: ["cat", "/etc/shadow"] } }, e3],
    guestPub,
    instanceId,
  );
  assert.equal(mutated.valid, false);
  assert.equal(mutated.reason, "entry_hash_mismatch");

  // 4. Forged signature signed by rogue key -> invalid_guest_signature caught
  const forged = createSignedAuditEntry({
    instanceId,
    seq: 2,
    actorClass: "break_glass",
    channel: "exec",
    summary: { argv: ["id"] },
    prevHash: e1.entryHash,
    guestPrivateKeyPem: roguePriv,
  });
  const badSig = verifyAuditChain([e1, forged], guestPub, instanceId);
  assert.equal(badSig.valid, false);
  assert.equal(badSig.reason, "invalid_guest_signature");

  // 5. Empty chain fails closed by default
  const emptyRes = verifyAuditChain([], guestPub, instanceId);
  assert.equal(emptyRes.valid, false);
  assert.equal(emptyRes.reason, "empty_audit_chain");

  // 6. Untrusted JSON type coercion / TypeError attacks fail closed without throwing
  const arraySig = verifyAuditChain([{ ...e1, guestSig: [e1.guestSig] }], guestPub, instanceId);
  assert.equal(arraySig.valid, false);
  assert.equal(arraySig.reason, "invalid_guest_signature");

  const hostileObjSig = verifyAuditChain([{ ...e1, guestSig: { toString: 1 } }], guestPub, instanceId);
  assert.equal(hostileObjSig.valid, false);
  assert.equal(hostileObjSig.reason, "invalid_guest_signature");

  const nonStringKey = verifyAuditChain([e1], { key: guestPub }, instanceId);
  assert.equal(nonStringKey.valid, false);
  assert.equal(nonStringKey.reason, "invalid_guest_key");

  // 7. Offline verifiers reject PRIVATE KEY PEMs fail-closed instead of deriving public keys
  assert.throws(() => computePublicKeySha256(guestPriv), /private keys are rejected/i);
  const privAudit = verifyAuditChain([e1], guestPriv, instanceId);
  assert.equal(privAudit.valid, false);
  assert.equal(privAudit.reason, "invalid_guest_key");

  const signedLockdown = createSignedLockdownReceipt(
    {
      instanceId,
      luksActive: true,
      sshKeysPurged: true,
      cloudInitDisabled: true,
      qgaExecDisabled: true,
      serialConsoleDisabled: true,
      accessdSha256: "b".repeat(64),
    },
    guestPriv,
  );
  const privLockdown = verifySignedLockdownReceipt(signedLockdown.receipt, guestPriv, { instanceId });
  assert.equal(privLockdown.valid, false);
  assert.equal(privLockdown.reason, "invalid_guest_key");
});
