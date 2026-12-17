/** @jest-environment node */

import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// hivra-update-guest-runtime.sh updates a running computer in place. These
// tests execute the real helper with only the host/guest boundaries (qm, ssh,
// scp, GNU stat, coreutils timeout, fixed root paths) replaced, and hold its
// shared agent-run reporter step byte-identical to the start helper's.

const bundleRoot = path.join(process.cwd(), "provisioner");
const UPDATE_SOURCE = readFileSync(path.join(bundleRoot, "hivra-update-guest-runtime.sh"), "utf8");
// The guest half, sent to the guest on stdin.
const GUEST_SOURCE = readFileSync(path.join(bundleRoot, "hivra-guest-runtime-update.sh"), "utf8");
const START_SOURCE = readFileSync(path.join(bundleRoot, "hivra-start-on-host.sh"), "utf8");
const GUEST_STAGE_DIR = "/run/hivra-agent-trace-install.AbCd1234";
const CREDENTIAL = {
  endpoint: "https://canary.hivra.cloud/api/activity/ingest",
  resourceId: "00000000-0000-4000-8000-000a00000002",
  token: ["hvra_otlp_v1", "eyJ2IjoxLCJ1c2VySWQiOiJ1In0", "c2lnbmF0dXJlLW9ubHktZm9yLXRlc3Rz"].join("."), // synthetic, built at runtime
  expiresAt: "2026-09-29T12:00:00.000Z",
};
const CREDENTIAL_JSON = JSON.stringify(CREDENTIAL);
const RUNTIME_ASSETS = ["server.js", "llm-application.js", "guarded-files.cjs", "agent-zero-editor.cjs", "import-state.cjs", "chat-runs.cjs", "index.html", "app.js"];

function block(source: string, pattern: RegExp): string {
  const match = source.match(pattern);
  expect(match).not.toBeNull();
  return (match as RegExpMatchArray)[0];
}
const shellFunction = (source: string, name: string) => block(source, new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`, "m"));
const consumeBlock = (source: string) => block(source, /^ACTIVITY_TELEMETRY_FILE=[\s\S]*?\n^if \[ -n "\$ACTIVITY_TELEMETRY_FILE" \]; then[\s\S]*?\n^fi\n/m);
const installCallSite = (source: string) => block(source, /^if \[ -n "\$ACTIVITY_CREDENTIAL_JSON" \]; then\n[\s\S]*?\n^fi\n/m);

const FAKE_BIN: Record<string, string> = {
  qm: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DIR/qm.log"
case "$1" in
  status) echo "status: \${FAKE_QM_STATUS:-running}" ;;
  *) echo "unexpected qm $*" >&2; exit 97 ;;
esac
`,
  scp: `#!/usr/bin/env bash
printf '%s\\0' "$@" > "$FAKE_DIR/scp.argv"
cp "\${@: -2:1}" "$FAKE_DIR/archive.tar.gz"
exit "\${FAKE_SCP_EXIT:-0}"
`,
  ssh: `#!/usr/bin/env bash
count=$(( $(cat "$FAKE_DIR/ssh.count" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "$FAKE_DIR/ssh.count"
printf '%s\\0' "$@" > "$FAKE_DIR/ssh.$count.argv"
env > "$FAKE_DIR/ssh.$count.env"
cat > "$FAKE_DIR/ssh.$count.stdin"
command="\${@: -1}"
case "$command" in
  *HIVRA_RUNTIME_ARCHIVE*) kind=gateway ;;
  *"install --source-dir"*) kind=install ;;
  *"/bin/sh -c"*) kind=stage ;;
  *) kind=cleanup ;;
esac
echo "$kind" >> "$FAKE_DIR/ssh.kinds"
echo "ssh $kind" >> "$FAKE_DIR/events"
case "$kind" in
  gateway)
    printf '%b' "\${FAKE_GUEST_STDOUT-HIVRA_GUEST_RUNTIME_UPDATED\\\\n}"
    exit "\${FAKE_GUEST_EXIT:-0}" ;;
  install) exit "\${FAKE_INSTALL_EXIT:-0}" ;;
  stage) printf '%s\\n' "${GUEST_STAGE_DIR}"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  // Records the FD8 release relative to the guest calls.
  flock: `#!/usr/bin/env bash
echo "flock $*" >> "$FAKE_DIR/events"
`,
  // GNU stat for the credential reader: the staged file is root-owned 0600.
  stat: `#!/usr/bin/env bash
if [ "$1" = "-c" ] && [ "$2" = "%s" ]; then wc -c < "$3" | tr -d ' '; exit 0; fi
if [ "$1" = "-c" ] && [ "$2" = "%a:%U:%G" ]; then echo 600:root:root; exit 0; fi
echo "unexpected stat $*" >&2; exit 98
`,
  timeout: `#!/usr/bin/env bash
while [ "\${1#-}" != "$1" ]; do shift 2; done
shift
exec "$@"
`,
};

interface HelperRun {
  status: number | null;
  stdout: string;
  stderr: string;
  kinds: string[];
  qm: string[];
  credentialFileLeft: boolean;
  /** `tar -tvzf` of the archive the helper sent, or null if none was sent. */
  archiveListing: string | null;
  /** FD8 releases and guest calls, in order. */
  events: string[];
  sshCall: (index: number) => { argv: string[]; env: string; stdin: string };
}

function runHelper(options: {
  credential?: boolean;
  guestStdout?: string;
  guestExit?: number;
  installExit?: number;
  qmStatus?: string;
  /** Open FD8 and pass HIVRA_LIFECYCLE_LOCK_FD=8, as the dashboard route does. */
  lockFd?: boolean;
  /** Seconds from now until HIVRA_RUNTIME_UPDATE_DEADLINE, or a raw value. */
  deadline?: number | string;
} = {}): HelperRun {
  const work = mkdtempSync(path.join(tmpdir(), "hivra-update-in-place-"));
  try {
    const fakeDir = path.join(work, "fake");
    const binDir = path.join(work, "bin");
    const bundle = path.join(work, "provisioner");
    for (const directory of [fakeDir, binDir, path.join(bundle, "hivra-chat"), path.join(work, "tmp"), path.join(work, "run", "hivra-lifecycle")]) {
      mkdirSync(directory, { recursive: true });
    }
    for (const [name, body] of Object.entries(FAKE_BIN)) {
      writeFileSync(path.join(binDir, name), body);
      chmodSync(path.join(binDir, name), 0o755);
    }
    for (const asset of RUNTIME_ASSETS) copyFileSync(path.join(bundleRoot, "hivra-chat", asset), path.join(bundle, "hivra-chat", asset));
    for (const file of ["hivra-agent-shell", "bux-ttyd-base-path.conf", "bux-box-ttyd.service",
      "hivra-agent-cli-update.sh", "hivra-codex-config-pin.py", "hivra-tg-apply", "hivra-claude-app.py", "hivra-claude-app.service", "claude-desktop-pin.json",
      "hivra-agent-app-update.sh", "local-browser-keeper.py", "chrome-pin.json", "hivra-agent-trace.py", "hivra-agent-trace.service",
      "hivra-surface-watchdog.py", "hivra-surface-watchdog.service", "hivra-guest-runtime-update.sh"]) {
      copyFileSync(path.join(bundleRoot, file), path.join(bundle, file));
    }
    cpSync(path.join(bundleRoot, "deepseek-harness"), path.join(bundle, "deepseek-harness"), { recursive: true });
    // The real helper, with only its fixed root paths moved under the sandbox.
    const helper = path.join(bundle, "hivra-update-guest-runtime.sh");
    writeFileSync(helper, UPDATE_SOURCE
      .replaceAll("/tmp/hivra-runtime", path.join(work, "tmp", "hivra-runtime"))
      .replaceAll("/run/hivra-guest-ssh-identity", path.join(work, "run", "hivra-guest-ssh-identity"))
      .replaceAll("/run/hivra-lifecycle/", `${path.join(work, "run", "hivra-lifecycle")}/`));
    const identityHelper = path.join(work, "identity-helper");
    writeFileSync(identityHelper, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(identityHelper, 0o755);
    const vmKey = path.join(work, "vm-key");
    writeFileSync(vmKey, "fixture key\n");
    const credentialFile = path.join(work, "run", "hivra-lifecycle", "1090.activity.env");
    if (options.credential) {
      writeFileSync(credentialFile, `HIVRA_ACTIVITY_TELEMETRY_B64=${Buffer.from(CREDENTIAL_JSON).toString("base64")}\n`, { mode: 0o600 });
    }

    const lock = options.lockFd ? openSync(path.join(work, "allocation.lock"), "w") : null;
    const deadline = typeof options.deadline === "number"
      ? String(Math.floor(Date.now() / 1000) + options.deadline)
      : options.deadline;
    const result = spawnSync("bash", [helper, "1090", "10.250.21.90"], {
      encoding: "utf8",
      ...(lock === null ? {} : { stdio: ["pipe", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", lock] }),
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        FAKE_DIR: fakeDir,
        HIVRA_VM_SSH_KEY_PATH: vmKey,
        HIVRA_GUEST_SSH_IDENTITY_HELPER: identityHelper,
        ...(options.credential ? { HIVRA_ACTIVITY_TELEMETRY_FILE: credentialFile } : {}),
        ...(options.guestStdout !== undefined ? { FAKE_GUEST_STDOUT: options.guestStdout } : {}),
        FAKE_GUEST_EXIT: String(options.guestExit ?? 0),
        FAKE_INSTALL_EXIT: String(options.installExit ?? 0),
        FAKE_QM_STATUS: options.qmStatus ?? "running",
        ...(lock === null ? {} : { HIVRA_LIFECYCLE_LOCK_FD: "8" }),
        ...(deadline === undefined ? {} : { HIVRA_RUNTIME_UPDATE_DEADLINE: deadline }),
      },
      timeout: 30_000,
    });
    if (lock !== null) closeSync(lock);
    const read = (file: string) => (existsSync(path.join(fakeDir, file)) ? readFileSync(path.join(fakeDir, file), "utf8") : "");
    const calls = new Map<number, { argv: string[]; env: string; stdin: string }>();
    const count = Number(read("ssh.count") || 0);
    for (let index = 1; index <= count; index += 1) {
      calls.set(index, {
        argv: read(`ssh.${index}.argv`).split("\0").slice(0, -1),
        env: read(`ssh.${index}.env`),
        stdin: read(`ssh.${index}.stdin`),
      });
    }
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      kinds: read("ssh.kinds").trim().split("\n").filter(Boolean),
      qm: read("qm.log").trim().split("\n").filter(Boolean),
      credentialFileLeft: existsSync(credentialFile),
      archiveListing: existsSync(path.join(fakeDir, "archive.tar.gz"))
        ? spawnSync("tar", ["-tvzf", path.join(fakeDir, "archive.tar.gz")], { encoding: "utf8" }).stdout : null,
      events: read("events").trim().split("\n").filter(Boolean),
      sshCall: (index) => {
        const call = calls.get(index);
        expect(call).toBeDefined();
        return call as { argv: string[]; env: string; stdin: string };
      },
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

describe("hivra-update-guest-runtime.sh in-place update", () => {
  it("keeps valid syntax and shares the start helper's reporter step byte for byte", () => {
    const syntax = spawnSync("bash", ["-n", path.join(bundleRoot, "hivra-update-guest-runtime.sh")], { encoding: "utf8" });
    expect({ status: syntax.status, stderr: syntax.stderr }).toEqual({ status: 0, stderr: "" });
    expect(shellFunction(UPDATE_SOURCE, "read_activity_credential")).toBe(shellFunction(START_SOURCE, "read_activity_credential"));
    expect(consumeBlock(UPDATE_SOURCE)).toBe(consumeBlock(START_SOURCE));
    expect(shellFunction(UPDATE_SOURCE, "install_activity_collector")).toBe(shellFunction(START_SOURCE, "install_activity_collector"));
    expect(installCallSite(UPDATE_SOURCE)).toBe(installCallSite(START_SOURCE));
  });

  it("never powers the VM off or on and orders consume, commit, reporter and receipt", () => {
    expect(UPDATE_SOURCE).not.toMatch(/qm (shutdown|stop|start|reboot|reset)\b|systemctl (reboot|poweroff)|hivra-start-on-host/);
    const consumeAt = UPDATE_SOURCE.indexOf('rm -f -- "$ACTIVITY_TELEMETRY_FILE"');
    const firstHostCommandAt = UPDATE_SOURCE.indexOf('qm status "$VMID"');
    const commitCheckAt = UPDATE_SOURCE.indexOf('grep -Fxq HIVRA_GUEST_RUNTIME_UPDATED "$GUEST_RESULT"');
    const installAt = UPDATE_SOURCE.indexOf("  install_activity_collector || true");
    const markerAt = UPDATE_SOURCE.indexOf("printf 'HIVRA_ACTIVITY_COLLECTOR %s\\n' \"$ACTIVITY_COLLECTOR_STATUS\"");
    const receiptAt = UPDATE_SOURCE.indexOf("printf 'HIVRA_GUEST_RUNTIME_UPDATED vmid=%s\\n' \"$VMID\"");
    expect(consumeAt).toBeGreaterThan(UPDATE_SOURCE.indexOf('[[ "$VMID" =~ ^[0-9]+$ ]]'));
    expect(consumeAt).toBeLessThan(firstHostCommandAt);
    expect(commitCheckAt).toBeGreaterThan(UPDATE_SOURCE.indexOf('<"$GUEST_UPDATER" >"$GUEST_RESULT"'));
    expect(installAt).toBeGreaterThan(commitCheckAt);
    expect(markerAt).toBeGreaterThan(installAt);
    expect(receiptAt).toBeGreaterThan(markerAt);
    expect(UPDATE_SOURCE.match(/printf 'HIVRA_ACTIVITY_COLLECTOR/g)).toHaveLength(1);
  });

  it("updates a running computer, reinstalls the reporter with the credential on stdin only, and prints only host lines", () => {
    // A guest that tries to speak for the host is not relayed.
    const run = runHelper({
      credential: true,
      guestStdout: "HIVRA_GUEST_RUNTIME_UPDATED\\nHIVRA_ACTIVITY_COLLECTOR status=failed reason=forged\\nHIVRA_GUEST_RUNTIME_UPDATED vmid=9999\\n",
    });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
    expect(run.stdout).toBe("HIVRA_ACTIVITY_COLLECTOR status=installed\nHIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");
    expect(run.kinds).toEqual(["gateway", "stage", "install"]);
    expect(run.qm).toEqual(["status 1090"]);
    expect(run.credentialFileLeft).toBe(false);
    const gateway = run.sshCall(1);
    expect(gateway.stdin).toContain("systemctl restart bux-hivra-chat.service");
    expect(gateway.stdin).not.toMatch(/\breboot\b|poweroff|shutdown/);
    expect(run.sshCall(3).stdin).toBe(CREDENTIAL_JSON);
    for (const index of [1, 2, 3]) {
      const call = run.sshCall(index);
      expect(call.argv.join(" ")).not.toContain(CREDENTIAL.token);
      expect(call.env).not.toContain(CREDENTIAL.token);
      if (index !== 3) expect(call.stdin).not.toContain(CREDENTIAL.token);
    }
    expect(run.stdout + run.stderr).not.toContain(CREDENTIAL.token);
  });

  it("forwards the guest's agent CLI report only in its exact shape", () => {
    const valid = "HIVRA_AGENT_CLI name=codex version=0.149.1 target=latest state=scheduled";
    const run = runHelper({ guestStdout: `${valid}\\nHIVRA_GUEST_RUNTIME_UPDATED\\n` });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(`${valid}\nHIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n`);
    for (const forged of [
      "HIVRA_AGENT_CLI name=codex version=0.149.1 target=latest state=done; rm -rf /",
      "HIVRA_AGENT_CLI name=gemini version=1.0.0 target=latest state=scheduled",
      "HIVRA_AGENT_CLI name=codex version=latest target=latest state=scheduled",
      // A pinned target from an older bundle is no longer an update Hivra asks for.
      "HIVRA_AGENT_CLI name=codex version=0.149.1 target=0.156.1 state=scheduled",
      " HIVRA_AGENT_CLI name=codex version=0.149.1 target=latest state=scheduled",
    ]) {
      const other = runHelper({ guestStdout: `${forged}\\nHIVRA_GUEST_RUNTIME_UPDATED\\n` });
      expect(other.stdout).toBe("HIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");
    }
  });

  it("sends the reviewed guest half on stdin with what is left of the request deadline", () => {
    const syntax = spawnSync("bash", ["-n", path.join(bundleRoot, "hivra-guest-runtime-update.sh")], { encoding: "utf8" });
    expect({ status: syntax.status, stderr: syntax.stderr }).toEqual({ status: 0, stderr: "" });
    const run = runHelper({ deadline: 200 });
    expect(run.status).toBe(0);
    const gateway = run.sshCall(1);
    expect(gateway.stdin).toBe(GUEST_SOURCE);
    const seconds = Number(/HIVRA_RUNTIME_UPDATE_SECONDS='([0-9]+)'/.exec(gateway.argv.join(" "))?.[1]);
    expect(seconds).toBeGreaterThan(150);
    expect(seconds).toBeLessThanOrEqual(185);
  });

  it("gives a DeepSeek computer its own owned update and never the generic gateway swap", () => {
    // The regression: the guest half refused every DeepSeek computer, so it had no update at all.
    expect(GUEST_SOURCE).not.toContain("DeepSeek requires a complete owned runtime update");
    const native = GUEST_SOURCE.indexOf('= deepseek-harness ]; then');
    expect(native).toBeGreaterThan(0);
    expect(native).toBeLessThan(GUEST_SOURCE.indexOf('WORK="$(mktemp -d /opt/bux/.hivra-runtime-update.XXXXXX)"'));
    const branch = GUEST_SOURCE.slice(native, GUEST_SOURCE.indexOf("\nfi\n", native));
    expect(branch).toContain('"$NATIVE_WORK/source/deepseek-harness/update-guest.py" "$NATIVE_WORK/source" "$INSTALLED"');
    expect(branch).toMatch(/sha256sum "\$NATIVE_WORK\/runtime\.tar\.gz"[\s\S]*ARCHIVE_SHA256/);
    expect(branch.indexOf("grep -qE '^HIVRA_DEEPSEEK_UPDATE_V1 [{]'")).toBeLessThan(branch.indexOf("printf 'HIVRA_GUEST_RUNTIME_UPDATED\\n'"));
    expect(branch).toContain("exit 0");
    expect(branch).not.toMatch(/systemctl restart|\/opt\/bux\/hivra-chat/);
    // The archive carries the DeepSeek package directory and the gateway in bundle layout.
    expect(UPDATE_SOURCE).toContain('NATIVE_ASSETS=(deepseek-harness)');
    expect(UPDATE_SOURCE).toContain('"${TERMINAL_ASSETS[@]}" "${NATIVE_ASSETS[@]}"');
  });

  it("archives every file once, so nothing reaches the guest as a hard link", () => {
    // The regression: the gateway assets were archived a second time in their
    // bundle layout; tar stored that copy as a hard link, and the DeepSeek
    // updater (which accepts only single-link files) refused it on a real guest.
    const run = runHelper();
    expect(run.status).toBe(0);
    const listing = run.archiveListing ?? "";
    const entries = listing.trim().split("\n");
    expect(entries.length).toBeGreaterThan(10);
    expect(entries.filter(line => line.startsWith("h") || / link to /.test(line))).toEqual([]);
    expect(listing).toContain("deepseek-harness/update-guest.py");
    // Each gateway asset is archived once (GNU tar turns a second copy of the same file into a link).
    for (const asset of RUNTIME_ASSETS) {
      expect(entries.filter(line => line.endsWith(` ${asset}`) || line.endsWith(`/${asset}`))).toHaveLength(1);
    }
  });

  it("forwards the guest's agent app report only in its exact shape, each version in its app's own form", () => {
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    for (const valid of [
      `HIVRA_AGENT_APP name=agent-zero version=${digest("d")} target=latest state=scheduled`,
      "HIVRA_AGENT_APP name=agent-zero version=unknown target=latest state=scheduled",
      `HIVRA_AGENT_APP name=aeon version=${"8".repeat(40)} target=latest state=running`,
      "HIVRA_AGENT_APP name=openclaw version=2026.6.10 target=latest state=current",
      "HIVRA_AGENT_APP name=hermes version=0.23.1 target=latest state=scheduled",
      "HIVRA_AGENT_APP name=hermes version=unknown target=latest state=running",
      "HIVRA_AGENT_APP name=openbot version=1.0.2 target=latest state=scheduled",
      "HIVRA_AGENT_APP name=nuphos version=0.1.54 target=latest state=current",
    ]) {
      const run = runHelper({ guestStdout: `${valid}\\nHIVRA_GUEST_RUNTIME_UPDATED\\n` });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(`${valid}\nHIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n`);
    }
    for (const forged of [
      `HIVRA_AGENT_APP name=aeon version=${digest("d")} target=latest state=scheduled`,
      // Pinned targets from an older bundle are no longer updates Hivra asks for.
      `HIVRA_AGENT_APP name=agent-zero version=${digest("d")} target=${digest("b")} state=scheduled`,
      "HIVRA_AGENT_APP name=openclaw version=2026.6.10 target=2026.9.33 state=scheduled",
      `HIVRA_AGENT_APP name=agent-zero version=${digest("d")} target=latest state=scheduled; reboot`,
      `HIVRA_AGENT_APP name=hermes version=1.0.0 target=1.0.1 state=scheduled`,
      "HIVRA_AGENT_APP name=hermes version=0.23.1 target=latest state=scheduled; reboot",
      "HIVRA_AGENT_APP name=hermes version=latest target=latest state=current",
      `HIVRA_AGENT_APP name=openbot version=${digest("d")} target=latest state=scheduled`,
      "HIVRA_AGENT_APP name=nuphos version=0.1.54 target=0.1.55 state=scheduled",
    ]) {
      const other = runHelper({ guestStdout: `${forged}\\nHIVRA_GUEST_RUNTIME_UPDATED\\n` });
      expect(other.stdout).toBe("HIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");
    }
  });

  it("ships the agent app helper, and schedules the app swap only after the gateway commit", () => {
    const run = runHelper();
    const guest = run.sshCall(1).stdin;
    const commit = guest.indexOf("COMMITTED=1");
    expect(guest.indexOf("systemd-run --unit=hivra-agent-app-update")).toBeGreaterThan(commit);
    expect(guest.indexOf("agent_app_report || true")).toBeGreaterThan(guest.indexOf("agent_cli_report || true"));
    expect(guest.indexOf("agent_app_report || true")).toBeLessThan(guest.lastIndexOf("printf 'HIVRA_GUEST_RUNTIME_UPDATED\\n'"));
    expect(guest).toContain('bash -n "$WORK/hivra-agent-app-update.sh"');
  });

  it("ships the agent CLI helpers, and schedules the swap only after the gateway commit", () => {
    const run = runHelper();
    const guest = run.sshCall(1).stdin;
    const commit = guest.indexOf("COMMITTED=1");
    expect(commit).toBeGreaterThan(0);
    expect(guest.indexOf("systemd-run --unit=hivra-agent-cli-update")).toBeGreaterThan(commit);
    expect(guest.indexOf("agent_cli_report || true")).toBeGreaterThan(commit);
    expect(guest.indexOf("agent_cli_report || true")).toBeLessThan(guest.lastIndexOf("printf 'HIVRA_GUEST_RUNTIME_UPDATED\\n'"));
    // Every terminal unit must keep the vendor self-updater off, or the update rolls back.
    expect(guest).toContain("grep -Fxq DISABLE_AUTOUPDATER=1");
    expect(UPDATE_SOURCE).toMatch(/TERMINAL_ASSETS=\(hivra-agent-shell bux-ttyd-base-path\.conf bux-box-ttyd\.service\n\s+hivra-agent-cli-update\.sh hivra-codex-config-pin\.py hivra-tg-apply\n\s+hivra-claude-app\.py hivra-claude-app\.service claude-desktop-pin\.json\n\s+hivra-agent-app-update\.sh local-browser-keeper\.py chrome-pin\.json\n\s+hivra-surface-watchdog\.py hivra-surface-watchdog\.service\)/);
  });

  // The idle check decides whether a terminal restart could end someone's
  // shell. It runs the real function from the updater against a fake ss.
  describe("terminal idle check", () => {
    const fn = block(GUEST_SOURCE, /^terminal_idle\(\) \{[\s\S]*?\n\}\n/m);
    function idle(opts: { tcp?: string; unix?: string; ssFails?: "tcp" | "unix"; socket?: boolean }) {
      const dir = mkdtempSync(path.join(tmpdir(), "hivra-terminal-idle-"));
      try {
        const socket = path.join(dir, "ttyd.sock");
        if (opts.socket !== false) writeFileSync(socket, "");
        writeFileSync(path.join(dir, "ss"), `#!/bin/sh
case "$1" in
  -Htn) [ "${opts.ssFails ?? ""}" = tcp ] && exit 1; printf '%s' "${opts.tcp ?? ""}" ;;
  -Hx) [ "${opts.ssFails ?? ""}" = unix ] && exit 1; [ "$5" = "${socket}" ] || exit 3; printf '%s' "${opts.unix ?? ""}" ;;
  *) exit 2 ;;
esac
`);
        chmodSync(path.join(dir, "ss"), 0o755);
        return spawnSync("/bin/bash", ["-c", `${fn}terminal_idle 7681 ${socket} && echo IDLE || echo BUSY`], {
          encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, NODE_ENV: "test" },
        }).stdout.trim();
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    it("reads idle only when neither the loopback port nor the unix socket has a client", () => {
      expect(idle({})).toBe("IDLE");
      expect(idle({ socket: false })).toBe("IDLE");
    });
    it("counts a client on the owner-only socket (units from the socket release)", () => {
      expect(idle({ unix: "u_str ESTAB 0 0 /run/hivra-terminal/ttyd.sock 1234 * 5678\n" })).toBe("BUSY");
    });
    it("counts a client on the loopback port (units from before the socket release)", () => {
      expect(idle({ tcp: "ESTAB 0 0 127.0.0.1:7681 127.0.0.1:50000\n", socket: false })).toBe("BUSY");
    });
    it("counts a check that cannot run as busy", () => {
      expect(idle({ ssFails: "tcp" })).toBe("BUSY");
      expect(idle({ ssFails: "unix" })).toBe("BUSY");
    });
  });

  it("prints only the receipt for a computer without a staged credential", () => {
    const run = runHelper();
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("HIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");
    expect(run.kinds).toEqual(["gateway"]);
    expect(run.qm).toEqual(["status 1090"]);
  });

  it("keeps a committed update successful when the reporter install fails", () => {
    const run = runHelper({ credential: true, installExit: 1 });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("HIVRA_ACTIVITY_COLLECTOR status=failed reason=install_failed\nHIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");
    expect(run.kinds).toEqual(["gateway", "stage", "install", "cleanup"]);
  });

  it.each([
    ["the guest update fails and rolls back", { guestExit: 1 }, ""],
    ["the guest exits without its commit line", { guestStdout: "" }, "guest runtime update ended without its commit receipt"],
  ])("prints no receipt and installs no reporter when %s", (_case, options, message) => {
    const run = runHelper({ credential: true, ...options });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(message);
    expect(run.kinds).toEqual(["gateway"]);
    expect(run.credentialFileLeft).toBe(false);
  });

  it("releases the dashboard's FD8 host lock before any guest call, and takes no lock of its own", () => {
    const locked = runHelper({ credential: true, lockFd: true, deadline: 600 });
    expect(locked.status).toBe(0);
    expect(locked.events).toEqual(["flock -u 8", "ssh gateway", "ssh stage", "ssh install"]);
    expect(locked.stdout).toBe("HIVRA_ACTIVITY_COLLECTOR status=installed\nHIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");

    // Run by hand (no inherited lock): nothing to release.
    const unlocked = runHelper();
    expect(unlocked.status).toBe(0);
    expect(unlocked.events).toEqual(["ssh gateway"]);
  });

  it("leaves the reporter to the next start when its bounded worst case no longer fits the request deadline", () => {
    const run = runHelper({ credential: true, lockFd: true, deadline: 120 });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
    // The committed update still gets its receipt, promptly.
    expect(run.stdout).toBe("HIVRA_ACTIVITY_COLLECTOR status=failed reason=not_attempted\nHIVRA_GUEST_RUNTIME_UPDATED vmid=1090\n");
    expect(run.kinds).toEqual(["gateway"]);
    expect(run.credentialFileLeft).toBe(false);
    expect(run.stdout + run.stderr).not.toContain(CREDENTIAL.token);
  });

  it("refuses a malformed deadline before any host or guest call and still consumes the credential", () => {
    const run = runHelper({ credential: true, deadline: "soon" });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("invalid runtime update deadline");
    expect(run.qm).toEqual([]);
    expect(run.kinds).toEqual([]);
    expect(run.credentialFileLeft).toBe(false);
  });

  it("refuses a computer that is not running before any guest call and still consumes the credential", () => {
    const run = runHelper({ credential: true, qmStatus: "stopped" });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("must be running before its runtime can be updated");
    expect(run.kinds).toEqual([]);
    expect(run.credentialFileLeft).toBe(false);
  });

  it("preserves root ownership of gateway assets, trusts only root-owned unit kind for privileged branches, and avoids predictable watchdog staging dirs", () => {
    expect(GUEST_SOURCE).not.toContain("install -o bux -g bux -m 0644");
    expect(GUEST_SOURCE).toContain('install -T -o root -g root -m 0644 "$WORK/$asset" "$DEST/$asset.next"');
    expect(GUEST_SOURCE).toContain('install -T -o root -g root -m 0644 "$BACKUP/$asset" "$DEST/$asset"');
    expect(GUEST_SOURCE).toContain('chown root:root "$DEST"');
    expect(GUEST_SOURCE).toContain('TRUSTED_KIND="$(awk');
    expect(GUEST_SOURCE).toContain('if [ "$TRUSTED_KIND" = linux-desktop ]; then');
    expect(GUEST_SOURCE).not.toContain(".watchdog-key-stage");
    expect(GUEST_SOURCE).toContain("O_CREAT | os.O_EXCL | os.O_NOFOLLOW");
    expect(GUEST_SOURCE.indexOf('[ ! -L "$TOKEN" ]')).toBeLessThan(GUEST_SOURCE.indexOf('TOKEN_HASH_BEFORE='));
  });
});
