# Host relay Worker

Lets hosted Hivra reach a user's machine that has **no inbound ports** (a home
or office machine behind a router). The machine runs
[`hivra-connector`](../host-connector/), which dials out to this Worker. When
Hivra needs SSH it dials out too, with a 60-second ticket, and one Durable
Object per connection copies bytes between the two. SSH, and the host key Hivra
pinned when the owner confirmed "Is this your server?", stay end to end: the
relay can drop traffic but cannot read or change a session.

Hivra's control plane uses the relay behind `HIVRA_HOME_CONNECTOR_ENABLED`,
which is **off by default**. With it on (and `HOST_RELAY_URL` /
`HOST_RELAY_SECRET` set), the
dashboard issues a one-time enrolment command for a machine, dials this relay
with a 60-second single-use ticket for SSH (host key pinning unchanged), and
calls `/revoke` with a bumped generation when the connection is removed or the
machine is disconnected. Relay health does not establish dashboard availability;
see [the managed hosting status](../../docs/STATUS.md) for what has shipped.

## Protocol

| Route | Who | Auth |
| --- | --- | --- |
| `GET /v1/hosts/<connectionId>/agent` (WebSocket) | connector control socket | `X-Hivra-Generation`, `X-Hivra-Timestamp` (±120 s), `X-Hivra-Signature` = HMAC-SHA256(connector secret, `agent\|<id>\|\|<ts>`) |
| `GET /v1/hosts/<connectionId>/client` (WebSocket) | Hivra's SSH client | `Authorization: Bearer <ticket>`; the ticket is `base64url(json).base64url(hmac)` with `aud` = connection id, `exp` at most 120 s ahead, single-use `jti` |
| `GET /v1/hosts/<connectionId>/stream/<streamId>` (WebSocket) | connector, per session | as `/agent`, signing `stream\|<id>\|<streamId>\|<ts>` |
| `POST /v1/hosts/<connectionId>/revoke` | Hivra's control plane | `Authorization: Bearer <admin token>`; body `{ "minGeneration": n }` |
| `GET /health` | anyone | none; reports whether the secret is configured |

By default, the relay and its control plane share `HOST_RELAY_SECRET`.
Each uses the same derivation rules.

- connector secret = HMAC(secret, `connector|<connectionId>|<generation>`), so
  the relay stores nothing per machine;
- admin token = HMAC(secret, `admin|v1`); ticket key = HMAC(secret, `client-ticket|v1`).

Revocation raises the connection's minimum generation, tells the connector
(`{"type":"closing","reason":"revoked"}`), and ends running sessions. A client
arriving while the machine is offline gets `503 {"error":"host_offline"}`
before any upgrade; more than 8 concurrent sessions get `429`; a machine that
does not join within 10 s closes the client with 4504.

## Planned secret rotation

Rotation is off by default. Use it only for a planned change between trusted
keys. During the overlap **both keys grant full relay authority**, including
bridge requests and revocation. For a compromised key, cut off its access and
review active sessions immediately. An overlap would preserve that access.

1. Keep the primary secret in place. Set the Worker secret
   `HOST_RELAY_ROTATION_SECRET` to 32 fresh random bytes encoded as 64 lowercase
   hex characters. Set `HOST_RELAY_ROTATION_START` and `HOST_RELAY_ROTATION_END`
   to ten-digit Unix timestamps in seconds. The start is inclusive, the end
   exclusive, and the window can last at most seven days. Missing, invalid or
   inactive rotation settings leave the primary alone in effect.
2. During the window, configure the incoming dashboard with the new key as its
   `HOST_RELAY_SECRET`. Verify it can reach an existing connector. Ticket replay
   protection and the minimum connector generation apply across both keys.
3. Coordinate each connector's re-enrolment under the new key. Verify a fresh
   connection and a new stream for each machine. Existing sockets can remain
   open across a deadline, so a health response or an open socket is insufficient.
4. Before expiry, after all clients are verified, promote the new key to the
   Worker's primary binding and remove the rotation settings. Expiry disables
   the incoming key for new authentication. It never promotes it automatically.

For rollback during the window, return the dashboard to the original key and
restore affected connector configurations using valid generations before
removing the rotation settings. Revocations persist across the rollback.
Keep both secrets out of logs, configuration files and source control.

## Local verification

Node.js 22 or newer and Python 3.8 or newer. From this directory:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
WRANGLER_SEND_METRICS=false npm run build
npm test
```

`npm test` runs the relay in workerd and, when `python3` is available, an end
to end test with the real connector and a stand-in SSH server.

## Deploy (needs the owner's authority)

### Canary

```sh
CLOUDFLARE_API_TOKEN=<workers-scoped-token> npx wrangler deploy
npx wrangler secret put HOST_RELAY_SECRET
```

### Production

Use the separate `host-relay-production` Worker on the same owned Cloudflare
account, with its own SQLite-backed `HostRelay` Durable Object namespace.
The checked-in Wrangler config targets Canary. For an approved production
deploy, use a separate config with the production Worker name, `workers_dev`
and `preview_urls` disabled, and no Canary bindings. Attach only
`host-relay.hivra.cloud` as a Cloudflare custom domain, after checking that
it does not overwrite DNS records, routes or another Worker's domain.

Use a fresh `HOST_RELAY_SECRET` for production, shared only between that Worker
and the `hermesos` production environment. Set `HOST_RELAY_URL` to
`https://host-relay.hivra.cloud` and set `HIVRA_HOME_CONNECTOR_ENABLED=true`
only when approved. Keep credentials out of config files, terminal output, and
GitHub. Verify trusted TLS and confirm `GET /health` reports `configured: true`.
That health response only confirms a secret is set; verify the dashboard and
relay agree by enrolling and reaching the intended worker.

Vercel settings changes do not update an existing deployment. If enrolment must
precede final settings, use an approved, protected Git staging candidate, never
the live alias. Revoke any temporary staging access after enrolment. Stage the
derived binding in the final Git candidate and verify the revision and settings
under the [managed hosting release process](../../docs/release/MANAGED-HOSTING-RELEASES.md).

## Local bridge route

`POST /v1/hosts/<connectionId>/exec` (admin token) forwards `{ticket, request}`
to the connected machine as one `exec` message and returns its `exec_result`.
One command at a time (`429`), `503 host_offline` when no bridge is connected,
`504` when it does not answer or is revoked. The relay never runs or reads the
command; the bridge checks the ticket.
