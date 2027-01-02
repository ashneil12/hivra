import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_REPO_URL,
  RELEASE_HEADER,
  signReleaseManifest,
  verifyReleaseManifest,
} from "./sign-cli-release.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INSTALL_SH_PATH = path.join(REPO_ROOT, "scripts", "install.sh");
const RAW_INSTALL_SH = fs.readFileSync(INSTALL_SH_PATH, "utf8");

function resolveCommand(cmd) {
  const res = spawnSync("sh", ["-c", 'command -v "$1"', "sh", cmd], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : null;
}

function availablePosixShells() {
  const shells = [{ name: "sh", bin: "sh", prefixArgs: [] }];
  if (resolveCommand("dash")) shells.push({ name: "dash", bin: "dash", prefixArgs: [] });
  if (resolveCommand("busybox")) shells.push({ name: "busybox-ash", bin: "busybox", prefixArgs: ["ash"] });
  if (resolveCommand("bash")) shells.push({ name: "bash-posix", bin: "bash", prefixArgs: ["--posix"] });
  return shells;
}

function generateEcKeypair(dir, name) {
  const priv = path.join(dir, `${name}.key`);
  const pub = path.join(dir, `${name}.pub`);
  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", priv], {
    stdio: "ignore",
  });
  execFileSync("openssl", ["pkey", "-in", priv, "-pubout", "-out", pub], {
    stdio: "ignore",
  });
  return { priv, pub, pubPem: fs.readFileSync(pub, "utf8").trim() };
}

function generateLocalTlsCert(dir) {
  const key = path.join(dir, "server.key");
  const cert = path.join(dir, "server.crt");
  const cfg = path.join(dir, "openssl.cnf");
  fs.writeFileSync(
    cfg,
    [
      "[req]",
      "distinguished_name = dn",
      "x509_extensions = v3_req",
      "prompt = no",
      "[dn]",
      "CN = 127.0.0.1",
      "[v3_req]",
      "subjectAltName = IP:127.0.0.1",
      "basicConstraints = CA:TRUE",
    ].join("\n") + "\n",
    "utf8",
  );
  // Two-step ecparam + req -key works cleanly on both OpenSSL 3.x and macOS LibreSSL 3.x
  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key], {
    stdio: "ignore",
  });
  execFileSync(
    "openssl",
    ["req", "-x509", "-key", key, "-out", cert, "-days", "1", "-config", cfg],
    { stdio: "ignore" },
  );
  return { key, cert };
}

function buildCliTarball(dir, version, opts = {}) {
  const work = path.join(dir, `tar-work-${version}-${Math.random().toString(16).slice(2, 8)}`);
  const pkgDir = path.join(work, "package");
  fs.mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@hivra/cli", version, type: "module" }, null, 2) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(pkgDir, "bin", "hivra.mjs"),
    `#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("hivra v${version}"); process.exit(0); }\nconsole.log("hivra ok ${version}");\n`,
    { encoding: "utf8", mode: 0o755 },
  );

  if (opts.includeSymlink) {
    fs.symlinkSync("/etc/passwd", path.join(pkgDir, "evil-link"));
  }
  if (opts.includeHardlink) {
    fs.linkSync(path.join(pkgDir, "package.json"), path.join(pkgDir, "hardlink-copy.json"));
  }

  const tgzPath = path.join(dir, `hivra-cli-${version}-${Math.random().toString(16).slice(2, 8)}.tgz`);
  if (opts.outsidePackageEntry) {
    fs.writeFileSync(path.join(work, "escape.txt"), "nope\n", "utf8");
    execFileSync("tar", ["-czf", tgzPath, "-C", work, "package", "escape.txt"]);
  } else {
    execFileSync("tar", ["-czf", tgzPath, "-C", work, "package"]);
  }
  const buf = fs.readFileSync(tgzPath);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  return { tgzPath, buf, sha256 };
}

function patchInstallScript({ keys, minVersion = "0.1.0" }) {
  const keyBlock = keys
    .map(({ kid, pubPem }) => `# kid:${kid}\n${pubPem}`)
    .join("\n");
  let script = RAW_INSTALL_SH.replace(
    /HIVRA_RELEASE_MIN_VERSION="[^"]+"/,
    `HIVRA_RELEASE_MIN_VERSION="${minVersion}"`,
  );
  script = script.replace(
    /cat <<'EOF_HIVRA_RELEASE_KEYS'[\s\S]*?EOF_HIVRA_RELEASE_KEYS/,
    `cat <<'EOF_HIVRA_RELEASE_KEYS'\n${keyBlock}\nEOF_HIVRA_RELEASE_KEYS`,
  );
  assert.notEqual(script, RAW_INSTALL_SH, "Failed to inject test release_keys into install.sh copy");
  return script;
}

function buildCurlShim(shimDir, { port, caCertPath, curlLogPath }) {
  const realCurl = resolveCommand("curl");
  assert.ok(realCurl, "curl must be installed");
  const shimPath = path.join(shimDir, "curl");
  const script = `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "${curlLogPath}"
case " $* " in
  *" --proto =https "*|*" --proto '=https' "*) ;;
  *) echo "curl-shim: missing --proto =https" >&2; exit 91 ;;
esac
case " $* " in
  *" --proto-redir =https "*|*" --proto-redir '=https' "*) ;;
  *) echo "curl-shim: missing --proto-redir =https" >&2; exit 92 ;;
esac
case " $* " in
  *" --tlsv1.2 "*) ;;
  *) echo "curl-shim: missing --tlsv1.2" >&2; exit 93 ;;
esac
case " $* " in
  *" --max-redirs "*) ;;
  *) echo "curl-shim: missing --max-redirs" >&2; exit 94 ;;
esac
case " $* " in
  *" --max-filesize "*) ;;
  *) echo "curl-shim: missing --max-filesize" >&2; exit 95 ;;
esac

i=0
for arg in "$@"; do
  case "$arg" in
    ${DEFAULT_REPO_URL}/releases/download/*)
      rel="\${arg#${DEFAULT_REPO_URL}}"
      set -- "$@" "https://127.0.0.1:${port}\${rel}"
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
  i=$((i + 1))
done
shift "$i"
exec "${realCurl}" --cacert "${caCertPath}" "$@"
`;
  fs.writeFileSync(shimPath, script, { encoding: "utf8", mode: 0o755 });
  return shimPath;
}

function makeFakeHome(root, label) {
  const home = path.join(root, `home-${label}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, ".bashrc"), "# original bashrc\n", "utf8");
  fs.writeFileSync(path.join(home, ".zshrc"), "# original zshrc\n", "utf8");
  fs.writeFileSync(path.join(home, ".profile"), "# original profile\n", "utf8");
  return home;
}

function runInstaller({ shell, scriptText, args = [], home, shimDir, extraEnv = {}, stdinText = null, rawHome = null }) {
  const env = {
    ...process.env,
    HOME: rawHome ?? home,
    PATH: `${shimDir}:${process.env.PATH}`,
    ...extraEnv,
  };
  delete env.SUDO_USER;
  if ("SUDO_USER" in extraEnv) env.SUDO_USER = extraEnv.SUDO_USER;

  return new Promise((resolve, reject) => {
    let tmpScript = null;
    let spawnArgs;
    if (stdinText !== null) {
      spawnArgs = [...shell.prefixArgs, "-s", "--", ...args];
    } else {
      tmpScript = path.join(home, ".run-install.sh");
      fs.writeFileSync(tmpScript, scriptText, { encoding: "utf8", mode: 0o700 });
      spawnArgs = [...shell.prefixArgs, tmpScript, ...args];
    }

    const child = spawn(shell.bin, spawnArgs, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Installer timed out under ${shell.name}\nstdout=${stdout}\nstderr=${stderr}`));
    }, 20_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      if (tmpScript) fs.rmSync(tmpScript, { force: true });
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (tmpScript) fs.rmSync(tmpScript, { force: true });
      resolve({ status: code, stdout, stderr });
    });

    if (stdinText !== null) {
      child.stdin.end(`${scriptText}\n${stdinText}`);
    } else {
      child.stdin.end();
    }
  });
}

test("scripts/install.sh adheres to strict POSIX sh hygiene and static guards", () => {
  assert.ok(RAW_INSTALL_SH.startsWith("#!/bin/sh\n"), "Must use #!/bin/sh");
  assert.ok(RAW_INSTALL_SH.includes("set -eu\n"), "Must enable set -eu");
  assert.ok(RAW_INSTALL_SH.trimEnd().endsWith('main "$@"'), 'Final line must be main "$@"');
  assert.doesNotMatch(RAW_INSTALL_SH, /^\s*local\s+/m, "Must not use non-POSIX local keyword");
  assert.doesNotMatch(RAW_INSTALL_SH, /--strip-components/, "Must not depend on non-POSIX --strip-components");
  assert.doesNotMatch(RAW_INSTALL_SH, /api\.github\.com/, "Must never call rate-limited api.github.com");
  assert.doesNotMatch(RAW_INSTALL_SH, /[\u2013\u2014]/, "Must not contain em/en dashes");
  const nonCommentLines = RAW_INSTALL_SH.split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  assert.doesNotMatch(nonCommentLines, /\beval\b/, "Must never use eval");
  assert.doesNotMatch(nonCommentLines, /chmod\s+0[0-7]{3}\s+--/, "BSD chmod rejects -- after mode");
  assert.doesNotMatch(nonCommentLines, /sed\s+-n\s+'2p'\s+--/, "BSD sed rejects -- after script operand");
  assert.doesNotMatch(nonCommentLines, /openssl\s+dgst\s+-sha256\s+--/, "LibreSSL rejects -- in openssl dgst");
  assert.doesNotMatch(RAW_INSTALL_SH, /\bApache[- ]2\.0\b|\bMIT\b|\bGPL\b|\bpublic domain\b/i, "No license names in installer copy");
  assert.doesNotMatch(RAW_INSTALL_SH, /gVisor|runsc|canary\.hermesos\.cloud/i, "No internal host/engine terms");

  for (const shell of availablePosixShells()) {
    const res = spawnSync(shell.bin, [...shell.prefixArgs, "-n", INSTALL_SH_PATH], { encoding: "utf8" });
    assert.equal(res.status, 0, `${shell.name} -n syntax check failed: ${res.stderr}`);
  }
});

test("sign-cli-release.mjs round-trips atomic ECDSA P-256 release.signed and rejects tampering", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sign-test-"));
  try {
    const kp1 = generateEcKeypair(tmp, "kid-1");
    const kp2 = generateEcKeypair(tmp, "kid-2");
    const { tgzPath, sha256 } = buildCliTarball(tmp, "0.2.0");

    const manifest = signReleaseManifest({
      version: "0.2.0",
      cliSha256: sha256,
      kid: "kid-1",
      privateKeyPath: kp1.priv,
      publicKeyPath: kp1.pub,
      publishedAt: "2027-01-02T05:00:00Z",
    });

    const fields = verifyReleaseManifest(manifest, kp1.pub, { tarballPath: tgzPath });
    assert.equal(fields.version, "0.2.0");
    assert.equal(fields.kid, "kid-1");
    assert.equal(fields.cli_sha256, sha256);

    assert.throws(() => verifyReleaseManifest(manifest, kp2.pub));
    assert.throws(() => verifyReleaseManifest(manifest.replace("hivra release v1", "hivra release v2"), kp1.pub));
    assert.throws(() => verifyReleaseManifest(manifest.replace("0.2.0", "0.2.1"), kp1.pub));
    assert.throws(() => verifyReleaseManifest(manifest.replace(/\n/g, "\r\n"), kp1.pub));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("adversarial multi-shell HTTPS mock harness verifies install.sh end-to-end", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-install-harness-"));
  const routes = new Map();
  let server;

  t.after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const tlsCert = generateLocalTlsCert(tmp);
  const kp1 = generateEcKeypair(tmp, "kid-2027-01");
  const kp2 = generateEcKeypair(tmp, "kid-2027-02");

  server = https.createServer(
    {
      key: fs.readFileSync(tlsCert.key),
      cert: fs.readFileSync(tlsCert.cert),
      minVersion: "TLSv1.2",
    },
    (req, res) => {
      const entry = routes.get(req.url);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(entry.status ?? 200, { "Content-Type": entry.contentType ?? "application/octet-stream" });
      res.end(entry.body);
    },
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const shimDir = path.join(tmp, "shims");
  fs.mkdirSync(shimDir, { recursive: true });
  const curlLogPath = path.join(tmp, "curl.log");
  buildCurlShim(shimDir, { port, caCertPath: tlsCert.cert, curlLogPath });

  const tar010 = buildCliTarball(tmp, "0.10.0");
  const manifest010 = signReleaseManifest({
    version: "0.10.0",
    cliSha256: tar010.sha256,
    kid: "kid-2027-01",
    privateKeyPath: kp1.priv,
    publicKeyPath: kp1.pub,
    publishedAt: "2027-01-02T05:00:00Z",
  });
  routes.set("/releases/download/cli-latest/release.signed", { body: manifest010, contentType: "text/plain" });
  routes.set("/releases/download/hivra-cli-v0.10.0/release.signed", { body: manifest010, contentType: "text/plain" });
  routes.set("/releases/download/hivra-cli-v0.10.0/hivra-cli-0.10.0.tgz", { body: tar010.buf });

  const installWithKp1 = patchInstallScript({
    keys: [{ kid: "kid-2027-01", pubPem: kp1.pubPem }],
    minVersion: "0.10.0",
  });

  // 1. Valid install + PATH hint + zero dotfile edits + --uninstall preserving ~/.hivra/self-host across EVERY POSIX shell (with POSIXLY_CORRECT=1!)
  for (const shell of availablePosixShells()) {
    await t.test(`valid install, POSIXLY_CORRECT=1, FD 0 intact, PATH hint, and safe --uninstall under ${shell.name}`, async () => {
      const home = makeFakeHome(tmp, `ok-${shell.name}`);
      fs.mkdirSync(path.join(home, ".hivra", "self-host"), { recursive: true });
      fs.writeFileSync(path.join(home, ".hivra", "self-host", "config.json"), '{"keep":true}\n', "utf8");

      const res = await runInstaller({
        shell,
        scriptText: installWithKp1,
        args: ["--no-init"],
        home,
        rawHome: `${home}/`,
        shimDir,
        extraEnv: { POSIXLY_CORRECT: "1" },
        stdinText: 'printf "FD0_INTACT\\n"\n',
      });
      assert.equal(res.status, 0, `${shell.name} failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.match(res.stdout, /Installed Hivra CLI v0\.10\.0 \(verified key kid-2027-01/);
      assert.match(res.stdout, /FD0_INTACT/, "installer must not consume trailing FD 0 bytes");
      assert.match(res.stdout, /export PATH="\$HOME\/\.local\/bin:\$PATH"/);

      const binPath = path.join(home, ".local", "bin", "hivra");
      assert.equal(fs.lstatSync(binPath).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(binPath), path.join(home, ".hivra", "cli", "bin", "hivra.mjs"));
      const verOut = execFileSync(binPath, ["--version"], { encoding: "utf8" }).trim();
      assert.equal(verOut, "hivra v0.10.0");

      // Zero dotfile edits
      assert.equal(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), "# original bashrc\n");
      assert.equal(fs.readFileSync(path.join(home, ".zshrc"), "utf8"), "# original zshrc\n");
      assert.equal(fs.readFileSync(path.join(home, ".profile"), "utf8"), "# original profile\n");

      // --uninstall removes only cli + symlink, keeps self-host state
      const uninst = await runInstaller({
        shell,
        scriptText: installWithKp1,
        args: ["--uninstall"],
        home,
        shimDir,
        extraEnv: { POSIXLY_CORRECT: "1" },
      });
      assert.equal(uninst.status, 0, uninst.stderr);
      assert.equal(fs.existsSync(binPath), false);
      assert.equal(fs.existsSync(path.join(home, ".hivra", "cli")), false);
      assert.equal(
        fs.readFileSync(path.join(home, ".hivra", "self-host", "config.json"), "utf8"),
        '{"keep":true}\n',
      );
    });
  }

  const sh = availablePosixShells()[0];

  // 2. mawk / busybox awk + openssl dgst SHA-256 fallback + HOME with spaces
  await t.test("works with mawk/busybox awk, openssl dgst SHA-256 fallback, and spaces in HOME", async () => {
    const mawkBin = resolveCommand("mawk");
    const busyboxBin = resolveCommand("busybox");
    const awkVariants = [];
    if (mawkBin) awkVariants.push({ name: "mawk", cmd: `exec "${mawkBin}" "$@"` });
    if (busyboxBin) awkVariants.push({ name: "busybox-awk", cmd: `exec "${busyboxBin}" awk "$@"` });

    const spacedHome = path.join(tmp, "home with spaces");
    fs.mkdirSync(spacedHome, { recursive: true, mode: 0o700 });

    // Force openssl dgst fallback by putting failing shims? Better: construct a minimal PATH without sha256sum/shasum
    const fallbackBinDir = path.join(tmp, "openssl-fallback-bin");
    fs.mkdirSync(fallbackBinDir, { recursive: true });
    for (const tool of [
      "sh", "gzip", "openssl", "tar", "sed", "head", "tail", "tr", "wc", "mktemp",
      "mkdir", "rmdir", "mv", "rm", "ln", "chmod", "find", "readlink",
      "basename", "cat", "id", "uname", "node",
    ]) {
      const resolved = resolveCommand(tool);
      if (resolved) {
        const dest = path.join(fallbackBinDir, tool);
        if (!fs.existsSync(dest)) fs.symlinkSync(resolved, dest);
      }
    }
    fs.symlinkSync(path.join(shimDir, "curl"), path.join(fallbackBinDir, "curl"));

    for (const variant of awkVariants.length ? awkVariants : [{ name: "default-awk", cmd: `exec "${resolveCommand("awk")}" "$@"` }]) {
      const awkShim = path.join(fallbackBinDir, "awk");
      fs.rmSync(awkShim, { force: true });
      fs.writeFileSync(awkShim, `#!/bin/sh\n${variant.cmd}\n`, { mode: 0o755 });

      const res = await runInstaller({
        shell: sh,
        scriptText: installWithKp1,
        args: ["--version=0.10.0"],
        home: spacedHome,
        shimDir: fallbackBinDir,
        extraEnv: { PATH: fallbackBinDir, POSIXLY_CORRECT: "1" },
      });
      assert.equal(res.status, 0, `${variant.name} + openssl fallback failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.match(res.stdout, /Installed Hivra CLI v0\.10\.0/);
    }
  });

  // 3. Dual-key rotation (kid-1 + kid-2 in release_keys(), signed with kid-2) + kid-mismatch rejection
  await t.test("dual-key rotation passes with kid-2 and rejects kid confusion", async () => {
    const tar011 = buildCliTarball(tmp, "0.11.0");
    const manifest011 = signReleaseManifest({
      version: "0.11.0",
      cliSha256: tar011.sha256,
      kid: "kid-2027-02",
      privateKeyPath: kp2.priv,
      publicKeyPath: kp2.pub,
      publishedAt: "2027-01-02T05:05:00Z",
    });
    routes.set("/releases/download/hivra-cli-v0.11.0/release.signed", { body: manifest011, contentType: "text/plain" });
    routes.set("/releases/download/hivra-cli-v0.11.0/hivra-cli-0.11.0.tgz", { body: tar011.buf });

    const dualKeyInstall = patchInstallScript({
      keys: [
        { kid: "kid-2027-01", pubPem: kp1.pubPem },
        { kid: "kid-2027-02", pubPem: kp2.pubPem },
      ],
      minVersion: "0.10.0",
    });

    const home = makeFakeHome(tmp, "dual-key");
    const ok = await runInstaller({
      shell: sh,
      scriptText: dualKeyInstall,
      args: ["--version", "0.11.0"],
      home,
      shimDir,
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /verified key kid-2027-02/);

    const confusedManifest = signReleaseManifest({
      version: "0.11.0",
      cliSha256: tar011.sha256,
      kid: "kid-2027-01",
      privateKeyPath: kp2.priv,
      publicKeyPath: kp2.pub,
      publishedAt: "2027-01-02T05:05:00Z",
    });
    routes.set("/releases/download/hivra-cli-v0.11.0/release.signed", { body: confusedManifest, contentType: "text/plain" });
    const home2 = makeFakeHome(tmp, "kid-mismatch");
    const fail = await runInstaller({
      shell: sh,
      scriptText: dualKeyInstall,
      args: ["--version", "0.11.0"],
      home: home2,
      shimDir,
    });
    assert.notEqual(fail.status, 0);
    assert.match(fail.stderr, /does not match verifying key/);
    assert.match(fail.stderr, /Nothing was changed/);
    assert.equal(fs.existsSync(path.join(home2, ".hivra")), false, "failed install must not leave empty ~/.hivra");
  });

  // 4. Truncated script mid-download executes zero commands
  await t.test("truncated script mid-download has zero side effects", async () => {
    const home = makeFakeHome(tmp, "truncated");
    const cutIdx = installWithKp1.lastIndexOf('main "$@"');
    const truncated = installWithKp1.slice(0, cutIdx);
    const res = await runInstaller({ shell: sh, scriptText: truncated, home, shimDir });
    assert.equal(res.status, 0);
    assert.equal(fs.existsSync(path.join(home, ".hivra")), false);
    assert.equal(fs.existsSync(path.join(home, ".local")), false);
  });

  // 5. Tampered header, tampered payload, and CRLF injection fail closed before parsing
  await t.test("tampered header, tampered payload, and CRLF manifest fail closed", async () => {
    const variants = [
      ["bad-header", manifest010.replace(RELEASE_HEADER, "hivra release v2")],
      ["bad-payload", manifest010.replace("0.10.0", "0.10.1")],
      ["crlf", manifest010.replace(/\n/g, "\r\n")],
    ];
    for (const [label, body] of variants) {
      routes.set("/releases/download/cli-latest/release.signed", { body, contentType: "text/plain" });
      const home = makeFakeHome(tmp, label);
      const res = await runInstaller({ shell: sh, scriptText: installWithKp1, home, shimDir });
      assert.notEqual(res.status, 0, `${label} should fail`);
      assert.match(res.stderr, /Nothing was changed/);
      assert.equal(fs.existsSync(path.join(home, ".hivra")), false);
    }
    routes.set("/releases/download/cli-latest/release.signed", { body: manifest010, contentType: "text/plain" });
  });

  // 6. Tampered tarball SHA-256 fails closed and preserves previous install
  await t.test("tampered tarball SHA-256 fails closed and leaves existing install intact", async () => {
    const home = makeFakeHome(tmp, "bad-sha");
    const init = await runInstaller({ shell: sh, scriptText: installWithKp1, home, shimDir });
    assert.equal(init.status, 0);

    routes.set("/releases/download/hivra-cli-v0.10.0/hivra-cli-0.10.0.tgz", {
      body: Buffer.concat([tar010.buf, Buffer.from("tamper")]),
    });
    const res = await runInstaller({ shell: sh, scriptText: installWithKp1, home, shimDir });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /SHA-256 mismatch/);
    assert.match(res.stderr, /Nothing was changed/);
    assert.equal(
      execFileSync(path.join(home, ".local", "bin", "hivra"), ["--version"], { encoding: "utf8" }).trim(),
      "hivra v0.10.0",
    );
    routes.set("/releases/download/hivra-cli-v0.10.0/hivra-cli-0.10.0.tgz", { body: tar010.buf });
  });

  // 7. Numeric semver anti-downgrade, newline-injected --version, prerelease --version, and version mismatch
  await t.test("rejects numeric semver downgrade, newline-injected --version, prerelease, and version mismatch", async () => {
    const tar099 = buildCliTarball(tmp, "0.9.9");
    const manifest099 = signReleaseManifest({
      version: "0.9.9",
      cliSha256: tar099.sha256,
      kid: "kid-2027-01",
      privateKeyPath: kp1.priv,
      publicKeyPath: kp1.pub,
      publishedAt: "2027-01-02T05:00:00Z",
    });
    routes.set("/releases/download/hivra-cli-v0.9.9/release.signed", { body: manifest099, contentType: "text/plain" });
    routes.set("/releases/download/hivra-cli-v0.9.9/hivra-cli-0.9.9.tgz", { body: tar099.buf });

    const home = makeFakeHome(tmp, "downgrade");
    const down = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      args: ["--version", "0.9.9"],
      home,
      shimDir,
    });
    assert.notEqual(down.status, 0);
    assert.match(down.stderr, /Refusing downgrade/);

    const badVer = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      args: ["--version", "0.10.0-beta.1"],
      home,
      shimDir,
    });
    assert.equal(badVer.status, 2);

    // Multi-line injection in --version must be rejected
    const newlineVer = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      args: ["--version", "0.10.0\n../../evil"],
      home,
      shimDir,
    });
    assert.equal(newlineVer.status, 2);

    // Server returns 0.10.0 manifest when client asked for 0.12.0
    routes.set("/releases/download/hivra-cli-v0.12.0/release.signed", { body: manifest010, contentType: "text/plain" });
    const mismatch = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      args: ["--version", "0.12.0"],
      home,
      shimDir,
    });
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /does not match signed manifest version/);
  });

  // 8. Tarball path traversal, symlink, and hardlink entries rejected BEFORE extraction
  await t.test("rejects tarball traversal, symlink, and hardlink entries before extraction", async () => {
    for (const [label, opts, ver] of [
      ["outside-pkg", { outsidePackageEntry: true }, "0.13.0"],
      ["tar-symlink", { includeSymlink: true }, "0.14.0"],
      ["tar-hardlink", { includeHardlink: true }, "0.15.0"],
    ]) {
      const evilTar = buildCliTarball(tmp, ver, opts);
      const evilManifest = signReleaseManifest({
        version: ver,
        cliSha256: evilTar.sha256,
        kid: "kid-2027-01",
        privateKeyPath: kp1.priv,
        publicKeyPath: kp1.pub,
        publishedAt: "2027-01-02T05:00:00Z",
      });
      routes.set(`/releases/download/hivra-cli-v${ver}/release.signed`, { body: evilManifest, contentType: "text/plain" });
      routes.set(`/releases/download/hivra-cli-v${ver}/hivra-cli-${ver}.tgz`, { body: evilTar.buf });

      const home = makeFakeHome(tmp, label);
      const res = await runInstaller({
        shell: sh,
        scriptText: installWithKp1,
        args: ["--version", ver],
        home,
        shimDir,
      });
      assert.notEqual(res.status, 0, `${label} should fail`);
      assert.match(res.stderr, /Nothing was changed/);
      assert.equal(fs.existsSync(path.join(home, ".hivra", "cli")), false);
    }
  });

  // 9. Environment guards: hostile symlinks, unmanaged binary, sudo root guard, old Node < 20, --desktop, --help, --uninstall refusal
  await t.test("enforces hostile symlink, unmanaged bin, sudo root, Node <20, --desktop, --help, and --uninstall guards", async () => {
    const homeSym = makeFakeHome(tmp, "hostile-sym");
    fs.mkdirSync(path.join(homeSym, ".hivra"), { recursive: true });
    fs.symlinkSync("/tmp", path.join(homeSym, ".hivra", "cli"));
    const symRes = await runInstaller({ shell: sh, scriptText: installWithKp1, home: homeSym, shimDir });
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stderr, /Refusing to follow symlink/);

    const homeBin = makeFakeHome(tmp, "unmanaged-bin");
    fs.mkdirSync(path.join(homeBin, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(homeBin, ".local", "bin", "hivra"), "#!/bin/sh\necho custom\n", { mode: 0o755 });
    const binRes = await runInstaller({ shell: sh, scriptText: installWithKp1, home: homeBin, shimDir });
    assert.notEqual(binRes.status, 0);
    assert.match(binRes.stderr, /unmanaged file/);

    // --uninstall also refuses to delete unmanaged binary
    const uninstBin = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      args: ["--uninstall"],
      home: homeBin,
      shimDir,
    });
    assert.notEqual(uninstBin.status, 0);
    assert.equal(fs.existsSync(path.join(homeBin, ".local", "bin", "hivra")), true);

    // Simulated sudo root footgun
    const sudoShimDir = path.join(tmp, "sudo-shims");
    fs.mkdirSync(sudoShimDir, { recursive: true });
    fs.writeFileSync(path.join(sudoShimDir, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
    const homeSudo = makeFakeHome(tmp, "sudo");
    const sudoRes = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      home: homeSudo,
      shimDir: `${sudoShimDir}:${shimDir}`,
      extraEnv: { SUDO_USER: "alice" },
    });
    assert.notEqual(sudoRes.status, 0);
    assert.match(sudoRes.stderr, /Do not run this installer with sudo/);

    // Simulated old Node 18
    const oldNodeShimDir = path.join(tmp, "old-node-shims");
    fs.mkdirSync(oldNodeShimDir, { recursive: true });
    fs.writeFileSync(path.join(oldNodeShimDir, "node"), "#!/bin/sh\necho 18\n", { mode: 0o755 });
    const homeOldNode = makeFakeHome(tmp, "old-node");
    const oldNodeRes = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      home: homeOldNode,
      shimDir: `${oldNodeShimDir}:${shimDir}`,
    });
    assert.notEqual(oldNodeRes.status, 0);
    assert.match(oldNodeRes.stderr, /Node\.js 20\+ is required/);
    assert.match(oldNodeRes.stderr, /https:\/\/hivra\.cloud\/download/);

    // --desktop and --help exit 0 cleanly; unknown flag exits 2
    const deskRes = await runInstaller({ shell: sh, scriptText: installWithKp1, args: ["--desktop"], home: homeOldNode, shimDir });
    assert.equal(deskRes.status, 0);
    assert.match(deskRes.stdout, /https:\/\/hivra\.cloud\/download/);

    const helpRes = await runInstaller({ shell: sh, scriptText: installWithKp1, args: ["--help"], home: homeOldNode, shimDir });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /Inspect first/);

    const badFlag = await runInstaller({ shell: sh, scriptText: installWithKp1, args: ["--nope"], home: homeOldNode, shimDir });
    assert.equal(badFlag.status, 2);
  });

  // 10. Swap failure rollback restores previous ~/.hivra/cli intact
  await t.test("swap failure rollback restores previous ~/.hivra/cli intact", async () => {
    const home = makeFakeHome(tmp, "rollback");
    const init = await runInstaller({ shell: sh, scriptText: installWithKp1, home, shimDir });
    assert.equal(init.status, 0);

    const realMv = resolveCommand("mv");
    const mvShimDir = path.join(tmp, "mv-fail-shims");
    fs.mkdirSync(mvShimDir, { recursive: true });
    fs.writeFileSync(
      path.join(mvShimDir, "mv"),
      `#!/bin/sh
case "$*" in
  *".cli-stage."*"/cli "*"/.hivra/cli")
    echo "simulated swap mv failure" >&2
    exit 1
    ;;
esac
exec "${realMv}" "$@"
`,
      { encoding: "utf8", mode: 0o755 },
    );

    const failSwap = await runInstaller({
      shell: sh,
      scriptText: installWithKp1,
      home,
      shimDir: `${mvShimDir}:${shimDir}`,
    });
    assert.notEqual(failSwap.status, 0);
    assert.match(failSwap.stderr, /Failed to install staged CLI/);
    assert.equal(
      execFileSync(path.join(home, ".local", "bin", "hivra"), ["--version"], { encoding: "utf8" }).trim(),
      "hivra v0.10.0",
    );
  });

  // 11. Unprovisioned default scripts/install.sh fails closed cleanly
  await t.test("unprovisioned default scripts/install.sh fails closed with plain recovery", async () => {
    const home = makeFakeHome(tmp, "unprovisioned");
    const res = await runInstaller({ shell: sh, scriptText: RAW_INSTALL_SH, home, shimDir });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /No pinned release signing keys/);
    assert.match(res.stderr, /Nothing was changed/);
    assert.equal(fs.existsSync(path.join(home, ".hivra")), false);
  });
});
