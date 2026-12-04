import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { Client, Server, type Algorithms, type KexAlgorithm } from "ssh2";
import { ml_kem768 } from "@noble/post-quantum/ml-kem";
import { generateVerifiedEd25519SshKeyPair } from "@/lib/infrastructure/ed25519-ssh-key";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ssh2Constants = require("ssh2/lib/protocol/constants");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ssh2Kex = require("ssh2/lib/protocol/kex");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { patchSsh2Dir, verifyRuntimePqKex, PATCH_MARKER, PREVIOUS_PATCH_MARKER } = require("../../../../scripts/patch-ssh2-pq-kex.cjs");

function generateHostKey(): string {
  return generateVerifiedEd25519SshKeyPair("hivra-pq-kex-test").privateKeyOpenSsh;
}

function startLoopbackSshServer(
  hostKey: string,
  options?: { kex?: KexAlgorithm[] },
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = new Server(
      {
        hostKeys: [hostKey],
        ...(options?.kex ? { algorithms: { kex: options.kex } } : {}),
      },
      (client) => {
        client.on("error", () => {});
        client.on("authentication", (ctx) => {
          ctx.accept();
        });
        client.on("ready", () => {
          client.on("session", (accept) => {
            const session = accept();
            session.on("exec", (acceptExec, _rejectExec, info) => {
              const stream = acceptExec();
              stream.write(`echo:${info.command}`);
              stream.exit(0);
              stream.end();
            });
          });
        });
      },
    );

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        port: addr.port,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

function runClientExec(
  port: number,
  command: string,
  options?: { triggerRekey?: boolean; algorithms?: Algorithms },
): Promise<{ stdout: string; handshakes: string[]; ciphers: string[] }> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const handshakes: string[] = [];
    const ciphers: string[] = [];

    conn.on("handshake", (negotiated: { kex: string; cs?: { cipher?: string } }) => {
      handshakes.push(negotiated.kex);
      if (negotiated.cs?.cipher) ciphers.push(negotiated.cs.cipher);
    });

    conn.on("ready", () => {
      const execCmd = () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            conn.end();
            return reject(err);
          }
          let stdout = "";
          stream.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          stream.on("close", () => {
            conn.end();
            resolve({ stdout, handshakes, ciphers });
          });
        });
      };

      if (options?.triggerRekey) {
        conn.once("handshake", () => execCmd());
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (conn as any)._protocol.rekey();
      } else {
        execCmd();
      }
    });

    conn.on("error", reject);
    conn.connect({
      host: "127.0.0.1",
      port,
      username: "hivra",
      password: "unused-loopback-password",
      readyTimeout: 10_000,
      ...(options?.algorithms ? { algorithms: options.algorithms } : {}),
    });
  });
}

function buildKexInitPacket(rawLists: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([ssh2Constants.MESSAGE.KEXINIT]),
    Buffer.alloc(16, 0x42),
    rawLists,
    Buffer.alloc(5, 0),
  ]);
}

function buildNegotiatedKex(isServer: boolean) {
  const clientKexInit = buildKexInitPacket(ssh2Kex.DEFAULT_KEXINIT_CLIENT.lists.all);
  const serverKexInit = buildKexInitPacket(ssh2Kex.DEFAULT_KEXINIT_SERVER.lists.all);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const protocol: any = {
    _server: isServer,
    _offer: isServer ? ssh2Kex.DEFAULT_KEXINIT_SERVER : ssh2Kex.DEFAULT_KEXINIT_CLIENT,
    _kexinit: isServer ? serverKexInit : clientKexInit,
    _identRaw: Buffer.from(isServer ? "SSH-2.0-OpenSSH_10.0" : "SSH-2.0-hivra-test"),
    _remoteIdentRaw: Buffer.from(isServer ? "SSH-2.0-hivra-test" : "SSH-2.0-OpenSSH_10.0"),
    _compatFlags: 0,
    _strictMode: false,
    _hostKeys: isServer ? { "ssh-ed25519": {} } : undefined,
    _packetRW: {
      write: {
        allocStartKEX: 5,
        alloc: (size: number) => Buffer.alloc(size + 16),
        finalize: (pkt: Buffer) => pkt,
      },
    },
    _cipher: { encrypt: () => {} },
    _decipher: {},
    disconnect: () => {},
  };
  ssh2Kex.HANDLERS[ssh2Constants.MESSAGE.KEXINIT](
    protocol,
    isServer ? clientKexInit : serverKexInit,
  );
  return protocol._kex;
}

describe("ssh2 post-quantum mlkem768x25519-sha256 key exchange", () => {
  it("lists mlkem768x25519-sha256 first and hardens default ciphers, MACs, and host keys", () => {
    expect(ssh2Constants.mlkem768Supported).toBe(true);
    expect(ssh2Constants.DEFAULT_KEX[0]).toBe("mlkem768x25519-sha256");
    expect(ssh2Constants.DEFAULT_KEX).toContain("curve25519-sha256");
    expect(ssh2Constants.SUPPORTED_KEX[0]).toBe("mlkem768x25519-sha256");
    expect(["aes256-gcm@openssh.com", "chacha20-poly1305@openssh.com"]).toContain(
      ssh2Constants.DEFAULT_CIPHER[0],
    );
    expect(ssh2Constants.DEFAULT_CIPHER).not.toContain("aes192-ctr");
    expect(ssh2Constants.DEFAULT_MAC).toEqual([
      "hmac-sha2-512-etm@openssh.com",
      "hmac-sha2-256-etm@openssh.com",
    ]);
    expect(ssh2Constants.DEFAULT_SERVER_HOST_KEY).not.toContain("ssh-rsa");
    expect(ssh2Constants.DEFAULT_SERVER_HOST_KEY[0]).toBe("ssh-ed25519");
    expect(() => verifyRuntimePqKex(path.resolve(__dirname, "../../../.."))).not.toThrow();
  });

  it("negotiates mlkem768x25519-sha256 by default, with pinned serverHostKey, and across rekey", async () => {
    const hostKey = generateHostKey();
    const srv = await startLoopbackSshServer(hostKey);
    try {
      const result = await runClientExec(srv.port, "ping-pq", {
        triggerRekey: true,
        algorithms: { serverHostKey: ["ssh-ed25519"] },
      });
      expect(result.stdout).toBe("echo:ping-pq");
      expect(result.handshakes).toEqual([
        "mlkem768x25519-sha256",
        "mlkem768x25519-sha256",
      ]);
      expect(result.ciphers).toEqual([
        ssh2Constants.DEFAULT_CIPHER[0],
        ssh2Constants.DEFAULT_CIPHER[0],
      ]);
    } finally {
      await srv.close();
    }
  });

  it("falls back cleanly to curve25519-sha256 against classical-only servers", async () => {
    const hostKey = generateHostKey();
    const srv = await startLoopbackSshServer(hostKey, { kex: ["curve25519-sha256"] });
    try {
      const result = await runClientExec(srv.port, "ping-classical");
      expect(result.stdout).toBe("echo:ping-classical");
      expect(result.handshakes).toEqual(["curve25519-sha256"]);
    } finally {
      await srv.close();
    }
  });

  it("rejects malformed payload boundaries, invalid ML-KEM modulus, all-zero X25519, and reuse", () => {
    for (const badLen of [1119, 1121]) {
      const kex = buildNegotiatedKex(false);
      expect(kex.getPublicKey().length).toBe(1184 + 32);
      const err = kex.computeSecret(Buffer.alloc(badLen));
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("Invalid server reply length");
      // Second call on the same instance must fail closed rather than regenerate keys.
      const reuseErr = kex.computeSecret(Buffer.alloc(1120));
      expect(reuseErr).toBeInstanceOf(Error);
      expect((reuseErr as Error).message).toContain("already computed");
    }

    // Client rejects all-zero X25519 peer point
    const kexZero = buildNegotiatedKex(false);
    const init = kexZero.getPublicKey();
    const { cipherText } = ml_kem768.encapsulate(init.subarray(0, 1184));
    const badReply = Buffer.concat([Buffer.from(cipherText), Buffer.alloc(32, 0)]);
    const zeroErr = kexZero.computeSecret(badReply);
    expect(zeroErr).toBeInstanceOf(Error);
    expect((zeroErr as Error).message).toMatch(/all-zero X25519|failed during derivation/i);

    // Server rejects off-by-one client init lengths
    for (const badLen of [1215, 1217]) {
      const srvKex = buildNegotiatedKex(true);
      const err = srvKex.computeSecret(Buffer.alloc(badLen));
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("Invalid client init length");
    }

    // Server enforces FIPS 203 Section 7.2 encapsulation key modulus (< 3329)
    const srvModKex = buildNegotiatedKex(true);
    const invalidModInit = Buffer.concat([
      Buffer.alloc(1184, 0xff),
      init.subarray(1184),
    ]);
    const modErr = srvModKex.computeSecret(invalidModInit);
    expect(modErr).toBeInstanceOf(Error);
    expect((modErr as Error).message).toContain("Invalid ML-KEM-768 encapsulation key modulus");

    // Server rejects all-zero client X25519 peer key
    const srvZeroKex = buildNegotiatedKex(true);
    const validMlkemBadX25519 = Buffer.concat([
      init.subarray(0, 1184),
      Buffer.alloc(32, 0),
    ]);
    const srvZeroErr = srvZeroKex.computeSecret(validMlkemBadX25519);
    expect(srvZeroErr).toBeInstanceOf(Error);
    expect((srvZeroErr as Error).message).toMatch(/all-zero X25519|failed during derivation/i);
  });

  it("patch-ssh2-pq-kex.cjs patches clean files, is idempotent, and fails closed on drift", () => {
    const ssh2Root = path.dirname(require.resolve("ssh2/package.json"));
    const first = patchSsh2Dir(ssh2Root);
    expect(first.status).toBe("already_patched");

    const constantsSrc = fs.readFileSync(path.join(ssh2Root, "lib/protocol/constants.js"), "utf8");
    const kexSrc = fs.readFileSync(path.join(ssh2Root, "lib/protocol/kex.js"), "utf8");
    expect(constantsSrc).toContain(PATCH_MARKER);
    expect(kexSrc).toContain(PATCH_MARKER);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ssh2-patch-failclosed-"));
    try {
      const protoDir = path.join(tmpRoot, "lib", "protocol");
      fs.mkdirSync(protoDir, { recursive: true });
      fs.writeFileSync(path.join(protoDir, "constants.js"), "// unrecognized ssh2 version\n");
      fs.writeFileSync(path.join(protoDir, "kex.js"), "// unrecognized ssh2 version\n");
      expect(() => patchSsh2Dir(tmpRoot)).toThrow(/anchor not found/);

      // Partial patch state must also fail closed
      fs.writeFileSync(path.join(protoDir, "constants.js"), `${PATCH_MARKER}\n`);
      fs.writeFileSync(path.join(protoDir, "kex.js"), "// unpatched\n");
      expect(() => patchSsh2Dir(tmpRoot)).toThrow(/partial patch/);

      // Clean upgrade from v2 marker to v3 must succeed and become idempotent
      const v2Constants = constantsSrc
        .replace(PATCH_MARKER, PREVIOUS_PATCH_MARKER)
        .replace(
          `const DEFAULT_SERVER_HOST_KEY = [\n  'ecdsa-sha2-nistp256',\n  'ecdsa-sha2-nistp384',\n  'ecdsa-sha2-nistp521',\n  'rsa-sha2-512', // RFC 8332\n  'rsa-sha2-256', // RFC 8332\n];`,
          `const DEFAULT_SERVER_HOST_KEY = [\n  'ecdsa-sha2-nistp256',\n  'ecdsa-sha2-nistp384',\n  'ecdsa-sha2-nistp521',\n  'rsa-sha2-512', // RFC 8332\n  'rsa-sha2-256', // RFC 8332\n  'ssh-rsa',\n];`,
        )
        .replace(
          /let DEFAULT_CIPHER = \[\n  \/\/ Prefer 256-bit AEAD first[\s\S]*?\n\}/,
          `let DEFAULT_CIPHER = [\n  // http://tools.ietf.org/html/rfc5647\n  'aes128-gcm@openssh.com',\n  'aes256-gcm@openssh.com',\n\n  // http://tools.ietf.org/html/rfc4344#section-4\n  'aes128-ctr',\n  'aes192-ctr',\n  'aes256-ctr',\n];\nif (cpuInfo && cpuInfo.flags && !cpuInfo.flags.aes) {\n  // We know for sure the CPU does not support AES acceleration\n  if (bindingAvailable)\n    DEFAULT_CIPHER.unshift('chacha20-poly1305@openssh.com');\n  else\n    DEFAULT_CIPHER.push('chacha20-poly1305@openssh.com');\n} else if (bindingAvailable && cpuInfo && cpuInfo.arch === 'x86') {\n  // Places chacha20-poly1305 immediately after GCM ciphers since GCM ciphers\n  // seem to outperform it on x86, but it seems to be faster than CTR ciphers\n  DEFAULT_CIPHER.splice(4, 0, 'chacha20-poly1305@openssh.com');\n} else {\n  DEFAULT_CIPHER.push('chacha20-poly1305@openssh.com');\n}`,
        )
        .replace(
          `const DEFAULT_MAC = [\n  'hmac-sha2-512-etm@openssh.com',\n  'hmac-sha2-256-etm@openssh.com',\n].filter(canUseMAC);`,
          `const DEFAULT_MAC = [\n  'hmac-sha2-256-etm@openssh.com',\n  'hmac-sha2-512-etm@openssh.com',\n  'hmac-sha1-etm@openssh.com',\n  'hmac-sha2-256',\n  'hmac-sha2-512',\n  'hmac-sha1',\n].filter(canUseMAC);`,
        );
      const v2Kex = kexSrc.replace(PATCH_MARKER, PREVIOUS_PATCH_MARKER);
      fs.writeFileSync(path.join(protoDir, "constants.js"), v2Constants);
      fs.writeFileSync(path.join(protoDir, "kex.js"), v2Kex);
      expect(patchSsh2Dir(tmpRoot).status).toBe("upgraded");
      expect(patchSsh2Dir(tmpRoot).status).toBe("already_patched");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
