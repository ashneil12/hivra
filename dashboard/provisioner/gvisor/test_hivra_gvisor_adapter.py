import base64
import copy
import importlib.util
import io
import json
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


MODULE_PATH = Path(__file__).with_name("hivra-gvisor-adapter.py")
DOCKER_29_HELPER_INSPECT = Path(__file__).with_name("fixtures") / "helper-inspect-docker29.json"
SPEC = importlib.util.spec_from_file_location("hivra_gvisor_adapter", MODULE_PATH)
adapter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(adapter)
PROBE_SPEC = importlib.util.spec_from_file_location("hivra_gvisor_storage_probe", MODULE_PATH.with_name("hivra-gvisor-storage-probe.py"))
probe = importlib.util.module_from_spec(PROBE_SPEC)
PROBE_SPEC.loader.exec_module(probe)


def request(operation="status"):
    return {
        "operation": operation,
        "ownerHash": "a" * 64,
        "computerId": "11111111-1111-4111-8111-111111111111",
        "sandboxId": "22222222-2222-4222-8222-222222222222",
    }


def run_guest_wrapper(argv, timeout="2", *, cwd=None, env=None):
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-c", adapter.GUEST_EXEC_WRAPPER,
         str(adapter.EXEC_OUTPUT_LIMIT), timeout, *argv],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=cwd,
        env=env,
        timeout=8,
        check=True,
    )
    return json.loads(result.stdout)


class GuestExecSupervisorTests(unittest.TestCase):
    def test_host_collection_is_bounded_before_process_completion(self):
        result = adapter.run_bounded(
            [sys.executable, "-c", "import os;os.write(1,b'x'*70000);os.write(2,b'y'*70000)"],
            timeout=2,
            limit=1024,
        )

        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(result.stdout.encode()), 1024)
        self.assertEqual(len(result.stderr.encode()), 1024)

    def test_bounds_output_while_the_guest_process_is_running(self):
        payload = run_guest_wrapper([
            sys.executable,
            "-c",
            "import os; os.write(1,b'a'*70000); os.write(2,b'b'*70000)",
        ])

        self.assertEqual(payload["exitCode"], 0)
        self.assertEqual(len(base64.b64decode(payload["stdoutB64"])), adapter.EXEC_OUTPUT_LIMIT)
        self.assertEqual(len(base64.b64decode(payload["stderrB64"])), adapter.EXEC_OUTPUT_LIMIT)

    def test_timeout_kills_the_guest_process_group(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory, "escaped-child-finished")
            child = (
                "import pathlib,subprocess,sys,time;"
                "subprocess.Popen([sys.executable,'-c',"
                + repr("import pathlib,time;time.sleep(0.7);pathlib.Path(" + repr(str(marker)) + ").write_text('alive')")
                + "]);time.sleep(30)"
            )
            started = time.monotonic()
            payload = run_guest_wrapper([sys.executable, "-c", child], timeout="0.1")

            self.assertEqual(payload["exitCode"], 124)
            self.assertLess(time.monotonic() - started, 3)
            time.sleep(0.9)
            self.assertFalse(marker.exists())

    def test_exec_uses_the_pinned_nonroot_sandbox_supervisor(self):
        req = request("exec") | {"argv": ["python3", "-V"]}
        envelope = json.dumps({
            "exitCode": 0,
            "stdoutB64": base64.b64encode(b"Python 3.13\n").decode("ascii"),
            "stderrB64": "",
        })
        completed = subprocess.CompletedProcess(["docker"], 0, envelope, "")
        with mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "inspect_container", return_value={"State": {"Running": True}}), \
                mock.patch.object(adapter, "docker", return_value=completed) as docker:
            with redirect_stdout(io.StringIO()):
                receipt = adapter.execute(req)

        self.assertEqual(receipt, {"exitCode": 0, "stdout": "Python 3.13\n", "stderr": ""})
        call = docker.call_args
        self.assertEqual(call.args[:6], ("exec", "--user", "65534:65534", "--workdir", "/workspace",
                                         adapter.names(req)[0]))
        self.assertEqual(call.args[6:11], ("/usr/local/bin/python3", "-I", "-B", "-c", adapter.GUEST_EXEC_WRAPPER))
        self.assertEqual(call.kwargs, {
            "check": False,
            "timeout": 70,
            "capture_limit": adapter.EXEC_ENVELOPE_LIMIT,
        })

    def test_guest_wrapper_ignores_workspace_stdlib_shadowing(self):
        import os
        import shutil
        with tempfile.TemporaryDirectory() as directory:
            for mod in ("json", "base64", "subprocess", "os", "selectors", "signal", "time", "sitecustomize"):
                Path(directory, f"{mod}.py").write_text(f"raise RuntimeError('workspace {mod}.py shadowed stdlib')\n")
            startup = Path(directory, "startup.py")
            startup.write_text("raise RuntimeError('PYTHONSTARTUP executed')\n")
            hostile_env = dict(os.environ, PYTHONPATH=directory, PYTHONSTARTUP=str(startup))

            # Without -I, workspace stdlib shadows break the supervisor.
            unisolated = subprocess.run(
                [sys.executable, "-c", adapter.GUEST_EXEC_WRAPPER,
                 str(adapter.EXEC_OUTPUT_LIMIT), "2", sys.executable, "-I", "-B", "-c", "print('ok')"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                cwd=directory,
                env=hostile_env,
                timeout=8,
                check=False,
            )
            self.assertNotEqual(unisolated.returncode, 0)
            shutil.rmtree(Path(directory, "__pycache__"), ignore_errors=True)

            # With -I -B (what execute() passes), workspace modules, PYTHONPATH, and
            # PYTHONSTARTUP are ignored and no __pycache__ is created.
            payload = run_guest_wrapper(
                [sys.executable, "-I", "-B", "-c", "print('isolated-ok')"],
                cwd=directory,
                env=hostile_env,
            )
            self.assertEqual(payload["exitCode"], 0)
            self.assertEqual(base64.b64decode(payload["stdoutB64"]), b"isolated-ok\n")
            self.assertFalse(Path(directory, "__pycache__").exists())

        # User commands launched by the isolated supervisor still keep normal CWD imports.
        with tempfile.TemporaryDirectory() as user_dir:
            Path(user_dir, "user_mod.py").write_text("VALUE = 'user-import-ok'\n")
            user_payload = run_guest_wrapper(
                [sys.executable, "-B", "-c", "import user_mod; print(user_mod.VALUE)"],
                cwd=user_dir,
            )
            self.assertEqual(user_payload["exitCode"], 0)
            self.assertEqual(base64.b64decode(user_payload["stdoutB64"]), b"user-import-ok\n")


class StorageAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.budget = {"recovery": 7, "outstanding": 3, "workspace": 20, "setup": 5, "restart": 2}
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sample = {"version": 1, "backing": "fixed", "pools": [], "filesystems": [
            {"path": self.tmp.name, "bytes": self.budget.copy(), "inodes": self.budget.copy()},
        ]}

    def test_create_and_restart_use_distinct_exact_boundaries(self):
        for operation, minimum in (("create", 35), ("start", 12)):
            for dimension in ("bytes", "inodes"):
                for delta in (-1, 0, 1):
                    with self.subTest(operation=operation, dimension=dimension, delta=delta):
                        reading = SimpleNamespace(f_bavail=minimum + delta if dimension == "bytes" else 100,
                                                  f_frsize=1, f_favail=minimum + delta if dimension == "inodes" else 100)
                        with mock.patch.object(adapter.os, "statvfs", return_value=reading):
                            self.assertEqual(adapter.check_storage(self.sample, operation), delta >= 0)

    def test_thin_data_and_metadata_are_independent_constraints(self):
        self.sample["backing"] = "thin"
        self.sample["pools"] = [{"identity": "pool", "writable": True,
                                 "data": {"available": 35, "budget": self.budget},
                                 "metadata": {"available": 34, "budget": self.budget}}]
        with mock.patch.object(adapter.os, "statvfs", return_value=SimpleNamespace(f_bavail=100, f_frsize=1, f_favail=100)):
            self.assertFalse(adapter.check_storage(self.sample, "create"))
            self.sample["pools"][0]["metadata"]["available"] = 35
            self.assertTrue(adapter.check_storage(self.sample, "create"))
            self.sample["pools"][0]["data"]["available"] = 34
            self.assertFalse(adapter.check_storage(self.sample, "create"))
            self.assertTrue(adapter.check_storage(self.sample, "start"))

    def test_unknown_thin_duplicate_filesystem_or_missing_quota_is_unverified(self):
        with mock.patch.object(adapter.os, "statvfs", return_value=SimpleNamespace(f_bavail=100, f_frsize=1, f_favail=100)):
            for case in ("unknown", "missing_pool", "duplicate", "no_quota"):
                sample = copy.deepcopy(self.sample)
                if case == "unknown":
                    sample["backing"] = "unknown"
                elif case == "missing_pool":
                    sample["backing"] = "thin"
                elif case == "duplicate":
                    sample["filesystems"].append(sample["filesystems"][0])
                else:
                    sample["filesystems"][0]["bytes"]["workspace"] = 0
                with self.subTest(case=case), self.assertRaises(ValueError):
                    adapter.check_storage(sample, "create")

    def test_missing_probe_emits_an_exact_denial(self):
        req = request("start")
        capture = io.StringIO()
        with mock.patch.object(adapter, "STORAGE_ADMISSION_PROBE", Path(self.tmp.name) / "missing"), redirect_stdout(capture):
            self.assertFalse(adapter.disk_admission(req))
        prefix, payload = capture.getvalue().split(" ", 1)
        self.assertEqual(prefix, "HIVRA_GVISOR_ADMISSION_V1")
        self.assertEqual(json.loads(payload), {"version": 1, "code": "disk_unverified",
                         "operation": "start", "computerId": req["computerId"], "sandboxId": req["sandboxId"]})

    def test_refusal_happens_after_lock_and_before_any_recovery_or_write(self):
        for operation in ("create", "start"):
            req = request(operation) | {"requireDiskAdmission": True, "hostMemoryReserveMb": 1024}
            if operation == "create":
                req.update(cpu=2, memoryMb=2048)
            inspected = None if operation == "create" else {"State": {"Running": False}}
            order = []
            with self.subTest(operation=operation), ExitStack() as stack:
                stack.enter_context(mock.patch.object(adapter.os, "geteuid", return_value=0))
                stack.enter_context(mock.patch.object(adapter.os, "uname", return_value=SimpleNamespace(sysname="Linux", machine="x86_64")))
                stack.enter_context(mock.patch.object(adapter.sys, "stdin", io.StringIO(json.dumps(req))))
                stack.enter_context(mock.patch.object(adapter.Path, "mkdir"))
                stack.enter_context(mock.patch("builtins.open", mock.mock_open()))
                stack.enter_context(mock.patch.object(adapter.fcntl, "flock", side_effect=lambda *_: order.append("lock")))
                stack.enter_context(mock.patch.object(adapter, "inspect_container", side_effect=[inspected, None]))
                stack.enter_context(mock.patch.object(adapter, "inspect_helper", return_value=None))
                stack.enter_context(mock.patch.object(adapter, "inspect_resource", return_value=False))
                stack.enter_context(mock.patch.object(adapter, "require_helper_absent"))
                stack.enter_context(mock.patch.object(adapter, "prepare_image", return_value=("--pull=never",)))
                stack.enter_context(mock.patch.object(adapter, "disk_admission", side_effect=lambda *_: order.append("probe") or False))
                recover = stack.enter_context(mock.patch.object(adapter, "recover_update"))
                docker = stack.enter_context(mock.patch.object(adapter, "docker"))
                create = stack.enter_context(mock.patch.object(adapter, "create"))
                adapter.main()
                self.assertEqual(order, ["lock", "probe"])
                recover.assert_not_called()
                docker.assert_not_called()
                create.assert_not_called()

    def test_waiting_create_resamples_after_first_create_changes_headroom(self):
        req = request("create") | {"requireDiskAdmission": True, "hostMemoryReserveMb": 1024, "cpu": 2, "memoryMb": 2048}
        available = 35
        samples = []
        admission_entered = threading.Event()
        second_lock_attempted = threading.Event()
        release_first = threading.Event()
        real_open, real_flock = open, adapter.fcntl.flock
        def flock(fd, mode):
            if admission_entered.is_set():
                second_lock_attempted.set()
            return real_flock(fd, mode)
        def probe(_request):
            samples.append(available)
            return adapter.check_storage(self.sample, "create")
        def create(_request, **_kwargs):
            nonlocal available
            admission_entered.set()
            if not release_first.wait(4):
                raise RuntimeError("test did not release first Create")
            available -= 1
        with ExitStack() as stack:
            stack.enter_context(mock.patch.object(adapter.os, "geteuid", return_value=0))
            stack.enter_context(mock.patch.object(adapter.os, "uname", return_value=SimpleNamespace(sysname="Linux", machine="x86_64")))
            stack.enter_context(mock.patch.object(adapter.json, "load", return_value=req))
            stack.enter_context(mock.patch.object(adapter.Path, "mkdir"))
            stack.enter_context(mock.patch("builtins.open", side_effect=lambda *_args, **_kwargs: real_open(Path(self.tmp.name) / "lock", "a+")))
            stack.enter_context(mock.patch.object(adapter.fcntl, "flock", side_effect=flock))
            stack.enter_context(mock.patch.object(adapter, "inspect_container", return_value=None))
            stack.enter_context(mock.patch.object(adapter, "inspect_helper", return_value=None))
            stack.enter_context(mock.patch.object(adapter, "inspect_resource", return_value=False))
            stack.enter_context(mock.patch.object(adapter, "prepare_image", return_value=("--pull=never",)))
            stack.enter_context(mock.patch.object(adapter, "recover_update"))
            stack.enter_context(mock.patch.object(adapter, "disk_admission", side_effect=probe))
            stack.enter_context(mock.patch.object(adapter.os, "statvfs", side_effect=lambda _path:
                SimpleNamespace(f_bavail=available, f_frsize=1, f_favail=100)))
            create_call = stack.enter_context(mock.patch.object(adapter, "create", side_effect=create))
            workers = stack.enter_context(ThreadPoolExecutor(max_workers=2))
            first = workers.submit(adapter.main)
            try:
                self.assertTrue(admission_entered.wait(3))
                second = workers.submit(adapter.main)
                self.assertTrue(second_lock_attempted.wait(3))
                self.assertEqual(samples, [35])
            finally:
                release_first.set()
            first.result(timeout=3)
            second.result(timeout=3)
            self.assertEqual(samples, [35, 34])
            self.assertEqual(create_call.call_count, 1)

    def test_stock_probe_requires_exact_fixed_mount_and_containerd_root(self):
        mount = Path(self.tmp.name).resolve()
        docker_root = mount / "docker"
        (docker_root / "volumes").mkdir(parents=True)
        containerd_root = mount / "containerd"
        containerd_root.mkdir()
        policy = {"version": 1, "backing": "reserved-fixed", "mountSource": "/dev/vdb", "mountUuid": "fixture",
                  "xfsWorkspace": {"docker_root": str(docker_root), "xfs_mount": str(mount),
                                   "docker_socket": "/var/run/docker.sock", "hard_bytes": 20480, "hard_inodes": 20},
                  "persistent": {"bytes": self.budget, "inodes": self.budget},
                  "volatile": {"bytes": self.budget, "inodes": self.budget}}
        real_is_dir = Path.is_dir
        def mount_at(path):
            if path.is_relative_to(Path("/run")):
                return {"target": "/run", "fstype": "tmpfs"}
            return {"target": str(mount), "source": "/dev/vdb", "fstype": "xfs", "uuid": "fixture", "options": "rw,prjquota"}
        info = json.dumps({"DockerRootDir": str(docker_root), "Driver": "overlay2", "LoggingDriver": "local"})
        with mock.patch.object(probe, "mount_at", side_effect=mount_at), mock.patch.object(probe, "read", return_value=info), \
                mock.patch.object(Path, "is_dir", lambda p: p.is_relative_to(Path("/run")) or real_is_dir(p)):
            with mock.patch.object(probe, "containerd_root", return_value=containerd_root):
                sample = probe.evidence(policy)
                self.assertEqual(sample["backing"], "fixed")
                self.assertEqual(sample["filesystems"][0]["bytes"]["workspace"], 20480)
                with self.assertRaises(ValueError):
                    probe.evidence(policy | {"mountUuid": "changed"})
            with mock.patch.object(probe, "containerd_root", return_value=Path("/other")):
                with self.assertRaises(ValueError):
                    probe.evidence(policy)


class SandboxResolverTests(unittest.TestCase):
    def test_selects_direct_resolvers_and_resolved_upstreams_but_never_loopback(self):
        with tempfile.TemporaryDirectory() as directory:
            resolver = Path(directory, "resolv.conf")
            stub = Path(directory, "stub-resolv.conf")
            upstream = Path(directory, "upstream-resolv.conf")
            with mock.patch.multiple(adapter, RESOLV_CONF=resolver, RESOLVED_STUB=stub,
                                     RESOLVED_UPSTREAM=upstream, RESOLVER_SOURCES=(resolver, upstream)), \
                    mock.patch.object(adapter.os, "fstat", return_value=SimpleNamespace(
                        st_mode=stat.S_IFREG | 0o644, st_uid=0)):
                resolver.write_text("nameserver 127.0.0.11\nnameserver 192.0.2.53\n")
                self.assertIsNone(adapter.host_resolver_source())
                resolver.write_text("nameserver 192.0.2.53\nnameserver 2001:db8::53\n")
                self.assertEqual(adapter.host_resolver_source(), resolver)
                resolver.unlink()
                resolver.symlink_to(stub)
                stub.write_text("nameserver 127.0.0.53\n")
                upstream.write_text("nameserver 198.51.100.53\n")
                self.assertEqual(adapter.host_resolver_source(), upstream)
                upstream.write_text("nameserver ::1\n")
                self.assertIsNone(adapter.host_resolver_source())
                other = Path(directory, "unexpected")
                other.write_text("nameserver 198.51.100.53\n")
                resolver.unlink()
                resolver.symlink_to(other)
                self.assertIsNone(adapter.host_resolver_source())

    def test_only_plain_sandbox_create_uses_the_readonly_resolver_bind(self):
        resolver = adapter.RESOLVED_UPSTREAM
        with mock.patch.object(adapter, "host_resolver_source", return_value=resolver), \
                mock.patch.object(adapter, "docker") as docker:
            req = request("create")
            adapter.create_container(req, 1, 1024)
            bind = f"type=bind,src={resolver},dst=/etc/resolv.conf,readonly,bind-recursive=disabled"
            self.assertIn(bind, docker.call_args.args)
            self.assertIn(adapter.names(req)[2], docker.call_args.args)
            adapter.create_container(req | {"workload": {"kind": "claude-terminal", "image": "test"}}, 1, 1024)
            self.assertNotIn(bind, docker.call_args.args)

    def test_mount_evidence_accepts_legacy_and_exact_readonly_bind_only(self):
        _, volume, _ = adapter.names(request())
        workspace = {"Type": "volume", "Name": volume, "Destination": "/workspace", "RW": True}
        workspace_config = {"Type": "volume", "Source": volume, "Target": "/workspace",
                            "VolumeOptions": {"NoCopy": True}}
        source = str(adapter.RESOLVED_UPSTREAM)
        resolver = {"Type": "bind", "Source": source, "Destination": "/etc/resolv.conf",
                    "RW": False, "Propagation": "rprivate"}
        resolver_config = {"Type": "bind", "Source": source, "Target": "/etc/resolv.conf",
                           "ReadOnly": True, "BindOptions": {"NonRecursive": True}}

        def valid(mounts, configs, allowed=True):
            return adapter.has_sandbox_mounts({"Mounts": configs}, mounts, volume, allow_resolver=allowed)

        self.assertTrue(valid([workspace], [workspace_config]))
        self.assertTrue(valid([resolver, workspace], [workspace_config, resolver_config]))
        self.assertFalse(valid([resolver, workspace], [workspace_config, resolver_config], allowed=False))
        for changed in ({"RW": True}, {"Propagation": "rshared"}, {"Source": "/etc/shadow"},
                        {"Destination": "/tmp/resolv.conf"}):
            self.assertFalse(valid([workspace, resolver | changed], [workspace_config, resolver_config]))
        for changed in ({"ReadOnly": False}, {"BindOptions": {"NonRecursive": False}},
                        {"Source": "/etc/shadow"}):
            self.assertFalse(valid([workspace, resolver], [workspace_config, resolver_config | changed]))
        self.assertFalse(valid([workspace, resolver, resolver], [workspace_config, resolver_config, resolver_config]))


class WorkspaceHelperLifecycleTests(unittest.TestCase):
    def test_requires_nocopy_for_the_main_workspace_mount(self):
        _, volume, _ = adapter.names(request())
        mount = {
            "Type": "volume",
            "Source": volume,
            "Target": "/workspace",
            "VolumeOptions": {"NoCopy": True, "DriverConfig": {}},
        }

        self.assertTrue(adapter.has_nocopy_workspace_mount({"Mounts": [mount]}, volume))
        copied = copy.deepcopy(mount)
        copied["VolumeOptions"]["NoCopy"] = False
        self.assertFalse(adapter.has_nocopy_workspace_mount({"Mounts": [copied]}, volume))
        self.assertFalse(adapter.has_nocopy_workspace_mount({"Mounts": []}, volume))

    def test_accepts_docker_29_cap_prefix_from_captured_helper_inspect(self):
        item = json.loads(DOCKER_29_HELPER_INSPECT.read_text())[0]
        labels = item["Config"]["Labels"]
        req = {
            "operation": "create",
            "ownerHash": labels["cloud.hivra.owner"],
            "computerId": labels["cloud.hivra.computer"],
            "sandboxId": labels["cloud.hivra.sandbox"],
        }
        completed = subprocess.CompletedProcess(["docker"], 0, json.dumps([item]), "")

        with mock.patch.object(adapter, "docker", return_value=completed):
            inspected = adapter.inspect_helper(req, required=True)

        self.assertEqual(inspected["Id"], item["Id"])
        self.assertEqual(item["HostConfig"]["CapAdd"], ["CAP_CHOWN"])

    def test_rejects_extra_capability_in_captured_helper_inspect(self):
        item = json.loads(DOCKER_29_HELPER_INSPECT.read_text())[0]
        labels = item["Config"]["Labels"]
        req = {
            "operation": "create",
            "ownerHash": labels["cloud.hivra.owner"],
            "computerId": labels["cloud.hivra.computer"],
            "sandboxId": labels["cloud.hivra.sandbox"],
        }
        altered = copy.deepcopy(item)
        altered["HostConfig"]["CapAdd"].append("CAP_NET_ADMIN")
        completed = subprocess.CompletedProcess(["docker"], 0, json.dumps([altered]), "")

        with mock.patch.object(adapter, "docker", return_value=completed), \
                self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
            adapter.inspect_helper(req, required=True)

    def test_workspace_helper_has_identity_and_resource_limits(self):
        req = request("create")
        _, volume, _ = adapter.names(req)
        with mock.patch.object(adapter, "docker") as docker, \
                mock.patch.object(adapter, "inspect_helper", return_value={}) as inspect_helper, \
                mock.patch.object(adapter, "require_helper_absent"):
            adapter.initialize_workspace(req, volume)

        run_call = docker.call_args_list[0]
        argv = run_call.args
        self.assertEqual(argv[:3], ("run", "--name", adapter.helper_name(req)))
        for required in (
            "--runtime=runsc", "--network=none", "--read-only", "--pids-limit",
            "32", "--cpus", "0.5", "--memory", "128m", "--memory-swap",
            "cloud.hivra.role=workspace-init",
        ):
            self.assertIn(required, argv)
        for key, value in adapter.expected_helper_labels(req).items():
            self.assertIn(f"{key}={value}", argv)
        inspect_helper.assert_called_once_with(req, required=True)

    def test_create_disables_volume_copy_up_after_workspace_initialization(self):
        req = request("create") | {"cpu": 1, "memoryMb": 512, "hostMemoryReserveMb": 512}
        _, volume, _ = adapter.names(req)
        with mock.patch.object(adapter, "inspect_container", side_effect=[None, {"State": {"Running": True}}]), \
                mock.patch.object(adapter, "inspect_helper", return_value=None), \
                mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "host_capacity", return_value=(8, 8192, 7168, 0, 0)), \
                mock.patch.object(adapter, "inspect_resource", side_effect=[False, False]), \
                mock.patch.object(adapter, "initialize_workspace"), \
                mock.patch.object(adapter, "status", return_value={"status": "running"}), \
                mock.patch.object(adapter, "docker") as docker:
            adapter.create(req)

        create_call = next(call for call in docker.call_args_list if call.args[0] == "create")
        self.assertIn(
            f"type=volume,src={volume},dst=/workspace,volume-nocopy",
            create_call.args,
        )

    def test_create_does_not_remove_an_unowned_helper_name_collision(self):
        req = request("create") | {"cpu": 1, "memoryMb": 512, "hostMemoryReserveMb": 512}
        collision = subprocess.CompletedProcess(
            ["docker"], 0,
            json.dumps([{"Config": {"Labels": {"unowned": "true"}}, "HostConfig": {}}]), "")
        with mock.patch.object(adapter, "inspect_container", return_value=None), \
                mock.patch.object(adapter, "docker", return_value=collision) as docker:
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                adapter.create(req)

        self.assertEqual(docker.call_count, 1)
        self.assertEqual(docker.call_args.args[:2], ("inspect", adapter.helper_name(req)))

    def test_status_rejects_an_interrupted_owned_helper(self):
        req = request("status")
        with mock.patch.object(adapter, "inspect_helper", return_value={"Id": "owned"}), \
                mock.patch.object(adapter, "inspect_container") as inspect_container:
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                adapter.status(req)

        inspect_container.assert_not_called()

    def test_delete_inspects_helper_identity_before_mutating_resources(self):
        req = request("delete")
        with mock.patch.object(adapter, "inspect_container", return_value=None), \
                mock.patch.object(adapter, "inspect_helper", side_effect=SystemExit(1)), \
                mock.patch.object(adapter, "docker") as docker, \
                mock.patch.object(adapter, "inspect_resource") as inspect_resource:
            with self.assertRaises(SystemExit):
                adapter.delete(req)

        docker.assert_not_called()
        inspect_resource.assert_not_called()


class OfflineImageTests(unittest.TestCase):
    def setUp(self):
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        directory = contexts.enter_context(tempfile.TemporaryDirectory())
        self.setting = Path(directory, "offline-image")
        contexts.enter_context(mock.patch.object(adapter, "OFFLINE_IMAGE_CONFIG", self.setting))
        self.info = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=0)
        contexts.enter_context(mock.patch.object(adapter.os, "fstat", return_value=self.info))

    def seed(self, **overrides):
        self.setting.write_text(adapter.IMAGE + "\n")
        _, digest = adapter.IMAGE.split("@")
        return subprocess.CompletedProcess([], 0, json.dumps([{
            "Os": "linux", "Architecture": "amd64",
            "RepoDigests": [f"docker.io/library/python@{digest}"],
            **overrides,
        }]), "")

    def test_no_setting_keeps_existing_pull(self):
        with mock.patch.object(adapter, "docker") as docker:
            self.assertEqual(adapter.prepare_image(), ())
        docker.assert_called_once_with("pull", "--platform", "linux/amd64", adapter.IMAGE, timeout=300)

    def test_create_checks_exact_image_and_disables_pulls_for_both_containers(self):
        req = request("create") | {"cpu": 1, "memoryMb": 512, "hostMemoryReserveMb": 512}
        verified = self.seed()
        with mock.patch.object(adapter, "inspect_container", return_value=None), \
                mock.patch.object(adapter, "inspect_helper", return_value=None), \
                mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "admit"), \
                mock.patch.object(adapter, "inspect_resource", return_value=False), \
                mock.patch.object(adapter, "status", return_value={"state": "running"}), \
                mock.patch.object(adapter, "docker", return_value=verified) as docker:
            self.assertEqual(adapter.create(req), {"state": "running"})

        calls = [call.args for call in docker.call_args_list]
        self.assertEqual(calls[0], ("image", "inspect", adapter.IMAGE))
        self.assertNotIn("pull", [call[0] for call in calls])
        runs = [call for call in calls if call[0] in ("run", "create") and "--runtime=runsc" in call]
        self.assertEqual([call[0] for call in runs], ["run", "create"])
        for call in runs:
            self.assertEqual(call[1:4], ("--pull=never", "--platform", "linux/amd64"))
            self.assertIn(adapter.IMAGE, call)

    def test_wrong_digest_or_platform_never_pulls(self):
        for fields in (
            {"RepoDigests": ["python@sha256:" + "0" * 64], "RepoTags": ["python:3.13-slim"]},
            {"RepoDigests": None},
            {"Architecture": "arm64"},
            {"Os": "windows"},
        ):
            with self.subTest(fields=fields):
                inspected = self.seed(**fields)
                with mock.patch.object(adapter, "docker", return_value=inspected) as docker, \
                        redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit):
                    adapter.prepare_image()
                docker.assert_called_once_with("image", "inspect", adapter.IMAGE, check=False)
                self.assertIn("does not match the pinned digest", stderr.getvalue())

    def test_missing_image_fails_before_any_workspace_mutation(self):
        req = request("create") | {"cpu": 1, "memoryMb": 512, "hostMemoryReserveMb": 512}
        self.seed()
        missing = subprocess.CompletedProcess([], 1, "", "No such image")
        with mock.patch.object(adapter, "inspect_container", return_value=None), \
                mock.patch.object(adapter, "inspect_helper", return_value=None), \
                mock.patch.object(adapter, "admit"), \
                mock.patch.object(adapter, "inspect_resource") as resource, \
                mock.patch.object(adapter, "docker", return_value=missing) as docker, \
                redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit):
            adapter.create(req)
        docker.assert_called_once_with("image", "inspect", adapter.IMAGE, check=False)
        resource.assert_not_called()
        self.assertIn("not available locally", stderr.getvalue())

    def test_invalid_opt_in_is_not_treated_as_online(self):
        self.setting.write_text(adapter.IMAGE.split("@")[0])
        with mock.patch.object(adapter, "docker") as docker, \
                redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            adapter.prepare_image()
        docker.assert_not_called()

    def test_update_uses_the_offline_policy_for_its_replacement(self):
        req = request("update") | {"hostMemoryReserveMb": 512}
        verified = self.seed()
        with mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "inspect_container", return_value={
                    "State": {"Running": False}, "HostConfig": {"NanoCpus": 10**9, "Memory": 1024**3},
                }), mock.patch.object(adapter, "inspect_resource"), \
                mock.patch.object(adapter, "status", return_value={"state": "stopped"}), \
                mock.patch.object(adapter, "docker", return_value=verified) as docker:
            self.assertEqual(adapter.update(req), {"state": "stopped"})
        calls = [call.args for call in docker.call_args_list]
        self.assertEqual(calls[0], ("image", "inspect", adapter.IMAGE))
        self.assertNotIn("pull", [call[0] for call in calls])
        create = next(call for call in calls if call[0] == "create")
        self.assertEqual(create[1:4], ("--pull=never", "--platform", "linux/amd64"))
        self.assertIn(adapter.IMAGE, create)


class FakeDocker:
    """A small stateful Docker: just enough of create/inspect/rename/start/
    stop/rm, volumes and networks for the adapter's real update code."""

    def __init__(self, req, *, running=True, labels_version=None, fail_start_for=None, legacy_network=False, fail_network_create=False):
        self.req = req
        name, volume, network = adapter.names(req)
        labels = adapter.expected_labels(req)
        if labels_version:
            labels = {**labels, "cloud.hivra.adapter": labels_version}
        self.volumes = {volume: dict(labels)}
        self.networks = {network: dict(labels)}
        self.network_options = {
            network: {} if legacy_network else {"com.docker.network.bridge.name": adapter.bridge_name(req)},
        }
        self.containers = {}
        self.calls = []
        self.fail_start_for = fail_start_for
        self.fail_network_create = fail_network_create
        self.serial = 0
        self.containers[name] = self.container(name, labels, 1.0, 1024, running)

    def container(self, name, labels, cpu, memory, running):
        self.serial += 1
        _, volume, network = adapter.names(self.req)
        item = {
            "Id": f"id-{self.serial}", "Name": "/" + name,
            "State": {"Running": running},
            "Config": {"Labels": dict(labels), "User": "65534:65534", "Image": adapter.IMAGE},
            "HostConfig": {
                "Runtime": "runsc", "Privileged": False, "ReadonlyRootfs": True, "NetworkMode": network,
                "Binds": None, "Devices": None, "DeviceCgroupRules": None, "CapAdd": None, "CapDrop": ["ALL"],
                "PortBindings": {}, "PidMode": "", "UsernsMode": "", "IpcMode": "private", "UTSMode": "",
                "CgroupnsMode": "private", "NanoCpus": int(cpu * 1_000_000_000), "Memory": memory * 1024 * 1024,
                "MemorySwap": memory * 1024 * 1024, "PidsLimit": 256, "SecurityOpt": ["no-new-privileges"],
                "Tmpfs": {"/tmp": "rw,noexec,nosuid,nodev,size=128m"},
                "Mounts": [{"Type": "volume", "Source": volume, "Target": "/workspace", "VolumeOptions": {"NoCopy": True}}],
            },
            "Mounts": [{"Type": "volume", "Name": volume, "Destination": "/workspace", "RW": True}],
            "NetworkSettings": {"Ports": {}, "Networks": {network: {}}},
        }
        if image := labels.get("cloud.hivra.workload-image"):
            item["Image"] = image
            item["Config"].update(claude_terminal_config() | {"Image": image})
        return item

    def __call__(self, *args, check=True, timeout=120, capture_limit=None):
        self.calls.append(args)
        ok = lambda out="": subprocess.CompletedProcess(args, 0, out, "")
        bad = subprocess.CompletedProcess(args, 1, "", "error")
        def result(value):
            if value.returncode != 0 and check:
                raise subprocess.CalledProcessError(value.returncode, args)
            return value
        if args[0] == "inspect":
            item = self.containers.get(args[1])
            return result(ok(json.dumps([item])) if item else bad)
        if args[0] == "ps":
            wanted = args[args.index("--filter") + 1].split("^/")[1].rstrip("$")
            return ok(wanted + "\n" if wanted in self.containers else "")
        if args[0] in ("volume", "network"):
            store = self.volumes if args[0] == "volume" else self.networks
            if args[1] == "inspect":
                labels = store.get(args[2])
                if labels is None:
                    return result(bad)
                payload = {"Labels": labels}
                if args[0] == "network":
                    payload["Options"] = self.network_options.get(args[2], {})
                return result(ok(json.dumps([payload])))
            if args[1] == "ls":
                wanted = args[args.index("--filter") + 1].split("^")[1].rstrip("$")
                return ok(wanted + "\n" if wanted in store else "")
            if args[1] == "rm":
                if args[0] == "network":
                    if any(args[2] in (c.get("NetworkSettings") or {}).get("Networks", {})
                           for c in self.containers.values()):
                        return result(bad)
                    self.network_options.pop(args[2], None)
                store.pop(args[2])
                return ok()
            if args[0] == "network" and args[1] == "disconnect":
                net_name, container_name = args[2], args[3]
                if net_name not in self.networks or container_name not in self.containers:
                    return result(bad)
                self.containers[container_name]["NetworkSettings"].setdefault("Networks", {}).pop(net_name, None)
                return ok()
            if args[0] == "network" and args[1] == "connect":
                net_name, container_name = args[2], args[3]
                if net_name not in self.networks or container_name not in self.containers:
                    return result(bad)
                networks = self.containers[container_name]["NetworkSettings"].setdefault("Networks", {})
                if net_name in networks:
                    return result(bad)
                networks[net_name] = {}
                return ok()
            if args[0] == "network" and args[1] == "create":
                net_name = args[-1]
                if self.fail_network_create or net_name in self.networks:
                    return result(bad)
                parsed_labels = {}
                parsed_opts = {}
                idx = 2
                while idx < len(args) - 1:
                    if args[idx] == "--label":
                        k, v = args[idx + 1].split("=", 1)
                        parsed_labels[k] = v
                        idx += 2
                    elif args[idx] == "--opt":
                        k, v = args[idx + 1].split("=", 1)
                        parsed_opts[k] = v
                        idx += 2
                    else:
                        idx += 1
                self.networks[net_name] = parsed_labels
                self.network_options[net_name] = parsed_opts
                return ok()
        if args[0] == "pull":
            return ok()
        if args[0] == "stop":
            self.containers[args[-1]]["State"]["Running"] = False
            return ok()
        if args[0] == "start":
            if args[1] == self.fail_start_for and self.containers[args[1]]["Id"] != "id-1":
                return result(bad)
            self.containers[args[1]]["State"]["Running"] = True
            return ok()
        if args[0] == "rename":
            if args[2] in self.containers:
                return result(bad)
            self.containers[args[2]] = self.containers.pop(args[1])
            self.containers[args[2]]["Name"] = "/" + args[2]
            return ok()
        if args[0] == "create":
            name = args[args.index("--name") + 1]
            if name in self.containers:
                return result(bad)
            labels = dict(value.split("=", 1) for flag, value in zip(args, args[1:]) if flag == "--label")
            cpu = float(args[args.index("--cpus") + 1])
            memory = int(args[args.index("--memory") + 1].rstrip("m"))
            self.containers[name] = self.container(name, labels, cpu, memory, False)
            return ok()
        if args[0] == "rm":
            self.containers.pop(args[-1], None)
            return ok()
        raise AssertionError(f"unexpected docker {args}")


def claude_terminal_config():
    return {
        "Entrypoint": ["/usr/local/bin/start-claude-terminal"],
        "Healthcheck": {"Test": ["CMD", "python3", "-I", "/usr/local/lib/hivra-claude-readiness.py"]},
    }


class ClaudeTerminalWorkloadTests(unittest.TestCase):
    image = "sha256:" + "b" * 64

    def req(self, operation="status"):
        return request(operation) | {"workload": {"kind": "claude-terminal", "image": self.image}}

    def run_main(self, req, docker):
        with ExitStack() as stack:
            stack.enter_context(mock.patch.object(adapter.os, "geteuid", return_value=0))
            stack.enter_context(mock.patch.object(adapter.os, "uname", return_value=SimpleNamespace(sysname="Linux", machine="x86_64")))
            stack.enter_context(mock.patch.object(adapter.sys, "stdin", io.StringIO(json.dumps(req))))
            stack.enter_context(mock.patch.object(adapter.Path, "mkdir"))
            stack.enter_context(mock.patch("builtins.open", mock.mock_open()))
            stack.enter_context(mock.patch.object(adapter.fcntl, "flock"))
            stack.enter_context(mock.patch.object(adapter, "docker", docker))
            stack.enter_context(mock.patch.object(adapter, "admit"))
            stdout = stack.enter_context(redirect_stdout(io.StringIO()))
            stack.enter_context(redirect_stderr(io.StringIO()))
            adapter.main()
        return json.loads(stdout.getvalue().split(" ", 1)[1])

    def test_workload_is_strict_and_update_fails_before_docker(self):
        self.assertEqual(adapter.valid_input(self.req()), self.req())
        for value in (None, {}, {"kind": "other", "image": self.image},
                      {"kind": "claude-terminal", "image": "latest"},
                      self.req()["workload"] | {"argv": ["sh"]}):
            with self.subTest(value=value), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.valid_input(request() | {"workload": value})
        docker = mock.Mock()
        with self.assertRaises(SystemExit):
            self.run_main(self.req("update") | {"hostMemoryReserveMb": 512}, docker)
        docker.assert_not_called()

    def test_admission_requires_exact_root_owned_regular_file_without_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            setting = Path(directory, "allowlist")
            with mock.patch.object(adapter, "CLAUDE_TERMINAL_IMAGE_CONFIG", setting), \
                    mock.patch.object(adapter, "docker") as docker, redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    adapter.verify_claude_terminal_image(self.image)
                target = Path(directory, "target")
                target.write_text(self.image)
                target.chmod(0o600)
                setting.symlink_to(target)
                with self.assertRaises(SystemExit):
                    adapter.verify_claude_terminal_image(self.image)
                setting.unlink()
                setting.write_text(self.image + "\n")
                for info in (SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=65534),
                             SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0)):
                    with mock.patch.object(adapter.os, "fstat", return_value=info), self.assertRaises(SystemExit):
                        adapter.verify_claude_terminal_image(self.image)
                info = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=0)
                with mock.patch.object(adapter.os, "fstat", return_value=info), self.assertRaises(SystemExit):
                    adapter.verify_claude_terminal_image("sha256:" + "c" * 64)
                docker.assert_not_called()

    def test_image_inspect_pins_local_id_platform_and_image_contract(self):
        config = claude_terminal_config()
        image = {"Id": self.image, "Os": "linux", "Architecture": "amd64", "Config": config}
        with tempfile.TemporaryDirectory() as directory:
            setting = Path(directory, "allowlist")
            setting.write_text(self.image + "\n")
            with mock.patch.object(adapter, "CLAUDE_TERMINAL_IMAGE_CONFIG", setting), \
                    mock.patch.object(adapter.os, "fstat", return_value=SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=0)), \
                    mock.patch.object(adapter, "docker") as docker, redirect_stderr(io.StringIO()):
                docker.return_value = subprocess.CompletedProcess([], 0, json.dumps([image]), "")
                adapter.verify_claude_terminal_image(self.image)
                for changes in ({"Id": "sha256:" + "c" * 64}, {"Os": "windows"}, {"Architecture": "arm64"},
                                {"Config": config | {"Entrypoint": ["/bin/sh"]}},
                                {"Config": config | {"Cmd": ["other"]}},
                                {"Config": config | {"Healthcheck": {"Test": ["NONE"]}}},
                                {"Config": config | {"Volumes": {"/extra": {}}}},
                                {"Config": config | {"ExposedPorts": {"8000/tcp": {}}}}):
                    docker.return_value = subprocess.CompletedProcess([], 0, json.dumps([image | changes]), "")
                    with self.subTest(changes=changes), self.assertRaises(SystemExit):
                        adapter.verify_claude_terminal_image(self.image)
                docker.return_value = subprocess.CompletedProcess([], 1, "", "missing")
                with self.assertRaises(SystemExit):
                    adapter.verify_claude_terminal_image(self.image)
                self.assertTrue(all(call == mock.call("image", "inspect", self.image, check=False)
                                    for call in docker.call_args_list))

    def test_create_preserves_helper_image_and_uses_native_workload_entrypoint(self):
        req = self.req("create") | {"cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 512}
        local = ("--pull=never", "--platform", "linux/amd64")
        with mock.patch.object(adapter, "verify_claude_terminal_image") as verify, \
                mock.patch.object(adapter, "prepare_image", return_value=local) as prepare, \
                mock.patch.object(adapter, "inspect_container", return_value=None) as inspect, \
                mock.patch.object(adapter, "inspect_helper", return_value=None), \
                mock.patch.object(adapter, "inspect_resource", return_value=False), \
                mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "status", side_effect=lambda _, *, emit: (
                    print('HIVRA_GVISOR_V1 {"state":"running"}') if emit else None)) as status:
            docker = mock.Mock()
            self.assertEqual(self.run_main(req, docker), {"state": "running"})
        verify.assert_called_once_with(self.image)
        prepare.assert_called_once_with(local_only=True)
        inspect.assert_called_with(adapter.names(req)[0], req)
        status.assert_called_once_with(req, emit=True)
        helper, container = (call.args for call in docker.call_args_list if call.args[0] in ("run", "create"))
        self.assertEqual(helper[1:4], local)
        self.assertEqual(helper[-4:], (adapter.IMAGE, "/bin/chown", "65534:65534", "/workspace"))
        self.assertEqual(container[1:4], local)
        self.assertEqual(container[-1], self.image)
        self.assertEqual(container.count("--mount"), 1)
        for flag in ("--entrypoint", "--publish", "--privileged"):
            self.assertNotIn(flag, container)

    def test_binding_checks_config_and_actual_image_and_never_mutates_foreign_workload(self):
        fake = FakeDocker(self.req())
        name = adapter.names(self.req())[0]
        for operation in ("stop", "delete"):
            for req in (request(operation), self.req(operation) | {
                            "workload": {"kind": "claude-terminal", "image": "sha256:" + "c" * 64}}):
                with self.subTest(req=req), self.assertRaises(SystemExit):
                    self.run_main(req, fake)
        for target, field in ((fake.containers[name], "Image"), (fake.containers[name]["Config"], "Image"),
                              (fake.containers[name]["Config"], "Entrypoint")):
            original = target[field]
            target[field] = "wrong"
            with self.assertRaises(SystemExit):
                self.run_main(self.req(), fake)
            target[field] = original
        self.assertFalse(any(call[0] in ("stop", "rm") or call[1:2] == ("rm",) for call in fake.calls))

    def test_running_and_ready_are_distinct(self):
        req = self.req()
        fake = FakeDocker(req)
        receipt = self.run_main(req, fake)
        self.assertEqual(receipt["workload"], req["workload"])
        self.assertEqual(receipt["image"], self.image)
        self.assertEqual(receipt["state"], "running")
        self.assertIs(receipt["workloadReady"], False)
        fake.containers[adapter.names(req)[0]]["State"]["Health"] = {"Status": "healthy"}
        self.assertIs(self.run_main(req, fake)["workloadReady"], True)

    def test_start_rechecks_staging_but_stop_and_delete_do_not(self):
        req = self.req("start") | {"hostMemoryReserveMb": 512}
        fake = FakeDocker(req, running=False)
        with mock.patch.object(adapter, "verify_claude_terminal_image", side_effect=SystemExit(1)) as verify:
            with self.assertRaises(SystemExit):
                self.run_main(req, fake)
            self.assertFalse(fake.calls)
            verify.assert_called_once_with(self.image)
        with mock.patch.object(adapter, "verify_claude_terminal_image") as verify:
            self.assertEqual(self.run_main(req, fake)["state"], "running")
            verify.assert_called_once_with(self.image)
        with mock.patch.object(adapter, "verify_claude_terminal_image", side_effect=SystemExit(1)) as verify:
            self.assertEqual(self.run_main(self.req("stop"), fake)["state"], "stopped")
            self.assertEqual(self.run_main(self.req("delete"), fake)["state"], "absent")
            verify.assert_not_called()


class SandboxUpdateTests(unittest.TestCase):
    def setUp(self):
        self.req = request("update") | {"hostMemoryReserveMb": 512}
        self.name, self.volume, self.network = adapter.names(self.req)

    def run_update(self, fake):
        with mock.patch.object(adapter, "docker", fake), \
                mock.patch.object(adapter, "host_capacity", return_value=(8, 8192, 7168, 0, 0)), \
                redirect_stdout(io.StringIO()) as out:
            adapter.update(self.req)
        return json.loads(out.getvalue().split("HIVRA_GVISOR_V1 ", 1)[1])

    def test_recreates_the_container_on_the_pinned_image_and_keeps_the_workspace(self):
        # The regression: a Linux Sandbox could never be updated; Start only
        # restarted the container it was created with.
        fake = FakeDocker(self.req, labels_version="2026.09.15.1")
        before = fake.containers[self.name]["Id"]
        receipt = self.run_update(fake)
        after = fake.containers[self.name]
        self.assertNotEqual(after["Id"], before)
        self.assertEqual(after["Config"]["Image"], adapter.IMAGE)
        self.assertEqual(after["Config"]["Labels"]["cloud.hivra.adapter"], adapter.VERSION)
        self.assertEqual(after["Mounts"][0]["Name"], self.volume)  # Same workspace volume.
        self.assertEqual(set(fake.volumes), {self.volume})  # Never recreated or copied.
        self.assertTrue(after["State"]["Running"])
        self.assertEqual(receipt["state"], "running")
        self.assertNotIn(adapter.previous_name(self.req), fake.containers)
        ops = [call[0] for call in fake.calls if call[0] in ("pull", "stop", "rename", "create", "start", "rm")]
        self.assertEqual(ops, ["pull", "stop", "rename", "create", "start", "rm"])
        self.assertFalse(any(call[:2] == ("volume", "rm") or call[:2] == ("volume", "create") for call in fake.calls))

    def test_keeps_a_stopped_sandbox_stopped(self):
        fake = FakeDocker(self.req, running=False)
        receipt = self.run_update(fake)
        self.assertEqual(receipt["state"], "stopped")
        self.assertFalse(any(call[0] in ("start", "stop") for call in fake.calls))

    def test_keeps_the_limits(self):
        fake = FakeDocker(self.req)
        fake.containers[self.name]["HostConfig"]["NanoCpus"] = 1_500_000_000
        receipt = self.run_update(fake)
        self.assertEqual((receipt["cpu"], receipt["memoryMb"]), (1.5, 1024))

    def test_puts_the_previous_container_back_when_the_new_one_fails(self):
        fake = FakeDocker(self.req, fail_start_for=self.name)
        before = fake.containers[self.name]["Id"]
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_update(fake)
        self.assertEqual(fake.containers[self.name]["Id"], before)
        self.assertTrue(fake.containers[self.name]["State"]["Running"])
        self.assertNotIn(adapter.previous_name(self.req), fake.containers)

    def test_settles_an_interrupted_update_before_any_other_operation(self):
        # Interrupted after the first rename: only the previous container exists.
        fake = FakeDocker(self.req)
        fake.containers[adapter.previous_name(self.req)] = fake.containers.pop(self.name)
        with mock.patch.object(adapter, "docker", fake):
            adapter.recover_update(self.req)
        self.assertIn(self.name, fake.containers)
        self.assertNotIn(adapter.previous_name(self.req), fake.containers)
        self.assertFalse(any(c[:2] in (("network", "create"), ("network", "connect")) for c in fake.calls))
        # Interrupted after the new container exists: keep it, drop the previous one.
        fake = FakeDocker(self.req)
        fake.containers[adapter.previous_name(self.req)] = fake.container(adapter.previous_name(self.req),
            adapter.expected_labels(self.req), 1.0, 1024, False)
        current = fake.containers[self.name]["Id"]
        with mock.patch.object(adapter, "docker", fake):
            adapter.recover_update(self.req)
        self.assertEqual(fake.containers[self.name]["Id"], current)
        self.assertNotIn(adapter.previous_name(self.req), fake.containers)

    def test_refuses_another_sandboxs_or_an_unknown_releases_resources(self):
        fake = FakeDocker(self.req, labels_version="2026.01.01.1")
        with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
            self.run_update(fake)
        self.assertFalse(any(call[0] in ("stop", "rename", "create", "rm") for call in fake.calls))

    def test_update_is_a_valid_operation_that_needs_the_host_reserve(self):
        self.assertEqual(adapter.valid_input(dict(self.req))["operation"], "update")
        with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
            adapter.valid_input(request("update"))

    def test_read_only_ops_use_shared_lock_and_upgrade_before_recover_update(self):
        def run_with_previous(has_previous):
            events = []
            req = request("status")
            with ExitStack() as stack:
                stack.enter_context(mock.patch.object(adapter.os, "geteuid", return_value=0))
                stack.enter_context(mock.patch.object(adapter.os, "uname", return_value=SimpleNamespace(sysname="Linux", machine="x86_64")))
                stack.enter_context(mock.patch.object(adapter.sys, "stdin", io.StringIO(json.dumps(req))))
                stack.enter_context(mock.patch.object(adapter.Path, "mkdir"))
                stack.enter_context(mock.patch("builtins.open", mock.mock_open()))
                stack.enter_context(mock.patch.object(adapter.fcntl, "flock", side_effect=lambda _f, mode: events.append(("flock", mode))))
                stack.enter_context(mock.patch.object(adapter, "inspect_container", return_value={"Id": "prev"} if has_previous else None))
                stack.enter_context(mock.patch.object(adapter, "recover_update", side_effect=lambda _r: events.append(("recover", None))))
                stack.enter_context(mock.patch.object(adapter, "status", side_effect=lambda _r: events.append(("status", None))))
                adapter.main()
            return events

        self.assertEqual(
            run_with_previous(False),
            [("flock", adapter.fcntl.LOCK_SH), ("status", None)],
        )
        self.assertEqual(
            run_with_previous(True),
            [
                ("flock", adapter.fcntl.LOCK_SH),
                ("flock", adapter.fcntl.LOCK_EX),
                ("recover", None),
                ("status", None),
            ],
        )

    def test_create_binds_bridge_name_to_egress_guard_prefix(self):
        req = request("create") | {"cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048}
        bridge = adapter.bridge_name(req)
        self.assertEqual(len(bridge), 15)
        self.assertRegex(bridge, r"^hgv-[0-9a-f]{11}$")
        # Sequential sandbox UUIDs sharing the same prefix hash to distinct bridge names.
        seq_a = request("create") | {"sandboxId": "00000000-0000-4000-8000-000000000001"}
        seq_b = request("create") | {"sandboxId": "00000000-0000-4000-8000-000000000002"}
        self.assertNotEqual(adapter.bridge_name(seq_a), adapter.bridge_name(seq_b))

        calls = []
        with mock.patch.object(adapter, "inspect_container", return_value=None), \
                mock.patch.object(adapter, "inspect_helper", return_value=None), \
                mock.patch.object(adapter, "admit"), \
                mock.patch.object(adapter, "prepare_image", return_value=()), \
                mock.patch.object(adapter, "inspect_resource", return_value=False), \
                mock.patch.object(adapter, "initialize_workspace"), \
                mock.patch.object(adapter, "create_container"), \
                mock.patch.object(adapter, "status", return_value={"state": "running"}), \
                mock.patch.object(adapter, "docker", side_effect=lambda *args, **_: calls.append(args)):
            adapter.create(req, emit=False)

        net_creates = [c for c in calls if c[:2] == ("network", "create")]
        self.assertEqual(len(net_creates), 1)
        self.assertIn("--opt", net_creates[0])
        self.assertIn(f"com.docker.network.bridge.name={bridge}", net_creates[0])

    def test_update_migrates_legacy_unprefixed_network_to_guarded_bridge_and_rolls_back_safely(self):
        # Legacy network without com.docker.network.bridge.name is recreated on hgv-* during update.
        fake = FakeDocker(self.req, legacy_network=True)
        receipt = self.run_update(fake)
        self.assertEqual(receipt["state"], "running")
        self.assertEqual(
            fake.network_options[self.network].get("com.docker.network.bridge.name"),
            adapter.bridge_name(self.req),
        )
        self.assertTrue(any(c[:2] == ("network", "disconnect") for c in fake.calls))
        self.assertTrue(any(c[:2] == ("network", "create") for c in fake.calls))

        # If starting the recreated container fails after network migration, previous is reconnected and restarted.
        failing = FakeDocker(self.req, legacy_network=True, fail_start_for=self.name)
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_update(failing)
        self.assertTrue(any(c[:2] == ("network", "connect") for c in failing.calls))
        self.assertIn(self.network, failing.containers[self.name]["NetworkSettings"]["Networks"])
        self.assertTrue(failing.containers[self.name]["State"]["Running"])

    def test_recover_update_recreates_missing_network_and_reconnects_previous_after_crash(self):
        previous = adapter.previous_name(self.req)

        # Crash window 1: adapter died after `network disconnect` while the network still existed.
        disconnected = FakeDocker(self.req, running=False, legacy_network=True)
        disconnected.containers[previous] = disconnected.containers.pop(self.name)
        disconnected.containers[previous]["NetworkSettings"]["Networks"].pop(self.network)
        with mock.patch.object(adapter, "docker", disconnected), redirect_stdout(io.StringIO()):
            adapter.recover_update(self.req)
            receipt = adapter.status(self.req, emit=False)
        self.assertEqual(receipt["state"], "stopped")
        self.assertIn(self.name, disconnected.containers)
        self.assertNotIn(previous, disconnected.containers)
        self.assertIn(self.network, disconnected.containers[self.name]["NetworkSettings"]["Networks"])
        self.assertIn(("network", "connect", self.network, previous), disconnected.calls)
        self.assertFalse(any(c[:2] == ("network", "create") for c in disconnected.calls))

        # Crash window 2: adapter died between `network rm` and `network create`.
        removed = FakeDocker(self.req, running=False, legacy_network=True)
        removed.containers[previous] = removed.containers.pop(self.name)
        removed.containers[previous]["NetworkSettings"]["Networks"].pop(self.network)
        removed.networks.pop(self.network)
        removed.network_options.pop(self.network)
        with mock.patch.object(adapter, "docker", removed), redirect_stdout(io.StringIO()):
            adapter.recover_update(self.req)
            receipt = adapter.status(self.req, emit=False)
        self.assertEqual(receipt["state"], "stopped")
        self.assertIn(self.name, removed.containers)
        self.assertNotIn(previous, removed.containers)
        self.assertIn(self.network, removed.networks)
        self.assertEqual(
            removed.network_options[self.network].get("com.docker.network.bridge.name"),
            adapter.bridge_name(self.req),
        )
        self.assertIn(self.network, removed.containers[self.name]["NetworkSettings"]["Networks"])
        self.assertTrue(any(c[:2] == ("network", "create") for c in removed.calls))
        self.assertIn(("network", "connect", self.network, previous), removed.calls)

        # In-process rollback when `network create` fails preserves the `-previous` sentinel so later recovery succeeds.
        failing_net = FakeDocker(self.req, running=True, legacy_network=True, fail_network_create=True)
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_update(failing_net)
        self.assertIn(previous, failing_net.containers)
        self.assertNotIn(self.name, failing_net.containers)
        self.assertNotIn(self.network, failing_net.networks)
        failing_net.fail_network_create = False
        with mock.patch.object(adapter, "docker", failing_net), redirect_stdout(io.StringIO()):
            adapter.recover_update(self.req)
            receipt = adapter.status(self.req, emit=False)
        self.assertEqual(receipt["state"], "stopped")
        self.assertIn(self.name, failing_net.containers)
        self.assertNotIn(previous, failing_net.containers)
        self.assertEqual(
            failing_net.network_options[self.network].get("com.docker.network.bridge.name"),
            adapter.bridge_name(self.req),
        )
        self.assertIn(self.network, failing_net.containers[self.name]["NetworkSettings"]["Networks"])

        # Foreign network collision fails closed without renaming `-previous` back.
        foreign = FakeDocker(self.req, running=False, legacy_network=True)
        foreign.containers[previous] = foreign.containers.pop(self.name)
        foreign.containers[previous]["NetworkSettings"]["Networks"].pop(self.network)
        foreign.networks[self.network]["cloud.hivra.owner"] = "f" * 64
        with mock.patch.object(adapter, "docker", foreign), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            adapter.recover_update(self.req)
        self.assertIn(previous, foreign.containers)
        self.assertNotIn(self.name, foreign.containers)


class BoundedCpuOvercommitTests(unittest.TestCase):
    def test_admit_bounds_cpu_overcommit_while_keeping_ram_strict_one_to_one(self):
        # 10 vCPU / 128 GB host with 2 GB reserve -> 126 GB allocatable RAM.
        with mock.patch.object(adapter, "host_cpu_overcommit_ceiling", return_value=4.0):
            # Default 1.0x admits up to 10 vCPU and denies the 11th.
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 100000, 9.0, 18432)):
                adapter.admit("sb", 1.0, 2048, 2048)
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 100000, 10.0, 20480)), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.admit("sb", 1.0, 2048, 2048)

            # 3.0x admits 30th 1-vCPU sandbox (29 + 1 <= 30) and denies the 31st.
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 70000, 29.0, 59392)):
                adapter.admit("sb", 1.0, 2048, 2048, 3.0)
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 70000, 30.0, 61440)), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.admit("sb", 1.0, 2048, 2048, 3.0)

            # 4.0x admits 40th 1-vCPU sandbox (39 + 1 <= 40) and denies the 41st.
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 50000, 39.0, 79872)):
                adapter.admit("sb", 1.0, 2048, 2048, 4.0)
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 50000, 40.0, 81920)), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.admit("sb", 1.0, 2048, 2048, 4.0)

            # Single sandbox larger than host online cores is ALWAYS refused even at 4.0x.
            with mock.patch.object(adapter, "host_capacity", return_value=(4, 131072, 100000, 0.0, 0)), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.admit("sb", 6.0, 2048, 2048, 4.0)

            # Strict 1:1 RAM commitment ceiling still denies even with ample CPU overcommit headroom.
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 16384, 12000, 2.0, 13312)), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.admit("sb", 1.0, 2048, 2048, 4.0)

            # Strict live RAM headroom still denies even with ample CPU overcommit headroom.
            with mock.patch.object(adapter, "host_capacity", return_value=(10, 131072, 3072, 2.0, 4096)), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.admit("sb", 1.0, 2048, 2048, 4.0)

    def test_valid_input_checks_cpu_overcommit_bounds_and_scope(self):
        base = request("create") | {"cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048}
        for valid in (1, 1.0, 1.25, 2.5, 3, 4.0):
            parsed = adapter.valid_input(base | {"cpuOvercommitRatio": valid})
            self.assertEqual(parsed["cpuOvercommitRatio"], valid)
        for bad in (0, 0.75, 1.1, 4.25, 5, True, "3", float("nan"), float("inf")):
            with self.subTest(bad=bad), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.valid_input(base | {"cpuOvercommitRatio": bad})
        for op in ("status", "stop", "delete"):
            with self.subTest(op=op), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.valid_input(request(op) | {"cpuOvercommitRatio": 3})
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            adapter.valid_input(request("exec") | {"argv": ["id"], "cpuOvercommitRatio": 3})

    def test_create_and_resize_apply_proportional_cpu_shares_for_fair_scheduling(self):
        self.assertEqual(adapter.cpu_shares_for(0.5), 512)
        self.assertEqual(adapter.cpu_shares_for(1), 1024)
        self.assertEqual(adapter.cpu_shares_for(2), 2048)
        self.assertEqual(adapter.cpu_shares_for(4), 4096)

        req = request("create") | {"cpu": 2, "memoryMb": 2048, "hostMemoryReserveMb": 2048, "cpuOvercommitRatio": 3}
        with mock.patch.object(adapter, "host_resolver_source", return_value=None), \
                mock.patch.object(adapter, "docker") as docker:
            adapter.create_container(req, 2, 2048)
        argv = docker.call_args.args
        self.assertEqual(argv[argv.index("--cpus") + 1], "2")
        self.assertEqual(argv[argv.index("--cpu-shares") + 1], "2048")
        self.assertEqual(argv[argv.index("--memory") + 1], "2048m")
        self.assertEqual(argv[argv.index("--memory-swap") + 1], "2048m")

        # Resize updates both --cpus and --cpu-shares alongside strict --memory / --memory-swap.
        resize_req = request("resize") | {"cpu": 4, "memoryMb": 4096, "hostMemoryReserveMb": 2048, "cpuOvercommitRatio": 3}
        calls = []
        with mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "inspect_container", return_value={"State": {"Running": True}, "HostConfig": {}}), \
                mock.patch.object(adapter, "admit") as admit_mock, \
                mock.patch.object(adapter, "host_cpu_overcommit_ceiling", return_value=4.0), \
                mock.patch.object(adapter, "docker", side_effect=lambda *args, **_: calls.append(args)), \
                mock.patch.object(adapter, "status", return_value={"state": "running"}), \
                mock.patch.object(adapter.os, "geteuid", return_value=0), \
                mock.patch.object(adapter.os, "uname", return_value=mock.Mock(sysname="Linux", machine="x86_64")), \
                mock.patch.object(adapter.sys, "stdin", io.StringIO(json.dumps(resize_req))), \
                mock.patch.object(adapter.Path, "mkdir"), \
                mock.patch("builtins.open", mock.mock_open()), \
                mock.patch.object(adapter.fcntl, "flock"), \
                mock.patch.object(adapter, "dispatch_tier_guard", return_value=False), \
                mock.patch.object(adapter, "recover_update"):
            adapter.main()
        admit_mock.assert_called_once_with(adapter.names(resize_req)[0], 4.0, 4096, 2048, 3)
        self.assertEqual(calls, [("update", "--cpus", "4.0", "--cpu-shares", "4096", "--memory", "4096m", "--memory-swap", "4096m", adapter.names(resize_req)[0])])

    def test_host_cpu_overcommit_ceiling_enforces_root_0600_and_caps_requests(self):
        with tempfile.TemporaryDirectory() as directory:
            ceiling_file = Path(directory) / "cpu-overcommit-max"
            ceiling_file.write_text("2.5\n", encoding="ascii")
            ceiling_file.chmod(0o600)
            stat_ok = mock.Mock(st_mode=stat.S_IFREG | 0o600, st_uid=0)
            with mock.patch.object(adapter, "CPU_OVERCOMMIT_MAX_CONFIG", ceiling_file), \
                    mock.patch.object(adapter.os, "fstat", return_value=stat_ok):
                self.assertEqual(adapter.host_cpu_overcommit_ceiling(), 2.5)
                self.assertEqual(adapter.resolve_cpu_overcommit_ratio({"cpuOvercommitRatio": 2.5}), 2.5)
                with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    adapter.resolve_cpu_overcommit_ratio({"cpuOvercommitRatio": 3.0})

            # Group/world readable ceiling file fails closed.
            stat_loose = mock.Mock(st_mode=stat.S_IFREG | 0o644, st_uid=0)
            with mock.patch.object(adapter, "CPU_OVERCOMMIT_MAX_CONFIG", ceiling_file), \
                    mock.patch.object(adapter.os, "fstat", return_value=stat_loose), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.host_cpu_overcommit_ceiling()

            # Non-root ceiling file fails closed.
            stat_nonroot = mock.Mock(st_mode=stat.S_IFREG | 0o600, st_uid=1000)
            with mock.patch.object(adapter, "CPU_OVERCOMMIT_MAX_CONFIG", ceiling_file), \
                    mock.patch.object(adapter.os, "fstat", return_value=stat_nonroot), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.host_cpu_overcommit_ceiling()

            # Symlink fails closed (O_NOFOLLOW).
            link = Path(directory) / "link"
            link.symlink_to(ceiling_file)
            with mock.patch.object(adapter, "CPU_OVERCOMMIT_MAX_CONFIG", link), \
                    redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.host_cpu_overcommit_ceiling()

    def test_status_emits_cpu_overcommit_ratio_only_for_admission_operations(self):
        create_req = request("create") | {"cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048, "cpuOvercommitRatio": 3}
        status_req = request("status")
        item = {
            "State": {"Running": True},
            "HostConfig": {"Runtime": "runsc", "NanoCpus": 10**9, "Memory": 1024 * 1024 * 1024},
            "Config": {"Image": adapter.IMAGE},
        }
        with mock.patch.object(adapter, "require_helper_absent"), \
                mock.patch.object(adapter, "inspect_container", return_value=item), \
                mock.patch.object(adapter, "inspect_resource", return_value=True), \
                mock.patch.object(adapter, "host_cpu_overcommit_ceiling", return_value=4.0):
            create_receipt = adapter.status(create_req, emit=False)
            status_receipt = adapter.status(status_req, emit=False)
        self.assertEqual(create_receipt["cpuOvercommitRatio"], 3)
        self.assertNotIn("cpuOvercommitRatio", status_receipt)


class EncryptedLoopbackWorkspaceTests(unittest.TestCase):
    SAMPLE_DEK_BYTES = bytes(range(64))
    SAMPLE_DEK_B64 = base64.b64encode(SAMPLE_DEK_BYTES).decode("ascii")
    SAMPLE_LUKS_UUID = "33333333-3333-4333-8333-333333333333"

    def _encrypted_container_item(self, req, *, mode="luks2-loopback", direct_exec="disabled",
                                  running=True, mount_source=None):
        _, _, network = adapter.names(req)
        mount_src = mount_source if mount_source is not None else str(adapter.encrypted_paths(req["sandboxId"])[1])
        return {
            "State": {"Running": running},
            "Config": {
                "Image": adapter.IMAGE,
                "User": "65534:65534",
                "Labels": {
                    f"{adapter.LABEL}.adapter": adapter.VERSION,
                    f"{adapter.LABEL}.owner": req["ownerHash"],
                    f"{adapter.LABEL}.computer": req["computerId"],
                    f"{adapter.LABEL}.sandbox": req["sandboxId"],
                    f"{adapter.LABEL}.encryption-mode": mode,
                    f"{adapter.LABEL}.luks-uuid": self.SAMPLE_LUKS_UUID,
                    f"{adapter.LABEL}.direct-exec": direct_exec,
                },
            },
            "HostConfig": {
                "Runtime": "runsc",
                "Privileged": False,
                "ReadonlyRootfs": True,
                "NetworkMode": network,
                "Binds": [],
                "Devices": [],
                "DeviceCgroupRules": [],
                "CapAdd": [],
                "CapDrop": ["ALL"],
                "PortBindings": {},
                "PidMode": "",
                "UsernsMode": "",
                "IpcMode": "private",
                "UTSMode": "",
                "CgroupnsMode": "private",
                "NanoCpus": 10**9,
                "CpuShares": 1024,
                "Memory": 1024 * 1024 * 1024,
                "MemorySwap": 1024 * 1024 * 1024,
                "PidsLimit": 256,
                "SecurityOpt": ["no-new-privileges:true"],
                "Tmpfs": {"/tmp": "rw,noexec,nosuid,nodev,size=128m"},
                "Mounts": [{
                    "Type": "bind",
                    "Source": mount_src,
                    "Target": "/workspace",
                    "ReadOnly": False,
                    "BindOptions": {"NonRecursive": True, "Propagation": "rprivate"},
                }],
            },
            "Mounts": [{
                "Type": "bind",
                "Source": mount_src,
                "Destination": "/workspace",
                "RW": True,
                "Propagation": "rprivate",
            }],
            "NetworkSettings": {"Ports": {}},
        }

    def test_valid_input_enforces_encryption_schema_and_key_boundaries(self):
        ok_luks_create = request("create") | {
            "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
            "encryption": {"mode": "luks2-loopback", "workspaceSizeMb": 1024, "dekBase64": self.SAMPLE_DEK_B64},
        }
        self.assertEqual(adapter.valid_input(ok_luks_create)["encryption"]["mode"], "luks2-loopback")

        ok_ephemeral_create = request("create") | {
            "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
            "encryption": {"mode": "ephemeral-shred", "workspaceSizeMb": 512},
        }
        self.assertEqual(adapter.valid_input(ok_ephemeral_create)["encryption"]["mode"], "ephemeral-shred")

        ok_luks_start = request("start") | {
            "hostMemoryReserveMb": 2048,
            "encryption": {"mode": "luks2-loopback", "dekBase64": self.SAMPLE_DEK_B64},
        }
        self.assertEqual(adapter.valid_input(ok_luks_start)["encryption"]["mode"], "luks2-loopback")

        bad_cases = [
            # ephemeral-shred MUST refuse any externally supplied DEK.
            request("create") | {
                "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "ephemeral-shred", "workspaceSizeMb": 512, "dekBase64": self.SAMPLE_DEK_B64},
            },
            # luks2-loopback create requires DEK.
            request("create") | {
                "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "luks2-loopback", "workspaceSizeMb": 512},
            },
            # DEK must be exact 64 bytes (88 base64 chars with ==).
            request("create") | {
                "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "luks2-loopback", "workspaceSizeMb": 512, "dekBase64": base64.b64encode(b"short").decode()},
            },
            # DEK forbidden on stop/delete/status.
            request("stop") | {"encryption": {"mode": "luks2-loopback", "dekBase64": self.SAMPLE_DEK_B64}},
            request("delete") | {"encryption": {"mode": "luks2-loopback", "dekBase64": self.SAMPLE_DEK_B64}},
            # encryption forbidden on exec and incompatible with requireDiskAdmission.
            request("exec") | {"argv": ["/bin/true"], "encryption": {"mode": "luks2-loopback"}},
            request("create") | {
                "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048, "requireDiskAdmission": True,
                "encryption": {"mode": "luks2-loopback", "workspaceSizeMb": 512, "dekBase64": self.SAMPLE_DEK_B64},
            },
            # workspaceSizeMb out of bounds or passed on start.
            request("create") | {
                "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "ephemeral-shred", "workspaceSizeMb": 64},
            },
            request("start") | {
                "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "luks2-loopback", "workspaceSizeMb": 512, "dekBase64": self.SAMPLE_DEK_B64},
            },
        ]
        for bad in bad_cases:
            with self.subTest(bad=bad), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                adapter.valid_input(bad)

    def test_luks2_loopback_create_passes_dek_only_via_stdin_and_writes_secret_free_meta(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "encrypted-workspaces"
            sysfs_dm_crypt = Path(directory) / "dm_crypt"
            sysfs_dm_crypt.mkdir()
            req = request("create") | {
                "cpu": 1, "memoryMb": 1024, "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "luks2-loopback", "workspaceSizeMb": 256, "dekBase64": self.SAMPLE_DEK_B64},
            }
            run_calls = []
            stdin_calls = []

            def fake_run(argv, *, check=True, capture=True, timeout=120):
                run_calls.append(argv)
                if argv[0] == "/sbin/losetup" and "--find" in argv:
                    return subprocess.CompletedProcess(argv, 0, "/dev/loop7\n", "")
                if argv[:2] == ["/sbin/cryptsetup", "luksUUID"]:
                    return subprocess.CompletedProcess(argv, 0, f"{self.SAMPLE_LUKS_UUID}\n", "")
                return subprocess.CompletedProcess(argv, 0, "", "")

            def fake_stdin_run(argv, stdin_bytes, *, check=True, timeout=60):
                stdin_calls.append((argv, stdin_bytes))
                return subprocess.CompletedProcess(argv, 0, b"", b"")

            fake_statvfs = SimpleNamespace(f_bavail=4096 * 1024, f_frsize=4096)
            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "DM_CRYPT_SYSFS", sysfs_dm_crypt), \
                    mock.patch.object(adapter, "run", side_effect=fake_run), \
                    mock.patch.object(adapter, "run_with_stdin_bytes", side_effect=fake_stdin_run), \
                    mock.patch.object(adapter.os, "statvfs", return_value=fake_statvfs), \
                    mock.patch.object(adapter.os, "chown") as mock_chown:
                meta = adapter.encrypted_workspace_create(req)

            self.assertEqual(meta["mode"], "luks2-loopback")
            self.assertEqual(meta["luksUuid"], self.SAMPLE_LUKS_UUID)
            self.assertFalse(meta["allowDirectExec"])
            # DEK passed strictly via stdin to luksFormat and luksOpen, never in argv.
            self.assertEqual(len(stdin_calls), 2)
            self.assertEqual(stdin_calls[0][0][:4], ["/sbin/cryptsetup", "luksFormat", "--batch-mode", "--type"])
            self.assertEqual(stdin_calls[0][1], self.SAMPLE_DEK_BYTES)
            self.assertEqual(stdin_calls[1][0][:4], ["/sbin/cryptsetup", "luksOpen", "--key-file", "-"])
            self.assertEqual(stdin_calls[1][1], self.SAMPLE_DEK_BYTES)
            for argv in run_calls + [c[0] for c in stdin_calls]:
                for arg in argv:
                    self.assertNotIn(self.SAMPLE_DEK_B64, arg)
            # Loopback uses --direct-io=on and mount uses nodev,nosuid; mountpoint chowned to 65534:65534.
            self.assertTrue(any("--direct-io=on" in argv for argv in run_calls))
            self.assertTrue(any(argv[:3] == ["/bin/mount", "-o", "nodev,nosuid"] for argv in run_calls))
            mock_chown.assert_called_once_with(root / "mounts" / req["sandboxId"], 65534, 65534)
            # Metadata file is mode 0600 and contains zero key material.
            meta_path = root / "meta" / f"{req['sandboxId']}.json"
            self.assertEqual(stat.S_IMODE(meta_path.stat().st_mode), 0o600)
            meta_raw = meta_path.read_text(encoding="utf-8")
            self.assertNotIn(self.SAMPLE_DEK_B64, meta_raw)
            self.assertNotIn("dek", meta_raw.lower())

    def test_execute_refuses_direct_docker_exec_on_encrypted_sandbox_even_without_request_flag(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "encrypted-workspaces"
            req = request("exec") | {"argv": ["/bin/id"]}
            item = self._encrypted_container_item(req, mode="luks2-loopback", direct_exec="disabled")
            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "require_helper_absent"), \
                    mock.patch.object(adapter, "inspect_container", return_value=item), \
                    mock.patch.object(adapter, "docker") as mock_docker, \
                    redirect_stderr(io.StringIO()) as err:
                with self.assertRaises(SystemExit):
                    adapter.execute(req)
            self.assertIn("Direct host exec is disabled for encrypted sandboxes", err.getvalue())
            mock_docker.assert_not_called()

    def test_inspect_container_rejects_foreign_bind_mount_or_mode_mismatch_on_encrypted_sandbox(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "encrypted-workspaces"
            req = request("status")
            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root):
                good_item = self._encrypted_container_item(req)
                with mock.patch.object(adapter, "docker",
                                       return_value=subprocess.CompletedProcess(["docker"], 0, json.dumps([good_item]), "")):
                    inspected = adapter.inspect_container(adapter.names(req)[0], req)
                self.assertEqual(inspected["Config"]["Labels"][f"{adapter.LABEL}.luks-uuid"], self.SAMPLE_LUKS_UUID)

                foreign_mount_item = self._encrypted_container_item(req, mount_source="/etc")
                with mock.patch.object(adapter, "docker",
                                       return_value=subprocess.CompletedProcess(["docker"], 0, json.dumps([foreign_mount_item]), "")), \
                        redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    adapter.inspect_container(adapter.names(req)[0], req)

                mismatched_req = req | {"encryption": {"mode": "ephemeral-shred"}}
                with mock.patch.object(adapter, "docker",
                                       return_value=subprocess.CompletedProcess(["docker"], 0, json.dumps([good_item]), "")), \
                        redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    adapter.inspect_container(adapter.names(req)[0], mismatched_req)

    def test_shred_and_unlink_overwrites_luks_header_and_ephemeral_stop_forbids_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "encrypted-workspaces"
            (root / "images").mkdir(parents=True, mode=0o700)
            (root / "mounts").mkdir(parents=True, mode=0o700)
            (root / "meta").mkdir(parents=True, mode=0o700)
            req = request("stop")
            image_path, mount_path, meta_path, _ = (
                root / "images" / f"{req['sandboxId']}.luks2",
                root / "mounts" / req["sandboxId"],
                root / "meta" / f"{req['sandboxId']}.json",
                f"{adapter.ENCRYPTED_MAPPER_PREFIX}{req['sandboxId']}",
            )
            image_path.write_bytes(b"LUKS\xba\xbe" + b"S" * 4090)
            image_path.chmod(0o600)
            mount_path.mkdir(mode=0o700)
            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root):
                adapter.write_encrypted_meta(req["sandboxId"], {
                    "sandboxId": req["sandboxId"],
                    "computerId": req["computerId"],
                    "ownerHash": req["ownerHash"],
                    "mode": "ephemeral-shred",
                    "luksUuid": self.SAMPLE_LUKS_UUID,
                    "sizeMb": 256,
                    "allowDirectExec": False,
                    "shredded": False,
                })
                overwritten = []
                real_unlink = adapter.os.unlink

                def capture_before_unlink(path):
                    if Path(path) == image_path:
                        overwritten.append(Path(path).read_bytes())
                    return real_unlink(path)

                with mock.patch.object(adapter, "is_mountpoint", return_value=False), \
                        mock.patch.object(adapter, "attached_loop_devices", return_value=[]), \
                        mock.patch.object(adapter.os, "unlink", side_effect=capture_before_unlink):
                    adapter.encrypted_workspace_close(req, shred_image=True, remove_meta=False)

                self.assertFalse(image_path.exists())
                self.assertEqual(len(overwritten), 1)
                self.assertNotIn(b"LUKS\xba\xbe", overwritten[0])
                self.assertTrue(adapter.read_encrypted_meta(req["sandboxId"], required=True)["shredded"])

                start_req = request("start") | {"hostMemoryReserveMb": 2048}
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    adapter.encrypted_workspace_open(start_req)
                self.assertIn("Ephemeral encrypted sandboxes cannot be restarted after stop", err.getvalue())

    def test_luks2_open_refuses_uuid_mismatch_and_unwinds_loop_device(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "encrypted-workspaces"
            sysfs_dm_crypt = Path(directory) / "dm_crypt"
            sysfs_dm_crypt.mkdir()
            root.mkdir(mode=0o700)
            root.chmod(0o700)
            for child in ("images", "mounts", "meta"):
                (root / child).mkdir(mode=0o700)
                (root / child).chmod(0o700)
            req = request("start") | {
                "hostMemoryReserveMb": 2048,
                "encryption": {"mode": "luks2-loopback", "dekBase64": self.SAMPLE_DEK_B64},
            }
            image_path = root / "images" / f"{req['sandboxId']}.luks2"
            image_path.write_bytes(b"\x00" * 1024)
            image_path.chmod(0o600)
            run_calls = []

            def fake_run(argv, *, check=True, capture=True, timeout=120):
                run_calls.append(argv)
                if argv[0] == "/sbin/losetup" and "--find" in argv:
                    return subprocess.CompletedProcess(argv, 0, "/dev/loop9\n", "")
                if argv[:2] == ["/sbin/cryptsetup", "luksUUID"]:
                    return subprocess.CompletedProcess(argv, 0, "44444444-4444-4444-8444-444444444444\n", "")
                return subprocess.CompletedProcess(argv, 0, "", "")

            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "DM_CRYPT_SYSFS", sysfs_dm_crypt), \
                    mock.patch.object(adapter, "is_mountpoint", return_value=False), \
                    mock.patch.object(adapter, "attached_loop_devices", return_value=[]), \
                    mock.patch.object(adapter, "run", side_effect=fake_run):
                adapter.write_encrypted_meta(req["sandboxId"], {
                    "sandboxId": req["sandboxId"],
                    "computerId": req["computerId"],
                    "ownerHash": req["ownerHash"],
                    "mode": "luks2-loopback",
                    "luksUuid": self.SAMPLE_LUKS_UUID,
                    "sizeMb": 256,
                    "allowDirectExec": False,
                    "shredded": False,
                })
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    adapter.encrypted_workspace_open(req)
            self.assertIn("LUKS2 UUID mismatch", err.getvalue())
            self.assertIn(["/sbin/losetup", "-d", "/dev/loop9"], run_calls)

    def test_network_resource_inspection_accepts_encrypted_requests_and_tier_handoff_is_refused(self):
        # Network resources carry standard sandbox identity labels (not container-only LUKS labels),
        # so inspect_resource must succeed during encrypted create/start/status flows.
        req = request("start") | {
            "hostMemoryReserveMb": 2048,
            "encryption": {"mode": "luks2-loopback", "dekBase64": self.SAMPLE_DEK_B64},
        }
        net_labels = adapter.expected_labels(req)
        self.assertTrue(adapter.owned_labels(net_labels, req))
        self.assertFalse(adapter.owned_labels(net_labels, req, check_encryption=True))

        # Stale mount/mapper state on a stopped container must be closed and re-opened with caller DEK.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "encrypted-workspaces"
            sysfs_dm_crypt = Path(directory) / "dm_crypt"
            sysfs_dm_crypt.mkdir()
            root.mkdir(mode=0o700)
            for child in ("images", "mounts", "meta"):
                (root / child).mkdir(mode=0o700)
            image_path = root / "images" / f"{req['sandboxId']}.luks2"
            image_path.write_bytes(b"\x00" * 1024)
            image_path.chmod(0o600)
            (root / "mounts" / req["sandboxId"]).mkdir(mode=0o700)

            events = []
            mount_states = [True, False]

            def fake_close(_req, *, shred_image=False, remove_meta=False):
                events.append(("close", shred_image, remove_meta))

            def fake_run(argv, *, check=True, capture=True, timeout=120):
                events.append(("run", argv[0], argv[1]))
                if argv[0] == "/sbin/losetup" and "--find" in argv:
                    return subprocess.CompletedProcess(argv, 0, "/dev/loop5\n", "")
                if argv[:2] == ["/sbin/cryptsetup", "luksUUID"]:
                    return subprocess.CompletedProcess(argv, 0, f"{self.SAMPLE_LUKS_UUID}\n", "")
                return subprocess.CompletedProcess(argv, 0, "", "")

            def fake_stdin_run(argv, stdin_bytes, *, check=True, timeout=60):
                events.append(("luksOpen", len(stdin_bytes)))
                return subprocess.CompletedProcess(argv, 0, b"", b"")

            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "DM_CRYPT_SYSFS", sysfs_dm_crypt), \
                    mock.patch.object(adapter, "is_mountpoint", side_effect=lambda _p: mount_states.pop(0) if mount_states else False), \
                    mock.patch.object(adapter, "encrypted_workspace_close", side_effect=fake_close), \
                    mock.patch.object(adapter, "attached_loop_devices", return_value=[]), \
                    mock.patch.object(adapter, "run", side_effect=fake_run), \
                    mock.patch.object(adapter, "run_with_stdin_bytes", side_effect=fake_stdin_run):
                adapter.write_encrypted_meta(req["sandboxId"], {
                    "sandboxId": req["sandboxId"],
                    "computerId": req["computerId"],
                    "ownerHash": req["ownerHash"],
                    "mode": "luks2-loopback",
                    "luksUuid": self.SAMPLE_LUKS_UUID,
                    "sizeMb": 256,
                    "allowDirectExec": False,
                    "shredded": False,
                })
                meta = adapter.encrypted_workspace_open(req)
                self.assertEqual(meta["luksUuid"], self.SAMPLE_LUKS_UUID)
                self.assertIn(("close", False, False), events)
                self.assertIn(("luksOpen", 64), events)

                # Tier handoff must fail closed for encrypted sandboxes even if encryption is omitted.
                tier_req = request("tier-checkpoint")
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    adapter.dispatch_tier_guard(tier_req)
                self.assertIn("do not support tier handoff", err.getvalue())

    def test_encrypted_workspace_create_uses_pbkdf2_and_blocks_sparse_overcommit(self):
        req = request("create") | {
            "encryption": {
                "mode": "luks2-loopback",
                "workspaceSizeMb": 512,
                "dekBase64": self.SAMPLE_DEK_B64,
            },
        }
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "images").mkdir(mode=0o700)
            (root / "mounts").mkdir(mode=0o700)
            (root / "meta").mkdir(mode=0o700)
            sysfs_dm_crypt = root / "dm_crypt"
            sysfs_dm_crypt.mkdir()

            # Pre-existing sparse 4 GiB .luks2 image (0 allocated blocks) on a host with 2 GiB free
            # must prevent overcommitting another 512 MiB workspace.
            existing_sparse = root / "images" / "existing.luks2"
            with open(existing_sparse, "wb") as fh:
                adapter.os.ftruncate(fh.fileno(), 4 * 1024 * 1024 * 1024)
            fake_statvfs = SimpleNamespace(f_bavail=512 * 1024, f_frsize=4096)  # 2 GiB free
            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "DM_CRYPT_SYSFS", sysfs_dm_crypt), \
                    mock.patch.object(adapter.os, "statvfs", return_value=fake_statvfs):
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    adapter.encrypted_workspace_create(req)
                self.assertIn("Insufficient host storage", err.getvalue())

            # Remove sparse file; verify luksFormat uses --pbkdf pbkdf2 --pbkdf-force-iterations 1000
            # and posix_fallocate is called to preallocate bytes.
            existing_sparse.unlink()
            stdin_calls = []
            fallocate_calls = []

            def fake_fallocate(_fd, offset, length):
                fallocate_calls.append((offset, length))

            def fake_run(argv, *, check=True, capture=True, timeout=120):
                if argv[0] == "/sbin/losetup" and "--find" in argv:
                    return subprocess.CompletedProcess(argv, 0, "/dev/loop9\n", "")
                if argv[:2] == ["/sbin/cryptsetup", "luksUUID"]:
                    return subprocess.CompletedProcess(argv, 0, f"{self.SAMPLE_LUKS_UUID}\n", "")
                return subprocess.CompletedProcess(argv, 0, "", "")

            def fake_stdin_run(argv, stdin_bytes, *, check=True, timeout=60):
                stdin_calls.append(argv)
                return subprocess.CompletedProcess(argv, 0, b"", b"")

            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "DM_CRYPT_SYSFS", sysfs_dm_crypt), \
                    mock.patch.object(adapter.os, "statvfs", return_value=fake_statvfs), \
                    mock.patch.object(adapter.os, "posix_fallocate", side_effect=fake_fallocate), \
                    mock.patch.object(adapter.os, "chown"), \
                    mock.patch.object(adapter, "run", side_effect=fake_run), \
                    mock.patch.object(adapter, "run_with_stdin_bytes", side_effect=fake_stdin_run):
                adapter.encrypted_workspace_create(req)

            self.assertEqual(fallocate_calls, [(0, 512 * 1024 * 1024)])
            luks_format_argv = stdin_calls[0]
            self.assertIn("--pbkdf", luks_format_argv)
            self.assertEqual(luks_format_argv[luks_format_argv.index("--pbkdf") + 1], "pbkdf2")
            self.assertIn("--pbkdf-force-iterations", luks_format_argv)
            self.assertEqual(luks_format_argv[luks_format_argv.index("--pbkdf-force-iterations") + 1], "1000")

    def test_delete_refuses_shredding_orphaned_encrypted_workspace_with_mismatched_owner(self):
        req = request("delete")
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "images").mkdir(mode=0o700)
            (root / "mounts").mkdir(mode=0o700)
            (root / "meta").mkdir(mode=0o700)
            image_path = root / "images" / f"{req['sandboxId']}.luks2"
            image_path.write_bytes(b"victim-encrypted-disk")
            image_path.chmod(0o600)

            with mock.patch.object(adapter, "ENCRYPTED_WORKSPACE_ROOT", root), \
                    mock.patch.object(adapter, "inspect_container", return_value=None), \
                    mock.patch.object(adapter, "inspect_helper", return_value=None), \
                    mock.patch.object(adapter, "inspect_resource", return_value=False):
                # 1. Wrong ownerHash in metadata -> fail closed, image untouched
                adapter.write_encrypted_meta(req["sandboxId"], {
                    "sandboxId": req["sandboxId"],
                    "computerId": req["computerId"],
                    "ownerHash": "f" * 64,
                    "mode": "luks2-loopback",
                    "luksUuid": self.SAMPLE_LUKS_UUID,
                    "sizeMb": 256,
                    "allowDirectExec": False,
                    "shredded": False,
                })
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    adapter.delete(req, emit=False)
                self.assertIn("ownership mismatch", err.getvalue())
                self.assertTrue(image_path.exists())

                # 2. Missing metadata with no container -> fail closed, image untouched
                (root / "meta" / f"{req['sandboxId']}.json").unlink()
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    adapter.delete(req, emit=False)
                self.assertIn("without verified ownership metadata", err.getvalue())
                self.assertTrue(image_path.exists())


if __name__ == "__main__":
    unittest.main()
