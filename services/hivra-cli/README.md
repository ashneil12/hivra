# `@hivra/cli`

Zero-dependency Node.js (20+ ESM) CLI, spare-laptop Host Mode daemon, UDP LAN auto-discovery, coding-agent MCP auto-installer, and 11-tool stdio MCP server for Hivra.

## Quick start

```bash
# 1. Sign in to Hivra Cloud or your self-hosted Hivra hub via browser approval (PKCE)
node services/hivra-cli/bin/hivra.mjs login --url https://hivra.cloud

# 2. Auto-detect and wire T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity
node services/hivra-cli/bin/hivra.mjs agents install
node services/hivra-cli/bin/hivra.mjs agents status

# 3. Turn a spare Windows, Mac, or Linux laptop into a lid-closed Hivra Host
node services/hivra-cli/bin/hivra.mjs host enable --lid-closed

# 4. Discover & pair nearby Hivra Hosts on Wi-Fi/LAN (or use 1-button Host Mode in the app)
node services/hivra-cli/bin/hivra.mjs discover
node services/hivra-cli/bin/hivra.mjs hosts pair 192.168.1.42 --code ABCD-1234

# 5. Run commands on a paired home laptop OR a Hivra Cloud computer
node services/hivra-cli/bin/hivra.mjs exec "Spare Laptop" "uname -a"
node services/hivra-cli/bin/hivra.mjs exec --computer "my-cloud-box" "uname -a"
node services/hivra-cli/bin/hivra.mjs screen "Spare Laptop" --json

# 6. Run the 11-tool stdio MCP server directly
node services/hivra-cli/bin/hivra.mjs mcp
```

See [`skills/hivra-hub/SKILL.md`](../../skills/hivra-hub/SKILL.md) for the complete MCP tool reference and 1-click desktop app setup.

## Testing

```bash
node --test services/hivra-cli/test/cli.test.mjs
```
