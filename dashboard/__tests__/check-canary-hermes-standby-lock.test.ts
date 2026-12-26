/** @jest-environment node */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT_PATH = path.resolve(
  __dirname,
  "..",
  "scripts",
  "check-canary-hermes-standby-lock.py"
);

function runPythonHarness(code: string) {
  return spawnSync("python3", ["-B", "-c", code, SCRIPT_PATH], {
    encoding: "utf8",
  });
}

describe("check-canary-hermes-standby-lock.py Postgres readiness guard (#988)", () => {
  it("probes live TCP SELECT 1 instead of bare Unix-socket pg_isready", () => {
    const source = fs.readFileSync(SCRIPT_PATH, "utf8");
    expect(source).toContain('"-h", "127.0.0.1"');
    expect(source).toContain('"select 1;"');
    expect(source).not.toMatch(/docker\([^)]*"pg_isready"/);
  });

  it("retries transient init-restart exit-2 races and requires consecutive healthy TCP SELECT 1 probes", () => {
    const res = runPythonHarness(`
import importlib.util, sys
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("standby_lock", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Simulate postgres:16-alpine initdb -> transient healthy -> restart exit 2 -> stable final server
outcomes = iter([
    SimpleNamespace(returncode=2, stdout="", stderr="psql: error: connection refused"),
    SimpleNamespace(returncode=0, stdout="1\\n", stderr=""),
    SimpleNamespace(returncode=2, stdout="", stderr="FATAL: the database system is shutting down"),
    SimpleNamespace(returncode=0, stdout="1\\n", stderr=""),
    SimpleNamespace(returncode=0, stdout="1\\n", stderr=""),
])
calls = []
clock = [0.0]

def fake_probe():
    calls.append(len(calls) + 1)
    return next(outcomes)

def fake_sleep(dt):
    clock[0] += dt

mod.wait_for_postgres_ready(
    probe=fake_probe,
    sleep_fn=fake_sleep,
    monotonic_fn=lambda: clock[0],
    timeout_seconds=10.0,
    poll_interval=0.25,
    required_consecutive=2,
)
assert len(calls) == 5, f"expected 5 probe attempts, got {len(calls)}"
print("PASS_INIT_RESTART_RACE")
`);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("PASS_INIT_RESTART_RACE");
  });

  it("fails fast at deadline with last exit code and stderr on real startup errors", () => {
    const res = runPythonHarness(`
import importlib.util, sys
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("standby_lock", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

clock = [0.0]
def failing_probe():
    return SimpleNamespace(returncode=2, stdout="", stderr="FATAL: password authentication failed")

def fake_sleep(dt):
    clock[0] += dt

try:
    mod.wait_for_postgres_ready(
        probe=failing_probe,
        sleep_fn=fake_sleep,
        monotonic_fn=lambda: clock[0],
        timeout_seconds=1.0,
        poll_interval=0.25,
        required_consecutive=2,
    )
    raise AssertionError("expected RuntimeError")
except RuntimeError as exc:
    msg = str(exc)
    assert "last exit=2" in msg, msg
    assert "FATAL: password authentication failed" in msg, msg
    print("PASS_FAIL_FAST")
`);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("PASS_FAIL_FAST");
  });
});
