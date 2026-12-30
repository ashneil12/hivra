#!/usr/bin/env python3
"""Unit & security tests for Tier 2 Confidential Compute guest initrd & image builder."""

from __future__ import annotations

import base64
import http.server
import importlib.util
import json
import os
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, x25519
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CONF_DIR = Path(__file__).resolve().parent
ATTEST_INIT_PATH = CONF_DIR / "hivra-attest-init.py"
BUILD_SCRIPT_PATH = CONF_DIR / "build-confidential-image.sh"

_spec = importlib.util.spec_from_file_location("hivra_attest_init", ATTEST_INIT_PATH)
assert _spec and _spec.loader
attest_init = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(attest_init)


def _seal_dek_for_test(dek: bytes, recipient_pub_der: bytes, instance_id: str, nonce: str) -> dict:
    sender_priv = x25519.X25519PrivateKey.generate()
    sender_pub_der = sender_priv.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    recipient_pub = serialization.load_der_public_key(recipient_pub_der)
    shared = sender_priv.exchange(recipient_pub)
    info = attest_init._build_dek_seal_context_info(instance_id, nonce)
    key = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=sender_pub_der + recipient_pub_der,
        info=info,
    ).derive(shared)
    iv = os.urandom(12)
    ct_and_tag = AESGCM(key).encrypt(iv, dek, info)
    return {
        "version": 1,
        "algorithm": "x25519-hkdf-sha256-aes-256-gcm",
        "ephemeralPublicKeyDerBase64": base64.b64encode(sender_pub_der).decode("ascii"),
        "ivBase64": base64.b64encode(iv).decode("ascii"),
        "tagBase64": base64.b64encode(ct_and_tag[-16:]).decode("ascii"),
        "ciphertextBase64": base64.b64encode(ct_and_tag[:-16]).decode("ascii"),
    }


class ConfidentialAttestInitTests(unittest.TestCase):
    def test_unseals_kbs_dek_unlocks_luks_and_zeroizes_memory(self) -> None:
        instance_id = "11111111-1111-4111-8111-111111111111"
        owner_hash = "a" * 64
        expected_dek = bytes(range(64))
        nonce = "test-nonce-2026-12-29-attested"
        received_requests: list[dict] = []

        class MockKbsHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                received_requests.append({"path": self.path, "body": body})
                if self.path == "/v1/attest/challenge":
                    resp = {"challengeId": "chg-1", "nonce": nonce}
                elif self.path == "/v1/attest/release":
                    pub_der = base64.b64decode(body["teeEphemPubDerBase64"])
                    expected_rd = attest_init.compute_confidential_report_data(
                        instance_id=instance_id,
                        nonce=nonce,
                        tee_ephem_pub_der=pub_der,
                        owner_auth_pubkey_hash=owner_hash,
                    )
                    raw_quote = base64.b64decode(body["rawQuoteBase64"])
                    assert raw_quote == expected_rd, "report_data mismatch in mock quote"
                    sealed = _seal_dek_for_test(expected_dek, pub_der, instance_id, nonce)
                    resp = {
                        "ok": True,
                        "sealedDek": sealed,
                        "receipt": {"measurementDigest": "b" * 96, "tcbVersion": "bl=3,tee=0,snp=14,ucode=115"},
                    }
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                encoded = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        server = http.server.HTTPServer(("127.0.0.1", 0), MockKbsHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        captured_dek_ref: list[bytearray] = []
        observed_dek_copy: list[bytes] = []

        def fake_luks_opener(device: str, mapper: str, dek: bytearray) -> None:
            self.assertEqual(device, "/dev/sdb")
            self.assertEqual(mapper, "hivra-workspace")
            observed_dek_copy.append(bytes(dek))
            captured_dek_ref.append(dek)

        try:
            kbs_url = f"http://127.0.0.1:{server.server_address[1]}"
            result = attest_init.run_attested_unlock(
                kbs_url=kbs_url,
                instance_id=instance_id,
                hardware="amd-sev-snp",
                device="/dev/sdb",
                mapper_name="hivra-workspace",
                owner_auth_pubkey_hash=owner_hash,
                allow_insecure_loopback=True,
                quote_provider=lambda hw, rd: (rd, "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----"),
                luks_opener=fake_luks_opener,
            )
            self.assertTrue(result["ok"])
            self.assertEqual(observed_dek_copy, [expected_dek])
            self.assertEqual(bytes(captured_dek_ref[0]), b"\x00" * 64)
            self.assertEqual(len(received_requests), 2)
        finally:
            server.shutdown()
            server.server_close()

    def test_refuses_insecure_urls_root_devices_option_injection_and_tampered_ciphertext(self) -> None:
        # Plaintext remote HTTP, localhost DNS, and default loopback HTTP without opt-in flag
        with self.assertRaisesRegex(ValueError, "must use https://"):
            attest_init._parse_validated_kbs_url("http://kbs.example.com:8443")
        with self.assertRaisesRegex(ValueError, "must use https://"):
            attest_init._parse_validated_kbs_url("http://localhost:8443", allow_insecure_loopback=True)
        with self.assertRaisesRegex(ValueError, "must use https://"):
            attest_init._parse_validated_kbs_url("http://127.0.0.1:8443", allow_insecure_loopback=False)
        with self.assertRaisesRegex(ValueError, "query parameters"):
            attest_init._parse_validated_kbs_url("https://kbs.example.com/v1?x=1")

        # Root OS devices (/dev/sda, /dev/vda, /dev/nvme0n1) refused
        for dev in ("/dev/sda", "/dev/vda", "/dev/nvme0n1"):
            with self.assertRaisesRegex(ValueError, "root block device"):
                attest_init.unlock_luks2_with_dek(dev, "hivra-workspace", bytearray(64))

        # Leading-hyphen option injection in mapper_name refused
        with self.assertRaisesRegex(ValueError, "Invalid LUKS mapper name"):
            attest_init.unlock_luks2_with_dek("/dev/sdb", "--allow-discards", bytearray(64))

        # Tampered ciphertext refused
        priv, pub_der = attest_init.generate_ephemeral_x25519()
        sealed = _seal_dek_for_test(
            b"\x42" * 64,
            pub_der,
            "11111111-1111-4111-8111-111111111111",
            "nonce-1234567890abcdef",
        )
        ct = bytearray(base64.b64decode(sealed["ciphertextBase64"]))
        ct[0] ^= 0xFF
        sealed["ciphertextBase64"] = base64.b64encode(bytes(ct)).decode("ascii")
        with self.assertRaises(Exception):
            attest_init.unseal_dek_envelope(
                sealed,
                priv,
                instance_id="11111111-1111-4111-8111-111111111111",
                enrollment_nonce="nonce-1234567890abcdef",
            )

    def test_cross_language_node_crypto_seal_parity(self) -> None:
        """Proves Node.js X25519+HKDF-SHA256+AES-256-GCM sealing and instanceId-bound report_data match Python byte-for-byte."""
        priv, pub_der = attest_init.generate_ephemeral_x25519()
        instance_id = "33333333-3333-4333-8333-333333333333"
        nonce = "node-py-parity-nonce-2026"
        owner_hash = "d" * 64
        node_script = """
const c = require('node:crypto');
const inp = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const lp = (b) => { const h = Buffer.alloc(4); h.writeUInt32BE(b.length, 0); return Buffer.concat([h, b]); };
const rd = c.createHash('sha512').update(Buffer.concat([
  lp(Buffer.from('hivra-confidential-attest-v1')),
  lp(Buffer.from(inp.instanceId)),
  lp(Buffer.from(inp.nonce)),
  lp(Buffer.from(inp.pubDerB64, 'base64')),
  lp(Buffer.from(inp.ownerHash)),
])).digest('hex');
const dek = c.randomBytes(64);
const recipientPubDer = Buffer.from(inp.pubDerB64, 'base64');
const recipientPub = c.createPublicKey({ key: recipientPubDer, format: 'der', type: 'spki' });
const ephem = c.generateKeyPairSync('x25519');
const senderPubDer = ephem.publicKey.export({ type: 'spki', format: 'der' });
const shared = c.diffieHellman({ privateKey: ephem.privateKey, publicKey: recipientPub });
const info = Buffer.concat([
  lp(Buffer.from('hivra-luks2-dek-seal-v1')),
  lp(Buffer.from('1')),
  lp(Buffer.from('x25519-hkdf-sha256-aes-256-gcm')),
  lp(Buffer.from(inp.instanceId)),
  lp(Buffer.from(inp.nonce)),
]);
const key = Buffer.from(c.hkdfSync('sha256', shared, Buffer.concat([senderPubDer, recipientPubDer]), info, 32));
const iv = c.randomBytes(12);
const cipher = c.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
cipher.setAAD(info);
const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
const tag = cipher.getAuthTag();
console.log(JSON.stringify({
  reportDataHex: rd,
  dekHex: dek.toString('hex'),
  sealed: {
    version: 1,
    algorithm: 'x25519-hkdf-sha256-aes-256-gcm',
    ephemeralPublicKeyDerBase64: senderPubDer.toString('base64'),
    ivBase64: iv.toString('base64'),
    tagBase64: tag.toString('base64'),
    ciphertextBase64: ct.toString('base64'),
  }
}));
"""
        proc = subprocess.run(
            ["node", "-e", node_script],
            input=json.dumps({
                "pubDerB64": base64.b64encode(pub_der).decode("ascii"),
                "instanceId": instance_id,
                "nonce": nonce,
                "ownerHash": owner_hash,
            }),
            capture_output=True,
            text=True,
            check=True,
        )
        out = json.loads(proc.stdout)
        py_rd = attest_init.compute_confidential_report_data(
            instance_id=instance_id,
            nonce=nonce,
            tee_ephem_pub_der=pub_der,
            owner_auth_pubkey_hash=owner_hash,
        )
        self.assertEqual(py_rd.hex(), out["reportDataHex"])
        unsealed = attest_init.unseal_dek_envelope(
            out["sealed"],
            priv,
            instance_id=instance_id,
            enrollment_nonce=nonce,
        )
        self.assertEqual(bytes(unsealed).hex(), out["dekHex"])


class BuildConfidentialImageTests(unittest.TestCase):
    def _setup_fixture(self, tmp: Path) -> dict[str, Path]:
        rootfs = tmp / "rootfs"
        (rootfs / "etc" / "ssh").mkdir(parents=True)
        # Clean sshd_config must be accepted on the happy path (regression for set -e grep exit 1)
        (rootfs / "etc" / "ssh" / "sshd_config").write_text(
            "PermitRootLogin no\nPasswordAuthentication no\nPubkeyAuthentication no\n",
            encoding="utf-8",
        )
        (rootfs / "usr" / "local" / "lib" / "hivra").mkdir(parents=True)
        kconf = tmp / "kernel.config"
        kconf.write_text(
            "CONFIG_AMD_MEM_ENCRYPT=y\nCONFIG_SEV_GUEST=y\nCONFIG_INTEL_TDX_GUEST=y\nCONFIG_DM_VERITY=y\n",
            encoding="utf-8",
        )
        ovmf = tmp / "OVMF_CODE.fd"
        ovmf.write_bytes(b"ovmf-fixture")
        kernel = tmp / "vmlinuz"
        kernel.write_bytes(b"kernel-fixture")
        initrd = tmp / "initrd.img"
        initrd.write_bytes(b"initrd-fixture")
        accessd = tmp / "hivra-accessd.mjs"
        accessd.write_bytes(b"// pinned accessd fixture\n")
        (rootfs / "usr" / "local" / "lib" / "hivra" / "hivra-accessd.mjs").write_bytes(
            accessd.read_bytes()
        )

        priv = ed25519.Ed25519PrivateKey.generate()
        key_path = tmp / "release-ed25519.pem"
        key_path.write_bytes(
            priv.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.PKCS8,
                encryption_algorithm=serialization.NoEncryption(),
            )
        )
        return {
            "rootfs": rootfs,
            "kconf": kconf,
            "ovmf": ovmf,
            "kernel": kernel,
            "initrd": initrd,
            "accessd": accessd,
            "key_path": key_path,
            "priv": priv,
        }

    def _run_builder(self, fx: dict, out: Path, extra_args: list[str] | None = None) -> subprocess.CompletedProcess[str]:
        cmd = [
            "bash",
            str(BUILD_SCRIPT_PATH),
            "--release-id",
            "hivra-cvm-2026.12.29",
            "--published-at",
            "2026-12-29T00:00:00Z",
            "--expires-at",
            "2027-06-29T00:00:00Z",
            "--kernel-version",
            "6.8.12-hivra-cvm",
            "--kernel-config",
            str(fx["kconf"]),
            "--ovmf",
            str(fx["ovmf"]),
            "--kernel",
            str(fx["kernel"]),
            "--initrd",
            str(fx["initrd"]),
            "--rootfs-dir",
            str(fx["rootfs"]),
            "--accessd",
            str(fx["accessd"]),
            "--dm-verity-root-hash",
            "1" * 64,
            "--sev-snp-launch-digest",
            "a" * 96,
            "--tdx-mrtd",
            "b" * 96,
            "--tdx-rtmr1",
            "c" * 96,
            "--tdx-rtmr2",
            "d" * 96,
            "--tdx-qe-mrsigner",
            "7" * 64,
            "--tdx-qe-isv-prod-id",
            "2",
            "--tdx-min-qe-isv-svn",
            "1",
            "--release-signing-key",
            str(fx["key_path"]),
            "--output-manifest",
            str(out),
        ]
        if extra_args:
            cmd.extend(extra_args)
        return subprocess.run(cmd, capture_output=True, text=True, check=False)

    def test_produces_deterministic_signed_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            fx = self._setup_fixture(tmp)
            out1 = tmp / "m1.json"
            out2 = tmp / "m2.json"
            r1 = self._run_builder(fx, out1)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            r2 = self._run_builder(fx, out2)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            self.assertEqual(out1.read_bytes(), out2.read_bytes())

            signed = json.loads(out1.read_text(encoding="utf-8"))
            manifest = signed["manifest"]
            self.assertTrue(manifest["sshAuthorizedKeysAbsent"])
            self.assertTrue(manifest["qgaExecAbsent"])
            self.assertEqual(manifest["tdx"][0]["rtmr1"], "c" * 96)
            self.assertEqual(manifest["tdx"][0]["rtmr2"], "d" * 96)
            self.assertEqual(manifest["tdx"][0]["expectedQeMrSignerHex"], "7" * 64)
            self.assertEqual(manifest["tdx"][0]["expectedQeIsvProdId"], 2)
            self.assertEqual(manifest["tdx"][0]["minQeIsvSvn"], 1)
            canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            sig_padded = signed["releaseSig"] + "=" * (-len(signed["releaseSig"]) % 4)
            sig = base64.urlsafe_b64decode(sig_padded)
            fx["priv"].public_key().verify(
                sig,
                ("hivra-confidential-measurements-v1\x00" + canonical).encode("utf-8"),
            )

    def test_refuses_ssh_keys_symlinks_qga_mismatched_accessd_old_kernel_and_missing_rtmrs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            fx = self._setup_fixture(tmp)
            # 1. Symlink authorized_keys -> refused
            ssh_dir = fx["rootfs"] / "root" / ".ssh"
            ssh_dir.mkdir(parents=True)
            (ssh_dir / "authorized_keys").symlink_to("/etc/hostname")
            r_ssh = self._run_builder(fx, tmp / "fail-ssh.json")
            self.assertNotEqual(r_ssh.returncode, 0)
            self.assertIn("authorized_keys", r_ssh.stderr)
            (ssh_dir / "authorized_keys").unlink()

            # 2. AuthorizedKeysCommand in sshd_config -> refused
            sshd_conf = fx["rootfs"] / "etc" / "ssh" / "sshd_config"
            sshd_conf.write_text("AuthorizedKeysCommand /bin/cat\n", encoding="utf-8")
            r_akc = self._run_builder(fx, tmp / "fail-akc.json")
            self.assertNotEqual(r_akc.returncode, 0)
            self.assertIn("AuthorizedKeysCommand", r_akc.stderr)
            sshd_conf.unlink()

            # 3. qemu-guest-agent.service unit -> refused
            systemd_dir = fx["rootfs"] / "lib" / "systemd" / "system"
            systemd_dir.mkdir(parents=True)
            (systemd_dir / "qemu-guest-agent.service").write_text("[Unit]\n", encoding="utf-8")
            r_qga = self._run_builder(fx, tmp / "fail-qga.json")
            self.assertNotEqual(r_qga.returncode, 0)
            self.assertIn("qemu-guest-agent", r_qga.stderr)
            (systemd_dir / "qemu-guest-agent.service").unlink()

            # 4. Tampered accessd inside rootfs -> refused
            rootfs_accessd = fx["rootfs"] / "usr" / "local" / "lib" / "hivra" / "hivra-accessd.mjs"
            rootfs_accessd.write_bytes(b"// backdoored\n")
            r_acc = self._run_builder(fx, tmp / "fail-acc.json")
            self.assertNotEqual(r_acc.returncode, 0)
            self.assertIn("differs from --accessd", r_acc.stderr)
            rootfs_accessd.write_bytes(fx["accessd"].read_bytes())

            # 5. Kernel < 6.8 -> refused
            r_kver = self._run_builder(fx, tmp / "fail-kver.json", ["--kernel-version", "6.6.1"])
            self.assertNotEqual(r_kver.returncode, 0)
            self.assertIn(">= 6.8", r_kver.stderr)

            # 6. Missing CONFIG_SEV_GUEST=y -> refused
            fx["kconf"].write_text("CONFIG_AMD_MEM_ENCRYPT=y\nCONFIG_DM_VERITY=y\n", encoding="utf-8")
            r_kconf = self._run_builder(fx, tmp / "fail-kconf.json")
            self.assertNotEqual(r_kconf.returncode, 0)
            self.assertIn("CONFIG_SEV_GUEST=y", r_kconf.stderr)
            fx["kconf"].write_text(
                "CONFIG_AMD_MEM_ENCRYPT=y\nCONFIG_SEV_GUEST=y\nCONFIG_INTEL_TDX_GUEST=y\nCONFIG_DM_VERITY=y\n",
                encoding="utf-8",
            )

            # 7. Invalid TDX QE identity pinning -> refused
            r_qe_prod = self._run_builder(fx, tmp / "fail-qe-prod.json", ["--tdx-qe-isv-prod-id", "1"])
            self.assertNotEqual(r_qe_prod.returncode, 0)
            self.assertIn("--tdx-qe-isv-prod-id", r_qe_prod.stderr)

            r_qe_svn = self._run_builder(fx, tmp / "fail-qe-svn.json", ["--tdx-min-qe-isv-svn", "0"])
            self.assertNotEqual(r_qe_svn.returncode, 0)
            self.assertIn("--tdx-min-qe-isv-svn", r_qe_svn.stderr)

            r_qe_mrsigner = self._run_builder(fx, tmp / "fail-qe-mrsigner.json", ["--tdx-qe-mrsigner", "not-hex"])
            self.assertNotEqual(r_qe_mrsigner.returncode, 0)
            self.assertIn("--tdx-qe-mrsigner", r_qe_mrsigner.stderr)


if __name__ == "__main__":
    unittest.main()
