import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


HOST_SOURCE = Path(__file__).with_name("hivra-provision-on-host.sh")
STOCK_SOURCES = (
    "# preserved comment\n"
    "deb http://archive.ubuntu.com/ubuntu/ jammy main universe\n"
    "deb https://security.ubuntu.com/ubuntu jammy-security main universe\n"
    "deb [signed-by=/etc/other.gpg] https://custom.example.test/ubuntu jammy main\n"
)


class QgaBootstrapTest(unittest.TestCase):
    def boot(self, fault="", *, installed=False, codename="jammy"):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / "commands.jsonl"
            agent = root / "qemu-ga"
            if installed:
                agent.touch(mode=0o755)
            os_release = root / "os-release"
            os_release.write_text(f"ID=ubuntu\nVERSION_CODENAME={codename}\n")
            sources = root / "sources.list"
            sources.write_text(STOCK_SOURCES)
            stub = root / "stub"
            stub.write_text("""#!/usr/bin/python3
import json, os, subprocess, sys
from pathlib import Path
cmd = Path(sys.argv[0]).name
args = sys.argv[1:]
fault = os.environ["FAULT"]
if cmd == "dpkg":
    print("amd64")
elif cmd == "dpkg-query":
    print("installed")
elif cmd == "timeout":
    assert args[:2] == ["-k", "5"]
    limit = int(args[2])
    with open(os.environ["LOG"], "a") as f:
        f.write(json.dumps({"cmd": "timeout", "limit": limit}) + "\\n")
    sys.exit(subprocess.call(args[3:]))
else:
    source = next((a.split("=", 1)[1] for a in args if a.startswith("Dir::Etc::sourcelist=")), None)
    stage = "update" if "update" in args else "download" if "--download-only" in args else "install"
    if cmd == "systemctl":
        stage = "start"
    arm = "mirror" if source else "primary"
    with open(os.environ["LOG"], "a") as f:
        f.write(json.dumps({"cmd": cmd, "arm": arm, "stage": stage, "args": args,
                            "paths": Path(source).read_text().splitlines() if source else []}) + "\\n")
    if (arm == "primary" and stage == fault) or (fault == "both" and stage == "update"):
        sys.exit(124)
    if fault == "install" and stage == "install":
        sys.exit(1)
""")
            stub.chmod(0o755)
            for name in ("apt-get", "dpkg", "dpkg-query", "timeout", "systemctl"):
                (root / name).symlink_to(stub)
            body = HOST_SOURCE.read_text().split("<<'HIVRA_QGA_VENDOR_DATA'\n", 1)[1].split("\nHIVRA_QGA_VENDOR_DATA", 1)[0]
            self.assertTrue(body.startswith("#cloud-config\nruncmd:\n  - |\n"))
            shell = "\n".join(line[4:] for line in body.splitlines()[3:])
            shell = shell.replace("/usr/sbin/qemu-ga", str(agent)).replace("/etc/os-release", str(os_release))
            shell = shell.replace("/tmp/hivra-qga-apt.", str(root / "hivra-qga-apt."))
            shell = shell.replace("/etc/apt/sources.list", str(sources))
            result = subprocess.run(
                ["/bin/sh", "-e", "-c", shell],
                env={**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "FAULT": fault, "LOG": str(log)},
                text=True, capture_output=True, timeout=20,
            )
            self.assertEqual(list(root.glob("hivra-qga-apt.*")), [])
            self.assertEqual(list(root.glob("sources.list.hivra.*")), [])
            expected_sources = STOCK_SOURCES
            if result.returncode == 0 and fault in ("update", "download"):
                prefix = "[signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://mirrors.mit.edu/ubuntu"
                expected_sources = expected_sources.replace("http://archive.ubuntu.com/ubuntu/", prefix)
                expected_sources = expected_sources.replace("https://security.ubuntu.com/ubuntu", prefix)
            self.assertEqual(sources.read_text(), expected_sources)
            return result, [json.loads(line) for line in log.read_text().splitlines()]

    def test_existing_agent_never_fetches_packages(self):
        result, calls = self.boot(installed=True)
        self.assertEqual(result.returncode, 0)
        self.assertEqual([call["cmd"] for call in calls], ["systemctl"])

    def test_healthy_primary_does_not_use_fallback(self):
        result, calls = self.boot()
        self.assertEqual(result.returncode, 0)
        apt = [call for call in calls if call["cmd"] == "apt-get"]
        self.assertEqual([(a["arm"], a["stage"]) for a in apt], [("primary", stage) for stage in ("update", "download", "install")])
        self.assertIn("--no-download", apt[-1]["args"])
        self.assertEqual(calls[-1]["args"], ["enable", "--now", "qemu-guest-agent.service"])

    def test_fetch_timeouts_retry_only_with_signed_isolated_mirror(self):
        for fault in ("update", "download"):
            with self.subTest(fault=fault):
                result, calls = self.boot(fault)
                self.assertEqual(result.returncode, 0)
                self.assertIn("source=ubuntu_https_mirror", result.stdout)
                mirror = [call for call in calls if call["cmd"] == "apt-get" and call["arm"] == "mirror"]
                self.assertEqual([a["stage"] for a in mirror], ["update", "download", "install"])
                self.assertEqual(mirror[0]["paths"], [
                    f"deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://mirrors.mit.edu/ubuntu {suite} main universe"
                    for suite in ("jammy", "jammy-updates", "jammy-security")
                ])
                for command in mirror:
                    self.assertIn("Acquire::AllowInsecureRepositories=false", command["args"])
                    self.assertIn("Acquire::AllowDowngradeToInsecureRepositories=false", command["args"])
                    self.assertIn("APT::Get::AllowUnauthenticated=false", command["args"])
                    self.assertTrue(any(a.startswith("Dir::State::lists=") for a in command["args"]))
                self.assertIn("--no-download", mirror[-1]["args"])
                self.assertEqual([a["limit"] for a in calls if a["cmd"] == "timeout"], [65, *([45] if fault == "download" else []), 120, 75])

    def test_unavailable_mirror_does_not_install_or_start(self):
        result, calls = self.boot("both")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call["stage"] for call in calls if "stage" in call], ["update", "update"])

    def test_unknown_release_does_not_use_mirror(self):
        result, calls = self.boot("update", codename="noble")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call["stage"] for call in calls if "stage" in call], ["update"])

    def test_failed_package_install_does_not_start_qga(self):
        result, calls = self.boot("install")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("systemctl", [call["cmd"] for call in calls])


if __name__ == "__main__":
    unittest.main()
