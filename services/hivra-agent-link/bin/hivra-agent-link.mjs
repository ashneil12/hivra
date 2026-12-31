#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installRuntimeHooks, runCaptureHook, scrubSecretsFromText } from "../src/capture-hook.mjs";
import { runSummarizeWorkerFile } from "../src/local-cli-summarizer.mjs";
import { runCli } from "../src/cli.mjs";
import { startMcpStdio } from "../src/mcp-stdio.mjs";
import { runSessionStartHook } from "../src/session-hook.mjs";

const argv = process.argv.slice(2);
const sub = argv[0];

process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE") {
    if (process.exitCode == null) process.exitCode = 0;
    return;
  }
  throw err;
});
process.stderr.on("error", (err) => {
  if (err?.code === "EPIPE") return;
  throw err;
});

function readAgentLinkVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.1.0";
}

async function main() {
  const isVersionCmd =
    sub === "--version" ||
    sub === "-v" ||
    sub === "version" ||
    (sub === "--json" && (argv.includes("--version") || argv.includes("-v") || argv.includes("version")));
  if (isVersionCmd) {
    const version = readAgentLinkVersion();
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ ok: true, name: "hivra-agent-link", version })}\n`);
    } else {
      process.stdout.write(`hivra-agent-link v${version}\n`);
    }
    return 0;
  }

  if (sub === "mcp") {
    await startMcpStdio();
    return 0;
  }

  if (sub === "hook") {
    const event = argv[1];
    if (event === "session-start") {
      let stdinText = "";
      if (!process.stdin.isTTY) {
        stdinText = await new Promise((resolve) => {
          let buf = "";
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            process.stdin.removeListener("data", onData);
            process.stdin.removeListener("end", finish);
            process.stdin.removeListener("error", finish);
            process.stdin.pause();
            resolve(buf);
          };
          const onData = (chunk) => {
            if (buf.length < 64 * 1024) buf += String(chunk);
          };
          const timer = setTimeout(finish, 120);
          timer.unref?.();
          process.stdin.setEncoding("utf8");
          process.stdin.on("data", onData);
          process.stdin.on("end", finish);
          process.stdin.on("error", finish);
          process.stdin.resume();
        });
      }
      await runSessionStartHook({ stdinText });
      return 0;
    }
    if (
      event === "turn-stop" ||
      event === "pre-compact" ||
      event === "session-end" ||
      event === "codex-notify"
    ) {
      await runCaptureHook({ event, payloadArg: argv[2] });
      return 0;
    }
  }

  if (sub === "install-hooks") {
    let runtime = "auto";
    let op = "install";
    let linkBinPath = "hivra-agent-link";
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === "--runtime" && argv[i + 1]) {
        runtime = argv[i + 1];
        i += 1;
      } else if (argv[i] === "--bin" && argv[i + 1]) {
        linkBinPath = argv[i + 1];
        i += 1;
      } else if (argv[i] === "--remove") {
        op = "remove";
      }
    }
    const res = installRuntimeHooks({ runtime, linkBinPath, op });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }

  if (sub === "summarize-worker" && argv[1]) {
    await runSummarizeWorkerFile(argv[1], { scrubFn: scrubSecretsFromText });
    return 0;
  }

  if (sub === "init" || sub === "status") {
    return runCli(argv);
  }

  if (sub === "cli") {
    return runCli(argv.slice(1));
  }

  const usageText =
    [
      "Usage: hivra-agent-link <subcommand>",
      "",
      "Subcommands:",
      "  mcp                   Run JSON-RPC 2.0 stdio MCP bridge",
      "  hook session-start    Run SessionStart memory_brief hook (auto-loads OptMem timeline)",
      "  hook turn-stop        Capture finished turn into OptMem episodic zoom tree",
      "  hook pre-compact      Flush session tail before context compaction",
      "  hook session-end      Flush session tail on session exit",
      "  hook codex-notify     Capture Codex notify JSON payload into OptMem tree",
      "  install-hooks         Wire Claude Code / Codex lifecycle hooks automatically",
      "  init ...              Generate keypair and join Shared Memory",
      "  status                Show local link status",
      "  cli <cmd> ...         Run hivra-mem CLI command",
      "  --version, -v         Print CLI version",
      "  --help, -h            Print this help message",
      "",
      "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud",
    ].join("\n") + "\n";

  if (sub === "--help" || sub === "-h" || sub === "help") {
    process.stdout.write(usageText);
    return 0;
  }

  process.stderr.write(usageText);
  return 1;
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
