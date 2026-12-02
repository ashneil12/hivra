# `@hivra/cli`

Zero-dependency Node.js (20+ ESM) CLI, spare-laptop Host Mode daemon, UDP LAN auto-discovery, and stdio MCP server for Hivra.

## Quick start

```bash
# 1. Turn an old Windows, Mac, or Linux laptop into a lid-closed Hivra Host
node services/hivra-cli/bin/hivra.mjs host enable --lid-closed

# 2. On your main computer, discover nearby Hivra Hosts on your Wi-Fi/LAN
node services/hivra-cli/bin/hivra.mjs discover

# 3. Sign in to your self-hosted or cloud Hivra hub and pair the laptop
HIVRA_OPERATOR_PASSWORD="..." node services/hivra-cli/bin/hivra.mjs login --url http://127.0.0.1:3000 --email you@example.com
node services/hivra-cli/bin/hivra.mjs hosts pair 192.168.1.42 --code ABCD-1234

# 4. Run the zero-secret MCP server for Claude Code, Codex, Cursor, or Antigravity
node services/hivra-cli/bin/hivra.mjs mcp
```

## Testing

```bash
node --test services/hivra-cli/test/cli.test.mjs
```
