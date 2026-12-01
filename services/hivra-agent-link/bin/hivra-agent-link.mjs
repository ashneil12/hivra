#!/usr/bin/env node
import { runCli } from "../src/cli.mjs";
import { startMcpStdio } from "../src/mcp-stdio.mjs";
import { runSessionStartHook } from "../src/session-hook.mjs";

const argv = process.argv.slice(2);
const sub = argv[0];

async function main() {
  if (sub === "mcp") {
    await startMcpStdio();
    return 0;
  }

  if (sub === "hook" && argv[1] === "session-start") {
    await runSessionStartHook();
    return 0;
  }

  if (sub === "init" || sub === "status") {
    return runCli(argv);
  }

  if (sub === "cli") {
    return runCli(argv.slice(1));
  }

  process.stderr.write(
    [
      "Usage: hivra-agent-link <subcommand>",
      "",
      "Subcommands:",
      "  mcp                   Run JSON-RPC 2.0 stdio MCP bridge",
      "  hook session-start    Run Claude Code SessionStart memory_brief hook",
      "  init ...              Generate keypair and join Shared Memory",
      "  status                Show local link status",
      "  cli <cmd> ...         Run hivra-mem CLI command",
    ].join("\n") + "\n",
  );
  return sub === "--help" || sub === "-h" ? 0 : 1;
}

main()
  .then((code) => {
    if (typeof code === "number" && code !== 0) {
      process.exitCode = code;
    }
  })
  .catch((err) => {
    if (sub === "hook") {
      // Never block Claude Code startup on hook failure.
      process.exitCode = 0;
      return;
    }
    process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
    process.exitCode = 1;
  });
