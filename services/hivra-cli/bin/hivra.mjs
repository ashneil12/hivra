#!/usr/bin/env node

const argv = process.argv.slice(2);

process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") {
    if (process.exitCode == null) process.exitCode = 0;
    return;
  }
  throw err;
});
process.stderr.on("error", (err) => {
  if (err && err.code === "EPIPE") return;
  throw err;
});

function preDashArgs(args) {
  const sepIdx = args.indexOf("--");
  return sepIdx === -1 ? args : args.slice(0, sepIdx);
}

function writeHelpFast(text, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, help: text })}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

async function main() {
  const flagArgs = preDashArgs(argv);
  const wantsJson = flagArgs.includes("--json");
  const hasHelp = flagArgs.includes("--help") || flagArgs.includes("-h");

  // Fast-path bare invocation, --version/-v/version, and pure --help/-h/help
  // without loading the full cli.mjs import graph or spawning git subprocesses.
  if (argv.length === 0) {
    const { helpText } = await import("../src/cli-help.mjs");
    writeHelpFast(helpText(), false);
    return 0;
  }

  const versionTokens = new Set(["--version", "-v", "version", "--json"]);
  if (
    argv.length <= 2 &&
    argv.some((t) => t === "--version" || t === "-v" || t === "version") &&
    argv.every((t) => versionTokens.has(t))
  ) {
    const { readCliVersion, readFastGitHeadSha } = await import("../src/cli-help.mjs");
    const version = readCliVersion();
    const headSha = readFastGitHeadSha();
    const commit = headSha ? headSha.slice(0, 12) : null;
    if (wantsJson) {
      process.stdout.write(
        `${JSON.stringify({ version, ...(commit ? { commit } : {}), node: process.version })}\n`,
      );
    } else {
      process.stdout.write(`hivra v${version}${commit ? ` (${commit})` : ""}\n`);
    }
    return 0;
  }

  // Short-circuit `hivra hook --help` / `hivra hook ... --help` BEFORE dispatching
  // hook-entry.mjs or session-bridge.mjs so help never creates ~/.hivra or spawns mesh.
  if (argv[0] === "hook") {
    if (hasHelp || argv[1] === "help") {
      const { SCOPED_HELP } = await import("../src/cli-help.mjs");
      writeHelpFast(SCOPED_HELP.hook, wantsJson);
      return 0;
    }
    if (argv[1] === "osc7501" || argv[1] === "osc7577") {
      const { runSessionCliPassthrough } = await import("../src/session-bridge.mjs");
      return runSessionCliPassthrough(argv);
    }
    const { runFastHookEntry } = await import("../src/hook-entry.mjs");
    return runFastHookEntry(argv);
  }

  // Fast-path pure root --help / -h / help (with optional --json)
  const rootHelpTokens = new Set(["--help", "-h", "help", "--json"]);
  if (argv.length <= 2 && argv.every((t) => rootHelpTokens.has(t)) && argv.some((t) => t !== "--json")) {
    const { helpText } = await import("../src/cli-help.mjs");
    writeHelpFast(helpText(), wantsJson);
    return 0;
  }

  // Fast-path `hivra help <known-sub>` and `hivra <known-sub> --help/-h` (with optional --json),
  // plus `--help/-h` before `--` on session-passthrough commands (attach, term, server, ...).
  if (hasHelp || argv[0] === "help" || argv[1] === "help") {
    const { SCOPED_HELP, SESSION_PASSTHROUGH_COMMANDS } = await import("../src/cli-help.mjs");
    if (SESSION_PASSTHROUGH_COMMANDS.has(argv[0]) && (hasHelp || argv[1] === "help")) {
      writeHelpFast(SCOPED_HELP[argv[0]], wantsJson);
      return 0;
    }
    const nonJson = flagArgs.filter((t) => t !== "--json");
    if (nonJson.length === 2) {
      if (nonJson[0] === "help" && Object.prototype.hasOwnProperty.call(SCOPED_HELP, nonJson[1])) {
        writeHelpFast(SCOPED_HELP[nonJson[1]], wantsJson);
        return 0;
      }
      if (
        (nonJson[1] === "--help" || nonJson[1] === "-h" || nonJson[1] === "help") &&
        Object.prototype.hasOwnProperty.call(SCOPED_HELP, nonJson[0])
      ) {
        writeHelpFast(SCOPED_HELP[nonJson[0]], wantsJson);
        return 0;
      }
    }
  }

  const { runCli } = await import("../src/cli.mjs");
  return runCli(argv);
}

main()
  .then((code) => {
    if (typeof code === "number" && code !== 0) {
      process.exitCode = code;
    }
  })
  .catch(async (error) => {
    if (error && error.code === "EPIPE") {
      if (process.exitCode == null) process.exitCode = 0;
      return;
    }
    const flagArgs = preDashArgs(argv);
    const wantsJson = flagArgs.includes("--json");
    const rawMsg = error instanceof Error ? error.message : String(error);
    let msg = rawMsg;
    try {
      const { SecretRedactor } = await import("../src/redactor.mjs");
      const knownSecrets = [
        process.env.HIVRA_API_KEY,
        process.env.HIVRA_TOKEN,
        process.env.HIVRA_OPERATOR_PASSWORD,
      ].filter((v) => typeof v === "string" && v.length >= 6);
      msg = new SecretRedactor(knownSecrets).redactText(rawMsg);
    } catch {
      // Fall back to raw message if redactor fails to load.
    }
    try {
      if (wantsJson) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        process.stderr.write(`${msg}\n`);
      }
    } catch {
      // Ignore broken pipe on stderr/stdout.
    }
    process.exitCode = 1;
  });
