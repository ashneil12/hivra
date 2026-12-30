#!/usr/bin/env python3
"""Unit and negative security tests for hivra-proxmox-lockdown.py and encrypted Proxmox host provisioning."""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

PROVISIONER_DIR = Path(__file__).resolve().parent
LOCKDOWN_PATH = PROVISIONER_DIR / "accessd" / "hivra-proxmox-lockdown.py"
ACCESSD_PATH = PROVISIONER_DIR / "accessd" / "hivra-accessd.mjs"
SERVICE_PATH = PROVISIONER_DIR / "accessd" / "hivra-accessd.service"
HOST_SCRIPT_PATH = PROVISIONER_DIR / "hivra-provision-on-host.sh"


def _load_lockdown_module():
    spec = importlib.util.spec_from_file_location("hivra_proxmox_lockdown", str(LOCKDOWN_PATH))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


lockdown = _load_lockdown_module()

INSTANCE_ID = "00000000-0000-4000-8000-000000000b10"
LUKS_UUID = "00000000-0000-4000-8000-000000000b11"
BINDING = "hivra-bind-" + "a" * 32
OPERATION = "11111111-1111-4111-8111-111111111111"
ORCHESTRATOR_PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOrchFixtureKeyNotARealSecret00000000000001 orchestrator@pve"
OTHER_PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherUserFixtureKeyNotARealSecret0000000002 owner@laptop"


def _generate_ed25519_keypair(tmp_dir: Path) -> tuple[Path, str, str]:
    priv = tmp_dir / "guest.priv.pem"
    pub = tmp_dir / "guest.pub.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv)], check=True, capture_output=True)
    subprocess.run(["openssl", "pkey", "-in", str(priv), "-pubout", "-out", str(pub)], check=True, capture_output=True)
    pub_pem = pub.read_text(encoding="utf-8")
    pub_der = subprocess.run(
        ["openssl", "pkey", "-pubin", "-inform", "PEM", "-outform", "DER"],
        input=pub_pem.encode("utf-8"),
        check=True,
        capture_output=True,
    ).stdout
    pub_sha = hashlib.sha256(pub_der).hexdigest()
    return priv, pub_pem, pub_sha


def _sign_receipt(priv_path: Path, payload: Dict[str, Any]) -> Dict[str, Any]:
    msg = (lockdown.LOCKDOWN_RECEIPT_DOMAIN + lockdown.canonical_json(payload)).encode("utf-8")
    with tempfile.TemporaryDirectory() as d:
        msg_p = Path(d) / "msg.bin"
        sig_p = Path(d) / "sig.bin"
        msg_p.write_bytes(msg)
        subprocess.run(
            ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(priv_path), "-in", str(msg_p), "-out", str(sig_p)],
            check=True,
            capture_output=True,
        )
        sig_b64 = base64.urlsafe_b64encode(sig_p.read_bytes()).decode("ascii").rstrip("=")
    return {"payload": payload, "guestSig": sig_b64}


class FormatWorkspaceTests(unittest.TestCase):
    def test_formats_scsi1_luks2_via_stdin_only_and_scrubs_underlying_scsi0_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ubuntu_ssh = root / "home" / "ubuntu" / ".ssh"
            ubuntu_ssh.mkdir(parents=True)
            (ubuntu_ssh / "authorized_keys").write_text(ORCHESTRATOR_PUBKEY + "\n", encoding="utf-8")

            recorded: List[tuple[List[str], Optional[bytes]]] = []

            def fake_runner(cmd: Sequence[str], *, input_bytes: Optional[bytes] = None, timeout: int = 120, check: bool = True):
                recorded.append((list(cmd), input_bytes))
                if cmd[:2] == ["cryptsetup", "luksUUID"]:
                    return subprocess.CompletedProcess(cmd, 0, stdout=(LUKS_UUID + "\n").encode("utf-8"), stderr=b"")
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

            # Include NUL (0x00) and trailing LF (0x0a) bytes in the 64-byte DEK.
            raw_dek = bytes([0x00, 0x01, 0x02]) + bytes(range(3, 63)) + b"\x0a"
            result = lockdown.format_workspace(
                {
                    "device": "/dev/sdb",
                    "dekBase64": base64.b64encode(raw_dek).decode("ascii"),
                    "workspaceMount": "/var/lib/hivra-workspace",
                    "mapperName": "hivra-workspace",
                    "bindPaths": ["/home/ubuntu"],
                    "fsType": "ext4",
                },
                runner=fake_runner,
                root_prefix=root,
            )

            self.assertTrue(result["ok"])
            self.assertEqual(result["luksUuid"], LUKS_UUID)
            self.assertEqual(result["mapperPath"], "/dev/mapper/hivra-workspace")
            self.assertEqual(result["bindPaths"], ["/home/ubuntu"])

            # Verify underlying scsi0 /home/ubuntu was scrubbed so no unencrypted
            # orchestrator SSH key survives underneath the bind mount.
            self.assertEqual(list((root / "home" / "ubuntu").iterdir()), [])
            # Verify /home/bux was NOT pre-created as root:root before installers run.
            self.assertFalse((root / "home" / "bux").exists())

            # Verify LUKS2 cipher/key-size and stdin-only DEK delivery (never in argv).
            luks_format_cmd, luks_format_in = recorded[0]
            self.assertEqual(luks_format_cmd[:2], ["cryptsetup", "luksFormat"])
            self.assertIn("aes-xts-plain64", luks_format_cmd)
            self.assertIn("512", luks_format_cmd)
            self.assertIn("-", luks_format_cmd)
            self.assertEqual(luks_format_in, raw_dek)
            for cmd, _ in recorded:
                for arg in cmd:
                    self.assertNotIn(base64.b64encode(raw_dek).decode("ascii"), arg)

            luks_open_cmd, luks_open_in = recorded[2]
            self.assertEqual(luks_open_cmd, ["cryptsetup", "luksOpen", "--key-file", "-", "/dev/sdb", "hivra-workspace"])
            self.assertEqual(luks_open_in, raw_dek)

            state_dir = root / "var" / "lib" / "hivra-workspace" / ".hivra-accessd"
            self.assertTrue(state_dir.is_dir())
            self.assertEqual(stat.S_IMODE(state_dir.stat().st_mode), 0o700)

    def test_refuses_os_root_device_invalid_dek_and_non_home_bind_paths(self):
        dek64 = base64.b64encode(b"\x11" * 64).decode("ascii")
        for bad_dev in ("/dev/sda", "/dev/vda", "/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_drive-scsi0", "/etc/passwd"):
            with self.assertRaises(lockdown.LockdownError):
                lockdown.format_workspace({"device": bad_dev, "dekBase64": dek64})

        with self.assertRaises(lockdown.LockdownError):
            lockdown.format_workspace(
                {"device": "/dev/sdb", "dekBase64": base64.b64encode(b"\x22" * 32).decode("ascii")}
            )

        for bad_bind in ("/etc", "/etc/", "/etc/ssh", "/root", "/home/ubuntu/sub", "/var/lib"):
            with self.assertRaises(lockdown.LockdownError):
                lockdown.format_workspace({"device": "/dev/sdb", "dekBase64": dek64, "bindPaths": [bad_bind]})

    def test_zeroize_bytearray_clears_all_bytes(self):
        buf = bytearray(b"\xff" * 64)
        lockdown.zeroize_bytearray(buf)
        self.assertEqual(bytes(buf), b"\x00" * 64)


class LockdownCeremonyTests(unittest.TestCase):
    def test_ssh_key_purge_strips_options_and_rejects_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            auth = root / "authorized_keys"
            auth.write_text(
                f'restrict,pty {ORCHESTRATOR_PUBKEY}\n{OTHER_PUBKEY}\n{ORCHESTRATOR_PUBKEY}\n',
                encoding="utf-8",
            )
            removed = lockdown.purge_orchestrator_ssh_keys(ORCHESTRATOR_PUBKEY, [auth], root_prefix=root)
            self.assertEqual(removed, 2)
            remaining = auth.read_text(encoding="utf-8")
            self.assertNotIn("IOrchFixtureKey", remaining)
            self.assertIn("IOtherUserFixtureKey", remaining)
            self.assertEqual(stat.S_IMODE(auth.stat().st_mode), 0o600)

            sym = root / "sym_authorized_keys"
            sym.symlink_to(auth)
            with self.assertRaises(lockdown.LockdownError):
                lockdown.purge_orchestrator_ssh_keys(ORCHESTRATOR_PUBKEY, [sym], root_prefix=root)

    def test_full_guest_lockdown_order_and_host_receipt_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            guest_dir = root / "guest-keys"
            cp_dir = root / "cp-keys"
            guest_dir.mkdir()
            cp_dir.mkdir()
            priv, pub_pem, pub_sha = _generate_ed25519_keypair(guest_dir)
            _, cp_pub_pem, _ = _generate_ed25519_keypair(cp_dir)
            accessd_sha = lockdown.sha256_file(ACCESSD_PATH)
            service_sha = lockdown.sha256_file(SERVICE_PATH)

            for rel in ("home/ubuntu/.ssh/authorized_keys", "root/.ssh/authorized_keys"):
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(ORCHESTRATOR_PUBKEY + "\n", encoding="utf-8")

            # Seed installer-created customer credentials/workspace under /home/bux
            # to prove lockdown migrates /home/bux onto LUKS2 scsi1 and scrubs scsi0.
            bux_hivra = root / "home" / "bux" / ".hivra"
            bux_hivra.mkdir(parents=True, exist_ok=True)
            (bux_hivra / "api-token").write_text("0" * 64 + "\n", encoding="utf-8")
            bux_claude = root / "home" / "bux" / ".claude"
            bux_claude.mkdir(parents=True, exist_ok=True)
            (bux_claude / ".credentials.json").write_text('{"token":"fixture"}\n', encoding="utf-8")
            bux_ssh = root / "home" / "bux" / ".ssh"
            bux_ssh.mkdir(parents=True, exist_ok=True)
            (bux_ssh / "authorized_keys").write_text(ORCHESTRATOR_PUBKEY + "\n", encoding="utf-8")

            cmds: List[List[str]] = []

            active_services = {
                "hivra-surface-watchdog.service",
                "bux-hivra-chat.service",
                "bux-box-ttyd.service",
                "bux-local-browser.service",
                "hivra-agent-trace.service",
                "bux-hermes.service",
                "user@1001.service",
            }

            def fake_runner(cmd: Sequence[str], *, input_bytes: Optional[bytes] = None, timeout: int = 120, check: bool = True):
                cmds.append(list(cmd))
                if cmd[:2] == ["cp", "-a"]:
                    src = Path(cmd[2].removesuffix("/."))
                    dst = Path(cmd[3])
                    dst.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["cp", "-a", f"{src}/.", str(dst)], check=True)
                if cmd[:2] == ["systemctl", "is-active"] and cmd[2] in active_services:
                    return subprocess.CompletedProcess(cmd, 0, stdout=b"active\n", stderr=b"")
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

            signed_receipt = _sign_receipt(
                priv,
                {
                    "lockdownVersion": 1,
                    "instanceId": INSTANCE_ID,
                    "recordedAt": "2026-12-29T07:15:00.000Z",
                    "luksActive": True,
                    "luksUuid": LUKS_UUID,
                    "sshKeysPurged": True,
                    "cloudInitDisabled": True,
                    "qgaExecDisabled": True,
                    "serialConsoleDisabled": True,
                    "accessdSha256": accessd_sha,
                    "guestPubkeySha256": pub_sha,
                },
            )

            def fake_fetch(port: int, req_path: str, timeout: int = 5) -> Dict[str, Any]:
                self.assertEqual(port, 18081)
                # Prove SSH keys were ALREADY purged before hivra-accessd signs receipt.
                self.assertEqual((root / "home/ubuntu/.ssh/authorized_keys").read_text(encoding="utf-8"), "")
                self.assertEqual((root / "root/.ssh/authorized_keys").read_text(encoding="utf-8"), "")
                if req_path == "/v1/health":
                    return {"status": "ok", "instanceId": INSTANCE_ID}
                if req_path == "/v1/lockdown-receipt":
                    return {"guestPublicKeyPem": pub_pem, "receipt": signed_receipt}
                raise AssertionError(f"unexpected path: {req_path}")

            out = lockdown.run_guest_lockdown(
                {
                    "instanceId": INSTANCE_ID,
                    "tenantId": "user_test_1",
                    "environment": "canary",
                    "luksUuid": LUKS_UUID,
                    "orchestratorPubkey": ORCHESTRATOR_PUBKEY,
                    "controlPlanePubkeyPem": cp_pub_pem,
                    "accessdSourcePath": str(ACCESSD_PATH),
                    "accessdServiceSourcePath": str(SERVICE_PATH),
                    "expectedAccessdSha256": accessd_sha,
                    "expectedAccessdServiceSha256": service_sha,
                    "disableSerialConsole": True,
                    "execUid": 1001,
                    "execGid": 1001,
                    "execGroup": "bux",
                },
                runner=fake_runner,
                root_prefix=root,
                fetch_json=fake_fetch,
            )

            self.assertTrue(out["ok"])
            self.assertEqual(out["sshKeysRemovedCount"], 3)
            self.assertEqual(out["guestPubkeySha256"], pub_sha)
            self.assertEqual(out["migratedBindPaths"], ["/home/bux"])
            self.assertEqual(tuple(out["qgaBlacklist"]), lockdown.QGA_BLACKLIST_RPCS)

            # Verify /home/bux was migrated onto encrypted scsi1 backing dir, underlying
            # scsi0 /home/bux was scrubbed empty, and real provisioned guest services
            # were stopped watchdog-first and restarted watchdog-last around mount --bind.
            self.assertEqual(list((root / "home" / "bux").iterdir()), [])
            migrated_bux = root / "var" / "lib" / "hivra-workspace" / "binds" / "home__bux"
            self.assertTrue((migrated_bux / ".hivra" / "api-token").is_file())
            self.assertTrue((migrated_bux / ".claude" / ".credentials.json").is_file())
            self.assertEqual((migrated_bux / ".ssh" / "authorized_keys").read_text(encoding="utf-8"), "")
            expected_stop_order = [
                "hivra-surface-watchdog.service",
                "bux-hivra-chat.service",
                "bux-box-ttyd.service",
                "bux-local-browser.service",
                "hivra-agent-trace.service",
                "bux-hermes.service",
                "user@1001.service",
            ]
            stopped_order = [c[2] for c in cmds if c[:2] == ["systemctl", "stop"]]
            started_order = [c[2] for c in cmds if c[:2] == ["systemctl", "start"]]
            self.assertEqual(stopped_order, expected_stop_order)
            self.assertEqual(started_order, list(reversed(expected_stop_order)))
            # Ensure real runtime/desktop/terminal units are covered (never placeholder names).
            for required_unit in (
                "hivra-surface-watchdog.service",
                "bux-hivra-chat.service",
                "bux-box-ttyd.service",
                "bux-ttyd.service",
                "bux-local-browser.service",
                "hivra-agent-trace.service",
                "bux-hermes.service",
                "bux-openclaw.service",
                "bux-aeon.service",
                "bux-tg.service",
                "bux-miniapp.service",
                "bux-catalog-app.service",
                "hivra-agent-zero.service",
                "hivra-openbot.service",
                "hivra-nuphos.service",
                "hivra-selkies-desktop.service",
                "hivra-remote-desktop-broker.service",
                "hivra-claude-app.service",
                "hivra-omarchy-web.service",
                "hivra-omarchy-web-broker.service",
            ):
                self.assertIn(required_unit, lockdown.HOME_MIGRATION_SERVICES)
            bind_idx = cmds.index(["mount", "--bind", str(migrated_bux), str(root / "home" / "bux")])
            stop_last_idx = cmds.index(["systemctl", "stop", "user@1001.service"])
            start_first_idx = cmds.index(["systemctl", "start", "user@1001.service"])
            enable_idx = cmds.index(["systemctl", "enable", "--now", "hivra-accessd.service"])
            self.assertLess(stop_last_idx, bind_idx)
            self.assertLess(bind_idx, start_first_idx)
            self.assertLess(start_first_idx, enable_idx)

            # Verify QEMU 8.2+ canonical --block-rpcs flag is used in QGA lockdown drop-in.
            qga_dropin = (root / "etc/systemd/system/qemu-guest-agent.service.d/10-hivra-lockdown.conf").read_text(encoding="utf-8")
            self.assertIn("--block-rpcs=", qga_dropin)
            self.assertNotIn("--blacklist=", qga_dropin)

            # Verify 00-hivra-lockdown.conf precedence and PubkeyAuthentication no.
            sshd_conf = (root / "etc/ssh/sshd_config.d/00-hivra-lockdown.conf").read_text(encoding="utf-8")
            self.assertIn("PermitRootLogin no", sshd_conf)
            self.assertIn("PasswordAuthentication no", sshd_conf)
            self.assertIn("PubkeyAuthentication no", sshd_conf)
            self.assertIn("DenyUsers *", sshd_conf)

            # Verify reload ssh ran BEFORE enable hivra-accessd.service.
            reload_idx = cmds.index(["systemctl", "reload", "ssh"])
            self.assertLess(reload_idx, enable_idx)

            # Live Proxmox qm config after `qm set --ide2 none,media=cdrom` + `--delete ide2`
            # keeps `ide2: none,media=cdrom` in active section and `delete: ide2` under [PENDING].
            live_qm_cfg = (
                "agent: enabled=1\n"
                "boot: order=scsi0\n"
                "ide2: none,media=cdrom\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: none\n"
                "[PENDING]\n"
                "delete: ide2\n"
            )
            verified = lockdown.verify_lockdown_receipt_host(
                {
                    "lockdownReceipt": out["lockdownReceipt"],
                    "guestPublicKeyPem": out["guestPublicKeyPem"],
                    "expectedInstanceId": INSTANCE_ID,
                    "expectedLuksUuid": LUKS_UUID,
                    "expectedAccessdSha256": accessd_sha,
                    "requireSerialConsoleDisabled": True,
                    "qmConfig": live_qm_cfg,
                }
            )
            self.assertTrue(verified["valid"], verified)

            # Negative: [PENDING]-only vga: none must NOT satisfy active-section vga: none check.
            pending_only_vga = (
                "agent: enabled=1\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: serial0\n"
                "[PENDING]\n"
                "vga: none\n"
            )
            self.assertFalse(
                lockdown.verify_proxmox_qm_config_lockdown(pending_only_vga, require_headless_console_off=True)[0]
            )

            # Negative: cloudinit on sata0 or serial1 console must be rejected.
            sata_cloudinit = (
                "agent: enabled=1\n"
                "sata0: local-lvm:vm-9501-cloudinit,media=cdrom\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: none\n"
            )
            self.assertFalse(
                lockdown.verify_proxmox_qm_config_lockdown(sata_cloudinit, require_headless_console_off=True)[0]
            )
            serial1_cfg = (
                "agent: enabled=1\n"
                "serial1: socket\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: none\n"
            )
            self.assertFalse(
                lockdown.verify_proxmox_qm_config_lockdown(serial1_cfg, require_headless_console_off=True)[0]
            )
            none_prefix_iso = (
                "agent: enabled=1\n"
                "ide2: none-iso:iso/seed.iso,media=cdrom\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: none\n"
            )
            self.assertFalse(
                lockdown.verify_proxmox_qm_config_lockdown(none_prefix_iso, require_headless_console_off=True)[0]
            )
            legacy_cdrom = (
                "agent: enabled=1\n"
                "cdrom: local:iso/seed.iso\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: none\n"
            )
            self.assertFalse(
                lockdown.verify_proxmox_qm_config_lockdown(legacy_cdrom, require_headless_console_off=True)[0]
            )

            # Negative: tampered receipt payload fails Ed25519 signature verification.
            tampered = json.loads(json.dumps(out["lockdownReceipt"]))
            tampered["payload"]["luksUuid"] = "00000000-0000-4000-8000-000000000fff"
            bad_sig = lockdown.verify_lockdown_receipt_host(
                {
                    "lockdownReceipt": tampered,
                    "guestPublicKeyPem": out["guestPublicKeyPem"],
                    "expectedInstanceId": INSTANCE_ID,
                    "expectedLuksUuid": "00000000-0000-4000-8000-000000000fff",
                    "expectedAccessdSha256": accessd_sha,
                    "requireSerialConsoleDisabled": True,
                    "qmConfig": live_qm_cfg,
                }
            )
            self.assertFalse(bad_sig["valid"])

            # Negative: empty expectedInstanceId/expectedLuksUuid rejected fail-closed.
            empty_expected = lockdown.verify_lockdown_receipt_host(
                {
                    "lockdownReceipt": out["lockdownReceipt"],
                    "guestPublicKeyPem": out["guestPublicKeyPem"],
                    "expectedInstanceId": "",
                    "expectedLuksUuid": "",
                    "expectedAccessdSha256": "",
                }
            )
            self.assertFalse(empty_expected["valid"])

            # Negative: active qm config retaining sshkeys, cloudinit ide2, cicustom, or serial0 fails closed.
            base_active = (
                "agent: enabled=1\n"
                "scsi0: local-lvm:vm-9501-disk-0,discard=on,ssd=1\n"
                "scsi1: local-lvm:vm-9501-disk-1,discard=on,ssd=1\n"
                "vga: none\n"
            )
            for bad_line in (
                "sshkeys: ssh-ed25519%20AAAA\n",
                "ide2: local-lvm:vm-9501-cloudinit,media=cdrom\n",
                "cicustom: vendor=local:snippets/x.yaml\n",
                "serial0: socket\n",
            ):
                bad_qm = lockdown.verify_lockdown_receipt_host(
                    {
                        "lockdownReceipt": out["lockdownReceipt"],
                        "guestPublicKeyPem": out["guestPublicKeyPem"],
                        "expectedInstanceId": INSTANCE_ID,
                        "expectedLuksUuid": LUKS_UUID,
                        "expectedAccessdSha256": accessd_sha,
                        "requireSerialConsoleDisabled": True,
                        "qmConfig": base_active + bad_line,
                    }
                )
                self.assertFalse(bad_qm["valid"], f"should have rejected {bad_line!r}")

    def test_rejects_tampered_accessd_or_service_digest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _, cp_pub_pem, _ = _generate_ed25519_keypair(root)
            accessd_sha = lockdown.sha256_file(ACCESSD_PATH)
            service_sha = lockdown.sha256_file(SERVICE_PATH)
            for bad_js, bad_svc in (("f" * 64, service_sha), (accessd_sha, "f" * 64)):
                with self.assertRaises(lockdown.LockdownError):
                    lockdown.run_guest_lockdown(
                        {
                            "instanceId": INSTANCE_ID,
                            "tenantId": "user_test_1",
                            "environment": "canary",
                            "luksUuid": LUKS_UUID,
                            "orchestratorPubkey": ORCHESTRATOR_PUBKEY,
                            "controlPlanePubkeyPem": cp_pub_pem,
                            "accessdSourcePath": str(ACCESSD_PATH),
                            "accessdServiceSourcePath": str(SERVICE_PATH),
                            "expectedAccessdSha256": bad_js,
                            "expectedAccessdServiceSha256": bad_svc,
                            "execUid": 1001,
                            "execGid": 1001,
                            "execGroup": "bux",
                        },
                        root_prefix=root,
                    )


class HostProvisionerEncryptedModeTests(unittest.TestCase):
    def _run_host_script(self, extra_env: Dict[str, str], kind: str = "hermes", operator_key: bool = False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            for d in ("bin", "run", "run/lock", "var/lib/hivra", "etc/pve/qemu-server", "prov", "keys"):
                (root / d).mkdir(parents=True, exist_ok=True)
            script_text = (
                HOST_SCRIPT_PATH.read_text(encoding="utf-8")
                .replace("/run/", f"{root}/run/")
                .replace("/var/lib/hivra", f"{root}/var/lib/hivra")
                .replace("/etc/pve/", f"{root}/etc/pve/")
                .replace("/var/lib/vz/snippets", f"{root}/snippets")
            )
            script_path = root / "hivra-provision-on-host.sh"
            script_path.write_text(script_text, encoding="utf-8")
            (root / "img").write_text("", encoding="utf-8")
            (root / "prov" / "hivra-install-agent.py").write_text("", encoding="utf-8")
            (root / "keys" / "vm").write_text("", encoding="utf-8")
            (root / "keys" / "vm.pub").write_text(ORCHESTRATOR_PUBKEY + "\n", encoding="utf-8")
            op_key_path = root / "keys" / "operator.pub"
            if operator_key:
                op_key_path.write_text(OTHER_PUBKEY + "\n", encoding="utf-8")
            qm_mock = bin_dir / "qm"
            qm_mock.write_text(
                f"""#!/usr/bin/env bash
printf '%s\\n' "$*" >> "{root}/qm.log"
for ((i=1; i<=$#; i++)); do
  if [ "${{!i}}" = "--sshkeys" ]; then
    next=$((i+1))
    cat "${{!next}}" >> "{root}/captured-sshkeys.pub"
  fi
done
case "$1" in
  status) [ -e "{root}/created" ] || exit 2; echo "status: stopped" ;;
  create) : > "{root}/created" ;;
  config) echo "tags: {BINDING};hivra-op-{OPERATION.replace('-', '')}" ;;
esac
exit 0
""",
                encoding="utf-8",
            )
            qm_mock.chmod(0o755)
            inst_mock = bin_dir / "install"
            inst_mock.write_text(
                """#!/usr/bin/env bash
args=()
while [ $# -gt 0 ]; do
  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
done
exec /usr/bin/install "${args[@]}"
""",
                encoding="utf-8",
            )
            inst_mock.chmod(0o755)
            env = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HIVRA_OPERATION_ID": OPERATION,
                "HIVRA_BINDING_TAG": BINDING,
                "HIVRA_UBUNTU_IMG": str(root / "img"),
                "HIVRA_PROV_DIR": str(root / "prov"),
                "HIVRA_ACCESSD_DIR": str(PROVISIONER_DIR / "accessd"),
                "HIVRA_VM_SSH_KEY_PATH": str(root / "keys" / "vm"),
                "HIVRA_DISK_GB": "40",
                "HIVRA_SUBNET_PREFIX": "10.250.20",
                **({"HIVRA_OPERATOR_PUBLIC_KEY_PATH": str(op_key_path)} if operator_key else {}),
                **extra_env,
            }
            proc = subprocess.run(
                ["bash", str(script_path), "9501", "51", "2", "4096", kind],
                env=env,
                capture_output=True,
                text=True,
                timeout=20,
            )
            qm_log = (root / "qm.log").read_text(encoding="utf-8") if (root / "qm.log").exists() else ""
            sshkeys = (
                (root / "captured-sshkeys.pub").read_text(encoding="utf-8")
                if (root / "captured-sshkeys.pub").exists()
                else ""
            )
            return proc, qm_log, sshkeys

    def test_encrypted_empty_mode_attaches_scsi1_disables_serial_and_skips_operator_key(self):
        proc, qm_log, sshkeys = self._run_host_script(
            {"HIVRA_PROVISION_MODE": "empty", "HIVRA_ENCRYPTED_WORKSPACE": "1"},
            kind="hermes",
            operator_key=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        receipt = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(receipt["encrypted_workspace"])
        self.assertTrue(receipt["empty"])
        self.assertIn("set 9501 --scsi0 local-lvm:16,discard=on,ssd=1", qm_log)
        self.assertIn("set 9501 --scsi1 local-lvm:40,discard=on,ssd=1", qm_log)
        self.assertIn("--vga none", qm_log)
        self.assertNotIn("--serial0 socket", qm_log)
        # Operator SSH key must NEVER be injected into encrypted VMs.
        self.assertNotIn("IOtherUserFixtureKey", sshkeys)

        # Verify non-template import-from encrypted branch resizes scsi0 to OS_DISK_GB
        # and installs cryptsetup-bin idempotently before format-workspace.
        host_src = HOST_SCRIPT_PATH.read_text(encoding="utf-8")
        self.assertIn('qm disk resize "$VMID" scsi0 "${OS_DISK_GB}G" >/dev/null', host_src)
        self.assertIn("apt-get install -y -qq cryptsetup-bin", host_src)

    def test_rejects_invalid_encrypted_flag_os_disk_injection_standby_and_missing_dek(self):
        proc_bad, qm_bad, _ = self._run_host_script({"HIVRA_ENCRYPTED_WORKSPACE": "maybe"})
        self.assertNotEqual(proc_bad.returncode, 0)
        self.assertEqual(qm_bad, "")

        proc_os, qm_os, _ = self._run_host_script(
            {"HIVRA_ENCRYPTED_WORKSPACE": "1", "HIVRA_OS_DISK_GB": "16,backup=0"}
        )
        self.assertNotEqual(proc_os.returncode, 0)
        self.assertEqual(qm_os, "")

        proc_standby, qm_standby, _ = self._run_host_script(
            {"HIVRA_ENCRYPTED_WORKSPACE": "1", "HIVRA_HERMES_STANDBY_ACTION": "stage"}
        )
        self.assertNotEqual(proc_standby.returncode, 0)
        self.assertEqual(qm_standby, "")

        proc_nodek, qm_nodek, _ = self._run_host_script({"HIVRA_ENCRYPTED_WORKSPACE": "1"})
        self.assertNotEqual(proc_nodek.returncode, 0)
        self.assertIn("HIVRA_WORKSPACE_DEK_B64", proc_nodek.stderr)
        self.assertNotIn("create ", qm_nodek)
        self.assertNotIn("set ", qm_nodek)

    def test_secret_env_file_raw_b64_preserves_binary_dek_with_nul_and_lf_bytes(self):
        # Verify the exact bash helper read_optional_raw_b64 preserves a 64-byte DEK
        # containing NUL (0x00) and trailing LF (0x0a) without base64 -d corruption.
        raw_dek = b"\x00\xff\x00" + bytes(range(3, 63)) + b"\x0a"
        dek_b64 = base64.b64encode(raw_dek).decode("ascii")
        host_src = HOST_SCRIPT_PATH.read_text(encoding="utf-8")
        self.assertIn('HIVRA_WORKSPACE_DEK_B64="$(read_optional_raw_b64 HIVRA_WORKSPACE_DEK_B64)"', host_src)
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / "9501.env"
            env_file.write_text(f"HIVRA_WORKSPACE_DEK_B64={dek_b64}\n", encoding="utf-8")
            env_file.chmod(0o600)
            proc = subprocess.run(
                [
                    "bash",
                    "-c",
                    f"""set -euo pipefail
SECRET_ENV_FILE='{env_file}'
read_optional_raw_b64() {{
  local key="$1" line encoded
  line="$(grep -m1 -E "^${{key}}=" "$SECRET_ENV_FILE" 2>/dev/null)" || return 0
  encoded="${{line#*=}}"
  [[ "$encoded" =~ ^[A-Za-z0-9+/]+={{0,2}}$ ]] || exit 1
  printf '%s' "$encoded"
}}
read_optional_raw_b64 HIVRA_WORKSPACE_DEK_B64
""",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            decoded = lockdown.decode_dek_base64(proc.stdout)
            self.assertEqual(bytes(decoded), raw_dek)


if __name__ == "__main__":
    unittest.main()
