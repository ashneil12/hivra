#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PATCH_MARKER = "/* hivra-ssh2-mlkem768x25519-sha256-v2 */";

const CONSTANTS_TARGET = `const curve25519Supported = (typeof crypto.diffieHellman === 'function'
                             && typeof crypto.generateKeyPairSync === 'function'
                             && typeof crypto.createPublicKey === 'function');`;

const CONSTANTS_REPLACEMENT = `${PATCH_MARKER}
const curve25519Supported = (typeof crypto.diffieHellman === 'function'
                             && typeof crypto.generateKeyPairSync === 'function'
                             && typeof crypto.createPublicKey === 'function');

const mlkem768Supported = (() => {
  if (!curve25519Supported)
    return false;
  try {
    const { ml_kem768 } = require('@noble/post-quantum/ml-kem');
    return typeof ml_kem768?.keygen === 'function'
      && typeof ml_kem768?.encapsulate === 'function'
      && typeof ml_kem768?.decapsulate === 'function';
  } catch {
    return false;
  }
})();`;

const CONSTANTS_KEX_TARGET = `if (curve25519Supported) {
  DEFAULT_KEX.unshift('curve25519-sha256');
  DEFAULT_KEX.unshift('curve25519-sha256@libssh.org');
}`;

const CONSTANTS_KEX_REPLACEMENT = `if (curve25519Supported) {
  DEFAULT_KEX.unshift('curve25519-sha256');
  DEFAULT_KEX.unshift('curve25519-sha256@libssh.org');
}
if (mlkem768Supported) {
  DEFAULT_KEX.unshift('mlkem768x25519-sha256');
}`;

const CONSTANTS_EXPORT_TARGET = `  curve25519Supported,
  eddsaSupported,`;

const CONSTANTS_EXPORT_REPLACEMENT = `  curve25519Supported,
  mlkem768Supported,
  eddsaSupported,`;

const KEX_CRYPTO_TARGET = `  generateKeyPairSync,
  randomFillSync,
} = require('crypto');`;

const KEX_CRYPTO_REPLACEMENT = `${PATCH_MARKER}
  generateKeyPairSync,
  randomBytes,
  randomFillSync,
  timingSafeEqual,
} = require('crypto');`;

const KEX_CONSTANTS_TARGET = `  COMPAT,
  curve25519Supported,`;

const KEX_CONSTANTS_REPLACEMENT = `  COMPAT,
  curve25519Supported,
  mlkem768Supported,`;

const KEX_CLASS_TARGET = `  class Curve25519Exchange extends KeyExchange {`;

const KEX_CLASS_REPLACEMENT = `  const MLKEM768_PK_LEN = 1184;
  const MLKEM768_EK_POLY_BYTES = 1152;
  const MLKEM768_Q = 3329;
  const MLKEM768_CT_LEN = 1088;
  const X25519_PUB_LEN = 32;
  const MLKEM768_X25519_CLIENT_INIT_LEN = MLKEM768_PK_LEN + X25519_PUB_LEN;
  const MLKEM768_X25519_SERVER_REPLY_LEN = MLKEM768_CT_LEN + X25519_PUB_LEN;
  const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
  const ZERO_32 = Buffer.alloc(32);

  let mlKem768Mod;
  function getMlKem768() {
    if (!mlKem768Mod) {
      mlKem768Mod = require('@noble/post-quantum/ml-kem').ml_kem768;
    }
    return mlKem768Mod;
  }

  // FIPS 203 Section 7.2 encapsulation key modulus check: every 12-bit coefficient
  // in the encoded vector (first 1152 bytes) must be strictly less than q = 3329.
  function validateMlkem768EncapsulationKey(ek) {
    if (!Buffer.isBuffer(ek) || ek.length !== MLKEM768_PK_LEN) {
      throw new Error('Invalid ML-KEM-768 encapsulation key length');
    }
    for (let i = 0; i < MLKEM768_EK_POLY_BYTES; i += 3) {
      const b0 = ek[i];
      const b1 = ek[i + 1];
      const b2 = ek[i + 2];
      const c0 = b0 | ((b1 & 0x0f) << 8);
      const c1 = (b1 >> 4) | (b2 << 4);
      if (c0 >= MLKEM768_Q || c1 >= MLKEM768_Q) {
        throw new Error('Invalid ML-KEM-768 encapsulation key modulus');
      }
    }
  }

  function computeX25519SharedSecret(privateKey, peerRawPubKey) {
    if (!Buffer.isBuffer(peerRawPubKey) || peerRawPubKey.length !== X25519_PUB_LEN) {
      throw new Error('Invalid X25519 public key length');
    }
    const spki = Buffer.concat([X25519_SPKI_PREFIX, peerRawPubKey]);
    const shared = diffieHellman({
      privateKey,
      publicKey: createPublicKey({
        key: spki,
        type: 'spki',
        format: 'der',
      }),
    });
    if (!Buffer.isBuffer(shared) || shared.length !== 32 || timingSafeEqual(shared, ZERO_32)) {
      throw new Error('Invalid all-zero X25519 shared secret');
    }
    return shared;
  }

  class Mlkem768X25519Exchange extends KeyExchange {
    constructor(hashName, ...args) {
      super(...args);

      this.type = 'mlkem768x25519';
      this.hashName = hashName;
      this._x25519Keys = null;
      this._mlkemKeys = null;
      this._clientInit = null;
      this._serverReply = null;
      this._secretComputed = false;
    }
    generateKeys() {
      if (!this._x25519Keys)
        this._x25519Keys = generateKeyPairSync('x25519');
      if (!this._protocol._server && !this._mlkemKeys) {
        const seed = randomBytes(64);
        try {
          this._mlkemKeys = getMlKem768().keygen(seed);
        } finally {
          seed.fill(0);
        }
      }
    }
    getPublicKey() {
      if (this._protocol._server) {
        if (!this._serverReply)
          throw new Error('Server hybrid reply not initialized');
        return this._serverReply;
      }
      if (!this._clientInit) {
        this.generateKeys();
        const x25519Pub = this._x25519Keys.publicKey
          .export({ type: 'spki', format: 'der' })
          .subarray(-X25519_PUB_LEN);
        this._clientInit = Buffer.concat([
          Buffer.from(this._mlkemKeys.publicKey),
          x25519Pub,
        ]);
      }
      return this._clientInit;
    }
    convertPublicKey(key) {
      return key;
    }
    computeSecret(otherPublicKey) {
      if (this._secretComputed) {
        return new Error('Hybrid key exchange secret already computed');
      }
      this._secretComputed = true;

      let pqRaw = null;
      let clSecret = null;
      try {
        if (!Buffer.isBuffer(otherPublicKey))
          return new Error('Invalid hybrid key exchange payload');

        const mlkem = getMlKem768();

        if (this._protocol._server) {
          this.generateKeys();
          if (otherPublicKey.length !== MLKEM768_X25519_CLIENT_INIT_LEN) {
            return new Error(
              \`Invalid client init length: \${otherPublicKey.length} (expected \${MLKEM768_X25519_CLIENT_INIT_LEN})\`
            );
          }
          const clientMlkemPk = otherPublicKey.subarray(0, MLKEM768_PK_LEN);
          const clientX25519Pub = otherPublicKey.subarray(MLKEM768_PK_LEN);
          validateMlkem768EncapsulationKey(clientMlkemPk);
          clSecret = computeX25519SharedSecret(this._x25519Keys.privateKey, clientX25519Pub);
          const { cipherText, sharedSecret } = mlkem.encapsulate(clientMlkemPk);
          pqRaw = sharedSecret;
          const serverX25519Pub = this._x25519Keys.publicKey
            .export({ type: 'spki', format: 'der' })
            .subarray(-X25519_PUB_LEN);
          this._serverReply = Buffer.concat([
            Buffer.from(cipherText),
            serverX25519Pub,
          ]);
        } else {
          if (!this._mlkemKeys || !this._x25519Keys) {
            return new Error('Client hybrid keypair not initialized');
          }
          if (otherPublicKey.length !== MLKEM768_X25519_SERVER_REPLY_LEN) {
            return new Error(
              \`Invalid server reply length: \${otherPublicKey.length} (expected \${MLKEM768_X25519_SERVER_REPLY_LEN})\`
            );
          }
          const ct = otherPublicKey.subarray(0, MLKEM768_CT_LEN);
          const serverX25519Pub = otherPublicKey.subarray(MLKEM768_CT_LEN);
          clSecret = computeX25519SharedSecret(this._x25519Keys.privateKey, serverX25519Pub);
          pqRaw = mlkem.decapsulate(ct, this._mlkemKeys.secretKey);
        }

        const pqBuf = Buffer.from(pqRaw.buffer, pqRaw.byteOffset, pqRaw.byteLength);
        return createHash('sha256')
          .update(pqBuf)
          .update(clSecret)
          .digest();
      } catch (ex) {
        return ex instanceof Error ? ex : new Error(String(ex));
      } finally {
        if (pqRaw) pqRaw.fill(0);
        if (clSecret) clSecret.fill(0);
        if (this._mlkemKeys && this._mlkemKeys.secretKey) {
          this._mlkemKeys.secretKey.fill(0);
          this._mlkemKeys = null;
        }
        this._x25519Keys = null;
      }
    }
  }

  class Curve25519Exchange extends KeyExchange {`;

const KEX_SWITCH_TARGET = `        case 'curve25519-sha256':`;

const KEX_SWITCH_REPLACEMENT = `        case 'mlkem768x25519-sha256':
          if (!mlkem768Supported)
            break;
          return new Mlkem768X25519Exchange('sha256', ...args);

        case 'curve25519-sha256':`;

function replaceOnce(source, target, replacement, label) {
  const firstIdx = source.indexOf(target);
  if (firstIdx === -1) {
    throw new Error(`patch-ssh2-pq-kex: anchor not found for ${label}`);
  }
  if (source.indexOf(target, firstIdx + target.length) !== -1) {
    throw new Error(`patch-ssh2-pq-kex: duplicate anchor found for ${label}`);
  }
  return source.slice(0, firstIdx) + replacement + source.slice(firstIdx + target.length);
}

function writeAtomic(filePath, content) {
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function patchSsh2Dir(ssh2Root) {
  const constantsPath = path.join(ssh2Root, "lib", "protocol", "constants.js");
  const kexPath = path.join(ssh2Root, "lib", "protocol", "kex.js");

  if (!fs.existsSync(constantsPath) || !fs.existsSync(kexPath)) {
    throw new Error(`patch-ssh2-pq-kex: expected ssh2 protocol files missing under ${ssh2Root}`);
  }

  const origConstants = fs.readFileSync(constantsPath, "utf8");
  const origKex = fs.readFileSync(kexPath, "utf8");

  const hasMarkerConstants = origConstants.includes(PATCH_MARKER);
  const hasMarkerKex = origKex.includes(PATCH_MARKER);

  if (hasMarkerConstants && hasMarkerKex) {
    return { status: "already_patched", constantsPath, kexPath };
  }

  if (hasMarkerConstants !== hasMarkerKex) {
    throw new Error("patch-ssh2-pq-kex: partial patch detected; reinstall ssh2 cleanly");
  }

  const hasNativeConstants = origConstants.includes("'mlkem768x25519-sha256'");
  const hasNativeKex = origKex.includes("'mlkem768x25519-sha256'");
  if (hasNativeConstants && hasNativeKex && !origConstants.includes("hivra-ssh2-mlkem768x25519-sha256")) {
    return { status: "upstream_native", constantsPath, kexPath };
  }
  if (hasNativeConstants || hasNativeKex) {
    throw new Error("patch-ssh2-pq-kex: unexpected or outdated ssh2 patch state; reinstall ssh2 cleanly");
  }

  let nextConstants = replaceOnce(origConstants, CONSTANTS_TARGET, CONSTANTS_REPLACEMENT, "constants.curve25519Supported");
  nextConstants = replaceOnce(nextConstants, CONSTANTS_KEX_TARGET, CONSTANTS_KEX_REPLACEMENT, "constants.DEFAULT_KEX");
  nextConstants = replaceOnce(nextConstants, CONSTANTS_EXPORT_TARGET, CONSTANTS_EXPORT_REPLACEMENT, "constants.exports");

  let nextKex = replaceOnce(origKex, KEX_CRYPTO_TARGET, KEX_CRYPTO_REPLACEMENT, "kex.crypto");
  nextKex = replaceOnce(nextKex, KEX_CONSTANTS_TARGET, KEX_CONSTANTS_REPLACEMENT, "kex.constants");
  nextKex = replaceOnce(nextKex, KEX_CLASS_TARGET, KEX_CLASS_REPLACEMENT, "kex.Curve25519Exchange");
  nextKex = replaceOnce(nextKex, KEX_SWITCH_TARGET, KEX_SWITCH_REPLACEMENT, "kex.createKeyExchange");

  writeAtomic(constantsPath, nextConstants);
  writeAtomic(kexPath, nextKex);
  return { status: "patched", constantsPath, kexPath };
}

function verifyRuntimePqKex(dashboardRoot) {
  const constantsPath = require.resolve("ssh2/lib/protocol/constants", { paths: [dashboardRoot] });
  delete require.cache[constantsPath];
  const constants = require(constantsPath);
  if (!constants.mlkem768Supported || constants.DEFAULT_KEX[0] !== "mlkem768x25519-sha256") {
    throw new Error(
      `patch-ssh2-pq-kex: runtime verification failed (mlkem768Supported=${constants.mlkem768Supported}, firstKex=${constants.DEFAULT_KEX[0]})`
    );
  }
}

if (require.main === module) {
  const dashboardRoot = path.resolve(__dirname, "..");
  const pkgPath = require.resolve("ssh2/package.json", { paths: [dashboardRoot] });
  const result = patchSsh2Dir(path.dirname(pkgPath));
  verifyRuntimePqKex(dashboardRoot);
  if (process.env.HIVRA_QUIET_POSTINSTALL !== "1") {
    console.log(`patch-ssh2-pq-kex: ${result.status}`);
  }
}

module.exports = { patchSsh2Dir, verifyRuntimePqKex, PATCH_MARKER };
