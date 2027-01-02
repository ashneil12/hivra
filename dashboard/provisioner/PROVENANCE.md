# Provisioner provenance

This directory is the versioned source for Hivra's portable Proxmox runtime.
It was recovered from the active canary provisioner on `fixturenodea` on 2026-08-26,
before portable-path changes were applied. The imported files were checked for
private-key blocks and common committed-token formats; none were found.

The managed host remains runtime evidence, not the source of truth. Changes to
this directory must bump `VERSION`, pass the provisioner contract tests, and be
installed through the explicit host-preparation operation.

Earlier release notes are in [historical provisioner provenance](../../docs/release/PORTABLE-PROVISIONER-PROVENANCE.md).

Release `2026.11.27.5` seals the host-side Hermes standby helper and its
launch integration. It adds no third-party assets and leaves the catalog image
pins and the desktop and native workload contracts unchanged.

Release `2026.11.27.6` adds optional, digest-bound managed Canary images for
Agent Zero and the shared Claude Code/Codex system dependencies. The producer
locks Ubuntu packages, reviewed tooling, the upstream installer and the Agent
Zero OCI index; the image files themselves are not distributed by this bundle.
The scoped selector is unset by default. It leaves tenant configuration, CLI
updates and non-selected launches on their existing paths.
The stock QEMU Guest Agent refresh skips optional translation, command and
desktop metadata; signed package indexes, SSH attestation and the clean
cloud-init gate are unchanged.

## Reviewed upstream pins

Every network-fetched artifact used by the portable installer is listed here.
The shell sources remain the executable source of truth; this inventory exists
so a reviewer can reproduce the exact download and integrity checks without
inferring them from a live host.

- Ubuntu 22.04 Jammy cloud image:
  `https://cloud-images.ubuntu.com/releases/jammy/release-20260807/ubuntu-22.04-server-cloudimg-amd64.img`
  - SHA-256: `ff271290a23279ce764561dbe2e9c3ec29da899535b571a987c37b47970c2ad9`
- Browser Use bux: `https://github.com/browser-use/bux`
  - commit: `f17c1b31d6688dd92e745ade650e00d46b4dc4da`
- Aeon dashboard: `https://github.com/aaronjmars/aeon.git`
  - commit: `8b8d719715ec9bb68fb858a1e334d23209047d82`
- Cloudflare Tunnel (`cloudflared`) Linux amd64:
  `https://github.com/cloudflare/cloudflared/releases/download/2026.8.2/cloudflared-linux-amd64`
  - version: `2026.8.2`
  - SHA-256: `fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2`
- Caddy Linux amd64:
  `https://github.com/caddyserver/caddy/releases/download/v2.11.4/caddy_2.11.4_linux_amd64.tar.gz`
  - version: `2.11.4`
  - SHA-256: `527fbf917c39189a1e3b31d34fa955601680b2d5c8055d2a87b8b9588dec7bb9`
  - upstream license: Apache-2.0 (`LICENSE` retained at `/usr/share/doc/hivra-caddy/LICENSE`)
- Google Chrome stable Linux amd64:
  `https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_157.0.8103.50-1_amd64.deb`
  - package version: `157.0.8103.50-1` (shipped as `chrome-pin.json`, which the installer and the runtime update both read; the build it replaced, `152.0.7977.64-1`, SHA-256 `4eae0736a812d9bc851cd2937f7af00e47dbaf8305845eed452703ff009873c7`, stays in its `previous` list so an existing computer can be put back)
  - SHA-256: `92148bd14dc05823a64061c2fafcf20d4d82b3fc56f5831206f16d2ac9ee3f79`
- GitHub CLI Linux amd64:
  `https://cli.github.com/packages/pool/main/g/gh/gh_2.98.0_amd64.deb`
  - package version: `2.98.0`
  - SHA-256: `f65a3fa2fa0eb2e97c445ee3f5e087a40aae03b64847f45a8f13805e504535d6`
- Anthropic Claude Code npm package: `@anthropic-ai/claude-code`, upstream's newest
  release at install time (npm `latest`); no Hivra pin
- Anthropic Claude desktop app for Linux (optional, owner-initiated):
  `https://downloads.claude.ai/claude-desktop/apt/stable/pool/main/c/claude-desktop/claude-desktop_2.26454.0_amd64.deb`
  - package version: `2.26454.0`
  - SHA-256: `6d3e4973dcb11511ddd962040b3073b435d1592b3174a82ef52e50377a75a63f`
  - size: 180809792 bytes
  - proprietary Anthropic software, downloaded from Anthropic's repository and never bundled or redistributed by Hivra
- OpenAI Codex CLI npm package: `@openai/codex`, npm `latest` at install time; no Hivra pin
- OpenClaw npm package: `openclaw`, npm `latest` at install time; no Hivra pin
- Agent Zero OCI image: `agent0ai/agent-zero:latest`, recorded by the digest it
  resolved to at install time; no Hivra pin
- Aeon: the upstream repository's `HEAD` commit at install time; no Hivra pin
- Selkies X11 desktop OCI image:
  `ghcr.io/selkies-project/selkies-egl-desktop@sha256:6ee5ddc3aa50ec9b3f22d2090ee1b0d2161e7be5acd9f385717e7c3603f6b3aa`
  - observed source commit: `dbc97872dbeae49e7f1e4491c3dee54f437f364d`
  - upstream license: MPL-2.0
  - observed amd64 runtime identity: `Config.User=1000`, named user/group
    `ubuntu=1000:1000`, entrypoint `/etc/container-entrypoint.sh`, no command,
    working directory `/home/ubuntu`

Release `2026.11.27.7` accepts the exact Proxmox-escaped Hermes standby
ownership description. It preserves the previous release and does not change
Hermes upstream code, the guest image pins or native update behavior.

Release `2026.11.28.1` adds elapsed-time markers to the baked Hermes guest
installer and its final standby attestation. It does not change upstream
Hermes, baked image pins, stock launch behavior or readiness checks.

Release `2026.11.28.2` adds bounded memory overcommit to host admission for
eligible Canary KVM launches and wakes. Ordinary admission remains unchanged;
the new behavior requires explicit policy and this sealed host release.

Release `2026.11.28.3` seals the split Canary QA clone qualification and
admission flow. The host capacity helper and workload assets are unchanged.
The same release seals the operator wrapper for exact allowlisted QA clones.

Release 2026.11.29.1 preserves the preceding bundle behavior except that the host wake proxy advertises closure for one-request HTTP responses.

Release `2026.11.29.2` seals the Hermes guest gateway reconnect fix. The host wake proxy and admission helper are unchanged.

Release `2026.11.29.3` seals the stock Ubuntu Jammy guest-agent package bootstrap fix. The host wake proxy, admission helper, and guest runtime assets are unchanged.

Release `2026.11.30.1` seals guest runtime performance improvements in `hivra-chat/server.js`, `hivra-chat/chat-runs.cjs`, `hivra-chat/guarded-files.cjs`, and `local-browser-keeper.py` (head-only cached session title scanning, cached run metadata and throttled stream reconciliation, sized file read buffers, and bounded Chromium disk cache). The host wake proxy and admission helper are unchanged.

Release `2026.12.01.1` seals launch and provisioning speed improvements in `provision-claude-code-box.sh`, `hivra-catalog-app.py`, `hivra-install-agent.py`, `hivra-provision-on-host.sh`, and `hivra-chat/server.js` (standalone access base and parallel binary downloads for non-CLI runtimes, single-pass Docker/Compose apt installs with fresh-list reuse, concurrent multi-service Docker pulls, overlapped Cloudflare tunnel registration during catalog app install, compressed tar bundle handoff, and faster readiness polling). The host wake proxy and admission helper are unchanged.

Release `2026.12.01.2` seals dependency CVE overrides in `deepseek-harness/package.json` and compacted `deepseek-harness/package-lock.json` (clearing all 53 reported OSV vulnerabilities while staying under the 2 MiB guest bundle cap). The host wake proxy, admission helper, and other guest runtime assets are unchanged.

Release `2026.12.02.1` collapses sequential `qm set` calls, adds verified LVM-thin base-template linked clones, signed host-to-dashboard progress/ready push callbacks, automatic Docker `max-concurrent-downloads: 10` and host registry-mirror detection, and the `universal-base` baked-image fast path.

Release `2026.12.02.2` switches signed host-to-dashboard progress/ready push callbacks to `X-Hivra-Callback-Token` so Clerk Bearer JWT middleware never intercepts callback tokens.

Release `2026.12.02.3` widens the guest loopback catalog-app port range from `3200..3999` to `3200..4999` in `hivra-catalog-app.py` and `hivra-chat/server.js` so the universal catalog scales cleanly past 1,000 verified apps.

Release `2026.12.02.4` hardens guest direct sign-in password hashing to salted `scrypt` (refusing legacy unsalted SHA-256 records), replaces `bearerAuthed` regex matching with linear parsing, and uses static terminal-session patterns and HTML5 script end-tag matching in `hivra-chat/server.js`.

Release `2026.12.03.1` blocks all `*.env` secret files in `hivra-chat/guarded-files.cjs` and passes non-image Codex attachments via the prompt preamble instead of `-i` in `hivra-chat/server.js`.

Release `2026.12.03.2` adds bounded `userns` seccomp profile and `shmSizeMb` support to `hivra-catalog-app.py` for containerized Electron/Chromium sandboxes, and narrows catalog-app `/api/login` gateway reservations in `hivra-chat/server.js` to exact `/api/login/status` and `/api/login/complete` so catalog apps own `/api/login/*` endpoints.

Release `2026.12.07.1` seals the `cross-spawn` `7.1.2` dependency security override in `deepseek-harness/package.json` and compacted `deepseek-harness/package-lock.json` (clearing `GHSA-w3gc-668g-rf8f` / `CVE-2026-137197` while keeping the bundle under the 2 MiB guest delivery cap). The host wake proxy, admission helper, and other guest runtime assets are unchanged.

Release `2026.12.12.1` disables pooled HTTP keep-alive reuse in `hivra-chat/server.js` `proxyHttp` to eliminate loopback `ECONNRESET` 503s against short-keep-alive backends, and runs `hermes update --yes` inside the agent user's systemd session with a post-upgrade `hermes gateway restart` in `hivra-agent-app-update.sh`.

Release `2026.12.13.1` partitions the managed Ubuntu desktop session cookie for cross-site embedding and restricts media requests to the guest origin.

Release `2026.12.16.1` routes Agent Zero's built-in desktop Xpra session (`/desktop/session/agent-zero-desktop`) and virtual desktop control endpoints (`/desktop/resize`, `/desktop/health`) through the authenticated native Agent Zero gateway instead of Hivra's full-computer remote-desktop broker.

Release `2026.12.16.2` generalizes Agent Zero's virtual desktop session routing to all canonical `/desktop/session/<token>` Xpra sessions, adds automatic one-time re-login when Agent Zero's `VirtualDesktopGateway` returns 401 for a stale session or when a virtual desktop WebSocket reconnects to a cold gateway, exposes `/usr/extensions/webui/` in `nativeStatic`, and returns a direct 401 without redirect loops on cross-site `GET /desktop/resize` navigations.

Release `2026.12.17.1` hardens the guest gateway across all runtimes: eliminates the cookie-scrubber whitespace parser differential, gates `/desktop` broker routing to desktop-enabled runtimes, requires same-box HTTPS `Referer` and canonical paths for Aeon/OpenClaw/Agent Zero re-homing, enforces exact mount boundaries and `AGENT_KIND` checks across HTTP and WebSocket routes, fixes Hermes Webapp post-restart re-pinning, Hermes Desktop file-download token handling, update-lock enforcement on `/hermes-sign-in`, and foreign-`Origin` forwarding, restores WebSocket header parity for catalog apps and Nuphos plus root-served OpenClaw WebSockets, protects additional `.hivra` credential files in `guarded-files.cjs`, and handles malformed percent-encoding and aborted SSE streams cleanly.

Release `2026.12.17.2` hardens guest updaters, sidecars, and gateway handlers: replaces symlink-following root reads in `hivra-surface-watchdog.py` and `hivra-agent-cli-update.sh` with `O_NOFOLLOW` `dir_fd` / user-dropped bounded reads and strict watchdog key validation, pins `hivra-guest-runtime-update.sh` privileged branches to the root-owned systemd unit `HIVRA_AGENT_KIND` while preserving `root:root 0644` ownership and atomic `dir_fd` watchdog-key staging, enforces destination-resolved symlink and full-home denylist checks in `import-state.cjs`, converts `server.js` `/login` password hashing to async `scrypt` with concurrency/close-safe rate limiting and hardens `/api/git/commit`, `/api/import/upload`, `MCP_NAME_RE`, `ck_rpc`, and `413` body limits, guards `chat-runs.cjs` `EEXIST` start races, and bounds `hivra-claude-app.py` pipe/clipboard reads.

Release `2026.12.29.1` adds opt-in encrypted workspace and zero-standing-operator-access post-bootstrap lockdown support to `hivra-provision-on-host.sh` (`HIVRA_ENCRYPTED_WORKSPACE=1` dedicated LUKS2 `scsi1` data disk with fixed-size `scsi0` OS root, headless `--vga none` / no `serial0`, stdin-only DEK delivery, post-bootstrap orchestrator SSH key burn, `qm set --delete sshkeys` + `--delete ide2`, QGA exec/file RPC blacklisting, `hivra-accessd` staging, and host-verified Ed25519 Lockdown Receipts). Legacy unencrypted launches remain unchanged when `HIVRA_ENCRYPTED_WORKSPACE` is unset.

Release `2026.12.29.2` updates `hivra-host-capacity-admission` for Canary Wave 1 `zswap` RAM overcommit: separates in-RAM `zswap` compressed pages (`/proc/meminfo` `Zswap:`/`Zswapped:`) from real NVMe disk swap and writeback (`/proc/vmstat` `zswpwb` / debugfs `written_back_pages`), accounts for proportional compressed `zswap` RAM alongside QEMU `Pss:`, and keeps fail-closed protection against any real disk swap or writeback.

Release `2027.01.02.1` hardens Hermes gateway sign-in and `/restart` recovery in `hivra-chat/server.js`: serves a bounded auto-refreshing hold/retry page back into `/hermes-sign-in` when `hermes-gateway.service` restarts or `hermes webapp` fails transiently instead of falling back to an unsigned port `9119` dashboard, adds loop-safe session-bound one-shot auto-bounce from authenticated browser HTML navigations on `/hermes` and `/hermes/` through `/hermes-sign-in`, supports loopback `/api/webapp/window-ticket` launch sign-in for port `9119` dashboard fallback without exposing `hermes-desktop-token`, scrubs internal gateway flow cookies before upstream forwarding, and exposes `hermesSurfaceEpoch` on `/api/meta` for automatic embedded tab recovery after gateway restarts.
