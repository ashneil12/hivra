import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export const LUKS2_DEK_BYTES = 64;
const SEAL_ENVELOPE_VERSION = 1;
const SEAL_ALGORITHM = "x25519-hkdf-sha256-aes-256-gcm";
const SEAL_INFO_PREFIX = "hivra-luks2-dek-seal-v1";
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export function generateLuks2Dek() {
  return randomBytes(LUKS2_DEK_BYTES);
}

export function zeroizeBuffer(buffer) {
  if (!buffer || typeof buffer.fill !== "function") return;
  buffer.fill(0);
}

export function generateEphemeralX25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKeyDerBase64: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function lengthPrefixedUtf8(value) {
  const bytes = Buffer.from(value, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}

function buildContextInfo(context) {
  const instanceId = String(context?.instanceId || "").trim();
  const nonce = String(context?.enrollmentNonce || "").trim();
  if (
    !instanceId ||
    !nonce ||
    instanceId.length > 128 ||
    nonce.length > 128 ||
    instanceId.includes("\0") ||
    nonce.includes("\0")
  ) {
    throw new Error("Invalid DEK seal context.");
  }
  return Buffer.concat([
    lengthPrefixedUtf8(SEAL_INFO_PREFIX),
    lengthPrefixedUtf8(String(SEAL_ENVELOPE_VERSION)),
    lengthPrefixedUtf8(SEAL_ALGORITHM),
    lengthPrefixedUtf8(instanceId),
    lengthPrefixedUtf8(nonce),
  ]);
}

function deriveSealKey(sharedSecret, canonicalSenderPubDer, canonicalRecipientPubDer, context) {
  const salt = Buffer.concat([canonicalSenderPubDer, canonicalRecipientPubDer]);
  const info = buildContextInfo(context);
  return Buffer.from(hkdfSync("sha256", sharedSecret, salt, info, 32));
}

export function sealDekForGuest(dek, guestX25519PublicKeyDerBase64, context) {
  if (!Buffer.isBuffer(dek) || dek.length !== LUKS2_DEK_BYTES) {
    throw new Error(`LUKS2 DEK must be exactly ${LUKS2_DEK_BYTES} bytes.`);
  }
  const rawRecipientPubDer = Buffer.from(guestX25519PublicKeyDerBase64, "base64");
  const recipientPubKey = createPublicKey({ key: rawRecipientPubDer, format: "der", type: "spki" });
  if (recipientPubKey.asymmetricKeyType !== "x25519") {
    throw new Error("Guest encryption key must be an X25519 public key.");
  }
  const canonicalRecipientPubDer = recipientPubKey.export({ type: "spki", format: "der" });

  const ephemeral = generateKeyPairSync("x25519");
  const canonicalSenderPubDer = ephemeral.publicKey.export({ type: "spki", format: "der" });
  const sharedSecret = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipientPubKey,
  });
  let wrappingKey = null;
  try {
    wrappingKey = deriveSealKey(sharedSecret, canonicalSenderPubDer, canonicalRecipientPubDer, context);
    const iv = randomBytes(GCM_IV_BYTES);
    const aad = buildContextInfo(context);
    const cipher = createCipheriv("aes-256-gcm", wrappingKey, iv, { authTagLength: GCM_TAG_BYTES });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: SEAL_ENVELOPE_VERSION,
      algorithm: SEAL_ALGORITHM,
      ephemeralPublicKeyDerBase64: canonicalSenderPubDer.toString("base64"),
      ivBase64: iv.toString("base64"),
      tagBase64: tag.toString("base64"),
      ciphertextBase64: ciphertext.toString("base64"),
    };
  } finally {
    zeroizeBuffer(sharedSecret);
    zeroizeBuffer(wrappingKey);
  }
}

export function unsealDekInGuest(envelope, guestX25519PrivateKeyPem, context) {
  if (!envelope || envelope.version !== SEAL_ENVELOPE_VERSION || envelope.algorithm !== SEAL_ALGORITHM) {
    throw new Error("Unsupported sealed DEK envelope.");
  }
  const recipientPrivateKey = createPrivateKey(guestX25519PrivateKeyPem);
  if (recipientPrivateKey.asymmetricKeyType !== "x25519") {
    throw new Error("Guest decryption key must be an X25519 private key.");
  }
  const canonicalRecipientPubDer = createPublicKey(recipientPrivateKey).export({
    type: "spki",
    format: "der",
  });
  const senderPubKey = createPublicKey({
    key: Buffer.from(envelope.ephemeralPublicKeyDerBase64, "base64"),
    format: "der",
    type: "spki",
  });
  if (senderPubKey.asymmetricKeyType !== "x25519") {
    throw new Error("Invalid ephemeral sender public key.");
  }
  const canonicalSenderPubDer = senderPubKey.export({ type: "spki", format: "der" });

  const iv = Buffer.from(envelope.ivBase64, "base64");
  const tag = Buffer.from(envelope.tagBase64, "base64");
  const ciphertext = Buffer.from(envelope.ciphertextBase64, "base64");
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES || ciphertext.length !== LUKS2_DEK_BYTES) {
    throw new Error("Malformed sealed DEK envelope dimensions.");
  }

  const sharedSecret = diffieHellman({
    privateKey: recipientPrivateKey,
    publicKey: senderPubKey,
  });
  let wrappingKey = null;
  let part1 = null;
  let part2 = null;
  try {
    wrappingKey = deriveSealKey(sharedSecret, canonicalSenderPubDer, canonicalRecipientPubDer, context);
    const decipher = createDecipheriv("aes-256-gcm", wrappingKey, iv, { authTagLength: GCM_TAG_BYTES });
    decipher.setAAD(buildContextInfo(context));
    decipher.setAuthTag(tag);
    part1 = decipher.update(ciphertext);
    part2 = decipher.final();
    const dek = Buffer.concat([part1, part2]);
    if (dek.length !== LUKS2_DEK_BYTES) {
      zeroizeBuffer(dek);
      throw new Error("Unsealed DEK has unexpected length.");
    }
    return dek;
  } finally {
    zeroizeBuffer(part1);
    zeroizeBuffer(part2);
    zeroizeBuffer(sharedSecret);
    zeroizeBuffer(wrappingKey);
  }
}
