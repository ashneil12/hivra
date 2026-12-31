#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installRuntimeHooks, runCaptureHook, scrubSecretsFromText } from "../src/capture-hook.mjs";
import { runSummarizeWorkerFile } from "../src/local-cli-summarizer.mjs";
import { runCli } from "../src/cli.mjs";
import { AGENT_LINK_ROOT_HELP, AGENT_LINK_SUBCOMMAND_HELP, resolveAgentLinkHelp } from "../src/help-docs.mjs";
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

function hasHelpFlagBeforeDashDash(args) {
  for (const token of args) {
    if (token === "--") break;
    if (token === "--help" || token === "-h") return true;
  }
  return false;
}

function wantsJsonOutput(args) {
  for (const token of args) {
    if (token === "--") break;
    if (token === "--json") return true;
  }
  return false;
}

function writeLinkError(cmd, message, asJson) {
  try {
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
  } catch {
    // Ignore broken pipe.
  }
}

function writeLinkHelp(text, asJson) {
  const clean = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, help: clean })}\n`);
  } else {
    process.stdout.write(`${clean}\n`);
  }
}

async function main() {
  const asJson = wantsJsonOutput(argv);
  const isVersionCmd =
    sub === "--version" ||
    sub === "-v" ||
    sub === "version" ||
    (sub === "--json" && (argv[1] === "--version" || argv[1] === "-v" || argv[1] === "version"));
  if (isVersionCmd) {
    const version = readAgentLinkVersion();
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, name: "hivra-agent-link", version })}\n`);
    } else {
      process.stdout.write(`hivra-agent-link v${version}\n`);
    }
    return 0;
  }

  // Short-circuit --help / -h BEFORE dispatching mcp, install-hooks, or hook so
  // help never hangs on a TTY or mutates ~/.claude/settings.json.
  if (!sub || sub === "--help" || sub === "-h") {
    writeLinkHelp(AGENT_LINK_ROOT_HELP, asJson);
    return 0;
  }
  if (sub === "help") {
    const sepIdx = argv.indexOf("--");
    const helpArgs = (sepIdx === -1 ? argv.slice(1) : argv.slice(1, sepIdx)).filter(
      (t) => t !== "--json" && t !== "--help" && t !== "-h",
    );
    const target = helpArgs[0];
    if (target) {
      const normTarget = String(target).trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(AGENT_LINK_SUBCOMMAND_HELP, normTarget)) {
        writeLinkError(
          "help",
          `Unknown subcommand "${target}". Run "hivra-agent-link --help".`,
          asJson,
        );
        return 2;
      }
      writeLinkHelp(resolveAgentLinkHelp(normTarget), asJson);
      return 0;
    }
    writeLinkHelp(AGENT_LINK_ROOT_HELP, asJson);
    return 0;
  }
  if (sub === "cli") {
    const cliTarget = argv[1];
    if (!cliTarget || cliTarget === "--help" || cliTarget === "-h" || (cliTarget === "help" && !argv[2])) {
      writeLinkHelp(resolveAgentLinkHelp("cli"), asJson);
      return 0;
    }
    return runCli(argv.slice(1));
  }
  if (sub === "init" || sub === "status") {
    if (hasHelpFlagBeforeDashDash(argv)) {
      writeLinkHelp(resolveAgentLinkHelp(sub), asJson);
      return 0;
    }
    return runCli(argv);
  }
  if (hasHelpFlagBeforeDashDash(argv)) {
    const normSub = String(sub || "").trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(AGENT_LINK_SUBCOMMAND_HELP, normSub)) {
      writeLinkHelp(resolveAgentLinkHelp(normSub), asJson);
      return 0;
    }
    if (sub.startsWith("-")) {
      writeLinkHelp(AGENT_LINK_ROOT_HELP, asJson);
      return 0;
    }
    writeLinkError(sub, `Unknown subcommand "${sub}". Run "hivra-agent-link --help".`, asJson);
    return 2;
  }

  if (sub === "mcp") {
    if (argv.length > 1) {
      writeLinkError(
        "mcp",
        `Unexpected argument(s) for "mcp": ${argv.slice(1).join(" ")}.\n  Example: hivra-agent-link mcp`,
        asJson,
      );
      return 2;
    }
    await startMcpStdio();
    return 0;
  }

  if (sub === "hook") {
    const event = argv[1];
    if (!event) {
      writeLinkError(
        "hook",
        'Missing hook event (expected session-start, turn-stop, pre-compact, session-end, or codex-notify).\n  Example: hivra-agent-link hook session-start',
        asJson,
      );
      return 2;
    }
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
    writeLinkError(
      "hook",
      `Unknown hook event "${event}". Expected session-start, turn-stop, pre-compact, session-end, or codex-notify.\n  Example: hivra-agent-link hook session-start`,
      asJson,
    );
    return 2;
  }

  if (sub === "install-hooks") {
    let runtime = "auto";
    let op = "install";
    let linkBinPath = "hivra-agent-link";
    const allowedRuntimes = new Set(["auto", "claude", "claude-code", "codex"]);
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i];
      if (tok === "--runtime") {
        const val = argv[i + 1];
        if (!val || val.startsWith("-")) {
          writeLinkError(
            "install-hooks",
            'Missing value for "--runtime".\n  Example: hivra-agent-link install-hooks --runtime claude-code',
            asJson,
          );
          return 2;
        }
        runtime = val;
        i += 1;
      } else if (tok.startsWith("--runtime=")) {
        runtime = tok.slice("--runtime=".length).trim();
        if (!runtime) {
          writeLinkError(
            "install-hooks",
            'Missing value for "--runtime".\n  Example: hivra-agent-link install-hooks --runtime claude-code',
            asJson,
          );
          return 2;
        }
      } else if (tok === "--bin") {
        const val = argv[i + 1];
        if (!val || val.startsWith("-")) {
          writeLinkError(
            "install-hooks",
            'Missing value for "--bin".\n  Example: hivra-agent-link install-hooks --bin /usr/local/bin/hivra-agent-link',
            asJson,
          );
          return 2;
        }
        linkBinPath = val;
        i += 1;
      } else if (tok.startsWith("--bin=")) {
        linkBinPath = tok.slice("--bin=".length).trim();
        if (!linkBinPath) {
          writeLinkError(
            "install-hooks",
            'Missing value for "--bin".\n  Example: hivra-agent-link install-hooks --bin /usr/local/bin/hivra-agent-link',
            asJson,
          );
          return 2;
        }
      } else if (tok === "--remove") {
        op = "remove";
      } else if (tok === "--json") {
        // install-hooks already emits JSON
      } else {
        writeLinkError(
          "install-hooks",
          `Unknown flag or argument "${tok}". Run "hivra-agent-link install-hooks --help".`,
          asJson,
        );
        return 2;
      }
    }
    const normalizedRuntime = String(runtime || "").trim().toLowerCase();
    if (!allowedRuntimes.has(normalizedRuntime)) {
      writeLinkError(
        "install-hooks",
        `Invalid --runtime "${runtime}". Expected auto, claude, claude-code, or codex.\n  Example: hivra-agent-link install-hooks --runtime claude-code`,
        asJson,
      );
      return 2;
    }
    const res = installRuntimeHooks({ runtime: normalizedRuntime, linkBinPath, op });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }

  if (sub === "summarize-worker") {
    if (!argv[1]) {
      writeLinkError(
        "summarize-worker",
        "Missing payload file path.\n  Example: hivra-agent-link summarize-worker <payload.json>",
        asJson,
      );
      return 2;
    }
    await runSummarizeWorkerFile(argv[1], { scrubFn: scrubSecretsFromText });
    return 0;
  }

  writeLinkError(
    sub.startsWith("-") ? "parse" : sub,
    sub.startsWith("-")
      ? `Unknown flag "${sub}". Run "hivra-agent-link --help".`
      : `Unknown subcommand "${sub}". Run "hivra-agent-link --help".`,
    asJson,
  );
  return 2;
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
    const msg = err instanceof Error ? err.message : String(err);
    writeLinkError(sub || "error", msg, wantsJsonOutput(argv));
    process.exitCode = 1;
  });
