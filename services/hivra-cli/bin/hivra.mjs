#!/usr/bin/env node

const argv = process.argv.slice(2);

async function main() {
  if (argv[0] === "hook") {
    if (argv[1] === "osc7501" || argv[1] === "osc7577") {
      const { runSessionCliPassthrough } = await import("../src/session-bridge.mjs");
      return runSessionCliPassthrough(argv);
    }
    const { runFastHookEntry } = await import("../src/hook-entry.mjs");
    return runFastHookEntry(argv);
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
    const sepIdx = argv.indexOf("--");
    const flagArgs = sepIdx === -1 ? argv : argv.slice(0, sepIdx);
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
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`${msg}\n`);
    }
    process.exitCode = 1;
  });
