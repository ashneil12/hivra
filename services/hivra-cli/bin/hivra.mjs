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
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
