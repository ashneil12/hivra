# `@hivra/cli`

Zero-dependency Node.js (20+ ESM) CLI, isolated spare-laptop Host Mode daemon (Docker agent subnet + workspace jail + async background jobs + local AI/GPU & listening service discovery), UDP LAN auto-discovery, coding-agent MCP auto-installer, `hivra doctor` diagnostics, and 27-tool stdio MCP server for Hivra.

## Quick start

```bash
# 1. Sign in via browser approval (PKCE) and run end-to-end diagnostics
node services/hivra-cli/bin/hivra.mjs login --url https://hivra.cloud
node services/hivra-cli/bin/hivra.mjs agents install
node services/hivra-cli/bin/hivra.mjs doctor

# 2. Spin up & manage on-demand cloud sandboxes for subagents
node services/hivra-cli/bin/hivra.mjs computers launch --name subagent-1 --cpu 2 --ram 4
node services/hivra-cli/bin/hivra.mjs exec --computer subagent-1 "uname -a"
node services/hivra-cli/bin/hivra.mjs computers delete subagent-1

# 3. Turn a spare laptop into an isolated lid-closed Hivra Host
node services/hivra-cli/bin/hivra.mjs host subnet apply --egress internet-no-lan
node services/hivra-cli/bin/hivra.mjs host enable --lid-closed --isolation docker-subnet --egress internet-no-lan --workspace ~/agent-work

# 4. Run commands, transfer files, manage background jobs & discover local AI/dev services
node services/hivra-cli/bin/hivra.mjs exec "Spare Laptop" "uname -a"
node services/hivra-cli/bin/hivra.mjs files write "Spare Laptop" ./hello.txt app/hello.txt
node services/hivra-cli/bin/hivra.mjs jobs start "Spare Laptop" "npm run build"
node services/hivra-cli/bin/hivra.mjs services "Spare Laptop"
node services/hivra-cli/bin/hivra.mjs auth keys

# 5. Run the 27-tool stdio MCP server directly
node services/hivra-cli/bin/hivra.mjs mcp
```

See [`skills/hivra-hub/SKILL.md`](../../skills/hivra-hub/SKILL.md) for the complete 22-tool MCP reference and 1-click desktop app setup.

## Testing

```bash
node --test services/hivra-cli/test/cli.test.mjs
```
