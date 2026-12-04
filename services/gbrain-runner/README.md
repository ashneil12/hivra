# `@hivra/gbrain-runner`

Scale-to-zero process supervisor for unmodified upstream `garrytan/gbrain` (`v0.60.791.0`, `stable` channel).

## What it does

- Wakes one isolated `gbrain serve --http --port <ephemeral> --bind 127.0.0.1 --suppress-bootstrap-token` worker per `orgId` on demand, with a single-flight wake lock and per-wake cryptographic `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` (never logged).
- Proxies authenticated MCP JSON-RPC calls to the org's loopback worker (`POST /orgs/:orgId/mcp`).
- Reaps idle org workers via `SIGTERM` (with `SIGKILL` fallback after 3s) once idle `>= GBRAIN_IDLE_TIMEOUT_MS`, returning idle RAM to `0 MB`.
- Never forks or patches `gbrain`.

## Endpoints

- `GET /health` (unauthenticated): `{ ok: true, pinnedVersion: "v0.60.791.0", activeOrgs }`
- `GET /orgs` (Bearer `HIVRA_GBRAIN_RUNNER_SECRET`): lists active org workers
- `POST /orgs/:orgId/wake` (Bearer): ensures worker is running
- `POST /orgs/:orgId/sleep` (Bearer): terminates worker immediately
- `POST /orgs/:orgId/mcp` (Bearer): wakes if needed and proxies JSON-RPC to `/mcp`

## Run locally

```bash
HIVRA_GBRAIN_RUNNER_SECRET=dev-secret node src/server.mjs
```

## Test

```bash
node --test test/runner.test.mjs
```
