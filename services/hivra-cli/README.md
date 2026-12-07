# `@hivra/cli`

Zero-dependency Node.js (20+ ESM) CLI for Hivra — Zero-MCP Shared Memory, Unified Local + Cloud Agent Mesh, Local <-> Cloud session lift-and-shift, feature enable/disable toggles, spare-laptop Host Mode daemon, UDP LAN auto-discovery, coding-agent installer, `hivra doctor` diagnostics, and stdio MCP server.

## Quick start

```bash
# 1. Sign in via browser approval (PKCE), install CLI shim on PATH, and connect all local agents
hivra login --url https://hivra.cloud
hivra cli install
hivra setup --accept-memory-consent     # add --no-mcp for pure Zero-MCP mode
hivra doctor

# 2. Enable or disable individual features anytime (shared with Hivra Desktop)
hivra features                          # list all features and live status
hivra features disable mcp-server       # switch to pure Zero-MCP mode
hivra features disable peer-wake        # disallow headless peer wake
hivra features enable agent-mesh        # start local + cloud mesh daemon

# 3. Shared Memory, Unified Agent Mesh, and Local <-> Cloud Move
hivra mem brief
hivra peer ls
hivra peer send local:codex:my-app "Please review the auth diff"
hivra peer broadcast "Rebased main, pull latest"
hivra move cloud --mode transfer        # or --mode delegate
hivra move local

# 4. Manage the local mesh daemon directly
hivra mesh status
hivra mesh start | stop | restart

# 5. Cloud sandboxes & spare-laptop Host Mode (2-command onboarding + remote bootstrap)
hivra computers launch --name subagent-1 --cpu 2 --ram 4
hivra exec --computer subagent-1 "uname -a"
hivra host up --lid-closed --bg                         # spare laptop: enable Host Mode
hivra host bootstrap <spare-laptop-name>                 # main laptop: isolate, jail, register AI models & verify

# 6. Cleanly remove local agent wiring
hivra uninstall --keep-auth
```

See [`skills/hivra-hub/SKILL.md`](../../skills/hivra-hub/SKILL.md) for the full agent skill reference and 1-click desktop app setup.

## Testing

```bash
cd services/hivra-cli && npm test
```
