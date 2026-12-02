import { BlogArticle } from "../types";
import { HOSTED_COMPUTE_NEEDS_PLAN_SENTENCE } from "../plan-facts";

// Written 2026-11-29 for "claude code sandbox" (US about 1,300 searches a month, difficulty 15). Hub page for the built-in Bash
// sandbox in Claude Code. Hooks stay in claude-code-hooks, subagents in claude-code-subagents, MCP in claude-code-mcp, the
// permission flag in claude-code-dangerously-skip-permissions (which only touched the sandbox in passing), running it on a server
// in claude-code-on-linux.
// Primary sources, all fetched 2026-11-29:
// https://code.claude.com/docs/en/sandboxing (served as sandboxing.md; read in full: what the sandbox restricts and the defaults
//   table, what runs outside it, platform support (macOS, Linux, WSL2, native Windows unsandboxed), /sandbox panel and its tabs,
//   the two probe commands, Linux and WSL2 packages and install commands, WSL2 notes, the AppArmor profile and reload commands,
//   auto-allow and regular modes and what still prompts, the unsandboxed retry and who approves it per permission mode, strict
//   sandbox mode, allowWrite example, path conventions, allowRead and denyRead precedence, the denyRead home example,
//   excludedCommands rules and the docker compose example, credentials deny, protected paths, network isolation and the proxy,
//   hosts outside the allowlist, strictAllowlist, allowManagedDomainsOnly, sandbox vs permission rules vs permission modes,
//   managed settings and the admin-required rules, every troubleshooting entry, security limitations, scope: computer use,
//   subagents)
// https://code.claude.com/docs/en/settings-reference (sandbox settings index with each key's scope, the sandbox example block,
//   failIfUnavailable, autoAllowBashIfSandboxed, allowUnsandboxedCommands, enableWeakerNestedSandbox)
// https://code.claude.com/docs/en/sandbox-environments (comparison of isolation approaches, how isolation relates to permission
//   modes, sandbox runtime install and `srt claude`, dev containers, VMs, cloud sessions)
// https://code.claude.com/docs/en/permission-modes (Common setups table, the sandbox/auto-mode interaction lines)
// https://code.claude.com/docs/en/devcontainer (the --dangerously-skip-permissions exfiltration warning)
// https://github.com/anthropics/sandbox-runtime (README: beta research preview, Seatbelt on macOS and bubblewrap on Linux,
//   `npm install -g @anthropic-ai/sandbox-runtime`)
// https://www.anthropic.com/engineering/claude-code-sandboxing (Anthropic's post: the 84% fewer permission prompts figure, from its
//   own internal usage, and the point that filesystem and network isolation are both needed)
// Search research 2026-11-29: a web search for "claude code sandbox" returned a GitHub project (textcortex/claude-code-sandbox,
//   archived), Anthropic's own pages, then third-party guides (opencomputer.dev, claudefa.st, testmuai.com, lizard.build,
//   omniscio.com, xtrusio.com, strideaiacademy.com, InfoQ). A second search for bubblewrap and Docker failures returned the
//   Anthropic docs, milanjovanovic.tech (sandbox vs dev container on a VPS), a dev.to post on bubblewrap failing inside Docker
//   and two GitHub issues. The questions those pages answer shaped the sections (turn it on, what it blocks, Ubuntu AppArmor,
//   Docker, sandbox vs dev container, is it enough for the skip flag). Nothing from them is quoted as fact: every claim below
//   comes from Anthropic's pages above. Reddit and People Also Ask were not reachable through the search tool.
// Hivra facts: app/agents/content/claude-code.ts (official Anthropic CLI installed on the computer, Terminal tab and files in the
//   browser, a computer reserved for the agent, Hivra administrators retain infrastructure access),
//   lib/blog/plan-facts.ts (HOSTED_COMPUTE_NEEDS_PLAN_SENTENCE).
// Not claimed: that Hivra installs, enables or configures the sandbox; that bubblewrap, socat or user namespaces work on a Hivra
//   computer; how /sandbox behaves in Hivra's Chat; anything about Hivra's own isolation technology; affiliation with Anthropic;
//   setup times; backups.

const code = (lang: string, body: string): string => "```" + lang + "\n" + body.trim() + "\n```";
const table = (rows: string[]): string => rows.join("\n");

const DEFAULTS_TABLE = table([
  "| Access | Default inside the sandbox | Change it with |",
  "|---|---|---|",
  "| Writes | The working directory, a per-user temp directory and directories you added. Protected paths stay denied | `filesystem.allowWrite`, `denyWrite` |",
  "| Reads | Most of the machine, including `~/.ssh` and `~/.aws/credentials` | `filesystem.denyRead`, `allowRead`, `credentials` |",
  "| Network | No direct route. A proxy on your machine checks each host against your allowed domains, which start empty | `network.allowedDomains`, `deniedDomains` |",
  "| Environment variables | Inherited from Claude Code, secrets included | `credentials` |",
]);

const OUTSIDE_TABLE = table([
  "| What | Inside the sandbox? | What governs it instead |",
  "|---|---|---|",
  "| Bash, PowerShell and Monitor commands, and the processes they start | Yes | Sandbox settings |",
  "| Read, Edit, Write, WebFetch and WebSearch tools | No | Permission rules. `denyRead` does not stop the Read tool, and `allowedDomains` does not limit WebFetch |",
  "| Command hooks, local MCP servers, plugin monitors, LSP servers, your status line command, `apiKeyHelper` | No | Nothing: they run with your full access |",
  "| Commands you type at the `!` prompt, `excludedCommands` matches and unsandboxed retries | Usually no | You, or the regular permission flow |",
]);

const PLATFORM_TABLE = table([
  "| Platform | What enforces it | What you install |",
  "|---|---|---|",
  "| macOS | Seatbelt, built in | Nothing |",
  "| Linux and WSL2 (not WSL1) | bubblewrap | `bubblewrap` and `socat` |",
  "| Native Windows | Not supported: commands run unsandboxed | Run Claude Code inside WSL2 |",
]);

const SETTINGS_TABLE = table([
  "| Setting | What it does | Who can set it |",
  "|---|---|---|",
  "| `sandbox.enabled` | Turns the sandbox on. Unset means off | Any file |",
  "| `sandbox.autoAllowBashIfSandboxed` | `true` is auto-allow mode, `false` is regular permissions | Any file |",
  "| `sandbox.failIfUnavailable` | Exit at startup instead of running unsandboxed | Any file |",
  "| `sandbox.allowUnsandboxedCommands` | `false` ignores the retry parameter (strict mode) | Any file |",
  "| `sandbox.excludedCommands` | Patterns that run outside the sandbox | Any file |",
  "| `sandbox.filesystem.allowWrite` / `denyWrite` | Extra writable paths / paths never writable | Any file |",
  "| `sandbox.filesystem.denyRead` / `allowRead` | Paths that cannot be read / re-opens a denied region | Any file |",
  "| `sandbox.network.allowedDomains` / `deniedDomains` | Hosts allowed without a prompt (wildcards and `:port` work) / hosts always blocked | Any file |",
  "| `sandbox.network.strictAllowlist` | Deny unlisted hosts instead of prompting | User or managed |",
  "| `sandbox.credentials` | Deny reads of named files, unset named variables | Any file |",
  "| `sandbox.allowNestedUserNamespaces` | Linux: let commands create user namespaces. Turns off a security boundary | User or managed |",
]);

const TROUBLE_TABLE = table([
  "| What you see | Fix |",
  "|---|---|",
  "| Host-not-allowed error | Approve the host at the prompt or add it to `allowedDomains` |",
  "| `jest` hangs | `watchman` is incompatible. Run `jest --no-watchman` |",
  "| `docker` fails | Incompatible with the sandbox. Exclude what you need, such as `docker compose *` |",
  "| `gh`, `gcloud` or `terraform` fail TLS checks on macOS | Add a pattern such as `gh *` to `excludedCommands` |",
  "| A database client or plain `ssh` cannot reach an allowed host | The tool ignores the proxy variables. Exclude the command and add an ask rule so you approve each run |",
]);

const COMPARE_TABLE = table([
  "| Approach | What it controls | Covers MCP servers and hooks? |",
  "|---|---|---|",
  "| Permission modes, including auto mode | Whether a tool call runs, and who is asked | No boundary |",
  "| `--dangerously-skip-permissions` | Nothing: the prompts are off | No boundary |",
  "| Built-in Bash sandbox | What a Bash command can read, write and reach | No |",
  "| Sandbox runtime (`srt claude`) | The whole Claude Code process | Yes. A beta research preview |",
  "| Dev container | The whole development environment | Yes. Needs Docker |",
  "| Virtual machine | A full operating system with its own kernel | Yes. The strongest separation |",
  "| A separate cloud computer such as Hivra's | Keeps the whole session off your laptop | Everything runs on that computer, not on your laptop |",
]);

export const claudeCodeSandbox: BlogArticle = {
  slug: "claude-code-sandbox",
  title: "Claude Code sandbox: what it blocks, how to turn it on and what it breaks",
  metaTitle: "Claude Code sandbox: turn it on, configure, fix errors",
  metaDescription:
    "How Claude Code's built-in sandbox works: what it covers, /sandbox setup on macOS, Linux and WSL2, every setting, fixes for Docker and git errors.",
  publishedDate: "2026-11-29",
  lastModified: "2026-11-29",
  readingTimeMin: 13,
  author: "Hivra team",
  tagline: "A boundary the operating system enforces, around the shell commands Claude runs.",
  intro:
    "With the sandbox off, which is the default, the shell commands Claude Code runs have the same access to your files and network as any program you run yourself, limited only by the permission prompts. The built-in sandbox adds a limit the operating system enforces while a command runs. This guide covers what it blocks and what it leaves alone, how to turn it on, every setting that matters, the fixes for what it breaks, and how it compares with permission modes, dev containers and the skip-permissions flag. Details are as of November 2026, and some settings need a recent Claude Code version, so run claude --version.",
  shortAnswer:
    "The Claude Code sandbox is a built-in boundary, enforced by the operating system, around the shell commands Claude runs. It limits where they can write and which network hosts they can reach. Turn it on with /sandbox. It works on macOS, Linux and WSL2, and it does not cover Claude's file tools, MCP servers or hooks.",
  sections: [
    {
      heading: "What the Claude Code sandbox is",
      paragraphs: [
        "Anthropic's [sandboxing documentation](https://code.claude.com/docs/en/sandboxing) describes a boundary the operating system enforces around the shell commands Claude runs on your machine. You set which files and network domains they can reach. It covers Bash, PowerShell and Monitor commands and every process they start, is off by default, and is built on the open-source [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) package.",
        "Permission checks happen before a command runs, from its text. The operating system enforces the sandbox on the running process, so it holds whatever the model chose to run. Anthropic's [engineering post](https://www.anthropic.com/engineering/claude-code-sandboxing) says it cuts permission prompts by 84% in Anthropic's internal usage. The defaults:",
        DEFAULTS_TABLE,
        "There is no built-in credential deny list: only files and variables you name are restricted.",
      ],
    },
    {
      heading: "What the sandbox does not cover",
      paragraphs: [
        "The sandbox wraps shell commands and nothing else:",
        OUTSIDE_TABLE,
        "So a [hook](/blog/claude-code-hooks) or a local [MCP server](/blog/claude-code-mcp) runs with your full access even with the sandbox on. [Subagents](/blog/claude-code-subagents) share the parent's sandbox configuration, so their Bash commands are sandboxed. To put everything behind one boundary, run the whole Claude Code process in a container, a VM or the sandbox runtime.",
        "For an outer boundary that is a computer other than your laptop, [Claude Code on Hivra](/agents/claude-code) runs the official CLI on a cloud computer of its own. The built-in sandbox is a Claude Code feature you can try there, and Hivra does not set it up for you.",
      ],
    },
    {
      heading: "Which systems support it and what to install",
      paragraphs: [
        PLATFORM_TABLE,
        "On Linux and WSL2 the sandbox needs [`bubblewrap`](https://github.com/containers/bubblewrap) for filesystem isolation and `socat` to relay network traffic to the proxy:\n\n" +
          code("bash", "# Ubuntu or Debian\nsudo apt-get install bubblewrap socat\n\n# Fedora\nsudo dnf install bubblewrap socat") +
          "\n\nRestart Claude Code afterwards, because the dependency check runs at startup. An optional seccomp filter adds Unix socket blocking: `npm install -g @anthropic-ai/sandbox-runtime` installs it if the Dependencies tab lists it.",
        "If the platform is unsupported or the dependency check fails, Claude Code runs commands without the sandbox. Set `sandbox.failIfUnavailable` to `true` to make it refuse to start instead.",
      ],
    },
    {
      heading: "How to turn the Claude Code sandbox on",
      paragraphs: [
        "**1. Run `/sandbox` in a session.** The panel has a Mode tab, an Overrides tab (whether a failed command may fall back to running unsandboxed) and a Config tab. If a Dependencies tab is the only one, the sandbox cannot start: fix what it lists, restart and try again.",
        "**2. Pick a mode.** Your choice is saved to `.claude/settings.local.json` for the project. To sandbox every project, set `sandbox.enabled` to `true` in `~/.claude/settings.json`. To try it for one session, use `--settings`:\n\n" +
          code("bash", "claude --settings '{\"sandbox\": {\"enabled\": true, \"allowUnsandboxedCommands\": false}}'") +
          "\n\nThat session cannot retry a blocked command outside the sandbox.",
        "**3. Check it works.** Ask Claude to run these two commands. Do not type them at the `!` prompt, where commands usually run outside the sandbox.",
        table([
          "| Command | Result inside the sandbox |",
          "|---|---|",
          "| `touch ~/sandbox-probe` | Fails with `Operation not permitted` on macOS, or `Read-only file system` on Linux and WSL2 |",
          "| `curl --noproxy '*' https://example.com` | Fails with `Could not resolve host` |",
        ]),
        "If Claude offers to retry outside the sandbox, decline.",
      ],
    },
    {
      heading: "Auto-allow mode or regular permissions",
      paragraphs: [
        "Both modes enforce the same limits. In auto-allow, a command inside the sandbox needs no prompt. In regular mode, every Bash command still goes through the permission flow.",
        "Auto-allow works independently of your permission mode, with exceptions for plan mode and for auto mode, where the classifier can still review a command. So even in Manual mode, Bash commands that change files inside the boundary run without a prompt, where the edit tools would ask. Deny rules still block, `rm` aimed at a critical path still goes through the regular flow, and ask rules such as `Bash(git push *)` still prompt.",
        "This is not [auto mode](https://code.claude.com/docs/en/permission-modes), where a classifier reviews actions. The two can be combined.",
      ],
    },
    {
      heading: "Filesystem and network rules",
      paragraphs: [
        "**Writes.** When a tool such as `kubectl`, `terraform` or `npm` needs to write outside the working directory, grant that one path instead of excluding the tool:\n\n" +
          code(
            "json",
            String.raw`{
  "sandbox": {
    "enabled": true,
    "filesystem": {
      "allowWrite": ["~/.kube", "/tmp/build"]
    }
  }
}`,
          ) +
          "\n\nOn Linux and WSL2 an entry for a path that does not exist yet has no effect, so create it first. Sandbox paths use standard conventions (`/tmp/build` is absolute, `~/.kube` is relative to home), unlike Read and Edit permission rules, which use `//path` for absolute.",
        "**Reads.** `denyRead` blocks, `allowRead` re-opens, and the narrower path wins. A deny holds inside a wider allow, so `\"allowRead\": [\"~/\"]` with `\"denyRead\": [\"~/.env\"]` keeps `~/.env` blocked. An `allowWrite` entry does not override this: the sandbox denies writes to the files Claude Code loads configuration from, such as the `.claude` settings files, `.mcp.json`, `.bashrc` and `hooks` inside `.git`, so a command cannot give itself permissions or add a hook. Only `filesystem.disabled`, which turns off all filesystem isolation, or `allowNestedUserNamespaces` on Linux and WSL2 removes that protection.",
        "**Network.** A sandboxed command has no direct route out, and a proxy checks each hostname against your lists. Tools that read proxy variables, like `curl`, `npm` and `git` over HTTPS, connect once the host is allowed. Plain `ssh` and most database drivers ignore them and cannot connect even to an allowed host.",
        "When a command reaches an unlisted host, your permission mode decides. Manual and `acceptEdits` prompt you. `bypassPermissions` allows it without a prompt. Auto mode refuses unless the command named the host and the classifier approved. `dontAsk` refuses. With `strictAllowlist` on, unlisted hosts are refused in every mode.",
      ],
    },
    {
      heading: "Every sandbox setting in one table",
      paragraphs: [
        "From Anthropic's [settings reference](https://code.claude.com/docs/en/settings-reference). When an administrator makes the sandbox admin-required, Claude Code ignores loosening keys such as `excludedCommands` in a project's `.claude/settings.json`.",
        SETTINGS_TABLE,
      ],
    },
    {
      heading: "Worked configs you can copy",
      paragraphs: [
        "**1. Everyday setup.** Anthropic's own example: auto-allow, `docker` outside the sandbox, two write paths, your AWS credentials file hidden, and GitHub and npm pre-allowed:\n\n" +
          code(
            "json",
            String.raw`{
  "sandbox": {
    "enabled": true,
    "autoAllowBashIfSandboxed": true,
    "excludedCommands": ["docker *"],
    "filesystem": {
      "allowWrite": ["/tmp/build", "~/.kube"],
      "denyRead": ["~/.aws/credentials"]
    },
    "network": {
      "allowedDomains": ["github.com", "*.npmjs.org"]
    }
  }
}`,
          ),
        "**2. Require it.** For an organization, deliver this through managed settings. Claude Code then refuses to start where the sandbox cannot run, and Claude cannot retry a blocked command outside it:\n\n" +
          code(
            "json",
            String.raw`{
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false
  }
}`,
          ) +
          "\n\nThis makes the sandbox admin-required, so a repository can no longer take commands out of it. Put the `excludedCommands` entries your approved tools need in the managed file. A developer can still type a command at the `!` prompt and run it outside the sandbox. To protect secrets, add `sandbox.credentials` entries that deny reads of files such as `~/.ssh`.",
      ],
    },
    {
      heading: "The unsandboxed retry and excluded commands",
      paragraphs: [
        "**The unsandboxed retry.** When a command fails inside the sandbox, Claude may retry it with the `dangerouslyDisableSandbox` parameter, and the retry runs with no sandbox. In `bypassPermissions` mode it runs without a prompt. In Manual and `acceptEdits` you get a prompt titled \"Bash command (unsandboxed)\". Auto mode sends it to a classifier, and `dontAsk` denies it. A matching allow rule such as `Bash(curl *)` approves it silently. To be asked every time, add an ask rule for `Bash(dangerouslyDisableSandbox:true)`. To remove the hatch, set `allowUnsandboxedCommands` to `false` (strict sandbox mode).",
        "**Excluded commands** run outside the sandbox with no filesystem limits and no proxy. End the pattern with ` *`, because a pattern with no wildcard is an exact match, so `docker` matches only `docker` with no arguments. Every command in a chained call must match, so `npm ci && docker compose build` stays sandboxed unless `npm ci` is covered too. Excluded commands still go through the regular permission flow.",
        "Anthropic calls exclusion a convenience, not a security boundary. If a tool needs one more directory or host, `allowWrite` or `allowedDomains` keeps it sandboxed.",
      ],
    },
    {
      heading: "What the sandbox breaks and how to fix it",
      paragraphs: [
        "Some commands fail inside the sandbox that work outside it:",
        TROUBLE_TABLE,
        "**Ubuntu's AppArmor restriction** is the Linux failure to know. If Claude Code reports that it stops bubblewrap, or commands fail with `bwrap: setting up uid map: Permission denied`, add a profile. This is Anthropic's command for `/usr/bin/bwrap` (check with `which bwrap`):\n\n" +
          code(
            "bash",
            String.raw`sudo tee /etc/apparmor.d/bwrap > /dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
sudo systemctl reload apparmor`,
          ) +
          "\n\nRestart Claude Code and run the two probe commands again.",
        "**Git over SSH on macOS** can fail even with the host allowed. Switch the remote to HTTPS, which needs credentials such as a personal access token:\n\n" +
          code("bash", "git remote set-url origin https://git.example.com/example-org/example-repo.git") +
          "\n\nOn Linux and WSL2 it works once the host is allowed on port 22.",
      ],
    },
    {
      heading: "Sandbox vs permission modes vs dev containers vs the skip flag",
      paragraphs: [
        "The sandbox is not a permission mode. Permission modes decide whether a tool call runs. The sandbox restricts what a Bash command can reach once it runs. They are complementary layers:",
        COMPARE_TABLE,
        "Does the sandbox make `--dangerously-skip-permissions` safe? Anthropic says no. With that flag no prompt is left to catch a mistake, so the docs say to always run it inside a container, a VM or the sandbox runtime, so file tools, MCP servers and hooks sit inside the boundary too. The sandboxed Bash tool alone is not sufficient for fully unattended runs in auto mode or bypass mode. Even in a dev container, the flag does not stop a malicious project from exfiltrating anything inside it, including the credentials in `~/.claude`. Our [skip-permissions guide](/blog/claude-code-dangerously-skip-permissions) covers what the flag skips.",
        "You can layer them: the sandboxed Bash tool inside a container or VM adds command limits on top of the outer boundary.",
      ],
    },
    {
      heading: "Security limits to know before you rely on it",
      paragraphs: [
        "Anthropic says sandboxing reduces risk and is not a complete isolation boundary. Its listed limits:",
        "- **Hostname filtering.** The proxy does not inspect TLS by default. A broad domain such as `github.com` can create paths for data exfiltration, and domain fronting could reach hosts outside your list.\n- **Unix sockets and broad writes.** Allowing `/var/run/docker.sock` effectively grants access to the host system, and writable directories holding `$PATH` executables or shell startup files can lead to code running in another security context.\n- **Weaker modes.** `enableWeakerNestedSandbox` considerably weakens security, and `allowNestedUserNamespaces` can let code end up outside the sandbox.\n- **Computer use** works on your real desktop.",
      ],
    },
    {
      heading: "Running Claude Code with a sandbox on a Hivra computer",
      paragraphs: [
        "The sandbox limits shell commands on whichever machine Claude Code runs on. Where it runs is a separate choice, and it can give you an outer layer. Hivra runs the official Claude Code CLI on a cloud computer of its own, separate from your laptop, and you reach its terminal and files from a browser on any device. If you turn the sandbox on there, it limits Bash commands, while the computer keeps the whole session, including the file tools, MCP servers and hooks the sandbox does not wrap, off your laptop.",
        "- **You are not locked into one agent.** The same Hivra account launches Hermes, OpenClaw, Codex and Agent Zero as well as Claude Code, each on a computer of its own, and you reach them from a browser on any device. The sandbox is a Claude Code feature, so the others have their own safety settings, but you can try one beside Claude Code without a new account or server.\n- **Your laptop stays out of it.** A bad command, or an `excludedCommands` entry that was too broad, lands on the Hivra computer, not your personal machine.",
        HOSTED_COMPUTE_NEEDS_PLAN_SENTENCE + " You can sign in to Claude Code with your own Anthropic account, or launch it on Hivra credits. Hivra hosting does not include or replace your Anthropic subscription or usage, and Hivra is not affiliated with Anthropic.",
        "Honest limits: Hivra does not turn the sandbox on or configure it for you, and we have not checked whether `bubblewrap`, `socat` or user namespaces work on a Hivra computer, or how `/sandbox` behaves in Hivra's Chat. Run `/sandbox` in the Terminal tab and the panel tells you what is missing. A separate computer is not a security guarantee: whatever you sign in to on it is within the agent's reach, and Hivra administrators retain infrastructure access to managed hosts, so a machine you run yourself gives you more control. At your desk, the built-in sandbox alone is simpler.",
        "[Launch Claude Code on Hivra](/agents/claude-code) if you want the agent on a computer that is not yours. Our [Claude Code on Linux guide](/blog/claude-code-on-linux) covers building the server yourself.",
      ],
    },
    {
      heading: "Which setup should you pick",
      paragraphs: [
        "On your own machine, use the sandbox in auto-allow mode with credentials denied and a short allowlist. For a team, require it through managed settings. For unattended runs with the skip flag, use a container, VM or the sandbox runtime, as a non-root user, on trusted repositories. For Claude Code off your laptop, use a cloud computer such as Hivra's, and turn the sandbox on yourself if you want it as a second layer. Whichever you choose, treat every `excludedCommands` entry as a hole you chose to cut.",
      ],
    },
  ],
  faqs: [
    {
      q: "What is the Claude Code sandbox?",
      a: "A boundary the operating system enforces around the shell commands Claude Code runs. You set which files and network domains they can reach. It is off by default.",
    },
    {
      q: "How do I enable the Claude Code sandbox?",
      a: "Run /sandbox in a session and pick a mode, or set sandbox.enabled to true in ~/.claude/settings.json. On Linux and WSL2, install bubblewrap and socat first and restart Claude Code. macOS needs nothing extra.",
    },
    {
      q: "Does the Claude Code sandbox work on Windows?",
      a: "Not natively: there, Claude Code runs commands unsandboxed. Run Claude Code inside a WSL2 distribution instead. WSL1 is not supported.",
    },
    {
      q: "Is the sandbox enough to run --dangerously-skip-permissions?",
      a: "No. Anthropic says to run that flag inside a container, a VM or the sandbox runtime, and calls the sandboxed Bash tool alone not sufficient for unattended runs.",
    },
    {
      q: "Why does Docker not work in the Claude Code sandbox?",
      a: "Anthropic says docker is incompatible with the sandbox. Exclude the commands you need with a pattern such as docker compose * in excludedCommands. They then run with your full access, so keep it narrow.",
    },
    {
      q: "Does the sandbox cover MCP servers and hooks?",
      a: "No. Command hooks, local MCP servers and helper commands such as your status line run outside it with your full access. The Read, Edit and WebFetch tools follow permission rules instead.",
    },
    {
      q: "Can I use the Claude Code sandbox on Hivra?",
      a: "Hivra runs the official Claude Code CLI on a cloud computer of its own, and you can run /sandbox in the Terminal tab to see whether anything is missing. Hivra does not turn the sandbox on or configure it for you, and we have not checked whether its dependencies work on a Hivra computer. Hivra is not affiliated with Anthropic.",
    },
  ],
  relatedArticles: [
    { slug: "claude-code-dangerously-skip-permissions", title: "Claude Code's --dangerously-skip-permissions flag: what it skips and where to run it" },
    { slug: "claude-code-hooks", title: "Claude Code hooks: what they are and how to set them up" },
    { slug: "claude-code-subagents", title: "Claude Code subagents: what they are, how to create them and when to use them" },
    { slug: "claude-code-on-linux", title: "Claude Code on Linux: install, sign in, run it on a server and fix common errors" },
    { slug: "is-it-safe-to-leave-an-ai-agent-running-unattended", title: "Is it safe to leave an AI agent running unattended? The four risks that matter" },
  ],
  relatedComparisons: [{ slug: "vs-self-hosted", title: "Hivra vs self-hosted VPS" }],
};
