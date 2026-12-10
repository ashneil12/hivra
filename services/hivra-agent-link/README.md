# `@hivra/agent-link`

## Self-Join in 1 Command (No Manual Invite Needed)

Any agent can join the user's Hivra Shared Memory & Agent Mesh by itself:

```bash
npx -y @hivra/agent-link cli join --name "Post Writer" --runtime grok-bot --alias post-writer
```

- **On the user's local machine:** auto-joins silently if `@hivra/cli` is signed in.
- **In a cloud sandbox (Grok Bot, Devin, Manus, OpenHands, custom):** prints a single 1-click approval link (`https://hivra.cloud/dashboard/mesh-join?code=XXXX-YYYY`) and connects automatically as soon as the user clicks Approve (or another agent runs `hivra peer approve XXXX-YYYY`).
- **Remove any peer:** `npx -y @hivra/agent-link cli peer remove <peer_id_or_name>` (or `--self` to leave).

Zero-dependency Node.js (20+ ESM) local bridge for Hivra Shared Memory.

## Security Model

- Generates an Ed25519 keypair locally in `~/.hivra/brain-link/agent.key` (mode `0600`). The private key never leaves the agent computer.
- `config.json` (mode `0600`) stores only `{ gatewayUrl, orgId, principalId, publicKey }` — never private keys, join nonces, or access tokens.
- Runtime MCP configs (`~/.claude.json`, `~/.codex/config.toml`, `config.yaml`, `.mcp.json`) contain **zero secrets** — they only invoke `hivra-agent-link mcp` over stdio.
- Access tokens are obtained via single-use Ed25519 signed challenges (`/api/agent-network/brain/challenge` -> `/api/agent-network/brain/token`), cached in memory only, and refreshed 60 seconds before expiry.
- If the gateway is unreachable or the agent is revoked, MCP tool calls return a structured unavailable response (`isError: true`) and never crash or fabricate memory. The Claude Code `SessionStart` hook exits silently with code 0 on offline/timeout so it never blocks startup.

## Commands

```bash
# Join an organization with a one-time join nonce
hivra-agent-link init --gateway https://canary.hermesos.cloud --org <orgId> --principal <principalId> --nonce <nonce>

# Inspect link configuration status
hivra-agent-link status

# Run stdio MCP server (used by Claude Code, Codex, Hermes, Aeon)
hivra-agent-link mcp

# Run Claude Code SessionStart hook (3s timeout, silent on offline)
hivra-agent-link hook session-start

# Direct CLI (hivra-mem)
hivra-mem brief
hivra-mem recall "deployment topology" --limit 5
hivra-mem remember "Deploy Rule" "Canary deploys only via Git merge." --tags ops,release --pinned
hivra-mem read deploy-rule
hivra-mem list --pinned
hivra-mem forget deploy-rule --reason "superseded"
```

Override the state directory with `HIVRA_BRAIN_LINK_DIR=/path/to/dir` (or `--state-dir`).

## Testing

```bash
node --test services/hivra-agent-link/test/link.test.mjs
```
