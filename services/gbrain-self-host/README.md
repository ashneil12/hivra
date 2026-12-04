# Self-Hosted `gbrain` (Tier B Shared Memory)

Open Docker Compose stack for running a dedicated `gbrain` instance backed by `pgvector/pgvector:pg17` for self-hosted Hivra Shared Memory.

## Security Model

- **Never co-located inside an agent computer (NET-1):** Run this stack on your Hivra host or a dedicated private server, never inside an agent VM/container.
- **Loopback-only exposure:** `gbrain` binds exclusively to `127.0.0.1:8787`. PostgreSQL has no host port mapping and lives on the private `gbrain_internal` Docker network.
- **Pinned images & no phone-home:** Both `pgvector/pgvector:pg17` and `gbrain` use pinned tags, and update checks are disabled (`GBRAIN_DISABLE_UPDATE_CHECK=1`, `NO_UPDATE_NOTIFIER=1`).

## Quick Start

1. Create a `.env` file in `services/gbrain-self-host/`:

```bash
cat <<'EOF' > .env
GBRAIN_PG_DB=gbrain
GBRAIN_PG_USER=gbrain
GBRAIN_PG_PASSWORD=$(openssl rand -hex 24)
GBRAIN_API_KEY=$(openssl rand -hex 32)
GBRAIN_PORT=8787
EOF
chmod 600 .env
```

2. Start the stack:

```bash
docker compose up -d
```

3. Verify PostgreSQL and `gbrain` are healthy:

```bash
docker compose ps
curl -fsS http://127.0.0.1:8787/health
```

4. Point your Hivra Brain MCP Gateway configuration at `http://127.0.0.1:8787` with `GBRAIN_API_KEY`. Running agents continue speaking only to the Hivra Brain MCP Gateway (`hivra-agent-link mcp`) with zero box changes.

## Backup & Restore

### PostgreSQL SQL dump

```bash
# Backup
docker compose exec -T postgres \
  pg_dump -U "${GBRAIN_PG_USER:-gbrain}" -d "${GBRAIN_PG_DB:-gbrain}" --format=custom \
  > "gbrain-backup-$(date +%Y%m%d-%H%M%S).dump"

# Restore
cat gbrain-backup-YYYYMMDD-HHMMSS.dump | docker compose exec -T postgres \
  pg_restore -U "${GBRAIN_PG_USER:-gbrain}" -d "${GBRAIN_PG_DB:-gbrain}" --clean --if-exists
```

### Markdown data directory export

```bash
# Archive the Markdown/data volume
docker compose exec -T gbrain tar -C /var/lib/gbrain -czf - . \
  > "gbrain-markdown-$(date +%Y%m%d-%H%M%S).tar.gz"
```

## Stop & Teardown

```bash
# Stop containers while preserving volumes
docker compose down

# Stop and permanently delete all stored data
docker compose down -v
```
