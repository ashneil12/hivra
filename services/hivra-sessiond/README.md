# hivra-sessiond & hivra CLI

Rex-class durable terminal multiplexer daemon, universal Bring-Your-Own-Terminal (`hivra attach`) client, zero-friction agent stack setup (`hivra agent setup`), and non-colliding `hivra-stack` MCP server — written in zero-dependency standard-library Go.

## Build & Test

```sh
cd services/hivra-sessiond
go test -v -race ./...
go build -o bin/hivra-sessiond ./cmd/hivra-sessiond
go build -o bin/hivra ./cmd/hivra
```

## Quick Start

```sh
# 1. Teach your local coding agents (Claude Code, Codex, Gemini CLI, OpenCode, Pi, Hermes)
#    about the entire Hivra stack with an explicit permission tier:
hivra agent setup --tier workspace-coop --mcp

# 2. Turn your existing terminal (Ghostty, iTerm2, Warp, Kitty, VS Code) into a durable Rex-class client:
hivra attach

# 3. Drive panes from agents or scripts:
hivra term run --split=below --label tests --wait -- npm test
hivra term capture -b tests --trim
hivra inbox --json
hivra forward open 3000
hivra api list
hivra api describe session.run
```

Design & security contract: [2026-12-03-rex-class-sessions-and-agent-stack.md](../../docs/superpowers/specs/2026-12-03-rex-class-sessions-and-agent-stack.md).
