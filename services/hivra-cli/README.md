# `@hivra/cli`

Zero-dependency Node.js (20+ ESM) CLI for Hivra — Zero-MCP Shared Memory, Unified Local + Cloud Agent Mesh, Local <-> Cloud session lift-and-shift, feature enable/disable toggles, spare-laptop Host Mode daemon, UDP LAN auto-discovery, coding-agent installer, `hivra doctor` diagnostics, and stdio MCP server.

## Install from source

Install Node.js 20 or later. Keep a checkout of the [public repository](https://github.com/hivra-cloud/hivra) on the machine that will run the CLI. From its root, run:

```bash
node services/hivra-cli/bin/hivra.mjs cli install
```

Add the printed shim directory to your PATH if needed, then run `hivra --version`. The shim uses the checkout, including the adjacent `services/hivra-agent-link` modules. For a standalone Agent Link executable, run `npm install --global ./services/hivra-agent-link` from the same checkout.

## Quick start

```bash
# 1. Sign in via browser approval (PKCE) and connect all local agents
hivra login --url https://hivra.cloud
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

# 5. Hivra Design builds from the terminal (human or --json agent output)
hivra design create "A crisp B2B SaaS landing page for Acme Analytics" --watch
hivra design list
hivra design status <job-id>
hivra design select <job-id> <pitch-id> --watch
hivra design export <job-id> --out ./site.zip

# 6. Isolated cloud sandboxes & spare-laptop Host Mode
hivra sandbox new --preset ubuntu-dev --name dev-sandbox --size small
hivra sandbox ls
hivra sandbox exec dev-sandbox -- python3 --version
hivra sandbox attach dev-sandbox
hivra sandbox stop dev-sandbox && hivra sandbox rm dev-sandbox
hivra host up --lid-closed --bg                         # spare laptop: enable Host Mode
hivra host bootstrap <spare-laptop-name>                 # main laptop: isolate, jail, register AI models & verify

# 7. Cleanly remove local agent wiring
hivra uninstall --keep-auth
```

See [`skills/hivra-hub/SKILL.md`](../../skills/hivra-hub/SKILL.md) for the full agent skill reference and 1-click desktop app setup.

## Checkpoint warnings

When shared memory is enabled, a missing or stale checkpoint alone no longer
starts another agent turn. Agents that support notices can show a warning with
the final answer. Cursor stays silent because a follow-up would restart work.
The warning does not mark the workspace verified.

Set `HIVRA_ACCOUNTABILITY_STRICT=1` in the agent environment to require a current
checkpoint for completion claims.

## Testing

```bash
cd services/hivra-cli && npm test
```
