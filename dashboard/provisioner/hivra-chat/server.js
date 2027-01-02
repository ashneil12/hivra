// Hivra chat server — a thin frontend to an OFFICIAL agent CLI.
// Depending on AGENT_KIND it spawns the official `claude` CLI
// (`claude -p --output-format stream-json`) or the official `codex` CLI
// (`codex exec --json`) — the official product, on the user's own login — and
// streams its JSONL events straight to the browser. It does NOT use any Agent
// SDK. Native CLI login remains separate from the explicit model-provider
// settings handled below.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");
const net = require("net");
const crypto = require("crypto");
const { PROTOCOL: LLM_APPLICATION_PROTOCOL, createLlmApplicationStore, LlmApplicationError } = require("./llm-application.js");
const { createGuardedFiles, protectedPath: isProtectedFilePath } = require("./guarded-files.cjs");
const { SOURCES: A0_EDITOR_SOURCES, rewriteNativeEditorAsset } = require("./agent-zero-editor.cjs");
const IMPORTER = require("./import-state.cjs");

const PORT = process.env.HIVRA_CHAT_PORT || 8080;
const HOME = process.env.HOME || "/home/bux";
const DIR = __dirname;
const CLAUDE = process.env.CLAUDE_BIN || "/usr/bin/claude";
const CODEX = process.env.CODEX_BIN || "/home/bux/.npm-global/bin/codex";
const GH = process.env.GH_BIN || "/usr/bin/gh";
// Loopback port the Aeon dashboard (Next.js) is hosted on; we token-proxy it
// under /aeon. The Aeon dashboard has no auth of its own and drives gh + repo
// secrets, so it MUST sit behind this gate (AEON_DASHBOARD_ALLOW_ANY_HOST=1 is
// only safe because this proxy authenticates every request).
const AEON_PORT = Number(process.env.AEON_DASHBOARD_PORT) || 5555;
// The Aeon clone the box serves + the upstream template it was provisioned from.
// On GitHub connect we repoint origin (and the gh default repo) at the connected
// user's OWN fork — otherwise every gh secret/dispatch call targets the upstream
// template, which the user doesn't own → HTTP 403 on every credential save.
const AEON_DIR = process.env.AEON_DIR || (HOME + "/aeon");
const AEON_UPSTREAM = process.env.AEON_UPSTREAM || "aaronjmars/aeon";
// Loopback port the OpenClaw gateway serves its Control UI (+ WS control/RPC) on.
// Like Aeon it's a hosted web surface with no public auth of its own once on
// loopback, so it MUST sit behind this proxy's token gate. Mounted under
// /openclaw with a path strip (OpenClaw serves at root, no basePath option).
const OPENCLAW_PORT = Number(process.env.OPENCLAW_GATEWAY_PORT) || 18789;
// Loopback port the Agent Zero container publishes its web UI on (container :80 ->
// 127.0.0.1:AGENT_ZERO_PORT). Like OpenClaw it serves at ROOT (no basePath), gates
// its own web UI with a seeded basic-auth login, and MUST sit behind this token
// proxy — mounted under /agent-zero with a path strip + Referer re-home.
const AGENT_ZERO_PORT = Number(process.env.AGENT_ZERO_PORT) || 50080;
// Hermes's own browser UIs, official and unmodified. /hermes shows the Webapp:
// Hermes's Desktop workspace in a browser, which Hermes's gateway serves on
// HERMES_WEBAPP_PORT once `webapp.enabled` is on. A computer that does not serve
// it yet (set up before it, or while the gateway restarts) shows Hermes's admin
// dashboard (`hermes dashboard`, HERMES_PORT) there instead. Both know how to
// live under a path prefix, so they are mounted under /hermes with the prefix
// stripped and announced in X-Forwarded-Prefix. Both only accept a loopback
// Host/Origin and peer, so this gateway presents exactly that and is the only way in.
const HERMES_PORT = Number(process.env.HERMES_DASHBOARD_PORT) || 9119;
const HERMES_WEBAPP_PORT = Number(process.env.HERMES_WEBAPP_PORT) || 9120;
// OpenBot by CopilotKit, official and unmodified, on loopback OPENBOT_PORT. It
// has no base path, so on an OpenBot computer it is served at the ROOT of this
// origin: every path this gateway does not own goes to OpenBot, behind the same
// token gate. It runs single-user and trusts only loopback callers addressed to
// loopback, so the gateway presents OpenBot's own Host and Origin. /openbot/ is
// the entry the agent page opens: a one-time setup page for the CopilotKit
// Intelligence key OpenBot needs before it starts, then a redirect to /.
const OPENBOT_PORT = Number(process.env.OPENBOT_PORT) || 3101;
// Nuphos's official runtime, unmodified, on loopback NUPHOS_PORT. Its own
// console (password setup, "Connect to Nuphos", provider sign-in) is served at
// the ROOT of this origin behind the token gate, with this origin's own Host so
// the runtime tells Nuphos the right public address. People then chat from the
// Nuphos apps: Nuphos's servers open /acp, a WebSocket the runtime guards with
// each connected team's key, so that one upgrade passes through without the
// Hivra gate (and never carries Hivra's credentials). /nuphos/ is the entry the
// agent page opens.
const NUPHOS_PORT = Number(process.env.NUPHOS_PORT) || 3102;
// Attached mode (design 5.4): the same gateway code runs as an attached agent's
// own sandboxed instance on a computer its owner already has. Its root-written
// unit sets these; nothing in the agent's writable HOME can change them.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ATTACHED_INSTALLATION_ID = process.env.HIVRA_ATTACHED_INSTALLATION_ID || "";
const ATTACHED = ATTACHED_INSTALLATION_ID !== "";
if (ATTACHED && !UUID_RE.test(ATTACHED_INSTALLATION_ID)) throw new Error("Invalid attached installation identity");
// Which agent this box runs. Set by the provisioner via ~/.hivra/agent-kind or
// the HIVRA_AGENT_KIND env. Same server drives whichever runtime is selected.
function readAgentKind() {
  // An attached agent is Codex, pinned by its unit. Its own HOME cannot switch
  // it to another runtime or route set.
  if (ATTACHED) {
    if (process.env.HIVRA_AGENT_KIND !== "codex") throw new Error("An attached agent runs Codex only");
    return "codex";
  }
  // Root-owned native/computer services bind this gateway to their profile. A
  // writable HOME selector must not switch their authentication/routes back to
  // an agent runtime with chat or account-login surfaces.
  if (["deepseek-harness", "linux-desktop", "linux-server"].includes(process.env.HIVRA_AGENT_KIND)) {
    return process.env.HIVRA_AGENT_KIND;
  }
  try {
    const k = fs.readFileSync(path.join(HOME, ".hivra", "agent-kind"), "utf8").trim().toLowerCase();
    if (k) return k;
  } catch {}
  return (process.env.HIVRA_AGENT_KIND || "claude").toLowerCase();
}
const _agentKindRaw = readAgentKind();
const AGENT_KIND = _agentKindRaw === "codex" ? "codex"
  : _agentKindRaw === "generic" ? "generic"
  : _agentKindRaw === "aeon" ? "aeon"
  : _agentKindRaw === "openclaw" ? "openclaw"
  : _agentKindRaw === "agent-zero" ? "agent-zero"
  : _agentKindRaw === "hermes" ? "hermes"
  : _agentKindRaw === "openbot" ? "openbot"
  : _agentKindRaw === "nuphos" ? "nuphos"
  : _agentKindRaw === "catalog-app" ? "catalog-app"
  : _agentKindRaw === "deepseek-harness" ? "deepseek-harness"
  : _agentKindRaw === "linux-desktop" ? "linux-desktop"
  : _agentKindRaw === "linux-server" ? "linux-server"
  : "claude";
const COMPUTER_PROFILE = AGENT_KIND === "linux-desktop" || AGENT_KIND === "linux-server";
const configuredWorkspace = process.env.HIVRA_WORKSPACE_ROOT
  || (COMPUTER_PROFILE ? path.join(HOME, "Hivra") : HOME);
const WORKSPACE_ROOT = path.resolve(configuredWorkspace);
if (WORKSPACE_ROOT !== HOME && !WORKSPACE_ROOT.startsWith(HOME + path.sep)) {
  throw new Error("Hivra workspace must stay inside the computer owner's home");
}
const AGENT_ENV = Object.assign({}, process.env, {
  // An attached agent follows its unit's PATH (its own Codex first), never the
  // desktop owner's home directories.
  PATH: ATTACHED ? String(process.env.PATH || "/usr/bin:/bin") : "/usr/local/bin:/home/bux/.bun/bin:/home/bux/.npm-global/bin:/home/bux/.local/bin:/usr/bin:/bin",
  HOME: HOME,
  // The CLI changes version only when its owner updates it (Hivra's Update
  // button); a silent vendor self-update would swap the binary under the
  // gateway mid-life.
  DISABLE_AUTOUPDATER: "1",
});
// Where new agent sessions start. For an attached agent this is its root-owned,
// read-only starting folder, which holds the AGENTS.md Hivra wrote and the view
// of the owner's Hivra folder; the agent cannot change or hide that file there.
const AGENT_WORKDIR = ATTACHED ? path.resolve(process.env.HIVRA_AGENT_WORKDIR || "") : HOME;
if (ATTACHED && AGENT_WORKDIR !== "/var/lib/hivra/agent-views/" + ATTACHED_INSTALLATION_ID) {
  throw new Error("An attached agent starts only in its own root-owned folder");
}
// Codex 0.149.1 refuses to run when CODEX_HOME does not exist, and a freshly
// staged home has none (found on real Ubuntu 22.04 and 24.04 VMs). The instance
// runs as the agent, so it creates its own folder in its own home.
if (ATTACHED) {
  const codexHome = path.resolve(String(process.env.CODEX_HOME || ""));
  if (codexHome !== path.join(HOME, ".codex")) throw new Error("An attached agent keeps Codex's state in its own home");
  try { fs.mkdirSync(codexHome, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
}
const CLAUDE_ENV = AGENT_ENV; // back-compat alias used by the claude login handlers

// The installed agent CLI version, reported on /api/meta so the dashboard can
// show it to the owner (Hivra pins no CLI version). Probed at
// start and again whenever the binary changes on disk (hivra-agent-cli-update
// swaps it in place); the field is omitted until the first probe finishes and
// the version is null when it failed. The updater's progress rides along. Only
// an authenticated caller (the dashboard's bearer) sees it.
const AGENT_CLI = AGENT_KIND === "claude" ? { name: "claude-code", bin: CLAUDE }
  : AGENT_KIND === "codex" ? { name: "codex", bin: CODEX } : null;
const AGENT_CLI_LOCK = process.env.HIVRA_AGENT_CLI_LOCK || "/run/hivra-agent-cli-update.lock";
const AGENT_CLI_STATUS = process.env.HIVRA_AGENT_CLI_STATUS || "/var/lib/hivra/agent-cli-update.json";
const AGENT_CLI_UPDATE_STATES = new Set(["downloading", "waiting", "installing", "done", "deferred", "rolled_back", "failed"]);
let agentCliVersion;
let agentCliProbedKey = null;
let agentCliProbing = false;
function agentCliBinaryKey() {
  try { const st = fs.statSync(AGENT_CLI.bin); return st.ino + ":" + st.size + ":" + st.mtimeMs; } catch { return "missing"; }
}
function probeAgentCli() {
  if (!AGENT_CLI || agentCliProbing) return;
  const key = agentCliBinaryKey();
  if (key === agentCliProbedKey) return;
  agentCliProbing = true;
  const done = (version, detail) => {
    agentCliProbing = false;
    agentCliProbedKey = key;
    agentCliVersion = version;
    if (!version) console.warn("hivra-chat: " + AGENT_CLI.name + " --version failed: " + detail);
  };
  try {
    execFile(AGENT_CLI.bin, ["--version"], { env: AGENT_ENV, cwd: HOME, timeout: 15000 }, (err, stdout) => {
      const match = !err && /\b(\d+\.\d+\.\d+)\b/.exec(String(stdout || ""));
      done(match ? match[1] : null, err ? (err.code || err.message) : "no version in output");
    });
  } catch (error) {
    done(null, (error && error.message) || String(error));
  }
}
probeAgentCli();
function agentCliReport() {
  if (!AGENT_CLI) return null;
  probeAgentCli();
  if (agentCliVersion === undefined) return null;
  const report = { name: AGENT_CLI.name, version: agentCliVersion };
  try {
    const status = JSON.parse(fs.readFileSync(AGENT_CLI_STATUS, "utf8"));
    if (status && status.name === AGENT_CLI.name && AGENT_CLI_UPDATE_STATES.has(status.state)
      && status.to === "latest") {
      report.update = { state: status.state, target: status.to, updatedAt: typeof status.updatedAt === "string" ? status.updatedAt : null,
        ...(typeof status.reason === "string" && /^[a-z_]{1,40}$/.test(status.reason) ? { reason: status.reason } : {}) };
    }
  } catch {}
  return report;
}
// While hivra-agent-cli-update swaps the CLI package it holds new chat runs
// back (a run started mid-swap would find a half-installed binary). A lock left
// by a crashed updater stops counting after 30 minutes.
function agentCliUpdateRefusal() {
  if (!AGENT_CLI) return null;
  try {
    if (Date.now() - fs.statSync(AGENT_CLI_LOCK).mtimeMs < 30 * 60 * 1000) {
      return { code: "agent_updating", status: 503, message: "The agent is being updated to a new version. Send your message again in a minute." };
    }
  } catch {}
  return null;
}

// The hosted agent app (the Aeon dashboard, OpenClaw, Agent Zero) and the
// version of it this computer runs, reported on /api/meta (authenticated
// callers only) so the dashboard can show it to the owner. Hivra pins no app
// version: hivra-agent-app-update moves it to upstream's newest release when
// the owner presses Update; it
// reads `activity` (when the app was last used through this gateway and how
// many of its WebSockets are open) to wait until nobody is using it, and while
// it swaps the app it holds the app's surface here with the lock file. OpenClaw
// is asked for its version like the CLIs (the agent's user owns its npm
// prefix); Aeon's dashboard build and Agent Zero's image are only ever changed
// by root, which records them in a root-owned file.
const CATALOG_APP_META_FILE = process.env.HIVRA_CATALOG_APP_META || "/etc/hivra/catalog-app.json";
function readCatalogAppMeta() {
  if (AGENT_KIND !== "catalog-app") return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CATALOG_APP_META_FILE, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.appId !== "string" || !/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(raw.appId)) return null;
    const hostPort = Number.isInteger(raw.hostPort) && raw.hostPort >= 3200 && raw.hostPort <= 4999 ? raw.hostPort : null;
    const healthPath = typeof raw.healthPath === "string" && raw.healthPath.startsWith("/") ? raw.healthPath : "/";
    const proxyMode = raw.proxyMode === "loopback-origin" ? "loopback-origin" : "standard";
    return {
      appId: raw.appId,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.appId,
      kind: raw.kind === "cli-web" ? "cli-web" : raw.kind === "docker-stack" ? "docker-stack" : "docker-web",
      hostPort,
      healthPath,
      proxyMode,
      cliChat: raw.cliChat && typeof raw.cliChat === "object" ? raw.cliChat : null,
    };
  } catch {
    return null;
  }
}
const CATALOG_APP = readCatalogAppMeta();
const CATALOG_APP_VERSION_RE = /^(?:sha256:[0-9a-f]{64}|v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[A-Za-z0-9._-]{1,32})?|latest)$/;
const AGENT_APP = AGENT_KIND === "aeon" ? { name: "aeon", label: "Aeon", ports: [AEON_PORT] }
  : AGENT_KIND === "openclaw" ? { name: "openclaw", label: "OpenClaw", ports: [OPENCLAW_PORT] }
  : AGENT_KIND === "agent-zero" ? { name: "agent-zero", label: "Agent Zero", ports: [AGENT_ZERO_PORT] }
  : AGENT_KIND === "hermes" ? { name: "hermes", label: "Hermes", ports: [HERMES_PORT, HERMES_WEBAPP_PORT] }
  : AGENT_KIND === "openbot" ? { name: "openbot", label: "OpenBot", ports: [OPENBOT_PORT] }
  : AGENT_KIND === "nuphos" ? { name: "nuphos", label: "Nuphos", ports: [NUPHOS_PORT] }
  : AGENT_KIND === "catalog-app" && CATALOG_APP ? { name: CATALOG_APP.appId, label: CATALOG_APP.name, ports: CATALOG_APP.hostPort ? [CATALOG_APP.hostPort] : [] } : null;
const AGENT_APP_RECORD = process.env.HIVRA_AGENT_APP_RECORD || "/var/lib/hivra/agent-app.json";
const AGENT_APP_STATUS = process.env.HIVRA_AGENT_APP_STATUS || "/var/lib/hivra/agent-app-update.json";
const AGENT_APP_LOCK = process.env.HIVRA_AGENT_APP_LOCK || "/run/hivra-agent-app-update.lock";
const OPENCLAW_BIN = process.env.OPENCLAW_BIN || "/home/bux/.npm-global/bin/openclaw";
const HERMES_BIN = process.env.HERMES_BIN || "/home/bux/.local/bin/hermes";
const AGENT_APP_VERSION = Object.assign(
  { aeon: /^[0-9a-f]{40}$/, openclaw: /^\d{1,6}\.\d{1,6}\.\d{1,6}$/, "agent-zero": /^sha256:[0-9a-f]{64}$/, hermes: /^\d{1,6}\.\d{1,6}\.\d{1,6}$/, openbot: /^\d{1,6}\.\d{1,6}\.\d{1,6}$/, nuphos: /^\d{1,6}\.\d{1,6}\.\d{1,6}$/ },
  CATALOG_APP ? { [CATALOG_APP.appId]: CATALOG_APP_VERSION_RE } : {},
);
// What an update status may name as its target: always the word "latest",
// since every update goes to whatever upstream publishes as newest.
const AGENT_APP_TARGET = /^latest$/;
// A gateway start counts as use: nothing is known about the minutes before it.
let agentAppLastUsedAt = Date.now();
let agentAppOpenConnections = 0;
let openclawVersion;
let openclawProbedKey = null;
let openclawProbing = false;
function probeOpenclaw() {
  if (!AGENT_APP || AGENT_APP.name !== "openclaw" || openclawProbing) return;
  let key = "missing";
  try { const st = fs.statSync(OPENCLAW_BIN); key = st.ino + ":" + st.size + ":" + st.mtimeMs; } catch {}
  if (key === openclawProbedKey) return;
  openclawProbing = true;
  const done = (version, detail) => {
    openclawProbing = false;
    openclawProbedKey = key;
    openclawVersion = version;
    if (!version) console.warn("hivra-chat: openclaw --version failed: " + detail);
  };
  try {
    execFile(OPENCLAW_BIN, ["--version"], { env: AGENT_ENV, cwd: HOME, timeout: 15000 }, (err, stdout) => {
      const match = !err && /\b(\d+\.\d+\.\d+)\b/.exec(String(stdout || ""));
      done(match ? match[1] : null, err ? (err.code || err.message) : "no version in output");
    });
  } catch (error) {
    done(null, (error && error.message) || String(error));
  }
}
probeOpenclaw();
// Hermes updates itself (the owner runs `hermes update` in Terminal or uses the
// Update button), so its version is asked of Hermes, not read from a record:
// again at most every ten minutes, and sooner once the updater has written its
// record or status.
let hermesVersion;
let hermesProbedKey = null;
let hermesProbing = false;
function fileStamp(file) {
  try { return String(fs.statSync(file).mtimeMs); } catch { return "-"; }
}
function probeHermes() {
  if (!AGENT_APP || AGENT_APP.name !== "hermes" || hermesProbing) return;
  const key = Math.floor(Date.now() / 600000) + ":" + fileStamp(AGENT_APP_RECORD) + ":" + fileStamp(AGENT_APP_STATUS);
  if (key === hermesProbedKey) return;
  hermesProbing = true;
  const done = (version, detail) => {
    hermesProbing = false;
    hermesProbedKey = key;
    hermesVersion = version;
    if (!version) console.warn("hivra-chat: hermes --version failed: " + detail);
  };
  try {
    execFile(HERMES_BIN, ["--version"], { env: AGENT_ENV, cwd: HOME, timeout: 30000 }, (err, stdout) => {
      const match = !err && /(?:^|[^\d.])(\d+\.\d+\.\d+)/.exec(String(stdout || "").split("\n", 1)[0]);
      done(match ? match[1] : null, err ? (err.code || err.message) : "no version in output");
    });
  } catch (error) {
    done(null, (error && error.message) || String(error));
  }
}
probeHermes();
function readSmallJson(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const buffer = Buffer.alloc(4096);
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return JSON.parse(buffer.subarray(0, size).toString("utf8"));
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
function agentAppReport() {
  if (!AGENT_APP) return null;
  const pattern = AGENT_APP_VERSION[AGENT_APP.name];
  const targetPattern = AGENT_APP_TARGET;
  let version = null;
  const activity = { lastUsedAt: new Date(agentAppLastUsedAt).toISOString(), openConnections: agentAppOpenConnections };
  if (AGENT_APP.name === "openclaw") {
    probeOpenclaw();
    // Until the first probe after this gateway started has finished.
    if (openclawVersion === undefined) return { name: AGENT_APP.name, checking: true, activity };
    version = openclawVersion;
  } else if (AGENT_APP.name === "hermes") {
    probeHermes();
    if (hermesVersion === undefined) return { name: AGENT_APP.name, checking: true, activity };
    version = hermesVersion;
  } else {
    const record = readSmallJson(AGENT_APP_RECORD);
    if (record && record.name === AGENT_APP.name && typeof record.version === "string" && pattern.test(record.version)) version = record.version;
  }
  const report = { name: AGENT_APP.name, version, activity };
  const status = readSmallJson(AGENT_APP_STATUS);
  if (status && status.name === AGENT_APP.name && AGENT_CLI_UPDATE_STATES.has(status.state)
    && typeof status.to === "string" && targetPattern.test(status.to)) {
    report.update = { state: status.state, target: status.to, updatedAt: typeof status.updatedAt === "string" ? status.updatedAt : null,
      ...(typeof status.reason === "string" && /^[a-z_]{1,40}$/.test(status.reason) ? { reason: status.reason } : {}) };
  }
  return report;
}
// The surface watchdog's receipts, served at GET /api/surface-watchdog for the
// dashboard sweep. It answers what the box-side watchdog probed through the
// real user path, which service it restarted and which units keep failing —
// allow-listed fields only, never log lines or command output.
const SURFACE_WATCHDOG_DIR = process.env.HIVRA_SURFACE_WATCHDOG_DIR || "/var/lib/hivra/surface-watchdog";
const hermesProxyFailures = [];
function surfaceWatchdogReport() {
  const state = readSmallJson(path.join(SURFACE_WATCHDOG_DIR, "state.json"));
  if ((!state || typeof state !== "object") && !hermesProxyFailures.length) return null;
  const events = [];
  try {
    const fd = fs.openSync(path.join(SURFACE_WATCHDOG_DIR, "events.jsonl"), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const buffer = Buffer.alloc(65536);
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      for (const line of buffer.subarray(0, size).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e && typeof e === "object" && typeof e.id === "string" && /^e\d+-\d{1,12}$/.test(e.id)
            && typeof e.type === "string" && /^[a-z_]{1,40}$/.test(e.type)) {
            events.push({ id: e.id, at: typeof e.at === "string" ? e.at.slice(0, 40) : null, type: e.type,
              ...(typeof e.unit === "string" ? { unit: e.unit.slice(0, 128) } : {}),
              ...(typeof e.kind === "string" ? { kind: e.kind.slice(0, 40) } : {}),
              ...(typeof e.reason === "string" ? { reason: e.reason.slice(0, 200) } : {}),
              ...(typeof e.ok === "boolean" ? { ok: e.ok } : {}),
              ...(Number.isInteger(e.downForS) ? { downForS: e.downForS } : {}),
              ...(Number.isInteger(e.nRestarts) ? { nRestarts: e.nRestarts } : {}),
              ...(Number.isInteger(e.attempt) ? { attempt: e.attempt } : {}),
              ...(Number.isInteger(e.restarts) ? { restarts: e.restarts } : {}) });
          }
        } catch {}
        if (events.length >= 50) break;
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  const surface = state?.surface && typeof state.surface === "object" ? state.surface : {};
  return { ok: true, agentKind: typeof state?.agentKind === "string" ? state.agentKind : AGENT_KIND,
    updatedAt: typeof state?.updatedAt === "string" ? state.updatedAt : null,
    surface: { status: typeof surface.status === "string" ? surface.status.slice(0, 32) : null,
      reason: typeof surface.reason === "string" ? surface.reason.slice(0, 200) : null,
      restarts: Number.isInteger(surface.restarts) ? surface.restarts : 0 },
    events, ...(hermesProxyFailures.length ? { proxyEvents: hermesProxyFailures } : {}) };
}

// While hivra-agent-app-update swaps the app it holds the app's surface (a
// request mid-swap would reach a stopped or half-started app). A lock left by
// a crashed updater stops counting after 30 minutes.
function agentAppUpdating() {
  try { return Date.now() - fs.statSync(AGENT_APP_LOCK).mtimeMs < 30 * 60 * 1000; } catch { return false; }
}
function isAgentAppPort(port) {
  return Boolean(AGENT_APP && AGENT_APP.ports.includes(port));
}
function agentAppHoldPage(req, res, hermesReason = null, port = null, extraCookies = []) {
  const accept = String(req.headers.accept || "");
  const isHtml = accept.includes("text/html") || String(req.headers["sec-fetch-mode"] || "").trim().toLowerCase() === "navigate";
  const reqPath = String(req.url || "").split("?", 1)[0];
  const isHermesNavPath = req.method === "GET"
    && (hermesEntry(reqPath) || reqPath === HERMES_MOUNT + "/webapp/launch" || reqPath === HERMES_SIGN_IN);
  const hermesSignInRetry = Boolean(hermesReason && hermesReason !== "update_lock" && isHermesNavPath);
  const hermesUpdateSignInRetry = Boolean(
    hermesReason === "update_lock" && req.method === "GET"
    && (hermesEntry(reqPath) || reqPath === HERMES_MOUNT + "/webapp/launch")
  );
  const retryAfter = hermesSignInRetry ? "3" : "15";
  const headers = {
    "Content-Type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Retry-After": retryAfter,
  };
  if (hermesReason) {
    headers["Referrer-Policy"] = "no-referrer";
    headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'";
  }
  if (extraCookies && extraCookies.length) {
    for (const cookie of extraCookies) appendSetCookieHeader(headers, cookie);
  }
  const message = hermesReason ? hermesUnavailable(req, hermesReason, port) : AGENT_APP.label + " is being updated. It will be back in a minute.";
  if (hermesReason) headers["X-Hivra-Hermes-Unavailable"] = hermesReason;
  res.writeHead(503, headers);
  res.end(isHtml
    ? hermesSignInRetry
      ? "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"3;url=" + HERMES_SIGN_IN + "\"><title>Reconnecting to Hermes</title><p style=\"font:15px system-ui;margin:2em\">Hermes is restarting. Reconnecting automatically&hellip; <a href=\"" + HERMES_SIGN_IN + "\">Retry now</a></p>"
      : hermesUpdateSignInRetry
        ? "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"15;url=" + HERMES_SIGN_IN + "\"><title>Updating</title><p style=\"font:15px system-ui;margin:2em\">" + message + "</p>"
        : "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"15\"><title>Updating</title><p style=\"font:15px system-ui;margin:2em\">" + message + "</p>"
    : message);
}
// The box's own surface watchdog probes the app through this gate on every
// tick. Counting it as use keeps the app "in use" forever, so a managed
// update would never reach its idle window. The proof it is the watchdog and
// not proxied remote traffic (which also arrives on loopback) is a shared
// secret in the agent home: only root (the watchdog) and bux (this gateway)
// can read it. Absent key file -> no request is ever exempted.
let surfaceWatchdogSecret;
function surfaceWatchdogKey() {
  if (surfaceWatchdogSecret === undefined || surfaceWatchdogSecret === null) {
    try { surfaceWatchdogSecret = fs.readFileSync(path.join(HOME, ".hivra", "surface-watchdog-key"), "utf8").trim() || null; }
    catch { surfaceWatchdogSecret = null; }
  }
  return surfaceWatchdogSecret;
}
function surfaceWatchdogProbe(req) {
  const key = surfaceWatchdogKey();
  const remote = String((req.socket && req.socket.remoteAddress) || "");
  if (!key || (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1")) return false;
  const sent = Buffer.from(String(req.headers["x-hivra-surface-watchdog"] || ""));
  return sent.length === Buffer.byteLength(key) && crypto.timingSafeEqual(sent, Buffer.from(key));
}
// Counts an authenticated request to the app as use (a refused one too: the
// updater then backs off) and answers it while the app is being swapped.
// Returns true when it answered.
function agentAppHold(req, res, hermesReason = null, extraCookies = []) {
  if (!surfaceWatchdogProbe(req)) agentAppLastUsedAt = Date.now();
  if (!agentAppUpdating()) return false;
  const cookies = typeof extraCookies === "function" ? extraCookies() : extraCookies;
  agentAppHoldPage(req, res, hermesReason, null, cookies);
  return true;
}

// Per-box Bankr wallet credentials. The dashboard provisions the wallet LAZILY
// (user clicks "Create wallet") and SSH-writes ~/.hivra/bankr.env (0600, KEY=VALUE);
// each chat spawn re-reads it so a wallet created mid-life applies on the NEXT
// turn with no service restart — same contract as ~/.hivra/agent-model. Only the
// agent CLI turn gets these (helper/git/mcp spawns don't need wallet creds).
function readBankrEnv() {
  const out = {};
  try {
    const raw = fs.readFileSync(path.join(HOME, ".hivra", "bankr.env"), "utf8");
    for (const line of raw.split("\n")) {
      const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
  } catch {}
  return out;
}
function chatSpawnEnv() {
  const bankr = readBankrEnv();
  return Object.keys(bankr).length ? Object.assign({}, AGENT_ENV, bankr) : AGENT_ENV;
}

// Box API token gating every stateful endpoint and proxied access surface.
// The long-lived bearer is accepted only in an Authorization header or in the
// body of the dedicated bootstrap POST. It must never appear in a URL, cookie,
// redirect, access log, or browser history.
function readApiToken() {
  // An attached instance reads its token from the root-owned attachment folder;
  // a file in its own HOME is the agent's to replace.
  const file = ATTACHED ? String(process.env.HIVRA_API_TOKEN_FILE || "") : path.join(HOME, ".hivra", "api-token");
  if (ATTACHED && file !== "/etc/hivra/attachments/" + ATTACHED_INSTALLATION_ID + "/instance-token") return "";
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
}
const API_TOKEN = readApiToken();
if (!/^[a-f0-9]{64}$/.test(API_TOKEN)) {
  throw new Error("Hivra box API token is missing or invalid; refusing to start an unauthenticated access gateway");
}
// __Host- prevents a sibling/subdomain from planting a broader-scope cookie.
// Secure + Path=/ + no Domain below are required by the prefix contract.
const AUTH_COOKIE = "__Host-hivra_auth";
const HERMES_LAND_COOKIE = "__Host-hivra_hermes_land";
const HERMES_LAUNCH_COOKIE = "__Host-hivra_hermes_launch";
const HERMES_ENTRY_COOKIE = "__Host-hivra_hermes_entry";
const GATEWAY_COOKIES = new Set([AUTH_COOKIE, HERMES_LAND_COOKIE, HERMES_LAUNCH_COOKIE, HERMES_ENTRY_COOKIE]);
const AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const AUTH_SESSION_SECRET = /^[a-f0-9]{64}$/;
// sha256(session secret) -> expiry (ms). The cookie value itself is never kept.
const AUTH_SESSIONS = new Map();

// ---- Surface sign-in store ----
// Surface sign-ins must outlive the gateway process: a runtime update, crash
// or reboot would otherwise sign every embedded terminal, browser and native
// interface out, and the computer's own chat page cannot sign itself in again.
// AUTH_SESSIONS stays the only authority on the request path (the DeepSeek
// broker re-checks it every second); every change to it is written, before the
// cookie is handed out, to ~/.hivra/surface-sessions.json: owner-only 0600,
// replaced atomically, never read or written through a symlink, pruned and
// bounded. The file holds only digests of the 256-bit secrets and their expiry.
// It is bound to this computer's API token, so rotating the token signs every
// surface out. The agent runs as the same user and can read that token anyway,
// so the file grants it nothing new; its entries are validated regardless.
//
// The store's random epoch is the public /api/meta `bootId`. It changes only
// when sign-ins were lost (no store yet, or one that is unreadable, corrupt,
// bound to another token or cannot be kept up to date), which is exactly when
// the dashboard must sign its frames in again. An ordinary restart keeps both
// the epoch and every live surface.
const AUTH_STORE_FILE = path.join(HOME, ".hivra", "surface-sessions.json");
const AUTH_STORE_VERSION = 1;
const AUTH_STORE_MAX_SESSIONS = 1024;
const AUTH_STORE_MAX_BYTES = 256 * 1024;
const AUTH_STORE_EPOCH = /^[a-f0-9]{32}$/;
const AUTH_STORE_BINDING = crypto.createHmac("sha256", API_TOKEN).update("hivra-surface-sessions-v1").digest("hex");
function authSessionDigest(session) {
  return crypto.createHash("sha256").update(session).digest("hex");
}
function authStoreWarn(message) {
  try { console.error("surface sign-in store: " + message); } catch {}
}
// The store lives only in a real directory owned by this user that nobody else
// can write to; anything else keeps sign-ins in memory for this process.
function authStoreDirectoryTrusted() {
  if (typeof process.getuid !== "function") return false;
  try {
    const stat = fs.lstatSync(path.dirname(AUTH_STORE_FILE));
    return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
  } catch {
    return false;
  }
}
// A trustworthy store, or null. Expired entries are dropped; an entry that is
// malformed, duplicated or outlives a fresh sign-in (with a small allowance for
// clock steps) makes the whole file untrusted, because a surface signed in with
// it would otherwise fail without the epoch telling the dashboard.
function readAuthStore(now) {
  if (!authStoreDirectoryTrusted()) return null;
  let fd = null;
  try {
    fd = fs.openSync(AUTH_STORE_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > AUTH_STORE_MAX_BYTES) {
      authStoreWarn("starting a new store: the saved one is not a private regular file of this user, or is too large");
      return null;
    }
    const raw = fs.readFileSync(fd);
    if (raw.length > AUTH_STORE_MAX_BYTES) throw new Error("store too large");
    const doc = JSON.parse(raw.toString("utf8"));
    if (!doc || typeof doc !== "object" || doc.v !== AUTH_STORE_VERSION || typeof doc.epoch !== "string" || !AUTH_STORE_EPOCH.test(doc.epoch)
      || !Array.isArray(doc.sessions) || doc.sessions.length > AUTH_STORE_MAX_SESSIONS) {
      throw new Error("unrecognised store");
    }
    // Written for another API token: every sign-in in it is revoked.
    if (typeof doc.binding !== "string" || !safeEq(doc.binding, AUTH_STORE_BINDING)) {
      authStoreWarn("starting a new store: the API token changed, so every saved sign-in is revoked");
      return null;
    }
    const sessions = new Map();
    for (const entry of doc.sessions) {
      const digest = entry && entry.h, expiresAt = entry && entry.e;
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || sessions.has(digest)
        || !Number.isSafeInteger(expiresAt) || expiresAt > now + AUTH_SESSION_TTL_MS + 5 * 60 * 1000) {
        throw new Error("invalid session entry");
      }
      if (expiresAt > now) sessions.set(digest, Math.min(expiresAt, now + AUTH_SESSION_TTL_MS));
    }
    return { epoch: doc.epoch, sessions };
  } catch (error) {
    if (!error || error.code !== "ENOENT") authStoreWarn("starting a new store: " + ((error && (error.code || error.message)) || "unreadable"));
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}
// Replace the store with the current sign-ins: an exclusive owner-only temp
// file, flushed, renamed over the store (a rename replaces a planted symlink,
// it never writes through one) and the directory flushed, so the file a later
// process finds is never older than a cookie already handed out.
function writeAuthStore() {
  if (!authStoreDirectoryTrusted()) return false;
  const directory = path.dirname(AUTH_STORE_FILE);
  const temp = path.join(directory, ".surface-sessions." + crypto.randomBytes(8).toString("hex") + ".tmp");
  let fd = null;
  try {
    const sessions = [];
    for (const [h, e] of AUTH_SESSIONS) sessions.push({ h, e });
    const body = JSON.stringify({ v: AUTH_STORE_VERSION, binding: AUTH_STORE_BINDING, epoch: authStoreEpoch, sessions });
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, AUTH_STORE_FILE);
    try {
      const dirFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {}
    return true;
  } catch (error) {
    authStoreWarn("cannot save sign-ins: " + ((error && (error.code || error.message)) || "write failed"));
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(temp); } catch {}
    return false;
  }
}
// Whether a later process could load this epoch from disk. While it can, the
// file must list exactly the sign-ins in memory.
let authStoreEpochOnDisk = false;
let authStoreEpoch = crypto.randomBytes(16).toString("hex");
function persistAuthSessions() {
  if (writeAuthStore()) { authStoreEpochOnDisk = true; return; }
  if (!authStoreEpochOnDisk) return;
  // The file now lists different sign-ins under this epoch. Remove it so the
  // next process starts a new epoch; failing that, move this process to a new
  // epoch now so the dashboard signs its frames in again (and again after the
  // next restart, which finds the old epoch). Never loops: the new epoch is
  // not on disk.
  if (authStoreDirectoryTrusted()) {
    try { fs.unlinkSync(AUTH_STORE_FILE); authStoreEpochOnDisk = false; return; } catch (error) {
      if (error && error.code === "ENOENT") { authStoreEpochOnDisk = false; return; }
    }
  }
  authStoreWarn("the saved sign-ins are stale and cannot be removed; starting a new sign-in epoch");
  authStoreEpoch = crypto.randomBytes(16).toString("hex");
  authStoreEpochOnDisk = false;
}
(function loadAuthStore() {
  const loaded = readAuthStore(Date.now());
  if (loaded) {
    authStoreEpoch = loaded.epoch;
    authStoreEpochOnDisk = true;
    for (const [digest, expiresAt] of [...loaded.sessions].sort((a, b) => a[1] - b[1])) AUTH_SESSIONS.set(digest, expiresAt);
  }
  // Save right away: prunes the file, and a fresh epoch then survives a
  // restart that happens before the first sign-in.
  persistAuthSessions();
  if (!authStoreEpochOnDisk) authStoreWarn("cannot keep sign-ins in " + AUTH_STORE_FILE + "; surfaces sign in again after this gateway restarts");
})();
function cookieVal(req, name) {
  const raw = String(req.headers["cookie"] || "");
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    const i = trimmed.indexOf("=");
    if (i > 0 && trimmed.slice(0, i) === name) return trimmed.slice(i + 1).trim();
  }
  return "";
}
function stripAuthCookieHeader(raw) {
  return String(raw || "").split(";").map(part => part.trim()).filter(part => {
    if (!part) return false;
    const i = part.indexOf("=");
    return !GATEWAY_COOKIES.has((i >= 0 ? part.slice(0, i) : part).trim());
  }).join("; ");
}
function mountedAt(u, prefix) {
  return u === prefix || u.startsWith(prefix + "/");
}
function safeDecodeURIComponent(value) {
  try { return decodeURIComponent(value); } catch { return null; }
}
function sameBoxRefererPath(req) {
  const referer = String(req.headers["referer"] || "");
  const host = String(req.headers["host"] || "").trim().toLowerCase();
  if (!referer || !host) return "";
  try {
    const parsed = new URL(referer);
    if (parsed.protocol !== "https:" || parsed.host.toLowerCase() !== host) return "";
    return parsed.pathname;
  } catch {
    return "";
  }
}
const REHOME_RESERVED_PATHS = ["/healthz", "/auth/bootstrap", "/login", "/connect", "/desktop",
  "/terminal", "/box-terminal", "/vnc", "/workspace", "/api/meta", "/api/surface-watchdog", "/api/signin-password"];
function isRehomeReservedPath(u) {
  return REHOME_RESERVED_PATHS.some(prefix => mountedAt(u, prefix));
}
function safeEq(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
function pruneAuthSessions(now) {
  for (const [digest, expiresAt] of AUTH_SESSIONS) {
    if (expiresAt <= now) AUTH_SESSIONS.delete(digest);
  }
}
// Mints a sign-in and saves it before the caller hands the cookie out. At the
// bound the sign-in closest to expiry is revoked, and that is saved too.
function createAuthSession() {
  const now = Date.now();
  pruneAuthSessions(now);
  while (AUTH_SESSIONS.size >= AUTH_STORE_MAX_SESSIONS) {
    let oldest = null;
    for (const [digest, expiresAt] of AUTH_SESSIONS) {
      if (oldest === null || expiresAt < AUTH_SESSIONS.get(oldest)) oldest = digest;
    }
    AUTH_SESSIONS.delete(oldest);
  }
  const session = crypto.randomBytes(32).toString("hex");
  AUTH_SESSIONS.set(authSessionDigest(session), now + AUTH_SESSION_TTL_MS);
  persistAuthSessions();
  return session;
}
const AUTH_ROTATED_FROM = new Map();
const AUTH_ROTATED_TTL_MS = 5000;
const AUTH_ROTATED_MAX = 16;
function reuseOrCreateAuthSession(req) {
  const now = Date.now();
  const existing = cookieVal(req, AUTH_COOKIE);
  if (existing && AUTH_SESSION_SECRET.test(existing)) {
    const digest = authSessionDigest(existing);
    const expiresAt = AUTH_SESSIONS.get(digest);
    if (expiresAt && expiresAt > now) {
      if (expiresAt <= now + Math.floor(AUTH_SESSION_TTL_MS / 2)) {
        AUTH_SESSIONS.set(digest, now + AUTH_SESSION_TTL_MS);
        persistAuthSessions();
        return { session: existing, maxAge: Math.floor(AUTH_SESSION_TTL_MS / 1000) };
      }
      return { session: existing, maxAge: Math.max(60, Math.floor((expiresAt - now) / 1000)) };
    }
    for (const [oldDigest, entry] of AUTH_ROTATED_FROM) {
      if (entry.expiresAt <= now) AUTH_ROTATED_FROM.delete(oldDigest);
    }
    const rotated = AUTH_ROTATED_FROM.get(digest);
    if (rotated && validAuthSession(rotated.session)) {
      const rotatedExpires = AUTH_SESSIONS.get(authSessionDigest(rotated.session)) || (now + AUTH_SESSION_TTL_MS);
      return { session: rotated.session, maxAge: Math.max(60, Math.floor((rotatedExpires - now) / 1000)) };
    }
    const session = createAuthSession();
    while (AUTH_ROTATED_FROM.size >= AUTH_ROTATED_MAX) {
      const oldest = AUTH_ROTATED_FROM.keys().next().value;
      if (oldest === undefined) break;
      AUTH_ROTATED_FROM.delete(oldest);
    }
    const rotatedEntry = { session, expiresAt: now + AUTH_ROTATED_TTL_MS };
    AUTH_ROTATED_FROM.set(digest, rotatedEntry);
    const cleanupTimer = setTimeout(() => {
      if (AUTH_ROTATED_FROM.get(digest) === rotatedEntry) AUTH_ROTATED_FROM.delete(digest);
    }, AUTH_ROTATED_TTL_MS);
    if (cleanupTimer && typeof cleanupTimer.unref === "function") cleanupTimer.unref();
    return { session, maxAge: Math.floor(AUTH_SESSION_TTL_MS / 1000) };
  }
  return { session: createAuthSession(), maxAge: Math.floor(AUTH_SESSION_TTL_MS / 1000) };
}
// Hot path (every proxied request, and once a second per live DeepSeek stream):
// memory only. An expiry dropped here needs no write, since every load prunes it.
function validAuthSession(session) {
  if (!session || !AUTH_SESSION_SECRET.test(session)) return false;
  const digest = authSessionDigest(session);
  const expiresAt = AUTH_SESSIONS.get(digest);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) { AUTH_SESSIONS.delete(digest); return false; }
  return true;
}
function sameBoxOrigin(req) {
  const origin = String(req.headers["origin"] || "");
  const host = String(req.headers["host"] || "").trim().toLowerCase();
  if (!origin || !host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}
function cookieAuthMayMutate(req) {
  const method = String(req.method || "GET").toUpperCase();
  const upgrade = Boolean(req.headers["upgrade"]);
  if (!upgrade && (method === "GET" || method === "HEAD" || method === "OPTIONS")) return true;
  return sameBoxOrigin(req);
}
// API fetches use the long-lived bearer header. Embedded surfaces use a
// short-lived opaque session cookie minted by POST /auth/bootstrap. Bearer
// calls are not ambient browser authority. Cookie-authenticated mutations and
// WebSocket upgrades require the box's own HTTPS Origin to prevent CSRF/CWSH;
// bootstrap is dispatched before this gate and is deliberately exempt.
function bearerAuthed(req) {
  const h = String(req.headers["authorization"] || "");
  if (h.length < 8 || h.slice(0, 6).toLowerCase() !== "bearer") return false;
  let i = 6;
  while (i < h.length && (h[i] === " " || h[i] === "\t")) i++;
  if (i === 6 || i >= h.length) return false;
  return safeEq(h.slice(i), API_TOKEN);
}
function authed(req) {
  return bearerAuthed(req) || (validAuthSession(cookieVal(req, AUTH_COOKIE)) && cookieAuthMayMutate(req));
}
// Only loaded on an explicitly installed DeepSeek guest; other runtimes retain
// their existing surface contract and do not start any additional process.
const DEEPSEEK_POLICY = AGENT_KIND === "deepseek-harness" ? require("./deepseek-harness/gateway-policy.cjs") : null;
const DEEPSEEK_CONFIG = DEEPSEEK_POLICY ? DEEPSEEK_POLICY.loadConfiguration() : null;
const DEEPSEEK_BROKER = DEEPSEEK_CONFIG ? require("./deepseek-harness/native-broker.cjs").createNativeBroker({
  publicOrigin: DEEPSEEK_CONFIG.publicOrigin,
  // A native browser session receives neither the long-lived management key
  // nor DeepSeek's private cookie. Live streams re-check this session closure.
  authorize: req => validAuthSession(cookieVal(req, AUTH_COOKIE)),
}) : null;
// Optional full-computer desktop broker. It has its own short-lived,
// owner-bound session authority; the long-lived Hivra management token is
// deliberately not an alternate login path for /desktop.
const REMOTE_DESKTOP_BROKER_PORT = process.env.HIVRA_REMOTE_DESKTOP_BROKER_PORT
  ? (() => { const p = Number(process.env.HIVRA_REMOTE_DESKTOP_BROKER_PORT); return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 0; })()
  : (AGENT_KIND === "linux-desktop" ? 8090 : 0);
const AEON_MOUNT_ENABLED = AGENT_KIND === "aeon" || Boolean(process.env.AEON_DASHBOARD_PORT);
const OPENCLAW_MOUNT_ENABLED = AGENT_KIND === "openclaw" || Boolean(process.env.OPENCLAW_GATEWAY_PORT);
const AGENT_ZERO_MOUNT_ENABLED = AGENT_KIND === "agent-zero" || Boolean(process.env.AGENT_ZERO_PORT);
function denyHtml(req, res) {
  // Callers on credential endpoints pass only res — those keep the plain 401.
  if (!res) { res = req; req = null; }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  // A browser navigation gets the sign-in page: opening the box's URL directly
  // shows the same door the dashboard opens, instead of a bare refusal. The
  // credential endpoints and non-HTML clients keep the plain 401.
  const u = req && req.url ? req.url.split("?")[0] : "";
  const navigates = req && (req.method === "GET" || req.method === "HEAD")
    && AGENT_KIND !== "catalog-app"
    && AGENT_KIND !== "deepseek-harness"
    && (/text\/html/i.test(String(req.headers.accept || "")) || String(req.headers["sec-fetch-mode"] || "") === "navigate");
  if (navigates && u !== "/login" && !u.startsWith("/connect/") && u !== "/auth/bootstrap") {
    res.writeHead(303, { Location: "/login?next=" + encodeURIComponent(req.url) });
    return res.end();
  }
  res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<body style=\"font-family:monospace;background:#0c0c0c;color:#8a8a8a;padding:28px\">401 — this box is private. Open it from your Hivra dashboard.</body>");
}

function safeBootstrapDestination(raw) {
  const destination = String(raw || "");
  if (!destination.startsWith("/") || destination.startsWith("//") || destination.includes("\\")) return null;
  if (destination.length > 4096 || /[\u0000-\u001f\u007f]/.test(destination)) return null;
  return destination;
}
function nativeBoxHome() {
  if (AGENT_KIND === "agent-zero") return "/agent-zero/";
  if (AGENT_KIND === "hermes") return "/hermes/";
  return "/";
}
function directSigninDestination(destination) {
  const target = (destination === "/" || destination === "/index.html") ? nativeBoxHome() : destination;
  return hermesEntry(target) ? HERMES_SIGN_IN : target;
}
function handleAuthBootstrap(req, res) {
  let body = ""; let tooBig = false;
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 16 * 1024) { tooBig = true; req.destroy(); }
  });
  req.on("end", () => {
    if (tooBig) return;
    const form = new URLSearchParams(body);
    const destination = safeBootstrapDestination(form.get("destination"));
    if (!destination || !safeEq(form.get("token") || "", API_TOKEN)) return denyHtml(res);
    const { session, maxAge } = reuseOrCreateAuthSession(req);
    const target = hermesEntry(destination) ? HERMES_SIGN_IN : destination;
    const cookies = [AUTH_COOKIE + "=" + session + "; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=" + maxAge];
    if (hermesEntryDestination(destination)) {
      cookies.push(hermesEntryCookieForOwner("cookie:" + authSessionDigest(session), HERMES_SIGNIN_MAX_CONCURRENT));
    }
    res.setHeader("Set-Cookie", cookies.length === 1 ? cookies[0] : cookies);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    // Opening Hermes goes through the Webapp's own sign-in (hermesSignIn).
    res.writeHead(303, { Location: target });
    res.end();
  });
}

// ---- Connect links ----
// POST /connect/grant (management bearer only, minted by the dashboard's
// "Connect app" action) registers a username+password pair whose
// sha256("user:pass") digest is kept, with its expiry and the surface it opens,
// in ~/.hivra/connect-grants.json: owner-only 0600, replaced atomically, bound
// to this computer's API token like the session store (a token rotation
// revokes every link). Neither half of a pair reaches disk, the map is pruned
// and bounded, and entries outliving the maximum lifetime make the file
// untrusted rather than quietly eternal.
// A grant redeems two ways, both minting the same ordinary surface cookie:
//   GET  /connect/<user>:<pass>          — a link an external client can open
//   POST /login  {username,password,next} — Agent Zero's own sign-in form, so a
//        remote-Instance client (the A0 desktop app) authenticates exactly as
//        it would against a self-hosted Agent Zero.
// The link/credentials are themselves the credential until their expiry:
// DELETE /connect/grant wipes them all.
const CONNECT_GRANT_FILE = path.join(HOME, ".hivra", "connect-grants.json");
const CONNECT_GRANT_VERSION = 1;
const CONNECT_GRANT_MAX = 16;
const CONNECT_GRANT_MAX_BYTES = 16 * 1024;
const CONNECT_GRANT_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CONNECT_GRANT_MIN_TTL_MS = 60 * 1000;
const CONNECT_GRANT_PASSWORD = /^[a-f0-9]{64}$/;
const CONNECT_GRANT_USERNAME = /^[A-Za-z0-9_-]{1,64}$/;
// sha256("user:pass") -> {e: expiry ms, d: destination}. Only digests persist.
const CONNECT_GRANTS = new Map();
function connectGrantDigest(username, password) {
  return crypto.createHash("sha256").update(String(username) + ":" + String(password)).digest("hex");
}
function readConnectGrants(now) {
  if (!authStoreDirectoryTrusted()) return null;
  let fd = null;
  try {
    fd = fs.openSync(CONNECT_GRANT_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > CONNECT_GRANT_MAX_BYTES) {
      authStoreWarn("connect links: the saved file is not a private regular file of this user, or is too large");
      return null;
    }
    const raw = fs.readFileSync(fd);
    if (raw.length > CONNECT_GRANT_MAX_BYTES) throw new Error("connect grant file too large");
    const doc = JSON.parse(raw.toString("utf8"));
    if (!doc || typeof doc !== "object" || doc.v !== CONNECT_GRANT_VERSION
      || !Array.isArray(doc.grants) || doc.grants.length > CONNECT_GRANT_MAX) {
      throw new Error("unrecognised connect grant store");
    }
    // Written for another API token: every link in it is revoked.
    if (typeof doc.binding !== "string" || !safeEq(doc.binding, AUTH_STORE_BINDING)) {
      authStoreWarn("connect links: the API token changed, so every saved link is revoked");
      return null;
    }
    const grants = new Map();
    for (const entry of doc.grants) {
      const digest = entry && entry.h, expiresAt = entry && entry.e, destination = entry && entry.d;
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || grants.has(digest)
        || !Number.isSafeInteger(expiresAt) || expiresAt > now + CONNECT_GRANT_MAX_TTL_MS + 5 * 60 * 1000
        || !safeBootstrapDestination(destination)) {
        throw new Error("invalid connect grant entry");
      }
      if (expiresAt > now) grants.set(digest, { e: expiresAt, d: destination });
    }
    return grants;
  } catch (error) {
    if (!error || error.code !== "ENOENT") authStoreWarn("connect links: " + ((error && (error.code || error.message)) || "unreadable"));
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}
function writeConnectGrants() {
  if (!authStoreDirectoryTrusted()) return false;
  const directory = path.dirname(CONNECT_GRANT_FILE);
  const temp = path.join(directory, ".connect-grants." + crypto.randomBytes(8).toString("hex") + ".tmp");
  let fd = null;
  try {
    const grants = [];
    for (const [h, g] of CONNECT_GRANTS) grants.push({ h, e: g.e, d: g.d });
    const body = JSON.stringify({ v: CONNECT_GRANT_VERSION, binding: AUTH_STORE_BINDING, grants });
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, CONNECT_GRANT_FILE);
    return true;
  } catch (error) {
    authStoreWarn("connect links: cannot save: " + ((error && (error.code || error.message)) || "write failed"));
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(temp); } catch {}
    return false;
  }
}
(function loadConnectGrants() {
  const loaded = readConnectGrants(Date.now());
  if (loaded) for (const [digest, g] of loaded) CONNECT_GRANTS.set(digest, g);
  if (loaded && loaded.size) writeConnectGrants();
})();
function pruneConnectGrants(now) {
  for (const [digest, g] of CONNECT_GRANTS) if (g.e <= now) CONNECT_GRANTS.delete(digest);
}
function createConnectGrant(username, password, ttlMs, destination) {
  const now = Date.now();
  pruneConnectGrants(now);
  while (CONNECT_GRANTS.size >= CONNECT_GRANT_MAX) {
    let oldest = null;
    for (const [digest, g] of CONNECT_GRANTS) {
      if (oldest === null || g.e < CONNECT_GRANTS.get(oldest).e) oldest = digest;
    }
    CONNECT_GRANTS.delete(oldest);
  }
  const expiresAt = now + ttlMs;
  CONNECT_GRANTS.set(connectGrantDigest(username, password), { e: expiresAt, d: destination });
  writeConnectGrants();
  return expiresAt;
}
// The redeeming value is a valid surface cookie for the stored destination, or
// null. Both redemption paths run through this, so expiry and the token binding
// apply identically to a shared link and to a sign-in form.
function redeemConnectGrant(username, password) {
  if (!CONNECT_GRANT_USERNAME.test(username) || !CONNECT_GRANT_PASSWORD.test(password)) return null;
  const grant = CONNECT_GRANTS.get(connectGrantDigest(username, password));
  if (!grant || grant.e <= Date.now()) return null;
  return grant.d;
}
// ---- Owner sign-in password ----
// POST /api/signin-password (management bearer only, set by the dashboard's
// "Direct sign-in" action) registers a password whose salted scrypt digest is
// kept in ~/.hivra/signin-password: owner-only 0600, replaced atomically.
// Legacy unsalted SHA-256 files are refused on startup so owners set a fresh
// salted password from the dashboard. DELETE clears it. It redeems through
// POST /login — the form GET /login serves — minting the same ordinary surface
// cookie a connect grant does.
const SIGNIN_PASSWORD_FILE = path.join(HOME, ".hivra", "signin-password");
const SIGNIN_PASSWORD_RULE = /^[\x21-\x7e]{8,128}$/;
const SIGNIN_SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
const SIGNIN_SCRYPT_PREFIX = "scrypt$N=16384,r=8,p=1$";
const SIGNIN_SCRYPT_RE = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([a-f0-9]{32})\$([a-f0-9]{64})$/;
let SIGNIN_PASSWORD_HASH = "";
function hashSigninPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(password), salt, 32, SIGNIN_SCRYPT_PARAMS).toString("hex");
  return SIGNIN_SCRYPT_PREFIX + salt.toString("hex") + "$" + derived;
}
function isValidSigninPasswordRecord(raw) {
  const m = SIGNIN_SCRYPT_RE.exec(raw);
  if (!m) return false;
  const N = Number(m[1]), r = Number(m[2]), p = Number(m[3]);
  return Number.isInteger(N) && N >= 16384 && N <= 65536 && (N & (N - 1)) === 0
    && Number.isInteger(r) && r >= 1 && r <= 8
    && Number.isInteger(p) && p >= 1 && p <= 4;
}
function verifySigninPasswordAsync(candidate, stored, done) {
  if (!stored) return done(false);
  const m = SIGNIN_SCRYPT_RE.exec(stored);
  if (!m) return done(false);
  const N = Number(m[1]), r = Number(m[2]), p = Number(m[3]);
  if (!(N >= 16384 && N <= 65536 && (N & (N - 1)) === 0 && r >= 1 && r <= 8 && p >= 1 && p <= 4)) {
    return done(false);
  }
  const salt = Buffer.from(m[4], "hex");
  crypto.scrypt(String(candidate), salt, 32, { N, r, p, maxmem: 128 * 1024 * 1024 }, (err, derived) => {
    if (err || !derived) return done(false);
    return done(safeEq(derived.toString("hex"), m[5]));
  });
}
(function loadSigninPassword() {
  if (!authStoreDirectoryTrusted()) return;
  let fd = null;
  try {
    fd = fs.openSync(SIGNIN_PASSWORD_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > 256) {
      authStoreWarn("sign-in password: the saved file is not a private regular file of this user");
      return;
    }
    const raw = fs.readFileSync(fd, "utf8").trim();
    if (/^[a-f0-9]{64}$/.test(raw)) {
      authStoreWarn("sign-in password: the saved file uses a legacy hash format; set a new direct sign-in password from the dashboard");
      return;
    }
    if (!isValidSigninPasswordRecord(raw)) { authStoreWarn("sign-in password: the saved file is not a digest"); return; }
    SIGNIN_PASSWORD_HASH = raw;
  } catch (error) {
    if (error && error.code !== "ENOENT") authStoreWarn("sign-in password: " + ((error.code || error.message) || "unreadable"));
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
})();
function writeSigninPassword() {
  if (!authStoreDirectoryTrusted()) return false;
  const directory = path.dirname(SIGNIN_PASSWORD_FILE);
  const temp = path.join(directory, ".signin-password." + crypto.randomBytes(8).toString("hex") + ".tmp");
  let fd = null;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, SIGNIN_PASSWORD_HASH + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, SIGNIN_PASSWORD_FILE);
    return true;
  } catch (error) {
    authStoreWarn("sign-in password: cannot save: " + ((error && (error.code || error.message)) || "write failed"));
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(temp); } catch {}
    return false;
  }
}
function handleSigninPasswordStatus(res) {
  return jsonRes(res, 200, { set: Boolean(SIGNIN_PASSWORD_HASH) });
}
function handleSigninPasswordSet(req, res) {
  readBody(req, (body) => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    const password = parsed && typeof parsed.password === "string" ? parsed.password : "";
    if (!SIGNIN_PASSWORD_RULE.test(password)) {
      return jsonRes(res, 400, { error: "password must be 8-128 printable characters, no spaces" });
    }
    SIGNIN_PASSWORD_HASH = hashSigninPassword(password);
    loginFails = 0;
    loginBlockedUntil = 0;
    return jsonRes(res, 200, { ok: true, set: true, persisted: writeSigninPassword() });
  });
}
function handleSigninPasswordClear(res) {
  SIGNIN_PASSWORD_HASH = "";
  try { fs.unlinkSync(SIGNIN_PASSWORD_FILE); } catch (error) {
    if (error && error.code !== "ENOENT") authStoreWarn("sign-in password: cannot remove: " + (error.code || error.message || "unwritable"));
  }
  return jsonRes(res, 200, { ok: true, set: false });
}
// A human-chosen password is guessable where a 64-hex grant is not, so failed
// sign-ins slow down. Every connection arrives through the tunnel's own
// loopback, so the delay is global rather than per-address; a real owner who
// mistypes waits a few seconds, a guessing script waits much longer.
const LOGIN_FAIL_UNIT_MS = 1500;
const LOGIN_FAIL_CAP_MS = 30000;
let loginFails = 0;
let loginBlockedUntil = 0;
let loginActive = false;
function loginPage(destination, error) {
  const notice = error ? "<p style=\"color:#c96f5f;margin:0 0 14px\">" + error + "</p>" : "";
  const hint = SIGNIN_PASSWORD_HASH || CONNECT_GRANTS.size
    ? "This computer is private. Sign in with its password."
    : "This computer is private. Set a sign-in password from your Hivra dashboard, or open it from there.";
  return "<!doctype html><body style=\"font-family:monospace;background:#0c0c0c;color:#8a8a8a;padding:28px;max-width:340px\">"
    + "<p style=\"margin:0 0 14px\">" + hint + "</p>"
    + notice
    + "<form method=\"POST\" action=\"/login\" style=\"display:flex;gap:8px\">"
    + "<input type=\"hidden\" name=\"next\" value=\"" + escapeHtml(destination) + "\">"
    + "<input name=\"password\" type=\"password\" autocomplete=\"current-password\" autofocus "
    + "style=\"flex:1;min-width:0;background:#161616;border:1px solid #333;color:#dedede;padding:9px 10px;font-family:inherit;font-size:14px\">"
    + "<button type=\"submit\" style=\"background:#dedede;border:0;color:#0c0c0c;padding:9px 14px;font-family:inherit;font-size:14px;cursor:pointer\">Sign in</button>"
    + "</form></body>";
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
}
function serveLoginPage(res, destination, error, status) {
  const target = safeBootstrapDestination(destination) || "/";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  res.writeHead(status || 200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(loginPage(target, error));
}
// GET /login — the sign-in page an unauthenticated surface navigation is sent
// to. An already signed-in browser goes straight to its destination.
function handleLoginPage(req, res, q) {
  const next = safeBootstrapDestination(q && q.get("next")) || "/";
  if (authed(req)) {
    res.setHeader("Cache-Control", "no-store");
    res.writeHead(303, { Location: directSigninDestination(next) });
    return res.end();
  }
  return serveLoginPage(res, next, null);
}
function answerConnectSession(res, destination, req = null) {
  const session = createAuthSession();
  const target = directSigninDestination(destination);
  const cookies = [AUTH_COOKIE + "=" + session + "; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=" + Math.floor(AUTH_SESSION_TTL_MS / 1000)];
  const fetchSite = req ? String(req.headers["sec-fetch-site"] || "").trim().toLowerCase() : "";
  const allowedSite = fetchSite === "same-origin" || fetchSite === "none";
  if (!allowedSite && (target === HERMES_SIGN_IN || hermesEntryDestination(destination))) {
    cookies.push(hermesEntryCookieForOwner("cookie:" + authSessionDigest(session), 1));
  }
  res.setHeader("Set-Cookie", cookies.length === 1 ? cookies[0] : cookies);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'");
  res.writeHead(303, { Location: target });
  res.end();
}
function handleConnectGrantCreate(req, res) {
  readBody(req, (body) => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    const username = parsed && typeof parsed.username === "string" ? parsed.username : "";
    const password = parsed && typeof parsed.password === "string" ? parsed.password : "";
    if (!CONNECT_GRANT_USERNAME.test(username) || !CONNECT_GRANT_PASSWORD.test(password)) {
      return jsonRes(res, 400, { error: "username must be 1-64 [A-Za-z0-9_-] and password 64 lowercase hex" });
    }
    const destination = safeBootstrapDestination(parsed && parsed.destination);
    if (!destination) return jsonRes(res, 400, { error: "unsafe destination" });
    const requested = parsed && Number(parsed.ttlMs);
    const ttlMs = Number.isSafeInteger(requested)
      ? Math.min(Math.max(requested, CONNECT_GRANT_MIN_TTL_MS), CONNECT_GRANT_MAX_TTL_MS)
      : CONNECT_GRANT_MAX_TTL_MS;
    const expiresAt = createConnectGrant(username, password, ttlMs, destination);
    return jsonRes(res, 200, { ok: true, expiresAt });
  });
}
function handleConnectGrantRevoke(res) {
  CONNECT_GRANTS.clear();
  writeConnectGrants();
  return jsonRes(res, 200, { ok: true });
}
// GET /connect/<user>:<pass> — the shareable form of a grant. The URL itself is
// the credential, so treat one like a password until it expires or is revoked.
function handleConnectRedeem(req, res, rawCode) {
  let code = "";
  try { code = decodeURIComponent(rawCode); } catch { return denyHtml(res); }
  const separator = code.indexOf(":");
  const destination = separator > 0 ? redeemConnectGrant(code.slice(0, separator), code.slice(separator + 1)) : null;
  if (!destination) return denyHtml(res);
  return answerConnectSession(res, destination, req);
}
// POST /login — Agent Zero's own sign-in form. A remote-Instance client (the
// A0 desktop app) POSTs {username, password, next} exactly as it would to a
// self-hosted Agent Zero; here the pair is checked against this box's connect
// grants instead of Agent Zero's own login, which the /agent-zero proxy logs
// into upstream already. The same endpoint serves the sign-in page GET /login
// shows: a password-only post tries the dashboard's minted username against the
// grants, then the owner's sign-in password.
function handleConnectLogin(req, res) {
  let body = ""; let tooBig = false;
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 16 * 1024) { tooBig = true; req.destroy(); }
  });
  req.on("end", () => {
    if (tooBig) return;
    let username = "", password = "", next = null;
    if (/json/i.test(String(req.headers["content-type"] || ""))) {
      try {
        const parsed = JSON.parse(body);
        username = String(parsed && parsed.username || "").trim();
        password = String(parsed && parsed.password || "");
        next = safeBootstrapDestination(parsed && parsed.next);
      } catch {}
    } else {
      const form = new URLSearchParams(body);
      username = String(form.get("username") || "").trim();
      password = String(form.get("password") || "");
      next = safeBootstrapDestination(form.get("next"));
    }
    // A failed guess delays the next answer rather than rejecting it outright:
    // a script's attempts stay throttled while a real owner who mistyped once
    // only waits a moment before the right password goes through.
    if (loginActive) {
      const retrySec = Math.max(1, Math.ceil(Math.max(loginBlockedUntil - Date.now(), LOGIN_FAIL_UNIT_MS) / 1000));
      res.setHeader("Retry-After", String(retrySec));
      return serveLoginPage(res, next || "/", "Too many sign-in attempts. Wait a moment and try again.", 429);
    }
    loginActive = true;
    let loginTimer = null;
    let finished = false;
    let verifying = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
      loginActive = false;
    };
    res.on("close", () => { if (!verifying) finish(); });
    const runAttempt = () => {
      loginTimer = null;
      if (finished || res.writableEnded || res.destroyed) return finish();
      const remaining = loginBlockedUntil - Date.now();
      if (remaining > 0) { loginTimer = setTimeout(runAttempt, remaining); return; }
      // The dashboard only ever mints the username "hivra", so a password-only
      // post still redeems a grant; an explicit different username is honoured.
      const granted = redeemConnectGrant(username || "hivra", password);
      if (granted) {
        loginFails = 0;
        loginBlockedUntil = 0;
        finish();
        // Agent Zero's own semantics: honour the form's `next` when it points at a
        // real path on this box; its default "/" (what a self-hosted A0 root would
        // be) means the surface the grant was minted for.
        return answerConnectSession(res, next && next !== "/" ? next : granted, req);
      }
      verifying = true;
      verifySigninPasswordAsync(password, SIGNIN_PASSWORD_HASH, (ok) => {
        verifying = false;
        if (ok) {
          loginFails = 0;
          loginBlockedUntil = 0;
          finish();
          if (res.writableEnded || res.destroyed) return;
          return answerConnectSession(res, next || "/", req);
        }
        loginFails += 1;
        loginBlockedUntil = Date.now() + Math.min(loginFails * LOGIN_FAIL_UNIT_MS, LOGIN_FAIL_CAP_MS);
        finish();
        if (res.writableEnded || res.destroyed) return;
        return serveLoginPage(res, next || "/", "Wrong password.", 401);
      });
    };
    const wait = loginBlockedUntil - Date.now();
    if (wait > 0) { loginTimer = setTimeout(runAttempt, wait); return; }
    return runAttempt();
  });
}

// ---- Box introspection: chat-history sessions, file browser, skills ----
// Credential paths, aliases and special files are rejected before I/O.
const SESS_DIR = AGENT_KIND === "codex"
  ? path.join(HOME, ".codex", "sessions")
  : path.join(HOME, ".claude", "projects");
const GUARDED_FILES = createGuardedFiles(WORKSPACE_ROOT);

function clampHome(rel) {
  const resolved = path.resolve(WORKSPACE_ROOT, rel || ".");
  if (resolved !== WORKSPACE_ROOT && !resolved.startsWith(WORKSPACE_ROOT + path.sep)) return null;
  return resolved;
}
function textFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === "text" && b.text).map((b) => b.text).join("\n");
  return "";
}
const SESSION_TITLE_HEAD_BYTES = 64 * 1024;
const SESSION_TITLE_CACHE_MAX = 500;
const SESSION_LIST_SCAN_LIMIT = 150;
const sessionTitleCache = new Map();

function readHeadLines(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8").split("\n");
  } finally {
    fs.closeSync(fd);
  }
}

function cachedSessionTitle(full, mtimeMs, parseTitle) {
  const hit = sessionTitleCache.get(full);
  if (hit && hit.mtimeMs === mtimeMs) return hit.title;
  let title = "";
  try { title = parseTitle(full) || ""; } catch {}
  if (sessionTitleCache.size >= SESSION_TITLE_CACHE_MAX) {
    const oldestKey = sessionTitleCache.keys().next().value;
    if (oldestKey !== undefined) sessionTitleCache.delete(oldestKey);
  }
  sessionTitleCache.set(full, { mtimeMs, title });
  return title;
}

function parseClaudeJsonl(file, titleOnly) {
  const lines = titleOnly ? readHeadLines(file, SESSION_TITLE_HEAD_BYTES) : fs.readFileSync(file, "utf8").split("\n");
  const messages = [];
  let title = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const m = o.message;
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = textFromContent(m.content);
    const tools = Array.isArray(m.content) ? m.content.filter((b) => b && b.type === "tool_use").map((b) => b.name) : [];
    if (!text && tools.length === 0) continue;
    if (!title && m.role === "user" && text) { title = text.slice(0, 70); if (titleOnly) return { title }; }
    if (!titleOnly) messages.push({ role: m.role, text, tools });
  }
  return titleOnly ? { title } : { messages, title: title || "Session" };
}

// Codex stores rollouts at ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl.
function walkJsonl(dir, out, depth) {
  if (depth > 6) return;
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(full, out, depth + 1);
    else if (e.name.endsWith(".jsonl")) out.push(full);
  }
}
function codexIdFromFile(f) {
  const m = path.basename(f).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m ? m[1] : "";
}
// Codex rollout: response_item lines, payload.type==="message", role user/assistant,
// content[] of {type:input_text|output_text|text, text}. Skip developer/system + events.
// Codex injects context as "user" messages (AGENTS.md, env/permissions blocks) before
// the real prompt — filter those so the title/history is the actual conversation.
const CODEX_INJECT_RE = /^#*\s*(AGENTS\.md|CLAUDE\.md)\s+instructions|<INSTRUCTIONS>|<environment_context>|<user_instructions>|<permissions/i;
function parseCodexRollout(file, titleOnly) {
  const lines = titleOnly ? readHeadLines(file, SESSION_TITLE_HEAD_BYTES) : fs.readFileSync(file, "utf8").split("\n");
  const messages = [];
  let title = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "response_item") continue;
    const p = o.payload;
    if (!p || p.type !== "message" || (p.role !== "user" && p.role !== "assistant")) continue;
    const text = Array.isArray(p.content)
      ? p.content.filter((b) => b && (b.type === "input_text" || b.type === "output_text" || b.type === "text") && b.text).map((b) => b.text).join("\n")
      : "";
    if (!text) continue;
    if (p.role === "user" && CODEX_INJECT_RE.test(text.trim())) continue; // injected context, not a real turn
    if (!title && p.role === "user") { title = text.slice(0, 70); if (titleOnly) return { title }; }
    if (!titleOnly) messages.push({ role: p.role, text, tools: [] });
  }
  return titleOnly ? { title } : { messages, title: title || "Session" };
}

function handleSessionsList(res) {
  try {
    const candidates = [];
    if (AGENT_KIND === "codex") {
      const files = []; walkJsonl(SESS_DIR, files, 0);
      for (const full of files) {
        const id = codexIdFromFile(full);
        if (!id) continue;
        let st; try { st = fs.statSync(full); } catch { continue; }
        candidates.push({ id, full, updatedAt: Math.floor(st.mtimeMs) });
      }
    } else {
      let dirs = []; try { dirs = fs.readdirSync(SESS_DIR); } catch {}
      for (const d of dirs) {
        const sub = path.join(SESS_DIR, d);
        let files = []; try { files = fs.readdirSync(sub).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
        for (const f of files) {
          const full = path.join(sub, f);
          let st; try { st = fs.statSync(full); } catch { continue; }
          candidates.push({ id: f.replace(/\.jsonl$/, ""), full, updatedAt: Math.floor(st.mtimeMs) });
        }
      }
    }
    candidates.sort((a, b) => b.updatedAt - a.updatedAt);
    const out = [];
    const scanLimit = Math.min(candidates.length, SESSION_LIST_SCAN_LIMIT);
    for (let i = 0; i < scanLimit && out.length < 100; i++) {
      const c = candidates[i];
      if (AGENT_KIND === "codex") {
        const title = cachedSessionTitle(c.full, c.updatedAt, (f) => parseCodexRollout(f, true).title) || "Session";
        if (title === "Session") continue; // skip empty/instruction-only rollouts
        out.push({ id: c.id, title, updatedAt: c.updatedAt });
      } else {
        const title = cachedSessionTitle(c.full, c.updatedAt, (f) => parseClaudeJsonl(f, true).title) || "Session";
        out.push({ id: c.id, title, updatedAt: c.updatedAt });
      }
    }
    jsonRes(res, 200, { sessions: out });
  } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
}
function handleSessionRead(res, id) {
  if (!/^[0-9a-f-]{8,}$/i.test(id)) return jsonRes(res, 400, { error: "bad id" });
  try {
    if (AGENT_KIND === "codex") {
      const files = []; walkJsonl(SESS_DIR, files, 0);
      const target = files.find((f) => codexIdFromFile(f) === id);
      if (!target) return jsonRes(res, 404, { error: "not found" });
      return jsonRes(res, 200, { id, messages: parseCodexRollout(target, false).messages });
    }
    let target = null;
    let dirs = []; try { dirs = fs.readdirSync(SESS_DIR); } catch {}
    for (const d of dirs) { const p = path.join(SESS_DIR, d, id + ".jsonl"); if (fs.existsSync(p)) { target = p; break; } }
    if (!target) return jsonRes(res, 404, { error: "not found" });
    jsonRes(res, 200, { id, messages: parseClaudeJsonl(target, false).messages });
  } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
}
function handleFilesList(res, q) {
  try { jsonRes(res, 200, GUARDED_FILES.list(q.get("path") || ".")); }
  catch (e) { fileError(res, e); }
}
function fileError(res, error) {
  if (error.code === "ENOENT") return jsonRes(res, 404, { error: "file not found" });
  if (error.code === "HIVRA_FILE_SIZE") return jsonRes(res, 413, { error: "file too large (>512KB)" });
  return jsonRes(res, 403, { error: "file access denied (private path, link, or unsupported file)" });
}
function handleFileRead(res, q) {
  try { jsonRes(res, 200, GUARDED_FILES.read(q.get("path") || "", 512 * 1024)); }
  catch (e) { fileError(res, e); }
}
// Write a text file under HOME (the Files tab's edit mode). Stricter than reads:
// requires a NON-EMPTY box token (legacy boxes with no token stay read-only —
// the back-compat openness must not extend to writes), same path clamp + secret
// blocklist as reads, rejects directories, and caps content at the read limit so
// anything we save stays re-openable.
const FILE_WRITE_MAX = 512 * 1024;
function handleFileWrite(req, res) {
  if (!API_TOKEN) return jsonRes(res, 403, { error: "writes are disabled on this box (no API token)" });
  // Own body reader: the shared readBody caps at 100KB which would make larger
  // files readable but silently unsavable. JSON envelope overhead ~ +30%.
  let body = "";
  let over = false;
  req.on("data", (c) => {
    if (over) return;
    body += c;
    if (body.length > FILE_WRITE_MAX * 1.4) {
      over = true;
      res.setHeader("Connection", "close");
      res.once("finish", () => req.destroy());
      jsonRes(res, 413, { error: "file too large (>512KB)" });
    }
  });
  req.on("end", () => {
    if (over) return;
    let rel = "", content = "";
    try { const j = JSON.parse(body || "{}"); rel = String(j.path || ""); content = typeof j.content === "string" ? j.content : null; } catch {}
    if (!rel || content === null) return jsonRes(res, 400, { error: "need path + content (string)" });
    if (Buffer.byteLength(content, "utf8") > FILE_WRITE_MAX) return jsonRes(res, 413, { error: "file too large (>512KB)" });
    try { jsonRes(res, 200, GUARDED_FILES.write(rel, content)); }
    catch (e) { fileError(res, e); }
  });
}

function handleSkillsList(res) {
  // Codex discovers skills from ~/.agents/skills (OpenAI skills spec), claude from ~/.claude/skills.
  const base = AGENT_KIND === "codex" ? path.join(HOME, ".agents", "skills") : path.join(HOME, ".claude", "skills");
  try {
    const out = [];
    let dirs = []; try { dirs = fs.readdirSync(base, { withFileTypes: true }); } catch {}
    for (const d of dirs) {
      // Follow symlinks: on codex boxes the cdp skill is a symlink into
      // ~/.claude/skills (one clone shared by both agents), and a symlink
      // dirent reports isDirectory()=false even when the target is a dir.
      let isDir = d.isDirectory();
      if (!isDir && d.isSymbolicLink()) { try { isDir = fs.statSync(path.join(base, d.name)).isDirectory(); } catch {} }
      if (!isDir) continue;
      let name = d.name, description = "";
      try {
        const head = fs.readFileSync(path.join(base, d.name, "SKILL.md"), "utf8").slice(0, 1500);
        const fm = head.match(/^---\n([\s\S]*?)\n---/);
        if (fm) {
          const nm = fm[1].match(/^name:\s*(.+)$/m); if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
          const dm = fm[1].match(/^description:\s*(.+)$/m); if (dm) description = dm[1].trim().replace(/^["']|["']$/g, "");
        }
      } catch { continue; }
      out.push({ id: d.name, name, description });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    jsonRes(res, 200, { skills: out });
  } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
}
function handleSkillDelete(res, id) {
  if (!/^[a-zA-Z0-9._-]+$/.test(id) || id === "." || id === "..") return jsonRes(res, 400, { error: "bad id" });
  // Codex discovers skills from ~/.agents/skills (OpenAI skills spec), claude from ~/.claude/skills.
  const base = AGENT_KIND === "codex" ? path.join(HOME, ".agents", "skills") : path.join(HOME, ".claude", "skills");
  const dir = path.join(base, id);
  if (path.dirname(dir) !== base) return jsonRes(res, 400, { error: "bad path" }); // no traversal
  try {
    if (!fs.existsSync(dir)) return jsonRes(res, 404, { error: "not found" });
    fs.rmSync(dir, { recursive: true, force: true });
    jsonRes(res, 200, { ok: true });
  } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
}

// ---- Telegram: connect the box's bux-tg bot to the user's bot token ----
// bux ships bux-tg.service (EnvironmentFile=/etc/bux/tg.env, ConditionPathExists
// it). Connect supports two auth shapes — the modern setup-token deeplink and a
// legacy owner-id fallback — both via the same narrow root helper.
//
//   Modern (no ownerId in the request body): we generate a random TG_SETUP_TOKEN
//     and write /etc/bux/tg.env with TG_BOT_TOKEN + TG_SETUP_TOKEN. The dashboard
//     renders `t.me/<bot>?start=<token>`; the first chat to redeem the deeplink
//     binds as owner and bux's `burn_setup_token` wipes the token from tg.env
//     (single-use, constant-time compare). Strangers who DM the bot without the
//     token are silently dropped.
//   Fallback (ownerId present): we pre-bind via TG_OWNER_ID. bux's "owner
//     private-DM auto-bind" then accepts the owner's first DM directly, with no
//     deeplink. Used by the dashboard's "advanced manual id" disclosure.
//
// Bound state lives in /etc/bux/tg-state.json (`box_owner`) + /etc/bux/
// tg-allowed.txt; we surface it via status so the UI can flip to "Connected"
// once the user actually completes the bind.
function handleTelegramStatus(res) {
  let hasToken = false, ownerEnvId = null;
  try {
    const c = fs.readFileSync("/etc/bux/tg.env", "utf8");
    hasToken = /TG_BOT_TOKEN=\S+/.test(c);
    ownerEnvId = (c.match(/TG_OWNER_ID=(\d+)/) || [])[1] || null;
  } catch {}
  // Bound owner = box_owner in tg-state.json (preferred — set on bind by bux),
  // else the env-supplied TG_OWNER_ID (the legacy/manual fallback). Reading the
  // state file is best-effort: a fresh box (no bind yet) just won't have one.
  let boundOwnerId = null;
  let bound = false;
  try {
    const s = JSON.parse(fs.readFileSync("/etc/bux/tg-state.json", "utf8"));
    if (s && typeof s === "object") {
      const bo = s.box_owner;
      if (bo && typeof bo === "object" && bo.user_id) boundOwnerId = String(bo.user_id);
      const owners = s.owners;
      if (owners && typeof owners === "object" && Object.keys(owners).length > 0) bound = true;
    }
  } catch {}
  if (!bound) {
    try {
      const allow = fs.readFileSync("/etc/bux/tg-allowed.txt", "utf8");
      bound = allow.split(/\s+/).some((x) => /^-?\d+$/.test(x));
    } catch {}
  }
  execFile("systemctl", ["is-active", "bux-tg"], { timeout: 5000 }, (e, so) => {
    const active = String(so || "").trim() === "active";
    jsonRes(res, 200, {
      // `connected` = the bot is provisioned AND a chat is bound. While the bot
      // is waiting on the deeplink, hasToken is true but bound is false — the
      // UI keeps showing the pairing step until bound flips.
      connected: hasToken && (bound || Boolean(ownerEnvId)),
      active,
      ownerId: boundOwnerId || ownerEnvId,
    });
  });
}
async function handleTelegramConnect(res, body) {
  let botToken = "", ownerId = "";
  try {
    const j = JSON.parse(body || "{}");
    botToken = String(j.botToken || "").trim();
    ownerId = String(j.ownerId || "").trim();
  } catch {}
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(botToken)) {
    return jsonRes(res, 400, { error: "Bot token doesn't look right (expected 12345:ABC… from @BotFather)." });
  }
  // ownerId is now OPTIONAL. When present (advanced fallback), we still
  // validate its shape; when absent, we provision in setup-token mode.
  if (ownerId && !/^\d{3,}$/.test(ownerId)) {
    return jsonRes(res, 400, { error: "If you supply an owner id it must be numeric (message @userinfobot to get it)." });
  }
  let username = null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
    const j = await r.json();
    if (!j || !j.ok) return jsonRes(res, 400, { error: "Telegram rejected the token." });
    username = j.result && j.result.username;
  } catch {
    return jsonRes(res, 502, { error: "Could not reach Telegram to verify the token." });
  }
  // Setup-token mode: 24 random bytes → base64url. The Bot API's `?start=`
  // payload alphabet is [A-Za-z0-9_-] (no padding, no whitespace), which is
  // exactly base64url — safe to drop into the deeplink without further
  // escaping. 192 bits is far above the bux brute-force bar.
  const setupToken = ownerId ? null : crypto.randomBytes(24).toString("base64url");
  const lines = [`TG_BOT_TOKEN=${botToken}`];
  if (ownerId) lines.push(`TG_OWNER_ID=${ownerId}`);
  if (setupToken) lines.push(`TG_SETUP_TOKEN=${setupToken}`);
  const content = lines.join("\n") + "\n";
  // Privileged write via the narrow root helper (scoped NOPASSWD sudoers); bux
  // itself has no general sudo. tg.env content comes over stdin (never argv).
  const child = spawn("sudo", ["-n", "/usr/local/bin/hivra-tg-apply", "apply"], { env: AGENT_ENV });
  let cerr = "";
  child.stderr.on("data", (d) => { cerr += d.toString(); });
  child.stdin.write(content); child.stdin.end();
  child.on("close", (code) => {
    if (code !== 0) {
      return jsonRes(res, 500, { error: "Couldn't start the bot: " + (cerr.slice(0, 200) || "helper exit " + code) });
    }
    jsonRes(res, 200, { ok: true, botUsername: username, setupToken });
  });
  child.on("error", (e) => jsonRes(res, 500, { error: "spawn failed: " + e.message }));
}
function handleTelegramDisconnect(res) {
  const child = spawn("sudo", ["-n", "/usr/local/bin/hivra-tg-apply", "disable"], { env: AGENT_ENV });
  child.on("close", () => jsonRes(res, 200, { ok: true }));
  child.on("error", () => jsonRes(res, 500, { error: "failed" }));
}

// ---- browser automation toggle (headful Chrome + VNC view stack on/off) ----
// Disabling stops the browser stack (Chrome + Xvfb + x11vnc + noVNC) so the box
// runs ~1 CPU / 2 GB leaner and the agent loses its browser tool; enabling brings
// it back. Privileged start/stop via the narrow root helper (scoped NOPASSWD
// sudoers); bux has no general sudo. is-active reflects the real runtime state.
function handleBrowserStatus(res) {
  execFile("systemctl", ["is-active", "bux-local-browser"], { timeout: 5000 }, (e, so) => {
    jsonRes(res, 200, { enabled: String(so || "").trim() === "active" });
  });
}
function handleBrowserToggle(res, body) {
  let enabled = true;
  try { enabled = Boolean(JSON.parse(body || "{}").enabled); } catch {}
  const child = spawn("sudo", ["-n", "/usr/local/bin/hivra-browser-apply", enabled ? "enable" : "disable"], { env: AGENT_ENV });
  let cerr = "";
  child.stderr.on("data", (d) => { cerr += d.toString(); });
  child.on("close", (code) => code === 0 ? jsonRes(res, 200, { ok: true, enabled }) : jsonRes(res, 500, { error: "Couldn't toggle the browser: " + (cerr.slice(0, 200) || "helper exit " + code) }));
  child.on("error", (e) => jsonRes(res, 500, { error: "spawn failed: " + e.message }));
}

// ---- Claude app on Ubuntu Desktop computers (optional, owner-initiated) ----
// The app itself runs inside the contained desktop; this gateway only asks a
// narrow root helper to report, install or update it, or to switch the window
// between a full-screen app view and a windowed view on the desktop. The helper
// is reached through an exact-argument sudoers rule and never receives anything
// from the request except a fixed verb. No Claude credential passes through here.
const CLAUDE_APP_HELPER = "/usr/local/bin/hivra-claude-app";
const CLAUDE_APP_PROTOCOL = "hivra-claude-app-v1";
function claudeAppAvailable() {
  if (!COMPUTER_PROFILE || ATTACHED) return false;
  try { return fs.statSync(CLAUDE_APP_HELPER).isFile(); } catch { return false; }
}
function claudeAppHelper(args, timeoutMs, cb) {
  execFile("sudo", ["-n", CLAUDE_APP_HELPER, ...args], { env: AGENT_ENV, timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
    let parsed = null;
    try { parsed = JSON.parse(String(stdout || "").trim().split("\n").pop() || "null"); } catch {}
    cb(error, parsed);
  });
}
function handleClaudeAppStatus(res) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the Claude app is not available on this computer" });
  res.setHeader("Cache-Control", "no-store");
  claudeAppHelper(["status"], 20000, (error, status) => {
    if (error || !status || status.protocol !== CLAUDE_APP_PROTOCOL) return jsonRes(res, 502, { error: "The Claude app status could not be read." });
    jsonRes(res, 200, status);
  });
}
function handleClaudeAppInstall(res) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the Claude app is not available on this computer" });
  // Download and unpack take a while. Start the helper detached and answer at
  // once; the owner's screen polls status for progress and for any failure.
  const child = spawn("sudo", ["-n", CLAUDE_APP_HELPER, "install"], { env: AGENT_ENV, detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  jsonRes(res, 202, { ok: true, installing: true });
}
function handleClaudeAppMode(res, body) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the Claude app is not available on this computer" });
  let mode = "";
  try { const requested = JSON.parse(body || "{}").mode; mode = typeof requested === "string" ? requested : ""; } catch {}
  if (mode !== "app" && mode !== "desktop") return jsonRes(res, 400, { error: "mode must be app or desktop" });
  claudeAppHelper(["mode", mode], 30000, (error, result) => {
    if (result && result.ok === false && result.error === "not_installed") return jsonRes(res, 409, { error: "The Claude app is not added to this computer yet." });
    if (error || !result || result.ok !== true) return jsonRes(res, 502, { error: "The view could not be switched." });
    jsonRes(res, 200, { ok: true, mode: result.mode, applied: result.applied === true });
  });
}
function handleClaudeAppRemove(res, body) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the Claude app is not available on this computer" });
  let confirmed = false;
  try { confirmed = JSON.parse(body || "{}").confirm === true; } catch {}
  if (!confirmed) return jsonRes(res, 400, { error: "confirm is required to remove the Claude app and its saved sign-in" });
  claudeAppHelper(["remove"], 60000, (error, result) => {
    if (error || !result || result.ok !== true) return jsonRes(res, 502, { error: "The Claude app could not be removed." });
    jsonRes(res, 200, { ok: true });
  });
}

// The owner's clipboard switch for the desktop (off by default). Selkies' own
// clipboard stays off; text moves only when the owner presses Paste in or Copy
// out, one request each, through the same helper and its exact sudoers verbs.
const CLIPBOARD_MAX_BYTES = 256 * 1024;
const CLIPBOARD_ERRORS = {
  clipboard_off: [409, "The clipboard is off for this computer. Turn it on first."],
  desktop_not_running: [409, "The desktop is not running."],
  too_large: [413, "That is more than 256 KB of text."],
  not_text: [400, "Only text can be pasted into the desktop."],
};
function clipboardFailure(res, result, fallback) {
  const known = result && result.ok === false && CLIPBOARD_ERRORS[result.error];
  if (known) return jsonRes(res, known[0], { error: known[1] });
  return jsonRes(res, 502, { error: fallback });
}
function handleClipboardSwitch(res, body) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the desktop clipboard is not available on this computer" });
  let enabled = null;
  try { const requested = JSON.parse(body || "{}").enabled; enabled = typeof requested === "boolean" ? requested : null; } catch {}
  if (enabled === null) return jsonRes(res, 400, { error: "enabled must be true or false" });
  claudeAppHelper(["clipboard", enabled ? "on" : "off"], 15000, (error, result) => {
    if (error || !result || result.ok !== true) return jsonRes(res, 502, { error: "The clipboard could not be switched." });
    jsonRes(res, 200, { ok: true, clipboard: result.clipboard === true });
  });
}
function handleClipboardPaste(req, res) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the desktop clipboard is not available on this computer" });
  let body = "";
  let tooLarge = false;
  req.setEncoding("utf8");
  req.on("data", (chunk) => { if (tooLarge) return; body += chunk; if (body.length > CLIPBOARD_MAX_BYTES * 8) { tooLarge = true; body = ""; } });
  req.on("end", () => {
    if (tooLarge) return jsonRes(res, 413, { error: CLIPBOARD_ERRORS.too_large[1] });
    let text = null;
    try { const requested = JSON.parse(body || "{}").text; text = typeof requested === "string" ? requested : null; } catch {}
    if (text === null) return jsonRes(res, 400, { error: "text is required" });
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > CLIPBOARD_MAX_BYTES) return jsonRes(res, 413, { error: CLIPBOARD_ERRORS.too_large[1] });
    const child = spawn("sudo", ["-n", CLAUDE_APP_HELPER, "clipboard-put"], { env: AGENT_ENV, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    let answered = false;
    const answer = (fn) => { if (!answered) { answered = true; clearTimeout(timer); fn(); } };
    const timer = setTimeout(() => { child.kill("SIGKILL"); answer(() => jsonRes(res, 504, { error: "The desktop did not take the text in time." })); }, 20000);
    child.stdout.on("data", (chunk) => { if (out.length < 4096) out += chunk; });
    child.on("error", () => answer(() => jsonRes(res, 502, { error: "The text could not be pasted into the desktop." })));
    child.on("close", () => answer(() => {
      let result = null;
      try { result = JSON.parse(out.trim().split("\n").pop() || "null"); } catch {}
      if (!result || result.ok !== true) return clipboardFailure(res, result, "The text could not be pasted into the desktop.");
      jsonRes(res, 200, { ok: true, bytes: result.bytes });
    }));
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}
function handleClipboardCopy(res) {
  if (!claudeAppAvailable()) return jsonRes(res, 404, { error: "the desktop clipboard is not available on this computer" });
  res.setHeader("Cache-Control", "no-store");
  execFile("sudo", ["-n", CLAUDE_APP_HELPER, "clipboard-get"], { env: AGENT_ENV, timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    let result = null;
    try { result = JSON.parse(String(stdout || "").trim().split("\n").pop() || "null"); } catch {}
    if (!result || result.ok !== true || typeof result.text !== "string") return clipboardFailure(res, result, "The desktop clipboard could not be read.");
    jsonRes(res, 200, { ok: true, text: result.text });
  });
}

function jsonRes(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function readBody(req, cb) {
  let b = ""; let tooBig = false;
  req.on("data", (c) => {
    if (tooBig) return;
    b += c;
    if (b.length > 1e5) { tooBig = true; req.destroy(); }
  });
  req.on("end", () => { if (!tooBig) cb(b); });
}

// Larger body reader for cookie uploads (the shared readBody caps at 100KB; a
// full browser cookie export is bigger).
function readBodyLarge(req, cb) {
  let b = ""; let tooBig = false;
  req.on("data", (c) => { b += c; if (b.length > 8 * 1024 * 1024) { tooBig = true; req.destroy(); } });
  req.on("end", () => { if (!tooBig) cb(b); });
}

// ---- cookie import: log the agent's browser into the user's accounts --------
// Parse a user-exported cookie file (Netscape cookies.txt / Cookie-Editor JSON /
// Playwright storageState) and inject it into THIS box's live Chrome over CDP, so
// the agent (and the noVNC view) is signed into the user's sites — no passwords
// shared, and far fewer datacenter-IP bot-checks. Parsed here on the box; the
// values are pushed straight into Chrome and never touch the LLM. Same idea as
// the Hermes browser-sidecar, adapted to bux-local-browser (CDP on 127.0.0.1).
const CK_CDP_PORT = Number(process.env.BUX_LOCAL_CDP_PORT || 9222);
const CK_MAX = 5000;
function ck_sameSite(v) {
  if (typeof v !== "string") return undefined;
  switch (v.trim().toLowerCase()) {
    case "strict": return "Strict";
    case "lax": return "Lax";
    case "no_restriction": case "none": return "None";
    default: return undefined;
  }
}
function ck_clean(d) { return String(d).trim().replace(/^#HttpOnly_/i, ""); }
function ck_host(c) {
  if (c.domain) return c.domain.replace(/^\./, "");
  if (c.url) { try { return new URL(c.url).hostname; } catch { return ""; } }
  return "";
}
function ck_finalize(raw) {
  const out = [];
  for (const c of raw) {
    if (!c.name || c.value == null || !c.domain) continue;
    const host = c.domain.replace(/^\./, "");
    if (!host) continue;
    const base = { name: c.name, value: c.value };
    if (c.expires) base.expires = c.expires;
    if (c.httpOnly) base.httpOnly = true;
    if (c.sameSite) base.sameSite = c.sameSite;
    if (/^__Host-/.test(c.name)) {
      // __Host- must be host-only (no Domain) + Secure; address by url.
      out.push(Object.assign({}, base, { url: "https://" + host + "/", secure: true }));
    } else {
      const secure = /^__Secure-/.test(c.name) || c.sameSite === "None" ? true : Boolean(c.secure);
      out.push(Object.assign({}, base, { domain: c.domain, path: c.path || "/", secure }));
    }
    if (out.length >= CK_MAX) break;
  }
  return out;
}
function ck_netscape(text) {
  const cookies = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const httpOnly = /^#HttpOnly_/i.test(line);
    if (line.startsWith("#") && !httpOnly) continue;
    const f = line.split("\t");
    if (f.length < 7) continue;
    const c = { name: String(f[5]).trim(), value: f.slice(6).join("\t"), domain: ck_clean(f[0]), path: String(f[2] || "").trim() || "/", httpOnly, secure: String(f[3]).trim().toUpperCase() === "TRUE" };
    const exp = parseInt(f[4], 10);
    if (Number.isFinite(exp) && exp > 0) c.expires = exp;
    cookies.push(c);
  }
  return cookies;
}
function ck_fromJson(o) {
  const name = o.name != null ? o.name : o.Name;
  const value = o.value != null ? o.value : o.Value;
  const domain = o.domain != null ? o.domain : (o.Domain != null ? o.Domain : o.host);
  if (typeof name !== "string" || value == null || typeof domain !== "string") return null;
  let expires;
  const e = o.expirationDate != null ? o.expirationDate : (o.expires != null ? o.expires : o.expiry);
  if (typeof e === "number" && e > 0) expires = e > 1e12 ? Math.floor(e / 1000) : Math.floor(e);
  const c = { name, value: String(value), domain: ck_clean(domain), path: (typeof o.path === "string" && o.path) ? o.path : "/", httpOnly: Boolean(o.httpOnly != null ? o.httpOnly : o.HttpOnly), secure: Boolean(o.secure != null ? o.secure : o.Secure) };
  if (expires) c.expires = expires;
  const ss = ck_sameSite(o.sameSite != null ? o.sameSite : o.SameSite);
  if (ss) c.sameSite = ss;
  return c;
}
function parseCookies(input) {
  const t = String(input || "").trim();
  if (!t) throw new Error("empty cookie file");
  let cookies, format;
  if (t[0] === "{" || t[0] === "[") {
    let j;
    try { j = JSON.parse(t); } catch { throw new Error("file looks like JSON but did not parse"); }
    if (Array.isArray(j)) { cookies = j.filter((x) => x && typeof x === "object").map(ck_fromJson).filter(Boolean); format = "cookie-editor-json"; }
    else if (j && typeof j === "object" && Array.isArray(j.cookies)) { cookies = j.cookies.filter((x) => x && typeof x === "object").map(ck_fromJson).filter(Boolean); format = "storage-state"; }
    else throw new Error("unrecognised JSON cookie shape");
  } else { cookies = ck_netscape(t); format = "netscape"; }
  const finalized = ck_finalize(cookies);
  if (!finalized.length) throw new Error("no valid cookies found in file");
  const domains = Array.from(new Set(finalized.map(ck_host).filter(Boolean))).sort();
  return { cookies: finalized, format, domains };
}
function ck_rpc(ws, method, params) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onFail);
      ws.removeEventListener("error", onFail);
    };
    const onFail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("cdp socket closed"));
    };
    const onMessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id !== id || settled) return;
      settled = true;
      cleanup();
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("cdp rpc timeout"));
    }, 15000);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onFail);
    ws.addEventListener("error", onFail);
    try { ws.send(JSON.stringify({ id, method, params })); }
    catch (err) { settled = true; cleanup(); reject(err); }
  });
}
// Inject into the box's live Chrome (the persistent profile the agent drives) via
// CDP Storage.setCookies. Bulk first, then per-cookie so one bad cookie from a
// big "export all" can't sink the whole import.
async function injectCookiesViaCdp(cookies) {
  let ver;
  try { ver = await (await fetch("http://127.0.0.1:" + CK_CDP_PORT + "/json/version")).json(); }
  catch { throw new Error("BROWSER_OFF"); }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("cdp connect failed")); });
  let imported = 0;
  try {
    try { await ck_rpc(ws, "Storage.setCookies", { cookies }); imported = cookies.length; }
    catch { for (const c of cookies) { try { await ck_rpc(ws, "Storage.setCookies", { cookies: [c] }); imported += 1; } catch {} } }
  } finally { try { ws.close(); } catch {} }
  return { imported, skipped: cookies.length - imported };
}
function handleCookieImport(res, body) {
  if (!API_TOKEN) return jsonRes(res, 403, { ok: false, error: "writes are disabled on this box (no API token)" });
  let q; try { q = JSON.parse(body || "{}"); } catch { return jsonRes(res, 400, { ok: false, error: "bad json" }); }
  const file = typeof q.file === "string" ? q.file : "";
  if (!file) return jsonRes(res, 400, { ok: false, error: "No cookie file provided." });
  let parsed;
  try { parsed = parseCookies(file); }
  catch { return jsonRes(res, 400, { ok: false, error: "We couldn't read that cookie file — try re-exporting it." }); }
  if (q.dryRun) return jsonRes(res, 200, { ok: true, dryRun: true, count: parsed.cookies.length, format: parsed.format, domains: parsed.domains });
  injectCookiesViaCdp(parsed.cookies)
    .then((r) => jsonRes(res, 200, { ok: true, imported: r.imported, skipped: r.skipped, format: parsed.format, domains: parsed.domains }))
    .catch((e) => e && e.message === "BROWSER_OFF"
      ? jsonRes(res, 409, { ok: false, error: "Turn on browser automation for this agent first (Manage tab), then try again." })
      : jsonRes(res, 500, { ok: false, error: "Couldn't load the cookies into the browser. Try again." }));
}

function serveFile(res, file, type) {
  fs.readFile(path.join(DIR, file), (err, data) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    res.end(data);
  });
}

// ---- git explorer (status / diff / commit / checkout) -----------------------
// Token-gated views + operations on any git repo under the visible workspace. All invocations go
// through execFile (no shell), -C <abs repo>, with timeouts and output caps.
const GIT = process.env.GIT_BIN || "/usr/bin/git";
const GIT_OPTS = { timeout: 15000, maxBuffer: 1024 * 1024, env: AGENT_ENV, cwd: WORKSPACE_ROOT };
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,100}$/;

function gitRoot(dirRel, cb) {
  const dir = clampHome(dirRel || ".");
  if (!dir) return cb(null);
  execFile(GIT, ["-C", dir, "rev-parse", "--show-toplevel"], GIT_OPTS, (err, so) => {
    if (err) return cb(null);
    const root = String(so || "").trim();
    // The repo root itself must stay under the visible workspace.
    cb(root === WORKSPACE_ROOT || root.startsWith(WORKSPACE_ROOT + path.sep) ? root : null);
  });
}

function handleGitStatus(res, q) {
  gitRoot(q.get("dir"), (root) => {
    if (!root) return jsonRes(res, 200, { repo: false });
    execFile(GIT, ["-C", root, "status", "--porcelain=v1", "-z"], GIT_OPTS, (e1, so1) => {
      if (e1) return jsonRes(res, 500, { error: "git status failed" });
      const entries = [];
      for (const rec of String(so1 || "").split("\0")) {
        if (!rec || rec.length < 4) continue;
        if (entries.length >= 500) break;
        entries.push({ x: rec[0], y: rec[1], path: rec.slice(3) });
      }
      execFile(GIT, ["-C", root, "branch", "--format=%(refname:short)"], GIT_OPTS, (e2, so2) => {
        const branches = String(so2 || "").split("\n").map((b) => b.trim()).filter(Boolean).slice(0, 50);
        execFile(GIT, ["-C", root, "branch", "--show-current"], GIT_OPTS, (e3, so3) => {
          const branch = String(so3 || "").trim() || null;
          execFile(GIT, ["-C", root, "log", "-1", "--format=%h %s"], GIT_OPTS, (e4, so4) => {
            jsonRes(res, 200, { repo: true, root: path.relative(WORKSPACE_ROOT, root) || ".", branch, branches, entries, lastCommit: e4 ? null : String(so4 || "").trim() || null });
          });
        });
      });
    });
  });
}

function handleGitDiff(res, q) {
  gitRoot(q.get("dir"), (root) => {
    if (!root) return jsonRes(res, 400, { error: "not a git repo" });
    const rel = String(q.get("path") || "");
    if (!rel || rel.includes("..") || rel.startsWith("/") || rel.startsWith("-")) return jsonRes(res, 400, { error: "bad path" });
    const workspaceRelative = path.relative(WORKSPACE_ROOT, path.join(root, rel));
    try { GUARDED_FILES.inspectFile(workspaceRelative, true); }
    catch (error) { return fileError(res, error); }
    // Untracked files have no diff — return the file content as an "all new" view.
    execFile(GIT, ["--literal-pathspecs", "-C", root, "status", "--porcelain=v1", "--", rel], GIT_OPTS, (e0, so0) => {
      if (e0) return jsonRes(res, 500, { error: "git status failed" });
      const st = String(so0 || "").slice(0, 2);
      if (st === "??") {
        try {
          return jsonRes(res, 200, { diff: GUARDED_FILES.read(workspaceRelative, 256 * 1024).content, untracked: true });
        } catch (error) {
          if (error.code === "HIVRA_FILE_SIZE") return jsonRes(res, 200, { diff: "(new file, too large to preview)", untracked: true });
          return fileError(res, error);
        }
      }
      execFile(GIT, ["--literal-pathspecs", "-C", root, "diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", rel], GIT_OPTS, (e1, so1) => {
        if (e1) return jsonRes(res, 500, { error: "git diff failed" });
        jsonRes(res, 200, { diff: String(so1 || "").slice(0, 256 * 1024), untracked: false });
      });
    });
  });
}

function handleGitCommit(res, body) {
  let dir = "", message = "", paths = [];
  try { const j = JSON.parse(body || "{}"); dir = String(j.dir || "."); message = String(j.message || "").trim(); paths = Array.isArray(j.paths) ? j.paths.map(String) : []; } catch {}
  if (!message || message.length > 500) return jsonRes(res, 400, { error: "commit message required (max 500 chars)" });
  if (!paths.length || paths.length > 200) return jsonRes(res, 400, { error: "select 1-200 files to commit" });
  if (paths.some((p) => !p || p.includes("..") || p.includes("\0") || p.startsWith("/") || p.startsWith("-") || p.startsWith(":"))) return jsonRes(res, 400, { error: "bad path in selection" });
  gitRoot(dir, (root) => {
    if (!root) return jsonRes(res, 400, { error: "not a git repo" });
    const inspectCommitTarget = (target, depth) => {
      if (depth > 32) return { status: 403, error: "directory too deep to commit" };
      if ((target !== root && !target.startsWith(root + path.sep)) || isProtectedFilePath(target)) {
        return { status: 403, error: "protected file cannot be committed" };
      }
      let lst = null;
      try { lst = fs.lstatSync(target); } catch {}
      if (!lst) return null; // deleted tracked file: git add stages the deletion
      if (lst.isDirectory()) {
        let entries;
        try { entries = fs.readdirSync(target); } catch { return { status: 403, error: "cannot inspect directory" }; }
        for (const name of entries) {
          if (name === ".git") continue;
          const bad = inspectCommitTarget(path.join(target, name), depth + 1);
          if (bad) return bad;
        }
        return null;
      }
      if (process.platform === "linux") {
        try { GUARDED_FILES.inspectFile(path.relative(WORKSPACE_ROOT, target), true); }
        catch (e) { return { fileErr: e }; }
      }
      return null;
    };
    for (const p of paths) {
      const bad = inspectCommitTarget(path.resolve(root, p), 0);
      if (bad) {
        if (bad.fileErr) return fileError(res, bad.fileErr);
        return jsonRes(res, bad.status, { error: bad.error });
      }
    }
    execFile(GIT, ["--literal-pathspecs", "-C", root, "add", "--", ...paths], GIT_OPTS, (e1, _o, se1) => {
      if (e1) return jsonRes(res, 500, { error: "git add failed: " + String(se1 || "").slice(0, 200) });
      // Fall back to a box identity only when the user never configured one
      // (-c would otherwise override their real identity).
      execFile(GIT, ["-C", root, "config", "user.email"], GIT_OPTS, (eId, soId) => {
        const idArgs = String(soId || "").trim() ? [] : ["-c", "user.name=Hivra Box", "-c", "user.email=box@hivra.cloud"];
        execFile(GIT, ["-C", root, ...idArgs, "commit", "-m", message], GIT_OPTS, (e2, so2, se2) => {
          if (e2) return jsonRes(res, 500, { error: "git commit failed: " + String(se2 || so2 || "").slice(0, 200) });
          execFile(GIT, ["-C", root, "log", "-1", "--format=%h %s"], GIT_OPTS, (e3, so3) => {
            jsonRes(res, 200, { ok: true, commit: String(so3 || "").trim() });
          });
        });
      });
    });
  });
}

function handleGitCheckout(res, body) {
  let dir = "", branch = "", create = false;
  try { const j = JSON.parse(body || "{}"); dir = String(j.dir || "."); branch = String(j.branch || "").trim(); create = Boolean(j.create); } catch {}
  if (!BRANCH_RE.test(branch)) return jsonRes(res, 400, { error: "branch name doesn't look right" });
  gitRoot(dir, (root) => {
    if (!root) return jsonRes(res, 400, { error: "not a git repo" });
    const args = create ? ["-C", root, "checkout", "-b", branch] : ["-C", root, "checkout", branch];
    execFile(GIT, args, GIT_OPTS, (e1, so1, se1) => {
      if (e1) return jsonRes(res, 500, { error: String(se1 || so1 || "checkout failed").slice(0, 200) });
      jsonRes(res, 200, { ok: true, branch });
    });
  });
}

// ---- uploads (chat attachments) ---------------------------------------------
// Token-REQUIRED (like file writes). Images land in ~/uploads and the chat
// references them by path (codex: -i flag; claude: reads the path itself).
const UPLOAD_MAX = 8 * 1024 * 1024; // decoded bytes
function handleUpload(req, res) {
  if (!API_TOKEN) return jsonRes(res, 403, { error: "uploads are disabled on this box (no API token)" });
  let body = "";
  let over = false;
  req.on("data", (c) => {
    if (over) return;
    body += c;
    if (body.length > UPLOAD_MAX * 1.5) {
      over = true;
      res.setHeader("Connection", "close");
      res.once("finish", () => req.destroy());
      jsonRes(res, 413, { error: "file too large (>8MB)" });
    }
  });
  req.on("end", () => {
    if (over) return;
    let name = "", data = "";
    try { const j = JSON.parse(body || "{}"); name = String(j.name || ""); data = String(j.dataBase64 || ""); } catch {}
    name = path.basename(name).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
    if (!name || !data) return jsonRes(res, 400, { error: "need name + dataBase64" });
    let buf;
    try { buf = Buffer.from(data, "base64"); } catch { return jsonRes(res, 400, { error: "bad base64" }); }
    if (!buf.length || buf.length > UPLOAD_MAX) return jsonRes(res, 413, { error: "file too large (>8MB)" });
    try {
      const dir = path.join(HOME, "uploads");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, Date.now() + "-" + name);
      fs.writeFileSync(file, buf);
      jsonRes(res, 200, { ok: true, path: file, rel: path.relative(HOME, file) });
    } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
  });
}

// ---- Move-an-agent imports --------------------------------------------------
// The owner pushes a .tar.gz state bundle to /api/import, either with the box
// token (dashboard upload) or with a single-use transfer token minted by
// POST /api/import/token — that token goes inside the copy-paste prompt the
// owner's LOCAL agent follows to pack and send itself. The restore runs in
// the background; GET /api/import/status reports each phase.
const IMPORT_TOKENS = new Map(); // sha256(raw token) -> expiry ms
const IMPORT_TOKEN_TTL_MS = 15 * 60 * 1000;
const IMPORT_MAX = 256 * 1024 * 1024; // compressed bytes
const IMPORT_SPEC = IMPORTER.specFor(AGENT_KIND, HOME, process.env);
const importStatus = { state: "idle", detail: "", restored: [], skipped: [], files: 0, error: null, updatedAt: Date.now(), finishedAt: null };
const IMPORT_BUSY = new Set(["uploading", "unpacking", "restoring", "restarting"]);

function importTokenDigest(raw) { return crypto.createHash("sha256").update(raw).digest("hex"); }
function mintImportToken() {
  const raw = "hit_" + crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  for (const [h, exp] of IMPORT_TOKENS) if (exp <= now) IMPORT_TOKENS.delete(h);
  IMPORT_TOKENS.set(importTokenDigest(raw), now + IMPORT_TOKEN_TTL_MS);
  return raw;
}
// A transfer token is Bearer hit_<48 hex>, good for one upload before it
// expires. It unlocks /api/import only — never the rest of the gateway.
function importTokenOk(req) {
  const m = String(req.headers["authorization"] || "").match(/^Bearer\s+(hit_[a-f0-9]{48})$/i);
  if (!m) return false;
  const h = importTokenDigest(m[1]);
  const exp = IMPORT_TOKENS.get(h);
  if (!exp || exp <= Date.now()) return false;
  IMPORT_TOKENS.delete(h);
  return true;
}
function handleImportTokenMint(res) {
  if (!IMPORT_SPEC) return jsonRes(res, 409, { error: "This agent has no movable state to import." });
  jsonRes(res, 200, { token: mintImportToken(), expiresAt: new Date(Date.now() + IMPORT_TOKEN_TTL_MS).toISOString() });
}
function handleImportStatus(res) {
  jsonRes(res, 200, { supported: IMPORT_SPEC !== null, ...importStatus });
}
function handleImportUpload(req, res) {
  if (!IMPORT_SPEC) return jsonRes(res, 409, { error: "This agent has no movable state to import." });
  if (IMPORT_BUSY.has(importStatus.state)) return jsonRes(res, 409, { error: "An import is already running." });
  Object.assign(importStatus, { state: "uploading", detail: "Receiving bundle", error: null, updatedAt: Date.now() });
  const archive = path.join(HOME, ".hivra", "import-" + crypto.randomBytes(6).toString("hex") + ".tar.gz");
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  const out = fs.createWriteStream(archive);
  let size = 0, over = false, failed = false;
  const fail = (status, error) => {
    if (!failed) {
      failed = true;
      if (importStatus.state === "uploading") Object.assign(importStatus, { state: "error", detail: "", error, finishedAt: Date.now(), updatedAt: Date.now() });
      out.destroy();
      fs.rmSync(archive, { force: true });
      jsonRes(res, status, { error });
    }
  };
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > IMPORT_MAX && !over) { over = true; res.setHeader("Connection", "close"); res.once("finish", () => req.destroy()); fail(413, "bundle too large (>256MB)"); }
  });
  req.on("aborted", () => fail(400, "upload aborted"));
  req.on("error", () => fail(400, "upload failed"));
  out.on("error", () => fail(500, "could not store the bundle"));
  out.on("finish", () => {
    if (failed) return;
    jsonRes(res, 202, { ok: true, received: size });
    Object.assign(importStatus, { state: "unpacking", detail: "Checking the bundle", restored: [], skipped: [], files: 0, error: null, finishedAt: null, updatedAt: Date.now() });
    setImmediate(async () => {
      try {
        const result = await IMPORTER.runImport({
          archive,
          spec: IMPORT_SPEC,
          stagingParent: path.join(HOME, ".hivra"),
          onPhase: (name, detail) => Object.assign(importStatus, { state: name, detail, updatedAt: Date.now() }),
        });
        Object.assign(importStatus, {
          state: "done", detail: "", restored: result.restored, skipped: result.skipped,
          files: result.files, removedUnsafe: result.removedUnsafe, error: null,
          finishedAt: Date.now(), updatedAt: Date.now(),
        });
      } catch (e) {
        Object.assign(importStatus, { state: "error", detail: "", error: String((e && e.message) || e), finishedAt: Date.now(), updatedAt: Date.now() });
        console.error("hivra-chat: import failed: " + ((e && e.stack) || e));
      }
    });
  });
  req.pipe(out);
}

// ---- MCP server management ----------------------------------------------------
// claude: drive the official `claude mcp` CLI (user scope) and read the result
// back from ~/.claude.json. codex: prefer `codex mcp`; fall back to editing
// ~/.codex/config.toml [mcp_servers.<name>] sections directly.
const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function listMcpClaude() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HOME, ".claude.json"), "utf8"));
    const servers = j && j.mcpServers && typeof j.mcpServers === "object" ? j.mcpServers : {};
    return Object.keys(servers).slice(0, 50).map((name) => ({
      name,
      command: String(servers[name].command || servers[name].url || ""),
      args: Array.isArray(servers[name].args) ? servers[name].args.map(String) : [],
    }));
  } catch { return []; }
}
function listMcpCodex() {
  try {
    const toml = fs.readFileSync(path.join(HOME, ".codex", "config.toml"), "utf8");
    const out = [];
    const re = /^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/gm;
    let m;
    while ((m = re.exec(toml)) && out.length < 50) {
      const tail = toml.slice(m.index + m[0].length);
      const section = tail.slice(0, (tail.match(/^\[/m) || { index: tail.length }).index);
      const cmd = (section.match(/^command\s*=\s*"([^"]*)"/m) || [])[1] || "";
      let args = [];
      const am = section.match(/^args\s*=\s*\[([^\]]*)\]/m);
      if (am) args = (am[1].match(/"((?:[^"\\]|\\.)*)"/g) || []).map((s) => s.slice(1, -1));
      out.push({ name: m[1], command: cmd, args });
    }
    return out;
  } catch { return []; }
}
function handleMcpList(res) {
  if (AGENT_KIND === "codex") return jsonRes(res, 200, { servers: listMcpCodex() });
  return jsonRes(res, 200, { servers: listMcpClaude() });
}
function handleMcpAdd(res, body) {
  let name = "", command = "", args = [];
  try { const j = JSON.parse(body || "{}"); name = String(j.name || "").trim(); command = String(j.command || "").trim(); args = Array.isArray(j.args) ? j.args.map(String).slice(0, 20) : []; } catch {}
  if (!MCP_NAME_RE.test(name)) return jsonRes(res, 400, { error: "server name: letters, digits, _ or - (max 40)" });
  if (!command || command.length > 300 || command.startsWith("-")) return jsonRes(res, 400, { error: "command required" });
  if (args.some((a) => a.length > 200)) return jsonRes(res, 400, { error: "argument too long" });
  if (AGENT_KIND === "codex") {
    execFile(CODEX, ["mcp", "add", name, "--", command, ...args], { env: AGENT_ENV, cwd: HOME, timeout: 15000 }, (err, so, se) => {
      if (!err) return jsonRes(res, 200, { ok: true });
      // Older codex without `mcp` subcommands: append the TOML section ourselves.
      try {
        const file = path.join(HOME, ".codex", "config.toml");
        let toml = ""; try { toml = fs.readFileSync(file, "utf8"); } catch {}
        if (new RegExp("^\\[mcp_servers\\." + name + "\\]\\s*$", "m").test(toml)) return jsonRes(res, 409, { error: "a server with that name already exists" });
        const block = "\n[mcp_servers." + name + "]\ncommand = " + JSON.stringify(command) + "\nargs = [" + args.map((a) => JSON.stringify(a)).join(", ") + "]\n";
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, block);
        jsonRes(res, 200, { ok: true });
      } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
    });
    return;
  }
  execFile(CLAUDE, ["mcp", "add", "-s", "user", name, "--", command, ...args], { env: AGENT_ENV, cwd: HOME, timeout: 15000 }, (err, so, se) => {
    if (err) return jsonRes(res, 500, { error: "claude mcp add failed: " + String(se || so || "").slice(0, 200) });
    jsonRes(res, 200, { ok: true });
  });
}
function handleMcpRemove(res, name) {
  if (!MCP_NAME_RE.test(name)) return jsonRes(res, 400, { error: "bad name" });
  if (AGENT_KIND === "codex") {
    execFile(CODEX, ["mcp", "remove", name], { env: AGENT_ENV, cwd: HOME, timeout: 15000 }, (err) => {
      if (!err) return jsonRes(res, 200, { ok: true });
      try {
        const file = path.join(HOME, ".codex", "config.toml");
        const toml = fs.readFileSync(file, "utf8");
        // Strip the section: its header through (not including) the next header.
        const re = new RegExp("^\\[mcp_servers\\." + name + "\\][^]*?(?=^\\[|$(?![^]))", "m");
        if (!re.test(toml)) return jsonRes(res, 404, { error: "not found" });
        fs.writeFileSync(file, toml.replace(re, ""));
        jsonRes(res, 200, { ok: true });
      } catch (e) { jsonRes(res, 500, { error: String((e && e.message) || e) }); }
    });
    return;
  }
  execFile(CLAUDE, ["mcp", "remove", "-s", "user", name], { env: AGENT_ENV, cwd: HOME, timeout: 15000 }, (err, so, se) => {
    if (err) return jsonRes(res, 500, { error: "claude mcp remove failed: " + String(se || so || "").slice(0, 200) });
    jsonRes(res, 200, { ok: true });
  });
}

// ---- permission presets -------------------------------------------------------
// ~/.hivra/agent-restrict: "" (full, today's behavior) | "limited" | "readonly".
// claude: limited = keep YOLO but --disallowedTools Bash; readonly = drop
// --dangerously-skip-permissions (headless print mode then auto-denies mutating
// tools). codex: limited = --sandbox workspace-write; readonly = --sandbox
// read-only (both replace the bypass flag). Absent file = exactly current args.
const RESTRICTS = ["", "limited", "readonly"];
function readRestrict() {
  try {
    const v = fs.readFileSync(path.join(HOME, ".hivra", "agent-restrict"), "utf8").trim();
    if (RESTRICTS.includes(v)) return v;
  } catch {}
  return "";
}
function handleRestrictGet(res) {
  jsonRes(res, 200, { restrict: readRestrict() || null, agentKind: AGENT_KIND });
}
function handleRestrictSet(res, body) {
  let v = "";
  try { v = String((JSON.parse(body || "{}")).restrict || "").trim(); } catch {}
  if (!RESTRICTS.includes(v)) return jsonRes(res, 400, { ok: false, error: "restrict must be one of: (empty), limited, readonly" });
  const file = path.join(HOME, ".hivra", "agent-restrict");
  try {
    if (!v) { try { fs.unlinkSync(file); } catch {} return jsonRes(res, 200, { ok: true, restrict: null }); }
    fs.writeFileSync(file, v + "\n");
    jsonRes(res, 200, { ok: true, restrict: v });
  } catch (e) { jsonRes(res, 500, { ok: false, error: String((e && e.message) || e) }); }
}

// ---- per-box model override ------------------------------------------------
// The dashboard's Manage tab writes ~/.hivra/agent-model; each chat spawn reads
// it fresh, so a change applies on the NEXT turn with no service restart. Empty/
// absent = the CLI's own default. Charset-clamped on write AND read (defense).
// Brackets are real: claude accepts "sonnet[1m]" / "claude-opus-4-8[1m]" aliases.
const MODEL_RE = /^[A-Za-z0-9._:\/\[\]-]{1,64}$/;
function readAgentModel() {
  try {
    const m = fs.readFileSync(path.join(HOME, ".hivra", "agent-model"), "utf8").trim();
    if (m && MODEL_RE.test(m)) return m;
  } catch {}
  return "";
}
function handleModelGet(res) {
  jsonRes(res, 200, { agentKind: AGENT_KIND, model: readAgentModel() || null });
}
function handleModelSet(res, body) {
  let model = "";
  try { model = String((JSON.parse(body || "{}")).model || "").trim(); } catch {}
  const file = path.join(HOME, ".hivra", "agent-model");
  try {
    if (!model) {
      try { fs.unlinkSync(file); } catch {}
      return jsonRes(res, 200, { ok: true, model: null });
    }
    if (!MODEL_RE.test(model)) return jsonRes(res, 400, { ok: false, error: "model id doesn't look right (letters, digits, . _ : / - only, max 64)" });
    fs.writeFileSync(file, model + "\n");
    jsonRes(res, 200, { ok: true, model });
  } catch (e) { jsonRes(res, 500, { ok: false, error: String((e && e.message) || e) }); }
}

// ---- Hermes's own model (Manage → Model) -------------------------------------
// Hermes keeps its model in its own config (model.default), the setting its own
// model picker writes, and uses it for new chats. Hivra reads and writes it only
// through Hermes's own CLI, so Hermes validates the change. Hivra offers Venice
// models, so a Hermes the owner pointed at another provider is left alone.
function hermesConfigGet(key) {
  return new Promise((resolve) => {
    try {
      execFile(HERMES_BIN, ["config", "get", key], { env: AGENT_ENV, cwd: HOME, timeout: 20000, maxBuffer: 16 * 1024 },
        (err, stdout) => resolve(err ? null : String(stdout || "").trim().split("\n", 1)[0].trim() || null));
    } catch { resolve(null); }
  });
}
function hermesUsesVenice(baseUrl) {
  try {
    const u = new URL(baseUrl || "");
    return u.protocol === "https:" && (u.hostname === "api.venice.ai" || /^\/api\/managed-venice\/v1\/?$/.test(u.pathname));
  } catch { return false; }
}
async function hermesModelState() {
  const [model, baseUrl] = await Promise.all([hermesConfigGet("model.default"), hermesConfigGet("model.base_url")]);
  return { model: model && MODEL_RE.test(model) ? model : null, provider: hermesUsesVenice(baseUrl) ? "venice" : "other" };
}
function handleHermesModelGet(res) {
  hermesModelState().then((state) => jsonRes(res, 200, { agentKind: AGENT_KIND, hermesConfig: true, ...state }),
    () => jsonRes(res, 503, { error: "Hermes did not report its model" }));
}
let hermesModelWriting = false;
function handleHermesModelSet(res, body) {
  let model = "";
  try { model = String((JSON.parse(body || "{}")).model || "").trim(); } catch {}
  if (!model || !MODEL_RE.test(model)) return jsonRes(res, 400, { ok: false, error: "Pick a model from the list." });
  if (hermesModelWriting) return jsonRes(res, 409, { ok: false, error: "Hermes is already changing its model. Try again in a moment." });
  if (agentAppUpdating()) return jsonRes(res, 409, { ok: false, error: "Hermes is being updated. Try again when the update finishes." });
  hermesModelWriting = true;
  hermesModelState().then((state) => {
    if (state.provider !== "venice") {
      hermesModelWriting = false;
      return jsonRes(res, 409, { ok: false, error: "Hermes uses a provider set up in Hermes itself, so change its model there." });
    }
    execFile(HERMES_BIN, ["config", "set", "model.default", model], { env: AGENT_ENV, cwd: HOME, timeout: 30000, maxBuffer: 64 * 1024 }, (err) => {
      hermesModelWriting = false;
      if (err) return jsonRes(res, 500, { ok: false, error: "Hermes could not save the model. Nothing changed." });
      jsonRes(res, 200, { ok: true, model });
    });
  }, () => { hermesModelWriting = false; jsonRes(res, 503, { ok: false, error: "Hermes did not report its model" }); });
}

// ---- Hermes restore points (Manage → Restore points) ---------------------------
// Hermes's own checkpoints: before it changes files in a turn, Hermes snapshots
// the project into its shadow git store (~/.hermes/checkpoints), and the owner
// rolls back from any Hermes chat with /rollback (or /undo). Hivra only flips
// Hermes's own checkpoints.enabled through Hermes's CLI; Hermes keeps the store,
// its size cap and its pruning. The gateway picks the change up on the next turn.
function hermesRestorePointsState() {
  return hermesConfigGet("checkpoints.enabled").then((value) => {
    const v = String(value || "").trim().toLowerCase();
    return { enabled: v === "true" || v === "1" || v === "yes" || v === "on" };
  });
}
function handleHermesRestorePointsGet(res) {
  if (AGENT_KIND !== "hermes") return jsonRes(res, 404, { error: "restore points are a Hermes setting" });
  hermesRestorePointsState().then((state) => jsonRes(res, 200, { agentKind: AGENT_KIND, hermesConfig: true, ...state }),
    () => jsonRes(res, 503, { error: "Hermes did not report its restore point setting" }));
}
let hermesRestorePointsWriting = false;
function handleHermesRestorePointsSet(res, body) {
  if (AGENT_KIND !== "hermes") return jsonRes(res, 404, { ok: false, error: "restore points are a Hermes setting" });
  let enabled = null;
  try { const j = JSON.parse(body || "{}"); if (typeof j.enabled === "boolean") enabled = j.enabled; } catch {}
  if (enabled === null) return jsonRes(res, 400, { ok: false, error: "Say whether restore points should be on or off." });
  if (hermesRestorePointsWriting) return jsonRes(res, 409, { ok: false, error: "Hermes is already changing this setting. Try again in a moment." });
  if (agentAppUpdating()) return jsonRes(res, 409, { ok: false, error: "Hermes is being updated. Try again when the update finishes." });
  hermesRestorePointsWriting = true;
  execFile(HERMES_BIN, ["config", "set", "checkpoints.enabled", enabled ? "true" : "false"], { env: AGENT_ENV, cwd: HOME, timeout: 30000, maxBuffer: 64 * 1024 }, (err) => {
    hermesRestorePointsWriting = false;
    if (err) return jsonRes(res, 500, { ok: false, error: "Hermes could not save the setting. Nothing changed." });
    jsonRes(res, 200, { ok: true, enabled });
  });
}

// ---- alternative LLM provider (Venice byok / managed gateway) ----------------
// ~/.hivra/llm-provider.json: { provider:"venice", baseUrl, apiKey, model }.
// Legacy provision/bootstrap and explicit POST /api/llm remain compatible until
// the control plane adopts /api/llm/application. V1 receipts then fence legacy
// writes. Each chat spawn reads it fresh — set/clear applies on the
// NEXT turn, no restart. codex-only today: codex accepts per-spawn custom
// model_providers overrides (-c flags + env_key); claude speaks Anthropic
// Messages and needs the gateway shim before it can point anywhere else.
const LLM_FILE = () => path.join(HOME, ".hivra", "llm-provider.json");
const LLM_BASEURL_RE = /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._\/-]*)?$/;
const LLM_KEY_RE = /^[\x21-\x7e]{8,256}$/; // printable ASCII, no spaces
const llmApplication = createLlmApplicationStore({ directory: path.join(HOME, ".hivra"), apiToken: API_TOKEN, runtime: AGENT_KIND });
function readLlmProvider() {
  if (AGENT_KIND === "codex") return llmApplication.readProvider();
  try {
    const j = JSON.parse(fs.readFileSync(LLM_FILE(), "utf8"));
    if (
      j && j.provider === "venice" &&
      typeof j.baseUrl === "string" && LLM_BASEURL_RE.test(j.baseUrl) &&
      typeof j.apiKey === "string" && LLM_KEY_RE.test(j.apiKey)
    ) {
      return {
        provider: "venice",
        baseUrl: j.baseUrl.replace(/\/+$/, ""),
        apiKey: j.apiKey,
        model: typeof j.model === "string" && MODEL_RE.test(j.model) ? j.model : "",
      };
    }
  } catch {}
  return null;
}
// ---- OpenClaw model provider (managed Venice / BYO any) ---------------------
// OpenClaw is a daemon that reads its provider from ~/.openclaw/openclaw.json, not
// the per-spawn ~/.hivra/llm-provider.json the chat CLIs use. So for openclaw the
// /api/llm endpoint writes the provider into openclaw.json via the gateway's OWN
// schema-validated config writer (`openclaw config patch` — a bad patch is rejected
// rather than crash-looping the daemon) and restarts the gateway. Supports managed
// Venice + BYO any: OpenAI-compatible (api openai-completions, baseUrl+key) and
// Anthropic (api anthropic-messages, key only). Key rides browser→box direct.
const OC_CFG = () => path.join(HOME, ".openclaw", "openclaw.json");
const OC_PROVIDER_RE = /^[a-z][a-z0-9-]{0,30}$/;
const OC_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
function readOpenclawProvider() {
  try {
    const j = JSON.parse(fs.readFileSync(OC_CFG(), "utf8"));
    const primary = j && j.agents && j.agents.defaults && j.agents.defaults.model && j.agents.defaults.model.primary;
    const providers = (j && j.models && j.models.providers) || {};
    if (typeof primary === "string" && primary.includes("/")) {
      const id = primary.slice(0, primary.indexOf("/"));
      const p = providers[id] || {};
      return { provider: id, api: p.api || null, baseUrl: p.baseUrl || null, model: primary.slice(primary.indexOf("/") + 1) || null, hasKey: Boolean(p.apiKey) };
    }
  } catch {}
  return null;
}
function applyOpenclawLlm(res, j) {
  const provider = String((j && j.provider) || "").toLowerCase();
  // `api` is optional: the existing dashboard venice payload omits it, so default
  // by provider — anthropic → anthropic-messages, everything else (venice/openai/
  // any OpenAI-compatible) → openai-completions. Callers may pass it explicitly for BYO.
  const api = String((j && j.api) || (provider === "anthropic" ? "anthropic-messages" : "openai-completions")).toLowerCase();
  const apiKey = String((j && j.apiKey) || "");
  const model = String((j && j.model) || "");
  const baseUrl = typeof (j && j.baseUrl) === "string" ? j.baseUrl.replace(/\/+$/, "") : "";
  if (!OC_PROVIDER_RE.test(provider)) return jsonRes(res, 400, { ok: false, error: "provider id looks wrong (lowercase letters/digits/-, max 31)" });
  if (!OC_APIS.has(api)) return jsonRes(res, 400, { ok: false, error: "unsupported api (openai-completions | anthropic-messages | openai-responses)" });
  if (!LLM_KEY_RE.test(apiKey)) return jsonRes(res, 400, { ok: false, error: "apiKey doesn't look right" });
  if (!MODEL_RE.test(model)) return jsonRes(res, 400, { ok: false, error: "model id doesn't look right" });
  const needsBase = api !== "anthropic-messages";
  if (needsBase && !LLM_BASEURL_RE.test(baseUrl)) return jsonRes(res, 400, { ok: false, error: "baseUrl doesn't look right (https URL)" });
  const block = { api, apiKey, models: [{ id: model, name: model, contextWindow: 200000, maxTokens: 8192, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false }] };
  if (needsBase) block.baseUrl = baseUrl;
  // Venice's chat schema is strict: OpenClaw's DeepSeek-native `thinking` field
  // (sent for deepseek-v4 ids) is a 400 there, so Venice models speak plain OpenAI.
  if (provider === "venice" && api === "openai-completions") block.models[0].compat = { thinkingFormat: "openai" };
  const primary = provider + "/" + model;
  // agents.defaults.model = { primary } and agents.defaults.models = { "<primary>": {} }
  // are SIBLINGS under defaults (the runtime loader is lax, but `config patch` is
  // schema-strict and rejects models nested under model).
  const patch = {
    models: { mode: "merge", providers: { [provider]: block } },
    agents: { defaults: { model: { primary }, models: { [primary]: {} } } },
  };
  // 1) schema-validated write of the provider block.
  const cp = spawn("openclaw", ["config", "patch", "--stdin"], { env: AGENT_ENV });
  let cperr = "";
  cp.stderr.on("data", (d) => { cperr += d; });
  cp.on("error", (e) => jsonRes(res, 500, { ok: false, error: "config patch spawn failed: " + e.message }));
  cp.on("close", (code) => {
    if (code !== 0) return jsonRes(res, 400, { ok: false, error: "config rejected: " + (cperr.slice(0, 300) || ("exit " + code)) });
    // 2) restart the gateway so the new provider loads (scoped sudo helper).
    const rs = spawn("sudo", ["-n", "/usr/local/bin/hivra-openclaw-apply", "restart"], { env: AGENT_ENV });
    let rserr = "";
    rs.stderr.on("data", (d) => { rserr += d; });
    rs.on("error", (e) => jsonRes(res, 500, { ok: false, error: "restart spawn failed: " + e.message }));
    rs.on("close", (rc) => {
      if (rc !== 0) return jsonRes(res, 500, { ok: false, error: "gateway restart failed: " + (rserr.slice(0, 200) || ("exit " + rc)) });
      jsonRes(res, 200, { ok: true, provider, api, model });
    });
  });
  try { cp.stdin.write(JSON.stringify(patch)); cp.stdin.end(); } catch (e) { /* close handler reports */ }
}

function handleLlmGet(res) {
  res.setHeader("Cache-Control", "no-store");
  if (AGENT_KIND === "codex") {
    try {
      const state = llmApplication.inspect();
      return jsonRes(res, 200, { agentKind: AGENT_KIND, provider: state.provider, model: state.model, providerChatProtocol: "responses-v1" });
    } catch (error) { return llmApplicationFailure(res, error); }
  }
  if (AGENT_KIND === "openclaw") {
    const oc = readOpenclawProvider();
    // Never echo the key.
    return jsonRes(res, 200, { agentKind: AGENT_KIND, provider: oc ? oc.provider : null, api: oc ? oc.api : null, baseUrl: oc ? oc.baseUrl : null, model: oc ? oc.model : null, configured: Boolean(oc && oc.hasKey) });
  }
  const llm = readLlmProvider();
  // Never echo the key — the dashboard server is the only key custodian.
  jsonRes(res, 200, { agentKind: AGENT_KIND, provider: llm ? llm.provider : null, model: llm ? llm.model || null : null });
}
function handleLlmSet(res, body) {
  res.setHeader("Cache-Control", "no-store");
  let j;
  try { j = JSON.parse(body); } catch { return llmApplicationFailure(res, new LlmApplicationError("invalid_request")); }
  if (!j || typeof j !== "object" || Array.isArray(j)) return llmApplicationFailure(res, new LlmApplicationError("invalid_request"));
  try {
    // OpenClaw stores its provider in openclaw.json (daemon), not the per-spawn
    // ~/.hivra/llm-provider.json — and it must always have one (no keyless box).
    if (AGENT_KIND === "openclaw") {
      if (!j || !j.provider) return jsonRes(res, 400, { ok: false, error: "OpenClaw needs a provider — pick managed Venice or paste a key" });
      return applyOpenclawLlm(res, j);
    }
    if (AGENT_KIND !== "codex") return jsonRes(res, 400, { ok: false, error: "alternative LLM providers aren't supported for this agent yet" });
    const clear = Object.keys(j).length === 0 || (Object.keys(j).length === 1 && j.provider === null);
    const state = llmApplication.applyLegacy(clear ? null : j);
    jsonRes(res, 200, { ok: true, provider: state.provider, model: state.model });
  } catch (error) { llmApplicationFailure(res, error); }
}

function llmApplicationFailure(res, error) {
  const code = error instanceof LlmApplicationError ? error.code : "storage_unavailable";
  const status = code === "invalid_request" ? 400
    : ["state_conflict", "operation_conflict", "application_protocol_required", "unsupported_runtime"].includes(code) ? 409 : 503;
  res.setHeader("Cache-Control", "no-store");
  jsonRes(res, status, { ok: false, code, error: "Model settings could not be confirmed. Check the recorded operation before retrying." });
}

function handleLlmApplication(req, res) {
  res.setHeader("Cache-Control", "no-store");
  // Durable application is a control-plane protocol, not ambient cookie auth.
  if (!bearerAuthed(req)) return jsonRes(res, 401, { ok: false, error: "unauthorized" });
  if (req.method === "GET") {
    try { return jsonRes(res, 200, { ok: true, ...llmApplication.inspect() }); }
    catch (error) { return llmApplicationFailure(res, error); }
  }
  if (req.method !== "POST") return jsonRes(res, 405, { ok: false, error: "method_not_allowed" });
  let body = "", size = 0, done = false;
  const timeout = setTimeout(() => {
    if (done) return;
    done = true;
    res.setHeader("Connection", "close");
    res.once("finish", () => req.destroy());
    jsonRes(res, 408, { ok: false, code: "request_timeout" });
  }, 5000);
  req.on("data", chunk => {
    if (done) return;
    size += chunk.length;
    if (size > 16 * 1024) {
      done = true; clearTimeout(timeout);
      res.setHeader("Connection", "close");
      res.once("finish", () => req.destroy());
      jsonRes(res, 413, { ok: false, code: "request_too_large" });
    } else body += chunk;
  });
  req.on("aborted", () => { done = true; clearTimeout(timeout); });
  req.on("error", () => { done = true; clearTimeout(timeout); });
  req.on("end", () => {
    clearTimeout(timeout);
    if (done) return;
    done = true;
    let input;
    try { input = JSON.parse(body); }
    catch { return llmApplicationFailure(res, new LlmApplicationError("invalid_request")); }
    try { jsonRes(res, 200, { ok: true, ...llmApplication.apply(input) }); }
    catch (error) { llmApplicationFailure(res, error); }
  });
}

// Generic-agent command (for any CLI with NO structured output). Configured by
// the provisioner as JSON at ~/.hivra/agent-cmd.json:
//   { "bin": "/path/to/cli", "args": ["--flag"], "promptVia": "stdin" | "arg" }
// or the HIVRA_AGENT_CMD env (bin only, prompt via stdin). The prompt is passed
// via stdin or as a spawn arg (execve, no shell) so arbitrary user text is safe.
function readGenericCmd() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HOME, ".hivra", "agent-cmd.json"), "utf8"));
    if (j && typeof j.bin === "string" && j.bin) {
      return { bin: j.bin, args: Array.isArray(j.args) ? j.args.map(String) : [], promptVia: j.promptVia === "arg" ? "arg" : "stdin" };
    }
  } catch {}
  if (process.env.HIVRA_AGENT_CMD) return { bin: process.env.HIVRA_AGENT_CMD, args: [], promptVia: "stdin" };
  return null;
}

// Reasoning effort for a chat turn. POST /api/chat takes an optional `effort`
// that must be exactly one of CHAT_EFFORT_LEVELS; anything else (absent, other
// case, other type, unknown word) is ignored and the turn runs with no flag.
// Only the two CLI agents take it, and only from the first version whose option
// was checked to accept every level (read from each pinned package, see
// provisioner/README.md "Chat effort"):
//  - Claude Code: `--effort <level>` takes low, medium, high, xhigh and max from
//    2.1.117 (2.1.100 stops at max without xhigh, and a value its list lacks
//    ends the turn with a usage error). 2.1.292, the pin, takes the same five.
//  - Codex: `-c model_reasoning_effort="<level>"`. 0.149.1, the pin, parses
//    minimal, low, medium, high, xhigh, max and ultra, but whether a model takes
//    the top ones is the model's call, so the gateway stops at xhigh and maps
//    `max` down to it. That mapping is the whole Codex difference.
// The gateway advertises the levels it will pass as `chatEffort` on /api/meta
// (nothing for a CLI that is older, not yet probed, or any other agent kind), so
// the dashboard shows the picker exactly when choosing a level has an effect.
const CHAT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const CHAT_EFFORT_CODEX = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
const CHAT_EFFORT_MIN_CLI = { claude: [2, 1, 117], codex: [0, 149, 1] };
function chatEffortLevel(raw) {
  return typeof raw === "string" && CHAT_EFFORT_LEVELS.includes(raw) ? raw : null;
}
function chatEffortAdvertised() {
  const need = CHAT_EFFORT_MIN_CLI[AGENT_KIND];
  if (COMPUTER_PROFILE || !AGENT_CLI || !need) return null;
  probeAgentCli();
  const have = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(agentCliVersion || ""));
  if (!have) return null;
  const at = [Number(have[1]), Number(have[2]), Number(have[3])];
  const older = at[0] !== need[0] ? at[0] < need[0] : at[1] !== need[1] ? at[1] < need[1] : at[2] < need[2];
  if (older) return null;
  return AGENT_KIND === "codex" ? [...new Set(CHAT_EFFORT_LEVELS.map((level) => CHAT_EFFORT_CODEX[level]))] : CHAT_EFFORT_LEVELS.slice();
}

// Resolve how to spawn the agent for one chat turn. `textMode` distinguishes the
// two stream shapes: structured agents (claude/codex) emit their own NDJSON which
// we pass through; a generic agent emits plain text which we wrap as `_text`.
// `effort` is a level already checked by chatEffortLevel(), or null.
function resolveChatSpawn(message, sessionId, images, effort) {
  if (COMPUTER_PROFILE) return { error: "this computer has no agent chat surface" };
  if (AGENT_KIND === "aeon" || AGENT_KIND === "openclaw" || AGENT_KIND === "agent-zero" || AGENT_KIND === "hermes" || AGENT_KIND === "openbot" || AGENT_KIND === "nuphos"
    || (AGENT_KIND === "catalog-app" && (!CATALOG_APP || CATALOG_APP.hostPort))) {
    // Hosted dashboard runtimes have no /api/chat surface; the user works in the app's own web UI behind the gate.
    return { error: "this agent has no chat surface" };
  }
  const restrict = readRestrict();
  if (AGENT_KIND === "codex") {
    // codex exec [resume <id>] --json … <prompt>. --dangerously-bypass… is the
    // YOLO mode for a single-tenant box the user owns. NOTE: `exec resume` does
    // NOT accept -C/--cd (it reuses the session cwd; we also spawn with cwd=HOME),
    // so -C only goes on fresh runs — passing it to resume kills every 2nd turn.
    // -m and -i ARE accepted by both fresh and resume (verified via --help).
    const flags = ["--json", "--skip-git-repo-check"];
    if (restrict === "readonly") flags.push("--sandbox", "read-only");
    else if (restrict === "limited") flags.push("--sandbox", "workspace-write");
    else flags.push("--dangerously-bypass-approvals-and-sandbox");
    // Alternative LLM provider: define a custom model_provider per spawn via -c
    // overrides (never touching ~/.codex/config.toml — marketplaces own writes
    // there) and pass the key via env_key indirection so it never hits argv.
    // While active, the provider's model wins over the agent-model override —
    // ChatGPT model ids (gpt-5.5 etc.) don't exist on Venice.
    const llm = readLlmProvider();
    let llmEnv = null;
    if (llm) {
      flags.push(
        "-c", 'model_providers.venice.name="Venice"',
        "-c", `model_providers.venice.base_url="${llm.baseUrl}"`,
        "-c", 'model_providers.venice.env_key="HIVRA_LLM_API_KEY"',
        "-c", 'model_providers.venice.wire_api="responses"',
        "-c", 'model_providers.venice.requires_openai_auth=false',
        "-c", 'model_providers.venice.supports_websockets=false',
        "-c", 'web_search="disabled"',
        "-c", 'model_provider="venice"',
      );
      if (llm.model) flags.push("-m", llm.model);
      // Layer the Venice key onto the full chat env (chatSpawnEnv includes the
      // bankr wallet vars), not bare AGENT_ENV — so venice + bankr coexist.
      llmEnv = Object.assign({}, chatSpawnEnv(), { HIVRA_LLM_API_KEY: llm.apiKey });
    } else {
      const model = readAgentModel();
      if (model) flags.push("-m", model);
    }
    // Reasoning effort rides on the command line like the provider overrides, so
    // it applies to fresh and resumed turns and to a Venice provider alike.
    if (effort && chatEffortAdvertised()) flags.push("-c", `model_reasoning_effort="${CHAT_EFFORT_CODEX[effort]}"`);
    for (const img of images || []) flags.push("-i", img);
    // An attached agent's own config.toml cannot switch off the AGENTS.md
    // Hivra wrote in its starting folder: pin Codex's project-doc budget on
    // the command line (spike S3: a config.toml project_doc_max_bytes = 0
    // drops the file; the command-line value wins).
    if (ATTACHED) flags.push("-c", "project_doc_max_bytes=32768");
    const resume = sessionId && /^[0-9a-f-]{8,}$/i.test(sessionId);
    // Spike S3 on Codex 0.149.1: a resumed turn takes its working folder from
    // -C given to `exec` before `resume` (or the spawn cwd), never from the
    // session file the agent can edit, and reads that folder's AGENTS.md again.
    // So an attached agent resumes in its root-owned starting folder too.
    const args = resume
      ? (ATTACHED ? ["exec", "-C", AGENT_WORKDIR, "resume", ...flags, sessionId, message] : ["exec", "resume", ...flags, sessionId, message])
      : ["exec", ...flags, "-C", AGENT_WORKDIR, message];
    return { bin: CODEX, args, useStdin: false, textMode: false, env: llmEnv };
  }
  if (AGENT_KIND === "generic" || AGENT_KIND === "catalog-app") {
    const cmd = readGenericCmd();
    if (!cmd) return { error: "no generic agent command configured (~/.hivra/agent-cmd.json)" };
    const args = cmd.promptVia === "arg" ? [...cmd.args, message] : [...cmd.args];
    let extraEnv = null;
    if (cmd.envFile && typeof cmd.envFile === "string") {
      try {
        const parsedEnv = {};
        for (const line of fs.readFileSync(cmd.envFile, "utf8").split(/\r?\n/)) {
          const idx = line.indexOf("=");
          if (idx > 0) {
            const k = line.slice(0, idx).trim();
            if (/^[A-Z][A-Z0-9_]{0,63}$/.test(k)) parsedEnv[k] = line.slice(idx + 1);
          }
        }
        extraEnv = Object.assign({}, chatSpawnEnv(), parsedEnv);
      } catch {}
    }
    return { bin: cmd.bin, args, useStdin: cmd.promptVia !== "arg", textMode: true, env: extraEnv };
  }
  // claude: restrict=readonly drops the permission skip (headless print mode then
  // auto-denies mutating tools); limited keeps it but disallows the shell.
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  if (restrict !== "readonly") args.push("--dangerously-skip-permissions");
  if (restrict === "limited") args.push("--disallowedTools", "Bash");
  const model = readAgentModel();
  if (model) args.push("--model", model); // alias (sonnet/opus/haiku) or full id
  if (effort && chatEffortAdvertised()) args.push("--effort", effort);
  if (sessionId && /^[0-9a-f-]{8,}$/i.test(sessionId)) args.push("--resume", sessionId);
  return { bin: CLAUDE, args, useStdin: true, textMode: false }; // claude reads the prompt from stdin
}

// Chat turns run detached from the HTTP request that starts them (see
// ./chat-runs.cjs): the request starts a run and tails its log, so closing the
// browser no longer ends the agent's work. Only chat runtimes load the store.
const CHAT_RUNS_MODULE = !COMPUTER_PROFILE && (["claude", "codex", "generic"].includes(AGENT_KIND)
  || (AGENT_KIND === "catalog-app" && CATALOG_APP && !CATALOG_APP.hostPort && Boolean(CATALOG_APP.cliChat)))
  ? require("./chat-runs.cjs") : null;
const CHAT_RUNS = CHAT_RUNS_MODULE ? CHAT_RUNS_MODULE.createChatRunStore({ root: path.join(HOME, ".hivra", "chat-runs") }) : null;
function logChatStreamError(error) {
  console.error("hivra-chat: chat run stream failed: " + ((error && error.stack) || error));
}
const CHAT_STREAM_HEADERS = {
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
  "Connection": "keep-alive",
  "Access-Control-Expose-Headers": "X-Hivra-Run-Id, X-Hivra-Run-State",
};

function admittedAttachmentPaths(raw) {
  // Validate actual filesystem objects, not just names. This prevents accidental
  // alias disclosure; it is not a sandbox against the same user's running CLI,
  // which already has filesystem authority and can change/read its own files.
  const admitted = [];
  for (const relative of (Array.isArray(raw) ? raw.map(String).slice(0, 5) : [])) {
    try { admitted.push(GUARDED_FILES.inspectFile(relative).filename); } catch {}
  }
  return admitted;
}
function handleChat(req, res) {
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 2e6) req.destroy(); });
  req.on("end", () => {
    let message, sessionId, imagesRaw, runId, clientRef, detach, effort;
    try {
      const j = JSON.parse(body);
      message = j.message; sessionId = j.sessionId; imagesRaw = j.images;
      runId = j.runId; clientRef = j.clientRef; detach = j.detach === true;
      effort = chatEffortLevel(j.effort);
    }
    catch (e) { res.writeHead(400); return res.end("bad json"); }
    if (!message || typeof message !== "string") { res.writeHead(400); return res.end("no message"); }

    // Attachments: previously-uploaded paths under HOME. Codex only accepts
    // raster images via -i; non-image files (PDF, text, code, etc.) are passed
    // as a path preamble so Codex can read them without failing CLI parsing.
    const attachments = admittedAttachmentPaths(imagesRaw);
    const CODEX_IMAGE_RE = /\.(?:png|jpe?g|gif|webp)$/i;
    const codexImageAttachments = AGENT_KIND === "codex"
      ? attachments.filter((p) => CODEX_IMAGE_RE.test(p))
      : [];
    const promptAttachments = AGENT_KIND === "codex"
      ? attachments.filter((p) => !CODEX_IMAGE_RE.test(p))
      : attachments;
    let sendMsg = message;
    if (promptAttachments.length) {
      sendMsg = "Attached file(s) from the user — read them as needed:\n" + promptAttachments.join("\n") + "\n\n" + message;
    }

    let spawnCfg;
    try { spawnCfg = resolveChatSpawn(sendMsg, sessionId, codexImageAttachments, effort); }
    catch (error) { return llmApplicationFailure(res, error); }
    if (spawnCfg.error) { res.writeHead(400); return res.end(spawnCfg.error); }
    if (!CHAT_RUNS) return jsonRes(res, 409, { error: "agent chat is unavailable for this computer" });
    const { bin, args, useStdin, textMode } = spawnCfg;
    // venice-active spawns carry their own env (chatSpawnEnv + HIVRA_LLM_API_KEY);
    // everything else uses the shared chat env (AGENT_ENV + bankr wallet vars).
    const spawnEnv = spawnCfg.env || chatSpawnEnv();

    let started;
    try {
      started = CHAT_RUNS.start({
        runId, clientRef, detached: detach, agentKind: AGENT_KIND, title: message.slice(0, 120), admit: agentCliUpdateRefusal,
        resumeSessionId: typeof sessionId === "string" ? sessionId : null,
        bin, args, cwd: AGENT_WORKDIR, env: spawnEnv, textMode, stdinText: useStdin ? sendMsg : null,
      });
    } catch (error) {
      if (error instanceof CHAT_RUNS_MODULE.ChatRunError) return jsonRes(res, error.status, { error: error.message, code: error.code });
      console.error("hivra-chat: chat run could not start: " + ((error && error.stack) || error));
      return jsonRes(res, 500, { error: "The agent run could not be started." });
    }
    const run = started.record.meta;
    res.writeHead(200, { ...CHAT_STREAM_HEADERS, "X-Hivra-Run-Id": run.runId });
    try {
      CHAT_RUNS.stream(run.runId, res, {
        preface: { type: "_run", runId: run.runId, detached: run.detached },
        // Callers that did not opt into detached runs keep the historical
        // contract: their disconnect stops the turn. Older dashboards abort the
        // fetch as their Stop button. The computer's own chat page (app.js)
        // sends detach and stops a run through POST /api/chat/runs/<id>/stop.
        onClientClose: run.detached ? undefined : () => CHAT_RUNS.stop(run.runId, "disconnect"),
        onError: logChatStreamError,
      });
    } catch (error) {
      // The run keeps going; the client can re-attach through /api/chat/runs.
      logChatStreamError(error);
      res.end();
    }
  });
}

// ---- persistent terminal sessions -------------------------------------------
// Terminal tabs run in private tmux servers started by hivra-agent-shell:
// "agent" is the agent Terminal, "box" the Box Terminal, and each tab's session
// is "<surface>-<slot>". Closing a tab only detaches, so the dashboard lists live
// sessions to restore its tabs after a refresh and ends one explicitly.
const TERMINAL_SOCKETS = { agent: "hivra-agent", box: "hivra-box" };
const TERMINAL_SESSION_PATTERNS = {
  agent: /^agent-([1-8]) (\d+) (\d+)$/,
  box: /^box-([1-8]) (\d+) (\d+)$/,
};
function listTerminalSessions(surface, cb) {
  const pattern = Object.prototype.hasOwnProperty.call(TERMINAL_SESSION_PATTERNS, surface) ? TERMINAL_SESSION_PATTERNS[surface] : null;
  if (!pattern) return cb([]);
  execFile("tmux", ["-L", TERMINAL_SOCKETS[surface], "list-sessions", "-F", "#{session_name} #{session_attached} #{session_created}"],
    { env: AGENT_ENV, cwd: HOME, timeout: 5000 }, (err, stdout, stderr) => {
      // Without a running tmux server there are simply no sessions.
      if (err && !/no server running|error connecting|No such file/i.test(String(stderr || "") + String(err.message || ""))) {
        console.error("hivra-chat: listing " + surface + " terminal sessions failed: " + String(stderr || err.message).slice(0, 200));
      }
      const sessions = [];
      for (const line of String(stdout || "").split("\n")) {
        const m = line.match(pattern);
        if (m) sessions.push({ slot: Number(m[1]), attached: Number(m[2]) > 0, createdAt: new Date(Number(m[3]) * 1000).toISOString() });
      }
      cb(sessions.sort((a, b) => a.slot - b.slot));
    });
}
function handleTerminalSessions(req, res, q) {
  res.setHeader("Cache-Control", "no-store");
  const surface = String(q.get("surface") || "");
  if (!TERMINAL_SOCKETS[surface]) return jsonRes(res, 400, { error: "surface must be agent or box" });
  listTerminalSessions(surface, (sessions) => jsonRes(res, 200, { surface, sessions }));
}
function handleTerminalSessionClose(res, body) {
  let surface = "", slot = "";
  try { const j = JSON.parse(body || "{}"); surface = String(j.surface || ""); slot = String(j.slot || ""); } catch {}
  if (!TERMINAL_SOCKETS[surface] || !/^[1-8]$/.test(slot)) return jsonRes(res, 400, { error: "surface must be agent or box and slot 1-8" });
  // "=" makes tmux match the exact session name, never a prefix.
  execFile("tmux", ["-L", TERMINAL_SOCKETS[surface], "kill-session", "-t", "=" + surface + "-" + slot],
    { env: AGENT_ENV, cwd: HOME, timeout: 5000 }, (err) => jsonRes(res, 200, { ok: true, closed: !err }));
}

// GET  /api/chat/runs                  recent runs, newest first
// GET  /api/chat/runs/<id>             one run
// GET  /api/chat/runs/<id>/events      the run's stream from ?offset= (bytes), live until it finishes
// POST /api/chat/runs/<id>/stop        explicit stop (the only way a detached run ends early)
function handleChatRuns(req, res, u, q) {
  res.setHeader("Cache-Control", "no-store");
  const parts = u.slice("/api/chat/runs".length).split("/").filter(Boolean);
  if (parts.length === 0) {
    if (req.method !== "GET") return jsonRes(res, 405, { error: "method not allowed" });
    return jsonRes(res, 200, { runs: CHAT_RUNS.list() });
  }
  const runId = parts[0];
  if (!CHAT_RUNS_MODULE.RUN_ID_RE.test(runId) || parts.length > 2) return jsonRes(res, 404, { error: "run not found" });
  if (parts.length === 1) {
    if (req.method !== "GET") return jsonRes(res, 405, { error: "method not allowed" });
    const run = CHAT_RUNS.get(runId);
    return run ? jsonRes(res, 200, { run }) : jsonRes(res, 404, { error: "run not found" });
  }
  if (parts[1] === "stop") {
    if (req.method !== "POST") return jsonRes(res, 405, { error: "method not allowed" });
    const run = CHAT_RUNS.stop(runId, "user");
    return run ? jsonRes(res, 200, { ok: true, run }) : jsonRes(res, 404, { error: "run not found" });
  }
  if (parts[1] === "events") {
    if (req.method !== "GET") return jsonRes(res, 405, { error: "method not allowed" });
    const run = CHAT_RUNS.get(runId);
    if (!run) return jsonRes(res, 404, { error: "run not found" });
    res.writeHead(200, { ...CHAT_STREAM_HEADERS, "X-Hivra-Run-Id": runId, "X-Hivra-Run-State": run.state });
    // Watching never stops a run: a closed viewer just stops reading.
    CHAT_RUNS.stream(runId, res, { offset: Number(q.get("offset")) || 0, onError: logChatStreamError });
    return;
  }
  return jsonRes(res, 404, { error: "run not found" });
}

// ---- reverse-proxy (one tunnel serves chat + both terminals + the noVNC view) ----
// `strip` lets us mount a backend that serves at root (noVNC/websockify) under a
// sub-path: we drop the prefix before forwarding (ttyd keeps its prefix via -b).
function proxyHttp(req, res, port, strip, preserveAuthority = false, setHeaders = null, onStatus = null, onHoldCookies = null) {
  // A loopback port, or { socketPath } for a backend on an owner-only unix socket.
  const target = port && typeof port === "object" ? port : { port };
  let path = req.url;
  if (strip) {
    path = req.url.slice(strip.length);
    if (!path.startsWith("/")) path = "/" + path;
    while (path.startsWith("//")) path = path.slice(1);
  }
  const headers = Object.assign({}, req.headers);
  if (!preserveAuthority) headers.host = target.socketPath ? "localhost" : "127.0.0.1:" + target.port;
  // A mounted app that needs more than a path strip (Hermes) names the headers
  // it must see; null removes one the client sent.
  if (setHeaders) for (const [name, value] of Object.entries(setHeaders)) { if (value === null) delete headers[name]; else headers[name] = value; }
  // The outer gateway authenticates Hivra authority. Never forward that
  // replayable authority into a bux-owned terminal/browser/native backend.
  // Preserve unrelated backend cookies and non-Hivra Authorization schemes.
  const bearer = String(headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (bearer && safeEq(bearer[1], API_TOKEN)) delete headers.authorization;
  if (typeof headers.cookie === "string") {
    headers.cookie = stripAuthCookieHeader(headers.cookie);
    if (!headers.cookie) delete headers.cookie;
  }
  delete headers.connection;
  delete headers["keep-alive"];
  const opts = target.socketPath
    ? { socketPath: target.socketPath, method: req.method, path, headers, agent: false }
    : { host: "127.0.0.1", port: target.port, method: req.method, path, headers, agent: false };
  const p = http.request(opts, (pr) => {
    const h = Object.assign({}, pr.headers);
    delete h.connection;
    delete h["keep-alive"];
    // The dashboard embeds these surfaces in a same-origin iframe behind our token
    // gate. Drop the backend's anti-framing controls so the embed isn't blocked:
    // X-Frame-Options outright, and ONLY the frame-ancestors directive from the CSP
    // (OpenClaw's gateway sends `...; frame-ancestors 'none'; ...`) — the rest of the
    // CSP stays intact. gateProxy is the access boundary, so framing is gated by the
    // box token, not by these headers.
    // Desktop uses its own PKCE/session broker, not gateProxy. Its framing
    // policy binds the handoff to the control plane and the stream to that
    // handoff; preserve those security headers across the public gateway.
    if (!preserveAuthority) {
      delete h["x-frame-options"];
      if (typeof h["content-security-policy"] === "string") {
        const csp = h["content-security-policy"].replace(/\s*frame-ancestors[^;]*;?/gi, "").replace(/;\s*$/, "").trim();
        if (csp) h["content-security-policy"] = csp; else delete h["content-security-policy"];
      }
    }
    if (onStatus) { try { onStatus(pr.statusCode || 502, h); } catch {} }
    pr.on("error", () => { if (!res.destroyed && !res.writableEnded) res.destroy(); });
    res.writeHead(pr.statusCode || 502, h);
    pr.pipe(res);
  });
  let clientAborted = false;
  req.on("aborted", () => { clientAborted = true; p.destroy(); });
  res.on("close", () => { if (!res.writableEnded) { clientAborted = true; p.destroy(); } });
  p.on("error", error => { try {
    const updating = isAgentAppPort(target.port) && agentAppUpdating();
    if (strip === HERMES_MOUNT && target.port === HERMES_WEBAPP_PORT && !clientAborted && !updating && !res.destroyed && !res.writableEnded) {
      if (!res.headersSent && error && error.code === "ECONNREFUSED") {
        recordHermesWebappDown(Date.now());
      } else if (!res.headersSent) {
        checkHermesWebapp();
      }
    }
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return;
    }
    // An agent app's own update mechanism (a built-in self-updater, a crash
    // restart) never writes the managed updater's lock, so it does not trip
    // agentAppHold. Its restart window still answers as "being updated"
    // rather than a dead 502 — the page keeps retrying until the app is back.
    if (isAgentAppPort(target.port) && !res.destroyed && !res.writableEnded) {
      const reason = strip === HERMES_MOUNT
        ? updating ? "update_lock"
          : error.code === "ECONNREFUSED" ? "loopback_connection_refused"
          : error.code === "ECONNRESET" ? "loopback_connection_reset" : "loopback_connection_error"
        : null;
      const extraCookies = typeof onHoldCookies === "function" ? onHoldCookies() : [];
      return agentAppHoldPage(req, res, reason, target.port, extraCookies);
    }
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(502); res.end("backend unavailable");
    }
  } catch (e) {} });
  req.pipe(p);
}

// ---- Agent Zero seamless login ----------------------------------------------
// Agent Zero always gates its OWN web UI with a form login (username/password ->
// session cookie; no basic-auth, no open-loopback mode). Since our token gate
// already authenticates the box owner, that second login is pure friction — so we
// log in transparently with the credential synced by the watchdog and inject the
// session cookie, and the user only ever passes our gate.
let _a0Cookie = null;
let _a0SessionName = null, _a0SessionRevision = 0, _a0CsrfAttempt = 0, _a0Csrf = null;
function a0UpstreamCookie() {
  if (!_a0Cookie) return null;
  return _a0Cookie + (_a0Csrf && _a0Csrf.sessionRevision === _a0SessionRevision ? "; " + _a0Csrf.cookie : "");
}
function retainA0Cookies(setCookies) {
  const cookies = new Map();
  for (const pair of String(_a0Cookie || "").split(/;\s*/)) {
    const separator = pair.indexOf("=");
    if (separator > 0) cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  for (const header of setCookies || []) {
    const parts = String(header).split(";");
    const pair = parts.shift().trim();
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    const name = pair.slice(0, separator);
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
    // This pinned native runtime creates its CSRF cookie in browser JS. Only
    // the validated CSRF JSON below may supply that private derived cookie.
    if (name.startsWith("csrf_token_")) continue;
    const expired = parts.some((part) => /^\s*max-age\s*=\s*0\s*$/i.test(part));
    if (/^session(?:_[0-9a-f]{16})?$/.test(name)
      && (expired ? _a0SessionName === name : _a0SessionName !== name || cookies.get(name) !== pair.slice(separator + 1))) {
      _a0SessionName = expired ? null : name;
      _a0SessionRevision++; _a0Csrf = null;
    }
    if (expired) cookies.delete(name); else cookies.set(name, pair.slice(separator + 1));
  }
  _a0Cookie = [...cookies].map(([name, value]) => name + "=" + value).join("; ") || null;
}
function readA0Creds() {
  let fd;
  try {
    fd = fs.openSync(path.join(HOME, ".hivra", "agent-zero-runtime-login.json"),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const file = fs.fstatSync(fd);
    if (file.isFile() && file.uid === process.getuid() && (file.mode & 0o077) === 0 && file.size <= 1024 * 1024) {
      const synced = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (typeof synced?.login === "string" && synced.login && typeof synced.password === "string" && synced.password) return synced;
    }
  } catch {}
  finally { if (fd !== undefined) fs.closeSync(fd); }
  // The provisioned credential still works before the first watchdog pass.
  try {
    const raw = fs.readFileSync(path.join(HOME, ".hivra", "agent-zero-login"), "utf8");
    const login = (raw.match(/^AUTH_LOGIN=(.*)$/m) || [])[1];
    const password = (raw.match(/^AUTH_PASSWORD=(.*)$/m) || [])[1];
    if (login && password) return { login: login.trim(), password: password.trim() };
  } catch {}
  return null;
}
let _a0LoginInFlight = null;
function a0Login(cb, isCurrent) {
  const creds = readA0Creds();
  if (!creds) return cb(null);
  const waiter = { cb, isCurrent, settled: false };
  const settleWaiter = (w, value) => {
    if (w.settled) return;
    w.settled = true;
    w.cb(value);
  };
  if (!_a0LoginInFlight) {
    const flight = { waiters: [], req: null, done: false };
    _a0LoginInFlight = flight;
    const finishAll = value => {
      if (flight.done) return;
      flight.done = true;
      if (_a0LoginInFlight === flight) _a0LoginInFlight = null;
      for (const w of flight.waiters) settleWaiter(w, value);
    };
    const body = "username=" + encodeURIComponent(creds.login) + "&password=" + encodeURIComponent(creds.password) + "&next=" + encodeURIComponent("/");
    const r = http.request({ host: "127.0.0.1", port: AGENT_ZERO_PORT, method: "POST", path: "/login",
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } }, (pr) => {
      pr.once("error", () => {});
      const anyCurrent = flight.waiters.some(w => !w.settled && (!w.isCurrent || w.isCurrent()));
      if (!anyCurrent) { pr.destroy(); return finishAll(null); }
      retainA0Cookies(pr.headers["set-cookie"]);
      pr.destroy();
      finishAll(_a0Cookie);
    });
    r.on("error", () => finishAll(null));
    r.write(body); r.end();
    flight.req = r;
  }
  const flight = _a0LoginInFlight;
  flight.waiters.push(waiter);
  return {
    destroy() {
      waiter.settled = true;
      if (!flight.done && flight.waiters.every(w => w.settled)) {
        flight.done = true;
        if (_a0LoginInFlight === flight) _a0LoginInFlight = null;
        if (flight.req) flight.req.destroy();
      }
    },
  };
}
// The A0 CLI (agent0ai/a0-connector) talks to the host's ROOT, not to a mount:
// POST /api/plugins/_a0_connector/v1/*, GET /api/csrf_token, the file/upload
// helpers it uses, and /socket.io. It signs in once through POST /login with a
// Connect app grant, then holds the ordinary surface cookie. A non-browser
// client does not send an Origin header on those calls, which the cookie gate
// for mutations requires, so this narrow path set accepts the same cookie
// without one. A browser always sends Origin (and Sec-Fetch-Site) on a write, so
// a page on another site still cannot ride the cookie. The capability probe is
// A0's own public discovery endpoint and needs no sign-in.
const A0_CONNECTOR_REQS = new WeakSet();
// Agent Zero's VirtualDesktopGateway serves Xpra sessions under the singular
// /desktop/session/<token> prefix (plus /desktop/resize and /desktop/health).
// Hivra's full-computer remote-desktop broker uses /desktop/handoff,
// /desktop/api/exchange, and the plural /desktop/sessions/<id>/ prefix.
function isCanonicalPath(pathname) {
  if (!pathname || pathname.includes("\\") || /%2e|%2f|%5c/i.test(pathname)) return false;
  try {
    return new URL(pathname, "http://hivra.invalid").pathname === pathname;
  } catch {
    return false;
  }
}
function a0VirtualDesktopSession(pathname) {
  return AGENT_KIND === "agent-zero"
    && isCanonicalPath(pathname)
    && /^\/desktop\/session\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?:\/|$)/.test(pathname);
}
function sameBoxFetchSiteOrReferer(req) {
  if (sameBoxOrigin(req)) return true;
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite) return fetchSite === "same-origin";
  const ref = String(req.headers["referer"] || "");
  const host = String(req.headers["host"] || "").trim().toLowerCase();
  if (!ref || !host) return false;
  try {
    const parsed = new URL(ref);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}
function a0VirtualDesktopControl(pathname, method) {
  if (AGENT_KIND !== "agent-zero") return false;
  if (pathname === "/desktop/resize") return method === "GET" || method === "POST";
  if (pathname === "/desktop/health") return method === "GET" || method === "HEAD";
  return false;
}
function a0SocketIoPath(pathname) {
  return AGENT_KIND === "agent-zero" && (pathname === "/socket.io" || pathname === "/socket.io/");
}
function a0SocketIoUrl(url) {
  return "/socket.io/" + url.slice("/socket.io".length).replace(/^\//, "");
}
function a0SocketIoForwardedOrigin(req) {
  // Engine.IO sees loopback HTTP. Give it the public origin only after it
  // matches the box, without trusting incoming proxy headers.
  return sameBoxOrigin(req) ? { "x-forwarded-host": new URL(req.headers.origin).host, "x-forwarded-proto": "https" } : {};
}
const A0_CONNECTOR_PROBE = "/api/plugins/_a0_connector/v1/capabilities";
const A0_CONNECTOR_CORE_API = new Set(["/api/csrf_token", "/api/image_get", "/api/download_work_dir_file", "/api/chat_files_path_get", "/api/get_work_dir_files"]);
function a0ConnectorRootPath(req, u) {
  if (u.startsWith("/api/plugins/") || A0_CONNECTOR_CORE_API.has(u)) return true;
  // The gateway's own /api/upload takes the management bearer; the CLI sends the web session and a CSRF header.
  return u === "/api/upload" && Boolean(req.headers["x-csrf-token"]) && !bearerAuthed(req);
}
function a0ConnectorRootAuthed(req) {
  if (authed(req)) return true;
  return validAuthSession(cookieVal(req, AUTH_COOKIE)) && !req.headers["origin"] && !req.headers["sec-fetch-site"];
}
// Proxy to Agent Zero with the login session injected. On a cache miss — or when
// the container rotates the session and 302s back to /login — (re)log in and retry
// the (GET) request once, so the owner never sees Agent Zero's own login screen.
function a0CanonicalEntryHtml(html) {
  const seen = { "index.js": 0, "js/initFw.js": 0 };
  // Match whole script elements/comments so a quoted example in another script
  // or an HTML comment is never rewritten. These are the two pinned native
  // entry tags, not a general base-path or script-source rewrite.
  const rewritten = html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, (element) => {
    const entry = element.match(/^<script type="module" src="(index\.js|js\/initFw\.js)">\s*<\/script\s*>$/);
    if (!entry) return element;
    seen[entry[1]]++;
    return element.replace('src="', 'src="/');
  });
  return seen["index.js"] === 1 && seen["js/initFw.js"] === 1 ? rewritten : null;
}
function a0Proxy(req, res, retried, csrfContext, editorContext) {
  if (!authed(req) && !A0_CONNECTOR_REQS.has(req)) return denyHtml(req, res);
  if (!retried && isAgentAppPort(AGENT_ZERO_PORT) && agentAppHold(req, res)) return;
  let apath = req.url.slice("/agent-zero".length); if (!apath.startsWith("/")) apath = "/" + apath;
  while (apath.startsWith("//")) apath = apath.slice(1);
  if (apath.split("?")[0] === "/desktop/resize" && req.method === "GET" && !bearerAuthed(req) && !sameBoxFetchSiteOrReferer(req)) {
    return denyHtml(res);
  }
  // Newer Agent Zero serves a splash bootstrap at / that installs the real
  // document fetched from /ui/index. This gateway serves the pinned app
  // document itself at the mount root; a direct hit on the bootstrap path
  // would resolve the document's relative assets under /ui/, so send it back.
  if ((req.method === "GET" || req.method === "HEAD") && ["/ui/index", "/ui/index.html"].includes(apath.split("?")[0])) {
    res.writeHead(302, { Location: "/agent-zero/", "Cache-Control": "no-store" });
    return res.end();
  }
  const editorPath = apath.split("?")[0];
  const editorAsset = (req.method === "GET" || req.method === "HEAD") && Object.hasOwn(A0_EDITOR_SOURCES, editorPath);
  const editor = editorContext || (editorAsset ? { done: false, cancel: null, timer: null } : null);
  if (editor && !editorContext) {
    editor.settle = reason => {
      if (editor.done) return;
      editor.done = true; clearTimeout(editor.timer);
      const cancel = editor.cancel; editor.cancel = null;
      if (reason && !res.destroyed && !res.writableEnded) {
        console.warn("Agent Zero native editor asset rejected:", reason);
        res.writeHead(502, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end("native editor asset unavailable");
      }
      if (cancel) cancel();
    };
    // One absolute deadline includes login, the single login retry, headers,
    // and body. Slow traffic cannot keep an editor asset pending forever.
    editor.timer = setTimeout(() => editor.settle("timeout"), 10000);
    res.once("close", () => editor.settle());
  }
  const csrfResponse = req.method === "GET" && apath.split("?")[0] === "/api/csrf_token";
  const csrf = csrfContext || (csrfResponse ? { attempt: ++_a0CsrfAttempt, done: false, cancel: null, timer: null } : null);
  if (csrf && !csrfContext) {
    _a0Csrf = null;
    csrf.settle = reason => {
      if (csrf.done) return;
      csrf.done = true; clearTimeout(csrf.timer);
      const cancel = csrf.cancel; csrf.cancel = null;
      if (reason) {
        if (csrf.attempt === _a0CsrfAttempt) _a0Csrf = null;
        console.warn("Agent Zero native CSRF response rejected:", reason);
        res.writeHead(502, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end("native CSRF response unavailable");
      }
      if (cancel) cancel();
    };
    // One absolute deadline includes any login handoff, headers and body. It
    // cannot be extended by upstream traffic or the existing one-login retry.
    csrf.timer = setTimeout(() => csrf.settle("timeout"), 5000);
    res.once("close", () => csrf.settle());
  }
  const csrfAttempt = csrf ? csrf.attempt : 0;
  const rejectCsrf = reason => csrf.settle(reason);
  const loginThen = next => {
    let handedOff = false;
    const pending = a0Login(() => {
      handedOff = true;
      if (editor && editor.done) return;
      if (csrf && csrf.done) return;
      if (csrf && csrf.attempt !== _a0CsrfAttempt) return rejectCsrf("session-changed");
      next();
    }, csrf ? () => !csrf.done && csrf.attempt === _a0CsrfAttempt : editor ? () => !editor.done : undefined);
    if (csrf && !handedOff && !csrf.done) csrf.cancel = () => { if (pending) pending.destroy(); };
    if (editor && !handedOff && !editor.done) editor.cancel = () => { if (pending) pending.destroy(); };
  };
  const doProxy = () => {
    if (editor && editor.done) return;
    if (csrf && csrf.done) return;
    if (csrf && csrf.attempt !== _a0CsrfAttempt) return rejectCsrf("session-changed");
    const headers = Object.assign({}, req.headers, { host: "127.0.0.1:" + AGENT_ZERO_PORT });
    if (a0SocketIoPath(apath.split("?")[0])) {
      delete headers["x-forwarded-host"];
      delete headers["x-forwarded-proto"];
      Object.assign(headers, a0SocketIoForwardedOrigin(req));
    }
    const requestSessionRevision = _a0SessionRevision;
    const entryDocument = (req.method === "GET" || req.method === "HEAD") && ["/", "/index.html"].includes(apath.split("?")[0]);
    // Newer Agent Zero serves a splash bootstrap at / and the pinned app
    // document at /index.html (and /ui/index). Older serves the document at /
    // directly. Try the requested path first, then each remaining canonical
    // document path newer versions expose; only documents satisfying the
    // pinned entry transform are served — a splash or unknown layout never is.
    const entryQuery = apath.includes("?") ? apath.slice(apath.indexOf("?")) : "";
    const entryCandidates = entryDocument
      ? [apath].concat(["/index.html", "/ui/index"].filter((p) => p !== apath.split("?")[0]).map((p) => p + entryQuery))
      : [apath];
    let entryCandidateIndex = 0;
    // Every canonical path failed the pinned contract: the app updated to an
    // entry layout this gateway does not recognise (or serves something
    // entirely different). The app itself may be healthy, so a document fetch
    // gets a retrying page — an unpinned document is never served.
    const entryUnavailable = () => {
      if (req.method === "GET" && String(req.headers.accept || "").includes("text/html")) {
        res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "30" });
        return res.end("<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"30\"><title>Updating</title>"
          + "<p style=\"font:15px system-ui;margin:2em\">" + (AGENT_APP ? AGENT_APP.label : "The agent app")
          + " has updated to a version this box's connection layer does not recognise yet."
          + " Run Update connection service from the box's Manage tab if this keeps showing.</p>");
      }
      res.writeHead(502, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end("native entry document unavailable");
    };
    if (entryDocument || editorAsset || csrfResponse) {
      headers["accept-encoding"] = "identity";
      // The transformed representation has different validators/length. Always
      // request its full source rather than forwarding a conditional/range hit.
      for (const name of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "range", "if-range"]) delete headers[name];
    }
    const bearer = String(headers.authorization || "").match(/^Bearer\s+(.+)$/i);
    if (bearer && safeEq(bearer[1], API_TOKEN)) delete headers.authorization;
    // Backend login/CSRF sessions remain server-side. Never pass the Hivra
    // surface cookie or browser-supplied backend authority into Agent Zero.
    const nativeCookie = a0UpstreamCookie();
    if (nativeCookie) headers.cookie = nativeCookie; else delete headers.cookie;
    // HEAD still validates the exact upstream body before describing the
    // transformed representation. Neither path may bypass source pinning.
    const issue = (upstreamPath) => {
    const p = http.request({ host: "127.0.0.1", port: AGENT_ZERO_PORT, method: editorAsset ? "GET" : req.method, path: upstreamPath, headers }, (pr) => {
      if (editor && editor.done) { pr.destroy(); return; }
      if (csrf && csrf.done) { pr.destroy(); return; }
      if (csrfResponse) pr.once("error", () => rejectCsrf("upstream-error"));
      if (csrfResponse && (csrfAttempt !== _a0CsrfAttempt || requestSessionRevision !== _a0SessionRevision)) {
        pr.destroy(); return rejectCsrf("session-changed");
      }
      const loc = String(pr.headers["location"] || "");
      const apathNoQuery = apath.split("?")[0];
      const a0VirtualDesktop = a0VirtualDesktopSession(apathNoQuery) || a0VirtualDesktopControl(apathNoQuery, req.method);
      const a0AuthRejected = (pr.statusCode === 302 && /\/login(\?|$)/.test(loc))
        || (pr.statusCode === 401 && a0VirtualDesktop);
      if (a0AuthRejected && (req.method === "GET" || req.method === "HEAD" || editorAsset)) {
        if (csrf || editor) pr.destroy(); else pr.resume();
        if (retried) {
          if (csrf) return rejectCsrf("upstream-login");
          if (editor) return editor.settle("upstream-login");
          console.warn("Agent Zero refused the managed runtime login");
          res.writeHead(502, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
          return res.end(req.method === "HEAD" ? "" : "Agent Zero could not sign in to its runtime.");
        }
        _a0Cookie = null; _a0SessionName = null; _a0SessionRevision++; _a0Csrf = null;
        return loginThen(() => a0Proxy(req, res, true, csrf, editor));
      }
      const h = Object.assign({}, pr.headers);
      // A CSRF-token response can rotate Flask's signed session. Preserve it
      // for the next upstream request, not in the browser where it would be
      // discarded by the managed-session injection above.
      retainA0Cookies(pr.headers["set-cookie"]);
      delete h["set-cookie"];
      delete h["x-frame-options"];
      if (typeof h["content-security-policy"] === "string") {
        const csp = h["content-security-policy"].replace(/\s*frame-ancestors[^;]*;?/gi, "").replace(/;\s*$/, "").trim();
        if (csp) h["content-security-policy"] = csp; else delete h["content-security-policy"];
      }
      if (csrfResponse) {
        const sessionRevision = _a0SessionRevision;
        const encoding = String(h["content-encoding"] || "identity").toLowerCase();
        const maxBytes = 16 * 1024;
        let size = 0, done = false;
        const chunks = [];
        const fail = (reason) => {
          if (done) return;
          done = true; rejectCsrf(reason); pr.destroy();
        };
        pr.once("error", () => fail("upstream-error")); pr.once("aborted", () => fail("upstream-aborted"));
        res.once("close", () => { if (!done) { done = true; pr.destroy(); } });
        if (pr.statusCode !== 200) return fail("status");
        if (!/^application\/json(?:\s*;|$)/i.test(String(h["content-type"] || "")) || encoding !== "identity") return fail("representation");
        if (Number(h["content-length"] || 0) > maxBytes) return fail("size-limit");
        pr.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) return fail("size-limit");
          if (!done) chunks.push(chunk);
        });
        pr.once("end", () => {
          if (done) return;
          const body = Buffer.concat(chunks);
          let value;
          try { value = JSON.parse(body.toString("utf8")); } catch { return fail("json"); }
          if (!value || value.ok !== true || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token)
            || typeof value.runtime_id !== "string" || !/^[0-9a-f]{16}$/.test(value.runtime_id)) return fail("contract");
          const sessionName = "session_" + value.runtime_id;
          if (csrfAttempt !== _a0CsrfAttempt || sessionRevision !== _a0SessionRevision || _a0SessionName !== sessionName
            || !String(_a0Cookie || "").split(/;\s*/).some(pair => pair.startsWith(sessionName + "=") && pair.length > sessionName.length + 1)) return fail("session-changed");
          _a0Csrf = { sessionRevision, cookie: "csrf_token_" + value.runtime_id + "=" + value.token };
          done = true; csrf.settle();
          for (const name of ["content-length", "content-encoding", "transfer-encoding", "etag", "last-modified", "content-md5", "digest", "content-range", "accept-ranges"]) delete h[name];
          h["cache-control"] = "no-store"; h["content-length"] = body.length;
          res.writeHead(200, h); res.end(body);
        });
        return;
      }
      if (editorAsset) {
        const maxBytes = 64 * 1024;
        let size = 0, done = false;
        const chunks = [];
        const fail = reason => {
          if (done) return;
          done = true; editor.settle(reason); pr.destroy();
        };
        pr.once("error", () => fail("upstream-error"));
        pr.once("aborted", () => fail("upstream-aborted"));
        res.once("close", () => { if (!done) { done = true; pr.destroy(); } });
        const mime = String(h["content-type"] || "");
        const expectedMime = editorPath.endsWith(".html") ? /^text\/html(?:\s*;|$)/i : /^(?:text|application)\/javascript(?:\s*;|$)/i;
        if (pr.statusCode !== 200 || !expectedMime.test(mime)
          || String(h["content-encoding"] || "identity").toLowerCase() !== "identity") return fail("representation");
        if (Number(h["content-length"] || 0) > maxBytes) return fail("size-limit");
        pr.on("data", chunk => {
          size += chunk.length;
          if (size > maxBytes) return fail("size-limit");
          if (!done) chunks.push(chunk);
        });
        pr.once("end", () => {
          if (done) return;
          let body;
          try { body = rewriteNativeEditorAsset(editorPath, Buffer.concat(chunks)); }
          catch { return fail("source-contract"); }
          if (!body) return fail("source-contract");
          done = true; editor.settle();
          for (const name of ["content-length", "content-encoding", "transfer-encoding", "etag", "last-modified", "content-md5", "digest", "content-digest", "repr-digest", "content-range", "accept-ranges", "expires", "age"]) delete h[name];
          h["cache-control"] = "no-store"; h["content-length"] = body.length;
          res.writeHead(200, h); res.end(req.method === "HEAD" ? undefined : body);
        });
        return;
      }
      if (entryDocument && pr.statusCode === 200 && /^text\/html(?:\s*;|$)/i.test(String(h["content-type"] || ""))) {
        const encoding = String(h["content-encoding"] || "identity").toLowerCase();
        const sourceLength = Number(h["content-length"] || 0);
        for (const name of ["content-length", "content-encoding", "transfer-encoding", "etag", "last-modified", "content-md5", "digest", "content-range", "accept-ranges"]) delete h[name];
        h["cache-control"] = "no-store";
        const maxBytes = 1024 * 1024;
        let size = 0, done = false;
        const chunks = [];
        let timer;
        const fail = (reason) => {
          if (done) return;
          done = true; clearTimeout(timer); pr.destroy();
          console.warn("Agent Zero native entry document rejected:", reason);
          if (reason === "entry-contract") return entryUnavailable();
          res.writeHead(502, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
          res.end("native entry document unavailable");
        };
        pr.once("error", () => fail("upstream-error")); pr.once("aborted", () => fail("upstream-aborted"));
        res.once("close", () => { if (!done) { done = true; clearTimeout(timer); pr.destroy(); } });
        if (encoding !== "identity") return fail("unexpected-encoding");
        if (sourceLength > maxBytes) return fail("size-limit");
        // HEAD describes the same uncached representation, but carries no body
        // and no guessed transformed Content-Length. Keep it an upstream HEAD.
        if (req.method === "HEAD") { done = true; pr.resume(); res.writeHead(200, h); return res.end(); }
        timer = setTimeout(() => fail("timeout"), 10000);
        pr.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) return fail("size-limit");
          if (!done) chunks.push(chunk);
        });
        pr.once("end", () => {
          if (done) return;
          const html = a0CanonicalEntryHtml(Buffer.concat(chunks).toString("utf8"));
          if (html === null) {
            // The splash bootstrap is not the app document; try each remaining
            // canonical document path newer versions expose.
            if (++entryCandidateIndex < entryCandidates.length) {
              done = true; clearTimeout(timer); pr.destroy();
              return issue(entryCandidates[entryCandidateIndex]);
            }
            return fail("entry-contract");
          }
          done = true; clearTimeout(timer);
          h["content-length"] = Buffer.byteLength(html);
          res.writeHead(200, h); res.end(html);
        });
        return;
      }
      if (entryDocument && entryCandidateIndex > 0) {
        // A fallback candidate that answers non-HTML or non-200 can never
        // satisfy the pinned transform; try the next canonical path rather
        // than proxying it through.
        if (++entryCandidateIndex < entryCandidates.length) {
          pr.resume();
          return issue(entryCandidates[entryCandidateIndex]);
        }
        console.warn("Agent Zero native entry document rejected:", "entry-contract");
        return entryUnavailable();
      }
      res.writeHead(pr.statusCode || 502, h);
      pr.pipe(res);
    });
    p.on("error", () => { try {
      if (editor) return editor.settle("upstream-error");
      if (csrfResponse) return rejectCsrf("upstream-error");
      // Agent Zero's built-in self-updater restarts the container without the
      // managed updater's lock; the restart window answers as updating.
      if (isAgentAppPort(AGENT_ZERO_PORT) && !res.destroyed && !res.writableEnded) return agentAppHoldPage(req, res);
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(502, { "Cache-Control": "no-store" }); res.end("backend unavailable");
      }
    } catch (e) {} });
    if (csrf) csrf.cancel = () => p.destroy();
    if (editor) editor.cancel = () => p.destroy();
    if (req.method === "GET" || req.method === "HEAD") p.end(); else req.pipe(p);
    };
    issue(apath);
  };
  if (_a0Cookie || retried) doProxy(); else loginThen(doProxy);
}

// Token-gate a proxied surface (Claude TUI / box shell / live browser). The
// iframe first POSTs its bearer to /auth/bootstrap, which replaces it with a
// short-lived HttpOnly cookie before navigating here with a clean URL.
function gateProxy(req, res, port, strip) {
  if (!authed(req)) return denyHtml(req, res);
  if (isAgentAppPort(port) && agentAppHold(req, res)) return;
  return proxyHttp(req, res, port, strip, false, openclawPort(port) ? OPENCLAW_SET_HEADERS : null);
}
// OpenClaw's gateway (2026.11.5 and newer) refuses a loopback request that
// carries forwarded-client headers unless gateway.trustedProxies names the
// proxy (proxy_attribution_required). This gate is the only way in and has
// already authenticated the owner, so OpenClaw sees it as what it is: a local
// caller. Forwarded headers the tunnel added are dropped, as for Hermes.
const OPENCLAW_SET_HEADERS = { forwarded: null, "x-forwarded-for": null, "x-forwarded-host": null,
  "x-forwarded-proto": null, "x-forwarded-port": null, "x-forwarded-prefix": null, "x-real-ip": null };
function openclawPort(port) {
  return AGENT_KIND === "openclaw" && port === OPENCLAW_PORT;
}
// OpenClaw serves its Control UI below gateway.controlUi.basePath, its own
// setting for a reverse-proxy path prefix. A computer whose openclaw.json names
// /openclaw gets the path unchanged; an older one is served at the root, with
// the prefix stripped and its root-absolute assets re-homed by Referer (which
// OpenClaw 2026.11.5 and newer no longer send: Referrer-Policy no-referrer).
let openclawMount = { mtime: -1, strip: "/openclaw" };
function openclawStrip() {
  try {
    const stat = fs.statSync(OC_CFG());
    if (stat.mtimeMs !== openclawMount.mtime) {
      const j = JSON.parse(fs.readFileSync(OC_CFG(), "utf8"));
      const basePath = j && j.gateway && j.gateway.controlUi && j.gateway.controlUi.basePath;
      openclawMount = { mtime: stat.mtimeMs, strip: basePath === "/openclaw" ? "" : "/openclaw" };
    }
  } catch { openclawMount = { mtime: -1, strip: "/openclaw" }; }
  return openclawMount.strip;
}
// Hermes's web UI behind the same gate. It checks that Host and Origin are its
// own loopback address and that the peer is loopback, and it builds its links
// from X-Forwarded-Prefix. The gate has already authenticated the owner, so
// the request presents Hermes's own address, and anything the client sent that
// could steer Hermes's idea of its public address is dropped.
const HERMES_MOUNT = "/hermes";
const HERMES_SIGN_IN = "/hermes-sign-in";
const HERMES_DESKTOP_MOUNT = "/hermes-desktop";
const HERMES_SOCKET_TICKET = HERMES_MOUNT + "/api/webapp/socket-ticket";
const HERMES_DROPPED_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip"];
function hermesUnavailable(req, reason, port) {
  const operation = req.headers.upgrade ? "websocket"
    : req.method === "POST" && req.url.split("?", 1)[0] === HERMES_SOCKET_TICKET ? "socket_ticket" : "http";
  const unit = port === HERMES_WEBAPP_PORT ? "hermes-gateway.service" : port === HERMES_PORT ? "bux-hermes.service" : undefined;
  const now = Date.now();
  if (!surfaceWatchdogProbe(req) && !hermesProxyFailures.some(event =>
    event.reason === reason && event.operation === operation && event.unit === unit && now - Date.parse(event.at) < 60000)) {
    const event = { id: `e${now}-${crypto.randomInt(1000000000, 10000000000)}`, at: new Date(now).toISOString(),
      type: "hermes_proxy_unavailable", kind: "hermes", reason, operation, ...(unit ? { unit } : {}) };
    hermesProxyFailures.unshift(event);
    if (hermesProxyFailures.length > 16) hermesProxyFailures.pop();
    console.warn("hivra-chat: Hermes proxy unavailable", JSON.stringify(event));
  }
  const detail = {
    update_lock: "Hermes is being updated.",
    loopback_connection_refused: "The local Hermes service refused the connection.",
    loopback_connection_reset: "The local Hermes service reset the connection.",
    loopback_connection_error: "The local Hermes service could not be reached.",
  }[reason];
  return `${detail} (${reason}) Try again shortly.`;
}
function hermesHeaders(req, port, mount = HERMES_MOUNT, allowForeignOrigin = false) {
  const set = { "x-forwarded-prefix": mount };
  for (const name of HERMES_DROPPED_HEADERS) set[name] = null;
  if (req.headers.origin === undefined) {
    set.origin = null;
  } else if (allowForeignOrigin || sameBoxOrigin(req)) {
    set.origin = "http://127.0.0.1:" + port;
  }
  return set;
}
const HERMES_ENCODED_UNRESERVED_RE = /%(?:2[de]|3[0-9]|4[1-9a-f]|5[0-9af]|6[1-9a-f]|7[0-9ae])/i;
function hermesMounted(u) {
  return AGENT_KIND === "hermes" && isCanonicalPath(u) && !u.includes("//") && !HERMES_ENCODED_UNRESERVED_RE.test(u) && mountedAt(u, HERMES_MOUNT);
}
function hermesEntry(destination) {
  return AGENT_KIND === "hermes" && (destination === HERMES_MOUNT || destination === HERMES_MOUNT + "/");
}
function hermesEntryDestination(destination) {
  if (AGENT_KIND !== "hermes") return false;
  const pathname = String(destination || "").split(/[?#]/, 1)[0];
  return pathname === "/" || pathname === "/index.html" || pathname === HERMES_SIGN_IN || hermesEntry(pathname);
}
// Whether Hermes's gateway serves the Webapp: its page answers 200 on the
// Webapp's port. Checked before each sign-in and again by /hermes traffic once
// the last answer is a few seconds old, so a gateway that starts serving it (or
// stops, for a restart) is followed within seconds. Until the first answer
// /hermes shows the dashboard.
const HERMES_WEBAPP_RECHECK_MS = 5000;
const HERMES_WEBAPP_EAGER_COOLDOWN_MS = 500;
const HERMES_WEBAPP_RESTART_HOLD_MS = 60 * 1000;
const HERMES_LAND_TTL_MS = 30 * 1000;
const HERMES_LAUNCH_TTL_MS = 60 * 1000;
const HERMES_ENTRY_TTL_MS = 30 * 1000;
const HERMES_FLOW_MAX_TOKENS = 64;
const HERMES_SIGNIN_MAX_CONCURRENT = 4;
const HERMES_FLOW_TOKEN_RE = /^[a-f0-9]{48}$/;
const HERMES_TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
const HERMES_CONFIG_MAX_BYTES = 256 * 1024;
const HERMES_LAND_TOKENS = new Map();
const HERMES_LAUNCH_TOKENS = new Map();
const HERMES_ENTRY_TOKENS = new Map();
let hermesWebappServing = false;
let hermesWebappEverServed = false;
let hermesDashboardFallbackServed = false;
let hermesWebappDownSince = 0;
let hermesWebappLastDownAt = 0;
let hermesWebappLastFailedProbeAt = 0;
let hermesSignInFailedSince = 0;
let hermesSignInLastFailAt = 0;
let hermesSignInInFlight = 0;
let hermesWebappCheckedAt = 0;
let hermesWebappChecking = false;
let hermesWebappActiveProbe = null;
let hermesWebappProbeSeq = 0;
let hermesConfigCache = null;
let hermesConfigCheckedAt = 0;
let hermesConfigLastEnabled = false;
let hermesSurfaceEpoch = 1;
function isHtmlNavigation(req) {
  if (req.method !== "GET") return false;
  const mode = String(req.headers["sec-fetch-mode"] || "").trim().toLowerCase();
  if (mode) return mode === "navigate";
  return /(?:^|,)\s*text\/html(?:\s*;|\s*$|\s*,)/i.test(String(req.headers.accept || ""));
}
function hermesCookieHeader(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAge}`;
}
function appendSetCookieHeader(headers, cookie) {
  const existing = headers["set-cookie"];
  if (!existing) headers["set-cookie"] = cookie;
  else if (Array.isArray(existing)) headers["set-cookie"] = [...existing, cookie];
  else headers["set-cookie"] = [existing, cookie];
}
function hermesFlowOwner(req) {
  const session = cookieVal(req, AUTH_COOKIE);
  return validAuthSession(session) ? "cookie:" + authSessionDigest(session) : "bearer";
}
function pruneHermesFlowStore(store, now) {
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
}
function issueHermesFlowToken(store, owner, port, ttlMs, uses = 1) {
  const now = Date.now();
  pruneHermesFlowStore(store, now);
  while (store.size >= HERMES_FLOW_MAX_TOKENS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  const token = crypto.randomBytes(24).toString("hex");
  store.set(token, { owner, port, expiresAt: now + ttlMs, remaining: uses });
  return token;
}
function hermesEntryCookieForOwner(owner, uses = 1) {
  const token = issueHermesFlowToken(HERMES_ENTRY_TOKENS, owner, 0, HERMES_ENTRY_TTL_MS, uses);
  return hermesCookieHeader(HERMES_ENTRY_COOKIE, token, Math.ceil(HERMES_ENTRY_TTL_MS / 1000));
}
function sendHermesSignInBusyPage(req, res, extraCookies = []) {
  if (res.destroyed || res.writableEnded) return;
  const accept = String(req.headers.accept || "");
  const isHtml = accept.includes("text/html") || String(req.headers["sec-fetch-mode"] || "").trim().toLowerCase() === "navigate";
  const headers = {
    "Content-Type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Retry-After": "3",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  };
  for (const cookie of extraCookies) appendSetCookieHeader(headers, cookie);
  res.writeHead(503, headers);
  res.end(isHtml
    ? "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"3;url=" + HERMES_SIGN_IN + "\"><title>Connecting to Hermes</title><p style=\"font:15px system-ui;margin:2em\">Hermes sign-in is busy. Retrying automatically&hellip; <a href=\"" + HERMES_SIGN_IN + "\">Retry now</a></p>"
    : "Hermes sign-in is busy. Retry in a few seconds.");
}
function peekHermesFlowToken(store, token, owner) {
  if (!token || !HERMES_FLOW_TOKEN_RE.test(token)) return null;
  const now = Date.now();
  pruneHermesFlowStore(store, now);
  const entry = store.get(token);
  if (!entry || entry.expiresAt <= now || !safeEq(entry.owner, owner)) return null;
  return entry;
}
function consumeHermesFlowToken(store, token, owner) {
  const entry = peekHermesFlowToken(store, token, owner);
  if (!entry) return null;
  entry.remaining = (entry.remaining || 1) - 1;
  if (entry.remaining <= 0) store.delete(token);
  return entry;
}
function hermesWebappConfigured() {
  const now = Date.now();
  if (hermesConfigCheckedAt && now >= hermesConfigCheckedAt && now - hermesConfigCheckedAt < HERMES_WEBAPP_EAGER_COOLDOWN_MS) {
    return hermesConfigLastEnabled;
  }
  hermesConfigCheckedAt = now;
  const hermesHome = process.env.HERMES_HOME || path.join(HOME, ".hermes");
  const configPath = path.join(hermesHome, "config.yaml");
  let fd;
  try {
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > HERMES_CONFIG_MAX_BYTES) {
      hermesConfigCache = null;
      hermesConfigLastEnabled = false;
      return false;
    }
    if (hermesConfigCache
      && hermesConfigCache.path === configPath
      && hermesConfigCache.ino === stat.ino
      && hermesConfigCache.size === stat.size
      && hermesConfigCache.mtimeMs === stat.mtimeMs) {
      hermesConfigLastEnabled = hermesConfigCache.enabled;
      return hermesConfigCache.enabled;
    }
    const buf = Buffer.allocUnsafe(HERMES_CONFIG_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > HERMES_CONFIG_MAX_BYTES) {
      hermesConfigCache = null;
      hermesConfigLastEnabled = false;
      return false;
    }
    const raw = buf.subarray(0, offset).toString("utf8");
    let enabled = false;
    let inWebapp = false;
    let blockIndent = -1;
    for (const rawLine of raw.split(/\r?\n/)) {
      const stripped = rawLine.replace(/#.*$/, "");
      if (!stripped.trim()) continue;
      const indent = stripped.length - stripped.trimStart().length;
      if (indent === 0) {
        const inlineMatch = stripped.match(/^webapp\s*:\s*\{([^}]*)\}\s*$/);
        if (inlineMatch) {
          enabled = /(?:^|,)\s*enabled\s*:\s*true(?:\s*,|\s*$)/i.test(inlineMatch[1]);
          break;
        }
        inWebapp = /^webapp\s*:\s*$/.test(stripped);
        blockIndent = -1;
        continue;
      }
      if (!inWebapp) continue;
      if (blockIndent < 0) blockIndent = indent;
      if (indent === blockIndent) {
        const enabledMatch = stripped.trim().match(/^enabled\s*:\s*(\S+)\s*$/);
        if (enabledMatch) {
          enabled = /^true$/i.test(enabledMatch[1]);
          break;
        }
      }
    }
    hermesConfigCache = { path: configPath, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, enabled };
    hermesConfigLastEnabled = enabled;
    return enabled;
  } catch {
    hermesConfigCache = null;
    hermesConfigLastEnabled = false;
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}
function markHermesWebappUp(now) {
  const prevServing = hermesWebappServing;
  const wasEverServed = hermesWebappEverServed;
  const hadFallback = hermesDashboardFallbackServed;
  hermesWebappProbeSeq += 1;
  hermesWebappServing = true;
  hermesWebappEverServed = true;
  hermesDashboardFallbackServed = false;
  hermesWebappDownSince = 0;
  hermesWebappLastDownAt = 0;
  hermesWebappLastFailedProbeAt = 0;
  hermesWebappCheckedAt = now;
  if (!prevServing) {
    hermesSignInFailedSince = 0;
    hermesSignInLastFailAt = 0;
    if (wasEverServed || hadFallback) {
      hermesSurfaceEpoch += 1;
    }
  }
  if (hermesWebappActiveProbe) {
    const active = hermesWebappActiveProbe;
    hermesWebappActiveProbe = null;
    hermesWebappChecking = false;
    for (const waiter of active.waiters.splice(0)) {
      try { waiter(true); } catch {}
    }
  }
}
function recordHermesWebappDown(now, fromProbe = false) {
  const prevServing = hermesWebappServing;
  hermesWebappProbeSeq += 1;
  hermesWebappServing = false;
  hermesWebappCheckedAt = now;
  if (fromProbe) {
    hermesWebappLastFailedProbeAt = now;
  } else if (prevServing) {
    hermesWebappLastFailedProbeAt = 0;
  }
  if (prevServing && !agentAppUpdating()) {
    if (!hermesWebappDownSince
      || (!hermesDashboardFallbackServed && hermesWebappLastDownAt && now - hermesWebappLastDownAt > HERMES_WEBAPP_RESTART_HOLD_MS * 2)) {
      hermesWebappDownSince = now;
    }
    hermesWebappLastDownAt = now;
  }
  if (hermesWebappActiveProbe) {
    const active = hermesWebappActiveProbe;
    hermesWebappActiveProbe = null;
    hermesWebappChecking = false;
    for (const waiter of active.waiters.splice(0)) {
      try { waiter(false); } catch {}
    }
  }
}
function checkHermesWebapp(done) {
  if (hermesWebappActiveProbe) {
    if (typeof done === "function") hermesWebappActiveProbe.waiters.push(done);
    return;
  }
  let settled = false;
  const probeState = { seq: ++hermesWebappProbeSeq, waiters: typeof done === "function" ? [done] : [] };
  hermesWebappActiveProbe = probeState;
  hermesWebappCheckedAt = Date.now();
  hermesWebappChecking = true;
  const finish = (serving) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    if (hermesWebappActiveProbe === probeState) {
      hermesWebappActiveProbe = null;
      hermesWebappChecking = false;
    }
    const stale = probeState.seq !== hermesWebappProbeSeq;
    const now = Date.now();
    if (!stale) {
      if (serving) {
        markHermesWebappUp(now);
      } else {
        recordHermesWebappDown(now, true);
      }
    }
    const result = stale ? hermesWebappServing : serving;
    for (const waiter of probeState.waiters.splice(0)) {
      try { waiter(result); } catch {}
    }
  };
  const probe = http.request({
    host: "127.0.0.1", port: HERMES_WEBAPP_PORT, method: "GET", path: "/",
    headers: { host: "127.0.0.1:" + HERMES_WEBAPP_PORT, accept: "text/html" },
    timeout: 3000, agent: false,
  }, (pr) => {
    const ok = pr.statusCode === 200 && String(pr.headers["content-type"] || "").startsWith("text/html");
    finish(ok);
    pr.destroy();
  });
  const deadline = setTimeout(() => { probe.destroy(); finish(false); }, 3000);
  if (deadline && typeof deadline.unref === "function") deadline.unref();
  probe.on("timeout", () => { probe.destroy(); finish(false); });
  probe.on("error", () => finish(false));
  probe.end();
}
if (AGENT_KIND === "hermes" && !ATTACHED) checkHermesWebapp();
function hermesPinnedWebappRoute(req, pathname) {
  return (req.method === "POST" && (pathname === HERMES_SOCKET_TICKET || pathname === HERMES_MOUNT + "/webapp/window-session"))
    || (req.method === "GET" && pathname === HERMES_MOUNT + "/webapp/launch")
    || (pathname === HERMES_MOUNT + "/api/ws" && String(req.headers["sec-websocket-protocol"] || "").split(",")
      .some(protocol => protocol.trim() === "hermes-gateway-v1"));
}
function hermesPort(req, pathname) {
  if (hermesPinnedWebappRoute(req, pathname)) {
    if (!hermesWebappServing && !hermesWebappChecking) checkHermesWebapp();
    return HERMES_WEBAPP_PORT;
  }
  if (Date.now() - hermesWebappCheckedAt > HERMES_WEBAPP_RECHECK_MS) checkHermesWebapp();
  return hermesWebappServing ? HERMES_WEBAPP_PORT : HERMES_PORT;
}
// Mint a one-use launch ticket from the loopback dashboard (port 9119) using
// its provisioned session token, which never leaves loopback or enters logs/URLs.
function mintHermesDashboardTicket(dashboardToken, done) {
  let settled = false;
  const finish = (ticket) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    done(ticket);
  };
  const probe = http.request({
    host: "127.0.0.1", port: HERMES_PORT, method: "POST", path: "/api/webapp/window-ticket",
    headers: { host: "127.0.0.1:" + HERMES_PORT, "x-hermes-session-token": dashboardToken, accept: "application/json" },
    timeout: 3000, agent: false,
  }, (pr) => {
    if (pr.statusCode !== 200) { pr.destroy(); return finish(null); }
    let body = "";
    pr.setEncoding("utf8");
    pr.once("error", () => finish(null));
    pr.once("aborted", () => finish(null));
    pr.once("close", () => finish(null));
    pr.on("data", (chunk) => {
      body += chunk;
      if (body.length > 8192) { pr.destroy(); finish(null); }
    });
    pr.once("end", () => {
      try {
        const parsed = JSON.parse(body);
        const ticket = parsed && typeof parsed.ticket === "string" && HERMES_TICKET_RE.test(parsed.ticket) ? parsed.ticket : null;
        finish(ticket);
      } catch {
        finish(null);
      }
    });
  });
  const deadline = setTimeout(() => { probe.destroy(); finish(null); }, 3000);
  if (deadline && typeof deadline.unref === "function") deadline.unref();
  probe.on("timeout", () => { probe.destroy(); finish(null); });
  probe.on("error", () => finish(null));
  probe.end();
  return () => { probe.destroy(); finish(null); };
}
// The Webapp keeps its sign-in in the browser tab and takes it only from a
// one-use link that Hermes hands its own user (`hermes webapp --no-open`). The
// owner already passed this gateway's gate, so the gateway, which runs as that
// user, asks Hermes for the link and sends the browser through Hermes's own
// launch page under /hermes. The ticket travels only in the fragment, which the
// browser never sends to a server. Without the Webapp, /hermes is the dashboard.
const HERMES_LAUNCH_FRAGMENT = /\/webapp\/launch#(ticket=[A-Za-z0-9_-]{43}(?:&[A-Za-z0-9_.~%=&+-]{0,512})?)(?:\s|$)/;
function hermesSignIn(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  const owner = hermesFlowOwner(req);
  const cookieAuthed = !bearerAuthed(req);
  let allowedSite = true;
  if (cookieAuthed) {
    const fetchMode = String(req.headers["sec-fetch-mode"] || "").trim().toLowerCase();
    if (fetchMode !== "navigate") {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("forbidden");
    }
    const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    allowedSite = fetchSite === "same-origin" || fetchSite === "none";
    if (!allowedSite) {
      const entryRaw = cookieVal(req, HERMES_ENTRY_COOKIE);
      const hasEntry = Boolean(entryRaw && consumeHermesFlowToken(HERMES_ENTRY_TOKENS, entryRaw, owner));
      if (!hasEntry) {
        const fetchDest = String(req.headers["sec-fetch-dest"] || "").trim().toLowerCase();
        if (fetchDest === "document") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          });
          return res.end("<!doctype html><meta charset=\"utf-8\"><title>Continue to Hermes</title><p style=\"font:15px system-ui;margin:2em\">Open Hermes for this computer. <a href=\"" + HERMES_SIGN_IN + "\">Continue to Hermes</a></p>");
        }
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("forbidden");
      }
    }
  }
  const holdEntryCookies = () => (cookieAuthed && !allowedSite ? [hermesEntryCookieForOwner(owner, 1)] : []);
  if (agentAppHold(req, res, "update_lock", holdEntryCookies)) return;
  if (hermesSignInInFlight >= HERMES_SIGNIN_MAX_CONCURRENT) {
    return sendHermesSignInBusyPage(req, res, holdEntryCookies());
  }
  hermesSignInInFlight += 1;
  let slotHeld = true;
  let execPending = false;
  let activeChild = null;
  let killEscalationTimer = null;
  let activeMint = null;
  let activeProbeWaiter = null;
  const clearKillTimer = () => {
    if (killEscalationTimer) {
      clearTimeout(killEscalationTimer);
      killEscalationTimer = null;
    }
  };
  const onClientClose = () => {
    if (!res.writableEnded) {
      if (activeProbeWaiter && hermesWebappActiveProbe) {
        const idx = hermesWebappActiveProbe.waiters.indexOf(activeProbeWaiter);
        if (idx >= 0) hermesWebappActiveProbe.waiters.splice(idx, 1);
      }
      activeProbeWaiter = null;
      if (activeChild && typeof activeChild.kill === "function") {
        const childToKill = activeChild;
        try { childToKill.kill("SIGTERM"); } catch {}
        if (activeChild === childToKill) {
          clearKillTimer();
          killEscalationTimer = setTimeout(() => {
            killEscalationTimer = null;
            if (activeChild === childToKill) {
              try { childToKill.kill("SIGKILL"); } catch {}
            }
          }, 2000);
          if (killEscalationTimer && typeof killEscalationTimer.unref === "function") killEscalationTimer.unref();
        }
      }
      if (activeMint) {
        try { activeMint(); } catch {}
        activeMint = null;
      }
    }
    if (!execPending) releaseSlot();
  };
  const releaseSlot = () => {
    clearKillTimer();
    if (!slotHeld) return;
    slotHeld = false;
    res.removeListener("close", onClientClose);
    hermesSignInInFlight = Math.max(0, hermesSignInInFlight - 1);
  };
  res.once("close", onClientClose);
  const go = (location, extraCookies = []) => {
    releaseSlot();
    if (res.destroyed || res.writableEnded) return;
    const headers = {
      Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'",
    };
    for (const cookie of extraCookies) appendSetCookieHeader(headers, cookie);
    res.writeHead(303, headers);
    res.end();
  };
  const holdSignIn = (reason, port) => {
    releaseSlot();
    if (res.destroyed || res.writableEnded) return;
    return agentAppHoldPage(req, res, reason, port, holdEntryCookies());
  };
  const goDirectWithLand = (targetPort) => {
    const land = issueHermesFlowToken(HERMES_LAND_TOKENS, owner, targetPort, HERMES_LAND_TTL_MS);
    go(HERMES_MOUNT + "/", [
      hermesCookieHeader(HERMES_LAND_COOKIE, land, Math.ceil(HERMES_LAND_TTL_MS / 1000)),
    ]);
  };
  const fallbackToDashboard = () => {
    hermesDashboardFallbackServed = true;
    const dashboardToken = hermesDashboardToken();
    if (!dashboardToken) return goDirectWithLand(HERMES_PORT);
    activeMint = mintHermesDashboardTicket(dashboardToken, (ticket) => {
      activeMint = null;
      if (res.destroyed || res.writableEnded) { releaseSlot(); return; }
      if (agentAppHold(req, res, "update_lock", holdEntryCookies)) { releaseSlot(); return; }
      if (!ticket) return goDirectWithLand(HERMES_PORT);
      const launch = issueHermesFlowToken(HERMES_LAUNCH_TOKENS, owner, HERMES_PORT, HERMES_LAUNCH_TTL_MS, HERMES_SIGNIN_MAX_CONCURRENT);
      go(HERMES_MOUNT + "/webapp/launch#ticket=" + ticket, [
        hermesCookieHeader(HERMES_LAUNCH_COOKIE, launch, Math.ceil(HERMES_LAUNCH_TTL_MS / 1000)),
      ]);
    });
  };
  const handleWebappFailure = (transientMsg) => {
    if (isHtmlNavigation(req) || transientMsg) {
      const now = Date.now();
      if (!hermesSignInFailedSince || (hermesSignInLastFailAt && now - hermesSignInLastFailAt >= HERMES_WEBAPP_RESTART_HOLD_MS)) {
        hermesSignInFailedSince = now;
      }
      hermesSignInLastFailAt = now;
      if (now - hermesSignInFailedSince < HERMES_WEBAPP_RESTART_HOLD_MS) {
        return holdSignIn("loopback_connection_error", HERMES_WEBAPP_PORT);
      }
      hermesSignInFailedSince = 0;
      hermesSignInLastFailAt = 0;
    }
    if (hermesWebappServing) return goDirectWithLand(HERMES_WEBAPP_PORT);
    return fallbackToDashboard();
  };
  const onProbeDone = (serving) => {
    activeProbeWaiter = null;
    if (res.destroyed || res.writableEnded) { releaseSlot(); return; }
    if (agentAppHold(req, res, "update_lock", holdEntryCookies)) { releaseSlot(); return; }
    if (!serving) {
      const expectWebapp = hermesWebappEverServed || hermesWebappConfigured();
      if (expectWebapp) {
        const now = Date.now();
        if (!hermesWebappDownSince
          || (!hermesDashboardFallbackServed && hermesWebappLastDownAt && now - hermesWebappLastDownAt > HERMES_WEBAPP_RESTART_HOLD_MS * 2)) {
          hermesWebappDownSince = now;
        }
        hermesWebappLastDownAt = now;
        if (now - hermesWebappDownSince < HERMES_WEBAPP_RESTART_HOLD_MS) {
          return holdSignIn("loopback_connection_refused", HERMES_WEBAPP_PORT);
        }
      }
      return fallbackToDashboard();
    }
    try {
      execPending = true;
      activeChild = execFile(HERMES_BIN, ["webapp", "--no-open", "--skip-build"], { env: AGENT_ENV, cwd: HOME, timeout: 30000, maxBuffer: 64 * 1024, killSignal: "SIGKILL" },
        (err, stdout, stderr) => {
          clearKillTimer();
          execPending = false;
          activeChild = null;
          if (res.destroyed || res.writableEnded) { releaseSlot(); return; }
          if (agentAppHold(req, res, "update_lock", holdEntryCookies)) { releaseSlot(); return; }
          const out = String(stdout || "");
          const combined = stderr ? out + "\n" + String(stderr) : out;
          const match = out.match(HERMES_LAUNCH_FRAGMENT);
          if (!err && match) {
            hermesSignInFailedSince = 0;
            hermesSignInLastFailAt = 0;
            const existingLaunchRaw = cookieVal(req, HERMES_LAUNCH_COOKIE);
            const existingLaunch = peekHermesFlowToken(HERMES_LAUNCH_TOKENS, existingLaunchRaw, owner);
            const hadStaleLaunch = Boolean(existingLaunch && existingLaunch.port !== HERMES_WEBAPP_PORT);
            if (hadStaleLaunch) HERMES_LAUNCH_TOKENS.delete(existingLaunchRaw);
            if (cookieAuthed && !allowedSite) {
              const launch = issueHermesFlowToken(HERMES_LAUNCH_TOKENS, owner, HERMES_WEBAPP_PORT, HERMES_LAUNCH_TTL_MS, HERMES_SIGNIN_MAX_CONCURRENT);
              return go(HERMES_MOUNT + "/webapp/launch#" + match[1], [
                hermesCookieHeader(HERMES_LAUNCH_COOKIE, launch, Math.ceil(HERMES_LAUNCH_TTL_MS / 1000)),
              ]);
            }
            if (hadStaleLaunch) {
              return go(HERMES_MOUNT + "/webapp/launch#" + match[1], [
                hermesCookieHeader(HERMES_LAUNCH_COOKIE, "", 0),
              ]);
            }
            return go(HERMES_MOUNT + "/webapp/launch#" + match[1]);
          }
          if (!err && /sign in with your dashboard account/i.test(combined)) {
            hermesSignInFailedSince = 0;
            hermesSignInLastFailAt = 0;
            return goDirectWithLand(HERMES_WEBAPP_PORT);
          }
          if (/the webapp is off\b/i.test(combined)) {
            hermesSignInFailedSince = 0;
            hermesSignInLastFailAt = 0;
            hermesWebappProbeSeq += 1;
            hermesWebappServing = false;
            hermesWebappEverServed = false;
            hermesDashboardFallbackServed = true;
            hermesWebappDownSince = 0;
            hermesWebappLastDownAt = 0;
            hermesWebappCheckedAt = Date.now();
            if (hermesWebappActiveProbe) {
              const active = hermesWebappActiveProbe;
              hermesWebappActiveProbe = null;
              hermesWebappChecking = false;
              for (const waiter of active.waiters.splice(0)) {
                try { waiter(false); } catch {}
              }
            }
            return fallbackToDashboard();
          }
          console.warn("hivra-chat: hermes webapp gave no sign-in link" + (err ? ": " + String(err.message || err).slice(0, 200) : ""));
          const transientMsg = /(?:still starting|waiting for running work|did not start|not running|draining|timed out)/i.test(combined);
          return handleWebappFailure(transientMsg);
        });
    } catch (err) {
      execPending = false;
      activeChild = null;
      console.warn("hivra-chat: hermes webapp spawn threw: " + String((err && err.message) || err).slice(0, 200));
      return handleWebappFailure(true);
    }
  };
  activeProbeWaiter = onProbeDone;
  checkHermesWebapp(onProbeDone);
}
function hermesProxy(req, res, pathname) {
  if (!authed(req)) return denyHtml(req, res);
  const owner = hermesFlowOwner(req);
  const isLaunchPage = req.method === "GET" && pathname === HERMES_MOUNT + "/webapp/launch";
  const isWindowSession = req.method === "POST" && pathname === HERMES_MOUNT + "/webapp/window-session";
  const launchCookieRaw = (isLaunchPage || isWindowSession) ? cookieVal(req, HERMES_LAUNCH_COOKIE) : "";
  const cookieAuthed = !bearerAuthed(req);
  const fetchMode = String(req.headers["sec-fetch-mode"] || "").trim().toLowerCase();
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  const allowedSite = fetchSite === "same-origin" || fetchSite === "none";
  if (cookieAuthed && !allowedSite) {
    if (hermesEntry(pathname) && isHtmlNavigation(req) && !surfaceWatchdogProbe(req)) {
      const hasValidLand = Boolean(peekHermesFlowToken(HERMES_LAND_TOKENS, cookieVal(req, HERMES_LAND_COOKIE), owner));
      if (!hasValidLand && fetchMode === "navigate") {
        res.writeHead(303, {
          Location: HERMES_SIGN_IN, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'",
        });
        return res.end();
      }
    }
    if (isLaunchPage && !peekHermesFlowToken(HERMES_LAUNCH_TOKENS, launchCookieRaw, owner)) {
      if (fetchMode === "navigate") {
        res.writeHead(303, {
          Location: HERMES_SIGN_IN, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'",
        });
        return res.end();
      }
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("forbidden");
    }
  }
  let consumedLand = false;
  const proxyHoldCookies = () => {
    if (!cookieAuthed || allowedSite) return [];
    if (req.method !== "GET" || fetchMode !== "navigate" || surfaceWatchdogProbe(req)) return [];
    if (isLaunchPage && launchCookieRaw) {
      const launch = peekHermesFlowToken(HERMES_LAUNCH_TOKENS, launchCookieRaw, owner);
      if (!launch) return [];
      HERMES_LAUNCH_TOKENS.delete(launchCookieRaw);
      return [
        hermesCookieHeader(HERMES_LAUNCH_COOKIE, "", 0),
        hermesEntryCookieForOwner(owner, 1),
      ];
    }
    if (consumedLand) {
      return [
        hermesCookieHeader(HERMES_LAND_COOKIE, "", 0),
        hermesEntryCookieForOwner(owner, 1),
      ];
    }
    if (hermesEntry(pathname)) {
      const landRaw = cookieVal(req, HERMES_LAND_COOKIE);
      if (landRaw && consumeHermesFlowToken(HERMES_LAND_TOKENS, landRaw, owner)) {
        return [
          hermesCookieHeader(HERMES_LAND_COOKIE, "", 0),
          hermesEntryCookieForOwner(owner, 1),
        ];
      }
    }
    return [];
  };
  if (agentAppHold(req, res, "update_lock", proxyHoldCookies)) return;
  let forcedPort = null;
  const extraSetCookies = [];
  if (hermesEntry(pathname) && isHtmlNavigation(req) && !surfaceWatchdogProbe(req)) {
    const land = consumeHermesFlowToken(HERMES_LAND_TOKENS, cookieVal(req, HERMES_LAND_COOKIE), owner);
    if (land) {
      consumedLand = true;
      forcedPort = land.port;
      extraSetCookies.push(hermesCookieHeader(HERMES_LAND_COOKIE, "", 0));
    } else if (cookieAuthed && fetchMode === "navigate") {
      res.writeHead(303, {
        Location: HERMES_SIGN_IN, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
      });
      return res.end();
    }
  }
  if (isLaunchPage && launchCookieRaw) {
    const launch = peekHermesFlowToken(HERMES_LAUNCH_TOKENS, launchCookieRaw, owner);
    if (launch) forcedPort = launch.port;
  } else if (isWindowSession && launchCookieRaw) {
    const launch = consumeHermesFlowToken(HERMES_LAUNCH_TOKENS, launchCookieRaw, owner);
    if (launch) {
      forcedPort = launch.port;
      if (launch.remaining <= 0) extraSetCookies.push(hermesCookieHeader(HERMES_LAUNCH_COOKIE, "", 0));
    }
  }
  const pinned = hermesPinnedWebappRoute(req, pathname);
  const port = forcedPort || hermesPort(req, pathname);
  const onStatus = (status, headers) => {
    for (const cookie of extraSetCookies) appendSetCookieHeader(headers, cookie);
    if (isWindowSession && status >= 200 && status < 300) {
      const land = issueHermesFlowToken(HERMES_LAND_TOKENS, owner, port, HERMES_LAND_TTL_MS);
      appendSetCookieHeader(headers, hermesCookieHeader(HERMES_LAND_COOKIE, land, Math.ceil(HERMES_LAND_TTL_MS / 1000)));
    }
    if (isLaunchPage || isWindowSession || extraSetCookies.length > 0) {
      headers["cache-control"] = "no-store";
    }
    if (pinned && port === HERMES_WEBAPP_PORT && status >= 200 && status < 400) {
      markHermesWebappUp(Date.now());
    }
  };
  return proxyHttp(req, res, port, HERMES_MOUNT, false, hermesHeaders(req, port), onStatus, proxyHoldCookies);
}

// The installed Desktop client speaks the dashboard API on 9119. The browser
// Webapp on 9120 uses different sign-in and must keep its own Hivra cookie gate.
function hermesDashboardToken() {
  let fd;
  try {
    fd = fs.openSync(path.join(HOME, ".hivra", "hermes-desktop-token"),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) !== 0 || file.size !== 65) return "";
    const token = fs.readFileSync(fd, "utf8").trim();
    return /^[a-f0-9]{64}$/.test(token) ? token : "";
  } catch { return ""; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function hermesDesktopToken(dashboardToken) {
  // The loopback dashboard may embed its own token in its browser HTML.
  // A browser sign-in must never disclose the independently scoped remote key.
  return dashboardToken && crypto.createHmac("sha256", API_TOKEN)
    .update("hermes-desktop:v1:" + dashboardToken).digest("hex");
}
function hermesDesktopMounted(pathname) {
  return AGENT_KIND === "hermes" && isCanonicalPath(pathname) && !pathname.includes("//") && !HERMES_ENCODED_UNRESERVED_RE.test(pathname) && pathname.startsWith(HERMES_DESKTOP_MOUNT + "/api/");
}
function hermesDesktopAuthed(req, token, queryToken = "") {
  return Boolean(token && [req.headers["x-hermes-session-token"], queryToken].some(
    value => typeof value === "string" && safeEq(value, token)));
}
function hermesDesktopReady(token, done) {
  // The initial unauthenticated probe discovers the auth mode. Do not relay
  // the dashboard's full status, which contains local paths and profile data.
  let completed = false;
  const finish = (healthy) => {
    if (completed) return;
    completed = true;
    done(healthy);
  };
  const probe = http.get({
    host: "127.0.0.1", port: HERMES_PORT, path: "/api/auth/me", timeout: 3000,
    headers: { "x-hermes-session-token": token },
  }, upstream => {
    upstream.resume();
    finish(upstream.statusCode === 200);
  });
  probe.on("timeout", () => probe.destroy());
  probe.on("error", () => finish(false));
}
function hermesDesktopProxy(req, res, pathname, query) {
  res.setHeader("Cache-Control", "no-store");
  const dashboardToken = hermesDashboardToken();
  if (!dashboardToken) return jsonRes(res, 404, { error: "Hermes Desktop is unavailable" });
  const isFileDownload = (req.method === "GET" || req.method === "HEAD")
    && pathname === HERMES_DESKTOP_MOUNT + "/api/files/download";
  const queryToken = isFileDownload ? query.get("token") : "";
  if (!hermesDesktopAuthed(req, hermesDesktopToken(dashboardToken), queryToken)) {
    if (req.method === "GET" && pathname === HERMES_DESKTOP_MOUNT + "/api/status"
      && !req.headers["x-hermes-session-token"]) {
      return hermesDesktopReady(dashboardToken, healthy => healthy
        ? jsonRes(res, 200, { auth_required: false })
        : jsonRes(res, 503, { error: "Hermes Desktop backend unavailable" }));
    }
    return jsonRes(res, 401, { error: "unauthorized" });
  }
  if (agentAppHold(req, res)) return;
  if (isFileDownload && query.has("token")) {
    query.delete("token");
    const qs = query.toString();
    req.url = pathname + (qs ? "?" + qs : "");
  }
  const headers = hermesHeaders(req, HERMES_PORT, HERMES_DESKTOP_MOUNT, true);
  return proxyHttp(req, res, HERMES_PORT, HERMES_DESKTOP_MOUNT, false, {
    ...headers, authorization: null, cookie: null,
    "x-hermes-session-token": dashboardToken,
  });
}

// ---- OpenBot (CopilotKit) at the box root --------------------------------
const OPENBOT_ENTRY = "/openbot";
const OPENBOT_SETUP = "/openbot/setup";
const OPENBOT_KEY_FILE = path.join(HOME, ".hivra", "openbot-intelligence-key");
const OPENBOT_KEY_RE = /^[A-Za-z0-9_.-]{8,512}$/;
// Paths this gateway answers itself on an OpenBot computer; every other path
// is OpenBot's. None of them is an OpenBot route (its API lives under other
// /api names and /api/auth), and /api/browser is OpenBot's here: an OpenBot
// computer has no box browser stack.
const OPENBOT_GATEWAY_PATHS = ["/healthz", "/auth/bootstrap", "/api/meta", "/api/surface-watchdog", "/api/llm", "/api/model", "/api/restrict",
  "/api/sessions", "/api/mcp", "/api/file", "/api/files", "/api/upload", "/api/import", "/api/terminal", "/api/telegram", "/api/skills",
  "/api/login", "/api/git", "/api/cookies", "/api/claude-app", "/api/chat", "/terminal", "/box-terminal", "/vnc",
  "/desktop", "/workspace", OPENBOT_ENTRY];
function openbotGatewayPath(u) {
  return OPENBOT_GATEWAY_PATHS.some((prefix) => u === prefix || u.startsWith(prefix + "/"));
}
function openbotKeySaved() {
  try {
    const fd = fs.openSync(OPENBOT_KEY_FILE, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (!fs.fstatSync(fd).isFile()) return false;
      const buffer = Buffer.alloc(600);
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return OPENBOT_KEY_RE.test(buffer.subarray(0, size).toString("ascii").trim());
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}
// OpenBot accepts a browser request only from its own origin, addressed to its
// own loopback name. The gate has already authenticated the owner (and checked
// that a cookie mutation or WebSocket comes from this box's own HTTPS origin),
// so a request from this origin presents OpenBot's; any other Origin is passed
// on as it came and OpenBot refuses it.
const OPENBOT_DROPPED_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip"];
function openbotHeaders(req) {
  const set = {};
  for (const name of OPENBOT_DROPPED_HEADERS) set[name] = null;
  if (req.headers.origin !== undefined && sameBoxOrigin(req)) {
    set.origin = "http://127.0.0.1:" + OPENBOT_PORT;
  }
  return set;
}
function openbotAnswers(done) {
  let settled = false;
  const finish = (up) => { if (!settled) { settled = true; done(up); } };
  const probe = http.request({ host: "127.0.0.1", port: OPENBOT_PORT, method: "GET", path: "/",
    headers: { host: "127.0.0.1:" + OPENBOT_PORT, accept: "text/html" }, timeout: 3000 }, (pr) => {
    pr.resume();
    finish(pr.statusCode === 200);
  });
  probe.on("timeout", () => probe.destroy());
  probe.on("error", () => finish(false));
  probe.end();
}
function openbotPage(res, status, title, body, refreshSeconds, entry = OPENBOT_ENTRY) {
  // same-origin, not no-referrer: a form post under no-referrer carries
  // Origin: null, which the gate (rightly) refuses as a cookie mutation.
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'" });
  res.end("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    + (refreshSeconds ? "<meta http-equiv=\"refresh\" content=\"" + refreshSeconds + ";url=" + entry + "/\">" : "")
    + "<title>" + title + "</title><style>"
    + ":root{color-scheme:light dark;--bg:#fafafa;--fg:#161616;--muted:#6b6b6b;--line:#e2e2e2;--accent:#6e56cf}"
    + "@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#ededed;--muted:#9a9a9a;--line:#2a2a2a;--accent:#9e8cfc}}"
    + "body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:16px;box-sizing:border-box}"
    + "main{max-width:440px;width:100%}h1{font-size:20px;margin:0 0 8px}p{color:var(--muted);margin:0 0 16px}a{color:var(--accent)}"
    + "input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:transparent;color:var(--fg);font:inherit}"
    + "button{margin-top:12px;width:100%;padding:10px 12px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}"
    + ".err{color:#d4423b}</style></head><body><main>" + body + "</main></body></html>");
}
function openbotSetupForm(res, error) {
  return openbotPage(res, error ? 400 : 200, "Set up OpenBot",
    "<h1>One step before OpenBot starts</h1>"
    + "<p>OpenBot keeps its conversations and memory in CopilotKit Intelligence, so it needs a key from your CopilotKit project. CopilotKit has a free plan.</p>"
    + "<p>Sign in at <a href=\"https://intelligence.copilotkit.ai\" target=\"_blank\" rel=\"noopener noreferrer\">intelligence.copilotkit.ai</a>, open your project's API Keys and copy the key that starts with <code>cpk-</code>.</p>"
    + (error ? "<p class=\"err\">" + error + "</p>" : "")
    + "<form method=\"post\" action=\"" + OPENBOT_SETUP + "\"><input name=\"key\" type=\"password\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"cpk-…\" aria-label=\"CopilotKit Intelligence key\" required>"
    + "<button type=\"submit\">Start OpenBot</button></form>");
}
// GET /openbot/: the setup form until a key is saved, a short wait while
// OpenBot starts, then OpenBot itself at /. GET /openbot/setup always shows the
// form (to replace the key).
function openbotEntry(req, res, u) {
  if (!authed(req)) return denyHtml(req, res);
  if (req.method !== "GET" && req.method !== "HEAD") return jsonRes(res, 405, { error: "method not allowed" });
  if (u === OPENBOT_SETUP || u === OPENBOT_SETUP + "/" || !openbotKeySaved()) return openbotSetupForm(res, null);
  if (agentAppHold(req, res)) return;
  openbotAnswers((up) => {
    if (up) { res.writeHead(303, { Location: "/", "Cache-Control": "no-store" }); return res.end(); }
    return openbotPage(res, 200, "Starting OpenBot", "<h1>Starting OpenBot…</h1><p>The first start sets up its database and takes about a minute. This page opens OpenBot when it is ready.</p>", 5);
  });
}
function openbotSaveKey(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  let body = ""; let tooBig = false;
  req.on("data", (chunk) => { body += chunk; if (body.length > 4096) { tooBig = true; req.destroy(); } });
  req.on("end", () => {
    if (tooBig) return;
    const key = String(new URLSearchParams(body).get("key") || "").trim();
    if (!OPENBOT_KEY_RE.test(key)) return openbotSetupForm(res, "That doesn't look like a CopilotKit key. Copy it again from your project's API Keys.");
    try {
      fs.mkdirSync(path.join(HOME, ".hivra"), { recursive: true, mode: 0o700 });
      const staged = OPENBOT_KEY_FILE + ".next";
      fs.rmSync(staged, { force: true });
      fs.writeFileSync(staged, key + "\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(staged, OPENBOT_KEY_FILE);
    } catch (error) {
      console.warn("hivra-chat: could not save the OpenBot key: " + ((error && error.code) || error));
      return openbotSetupForm(res, "The key could not be saved. Try again.");
    }
    // A waiting service picks the key up within seconds; a running one is
    // restarted so a replaced key takes effect.
    execFile("sudo", ["-n", "/usr/local/bin/hivra-openbot-apply", "restart"], { env: AGENT_ENV, timeout: 60000 }, (err) => {
      if (err) console.warn("hivra-chat: hivra-openbot-apply restart failed: " + (err.code || err.message));
    });
    res.writeHead(303, { Location: OPENBOT_ENTRY + "/", "Cache-Control": "no-store" });
    res.end();
  });
}
function openbotProxy(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  // Before the key is saved OpenBot is not running: a page load goes to setup.
  if ((req.method === "GET" || req.method === "HEAD") && String(req.headers.accept || "").includes("text/html") && !openbotKeySaved()) {
    res.writeHead(303, { Location: OPENBOT_ENTRY + "/", "Cache-Control": "no-store" });
    return res.end();
  }
  if (agentAppHold(req, res)) return;
  return proxyHttp(req, res, OPENBOT_PORT, null, false, openbotHeaders(req));
}

// ---- Nuphos runtime console at the box root --------------------------------
const NUPHOS_ENTRY = "/nuphos";
const NUPHOS_ACP = "/acp";
// Paths this gateway answers itself on a Nuphos computer; every other path is
// the runtime's (its console lives under / and /_openab/, its ACP at /acp).
const NUPHOS_GATEWAY_PATHS = OPENBOT_GATEWAY_PATHS.filter((p) => p !== OPENBOT_ENTRY).concat([NUPHOS_ENTRY]);
function nuphosGatewayPath(u) {
  return NUPHOS_GATEWAY_PATHS.some((prefix) => u === prefix || u.startsWith(prefix + "/"));
}
// The runtime builds the address it gives Nuphos, its same-origin check and
// its Secure console cookie from the host and X-Forwarded-Proto it sees:
// present this origin as HTTPS (cloudflared terminates TLS in front of us),
// name the Host the browser used (proxyHttp addresses the loopback port) and
// drop any other forwarding claim the client sent.
const NUPHOS_SET_HEADERS = { forwarded: null, "x-forwarded-for": null, "x-forwarded-host": null, "x-forwarded-port": null,
  "x-real-ip": null, "x-forwarded-proto": "https" };
function nuphosHeaders(req) {
  const host = String(req.headers.host || "").trim();
  return { ...NUPHOS_SET_HEADERS, "x-forwarded-host": /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host) ? host : null };
}
function nuphosAnswers(done) {
  let settled = false;
  const finish = (up) => { if (!settled) { settled = true; done(up); } };
  const probe = http.request({ host: "127.0.0.1", port: NUPHOS_PORT, method: "GET", path: "/",
    headers: { host: "127.0.0.1:" + NUPHOS_PORT, accept: "text/html" }, timeout: 3000 }, (pr) => {
    pr.resume();
    finish(pr.statusCode === 200);
  });
  probe.on("timeout", () => probe.destroy());
  probe.on("error", () => finish(false));
  probe.end();
}
// GET /nuphos/: the runtime's console at / once it answers, a short wait before.
function nuphosEntry(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  if (agentAppHold(req, res)) return;
  nuphosAnswers((up) => {
    if (up) { res.writeHead(303, { Location: "/", "Cache-Control": "no-store" }); return res.end(); }
    return openbotPage(res, 200, "Starting Nuphos", "<h1>Starting Nuphos…</h1><p>The Nuphos runtime is starting. This page opens its console when it is ready.</p>",
      5, NUPHOS_ENTRY);
  });
}
function nuphosProxy(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  if (agentAppHold(req, res)) return;
  return proxyHttp(req, res, NUPHOS_PORT, null, false, nuphosHeaders(req));
}

// ---- Universal catalog app at the box root (/app/ entry) -------------------
const CATALOG_APP_ENTRY = "/app";
// The entry owns exactly its two URLs (/app and /app/) — a landing that
// health-checks the app and 303s to /. Everything deeper is the app's own
// URL space: a Dufs share folder literally named "app", an Appsmith
// /app/<slug> page, any app's /app/* asset. Intercepting the whole prefix
// answered those with the entry's 303, and a PUT redirected that way was
// followed as a GET — the write never reached the app while its UI read the
// root page's 200 as an upload success.
const CATALOG_APP_GATEWAY_PATHS = OPENBOT_GATEWAY_PATHS.filter((p) => p !== OPENBOT_ENTRY && p !== "/api/login");
const CATALOG_APP_EXACT_GATEWAY_PATHS = ["/api/login/status", "/api/login/complete"];
function catalogAppGatewayPath(u) {
  return CATALOG_APP_EXACT_GATEWAY_PATHS.includes(u)
    || CATALOG_APP_GATEWAY_PATHS.some((prefix) => u === prefix || u.startsWith(prefix + "/"));
}
function catalogAppEntryPath(u) {
  return u === CATALOG_APP_ENTRY || u === CATALOG_APP_ENTRY + "/";
}
function escapeHtmlSimple(text) {
  return String(text || "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
}
function catalogAppHeaders(req) {
  if (!CATALOG_APP || !CATALOG_APP.hostPort) return {};
  if (CATALOG_APP.proxyMode === "loopback-origin") {
    const set = {};
    for (const name of OPENBOT_DROPPED_HEADERS) set[name] = null;
    if (req.headers.origin !== undefined && sameBoxOrigin(req)) {
      set.origin = "http://127.0.0.1:" + CATALOG_APP.hostPort;
    }
    return set;
  }
  return nuphosHeaders(req);
}
function catalogAppAnswers(done) {
  if (!CATALOG_APP || !CATALOG_APP.hostPort) return done(false);
  let settled = false;
  const finish = (up) => { if (!settled) { settled = true; done(up); } };
  const probe = http.request({
    host: "127.0.0.1",
    port: CATALOG_APP.hostPort,
    method: "GET",
    path: CATALOG_APP.healthPath || "/",
    headers: { host: "127.0.0.1:" + CATALOG_APP.hostPort, accept: "text/html,*/*" },
    timeout: 3000,
  }, (pr) => {
    pr.resume();
    finish(pr.statusCode >= 200 && pr.statusCode < 400);
  });
  probe.on("timeout", () => probe.destroy());
  probe.on("error", () => finish(false));
  probe.end();
}
function catalogAppEntry(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  if (!CATALOG_APP || !CATALOG_APP.hostPort) return jsonRes(res, 404, { error: "no web surface configured" });
  if (agentAppHold(req, res)) return;
  const safeName = escapeHtmlSimple(CATALOG_APP.name);
  catalogAppAnswers((up) => {
    if (up) { res.writeHead(303, { Location: "/", "Cache-Control": "no-store" }); return res.end(); }
    return openbotPage(
      res,
      200,
      "Starting " + safeName,
      "<h1>Starting " + safeName + "…</h1><p>" + safeName + " is starting on its computer. This page opens automatically when it is ready.</p>",
      2,
      CATALOG_APP_ENTRY,
    );
  });
}
function catalogAppProxy(req, res) {
  if (!authed(req)) return denyHtml(req, res);
  if (!CATALOG_APP || !CATALOG_APP.hostPort) return jsonRes(res, 404, { error: "no web surface configured" });
  if (agentAppHold(req, res)) return;
  return proxyHttp(req, res, CATALOG_APP.hostPort, null, false, catalogAppHeaders(req));
}

// ---- terminals on owner-only unix sockets -----------------------------------
// ttyd serves the agent terminal and the computer's shell on unix sockets owned
// by bux in bux-owned 0700 runtime folders, so no other local user or service
// can open a shell as bux. The folder is the boundary: libwebsockets always
// creates its socket 0660 (group bux), and nobody but bux can traverse the
// folder to it. So the folder must be the gateway's own with no group or other
// bits, and the socket the gateway's own and not writable by others (connecting
// to a unix socket needs write permission on it). Guests whose
// terminal units predate the socket release still listen on loopback; the port
// stays their fallback. The installed unit decides which applies: a unit from
// the socket release never falls back to the port, not even while ttyd restarts
// and its socket is briefly gone, because by then any local process could have
// bound that port. The terminal answers "restarting" until its socket is back.
const TTYD_SOCKETS = { 7681: "/run/hivra-terminal/ttyd.sock", 7682: "/run/hivra-box-terminal/ttyd.sock" };
const TTYD_UNIT_FILES = {
  7681: process.env.HIVRA_TTYD_UNIT_FILE_AGENT || "/etc/systemd/system/bux-ttyd.service.d/base-path.conf",
  7682: process.env.HIVRA_TTYD_UNIT_FILE_BOX || "/etc/systemd/system/bux-box-ttyd.service",
};
function terminalUnitUsesSocket(port) {
  try { return fs.readFileSync(TTYD_UNIT_FILES[port], "utf8").includes("-i " + TTYD_SOCKETS[port] + " "); } catch { return false; }
}
const GATEWAY_UID = typeof process.getuid === "function" ? process.getuid() : -1;
function terminalUpstream(port) {
  const socketPath = TTYD_SOCKETS[port];
  try {
    const folder = fs.lstatSync(path.dirname(socketPath));
    const info = fs.lstatSync(socketPath);
    if (folder.isDirectory() && folder.uid === GATEWAY_UID && (folder.mode & 0o077) === 0
      && info.isSocket() && info.uid === GATEWAY_UID && (info.mode & 0o002) === 0) return { socketPath };
  } catch {}
  return terminalUnitUsesSocket(port) ? { unavailable: true } : { port };
}
function terminalGate(req, res, port) {
  if (!authed(req)) return denyHtml(req, res);
  const upstream = terminalUpstream(port);
  if (upstream.unavailable) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "2" });
    return res.end("The terminal is restarting. It reconnects in a moment.");
  }
  return proxyHttp(req, res, upstream);
}
// Which upstream this gateway would use for each terminal right now. The guest
// updater and the installer read it (bearer only) with a proxied request, so a
// terminal the gateway would refuse to reach over its socket fails readiness
// instead of being checked around the gateway.
function terminalTransports() {
  const transport = (port) => {
    const upstream = terminalUpstream(port);
    return upstream.socketPath ? "socket" : upstream.unavailable ? "restarting" : "port";
  };
  return { terminal: transport(7681), boxTerminal: transport(7682) };
}

// ---- attached agents (design 5.4) -------------------------------------------
// Computers only. The owner's browser reaches an attached agent's own sandboxed
// hivra-chat instance through /agents/<installation-id>/... with the computer's
// existing auth. Everything the instance answers is agent-controlled, so only
// JSON, NDJSON and event streams pass, and nothing that could act as this
// computer's origin (documents, cookies, redirects, CORS) is forwarded.
const ATTACHED_AGENTS_PROTOCOL = "hivra-attached-agent-v1";
const RUN_ROUTE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ATTACHED_ROUTES = [
  ["GET", /^\/api\/meta$/], ["POST", /^\/api\/chat$/],
  ["GET", /^\/api\/chat\/runs$/], ["GET", new RegExp("^/api/chat/runs/" + RUN_ROUTE + "$")],
  ["GET", new RegExp("^/api/chat/runs/" + RUN_ROUTE + "/events$")], ["POST", new RegExp("^/api/chat/runs/" + RUN_ROUTE + "/stop$")],
  ["POST", /^\/api\/upload$/], ["GET", /^\/api\/sessions$/], ["GET", /^\/api\/sessions\/[0-9A-Za-z._-]{1,128}$/],
  ["GET", /^\/api\/login\/status$/], ["POST", /^\/api\/login\/start$/], ["POST", /^\/api\/login\/complete$/],
  ["GET", /^\/api\/model$/], ["POST", /^\/api\/model$/], ["GET", /^\/api\/llm$/], ["POST", /^\/api\/llm$/],
  ["GET", /^\/api\/llm\/application$/], ["POST", /^\/api\/llm\/application$/],
];
function attachedRouteAllowed(method, route) {
  return ATTACHED_ROUTES.some(([allowed, pattern]) => allowed === method && pattern.test(route));
}
const ATTACHMENTS_DIR = "/etc/hivra/attachments";
const ATTACHED_SOCKET_DIR = "/run/hivra-attached";
const ATTACHED_REQUEST_MAX = 13 * 1024 * 1024;
const ATTACHED_RESPONSE_TYPE = /^(application\/json|application\/x-ndjson|text\/event-stream)\s*(;[^\r\n]*)?$/i;
const ATTACHED_DROPPED_REQUEST_HEADERS = new Set(["cookie", "authorization", "host", "connection", "upgrade", "keep-alive",
  "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "origin", "referer"]);
function rootOwnedFile(file) {
  const info = fs.lstatSync(file);
  return info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0 ? info : null;
}
// The registry file is written by root in a root-owned folder; the agent
// cannot create, replace or re-point it.
function attachedRegistry(id) {
  const file = path.join(ATTACHMENTS_DIR, id, "binding.json");
  if (!rootOwnedFile(file)) return null;
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  return value && value.installationId === id && Number.isInteger(value.gatewayGid) && value.gatewayGid > 0 ? value : null;
}
// Connect only to exactly the socket systemd made: root-owned, group hvc_, 0660,
// in root's 0711 folder. SO_PEERCRED would name systemd, not the agent.
function attachedSocketPath(id, gatewayGid) {
  const folder = fs.lstatSync(ATTACHED_SOCKET_DIR);
  if (!folder.isDirectory() || folder.uid !== 0 || (folder.mode & 0o7777) !== 0o711) return null;
  const socketPath = path.join(ATTACHED_SOCKET_DIR, id + ".sock");
  const info = fs.lstatSync(socketPath);
  return info.isSocket() && info.uid === 0 && info.gid === gatewayGid && (info.mode & 0o7777) === 0o660 ? socketPath : null;
}
function attachedGatewayToken(id) {
  const file = path.join(ATTACHMENTS_DIR, id, "gateway-token");
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o7777) !== 0o440) return null;
  const token = fs.readFileSync(file, "utf8").trim();
  return /^[a-f0-9]{64}$/.test(token) && !safeEq(token, API_TOKEN) ? token : null;
}
function handleAttachedAgentProxy(req, res, u) {
  res.setHeader("Cache-Control", "no-store");
  // The computer's own auth: bearer or its session cookie. A Files or Terminal
  // workspace grant (/workspace/...) never reaches this route.
  if (!authed(req)) return jsonRes(res, 401, { error: "unauthorized" });
  const match = u.match(/^\/agents\/([^/]+)(\/.*)?$/);
  if (!match || !UUID_RE.test(match[1]) || !match[2]) return jsonRes(res, 404, { error: "agent not found" });
  const id = match[1], route = match[2];
  if (!attachedRouteAllowed(req.method, route)) return jsonRes(res, 404, { error: "not available for an attached agent" });
  let registry = null;
  try { registry = attachedRegistry(id); } catch {}
  if (!registry) return jsonRes(res, 404, { error: "agent not found" });
  let socketPath = null, token = null;
  try { socketPath = attachedSocketPath(id, registry.gatewayGid); token = socketPath && attachedGatewayToken(id); } catch {}
  if (!socketPath || !token) return jsonRes(res, 503, { error: "Codex isn't reachable" });
  const query = req.url.indexOf("?") >= 0 ? req.url.slice(req.url.indexOf("?")) : "";
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const name = key.toLowerCase();
    if (ATTACHED_DROPPED_REQUEST_HEADERS.has(name) || name.startsWith("x-forwarded-") || name.startsWith("cf-")) continue;
    headers[name] = value;
  }
  headers.host = "localhost";
  headers.authorization = "Bearer " + token;
  let size = 0, finished = false;
  const fail = (status, error) => {
    if (finished) return;
    finished = true;
    if (!res.headersSent) jsonRes(res, status, { error }); else res.end();
  };
  const upstream = http.request({ socketPath, method: req.method, path: route + query, headers }, (answer) => {
    const type = String(answer.headers["content-type"] || "");
    if (!ATTACHED_RESPONSE_TYPE.test(type)) {
      answer.resume();
      return fail(502, "Codex sent a response Hivra doesn't pass on");
    }
    const out = {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Access-Control-Expose-Headers": "X-Hivra-Run-Id, X-Hivra-Run-State",
    };
    for (const name of ["x-hivra-run-id", "x-hivra-run-state"]) {
      const value = answer.headers[name];
      if (typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value)) out[name === "x-hivra-run-id" ? "X-Hivra-Run-Id" : "X-Hivra-Run-State"] = value;
    }
    finished = true;
    res.writeHead(answer.statusCode && answer.statusCode >= 200 && answer.statusCode < 600 ? answer.statusCode : 502, out);
    answer.pipe(res);
  });
  upstream.on("error", () => fail(503, "Codex isn't reachable"));
  res.on("close", () => upstream.destroy());
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > ATTACHED_REQUEST_MAX) { upstream.destroy(); fail(413, "request too large"); req.destroy(); }
  });
  req.pipe(upstream);
}

// ---- Claude account login (the user's OWN native login, driven on the box) ----
// `claude auth login` prints an OAuth URL then waits for the code on stdin. We
// hold the process between /start and /complete. This is the in-product version
// of the manual flow; the box's own claude does the login, Hivra never sees the
// token.
let loginState = null;

function handleLoginStatus(res) {
  if (COMPUTER_PROFILE) return jsonRes(res, 200, { loggedIn: false, available: false, reason: "not-applicable" });
  // A generic CLI agent manages its own auth (outside the box's managed login),
  // so report logged-in to avoid gating the chat behind a login it doesn't have.
  // OpenClaw manages its own model credentials inside its Control UI, so there is
  // no box-managed login to gate on — report connected like a generic agent.
  if (AGENT_KIND === "generic" || AGENT_KIND === "openclaw" || AGENT_KIND === "agent-zero" || AGENT_KIND === "hermes" || AGENT_KIND === "openbot" || AGENT_KIND === "nuphos" || AGENT_KIND === "catalog-app") return jsonRes(res, 200, { loggedIn: true, email: null, sub: null });
  if (AGENT_KIND === "aeon") {
    // "Connected" = gh is authenticated (the dashboard can drive the user's repo
    // + Actions). Runs as the box user, so no sudo. gh prints to stderr.
    // `connect` is the last fork sync outcome (see syncAeonFork): whether the
    // dashboard's saves reach the fork and which Aeon workflows are running.
    execFile(GH, ["auth", "status"], { env: AGENT_ENV, cwd: HOME, timeout: 8000 }, (err, stdout, stderr) => {
      const out = String(stdout || "") + String(stderr || "");
      const loggedIn = /Logged in to github\.com/i.test(out);
      const m = out.match(/account\s+(\S+)/i);
      jsonRes(res, 200, { loggedIn, email: m ? m[1] : null, sub: null, connect: readAeonConnectStatus() });
    });
    return;
  }
  if (AGENT_KIND === "codex") {
    execFile(CODEX, ["login", "status"], { env: AGENT_ENV, cwd: HOME, timeout: 8000 }, (err, stdout, stderr) => {
      const out = String(stdout || "") + String(stderr || "");
      const loggedIn = /logged in/i.test(out) && !/not logged in/i.test(out);
      const m = out.match(/([\w.+-]+@[\w.-]+\.\w+)/);
      // `fresh` is false while a re-sign-in is still waiting, so the dashboard
      // does not report success on the old credential.
      jsonRes(res, 200, { loggedIn, email: m ? m[1] : null, sub: null, fresh: codexSignInFresh() });
    });
    return;
  }
  execFile(CLAUDE, ["auth", "status"], { env: CLAUDE_ENV, cwd: HOME, timeout: 8000 }, (err, stdout) => {
    try {
      const j = JSON.parse(stdout || "{}");
      jsonRes(res, 200, { loggedIn: Boolean(j.loggedIn), email: j.email || null, sub: j.subscriptionType || null });
    } catch {
      jsonRes(res, 200, { loggedIn: false });
    }
  });
}

function handleLoginStart(res) {
  const fresh = !(loginState && loginState.proc && loginState.proc.exitCode === null && !loginState.done);
  if (fresh) {
    const child = spawn(CLAUDE, ["auth", "login"], { env: CLAUDE_ENV, cwd: HOME, stdio: ["pipe", "pipe", "pipe"] });
    loginState = { proc: child, url: null, out: "", done: false, ok: false, code: null };
    const onData = (d) => {
      loginState.out += d.toString();
      if (!loginState.url) {
        const m = loginState.out.match(/https:\/\/claude\.com\/[^\s'"]+/) || loginState.out.match(/https:\/\/[^\s'"]*oauth[^\s'"]+/);
        if (m) loginState.url = m[0];
      }
      if (/Login successful/i.test(loginState.out)) loginState.ok = true;
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (c) => { loginState.done = true; loginState.code = c; });
    child.on("error", () => { loginState.done = true; loginState.code = -1; });
  }
  const start = Date.now();
  const poll = () => {
    if (loginState.url) return jsonRes(res, 200, { url: loginState.url });
    if (loginState.done) return jsonRes(res, 500, { error: "login exited before printing a URL" });
    if (Date.now() - start > 15000) return jsonRes(res, 504, { error: "timed out waiting for login URL" });
    setTimeout(poll, 300);
  };
  poll();
}

function handleLoginComplete(res, body) {
  let code = "";
  try { code = String((JSON.parse(body || "{}")).code || "").trim(); } catch {}
  if (!code) return jsonRes(res, 400, { ok: false, error: "no code" });
  if (!loginState || !loginState.proc) return jsonRes(res, 400, { ok: false, error: "no login in progress" });
  try { loginState.proc.stdin.write(code + "\n"); } catch (e) { return jsonRes(res, 500, { ok: false, error: "write failed" }); }
  const start = Date.now();
  const poll = () => {
    if (loginState.ok || (loginState.done && loginState.code === 0)) return jsonRes(res, 200, { ok: true });
    if (loginState.done) return jsonRes(res, 400, { ok: false, error: "login failed" });
    if (Date.now() - start > 20000) return jsonRes(res, 504, { ok: false, error: "timed out completing login" });
    setTimeout(poll, 400);
  };
  poll();
}

// ---- Codex account login (the user's OWN ChatGPT login via device-auth) ----
// `codex login --device-auth` prints a URL + a one-time code, then the box polls
// OpenAI itself until the user enters the code at auth.openai.com/codex/device.
// There is no code to paste back — /start returns {url, code}; the dashboard
// polls /status until loggedIn. The box's own codex does the login; Hivra never
// sees the token.
// ---- BEGIN codex-sign-in-freshness ----
// `codex login status` says "logged in" for the OLD credential too, so a
// re-sign-in cannot be told from the previous one by status alone. Before a
// login starts we remember a fingerprint (never the contents) of the auth file;
// a sign-in counts as fresh only once the CLI itself reports success or the file
// has changed since.
function codexAuthFingerprint() {
  const home = String((AGENT_ENV && AGENT_ENV.CODEX_HOME) || process.env.CODEX_HOME || path.join(HOME, ".codex"));
  try { return crypto.createHash("sha256").update(fs.readFileSync(path.join(home, "auth.json"))).digest("hex"); } catch { return null; }
}
// null: no sign-in attempted; true: new sign-in confirmed; false: still waiting
// for (or never got) a new one.
function codexSignInFresh() {
  if (!loginState || loginState.baseline === undefined) return null;
  if (loginState.ok || (loginState.done && loginState.exit === 0)) return true;
  return codexAuthFingerprint() !== loginState.baseline;
}
// ---- END codex-sign-in-freshness ----

function handleLoginStartCodex(res) {
  const fresh = !(loginState && loginState.proc && loginState.proc.exitCode === null && !loginState.done);
  if (fresh) {
    const child = spawn(CODEX, ["login", "--device-auth"], { env: AGENT_ENV, cwd: HOME, stdio: ["pipe", "pipe", "pipe"] });
    loginState = { proc: child, url: null, code: null, out: "", done: false, ok: false, exit: null, baseline: codexAuthFingerprint() };
    const onData = (d) => {
      loginState.out += d.toString();
      // codex colorizes its output (\x1b[..m); strip ANSI so the \b-anchored code
      // regex matches the wrapped token (the escape's trailing 'm' is a word char,
      // which otherwise kills the word boundary before the code).
      const clean = loginState.out.replace(/\x1b\[[0-9;]*m/g, "");
      if (!loginState.url) { const m = clean.match(/https:\/\/auth\.openai\.com\/codex\/device/); if (m) loginState.url = m[0]; }
      if (!loginState.code) { const m = clean.match(/\b([A-Z0-9]{4}-[A-Z0-9]{5})\b/); if (m) loginState.code = m[1]; }
      if (/successfully logged in|logged in to|login successful/i.test(clean)) loginState.ok = true;
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (c) => { loginState.done = true; loginState.exit = c; });
    child.on("error", () => { loginState.done = true; loginState.exit = -1; });
  }
  const start = Date.now();
  const poll = () => {
    if (loginState.url && loginState.code) return jsonRes(res, 200, { url: loginState.url, code: loginState.code, deviceAuth: true });
    if (loginState.done) return jsonRes(res, 500, { error: "login exited before printing a device code" });
    if (Date.now() - start > 15000) return jsonRes(res, 504, { error: "timed out waiting for device code" });
    setTimeout(poll, 300);
  };
  poll();
}

// Device-auth has no code to paste; the box polls OpenAI itself. /complete just
// reports whether login has finished (the dashboard primarily polls /status).
function handleLoginCompleteCodex(res) {
  if (loginState && (loginState.ok || (loginState.done && loginState.exit === 0))) return jsonRes(res, 200, { ok: true });
  execFile(CODEX, ["login", "status"], { env: AGENT_ENV, cwd: HOME, timeout: 8000 }, (e, so, se) => {
    const out = String(so || "") + String(se || "");
    // Still signed in on the previous credential is not a finished sign-in.
    const ok = /logged in/i.test(out) && !/not logged in/i.test(out) && codexSignInFresh() !== false;
    jsonRes(res, ok ? 200 : 202, ok ? { ok } : { ok, error: "The new sign-in hasn't finished yet. Finish it on the sign-in page, then try again." });
  });
}

// ---- Aeon GitHub connect (the user's OWN GitHub via a personal access token) --
// Aeon runs the user's tasks on THEIR GitHub Actions and stores state in THEIR
// repo, so it authenticates with a PAT rather than an OAuth/device flow. The
// dashboard sends the token as `code`; we hand it to `gh auth login --with-token`
// (running as the box user — no sudo) and then (re)start the Aeon dashboard,
// which prechecks gh auth and won't serve until it's connected.
function handleLoginCompleteAeon(res, body) {
  let pat = "";
  let venice = null;
  try {
    const parsed = JSON.parse(body || "{}");
    pat = String(parsed.code || "").trim();
    // Optional managed-Venice wiring from the Hivra dashboard: a Hivra-minted
    // proxy key + the Hivra OpenAI-compatible endpoint, to be installed on the
    // user's fork so Aeon's venice gateway bills their Hivra credit wallet.
    // Strictly validated; anything off-shape degrades to a plain connect.
    if (parsed.venice && typeof parsed.venice === "object") {
      const vkey = String(parsed.venice.key || "").trim();
      const vurl = String(parsed.venice.baseUrl || "").trim();
      const vmodel = String(parsed.venice.model || "").trim();
      if (/^hven_[A-Za-z0-9_-]{8,180}$/.test(vkey) && /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9./_-]{1,200}$/.test(vurl)) {
        venice = { key: vkey, baseUrl: vurl, model: /^[A-Za-z0-9._:-]{1,64}$/.test(vmodel) ? vmodel : "" };
      }
    }
  } catch {}
  if (!pat) return jsonRes(res, 400, { ok: false, error: "no token" });
  const child = spawn(GH, ["auth", "login", "--with-token"], { env: AGENT_ENV, cwd: HOME });
  let cerr = "";
  child.stderr.on("data", (d) => { cerr += d.toString(); });
  child.on("error", (e) => jsonRes(res, 500, { ok: false, error: "gh spawn failed: " + e.message }));
  try { child.stdin.write(pat + "\n"); child.stdin.end(); } catch (e) { return jsonRes(res, 500, { ok: false, error: "token write failed" }); }
  child.on("close", (code) => {
    if (code !== 0) return jsonRes(res, 400, { ok: false, error: "GitHub sign-in failed: " + (cerr.slice(0, 200) || "gh exit " + code) });
    // The box was provisioned from the upstream Aeon template, so the clone's
    // origin (and thus every `gh secret set` / repository_dispatch) points at a
    // repo the user doesn't own → HTTP 403 on every credential save. Now that gh
    // is authed, repoint origin + the gh default repo at the connected user's own
    // fork, then confirm the token can actually write secrets there, then make
    // the box clone push to that fork (syncAeonFork). THEN restart the
    // dashboard so it serves against the right repo.
    finalizeAeonConnect(venice, (result) => {
      // Hard-fail (with a clear, actionable message) on the states that would
      // otherwise re-surface later as a silent "save does nothing" and that a
      // reconnect can fix: the user has no fork, the token lacks
      // Secrets:write, or (after the sync below) GitHub refused this
      // computer's push or git could not be given the sign-in. Auth itself
      // succeeded, so any other state passes and is reported as `sync` (a
      // GitHub outage is retried by the computer on its own).
      const hardFail = result.status === "no_secrets" || result.status === "no_fork";
      // A first fetch of a long-lived fork can outlast the request; it keeps
      // running and its outcome lands in the status /api/login/status returns.
      let waited = null;
      const synced = hardFail ? Promise.resolve(null) : Promise.race([
        syncAeonFork("connect"),
        new Promise((resolve) => { waited = setTimeout(() => resolve({ status: "syncing" }), AEON_CONNECT_SYNC_WAIT_MS); }),
      ]);
      synced.then((sync) => {
        clearTimeout(waited);
        const restart = spawn("sudo", ["-n", "/usr/local/bin/hivra-aeon-apply", "restart"], { env: AGENT_ENV });
        let replied = false;
        const reply = () => {
          if (replied) return;
          replied = true;
          if (hardFail) return jsonRes(res, 400, { ok: false, error: result.message });
          // Connect succeeds only when dashboard saves now reach the fork
          // (ok), the sync is still running (syncing), or the computer
          // retries the sync on its own (unreachable, fetch_failed). Any other
          // outcome leaves every save on the computer and does not clear by
          // itself, so it fails the connect with what went wrong.
          if (sync && sync.status !== "ok" && sync.status !== "syncing" && !AEON_RETRYABLE_STATUSES.has(sync.status)) {
            // GitHub refused this computer's push (403, or a token without the
            // workflow permission): same class as no_secrets, so the same
            // token fix. Only a refusal from GitHub gets this message.
            if (sync.status === "push_denied") {
              return jsonRes(res, 400, { ok: false, sync, error: sync.detail + ". Edit the token at github.com/settings/tokens?type=beta → Repository permissions → set Contents and Workflows to Read and write, then reconnect." });
            }
            // gh could not become git's credential helper (or git still has
            // no sign-in): nothing about the token to change, so say to reconnect.
            if (sync.status === "credentials_failed") {
              return jsonRes(res, 400, { ok: false, sync, error: sync.detail + ". Connect GitHub again to retry." });
            }
            // A push GitHub rejected for another reason (repository rules,
            // push protection, a protected branch), a git operation left
            // unfinished in the terminal, another branch checked out, or files
            // in the way: the detail says what happened and what to do.
            return jsonRes(res, 400, { ok: false, sync, error: sync.detail || "This computer could not sync with " + (sync.repo || "your GitHub fork") + "." });
          }
          // venice: "ok" | "failed" | "unsupported" (fork's gateway predates the
          // VENICE_BASE_URL override) | undefined when wiring wasn't requested.
          return jsonRes(res, 200, {
            ok: true,
            repo: result.repo || undefined,
            venice: result.venice || (venice ? "unknown" : undefined),
            sync: sync || undefined,
          });
        };
        restart.on("close", reply);
        restart.on("error", reply);
      });
    });
  });
}

// After `gh auth login` succeeds, repoint the box's Aeon clone at the connected
// user's own fork and verify the token can write Actions secrets there. Returns
// a parsed { status, message, repo, venice } — never rejects (auth already
// worked; this is finalization, and a transient failure here shouldn't block
// the connect).
//
// When `venice` ({key, baseUrl, model}) is present, also install the managed-
// Venice billing wiring on the fork: VENICE_API_KEY secret + VENICE_BASE_URL /
// VENICE_MODEL variables. Gated on the fork's gateway script actually
// supporting the VENICE_BASE_URL override (upstream aaronjmars/aeon#460) —
// installing it on an older fork would point the venice gateway's key at
// api.venice.ai, 401 every run, and poison the provider cascade. Values travel
// via the child's environment, never interpolated into the script (no ps/argv
// exposure for the key).
function finalizeAeonConnect(venice, cb) {
  const script = [
    "set +e",
    "AEON_DIR=" + JSON.stringify(AEON_DIR),
    "UPSTREAM=" + JSON.stringify(AEON_UPSTREAM),
    // The same gh binary as every other gh call here (GH_BIN / /usr/bin/gh).
    "gh() { " + JSON.stringify(GH) + ' "$@"; }',
    'LOGIN="$(gh api user -q .login 2>/dev/null)"',
    'if [ -z "$LOGIN" ]; then echo "RESULT:auth_user_failed:could not read your GitHub account from the token"; exit 0; fi',
    'REPO="$LOGIN/aeon"',
    'if ! gh repo view "$REPO" >/dev/null 2>&1; then',
    '  if ! gh repo fork "$UPSTREAM" --clone=false >/dev/null 2>&1; then',
    '    echo "RESULT:no_fork:Your GitHub account ($LOGIN) has no Aeon fork and one could not be created automatically. Fork github.com/$UPSTREAM, then reconnect."; exit 0',
    "  fi",
    '  for i in 1 2 3 4 5 6; do gh repo view "$REPO" >/dev/null 2>&1 && break; sleep 2; done',
    "fi",
    '# A pre-existing fork may be months stale (or carry foreign automation). Bring it',
    '# current with upstream best-effort; non-force, so a deliberately diverged fork is',
    '# left alone rather than having its history rewritten.',
    'gh repo sync "$REPO" --source "$UPSTREAM" --branch main >/dev/null 2>&1 || true',
    '# Forks start with Actions disabled — enable so scheduled skills can run (best-effort).',
    'gh api -X PUT "repos/$REPO/actions/permissions" -F enabled=true -f allowed_actions=all >/dev/null 2>&1',
    '# Point the box clone + gh default repo at the user\'s fork.',
    'git -C "$AEON_DIR" remote set-url origin "https://github.com/$REPO" >/dev/null 2>&1',
    '( cd "$AEON_DIR" && gh repo set-default "$REPO" >/dev/null 2>&1 )',
    '# Confirm the token can actually write Actions secrets on the target repo.',
    'if gh api "repos/$REPO/actions/secrets/public-key" >/dev/null 2>&1; then',
    '  echo "RESULT:ok:$REPO"',
    '  # Managed-Venice billing wiring (only when the dashboard sent it, and only',
    '  # if the fork\'s gateway already understands VENICE_BASE_URL — see #460).',
    '  if [ -n "${HIVRA_VENICE_KEY:-}" ]; then',
    '    if gh api "repos/$REPO/contents/scripts/llm-gateway.sh" --jq .content 2>/dev/null | base64 -d 2>/dev/null | grep -q "VENICE_BASE_URL"; then',
    "      VOK=1",
    '      printf %s "$HIVRA_VENICE_KEY" | gh secret set VENICE_API_KEY -R "$REPO" >/dev/null 2>&1 || VOK=0',
    '      gh variable set VENICE_BASE_URL -R "$REPO" --body "$HIVRA_VENICE_BASE_URL" >/dev/null 2>&1 || VOK=0',
    '      if [ -n "${HIVRA_VENICE_MODEL:-}" ]; then gh variable set VENICE_MODEL -R "$REPO" --body "$HIVRA_VENICE_MODEL" >/dev/null 2>&1 || VOK=0; fi',
    '      if [ "$VOK" = 1 ]; then echo "VENICE:ok"; else echo "VENICE:failed"; fi',
    "    else",
    '      echo "VENICE:unsupported"',
    "    fi",
    "  fi",
    "else",
    '  echo "RESULT:no_secrets:Connected as $LOGIN, but this token cannot write repository secrets to $REPO. Edit the token at github.com/settings/tokens?type=beta → Repository permissions → set Secrets, Actions, Contents and Workflows to Read and write, then reconnect."',
    "fi",
    "exit 0",
  ].join("\n");
  const env = venice
    ? Object.assign({}, AGENT_ENV, {
        HIVRA_VENICE_KEY: venice.key,
        HIVRA_VENICE_BASE_URL: venice.baseUrl,
        HIVRA_VENICE_MODEL: venice.model || "",
      })
    : AGENT_ENV;
  const child = spawn("bash", ["-lc", script], { env, cwd: HOME });
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", () => {});
  const done = () => {
    const m = out.match(/RESULT:([a-z_]+):([\s\S]*?)\s*$/m);
    const vm = out.match(/^VENICE:(ok|failed|unsupported)\s*$/m);
    const veniceStatus = vm ? vm[1] : "";
    if (!m) return cb({ status: "unknown", message: "", repo: "", venice: veniceStatus });
    const status = m[1];
    const payload = (m[2] || "").trim();
    cb({ status, message: payload, repo: status === "ok" ? payload : "", venice: veniceStatus });
  };
  child.on("close", done);
  child.on("error", () => cb({ status: "unknown", message: "", repo: "", venice: "" }));
}

// ---- Aeon fork sync: the box clone must push to the user's fork -------------
// Every Aeon dashboard save writes into ~/aeon and then runs a plain `git
// commit` + `git push` (upstream apps/dashboard/lib/github.ts commitAndPush),
// retrying once after `git pull --rebase --autostash`. The provisioner leaves
// that clone as a detached depth-1 checkout of the pinned template commit with
// no git identity and no GitHub credentials, so saves never left the computer
// and the user's GitHub Actions kept running the old configuration.
// syncAeonFork makes the clone push-capable against the connected fork: gh as
// the HTTPS credential helper, the GitHub account as commit identity, and a
// real local branch tracking the fork's default branch with this computer's
// unpushed dashboard saves carried onto it and pushed. It also enables the
// fork's Aeon workflows GitHub leaves disabled on new forks, and records the
// outcome in ~/.hivra/aeon-connect.json for /api/login/status, so the Hivra
// dashboard can show the truth after a refresh. It runs after GitHub connect
// and on every gateway start (retried with backoff while GitHub cannot be
// reached), so a runtime update (which restarts the gateway) repairs computers
// connected before this existed. Idempotent; never rejects.
//
// Nothing on the computer is ever discarded: every move of the clone is a
// `git rebase --autostash` (git sets the working tree's other edits aside and
// puts them back, or keeps them in the stash list when they collide with the
// fork), commits the fork cannot take are kept on a local branch first, and a
// sync interrupted by a gateway stop is rolled back by the next one. Only a
// rebase the sync itself started (recorded in AEON_SYNC_REBASE_MARKER) is ever
// rolled back; a rebase, merge or other git operation started anywhere else
// (the owner's terminal, a dashboard save stopped part-way) is left exactly as
// it is and reported, and nothing is written into it.
const AEON_CONNECT_FILE = path.join(HOME, ".hivra", "aeon-connect.json");
const AEON_CONNECT_SYNC_WAIT_MS = 45000;
// Waits before each retry of a sync GitHub could not be reached for (about 7.5
// minutes in all); a sync that GitHub answered is never retried on its own.
const AEON_SYNC_RETRY_DELAYS_MS = [30000, 60000, 120000, 240000];
const AEON_RETRYABLE_STATUSES = new Set(["unreachable", "fetch_failed"]);
// Scheduled skills, inbound messages, skill chains and the Telegram command menu.
const AEON_WORKFLOWS = ["aeon.yml", "scheduler.yml", "messages.yml", "chain-runner.yml", "setup-commands.yml"];
// States GitHub sets by itself (new fork, 60 days without activity). A workflow
// the user disabled by hand stays disabled: this runs on every gateway start.
const AEON_AUTO_DISABLED_WORKFLOWS = new Set(["disabled_fork", "disabled_inactivity"]);
// What the pinned Aeon dashboard saves (every commitAndPush and saveFile call
// in its apps/dashboard): aeon.yml, skills/<name>/, soul/*.md, STRATEGY.md and
// .mcp.json. Edits to these tracked paths are carried to the fork, and so is
// whatever is already staged: the dashboard stages each save before it
// commits, so a save whose commit failed (including the .github/workflows
// secret allowlist an MCP save writes) is staged. Anything else changed on the
// computer (terminal edits, other workflow edits, untracked files) is never
// committed: a fork of a public repository is public.
const AEON_SAVED_PATHS = ["aeon.yml", "skills", "soul", "STRATEGY.md", ".mcp.json"];
// The provisioner rewrites this tracked file so the dashboard serves under
// /aeon. It is this computer's setting, never an edit to push to the fork.
const AEON_NEXT_CONFIG = "apps/dashboard/next.config.ts";
const AEON_NEXT_CONFIG_MARKER = "AEON_BASE_PATH";
// A durable copy of that file, written before any sync moves the clone, so a
// sync stopped part-way (a runtime update restarts this gateway) can never
// lose it: every sync puts it back whenever the working-tree file lacks it.
const AEON_NEXT_CONFIG_BACKUP = path.join(HOME, ".hivra", "aeon-next.config.ts");
// Written (fsynced) right before each rebase the sync starts, and removed once
// no rebase is in progress: { origHead, headName, onto } as git records them in
// .git/rebase-merge. A rebase in progress that does not match it is not the
// sync's, so the sync never rolls it back.
const AEON_SYNC_REBASE_MARKER = path.join(HOME, ".hivra", "aeon-sync-rebase.json");
// Byte-identical to the file provision-claude-code-box.sh writes (a contract
// test keeps them together); used only when no durable copy exists yet.
const AEON_HIVRA_NEXT_CONFIG = [
  "import type { NextConfig } from 'next'",
  "import upstream from './next.config.hivra-upstream'",
  "// Hivra hosts this dashboard behind a token-proxy mounted at /aeon. Aeon's own",
  "// config (next.config.hivra-upstream.ts) is kept as is; only the mount is added.",
  "const basePath = process.env.AEON_BASE_PATH || undefined",
  "const nextConfig: NextConfig = basePath ? { ...upstream, basePath, assetPrefix: basePath } : upstream",
  "export default nextConfig",
  "",
].join("\n");
// A missing credential helper must fail fast, never wait on a prompt.
const AEON_GIT_ENV = Object.assign({}, AGENT_ENV, { GIT_TERMINAL_PROMPT: "0" });

function aeonExec(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env: AEON_GIT_ENV, cwd: AEON_DIR, timeout: timeout || 120000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      let detail = String(stderr || (err && err.message) || "").trim();
      // Killed by the timeout: a stalled connection, not an answer from GitHub.
      if (err && err.killed) detail = (detail ? detail + "\n" : "") + "timed out";
      resolve({ ok: !err, out: String(stdout || "").trim(), err: detail });
    });
  });
}
const aeonGit = (...args) => aeonExec("git", args);
const aeonGh = (...args) => aeonExec(GH, args, 60000);
async function aeonRev(ref) {
  const rev = await aeonGit("rev-parse", "--verify", "--quiet", ref + "^{commit}");
  return rev.ok && /^[0-9a-f]{40}$/.test(rev.out) ? rev.out : null;
}
// Last meaningful line of a git/gh error, bounded, for the status file and the journal.
function aeonDetail(text) {
  const lines = String(text || "").split("\n").map((line) => line.trim())
    .filter((line) => line && !/^(hint:|Created autostash|Applied autostash|Successfully rebased)/.test(line));
  return (lines[lines.length - 1] || "no detail").slice(0, 300);
}

// Why the remote rejected a push, from what it said rather than git's closing
// "failed to push some refs" line: GitHub's `remote: error:` lines (GH013
// repository rules and push protection, GH006 protected branch), the rule
// items it lists, and each `! [remote rejected] <ref> (<reason>)`. Empty when
// the remote did not reject anything (the push never reached it).
function aeonPushRejection(text) {
  const reasons = [];
  const add = (reason) => {
    const clean = String(reason || "").trim();
    if (clean && !reasons.includes(clean)) reasons.push(clean);
  };
  let rejected = false;
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const refRejected = line.match(/^!\s+\[(?:remote )?rejected\]\s+\S+(?:\s+->\s+\S+)?\s+\((.+)\)$/);
    if (refRejected) {
      rejected = true;
      add(refRejected[1]);
      continue;
    }
    const remote = line.match(/^remote:\s*(.*)$/);
    if (!remote) continue;
    const said = remote[1].trim();
    const error = said.match(/^(?:error|fatal):\s*(.+)$/i);
    if (error) add(error[1]);
    else if (/^-\s+\S/.test(said)) add(said.replace(/^-\s+/, ""));
  }
  if (!rejected && !reasons.length) return "";
  return reasons.slice(0, 6).join("; ").slice(0, 500);
}

// What a failed call to GitHub means. "credentials": git has no usable GitHub
// credentials on this computer; "denied": GitHub answered and refused
// (401/403, a token without the permission, the workflow-scope refusal);
// "transient": GitHub could not be reached or was briefly unavailable;
// "other": anything else.
function aeonRemoteFailure(text) {
  const t = String(text || "");
  if (/could not read (Username|Password)|terminal prompts disabled/i.test(t)) return "credentials";
  // GitHub answers a rate limit with 403: checked before the refusals.
  if (/rate limit/i.test(t)) return "transient";
  if (/HTTP 40[13]\b|returned error: 40[13]\b|Permission to \S+ denied|permission denied|denied to |Bad credentials|Write access to repository not granted|refusing to allow an? (Personal Access Token|OAuth App|GitHub App)|Authentication failed|requires authentication|gh auth login/i.test(t)) return "denied";
  // GitHub answered and rejected the ref (a rule, push protection, a moved
  // branch). Whatever else its message mentions, it was reached.
  if (/^\s*!\s+\[(remote )?rejected\]/m.test(t)) return "other";
  if (/timed? ?out|deadline exceeded|could not resolve|no such host|lookup |dial tcp|connection (refused|reset|closed|timed out)|failed to connect|couldn't connect|network is unreachable|temporary failure|\bTLS\b|\bSSL\b|\bEOF\b|remote end hung up|RPC failed|HTTP 5\d\d|returned error: 5\d\d|HTTP 429|returned error: 429|error connecting to|ECONN|EAI_AGAIN|ETIMEDOUT/i.test(t)) return "transient";
  return "other";
}

// Why a rebase that stopped short of a conflict failed, in words the owner can
// act on (git lists the files in the way on tab-indented lines).
function aeonMoveFailureDetail(text) {
  const t = String(text || "");
  const files = t.split("\n").filter((line) => /^\t\S/.test(line)).map((line) => line.trim()).slice(0, 10);
  if (/untracked working tree files would be overwritten/i.test(t)) {
    return "Files on this computer that git does not track are in the way of the fork's version: " + files.join(", ") + ". Move or delete them in the terminal; nothing was changed.";
  }
  if (/local changes to the following files would be overwritten/i.test(t)) {
    return "Edits on this computer are in the way of the fork's version: " + files.join(", ") + ". Nothing was changed.";
  }
  return aeonDetail(t);
}

function readAeonConnectStatus() {
  try {
    const parsed = JSON.parse(fs.readFileSync(AEON_CONNECT_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Replace `file` with `text` so that a stop at any moment leaves either the
// old or the new content on disk, never a partial or missing file.
function writeFileDurably(file, text, mode) {
  const tmp = file + ".hivra-tmp";
  try {
    const fd = fs.openSync(tmp, "w", mode);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
      const dir = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch {}
    return true;
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    console.error("hivra-chat: " + file + " could not be written: " + ((error && error.message) || error));
    return false;
  }
}

function writeAeonConnectStatus(state) {
  const record = Object.assign({}, state, { at: new Date().toISOString() });
  try {
    fs.mkdirSync(path.dirname(AEON_CONNECT_FILE), { recursive: true });
  } catch {}
  writeFileDurably(AEON_CONNECT_FILE, JSON.stringify(record) + "\n", 0o600);
  return record;
}

// Hivra's basePath config: the AEON_BASE_PATH switch setting both basePath and
// assetPrefix, and no conflict-marker lines (a file git left mid-merge holds
// both sides, so it names AEON_BASE_PATH and is still a syntax error).
function aeonNextConfigUsable(text) {
  return typeof text === "string"
    && text.includes(AEON_NEXT_CONFIG_MARKER)
    && /\bbasePath\b/.test(text)
    && /\bassetPrefix\b/.test(text)
    && !/^(<{7}|={7}|>{7}|\|{7})(\s|$)/m.test(text);
}

// Keep the dashboard's /aeon basePath config in place. While the working-tree
// file is Hivra's version, a durable copy of it is kept; whenever it is not
// (a sync stopped part-way, an autostash git could not put back, a fork that
// changed the file, the dashboard's own `pull --rebase --autostash` leaving it
// conflicted), the durable copy (or the provisioner's text) is put back and
// an unmerged index entry for it is cleared. Nothing is written while a git
// operation is unfinished in the clone. The running dashboard keeps serving
// its build; the file matters for the next build, so it must never be lost.
async function ensureAeonNextConfig(gitDir) {
  if (aeonGitOperation(gitDir)) return;
  const file = path.join(AEON_DIR, AEON_NEXT_CONFIG);
  if ((await aeonGit("ls-files", "--unmerged", "--", AEON_NEXT_CONFIG)).out) {
    const cleared = await aeonGit("reset", "--quiet", "--", AEON_NEXT_CONFIG);
    if (!cleared.ok) {
      console.error("hivra-chat: aeon clone: the unresolved merge of " + AEON_NEXT_CONFIG + " could not be cleared: " + aeonDetail(cleared.err));
      return;
    }
    console.error("hivra-chat: aeon clone: cleared an unresolved merge of " + AEON_NEXT_CONFIG + " (git stash list keeps what was set aside)");
  }
  let current = null;
  try { current = fs.readFileSync(file, "utf8"); } catch {}
  if (aeonNextConfigUsable(current)) {
    let saved = null;
    try { saved = fs.readFileSync(AEON_NEXT_CONFIG_BACKUP, "utf8"); } catch {}
    if (saved !== current) {
      try { fs.mkdirSync(path.dirname(AEON_NEXT_CONFIG_BACKUP), { recursive: true }); } catch {}
      writeFileDurably(AEON_NEXT_CONFIG_BACKUP, current, 0o600);
    }
    return;
  }
  let text = null;
  try { text = fs.readFileSync(AEON_NEXT_CONFIG_BACKUP, "utf8"); } catch {}
  if (!aeonNextConfigUsable(text)) text = AEON_HIVRA_NEXT_CONFIG;
  if (!fs.existsSync(path.dirname(file))) {
    console.error("hivra-chat: aeon dashboard folder is missing; " + AEON_NEXT_CONFIG + " could not be restored");
    return;
  }
  // The wrapper imports Aeon's own config, kept beside it; an empty one stands
  // in if that copy is gone, so the next build still resolves the import.
  const kept = path.join(path.dirname(file), "next.config.hivra-upstream.ts");
  if (text.includes("./next.config.hivra-upstream") && !fs.existsSync(kept)) {
    writeFileDurably(kept, "import type { NextConfig } from 'next'\nconst nextConfig: NextConfig = {}\nexport default nextConfig\n", 0o644);
  }
  // That kept copy is this computer's, never a change for the owner's git.
  const exclude = path.join(gitDir, "info", "exclude");
  const excluded = "/" + path.posix.join(path.posix.dirname(AEON_NEXT_CONFIG), "next.config.hivra-upstream.ts");
  try {
    let lines = "";
    try { lines = fs.readFileSync(exclude, "utf8"); } catch {}
    if (!lines.split("\n").includes(excluded)) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, (lines && !lines.endsWith("\n") ? "\n" : "") + excluded + "\n");
    }
  } catch {}
  if (writeFileDurably(file, text, 0o644)) {
    const what = current !== null && current.includes(AEON_NEXT_CONFIG_MARKER) ? "was damaged in " : "was missing from ";
    console.error("hivra-chat: aeon dashboard basePath config " + what + AEON_NEXT_CONFIG + " and has been restored");
  }
}

// owner/name of the connected fork from the clone's origin, or null while the
// clone still points at the upstream template (GitHub not connected yet).
async function aeonConnectedRepo() {
  // The configured URL, not `remote get-url` (which applies url.insteadOf).
  const origin = await aeonGit("config", "--get", "remote.origin.url");
  const m = origin.ok && origin.out.match(/^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  if (!m || m[1].toLowerCase() === AEON_UPSTREAM.toLowerCase()) return null;
  return m[1];
}

// Enable the fork's Aeon workflows GitHub disabled by itself. Reports each
// workflow's resulting state: active | enable_failed | missing | unknown |
// any other GitHub state (e.g. disabled_manually, left as the user chose).
// Uses the REST endpoints directly (what `gh workflow list/enable` wrap), so
// the result does not depend on how a gh version filters workflow states.
async function enableAeonWorkflows(repo) {
  const result = {};
  const listed = await aeonGh("api", "repos/" + repo + "/actions/workflows?per_page=100");
  let rows = null;
  try { rows = JSON.parse(listed.out).workflows; } catch {}
  if (!listed.ok || !Array.isArray(rows)) {
    console.error("hivra-chat: aeon workflows of " + repo + " could not be listed: " + aeonDetail(listed.err));
    for (const file of AEON_WORKFLOWS) result[file] = "unknown";
    return result;
  }
  for (const file of AEON_WORKFLOWS) {
    const row = rows.find((workflow) => workflow && workflow.path === ".github/workflows/" + file);
    if (!row) { result[file] = "missing"; continue; }
    if (!AEON_AUTO_DISABLED_WORKFLOWS.has(row.state)) { result[file] = String(row.state || "unknown"); continue; }
    const enabled = await aeonGh("api", "-X", "PUT", "repos/" + repo + "/actions/workflows/" + file + "/enable");
    if (!enabled.ok) console.error("hivra-chat: aeon workflow " + file + " could not be enabled on " + repo + ": " + aeonDetail(enabled.err));
    result[file] = enabled.ok ? "active" : "enable_failed";
  }
  return result;
}

function aeonRebaseInProgress(gitDir) {
  return fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply"));
}

// A git operation left unfinished in the clone, with how to finish or cancel
// it, or null. The sync starts only rebases, so every merge, cherry-pick,
// revert, am or bisect is someone else's.
function aeonGitOperation(gitDir) {
  const has = (name) => fs.existsSync(path.join(gitDir, name));
  if (has("rebase-apply/applying")) return { name: "git am", how: "Finish it (git am --continue) or cancel it (git am --abort)" };
  if (aeonRebaseInProgress(gitDir)) return { name: "git rebase", rebase: true, how: "Finish it (git rebase --continue) or cancel it (git rebase --abort)" };
  if (has("MERGE_HEAD")) return { name: "git merge", how: "Finish it (git commit) or cancel it (git merge --abort)" };
  if (has("CHERRY_PICK_HEAD")) return { name: "git cherry-pick", how: "Finish it (git cherry-pick --continue) or cancel it (git cherry-pick --abort)" };
  if (has("REVERT_HEAD")) return { name: "git revert", how: "Finish it (git revert --continue) or cancel it (git revert --abort)" };
  if (has("sequencer")) return { name: "git cherry-pick or revert", how: "Finish it (git cherry-pick --continue or git revert --continue) or cancel it (--abort)" };
  if (has("BISECT_LOG")) return { name: "git bisect", how: "End it (git bisect reset)" };
  return null;
}

// Record, before the sync starts a rebase, what git will record for it, so a
// later sync can tell this rebase from one started anywhere else.
async function recordAeonSyncRebase(onto) {
  const head = await aeonRev("HEAD");
  const ref = await aeonGit("symbolic-ref", "--quiet", "HEAD");
  const record = { origHead: head, headName: ref.ok && ref.out ? ref.out : "detached HEAD", onto: await aeonRev(onto) };
  if (!head || !record.onto) return false;
  try { fs.mkdirSync(path.dirname(AEON_SYNC_REBASE_MARKER), { recursive: true }); } catch {}
  return writeFileDurably(AEON_SYNC_REBASE_MARKER, JSON.stringify(record) + "\n", 0o600);
}

// The record goes once no rebase is in progress (a rebase the sync could not
// roll back keeps it, so the next sync can).
function clearAeonSyncRebase(gitDir) {
  if (aeonRebaseInProgress(gitDir)) return;
  try { fs.rmSync(AEON_SYNC_REBASE_MARKER, { force: true }); } catch {}
}

// Whether the rebase in progress is the one the sync recorded: git's own
// orig-head, head-name and onto must match the record. A file git had not
// written yet (it was stopped as the rebase began) does not count against it.
function aeonSyncOwnsRebase(gitDir) {
  let record = null;
  try { record = JSON.parse(fs.readFileSync(AEON_SYNC_REBASE_MARKER, "utf8")); } catch {}
  if (!record || typeof record !== "object" || typeof record.origHead !== "string") return false;
  const stateDir = ["rebase-merge", "rebase-apply"].map((name) => path.join(gitDir, name)).find((dir) => fs.existsSync(dir));
  if (!stateDir || fs.existsSync(path.join(stateDir, "applying"))) return false;
  const recorded = { "orig-head": record.origHead, "head-name": record.headName, onto: record.onto };
  return Object.keys(recorded).every((name) => {
    let actual = null;
    try { actual = fs.readFileSync(path.join(stateDir, name), "utf8").trim(); } catch {}
    return actual === null || actual === recorded[name];
  });
}

// Before anything else reads the clone. A gateway stopped mid-sync can leave
// the sync's own rebase half done: roll it back. `rebase --abort` returns HEAD
// to where it was and puts the autostash back. If git itself was stopped
// before it wrote its rebase state, `rebase --quit` keeps the autostash in the
// stash list, and it is put straight back when nothing has moved since it was
// made. Any other unfinished git operation is left exactly as it is and
// returned as { busy }; { error } when the sync's own rebase stays.
async function recoverAeonClone(gitDir) {
  const operation = aeonGitOperation(gitDir);
  if (!operation) {
    clearAeonSyncRebase(gitDir);
    return {};
  }
  if (!operation.rebase || !aeonSyncOwnsRebase(gitDir)) return { busy: operation };
  const aborted = await aeonGit("rebase", "--abort");
  if (aborted.ok) {
    clearAeonSyncRebase(gitDir);
    console.error("hivra-chat: aeon clone: rolled back a rebase an earlier sync left unfinished");
    return {};
  }
  const stashBefore = await aeonRev("refs/stash");
  const quit = await aeonGit("rebase", "--quit");
  if (!quit.ok) {
    const detail = aeonDetail(aborted.err) + "; " + aeonDetail(quit.err);
    console.error("hivra-chat: aeon clone: an unfinished rebase could not be rolled back: " + detail);
    return { error: "A rebase an earlier sync left unfinished in the Aeon folder on this computer could not be rolled back: " + detail };
  }
  clearAeonSyncRebase(gitDir);
  const stashAfter = await aeonRev("refs/stash");
  if (stashAfter && stashAfter !== stashBefore
    && (await aeonRev(stashAfter + "^1")) === (await aeonRev("HEAD"))
    && (await aeonGit("diff", "--quiet", "HEAD")).ok) {
    const popped = await aeonGit("stash", "pop", "--quiet");
    if (!popped.ok) console.error("hivra-chat: aeon clone: edits set aside by an unfinished rebase stay in the stash list: " + aeonDetail(popped.err));
  }
  console.error("hivra-chat: aeon clone: cleared an unfinished rebase an earlier sync left behind");
  return {};
}

// Where this computer's own edits begin. The provisioned clone is a depth-1
// checkout of the pinned template commit, so its shallow boundary is exactly
// that point. It is preferred to a merge-base, which for a fork older than the
// pinned commit would also replay template commits the user never chose.
async function aeonEditsBase(gitDir, head, upstream) {
  let boundaries = [];
  try { boundaries = fs.readFileSync(path.join(gitDir, "shallow"), "utf8").split(/\s+/).filter((sha) => /^[0-9a-f]{40}$/.test(sha)); } catch {}
  for (const commit of boundaries) {
    if ((await aeonGit("merge-base", "--is-ancestor", commit, head)).ok) return commit;
  }
  const common = await aeonGit("merge-base", head, upstream);
  return common.ok && /^[0-9a-f]{40}$/.test(common.out) ? common.out : null;
}

// Commit the dashboard's unpushed saves (never anything else, never apps/) and
// put the clone on `branch`, tracking origin/<branch>, with those commits
// replayed on top of the fork. HEAD is either `branch` itself, the branch an
// earlier sync followed for a previously connected fork, or the provisioned
// detached checkout (the caller leaves any other checkout alone). Nothing the
// fork lacks is ever dropped: commits that conflict with the fork (or were made
// while another fork was connected) are kept on a local
// hivra/unpushed-edits-<time> branch and the clone follows the fork; every
// other edit rides through each move in git's autostash. Returns
// { parked, notes }, { error } or, when a git operation the sync did not start
// is unfinished in the clone, { busy } with nothing moved around it.
async function carryAeonEdits({ branch, gitDir, onBranch, switchedRepo }) {
  const upstream = "refs/remotes/origin/" + branch;
  const localRef = "refs/heads/" + branch;
  const parked = [];
  const notes = [];
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  // Branches already kept aside stay reported with the error.
  const fail = (error) => ({ error, parked, notes });
  // Before a ref is moved, keep any commit on it the fork does not have (once).
  const keep = async (commit) => {
    if (!commit || (await aeonGit("merge-base", "--is-ancestor", commit, upstream)).ok) return "";
    const existing = await aeonGit("for-each-ref", "--format=%(refname:short)", "--points-at", commit, "refs/heads/hivra/");
    const already = existing.out.split("\n").find((name) => /^hivra\/unpushed-edits-/.test(name));
    if (already) {
      if (!parked.includes(already)) parked.push(already);
      return "";
    }
    for (let n = 1; n <= 20; n++) {
      const name = "hivra/unpushed-edits-" + stamp + (n > 1 ? "-" + n : "");
      if ((await aeonGit("branch", name, commit)).ok) {
        parked.push(name);
        return "";
      }
    }
    return "Local Aeon edits could not be kept aside on a branch.";
  };

  // A git operation someone else started since the sync began: left alone.
  const busy = aeonGitOperation(gitDir);
  if (busy) return { busy, parked, notes };
  // A file git left conflicted (an autostash the dashboard's own pull could
  // not put back, a `git stash pop` in the terminal) holds conflict markers:
  // it is never staged, committed or pushed, and nothing is moved around it.
  const unresolved = (await aeonGit("diff", "--name-only", "--diff-filter=U")).out.split("\n").filter(Boolean);
  if (unresolved.length) {
    return fail("Files in the Aeon folder on this computer have unresolved git conflicts: " + unresolved.slice(0, 10).join(", ")
      + ". Resolve them in the terminal; nothing was committed or pushed.");
  }

  // The dashboard's saves: tracked edits under the paths it writes, plus what
  // it already staged. Pathspecs git does not know are skipped (git add fails
  // on them). A staged file under apps/ is unstaged, never committed.
  const known = await aeonGit("ls-files", "-z", "--", ...AEON_SAVED_PATHS);
  const knownFiles = known.out.split("\0").filter(Boolean);
  const saved = AEON_SAVED_PATHS.filter((spec) => knownFiles.some((file) => file === spec || file.startsWith(spec + "/")));
  if (saved.length) {
    const added = await aeonGit("add", "--update", "--", ...saved);
    if (!added.ok) return fail("Aeon dashboard saves could not be staged: " + aeonDetail(added.err));
  }
  if ((await aeonGit("diff", "--cached", "--name-only", "--", "apps")).out) {
    const unstaged = await aeonGit("reset", "--quiet", "--", "apps");
    if (!unstaged.ok) return fail("Staged dashboard build files could not be left out: " + aeonDetail(unstaged.err));
  }
  if (!(await aeonGit("diff", "--cached", "--quiet")).ok) {
    const committed = await aeonGit("commit", "--quiet", "--no-verify", "-m", "chore: save Aeon dashboard edits made on this computer");
    if (!committed.ok) return fail("Aeon dashboard saves could not be committed: " + aeonDetail(committed.err));
  }
  const tip = await aeonRev("HEAD");
  if (!tip) return fail("The Aeon folder on this computer has no commit checked out.");

  // Where this computer's own commits begin: the fork's own history (on the
  // branch), the provisioned template commit (detached), or nowhere (another
  // fork's commits are never replayed into this one).
  let from = upstream;
  if (switchedRepo) {
    const failure = await keep(tip);
    if (failure) return fail(failure);
    from = tip;
  } else if (!onBranch) {
    const base = await aeonEditsBase(gitDir, tip, upstream);
    if (base) {
      from = base;
    } else {
      const failure = await keep(tip);
      if (failure) return fail(failure);
      notes.push("this computer's Aeon folder shares no history with the fork");
      from = tip;
    }
  }
  // Moving onto `branch`: a local branch of that name keeps its own commits.
  if (onBranch !== branch) {
    const failure = await keep(await aeonRev(localRef));
    if (failure) return fail(failure);
  }
  if (onBranch && onBranch !== branch) {
    // The branch an earlier sync followed for another fork: switch names in place.
    const renamed = await aeonGit("checkout", "--quiet", "-B", branch);
    if (!renamed.ok) return fail("The Aeon folder could not switch to " + branch + ": " + aeonDetail(renamed.err));
  }

  const stashBefore = await aeonRev("refs/stash");
  // Each rebase is recorded first, so only the sync's own is ever rolled back.
  const replay = async (start) => {
    if (!(await recordAeonSyncRebase(upstream))) return { ok: false, unrecorded: true, err: "" };
    return aeonGit("rebase", "--quiet", "--autostash", "--onto", upstream, start);
  };
  const unrecorded = "The Aeon folder on this computer could not follow the fork: the sync could not record its progress in " + AEON_SYNC_REBASE_MARKER + ".";
  // A rebase in progress that is not the one just recorded was started
  // elsewhere while this one could not begin: it is never rolled back.
  const foreignRebase = () => (aeonRebaseInProgress(gitDir) && !aeonSyncOwnsRebase(gitDir) ? { busy: aeonGitOperation(gitDir), parked, notes } : null);
  let moved = await replay(from);
  if (moved.unrecorded) return fail(unrecorded);
  if (!moved.ok && foreignRebase()) return foreignRebase();
  if (!moved.ok) {
    const conflicted = aeonRebaseInProgress(gitDir)
      && Boolean((await aeonGit("diff", "--name-only", "--diff-filter=U")).out);
    if (!conflicted) {
      // Not a conflict (an untracked file in the way, a lock held by a
      // dashboard save): roll back whatever git started, change nothing else
      // and force nothing.
      if (aeonRebaseInProgress(gitDir)) await aeonGit("rebase", "--abort");
      return fail("The Aeon folder on this computer could not follow the fork. " + aeonMoveFailureDetail(moved.err));
    }
    // A real conflict between this computer's commits and the fork: roll the
    // replay back (HEAD returns to the tip and the autostash is put back),
    // keep those commits on a local branch, then follow the fork.
    const aborted = await aeonGit("rebase", "--abort");
    if (!aborted.ok) return fail("A conflicting replay onto the fork could not be rolled back: " + aeonDetail(aborted.err));
    const failure = await keep(await aeonRev("HEAD"));
    if (failure) return fail(failure);
    notes.push(aeonDetail(moved.err));
    moved = await replay("HEAD");
    if (moved.unrecorded) return fail(unrecorded);
    if (!moved.ok && foreignRebase()) return foreignRebase();
    if (!moved.ok) {
      if (aeonRebaseInProgress(gitDir)) await aeonGit("rebase", "--abort");
      return fail("The Aeon folder on this computer could not follow the fork. " + aeonMoveFailureDetail(moved.err));
    }
  }
  // Edits git could not put back after the move are in the stash list: leave
  // no conflict markers or half-staged files behind (the edits are safe there).
  const stashAfter = await aeonRev("refs/stash");
  if (stashAfter && stashAfter !== stashBefore) {
    const unmerged = (await aeonGit("diff", "--name-only", "--diff-filter=U")).out.split("\n").filter(Boolean);
    await aeonGit("reset", "--quiet");
    if (unmerged.length) await aeonGit("checkout", "--quiet", "HEAD", "--", ...unmerged);
    notes.push("edits on this computer to " + (unmerged.length ? unmerged.join(", ") : "files") + " that the fork also changed were kept in the git stash (git stash list)");
  }
  if (!onBranch) {
    // The replay ran on the detached checkout; attach it (no working-tree change).
    const attached = await aeonGit("checkout", "--quiet", "-B", branch);
    if (!attached.ok) return fail("The Aeon folder could not switch to " + branch + ": " + aeonDetail(attached.err));
  }
  const tracked = await aeonGit("branch", "--quiet", "--set-upstream-to=origin/" + branch, branch);
  if (!tracked.ok) return fail("The Aeon clone could not track the fork: " + aeonDetail(tracked.err));
  if (parked.length) console.error("hivra-chat: aeon edits kept on " + parked.join(", ") + " (" + notes.join("; ") + ")");
  return { parked, notes };
}

async function syncAeonForkOnce(reason, attempt) {
  if (!fs.existsSync(path.join(AEON_DIR, ".git"))) return null;
  const repo = await aeonConnectedRepo();
  if (!repo) return null;
  const previous = readAeonConnectStatus();
  const state = { status: "syncing", repo, branch: null, pushReady: false, workflows: {}, parkedBranches: [], attempt: attempt + 1 };
  // Branches kept aside by earlier syncs stay reported while they exist.
  for (const name of previous && Array.isArray(previous.parkedBranches) ? previous.parkedBranches : []) {
    if (typeof name === "string" && /^hivra\/unpushed-edits-[0-9TZ-]+$/.test(name) && !state.parkedBranches.includes(name)
      && (await aeonRev("refs/heads/" + name))) state.parkedBranches.push(name);
  }
  writeAeonConnectStatus(state);
  const finish = (status, detail) => {
    state.status = status;
    if (detail) state.detail = detail;
    if (AEON_RETRYABLE_STATUSES.has(status) && attempt < AEON_SYNC_RETRY_DELAYS_MS.length) {
      state.retryAt = new Date(Date.now() + AEON_SYNC_RETRY_DELAYS_MS[attempt]).toISOString();
    }
    if (status !== "ok") console.error("hivra-chat: aeon fork sync (" + reason + ") " + status + ": " + (detail || "") + (state.retryAt ? " (retrying at " + state.retryAt + ")" : ""));
    return state;
  };
  // The outcome is written only once the clone is settled, so whoever reads
  // it (the connect reply, /api/login/status, a test) sees the final state.
  const settle = (status, detail) => writeAeonConnectStatus(finish(status, detail));

  const gitDir = (await aeonGit("rev-parse", "--absolute-git-dir")).out;
  if (!gitDir) return settle("error", "The Aeon folder on this computer is not a git clone.");
  // Before anything else: roll back what an interrupted sync left, and make
  // sure the basePath config is on disk (and durably copied) before any move.
  // A git operation started anywhere else (the owner's terminal, a dashboard
  // save stopped part-way) is left exactly as it is: nothing is written into
  // it, and saves wait until it is finished or cancelled.
  const busyDetail = (operation) => "A " + operation.name + (operation.rebase ? " that Hivra's sync did not start" : "")
    + " is unfinished in the Aeon folder on this computer, and the sync left it exactly as it is. " + operation.how
    + " in the terminal; Aeon dashboard saves are not pushed to " + repo + " until then.";
  const recovered = await recoverAeonClone(gitDir);
  if (recovered.busy) return settle("operation_in_progress", busyDetail(recovered.busy));
  if (recovered.error) return settle("error", recovered.error);
  await ensureAeonNextConfig(gitDir);
  const steps = async () => {
    const account = await aeonGh("api", "user");
    let user = null;
    try { user = JSON.parse(account.out); } catch {}
    const login = user && typeof user.login === "string" ? user.login : "";
    const id = user && Number.isSafeInteger(user.id) ? user.id : 0;
    if (!account.ok || !/^[A-Za-z0-9-]{1,39}$/.test(login) || id <= 0) {
      const kind = account.ok ? "other" : aeonRemoteFailure(account.err);
      if (kind === "transient") return finish("unreachable", "Could not reach GitHub from this computer: " + aeonDetail(account.err));
      if (kind === "denied" || kind === "credentials") return finish("auth_failed", "GitHub sign-in on this computer is not working: " + aeonDetail(account.err));
      return finish("error", "The GitHub account on this computer could not be read: " + aeonDetail(account.err || account.out));
    }
    state.workflows = await enableAeonWorkflows(repo);
    // gh becomes git's HTTPS credential helper for github.com (~/.gitconfig).
    const helper = await aeonGh("auth", "setup-git", "--hostname", "github.com");
    if (!helper.ok) {
      return finish("credentials_failed", "Git on this computer could not be given the GitHub sign-in for " + repo + ": " + aeonDetail(helper.err));
    }
    // Commits are made as the connected account, like GitHub's own web editor.
    const named = await aeonGit("config", "user.name", login);
    const mailed = await aeonGit("config", "user.email", id + "+" + login + "@users.noreply.github.com");
    if (!named.ok || !mailed.ok) return finish("error", "The Aeon clone's commit identity could not be set: " + aeonDetail(named.err || mailed.err));

    // A failed read of the fork: unreachable (retried), no credentials, or refused.
    const readFailure = (result, what) => {
      const kind = aeonRemoteFailure(result.err);
      if (kind === "transient") return finish("unreachable", "Could not reach GitHub to " + what + " " + repo + ": " + aeonDetail(result.err));
      if (kind === "credentials") return finish("credentials_failed", "Git on this computer has no GitHub sign-in for " + repo + ": " + aeonDetail(result.err));
      return finish("fetch_failed", "Could not " + what + " " + repo + " from GitHub: " + aeonDetail(result.err));
    };
    const head = await aeonGit("ls-remote", "--symref", "origin", "HEAD");
    const symref = head.ok && head.out.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m);
    if (!head.ok) return readFailure(head, "read");
    if (!symref || !(await aeonGit("check-ref-format", "--branch", symref[1])).ok) {
      return finish("fetch_failed", "Could not read the default branch of " + repo + " from GitHub.");
    }
    const branch = symref[1];
    state.branch = branch;

    // Only the fork's default branch (or the one an earlier sync followed for
    // another fork, or the untouched provisioned checkout) is ever moved. A
    // branch or commit the owner checked out by hand is left exactly as it
    // is, with nothing committed onto it; saves are not pushed until they
    // switch back.
    const current = await aeonGit("symbolic-ref", "--quiet", "--short", "HEAD");
    const onBranch = current.ok ? current.out : null;
    const followed = (await aeonGit("config", "--get", "hivra.syncedFork")).out;
    const followedBranch = (await aeonGit("config", "--get", "hivra.syncedBranch")).out;
    const ours = onBranch ? onBranch === branch || (Boolean(followedBranch) && onBranch === followedBranch) : !followed;
    if (!ours) {
      return finish("on_other_branch", "The Aeon folder on this computer is on " + (onBranch ? "the branch " + onBranch : "a commit checked out by hand")
        + ", not " + branch + ". Aeon dashboard saves are not pushed to " + repo + " until " + branch + " is checked out again; nothing was changed.");
    }

    const fetchFork = () => aeonExec("git", ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/" + branch + ":refs/remotes/origin/" + branch], 600000);
    const fetched = await fetchFork();
    if (!fetched.ok) return readFailure(fetched, "fetch");

    // Commits from a previously connected fork are never replayed into a different one.
    const switchedRepo = Boolean(followed) && followed.toLowerCase() !== repo.toLowerCase();
    // Branches this sync kept aside are reported even if a later step fails.
    const parked = new Set();
    const notes = [];
    const recordCarry = (carry) => {
      for (const name of carry.parked || []) {
        parked.add(name);
        if (!state.parkedBranches.includes(name)) state.parkedBranches.push(name);
      }
      notes.push(...(carry.notes || []));
    };
    const carried = await carryAeonEdits({ branch, gitDir, onBranch, switchedRepo });
    recordCarry(carried);
    if (carried.busy) return finish("operation_in_progress", busyDetail(carried.busy));
    if (carried.error) return finish("error", carried.error);
    await aeonGit("config", "hivra.syncedFork", repo);
    await aeonGit("config", "hivra.syncedBranch", branch);

    // Push the way the dashboard does: a plain `git push` of the tracked
    // branch. With nothing to push, a dry run still proves the credentials can
    // write. A push GitHub did not refuse (most often: the fork moved since the
    // fetch, e.g. an Actions run committed) is retried once after a new fetch
    // and replay.
    const pushOnce = async () => {
      const ahead = await aeonGit("rev-list", "--count", "refs/remotes/origin/" + branch + "..refs/heads/" + branch);
      return Number(ahead.out) > 0
        ? await aeonExec("git", ["push", "--quiet"], 300000)
        : await aeonGit("push", "--quiet", "--dry-run");
    };
    let push = await pushOnce();
    if (!push.ok && !["denied", "credentials"].includes(aeonRemoteFailure(push.err))) {
      console.error("hivra-chat: aeon fork sync (" + reason + ") push failed, fetching and retrying once: " + aeonDetail(push.err));
      const refetched = await fetchFork();
      if (refetched.ok) {
        const again = await carryAeonEdits({ branch, gitDir, onBranch: branch, switchedRepo: false });
        recordCarry(again);
        if (again.busy) return finish("operation_in_progress", busyDetail(again.busy));
        if (again.error) return finish("error", again.error);
        push = await pushOnce();
      } else {
        push = { ok: false, err: refetched.err };
      }
    }
    state.pushReady = push.ok;
    if (!push.ok) {
      const kind = aeonRemoteFailure(push.err);
      if (kind === "credentials") return finish("credentials_failed", "Git on this computer has no GitHub sign-in to push to " + repo + ": " + aeonDetail(push.err));
      if (kind === "denied") return finish("push_denied", "GitHub refused this computer's push to " + repo + ": " + aeonDetail(push.err));
      if (kind === "transient") return finish("unreachable", "Could not reach GitHub to push to " + repo + ": " + aeonDetail(push.err));
      // What GitHub said (a repository rule, push protection, a protected
      // branch), not git's closing "failed to push some refs" line.
      const rejection = aeonPushRejection(push.err);
      if (rejection) return finish("push_failed", "GitHub rejected this computer's push to " + repo + ": " + rejection);
      return finish("push_failed", "This computer could not push to " + repo + ": " + aeonDetail(push.err));
    }
    const said = [];
    if (parked.size) said.push("Edits made on this computer could not be applied to " + repo + " and were kept on the local branch " + Array.from(parked).join(", ") + ".");
    const stashed = notes.filter((note) => /git stash/.test(note));
    if (stashed.length) said.push(stashed.map((note) => note.charAt(0).toUpperCase() + note.slice(1) + ".").join(" "));
    return finish("ok", said.join(" "));
  };
  let outcome;
  try {
    outcome = await steps();
  } finally {
    clearAeonSyncRebase(gitDir);
    await ensureAeonNextConfig(gitDir);
  }
  return writeAeonConnectStatus(outcome);
}

let aeonSyncChain = Promise.resolve();
let aeonSyncRetry = null;
let aeonSyncGeneration = 0;
// Serialized; a sync GitHub could not be reached for is retried with backoff
// (AEON_SYNC_RETRY_DELAYS_MS). A newer sync (a reconnect) replaces a pending retry.
function syncAeonFork(reason, attempt) {
  const tries = attempt || 0;
  const generation = ++aeonSyncGeneration;
  if (aeonSyncRetry) {
    clearTimeout(aeonSyncRetry);
    aeonSyncRetry = null;
  }
  const run = aeonSyncChain.then(() => syncAeonForkOnce(reason, tries)).catch((error) => {
    console.error("hivra-chat: aeon fork sync (" + reason + ") crashed: " + ((error && error.stack) || error));
    const previous = readAeonConnectStatus();
    return writeAeonConnectStatus(Object.assign({}, previous || {}, { status: "error", pushReady: false, retryAt: undefined, detail: "The computer could not finish syncing with GitHub." }));
  });
  aeonSyncChain = run.then(() => undefined, () => undefined);
  void run.then((state) => {
    if (generation !== aeonSyncGeneration || !state || !state.retryAt || tries >= AEON_SYNC_RETRY_DELAYS_MS.length) return;
    aeonSyncRetry = setTimeout(() => {
      aeonSyncRetry = null;
      void syncAeonFork(reason, tries + 1);
    }, AEON_SYNC_RETRY_DELAYS_MS[tries]);
  });
  return run;
}

function managementCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Hermes-Session-Token");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
}
// Opt-in only from the installed computer service. Historical/managed guests
// retain their existing routes until the immutable installer supplies this
// protocol and its complete module/configuration closure.
const WORKSPACE_ROUTER = COMPUTER_PROFILE && process.env.HIVRA_WORKSPACE_PROTOCOL === "hivra-workspace-v1"
  ? require("./workspace-router.cjs").createWorkspaceRouter({
    computerId: process.env.HIVRA_REMOTE_DESKTOP_COMPUTER_ID,
    publicOrigin: process.env.HIVRA_REMOTE_DESKTOP_PUBLIC_ORIGIN,
    controlOrigin: process.env.HIVRA_REMOTE_DESKTOP_CONTROL_ORIGIN,
    files: { list: handleFilesList, read: handleFileRead, write: handleFileWrite },
    boxTerminal: () => terminalUpstream(7682),
  }) : null;
const server = http.createServer((req, res) => {
  if (WORKSPACE_ROUTER && req.url.startsWith("/workspace/")) return void WORKSPACE_ROUTER.handleHttp(req, res);
  const u = req.url.split("?")[0];
  let q; try { q = new URL(req.url, "http://x").searchParams; } catch { q = new URLSearchParams(); }
  if (DEEPSEEK_BROKER) {
    const kind = DEEPSEEK_POLICY.routeKind(req.method, u);
    if (kind === "native") {
      // Native OPTIONS is authenticated by the broker too. Only exact Hivra
      // preflights belong to the management CORS response below.
      const preflight = req.method === "OPTIONS" && DEEPSEEK_POLICY.routeKind(req.headers["access-control-request-method"], u);
      if (preflight !== "computer" && preflight !== "unsupported" && preflight !== "public") return DEEPSEEK_BROKER.handleHttp(req, res);
    } else if (kind === "computer" || kind === "unsupported") {
      managementCors(res);
      if (!bearerAuthed(req)) return jsonRes(res, 401, { error: "Hivra management bearer required" });
      if (kind === "unsupported") return jsonRes(res, 409, { error: "Use the DeepSeek native interface for this operation", surface: "/" });
    } else if (kind === "bootstrap") {
      if (!DEEPSEEK_POLICY.matchesHost(req, DEEPSEEK_CONFIG.publicOrigin)) return denyHtml(res);
    } else if (kind === "surface" && !DEEPSEEK_POLICY.surfaceOriginAllowed(req, DEEPSEEK_CONFIG.publicOrigin)) {
      return denyHtml(res);
    }
  }
  // CORS: the Hivra dashboard streams browser->box directly (cross-origin).
  managementCors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  // An attached instance serves exactly the chat routes the computer's
  // gateway forwards to it, and nothing else (design 5.4).
  if (ATTACHED && !attachedRouteAllowed(req.method, u)) return jsonRes(res, 404, { error: "not available for an attached agent" });
  if (COMPUTER_PROFILE) {
    // Files an attached agent writes in ~/Hivra are stored as the owner, so Git
    // would trust a repository it planted and run that repository's commands
    // (core.fsmonitor on a plain status, hooks, filters). No computer screen
    // uses Git: answer before any process starts, whatever the credential (5.3.2).
    if (u === "/api/git" || u.startsWith("/api/git/")) return jsonRes(res, 404, { error: "git_unavailable_on_computer" });
    if (u === "/agents" || u.startsWith("/agents/")) return handleAttachedAgentProxy(req, res, u);
  }
  if (req.method === "GET" && u === "/healthz") {
    const ready = !DEEPSEEK_BROKER || DEEPSEEK_BROKER.ready();
    res.writeHead(ready ? 200 : 503); return res.end(ready ? "ok" : "native runtime not ready");
  }
  if (req.method === "POST" && u === "/auth/bootstrap") return handleAuthBootstrap(req, res);
  if (AGENT_KIND === "hermes" && req.method === "GET" && u === "/api/hermes-desktop-connection") {
    res.setHeader("Cache-Control", "no-store");
    if (!bearerAuthed(req)) return jsonRes(res, 401, { error: "unauthorized" });
    const dashboardToken = hermesDashboardToken();
    if (!dashboardToken) return jsonRes(res, 404, { error: "Hermes Desktop is unavailable" });
    return hermesDesktopReady(dashboardToken, healthy => healthy
      ? jsonRes(res, 200, { path: HERMES_DESKTOP_MOUNT, token: hermesDesktopToken(dashboardToken) })
      : jsonRes(res, 503, { error: "Hermes Desktop backend unavailable" }));
  }
  if (hermesDesktopMounted(u)) return hermesDesktopProxy(req, res, u, q);
  // Connect links: minted/revoked with the bearer only (the dashboard's
  // "Connect app" action); redeemed without one — the pair in the URL or the
  // sign-in form is the credential until its expiry.
  if (req.method === "POST" && u === "/connect/grant") return bearerAuthed(req) ? handleConnectGrantCreate(req, res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "DELETE" && u === "/connect/grant") return bearerAuthed(req) ? handleConnectGrantRevoke(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u.startsWith("/connect/")) return handleConnectRedeem(req, res, u.slice("/connect/".length));
  // POST /login is Agent Zero's own sign-in form. A catalog app's login form
  // posts to the same path, so for catalog-app the request belongs to the app;
  // connect links still redeem through GET /connect/<pair> above. The paths a
  // catalog app never sees stay reserved: /healthz, /auth/bootstrap,
  // /connect/grant (mint/revoke), GET /connect/<pair>, the whole /api/*
  // management surface and the /app entry's own two URLs — everything else,
  // including every path deeper than /app/, proxies through.
  if (req.method === "GET" && u === "/login"
    && !(AGENT_KIND === "catalog-app" && CATALOG_APP && CATALOG_APP.hostPort && !ATTACHED)) return handleLoginPage(req, res, q);
  // Direct sign-in password: set/cleared/read with the management bearer only
  // (the dashboard's "Direct sign-in" action); never echoed.
  if (u === "/api/signin-password") {
    if (req.method === "GET") return bearerAuthed(req) ? handleSigninPasswordStatus(res) : jsonRes(res, 401, { error: "unauthorized" });
    if (req.method === "POST") return bearerAuthed(req) ? handleSigninPasswordSet(req, res) : jsonRes(res, 401, { error: "unauthorized" });
    if (req.method === "DELETE") return bearerAuthed(req) ? handleSigninPasswordClear(res) : jsonRes(res, 401, { error: "unauthorized" });
  }
  if (req.method === "POST" && u === "/login"
    && !(AGENT_KIND === "catalog-app" && CATALOG_APP && CATALOG_APP.hostPort && !ATTACHED)) return handleConnectLogin(req, res);
  if (AGENT_KIND === "openbot" && !ATTACHED) {
    if (req.method === "POST" && u === OPENBOT_SETUP) return openbotSaveKey(req, res);
    if (u === OPENBOT_ENTRY || u.startsWith(OPENBOT_ENTRY + "/")) return openbotEntry(req, res, u);
    if (!openbotGatewayPath(u)) return openbotProxy(req, res);
  }
  if (AGENT_KIND === "nuphos" && !ATTACHED) {
    if (u === NUPHOS_ENTRY || u.startsWith(NUPHOS_ENTRY + "/")) return nuphosEntry(req, res);
    if (!nuphosGatewayPath(u)) return nuphosProxy(req, res);
  }
  if (AGENT_KIND === "catalog-app" && CATALOG_APP && CATALOG_APP.hostPort && !ATTACHED) {
    if (catalogAppEntryPath(u)) return catalogAppEntry(req, res);
    if (!catalogAppGatewayPath(u)) return catalogAppProxy(req, res);
  }
  // Aeon dashboard client code issues root-absolute requests (fetch("/api/strategy"),
  // <img src="/...">): Next's basePath only rewrites URLs the router/asset pipeline
  // controls, so these land on the box root — this chat server — and die as 404s.
  // Symptom: embedded dashboard stuck on "Loading…", dead Run buttons, broken images,
  // while the same endpoints work on :5555 under /aeon. Re-home them: any non-/aeon
  // request whose Referer is the /aeon app gets the basePath restored and proxied to
  // the dashboard. Requests from the Hivra parent (different origin in the Referer)
  // still reach this server's own /api/* — only in-app traffic is re-homed.
  if (AGENT_KIND === "aeon" && isCanonicalPath(u) && !mountedAt(u, "/aeon") && !isRehomeReservedPath(u)) {
    const refPath = sameBoxRefererPath(req);
    if (mountedAt(refPath, "/aeon")) {
      req.url = "/aeon" + req.url;
      return gateProxy(req, res, AEON_PORT);
    }
  }
  // OpenClaw's Control UI serves at root (no basePath option), so its root-absolute
  // assets/RPC (e.g. /assets/*, /api/*) land here instead of under /openclaw. Re-home
  // any in-app request (Referer is the /openclaw surface) back under /openclaw, where
  // the mount below strips the prefix before forwarding to the gateway.
  if (AGENT_KIND === "openclaw" && isCanonicalPath(u) && !mountedAt(u, "/openclaw") && !isRehomeReservedPath(u)) {
    const refPath = sameBoxRefererPath(req);
    if (mountedAt(refPath, "/openclaw")) {
      req.url = "/openclaw" + req.url;
      return gateProxy(req, res, OPENCLAW_PORT, openclawStrip());
    }
  }
  // Agent Zero's web UI serves at root (no basePath), so its root-absolute assets/
  // RPC (e.g. /assets/*, /api/*) land here instead of under /agent-zero. Re-home any
  // in-app request (Referer is the /agent-zero surface) back under /agent-zero, where
  // the mount below strips the prefix before forwarding to the container.
  if (AGENT_KIND === "agent-zero" && !u.startsWith("/agent-zero")) {
    if (a0VirtualDesktopSession(u) && (req.method === "GET" || req.method === "HEAD")) {
      req.url = "/agent-zero" + req.url;
      return a0Proxy(req, res);
    }
    if (a0VirtualDesktopControl(u, req.method)) {
      if (u === "/desktop/resize" && req.method === "GET" && !bearerAuthed(req) && !sameBoxFetchSiteOrReferer(req)) {
        return denyHtml(res);
      }
      req.url = "/agent-zero" + req.url;
      return a0Proxy(req, res);
    }
    // The native Socket.IO client uses its default root transport path for
    // both polling and WebSocket upgrades. The CLI's polling probe omits the
    // trailing slash. Keep both forms behind the native owner/Origin gate.
    if (a0SocketIoPath(u) && (req.method === "GET" || req.method === "POST")) {
      req.url = "/agent-zero" + a0SocketIoUrl(req.url);
      return a0Proxy(req, res);
    }
    const refPath = sameBoxRefererPath(req);
    // Agent Zero's component loader creates blob modules. Their static imports
    // intentionally arrive without Referer; only these explicit static asset
    // namespaces and their exact shared /index.js entry may use that route,
    // never arbitrary root files, management APIs or writes. Plugin web UIs
    // (e.g. tailscale_manager) import their modules from the persisted
    // /usr/plugins/<plugin>/webui/ tree the same way.
    const nativeStatic = (req.method === "GET" || req.method === "HEAD")
      && isCanonicalPath(u)
      && (u === "/index.js" || /^\/(components|plugins|vendor|js|usr\/plugins|extensions\/webui|usr\/extensions\/webui)\//.test(u));
    if (nativeStatic) {
      // Native component/blob loaders resolve imports against location.origin.
      // Keep their URL identity at root, matching the two HTML entry scripts.
      // Redirecting aliases produces separate ModuleMap entries and executes
      // the same module twice even when the final response URL is identical.
      req.url = "/agent-zero" + req.url;
      return a0Proxy(req, res);
    }
    if (isCanonicalPath(u) && !isRehomeReservedPath(u) && mountedAt(refPath, "/agent-zero")) {
      if (!authed(req)) return denyHtml(req, res);
      // Other document-origin requests retain the existing mounted route;
      // only the explicit static namespaces above use canonical root URLs.
      if (req.method === "GET" || req.method === "HEAD") {
        res.writeHead(307, { Location: "/agent-zero" + req.url, "Cache-Control": "no-store" });
        return res.end();
      }
      req.url = "/agent-zero" + req.url;
      return a0Proxy(req, res);
    }
    if (a0ConnectorRootPath(req, u)) {
      if (!(req.method === "POST" && u === A0_CONNECTOR_PROBE) && !a0ConnectorRootAuthed(req)) return jsonRes(res, 401, { error: "unauthorized" });
      A0_CONNECTOR_REQS.add(req);
      req.url = "/agent-zero" + req.url;
      return a0Proxy(req, res);
    }
  }
  if (req.method === "GET" && u === "/api/meta") {
    // no-store: bootId (the sign-in epoch) and nativeReady describe the live
    // gateway, never a copy cached from before a restart.
    res.setHeader("Cache-Control", "no-store");
    const sendMeta = () => {
      if (res.destroyed || res.writableEnded) return;
      return jsonRes(res, 200, { agentKind: AGENT_KIND, model: readAgentModel() || null, surfaceAuth: "post-cookie-v1", bootId: authStoreEpoch, ...(AGENT_KIND === "hermes" && !ATTACHED ? { hermesSurfaceEpoch } : {}), ...(!ATTACHED && bearerAuthed(req) ? { terminals: terminalTransports() } : {}), ...(COMPUTER_PROFILE ? { resourceKind: "computer", chatAvailable: false, loginAvailable: false, workspace: "Hivra", attachedAgents: ATTACHED_AGENTS_PROTOCOL, gitRoutes: false, ...(claudeAppAvailable() ? { claudeApp: CLAUDE_APP_PROTOCOL } : {}) } : {}), ...(ATTACHED ? { attachment: { installationId: ATTACHED_INSTALLATION_ID } } : {}), ...(DEEPSEEK_BROKER ? { nativeSurface: "/", nativeReady: DEEPSEEK_BROKER.ready() } : {}), ...(AGENT_KIND === "codex" ? { llmApplication: LLM_APPLICATION_PROTOCOL } : {}), ...((levels) => levels ? { chatEffort: levels } : {})(chatEffortAdvertised()), ...(authed(req) ? ((cli) => cli ? { agentCli: cli } : {})(agentCliReport()) : {}), ...(authed(req) ? ((app) => app ? { agentApp: app } : {})(agentAppReport()) : {}) });
    };
    const interactiveHermesMeta = AGENT_KIND === "hermes" && !ATTACHED
      && String(req.headers["x-hivra-background"] || "").trim() !== "1";
    if (interactiveHermesMeta) {
      const now = Date.now();
      const stale = now < hermesWebappCheckedAt || now - hermesWebappCheckedAt > HERMES_WEBAPP_RECHECK_MS;
      const activeProbe = hermesWebappActiveProbe;
      const needsRecoveryProbe = !hermesWebappServing || hermesWebappDownSince > 0 || Boolean(activeProbe);
      const eagerCooldownOk = !hermesWebappLastFailedProbeAt || now < hermesWebappLastFailedProbeAt || now - hermesWebappLastFailedProbeAt >= HERMES_WEBAPP_EAGER_COOLDOWN_MS;
      const updating = (needsRecoveryProbe || stale) ? agentAppUpdating() : false;
      const eagerRecovery = needsRecoveryProbe && !activeProbe && !stale && eagerCooldownOk
        && !updating && !hermesDashboardFallbackServed
        && (hermesWebappEverServed || hermesWebappConfigured());
      if (needsRecoveryProbe && (Boolean(activeProbe) || (stale && !updating) || eagerRecovery) && (!activeProbe || activeProbe.waiters.length < 64)) {
        let replied = false;
        const replyOnce = () => {
          if (replied) return;
          replied = true;
          clearTimeout(metaTimer);
          sendMeta();
        };
        const metaTimer = setTimeout(replyOnce, 1500);
        if (metaTimer && typeof metaTimer.unref === "function") metaTimer.unref();
        res.once("close", () => {
          clearTimeout(metaTimer);
          if (hermesWebappActiveProbe) {
            const idx = hermesWebappActiveProbe.waiters.indexOf(replyOnce);
            if (idx >= 0) hermesWebappActiveProbe.waiters.splice(idx, 1);
          }
        });
        checkHermesWebapp(replyOnce);
        return;
      }
      if (stale && !updating) checkHermesWebapp();
    }
    return sendMeta();
  }
  if (req.method === "GET" && u === "/api/surface-watchdog") {
    // Bearer only: the dashboard sweep reads this server to server. 404 is the
    // honest answer on a box whose watchdog is not installed yet.
    if (!bearerAuthed(req)) return jsonRes(res, 401, { error: "unauthorized" });
    res.setHeader("Cache-Control", "no-store");
    const watchdog = surfaceWatchdogReport();
    return watchdog ? jsonRes(res, 200, watchdog) : jsonRes(res, 404, { error: "not_installed" });
  }
  // Per-box model override (Manage tab) — token-gated like everything stateful.
  if (req.method === "GET" && u === "/api/model") return authed(req) ? (AGENT_KIND === "hermes" ? handleHermesModelGet(res) : handleModelGet(res)) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/model") return authed(req) ? readBody(req, (b) => AGENT_KIND === "hermes" ? handleHermesModelSet(res, b) : handleModelSet(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/restore-points") return authed(req) ? handleHermesRestorePointsGet(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/restore-points") return authed(req) ? readBody(req, (b) => handleHermesRestorePointsSet(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  // Alternative LLM provider (Manage tab) — token-gated; GET never echoes the key.
  if (u === "/api/llm" || u === "/api/llm/application") res.setHeader("Cache-Control", "no-store");
  if (u === "/api/llm/application") return handleLlmApplication(req, res);
  if (req.method === "GET" && u === "/api/llm") return authed(req) ? handleLlmGet(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/llm") return authed(req) ? readBody(req, (b) => handleLlmSet(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  // Permission presets (Manage tab).
  if (req.method === "GET" && u === "/api/restrict") return authed(req) ? handleRestrictGet(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/restrict") return authed(req) ? readBody(req, (b) => handleRestrictSet(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  // Git explorer (Git tab).
  if (req.method === "GET" && u === "/api/git/status") return authed(req) ? handleGitStatus(res, q) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/git/diff") return authed(req) ? handleGitDiff(res, q) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/git/commit") return authed(req) ? readBody(req, (b) => handleGitCommit(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/git/checkout") return authed(req) ? readBody(req, (b) => handleGitCheckout(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  // Uploads (chat attachments).
  if (req.method === "POST" && u === "/api/upload") return authed(req) ? handleUpload(req, res) : jsonRes(res, 401, { error: "unauthorized" });
  // Moving an existing agent here: mint a one-time transfer token (the prompt
  // the owner's local agent follows), accept the state bundle, and report the
  // restore's progress. /api/import also honors single-use hit_ tokens.
  if (req.method === "POST" && u === "/api/import/token") return authed(req) ? handleImportTokenMint(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/import/status") return authed(req) ? handleImportStatus(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/import") return (authed(req) || importTokenOk(req)) ? handleImportUpload(req, res) : jsonRes(res, 401, { error: "unauthorized" });
  // MCP server management (Manage tab).
  if (req.method === "GET" && u === "/api/mcp") return authed(req) ? handleMcpList(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/mcp") return authed(req) ? readBody(req, (b) => handleMcpAdd(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "DELETE" && u.startsWith("/api/mcp/")) {
    if (!authed(req)) return jsonRes(res, 401, { error: "unauthorized" });
    const name = safeDecodeURIComponent(u.slice("/api/mcp/".length));
    return name === null ? jsonRes(res, 400, { error: "invalid path encoding" }) : handleMcpRemove(res, name);
  }
  if (req.method === "GET" && (u === "/" || u === "/index.html")) {
    if (COMPUTER_PROFILE) return jsonRes(res, 404, { error: "agent chat is unavailable for this computer" });
    const home = nativeBoxHome();
    if (home !== "/") {
      res.writeHead(303, { Location: home, "Cache-Control": "no-store" });
      return res.end();
    }
    return serveFile(res, "index.html", "text/html; charset=utf-8");
  }
  if (req.method === "GET" && u === "/app.js") return serveFile(res, "app.js", "application/javascript; charset=utf-8");
  // Code execution + account login are token-gated (was: open to anyone with the URL).
  if (req.method === "POST" && u === "/api/chat") return authed(req)
    ? COMPUTER_PROFILE ? jsonRes(res, 409, { error: "agent chat is unavailable for this computer" }) : handleChat(req, res)
    : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/terminal/sessions") return authed(req) ? handleTerminalSessions(req, res, q) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/terminal/sessions/close") return authed(req) ? readBody(req, (b) => handleTerminalSessionClose(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/chat/runs" || u.startsWith("/api/chat/runs/")) {
    if (!authed(req)) return jsonRes(res, 401, { error: "unauthorized" });
    if (!CHAT_RUNS) return jsonRes(res, 409, { error: "agent chat is unavailable for this computer" });
    try { return handleChatRuns(req, res, u, q); }
    catch (error) {
      console.error("hivra-chat: chat run request failed: " + ((error && error.stack) || error));
      if (!res.headersSent) return jsonRes(res, 500, { error: "The agent run could not be read." });
      return res.end();
    }
  }
  if (req.method === "GET" && u === "/api/login/status") return authed(req) ? handleLoginStatus(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/login/start") return authed(req) ? (COMPUTER_PROFILE ? jsonRes(res, 409, { error: "agent login is unavailable for this computer" }) : (AGENT_KIND === "generic" || AGENT_KIND === "openclaw" || AGENT_KIND === "agent-zero" || AGENT_KIND === "hermes" || AGENT_KIND === "openbot" || AGENT_KIND === "nuphos" || AGENT_KIND === "catalog-app") ? jsonRes(res, 400, { error: "login not required for this agent" }) : AGENT_KIND === "aeon" ? jsonRes(res, 400, { error: "GitHub connect has no start step" }) : AGENT_KIND === "codex" ? handleLoginStartCodex(res) : handleLoginStart(res)) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/login/complete") return authed(req) ? (COMPUTER_PROFILE ? jsonRes(res, 409, { error: "agent login is unavailable for this computer" }) : (AGENT_KIND === "generic" || AGENT_KIND === "openclaw" || AGENT_KIND === "agent-zero" || AGENT_KIND === "hermes" || AGENT_KIND === "openbot" || AGENT_KIND === "nuphos" || AGENT_KIND === "catalog-app") ? jsonRes(res, 200, { ok: true }) : AGENT_KIND === "aeon" ? readBody(req, (b) => handleLoginCompleteAeon(res, b)) : AGENT_KIND === "codex" ? handleLoginCompleteCodex(res) : readBody(req, (b) => handleLoginComplete(res, b))) : jsonRes(res, 401, { error: "unauthorized" });
  // Introspection endpoints (token-gated): chat history, file browser, skills.
  if (req.method === "GET" && (u === "/api/sessions" || u.startsWith("/api/sessions/"))) {
    if (!authed(req)) return jsonRes(res, 401, { error: "unauthorized" });
    if (COMPUTER_PROFILE) return jsonRes(res, 409, { error: "agent sessions are unavailable for this computer" });
    if (u === "/api/sessions") return handleSessionsList(res);
    const id = safeDecodeURIComponent(u.slice("/api/sessions/".length));
    return id === null ? jsonRes(res, 400, { error: "invalid path encoding" }) : handleSessionRead(res, id);
  }
  if (req.method === "GET" && u === "/api/files") return authed(req) ? handleFilesList(res, q) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/file") return authed(req) ? handleFileRead(res, q) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/file") return authed(req) ? handleFileWrite(req, res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/skills") return authed(req) ? handleSkillsList(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "DELETE" && u.startsWith("/api/skills/")) {
    if (!authed(req)) return jsonRes(res, 401, { error: "unauthorized" });
    const name = safeDecodeURIComponent(u.slice("/api/skills/".length));
    return name === null ? jsonRes(res, 400, { error: "invalid path encoding" }) : handleSkillDelete(res, name);
  }
  if (req.method === "GET" && u === "/api/telegram/status") return authed(req) ? handleTelegramStatus(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/telegram/connect") return authed(req) ? readBody(req, (b) => { void handleTelegramConnect(res, b); }) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/telegram/disconnect") return authed(req) ? handleTelegramDisconnect(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/cookies/import") return authed(req) ? readBodyLarge(req, (b) => handleCookieImport(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && u === "/api/browser/status") return authed(req) ? handleBrowserStatus(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (req.method === "POST" && u === "/api/browser/toggle") return authed(req) ? readBody(req, (b) => handleBrowserToggle(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  // Optional Claude app on Ubuntu Desktop computers.
  if (u === "/api/claude-app/status" && req.method === "GET") return authed(req) ? handleClaudeAppStatus(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/claude-app/install" && req.method === "POST") return authed(req) ? handleClaudeAppInstall(res) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/claude-app/mode" && req.method === "POST") return authed(req) ? readBody(req, (b) => handleClaudeAppMode(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/claude-app/remove" && req.method === "POST") return authed(req) ? readBody(req, (b) => handleClaudeAppRemove(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/claude-app/clipboard" && req.method === "POST") return authed(req) ? readBody(req, (b) => handleClipboardSwitch(res, b)) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/claude-app/clipboard/paste" && req.method === "POST") return authed(req) ? handleClipboardPaste(req, res) : jsonRes(res, 401, { error: "unauthorized" });
  if (u === "/api/claude-app/clipboard/copy" && req.method === "POST") return authed(req) ? handleClipboardCopy(res) : jsonRes(res, 401, { error: "unauthorized" });
  // Proxied surfaces — token-gated (was: open to anyone with the URL = a free shell).
  // The dedicated remote-desktop broker performs its own one-time PKCE exchange,
  // continuous session introspection and input lifecycle fencing. Preserve the
  // public Host so that broker can bind the request to this exact computer.
  if (REMOTE_DESKTOP_BROKER_PORT && mountedAt(u, "/desktop")) {
    return proxyHttp(req, res, REMOTE_DESKTOP_BROKER_PORT, null, true);
  }
  if (mountedAt(u, "/terminal")) return terminalGate(req, res, 7681);
  if (mountedAt(u, "/box-terminal")) return terminalGate(req, res, 7682);
  // Live browser view: noVNC/websockify serves at root, so mount it under /vnc.
  if (mountedAt(u, "/vnc")) return gateProxy(req, res, 6080, "/vnc");
  // Aeon dashboard (Next.js). NO strip: Aeon is configured with basePath=/aeon
  // (set by the provisioner), so its own asset paths (/aeon/_next/...) route back
  // through this same gate. The dashboard has no auth of its own, so the gate is
  // the access boundary — same as the terminals.
  if (AEON_MOUNT_ENABLED && isCanonicalPath(u) && mountedAt(u, "/aeon")) return gateProxy(req, res, AEON_PORT);
  // OpenClaw gateway Control UI. With basePath=/openclaw in openclaw.json the path
  // goes through unchanged; an older computer serves at root, so the mount prefix is
  // peeled and root-absolute sub-resources are caught by the re-home block above.
  // Same gate-as-access-boundary model as Aeon.
  if (OPENCLAW_MOUNT_ENABLED && isCanonicalPath(u) && mountedAt(u, "/openclaw")) return gateProxy(req, res, OPENCLAW_PORT, openclawStrip());
  if (AGENT_ZERO_MOUNT_ENABLED && isCanonicalPath(u) && mountedAt(u, "/agent-zero")) return a0Proxy(req, res);
  // Hermes's own web UI (the official one, unmodified), prefix stripped.
  if (AGENT_KIND === "hermes" && req.method === "GET" && u === HERMES_SIGN_IN) return hermesSignIn(req, res);
  if (hermesMounted(u)) return hermesProxy(req, res, u);
  res.writeHead(404); res.end("not found");
});

server.on("upgrade", (req, socket, head) => {
  // No websocket reaches an attached instance, directly or through /agents/.
  if (ATTACHED || req.url === "/agents" || req.url.startsWith("/agents/")) { socket.destroy(); return; }
  if (WORKSPACE_ROUTER && req.url.startsWith("/workspace/")) return void WORKSPACE_ROUTER.handleUpgrade(req, socket, head);
  if (DEEPSEEK_BROKER) {
    const pathname = req.url.split("?")[0];
    if (DEEPSEEK_POLICY.routeKind(req.method, pathname) !== "surface") return DEEPSEEK_BROKER.handleUpgrade(req, socket, head);
    if (!DEEPSEEK_POLICY.surfaceOriginAllowed(req, DEEPSEEK_CONFIG.publicOrigin)) { socket.destroy(); return; }
  }
  const u = req.url.split("?")[0];
  // Nuphos's servers connect to the runtime's /acp with a team key the runtime
  // checks itself (it refuses every upgrade before the owner sets it up). It is
  // the one WebSocket that passes without the Hivra gate, and it never counts
  // as use of the app through Hivra.
  const nuphosAcp = AGENT_KIND === "nuphos" && u === NUPHOS_ACP;
  const a0VirtualDesktopUpgrade = a0VirtualDesktopSession(u);
  const a0SocketIoUpgrade = a0SocketIoPath(u);
  const remoteDesktopUpgrade = Boolean(REMOTE_DESKTOP_BROKER_PORT) && !a0VirtualDesktopUpgrade && mountedAt(u, "/desktop");
  const hermesDesktopUpgrade = hermesDesktopMounted(u);
  let hermesDesktopUpstreamUrl = null;
  if (hermesDesktopUpgrade && ["/api/ws", "/api/pty"].some(p => u === HERMES_DESKTOP_MOUNT + p)) {
    const query = new URLSearchParams(req.url.split("?").slice(1).join("?"));
    const dashboardToken = hermesDashboardToken();
    const token = hermesDesktopToken(dashboardToken);
    if (token && safeEq(query.get("token") || "", token)) {
      query.set("token", dashboardToken);
      hermesDesktopUpstreamUrl = u.slice(HERMES_DESKTOP_MOUNT.length) + "?" + query;
    }
  }
  // The ttyd/noVNC websockets carry the actual terminal/VNC I/O — gate them too.
  // The browser sends the hivra_auth cookie (set on the iframe's first load) on
  // the upgrade handshake automatically.
  // /desktop has a separate short-lived session cookie and must never accept
  // the management bearer/cookie as equivalent authority.
  if (!remoteDesktopUpgrade && !nuphosAcp && !(hermesDesktopUpgrade ? hermesDesktopUpstreamUrl : authed(req))) { try { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); } catch (e) {} socket.destroy(); return; }
  let port = null, strip = null;
  if (remoteDesktopUpgrade) port = REMOTE_DESKTOP_BROKER_PORT;
  else if (mountedAt(u, "/terminal")) port = 7681;
  else if (mountedAt(u, "/box-terminal")) port = 7682;
  else if (mountedAt(u, "/vnc")) { port = 6080; strip = "/vnc"; }
  else if (AEON_MOUNT_ENABLED && isCanonicalPath(u) && mountedAt(u, "/aeon")) port = AEON_PORT; // Next.js HMR ws (dev); no strip (basePath=/aeon)
  else if (OPENCLAW_MOUNT_ENABLED && isCanonicalPath(u) && mountedAt(u, "/openclaw")) { port = OPENCLAW_PORT; strip = openclawStrip(); } // gateway WS control/RPC (at its basePath, or at root on an older computer)
  else if (AGENT_KIND === "openclaw" && openclawStrip() === "/openclaw" && (u === "/" || u === "/ws")) port = OPENCLAW_PORT; // root-served OpenClaw WS
  else if (AGENT_ZERO_MOUNT_ENABLED && isCanonicalPath(u) && mountedAt(u, "/agent-zero")) { port = AGENT_ZERO_PORT; strip = "/agent-zero"; } // Agent Zero WS (served at root)
  else if (a0VirtualDesktopUpgrade || a0SocketIoUpgrade) port = AGENT_ZERO_PORT;
  else if (hermesDesktopUpgrade) { port = HERMES_PORT; strip = HERMES_DESKTOP_MOUNT; }
  else if (hermesMounted(u)) { port = hermesPort(req, u); strip = HERMES_MOUNT; } // Hermes's WebSockets (served at root)
  else if (AGENT_KIND === "openbot" && !openbotGatewayPath(u)) port = OPENBOT_PORT; // OpenBot's WebSockets (served at the root)
  else if (AGENT_KIND === "nuphos" && !nuphosGatewayPath(u)) port = NUPHOS_PORT; // the runtime's /acp and console sockets
  else if (AGENT_KIND === "catalog-app" && CATALOG_APP && CATALOG_APP.hostPort && !catalogAppGatewayPath(u)) port = CATALOG_APP.hostPort; // universal catalog app WebSockets
  if (!port) { socket.destroy(); return; }
  // The app's WebSockets count as use for as long as they stay open.
  if (isAgentAppPort(port) && !nuphosAcp) {
    agentAppLastUsedAt = Date.now();
    if (agentAppUpdating()) {
      const status = "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 15\r\n";
      if (hermesMounted(u)) {
        const message = hermesUnavailable(req, "update_lock", port);
        socket.end(status + "Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nX-Hivra-Hermes-Unavailable: update_lock\r\n\r\n" + message);
      } else {
        try { socket.write(status + "\r\n"); } catch (e) {}
        socket.destroy();
      }
      return;
    }
    agentAppOpenConnections += 1;
    let counted = true;
    const closed = () => {
      if (!counted) return;
      counted = false;
      agentAppOpenConnections = Math.max(0, agentAppOpenConnections - 1);
      agentAppLastUsedAt = Date.now();
    };
    socket.once("end", closed);
    socket.once("close", closed);
  }
  let fwdUrl = a0SocketIoUpgrade ? a0SocketIoUrl(req.url) : req.url;
  if (strip) {
    fwdUrl = req.url.slice(strip.length);
    if (!fwdUrl.startsWith("/")) fwdUrl = "/" + fwdUrl;
    while (fwdUrl.startsWith("//")) fwdUrl = fwdUrl.slice(1);
  }
  if (hermesDesktopUpstreamUrl) fwdUrl = hermesDesktopUpstreamUrl;
  // Agent Zero's WS also rides its form-login session (the browser never holds one —
  // we inject our managed cookie), so its live chat/canvas connect behind our gate.
  const a0Ws = port === AGENT_ZERO_PORT;
  // Hermes accepts a WebSocket only from its own loopback Host and Origin (or
  // none) and reads its path prefix from X-Forwarded-Prefix.
  const hermesWs = hermesMounted(u) || hermesDesktopUpgrade;
  const hermesSet = hermesWs ? hermesHeaders(req, port, strip, hermesDesktopUpgrade) : null;
  // OpenBot's live sockets present its own loopback Host and (from this origin) Origin.
  const openbotWs = AGENT_KIND === "openbot" && port === OPENBOT_PORT;
  const openbotSet = openbotWs ? openbotHeaders(req) : null;
  const nuphosWs = AGENT_KIND === "nuphos" && port === NUPHOS_PORT;
  const nuphosSet = nuphosWs ? nuphosHeaders(req) : null;
  const catalogAppWs = AGENT_KIND === "catalog-app" && CATALOG_APP && CATALOG_APP.hostPort && port === CATALOG_APP.hostPort;
  const catalogAppSet = catalogAppWs ? catalogAppHeaders(req) : null;
  const openclawWs = openclawPort(port);
  // Terminals from the socket release listen on an owner-only unix socket; older
  // ones on the loopback port. Keep the positional connect for a port.
  const terminalUp = (port === 7681 || port === 7682) ? terminalUpstream(port) : null;
  if (terminalUp && terminalUp.unavailable) {
    try { socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\n\r\n"); } catch (e) {}
    socket.destroy();
    return;
  }
  const terminalSocket = terminalUp && terminalUp.socketPath ? terminalUp.socketPath : null;
  const connectUpstream = () => {
    if (socket.destroyed || socket.readableEnded) return;
    let proxyConnected = false;
    let clientClosed = false;
    const proxy = terminalSocket
      ? net.connect({ path: terminalSocket }, () => { proxyConnected = true; onProxyConnect(proxy); })
      : net.connect(port, "127.0.0.1", () => { proxyConnected = true; onProxyConnect(proxy); });
    proxy.on("error", (error) => {
      if (!proxyConnected && !clientClosed && !socket.destroyed && !agentAppUpdating()
        && hermesMounted(u) && port === HERMES_WEBAPP_PORT && error && error.code === "ECONNREFUSED") {
        recordHermesWebappDown(Date.now());
      }
      socket.destroy();
    });
    socket.once("close", () => { clientClosed = true; });
    socket.on("error", () => { clientClosed = true; proxy.destroy(); });
  };
  const onProxyConnect = (proxy) => {
    if (socket.destroyed) { proxy.destroy(); return; }
    let hdr = req.method + " " + fwdUrl + " HTTP/1.1\r\n";
    for (const [k, raw] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (a0Ws && key === "cookie") continue;
      if (a0SocketIoUpgrade && (key === "x-forwarded-host" || key === "x-forwarded-proto")) continue;
      if (hermesWs && (key === "host" || key in hermesSet)) continue;
      if (hermesDesktopUpgrade && (key === "cookie" || key === "authorization" || key === "x-hermes-session-token")) continue;
      if (openbotWs && (key === "host" || key in openbotSet)) continue;
      if (nuphosWs && key in nuphosSet) continue;
      if (catalogAppWs && (key === "host" || key in catalogAppSet)) continue;
      if (openclawWs && key in OPENCLAW_SET_HEADERS) continue;
      if (key === "authorization") {
        const bearer = String(raw || "").match(/^Bearer\s+(.+)$/i);
        if (bearer && safeEq(bearer[1], API_TOKEN)) continue;
      }
      let v = raw;
      if (key === "cookie") {
        v = stripAuthCookieHeader(raw);
        if (!v) continue;
      }
      hdr += k + ": " + v + "\r\n";
    }
    if (hermesWs) {
      hdr += "host: 127.0.0.1:" + port + "\r\n";
      for (const [name, value] of Object.entries(hermesSet)) if (value !== null) hdr += name + ": " + value + "\r\n";
    }
    if (openbotWs) {
      hdr += "host: 127.0.0.1:" + port + "\r\n";
      for (const [name, value] of Object.entries(openbotSet)) if (value !== null) hdr += name + ": " + value + "\r\n";
    }
    if (nuphosWs) {
      for (const [name, value] of Object.entries(nuphosSet)) if (value !== null) hdr += name + ": " + value + "\r\n";
    }
    if (catalogAppWs) {
      hdr += "host: 127.0.0.1:" + port + "\r\n";
      for (const [name, value] of Object.entries(catalogAppSet)) if (value !== null) hdr += name + ": " + value + "\r\n";
    }
    const nativeCookie = a0Ws ? a0UpstreamCookie() : null;
    if (nativeCookie) hdr += "cookie: " + nativeCookie + "\r\n";
    if (a0SocketIoUpgrade) {
      for (const [name, value] of Object.entries(a0SocketIoForwardedOrigin(req))) hdr += name + ": " + value + "\r\n";
    }
    hdr += "\r\n";
    proxy.write(hdr);
    if (head && head.length) proxy.write(head);
    proxy.pipe(socket);
    socket.pipe(proxy);
  };
  if (a0VirtualDesktopUpgrade && !_a0Cookie) {
    let settled = false, pending = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (pending) pending.destroy();
      try { socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); } catch {}
      socket.destroy();
    }, 5000);
    const onSocketClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("end", onSocketClose);
      socket.removeListener("close", onSocketClose);
      socket.removeListener("error", onSocketClose);
      if (pending) pending.destroy();
      if (!socket.destroyed) socket.destroy();
    };
    socket.once("end", onSocketClose);
    socket.once("close", onSocketClose);
    socket.once("error", onSocketClose);
    pending = a0Login(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("end", onSocketClose);
      socket.removeListener("close", onSocketClose);
      socket.removeListener("error", onSocketClose);
      connectUpstream();
    }, () => !settled && !socket.destroyed && !socket.readableEnded);
    return;
  }
  connectUpstream();
});

// Bind loopback only: cloudflared runs in-VM and connects to localhost, and the
// health checks curl 127.0.0.1 — so nothing legitimate needs the LAN interface.
// This keeps a compromised sibling VM from reaching the gateway by private IP.
if (ATTACHED) {
  // Socket activation: systemd created /run/hivra-attached/<id>.sock root:hvc_
  // 0660 in a root-owned folder and hands the listening end to this unit. The
  // instance never binds a TCP port, not even on its own loopback.
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1") {
    throw new Error("An attached agent listens only on the socket systemd passes it");
  }
  server.listen({ fd: 3 }, () => console.log("hivra-chat (attached " + ATTACHED_INSTALLATION_ID + ") listening on its socket"));
} else server.listen(PORT, "127.0.0.1", () => console.log("hivra-chat listening on 127.0.0.1:" + PORT));
// Idempotent on every start: an Aeon computer connected to GitHub before the
// fork sync existed is repaired by the gateway restart of a runtime update.
if (AGENT_KIND === "aeon") setTimeout(() => { void syncAeonFork("startup"); }, 0);
if (WORKSPACE_ROUTER) {
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
    WORKSPACE_ROUTER.close(); server.close(); process.exit(0);
  });
}
if (DEEPSEEK_BROKER) {
  const controller = new AbortController();
  let stopping = false;
  function stopGateway(code) {
    if (stopping) return;
    stopping = true;
    DEEPSEEK_BROKER.close(); controller.abort(); server.close();
    // Exiting the supervisor is intentional: systemd owns and reaps the whole
    // cgroup (including detached tool groups) before it can restart the unit.
    // The child helper alone must never certify descendant cleanup.
    process.exit(code);
  }
  process.once("SIGTERM", () => stopGateway(0));
  process.once("SIGINT", () => stopGateway(0));
  require("./deepseek-harness/runtime-process.cjs").startRuntime({
    ...DEEPSEEK_CONFIG, broker: DEEPSEEK_BROKER, signal: controller.signal,
    onUnexpectedExit: () => stopGateway(1),
  }).catch(() => {
    console.error("DeepSeek native startup failed; inspect the owned service. Native output is withheld because it contains credentials.");
    stopGateway(1);
  });
}
