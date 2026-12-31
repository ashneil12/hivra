/**
 * Layered --help and Examples: definitions for hivra-memory (hivra-mem) and
 * hivra-agent-link. Self-contained so brain-link-seed remote VM installs stay
 * zero-dependency without external relative imports.
 */

export const OSS_CLOUD_FOOTER =
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud";

function formatSubHelp({ bin, subcommand, summary, usage = [], options = [], examples = [], notes = [] }) {
  const sections = [`${bin} ${subcommand} - ${summary}`];
  if (usage.length > 0) {
    sections.push(["Usage:", ...usage.map((u) => `  ${u}`)].join("\n"));
  }
  if (options.length > 0) {
    const maxW = Math.min(34, options.reduce((acc, [k]) => Math.max(acc, k.length), 0));
    const lines = options.map(([k, desc]) => `  ${k}${" ".repeat(Math.max(2, maxW - k.length + 2))}${desc}`);
    sections.push(["Options:", ...lines].join("\n"));
  }
  if (examples.length > 0) {
    sections.push(["Examples:", ...examples.map((e) => `  ${e}`)].join("\n"));
  }
  if (notes.length > 0) {
    sections.push(notes.join("\n"));
  }
  return `${sections.join("\n\n")}\n`;
}

export const MEMORY_ROOT_HELP = [
  "hivra-memory (hivra-mem) - Local-first and shared agent memory CLI",
  "",
  "Usage:",
  "  hivra-mem <command> [args] [options]",
  "  hivra-memory <command> [args] [options]",
  "",
  "Commands:",
  "  brief           Show compact shared memory wake-up brief",
  "  recall          Search memory pages by query",
  "  remember        Save or append a memory page (supports --stdin-json / --stdin)",
  "  read            Read a full memory page by slug",
  "  forget          Archive (soft-delete) a memory page (idempotent)",
  "  list            List memory pages with optional tag/pinned filters",
  "  handoff         Create or update a workflow handoff page",
  "  claim           Atomically claim or update a workflow handoff",
  "  episode         Log an episodic memory event",
  "  zoom            View episodic timeline or drill into a node",
  "  propose-lesson  Propose a reusable lesson for review",
  "  init            Generate Ed25519 keypair and join a Shared Memory gateway",
  "  join            Self-join Shared Memory via local auto-enroll or device approval",
  "  install-hooks   Install Claude Code / Codex lifecycle capture hooks",
  "  status          Show local link and offline memory status",
  "  --version, -v   Print CLI version",
  "  --help, -h      Show this help (or run `hivra-mem <command> --help`)",
  "",
  "Examples:",
  '  hivra-mem remember "API Limits" "Keep rate limit at 15/min" --tags api,security --pinned --json',
  '  echo \'{"title":"Deploy Note","content":"Rolled out v2"}\' | hivra-mem remember --stdin-json --json',
  '  hivra-mem recall "rate limit" --limit 5 --json',
  "  hivra-mem brief --json",
  "",
  OSS_CLOUD_FOOTER,
].join("\n");

export const MEMORY_SUBCOMMAND_HELP = Object.freeze({
  brief: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "brief",
    summary: "Show compact shared memory wake-up brief",
    usage: ["hivra-mem brief [--project <slug>] [--limit <n>] [--local] [--json]"],
    options: [
      ["--project <slug>", "Scope brief to a specific project slug"],
      ["--limit <n>", "Maximum number of items to include"],
      ["--local", "Force local offline markdown memory"],
      ["--state-dir <dir>", "Override local state directory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      "hivra-mem brief",
      "hivra-mem brief --limit 10 --json",
      "hivra-mem brief --local --json",
    ],
  }),
  recall: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "recall",
    summary: "Search shared or local memory pages",
    usage: ["hivra-mem recall <query> [--project <slug>] [--scope auto|current|all|global] [--limit <n>] [--source <name>] [--local] [--json]"],
    options: [
      ["--project <slug>", "Filter results to a specific project slug"],
      ["--scope <scope>", "Search scope: auto, current, all, or global"],
      ["--limit <n>", "Maximum number of matching pages"],
      ["--source <name>", "Filter by memory source"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem recall "rate limit"',
      'hivra-mem recall "deployment checklist" --limit 5 --json',
      'hivra-mem recall "auth" --scope global --local --json',
    ],
  }),
  remember: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "remember",
    summary: "Save or append a memory page from arguments or stdin",
    usage: [
      'hivra-mem remember <title> <content> [--slug <slug>] [--tags a,b] [--pinned] [--mode replace|append] [--json]',
      "hivra-mem remember --stdin-json [--local] [--json]",
      'hivra-mem remember <title> --stdin [--slug <slug>] [--tags a,b] [--json]',
    ],
    options: [
      ["--stdin-json", "Read JSON payload ({title, content, slug, tags, pinned, mode}) from stdin"],
      ["--stdin", "Read raw markdown content from stdin (pair with <title> or --title)"],
      ["--title <text>", "Page title (optional alternative to positional <title>)"],
      ["--slug <slug>", "Explicit page slug"],
      ["--tags <a,b>", "Comma-separated tags"],
      ["--pinned", "Pin this memory page in briefs"],
      ["--mode <mode>", "Write mode: replace (default) or append"],
      ["--expected-revision <n>", "Optimistic concurrency revision guard"],
      ["--project <slug>", "Attach page to a project slug"],
      ["--global", "Store in global scope across projects"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem remember "API Limits" "Keep rate limit at 15/min" --tags api,security --pinned',
      'echo \'{"title":"Release Note","content":"Shipped v2"}\' | hivra-mem remember --stdin-json --json',
      'printf "Line 1\\nLine 2\\n" | hivra-mem remember "Runbook" --stdin --slug runbook --json',
    ],
  }),
  read: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "read",
    summary: "Read a full memory page by slug",
    usage: ["hivra-mem read <slug> [--source <name>] [--local] [--json]"],
    options: [
      ["--source <name>", "Optional source hint"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      "hivra-mem read api-limits",
      "hivra-mem read api-limits --json",
    ],
  }),
  forget: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "forget",
    summary: "Archive (soft-delete) a memory page idempotently",
    usage: ["hivra-mem forget <slug> [--reason <text>] [--source <name>] [--local] [--json]"],
    options: [
      ["--reason <text>", "Optional archive reason"],
      ["--source <name>", "Optional source hint"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem forget api-limits --reason "superseded"',
      "hivra-mem forget api-limits --json",
    ],
  }),
  list: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "list",
    summary: "List memory pages with optional tag, pinned, and source filters",
    usage: ["hivra-mem list [--tag <tag>] [--pinned] [--limit <n>] [--source <name>] [--local] [--json]"],
    options: [
      ["--tag <tag>", "Filter pages by tag"],
      ["--pinned", "Only show pinned pages"],
      ["--limit <n>", "Maximum number of pages"],
      ["--source <name>", "Filter pages by source"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      "hivra-mem list",
      "hivra-mem list --pinned --limit 20 --json",
      "hivra-mem list --tag security --json",
    ],
  }),
  handoff: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "handoff",
    summary: "Create or update a workflow handoff page",
    usage: [
      "hivra-mem handoff <title> <content> [--slug <slug>] [--status open|in_progress|blocked|done]",
      "                  [--assigned-to <agent>] [--from <agent>] [--artifacts a,b] [--expected-revision <n>] [--json]",
    ],
    options: [
      ["--slug <slug>", "Explicit handoff slug"],
      ["--status <status>", "Workflow status: open, in_progress, blocked, or done"],
      ["--assigned-to <agent>", "Assignee label"],
      ["--from <agent>", "Sender agent label"],
      ["--artifacts <a,b>", "Comma-separated artifact paths or IDs"],
      ["--tags <a,b>", "Comma-separated tags"],
      ["--expected-revision <n>", "Optimistic concurrency revision guard"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem handoff "PR Review" "Ready for security pass" --slug pr-review --status open --json',
      'hivra-mem handoff "Deploy Handoff" "Canary green" --assigned-to release-bot --artifacts build.log',
    ],
  }),
  claim: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "claim",
    summary: "Atomically claim or update a workflow handoff",
    usage: ["hivra-mem claim <slug> --expected-revision <n> --status open|in_progress|blocked|done [--note <text>] [--actor-label <name>] [--json]"],
    options: [
      ["--expected-revision <n>", "Required current revision for compare-and-swap"],
      ["--status <status>", "Required target status: open, in_progress, blocked, or done"],
      ["--note <text>", "Optional transition note"],
      ["--actor-label <name>", "Agent label recorded in the handoff log"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem claim pr-review --expected-revision 1 --status in_progress --note "Auditing now" --json',
      "hivra-mem claim pr-review --expected-revision 2 --status done --actor-label codex --json",
    ],
  }),
  episode: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "episode",
    summary: "Log an episodic memory event",
    usage: ["hivra-mem episode <content> [--summary <text>] [--tags a,b] [--project <slug>] [--local] [--json]"],
    options: [
      ["--summary <text>", "Short headline summary for timeline views"],
      ["--tags <a,b>", "Comma-separated tags"],
      ["--project <slug>", "Attach episode to a project slug"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem episode "Deployed v2.1 to staging and verified health checks" --tags release',
      'hivra-mem episode "Rotated CI tokens" --summary "CI token rotation" --json',
    ],
  }),
  zoom: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "zoom",
    summary: "Inspect the episodic memory timeline or drill into a specific node",
    usage: ["hivra-mem zoom [node_id] [--limit <n>] [--local] [--json]"],
    options: [
      ["--limit <n>", "Maximum number of episodes to list"],
      ["--local", "Force local offline markdown memory"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      "hivra-mem zoom --limit 10 --json",
      "hivra-mem zoom episodes/2026-12-31-release --json",
    ],
  }),
  "propose-lesson": formatSubHelp({
    bin: "hivra-mem",
    subcommand: "propose-lesson",
    summary: "Save a lesson proposal for review",
    usage: ["hivra-mem propose-lesson <title> <lesson> [--rationale <text>] [--slug <slug>] [--tags a,b] [--evidence id1,id2] [--json]"],
    options: [
      ["--rationale <text>", "Why this lesson matters"],
      ["--slug <slug>", "Explicit lesson slug"],
      ["--tags <a,b>", "Comma-separated tags"],
      ["--evidence <ids>", "Comma-separated supporting episode IDs"],
      ["--json", "Output structured JSON envelope"],
    ],
    examples: [
      'hivra-mem propose-lesson "Validate CIDRs" "Reject malformed subnet flags with exit 2" --rationale "Avoid silent fallback"',
      'hivra-mem propose-lesson "EPIPE safety" "Attach stdout EPIPE handlers" --tags cli --json',
    ],
  }),
  init: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "init",
    summary: "Generate Ed25519 keypair and join a Shared Memory gateway",
    usage: [
      "hivra-mem init --gateway <url> --org <id> --principal <id> --nonce <n> [--state-dir <dir>]",
      "hivra-mem init --stdin-json [--state-dir <dir>]",
    ],
    options: [
      ["--gateway <url>", "HTTPS (or loopback HTTP) Shared Memory gateway URL"],
      ["--org <id>", "Organization ID"],
      ["--principal <id>", "Principal ID"],
      ["--nonce <n>", "One-time enrollment nonce"],
      ["--stdin-json", "Read enrollment JSON (or base64 JSON) from stdin"],
      ["--state-dir <dir>", "Override local state directory"],
    ],
    examples: [
      "hivra-mem init --gateway https://hivra.cloud --org org_123 --principal prn_456 --nonce <one-time-nonce>",
      'echo \'{"gatewayUrl":"https://hivra.cloud","orgId":"org_1","principalId":"prn_1","nonce":"n"}\' | hivra-mem init --stdin-json',
    ],
  }),
  join: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "join",
    summary: "Self-join Shared Memory via local auto-enroll or 1-click approval",
    usage: ["hivra-mem join [--name <label>] [--runtime <rt>] [--alias <alias>] [--gateway <url>] [--no-wait] [--json]"],
    options: [
      ["--name <label>", "Display name for this agent"],
      ["--runtime <rt>", "Runtime identifier (claude-code, codex, custom)"],
      ["--alias <alias>", "Short alias"],
      ["--gateway <url>", "Gateway URL (default: https://hivra.cloud)"],
      ["--no-wait", "Return approval URL/code without polling"],
      ["--json", "Output structured JSON"],
    ],
    examples: [
      'hivra-mem join --name "claude-code" --runtime claude-code --no-wait --json',
      "hivra-mem join --gateway https://hivra.cloud --json",
    ],
  }),
  "install-hooks": formatSubHelp({
    bin: "hivra-mem",
    subcommand: "install-hooks",
    summary: "Wire Claude Code / Codex lifecycle capture hooks",
    usage: ["hivra-mem install-hooks [--runtime auto|claude-code|codex] [--bin <path>] [--remove]"],
    options: [
      ["--runtime <rt>", "Target runtime: auto (default), claude-code, or codex"],
      ["--bin <path>", "Path to hivra-agent-link binary (default: hivra-agent-link)"],
      ["--remove", "Remove installed hooks instead of adding them"],
    ],
    examples: [
      "hivra-mem install-hooks --runtime claude-code",
      "hivra-mem install-hooks --runtime auto --remove",
    ],
  }),
  status: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "status",
    summary: "Show local gateway link and offline markdown memory status",
    usage: ["hivra-mem status [--state-dir <dir>] [--json]"],
    options: [
      ["--state-dir <dir>", "Override local state directory"],
      ["--json", "Output JSON status (default for status)"],
    ],
    examples: [
      "hivra-mem status",
      "hivra-mem status --json",
    ],
  }),
  peer: formatSubHelp({
    bin: "hivra-mem",
    subcommand: "peer",
    summary: "Legacy peer mesh bridge commands (prefer `hivra mesh` for full local+cloud mesh)",
    usage: [
      "hivra-mem peer ls [--local|--cloud] [--json]",
      "hivra-mem peer convo <conversation_id> [--offset N] [--limit N] [--json]",
      "hivra-mem peer inbox [--ack] [--json]",
      "hivra-mem peer send <target> <message> [--json]",
    ],
    options: [
      ["--offset <n>", "Pagination offset for `peer convo`"],
      ["--limit <n>", "Maximum number of results"],
      ["--before <cursor>", "Pagination cursor for `peer convos`"],
      ["--json", "Output structured JSON"],
    ],
    examples: [
      "hivra-mem peer ls --json",
      "hivra-mem peer convo conv-123 --offset 10 --limit 20 --json",
    ],
  }),
});

export const AGENT_LINK_ROOT_HELP = [
  "hivra-agent-link - Zero-dependency stdio MCP bridge, lifecycle hooks, and memory CLI",
  "",
  "Usage:",
  "  hivra-agent-link <subcommand> [options]",
  "",
  "Subcommands:",
  "  mcp                Run JSON-RPC 2.0 stdio MCP bridge",
  "  hook <event>       Run lifecycle hook (session-start, turn-stop, pre-compact, session-end, codex-notify)",
  "  install-hooks      Wire Claude Code / Codex lifecycle hooks automatically",
  "  init               Generate keypair and join Shared Memory",
  "  status             Show local link and offline memory status",
  "  cli <cmd> ...      Run hivra-mem CLI command",
  "  --version, -v      Print CLI version",
  "  --help, -h         Print this help (or run `hivra-agent-link <subcommand> --help`)",
  "",
  "Examples:",
  "  hivra-agent-link status --json",
  "  hivra-agent-link mcp --help",
  "  hivra-agent-link install-hooks --runtime claude-code",
  "  hivra-agent-link cli brief --json",
  "",
  OSS_CLOUD_FOOTER,
].join("\n") + "\n";

export const AGENT_LINK_SUBCOMMAND_HELP = Object.freeze({
  mcp: formatSubHelp({
    bin: "hivra-agent-link",
    subcommand: "mcp",
    summary: "Run JSON-RPC 2.0 stdio MCP bridge for Shared and Local Memory",
    usage: ["hivra-agent-link mcp"],
    options: [
      ["--help, -h", "Print this subcommand help without starting stdio server"],
    ],
    examples: [
      'printf \'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\\n\' | hivra-agent-link mcp',
      "hivra-agent-link mcp --help",
    ],
  }),
  hook: formatSubHelp({
    bin: "hivra-agent-link",
    subcommand: "hook",
    summary: "Run an agent lifecycle capture or SessionStart hook",
    usage: [
      "hivra-agent-link hook session-start",
      "hivra-agent-link hook <turn-stop|pre-compact|session-end|codex-notify> [payload]",
    ],
    options: [
      ["session-start", "Print compact SessionStart memory brief"],
      ["turn-stop", "Capture finished turn into episodic memory"],
      ["pre-compact", "Flush session tail before context compaction"],
      ["session-end", "Flush session tail on session exit"],
      ["codex-notify", "Capture Codex notify JSON payload"],
    ],
    examples: [
      "echo '{}' | hivra-agent-link hook session-start",
      "hivra-agent-link hook turn-stop",
    ],
  }),
  "install-hooks": formatSubHelp({
    bin: "hivra-agent-link",
    subcommand: "install-hooks",
    summary: "Wire Claude Code / Codex lifecycle hooks automatically",
    usage: ["hivra-agent-link install-hooks [--runtime auto|claude-code|codex] [--bin <path>] [--remove]"],
    options: [
      ["--runtime <rt>", "Target runtime: auto (default), claude-code, or codex"],
      ["--bin <path>", "Binary path to record in hook commands"],
      ["--remove", "Remove previously installed hooks"],
    ],
    examples: [
      "hivra-agent-link install-hooks --runtime claude-code",
      "hivra-agent-link install-hooks --runtime codex --remove",
    ],
  }),
  init: MEMORY_SUBCOMMAND_HELP.init.replaceAll("hivra-mem ", "hivra-agent-link "),
  status: MEMORY_SUBCOMMAND_HELP.status.replaceAll("hivra-mem ", "hivra-agent-link "),
  cli: formatSubHelp({
    bin: "hivra-agent-link",
    subcommand: "cli",
    summary: "Run any hivra-mem CLI subcommand",
    usage: ["hivra-agent-link cli <command> [args] [options]"],
    options: [
      ["--help, -h", "Show help for cli wrapper or target subcommand"],
    ],
    examples: [
      "hivra-agent-link cli brief --json",
      'hivra-agent-link cli recall "architecture" --json',
    ],
  }),
});

export function resolveMemoryHelp(positionals = []) {
  if (!Array.isArray(positionals) || positionals.length === 0) {
    return `${MEMORY_ROOT_HELP}\n`;
  }
  const first = String(positionals[0] || "").trim().toLowerCase();
  const target = first === "help" ? String(positionals[1] || "").trim().toLowerCase() : first;
  if (target && Object.prototype.hasOwnProperty.call(MEMORY_SUBCOMMAND_HELP, target)) {
    return MEMORY_SUBCOMMAND_HELP[target];
  }
  return `${MEMORY_ROOT_HELP}\n`;
}

export function resolveAgentLinkHelp(sub) {
  const key = String(sub || "").trim().toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(AGENT_LINK_SUBCOMMAND_HELP, key)) {
    return AGENT_LINK_SUBCOMMAND_HELP[key];
  }
  return AGENT_LINK_ROOT_HELP;
}
