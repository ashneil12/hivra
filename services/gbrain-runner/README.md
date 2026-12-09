# `@hivra/gbrain-runner`

Scale-to-zero process supervisor for unmodified upstream `garrytan/gbrain` (`v0.60.791.0`, `stable` channel).

Bind each runner to the organization that owns its database using `HIVRA_GBRAIN_ORG_ID`. Use a dedicated database and data volume per organization. For existing installations, confirm the database owner before setting the ID. This service does not allocate tenant databases. Compose selects the public schema in its dedicated database. For external databases, set the connection URL’s search path to the schema where migrations were applied. Otherwise the runner selects its organization-specific schema.

The published Linux executable is x64. Docker Compose uses the AMD64 runner image, which requires emulation on ARM hosts.

## What it does

- Wakes the assigned organization’s `gbrain serve --http --port <ephemeral> --bind 127.0.0.1 --suppress-bootstrap-token` worker on demand, with a single-flight wake lock and per-wake cryptographic `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` (never logged).
- Proxies authenticated MCP JSON-RPC calls to the org's loopback worker (`POST /orgs/:orgId/mcp`).
- Reaps idle org workers via `SIGTERM` (with `SIGKILL` fallback after 3s) once idle `>= GBRAIN_IDLE_TIMEOUT_MS`, returning idle RAM to `0 MB`.
- Never forks or patches `gbrain`.

## Endpoints

- `GET /health` (unauthenticated): `{ ok: true, pinnedVersion: "v0.60.791.0", activeOrgs }`
- `GET /orgs` (Bearer `HIVRA_GBRAIN_RUNNER_SECRET`): lists active org workers
- `POST /orgs/:orgId/wake` (Bearer): ensures worker is running
- `POST /orgs/:orgId/sleep` (Bearer): terminates worker immediately
- `POST /orgs/:orgId/mcp` (Bearer): wakes if needed and proxies JSON-RPC to `/mcp`

## Database and MCP setup

On the dedicated database, apply the pinned gbrain migrations before the first wake using `gbrain apply-migrations --yes --no-autopilot-install`. Create a scoped MCP credential with `gbrain auth create hivra-runner --scopes read,write` against that database. Supply the result to the runner through `HIVRA_GBRAIN_MCP_TOKEN`. Keep it separate from the runner API secret and the worker’s temporary admin dashboard token.

## Run locally

```bash
HIVRA_GBRAIN_ORG_ID=local-demo HIVRA_GBRAIN_RUNNER_SECRET=dev-secret node src/server.mjs
```

## Test

```bash
node --test test/runner.test.mjs
```
