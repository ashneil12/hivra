import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  initDaemonCa,
  initDaemonCaAsync,
  isCertificateActive,
  signDaemonCsr,
  signDaemonCsrAsync,
} from "../daemon-ca";

describe("daemon-ca", () => {
  it("initializes an X.509 v3 CA (CA:TRUE) and signs verifiable clientAuth certs synchronously and asynchronously", async () => {
    const ca = initDaemonCa({ commonName: "Hivra Test CA" });
    const caCert = new X509Certificate(ca.caCertPem);
    expect(caCert.ca).toBe(true);

    const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-csr-"));
    try {
      const keyPath = path.join(dir, "host.key");
      const csrPath = path.join(dir, "host.csr");
      execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath], { stdio: "pipe" });
      execFileSync("openssl", ["req", "-new", "-key", keyPath, "-subj", "/CN=host-node-1", "-out", csrPath], { stdio: "pipe" });
      const csrPem = readFileSync(csrPath, "utf8");

      const signed = signDaemonCsr({ caCertPem: ca.caCertPem, caKeyPem: ca.caKeyPem, csrPem, days: 30 });
      const clientCert = new X509Certificate(signed.certPem);
      expect(clientCert.ca).toBe(false);
      expect(clientCert.verify(caCert.publicKey)).toBe(true);
      expect(isCertificateActive(signed)).toBe(true);
      expect(isCertificateActive({ ...signed, revokedAt: new Date().toISOString() })).toBe(false);

      const asyncCa = await initDaemonCaAsync({ commonName: "!!!" }); // falls back safely
      const asyncCaCert = new X509Certificate(asyncCa.caCertPem);
      expect(asyncCaCert.ca).toBe(true);
      const asyncSigned = await signDaemonCsrAsync({
        caCertPem: asyncCa.caCertPem,
        caKeyPem: asyncCa.caKeyPem,
        csrPem,
        days: 15,
      });
      expect(new X509Certificate(asyncSigned.certPem).verify(asyncCaCert.publicKey)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
