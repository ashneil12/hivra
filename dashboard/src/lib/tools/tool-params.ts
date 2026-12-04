// URL parameters for the free tools: parse and serialize each tool's inputs.
//
// Rules (docs: free-tools pipeline, section 3.2):
// - Only the structured answers travel in a link. Free text a visitor types
//   (a command, a session name) stays in their own browser: it may be personal,
//   and a link that carried it could put someone else's text in front of a
//   reader who then pastes it into a shell.
// - Values are checked against an allow-list or clamped, and unknown values
//   fall back to the default, so a hand-edited link never breaks the page.
// - Defaults are left out, so the default state has no query string, and the
//   canonical URL stays the tool's base URL.
// - The page renders its defaults on the server. Components read the link on
//   mount and write it back with history.replaceState; nothing here touches
//   the router, so the tool pages stay static.

import {
  AGENTS_MD_DEFAULTS,
  AGENTS_MD_FORMATS,
  AGENTS_MD_GUARDRAILS,
  AGENTS_MD_MODES,
  AGENTS_MD_STACKS,
  type AgentsMdGuardrailKey,
  type AgentsMdInput,
} from "./agents-md-generator";
import {
  PREFLIGHT_DEFAULTS,
  PREFLIGHT_SAMPLES,
  PREFLIGHT_TARGETS,
  PREFLIGHT_WORKLOADS,
  type PreflightInput,
} from "./agent-preflight";
import {
  DAEMON_AGENTS,
  DAEMON_CADENCES,
  DAEMON_SAFETIES,
  DAEMON_SCHEDULERS,
  HEADLESS_DAEMON_DEFAULTS,
  clampMaxTurns,
  type HeadlessDaemonInput,
} from "./headless-daemon";
import {
  CACHE_AUDIT_MODELS,
  CACHE_AUDIT_PRESETS,
  PROMPT_CACHE_DEFAULTS,
  type PromptCacheInput,
} from "./prompt-cache-audit";
import {
  SUBAGENT_COST_DEFAULTS,
  SUBAGENT_MODELS,
  SUBAGENT_TIERS,
  type SubagentCostInput,
} from "./subagent-cost";
import {
  CATCHER_RUNTIMES,
  WEBHOOK_DEBUGGER_DEFAULTS,
  WEBHOOK_PRESETS,
  clampPort,
  type WebhookDebuggerInput,
} from "./webhook-debugger";
import {
  PLAN_DEFAULTS,
  PRO_HIT_OPTIONS,
  PRO_WEEKLY_OPTIONS,
  type PlanInput,
  type ProHit,
  type ProWeekly,
} from "./claude-plan-calc";
import {
  CODEX_CADENCES,
  CODEX_PLAN_DEFAULTS,
  CODEX_PLUS_STOPS,
  CODEX_SPEEDS,
  CODEX_SURFACES,
  type CodexPlanInput,
} from "./codex-plan-calc";
import {
  KEEP_AWAKE_DEFAULTS,
  KEEP_AWAKE_DURATIONS,
  KEEP_AWAKE_LID,
  KEEP_AWAKE_OS,
  KEEP_AWAKE_POWER,
  KEEP_AWAKE_PRESET_COMMANDS,
  clampHours,
  type KeepAwakeInput,
} from "./keep-awake";
import {
  MAC_MINI_CLOUD_TIERS,
  MAC_MINI_DEFAULTS,
  MAC_MINI_HORIZONS,
  MAC_MINI_MODELS,
  type MacMiniCostInput,
  type MacMiniHorizon,
} from "./mac-mini-cost";
import {
  PERMISSIONS_AGENTS,
  PERMISSIONS_CRED_KEYS,
  PERMISSIONS_DEFAULTS,
  PERMISSIONS_HOSTS,
  PERMISSIONS_MODES,
  PERMISSIONS_REPO_TRUST,
  type PermissionsCredKey,
  type PermissionsInput,
} from "./permissions-check";
import {
  TMUX_BUILDER_DEFAULTS,
  TMUX_LINK_AGENTS,
  type TmuxAgent,
  type TmuxBuilderInput,
} from "./tmux-sheet";

/** The query keys each tool owns. Every other key (utm_source, ref...) is left alone. */
export const KEEP_AWAKE_PARAM_KEYS = ["os", "duration", "hours", "power", "lid", "cmd"] as const;
export const TMUX_PARAM_KEYS = ["agent", "log"] as const;
export const CODEX_PLAN_PARAM_KEYS = ["surface", "cadence", "plus", "speed"] as const;
export const PERMISSIONS_PARAM_KEYS = ["agent", "mode", "host", "repo", "creds"] as const;
export const MAC_MINI_PARAM_KEYS = ["model", "months", "cloud", "kwh", "ups", "remote"] as const;
export const AGENTS_MD_PARAM_KEYS = ["format", "stack", "mode", "guardrails"] as const;
export const HEADLESS_DAEMON_PARAM_KEYS = ["agent", "scheduler", "cadence", "safety", "turns", "flock"] as const;
export const SUBAGENT_COST_PARAM_KEYS = ["model", "subagents", "turns", "mcp", "cache", "tier"] as const;
export const PROMPT_CACHE_PARAM_KEYS = ["preset", "model", "turns", "sessions"] as const;
export const WEBHOOK_DEBUGGER_PARAM_KEYS = ["preset", "runtime", "port"] as const;
export const PREFLIGHT_PARAM_KEYS = ["target", "workload", "sample"] as const;
export const PLAN_CALC_PARAM_KEYS = ["days", "hours", "opus", "heavy", "pro", "weekly"] as const;
export const SURVIVAL_PARAM_KEYS = ["runs", "mux", "sleep", "ssh", "restart", "reboots", "ram", "net", "checkin"] as const;
export const HOSTING_COST_PARAM_KEYS = ["vps", "rate", "setup", "maint", "inc", "backups", "extras", "free"] as const;
export const LIMIT_RESET_PARAM_KEYS = ["start", "wday", "wtime"] as const;

/** The value if it is one of the allowed strings, else the fallback. */
export function pickOne<T extends string>(value: string | null | undefined, allowed: readonly T[], fallback: T): T {
  return allowed.find((candidate) => candidate === value) ?? fallback;
}

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function clampFloat(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function validClock(raw: string | null, fallback: string): string {
  if (!raw) return fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return fallback;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// ---- Keep-awake -----------------------------------------------------------

/** Parse a query string ("?os=linux&hours=12" or without the "?") into the inputs. */
export function parseKeepAwakeParams(search: string): KeepAwakeInput {
  const params = new URLSearchParams(search);
  const duration = pickOne(params.get("duration"), KEEP_AWAKE_DURATIONS, KEEP_AWAKE_DEFAULTS.duration);
  const rawHours = Number.parseInt(params.get("hours") ?? "", 10);
  return {
    os: pickOne(params.get("os"), KEEP_AWAKE_OS, KEEP_AWAKE_DEFAULTS.os),
    duration,
    hours: duration === "hours" && Number.isFinite(rawHours) ? clampHours(rawHours) : KEEP_AWAKE_DEFAULTS.hours,
    power: pickOne(params.get("power"), KEEP_AWAKE_POWER, KEEP_AWAKE_DEFAULTS.power),
    lid: pickOne(params.get("lid"), KEEP_AWAKE_LID, KEEP_AWAKE_DEFAULTS.lid),
    command: pickOne(params.get("cmd"), KEEP_AWAKE_PRESET_COMMANDS, KEEP_AWAKE_DEFAULTS.command),
  };
}

/** The query string (no leading "?") for the inputs: only non-default, link-safe values. */
export function serializeKeepAwakeParams(input: KeepAwakeInput): string {
  const params = new URLSearchParams();
  if (input.os !== KEEP_AWAKE_DEFAULTS.os) params.set("os", input.os);
  if (input.duration !== KEEP_AWAKE_DEFAULTS.duration) {
    params.set("duration", input.duration);
    if (clampHours(input.hours) !== KEEP_AWAKE_DEFAULTS.hours) params.set("hours", String(clampHours(input.hours)));
  }
  if (input.power !== KEEP_AWAKE_DEFAULTS.power) params.set("power", input.power);
  if (input.lid !== KEEP_AWAKE_DEFAULTS.lid) params.set("lid", input.lid);
  // Only a preset command travels; a typed one does not.
  const preset = KEEP_AWAKE_PRESET_COMMANDS.find((candidate) => candidate === input.command.trim());
  if (preset && preset !== KEEP_AWAKE_DEFAULTS.command) params.set("cmd", preset);
  return params.toString();
}

// ---- tmux builder ---------------------------------------------------------

export function parseTmuxParams(search: string): TmuxBuilderInput {
  const params = new URLSearchParams(search);
  const agent: TmuxAgent = pickOne(params.get("agent"), TMUX_LINK_AGENTS, "claude");
  return {
    ...TMUX_BUILDER_DEFAULTS,
    agent,
    logging: params.get("log") === "on",
  };
}

export function serializeTmuxParams(input: TmuxBuilderInput): string {
  const params = new URLSearchParams();
  if (input.agent === "codex") params.set("agent", "codex");
  if (input.logging) params.set("log", "on");
  return params.toString();
}

// ---- Codex pricing calculator ---------------------------------------------

export function parseCodexPlanParams(search: string): CodexPlanInput {
  const params = new URLSearchParams(search);
  return {
    surface: pickOne(params.get("surface"), CODEX_SURFACES, CODEX_PLAN_DEFAULTS.surface),
    cadence: pickOne(params.get("cadence"), CODEX_CADENCES, CODEX_PLAN_DEFAULTS.cadence),
    plusStops: pickOne(params.get("plus"), CODEX_PLUS_STOPS, CODEX_PLAN_DEFAULTS.plusStops),
    speed: pickOne(params.get("speed"), CODEX_SPEEDS, CODEX_PLAN_DEFAULTS.speed),
  };
}

export function serializeCodexPlanParams(input: CodexPlanInput): string {
  const params = new URLSearchParams();
  if (input.surface !== CODEX_PLAN_DEFAULTS.surface) params.set("surface", input.surface);
  if (input.cadence !== CODEX_PLAN_DEFAULTS.cadence) params.set("cadence", input.cadence);
  if (input.plusStops !== CODEX_PLAN_DEFAULTS.plusStops) params.set("plus", input.plusStops);
  if (input.speed !== CODEX_PLAN_DEFAULTS.speed) params.set("speed", input.speed);
  return params.toString();
}

// ---- Permissions risk check -----------------------------------------------

function canonicalCreds(creds: readonly PermissionsCredKey[]): PermissionsCredKey[] {
  return PERMISSIONS_CRED_KEYS.filter((k) => creds.includes(k));
}

export function parsePermissionsParams(search: string): PermissionsInput {
  const params = new URLSearchParams(search);
  const rawCreds = params.get("creds");
  let creds: PermissionsCredKey[] = [...PERMISSIONS_DEFAULTS.creds];
  if (rawCreds === "none") {
    creds = [];
  } else if (rawCreds) {
    const parts = rawCreds.split(",").filter((c): c is PermissionsCredKey =>
      (PERMISSIONS_CRED_KEYS as readonly string[]).includes(c),
    );
    creds = canonicalCreds(parts);
  }
  return {
    agent: pickOne(params.get("agent"), PERMISSIONS_AGENTS, PERMISSIONS_DEFAULTS.agent),
    mode: pickOne(params.get("mode"), PERMISSIONS_MODES, PERMISSIONS_DEFAULTS.mode),
    host: pickOne(params.get("host"), PERMISSIONS_HOSTS, PERMISSIONS_DEFAULTS.host),
    repoTrust: pickOne(params.get("repo"), PERMISSIONS_REPO_TRUST, PERMISSIONS_DEFAULTS.repoTrust),
    creds,
  };
}

export function serializePermissionsParams(input: PermissionsInput): string {
  const params = new URLSearchParams();
  if (input.agent !== PERMISSIONS_DEFAULTS.agent) params.set("agent", input.agent);
  if (input.mode !== PERMISSIONS_DEFAULTS.mode) params.set("mode", input.mode);
  if (input.host !== PERMISSIONS_DEFAULTS.host) params.set("host", input.host);
  if (input.repoTrust !== PERMISSIONS_DEFAULTS.repoTrust) params.set("repo", input.repoTrust);
  const norm = canonicalCreds(input.creds);
  const defNorm = canonicalCreds(PERMISSIONS_DEFAULTS.creds);
  if (norm.join(",") !== defNorm.join(",")) {
    params.set("creds", norm.length === 0 ? "none" : norm.join(","));
  }
  return params.toString();
}

// ---- Claude Code plan calculator ------------------------------------------

const PRO_HIT_VALUES = PRO_HIT_OPTIONS.map((o) => o.value) as readonly ProHit[];
const PRO_WEEKLY_VALUES = PRO_WEEKLY_OPTIONS.map((o) => o.value) as readonly ProWeekly[];

export function parsePlanCalcParams(search: string): PlanInput {
  const params = new URLSearchParams(search);
  const rawOpus = clampInt(params.get("opus"), 0, 100, PLAN_DEFAULTS.opusPct);
  const snappedOpus = Math.round(rawOpus / 5) * 5;
  return {
    daysPerWeek: clampInt(params.get("days"), 1, 7, PLAN_DEFAULTS.daysPerWeek),
    hoursPerDay: clampInt(params.get("hours"), 1, 12, PLAN_DEFAULTS.hoursPerDay),
    opusPct: snappedOpus,
    heavyUse: params.get("heavy") === "1",
    proHit: pickOne(params.get("pro"), PRO_HIT_VALUES, PLAN_DEFAULTS.proHit),
    proWeekly: pickOne(params.get("weekly"), PRO_WEEKLY_VALUES, PLAN_DEFAULTS.proWeekly),
  };
}

export function serializePlanCalcParams(input: PlanInput): string {
  const params = new URLSearchParams();
  if (input.daysPerWeek !== PLAN_DEFAULTS.daysPerWeek) params.set("days", String(input.daysPerWeek));
  if (input.hoursPerDay !== PLAN_DEFAULTS.hoursPerDay) params.set("hours", String(input.hoursPerDay));
  if (input.opusPct !== PLAN_DEFAULTS.opusPct) params.set("opus", String(input.opusPct));
  if (input.heavyUse !== PLAN_DEFAULTS.heavyUse) params.set("heavy", input.heavyUse ? "1" : "0");
  if (input.proHit !== PLAN_DEFAULTS.proHit) params.set("pro", input.proHit);
  if (input.proWeekly !== PLAN_DEFAULTS.proWeekly) params.set("weekly", input.proWeekly);
  return params.toString();
}

// ---- Agent survival check -------------------------------------------------

export const SURVIVAL_RUNS_ON = ["laptop", "desktop", "vps", "managed"] as const;
export const SURVIVAL_MUX = ["none", "tmux", "screen", "nohup"] as const;
export const SURVIVAL_SLEEP = ["sleeps", "kept_awake", "not_laptop"] as const;
export const SURVIVAL_SSH = ["not_ssh", "default", "keepalive"] as const;
export const SURVIVAL_RESTART = ["none", "manual", "systemd"] as const;
export const SURVIVAL_REBOOTS = ["auto", "manual", "unknown"] as const;
export const SURVIVAL_RAM = ["low", "mid", "high"] as const;
export const SURVIVAL_NETWORK = ["wired", "wifi_ok", "flaky"] as const;
export const SURVIVAL_CHECKIN = ["none", "laptop_ssh", "phone_ssh", "web"] as const;

export interface SurvivalParamsInput {
  runsOn: (typeof SURVIVAL_RUNS_ON)[number];
  multiplexer: (typeof SURVIVAL_MUX)[number];
  sleep: (typeof SURVIVAL_SLEEP)[number];
  ssh: (typeof SURVIVAL_SSH)[number];
  autoRestart: (typeof SURVIVAL_RESTART)[number];
  reboots: (typeof SURVIVAL_REBOOTS)[number];
  ram: (typeof SURVIVAL_RAM)[number];
  network: (typeof SURVIVAL_NETWORK)[number];
  checkin: (typeof SURVIVAL_CHECKIN)[number];
}

export const SURVIVAL_DEFAULTS: SurvivalParamsInput = {
  runsOn: "laptop",
  multiplexer: "none",
  sleep: "sleeps",
  ssh: "not_ssh",
  autoRestart: "none",
  reboots: "unknown",
  ram: "high",
  network: "wifi_ok",
  checkin: "none",
};

export function parseSurvivalParams(search: string): SurvivalParamsInput {
  const params = new URLSearchParams(search);
  return {
    runsOn: pickOne(params.get("runs"), SURVIVAL_RUNS_ON, SURVIVAL_DEFAULTS.runsOn),
    multiplexer: pickOne(params.get("mux"), SURVIVAL_MUX, SURVIVAL_DEFAULTS.multiplexer),
    sleep: pickOne(params.get("sleep"), SURVIVAL_SLEEP, SURVIVAL_DEFAULTS.sleep),
    ssh: pickOne(params.get("ssh"), SURVIVAL_SSH, SURVIVAL_DEFAULTS.ssh),
    autoRestart: pickOne(params.get("restart"), SURVIVAL_RESTART, SURVIVAL_DEFAULTS.autoRestart),
    reboots: pickOne(params.get("reboots"), SURVIVAL_REBOOTS, SURVIVAL_DEFAULTS.reboots),
    ram: pickOne(params.get("ram"), SURVIVAL_RAM, SURVIVAL_DEFAULTS.ram),
    network: pickOne(params.get("net"), SURVIVAL_NETWORK, SURVIVAL_DEFAULTS.network),
    checkin: pickOne(params.get("checkin"), SURVIVAL_CHECKIN, SURVIVAL_DEFAULTS.checkin),
  };
}

export function serializeSurvivalParams(input: SurvivalParamsInput): string {
  const params = new URLSearchParams();
  if (input.runsOn !== SURVIVAL_DEFAULTS.runsOn) params.set("runs", input.runsOn);
  if (input.multiplexer !== SURVIVAL_DEFAULTS.multiplexer) params.set("mux", input.multiplexer);
  if (input.sleep !== SURVIVAL_DEFAULTS.sleep) params.set("sleep", input.sleep);
  if (input.ssh !== SURVIVAL_DEFAULTS.ssh) params.set("ssh", input.ssh);
  if (input.autoRestart !== SURVIVAL_DEFAULTS.autoRestart) params.set("restart", input.autoRestart);
  if (input.reboots !== SURVIVAL_DEFAULTS.reboots) params.set("reboots", input.reboots);
  if (input.ram !== SURVIVAL_DEFAULTS.ram) params.set("ram", input.ram);
  if (input.network !== SURVIVAL_DEFAULTS.network) params.set("net", input.network);
  if (input.checkin !== SURVIVAL_DEFAULTS.checkin) params.set("checkin", input.checkin);
  return params.toString();
}

// ---- Hosting cost calculator ----------------------------------------------

export const HOSTING_VPS_KEYS = [
  "hetznerCx23",
  "vultr1gb",
  "vultr4gb",
  "do1gb",
  "do4gb",
  "lightsail1gb",
  "lightsail4gb",
] as const;

export type HostingVpsKey = (typeof HOSTING_VPS_KEYS)[number];

export interface HostingCostParamsInput {
  vpsKey: HostingVpsKey;
  hourlyRate: number;
  setupHours: number;
  maintHours: number;
  incidentHours: number;
  backups: boolean;
  otherExtras: number;
  timeIsFree: boolean;
}

export const HOSTING_COST_DEFAULTS: HostingCostParamsInput = {
  vpsKey: "hetznerCx23",
  hourlyRate: 50,
  setupHours: 3,
  maintHours: 2,
  incidentHours: 1,
  backups: false,
  otherExtras: 0,
  timeIsFree: false,
};

export function parseHostingCostParams(search: string): HostingCostParamsInput {
  const params = new URLSearchParams(search);
  return {
    vpsKey: pickOne(params.get("vps"), HOSTING_VPS_KEYS, HOSTING_COST_DEFAULTS.vpsKey),
    hourlyRate: clampFloat(params.get("rate"), 0, 1000, HOSTING_COST_DEFAULTS.hourlyRate),
    setupHours: clampFloat(params.get("setup"), 0, 100, HOSTING_COST_DEFAULTS.setupHours),
    maintHours: clampFloat(params.get("maint"), 0, 100, HOSTING_COST_DEFAULTS.maintHours),
    incidentHours: clampFloat(params.get("inc"), 0, 100, HOSTING_COST_DEFAULTS.incidentHours),
    backups: params.get("backups") === "1",
    otherExtras: clampFloat(params.get("extras"), 0, 1000, HOSTING_COST_DEFAULTS.otherExtras),
    timeIsFree: params.get("free") === "1",
  };
}

export function serializeHostingCostParams(input: HostingCostParamsInput): string {
  const params = new URLSearchParams();
  if (input.vpsKey !== HOSTING_COST_DEFAULTS.vpsKey) params.set("vps", input.vpsKey);
  if (input.hourlyRate !== HOSTING_COST_DEFAULTS.hourlyRate) params.set("rate", String(input.hourlyRate));
  if (input.setupHours !== HOSTING_COST_DEFAULTS.setupHours) params.set("setup", String(input.setupHours));
  if (input.maintHours !== HOSTING_COST_DEFAULTS.maintHours) params.set("maint", String(input.maintHours));
  if (input.incidentHours !== HOSTING_COST_DEFAULTS.incidentHours) params.set("inc", String(input.incidentHours));
  if (input.backups !== HOSTING_COST_DEFAULTS.backups) params.set("backups", input.backups ? "1" : "0");
  if (input.otherExtras !== HOSTING_COST_DEFAULTS.otherExtras) params.set("extras", String(input.otherExtras));
  if (input.timeIsFree !== HOSTING_COST_DEFAULTS.timeIsFree) params.set("free", input.timeIsFree ? "1" : "0");
  return params.toString();
}

// ---- Limit reset calculator -----------------------------------------------

const WEEKLY_DAY_VALUES = ["unknown", "0", "1", "2", "3", "4", "5", "6"] as const;

export interface LimitResetParamsInput {
  firstPrompt: string;
  weeklyDay: string;
  weeklyTime: string;
}

export const LIMIT_RESET_DEFAULTS: LimitResetParamsInput = {
  firstPrompt: "09:00",
  weeklyDay: "unknown",
  weeklyTime: "09:00",
};

export function parseLimitResetParams(search: string): LimitResetParamsInput {
  const params = new URLSearchParams(search);
  const weeklyDay = pickOne(params.get("wday"), WEEKLY_DAY_VALUES, LIMIT_RESET_DEFAULTS.weeklyDay);
  return {
    firstPrompt: validClock(params.get("start"), LIMIT_RESET_DEFAULTS.firstPrompt),
    weeklyDay,
    weeklyTime: weeklyDay === "unknown" ? LIMIT_RESET_DEFAULTS.weeklyTime : validClock(params.get("wtime"), LIMIT_RESET_DEFAULTS.weeklyTime),
  };
}

export function serializeLimitResetParams(input: LimitResetParamsInput): string {
  const params = new URLSearchParams();
  const start = validClock(input.firstPrompt, LIMIT_RESET_DEFAULTS.firstPrompt);
  if (start !== LIMIT_RESET_DEFAULTS.firstPrompt) params.set("start", start);
  if (input.weeklyDay !== LIMIT_RESET_DEFAULTS.weeklyDay) {
    params.set("wday", input.weeklyDay);
    const wtime = validClock(input.weeklyTime, LIMIT_RESET_DEFAULTS.weeklyTime);
    if (wtime !== LIMIT_RESET_DEFAULTS.weeklyTime) params.set("wtime", wtime);
  }
  return params.toString();
}

function icsDateLocal(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}00`;
}

/** Build an offline RFC 5545 calendar reminder for when the five-hour window closes. */
export function buildResetIcs(closeMinutesFromMidnight: number, now: Date = new Date()): string {
  const closeDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  closeDate.setMinutes(closeMinutesFromMidnight);
  if (closeDate.getTime() < now.getTime() - 60_000) {
    closeDate.setDate(closeDate.getDate() + 1);
  }
  const endDate = new Date(closeDate.getTime() + 15 * 60_000);
  const stamp = icsDateLocal(now);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Hivra//Claude Code Limit Reset Calculator//EN",
    "BEGIN:VEVENT",
    `UID:hivra-claude-reset-${icsDateLocal(closeDate)}@hivra.cloud`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${icsDateLocal(closeDate)}`,
    `DTEND:${icsDateLocal(endDate)}`,
    "SUMMARY:Claude Code five-hour session window resets",
    "DESCRIPTION:Estimated from your first prompt time on https://hivra.cloud/tools/claude-code-limit-reset-calculator",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

// ---- Mac mini vs cloud cost calculator ------------------------------------

export function parseMacMiniParams(search: string): MacMiniCostInput {
  const params = new URLSearchParams(search);
  const rawMonths = Number.parseInt(params.get("months") ?? "", 10);
  const horizonMonths: MacMiniHorizon = (MAC_MINI_HORIZONS as readonly number[]).includes(rawMonths)
    ? (rawMonths as MacMiniHorizon)
    : MAC_MINI_DEFAULTS.horizonMonths;
  return {
    model: pickOne(params.get("model"), MAC_MINI_MODELS, MAC_MINI_DEFAULTS.model),
    horizonMonths,
    cloudTier: pickOne(params.get("cloud"), MAC_MINI_CLOUD_TIERS, MAC_MINI_DEFAULTS.cloudTier),
    kwhUsd: clampFloat(params.get("kwh"), 0, 1.5, MAC_MINI_DEFAULTS.kwhUsd),
    upsUsd: clampFloat(params.get("ups"), 0, 1000, MAC_MINI_DEFAULTS.upsUsd),
    remoteMonthlyUsd: clampFloat(params.get("remote"), 0, 200, MAC_MINI_DEFAULTS.remoteMonthlyUsd),
  };
}

export function serializeMacMiniParams(input: MacMiniCostInput): string {
  const params = new URLSearchParams();
  if (input.model !== MAC_MINI_DEFAULTS.model) params.set("model", input.model);
  if (input.horizonMonths !== MAC_MINI_DEFAULTS.horizonMonths) params.set("months", String(input.horizonMonths));
  if (input.cloudTier !== MAC_MINI_DEFAULTS.cloudTier) params.set("cloud", input.cloudTier);
  if (input.kwhUsd !== MAC_MINI_DEFAULTS.kwhUsd) params.set("kwh", String(input.kwhUsd));
  if (input.upsUsd !== MAC_MINI_DEFAULTS.upsUsd) params.set("ups", String(input.upsUsd));
  if (input.remoteMonthlyUsd !== MAC_MINI_DEFAULTS.remoteMonthlyUsd) params.set("remote", String(input.remoteMonthlyUsd));
  return params.toString();
}

// ---- AGENTS.md & CLAUDE.md generator --------------------------------------

function canonicalGuardrails(keys: readonly AgentsMdGuardrailKey[]): AgentsMdGuardrailKey[] {
  return AGENTS_MD_GUARDRAILS.filter((k) => keys.includes(k));
}

export function parseAgentsMdParams(search: string): AgentsMdInput {
  const params = new URLSearchParams(search);
  const rawGuardrails = params.get("guardrails");
  let guardrails: AgentsMdGuardrailKey[] = [...AGENTS_MD_DEFAULTS.guardrails];
  if (rawGuardrails === "none") {
    guardrails = [];
  } else if (rawGuardrails) {
    const parts = rawGuardrails.split(",").filter((g): g is AgentsMdGuardrailKey =>
      (AGENTS_MD_GUARDRAILS as readonly string[]).includes(g),
    );
    guardrails = canonicalGuardrails(parts);
  }
  return {
    format: pickOne(params.get("format"), AGENTS_MD_FORMATS, AGENTS_MD_DEFAULTS.format),
    stack: pickOne(params.get("stack"), AGENTS_MD_STACKS, AGENTS_MD_DEFAULTS.stack),
    mode: pickOne(params.get("mode"), AGENTS_MD_MODES, AGENTS_MD_DEFAULTS.mode),
    guardrails,
  };
}

export function serializeAgentsMdParams(input: AgentsMdInput): string {
  const params = new URLSearchParams();
  if (input.format !== AGENTS_MD_DEFAULTS.format) params.set("format", input.format);
  if (input.stack !== AGENTS_MD_DEFAULTS.stack) params.set("stack", input.stack);
  if (input.mode !== AGENTS_MD_DEFAULTS.mode) params.set("mode", input.mode);
  const norm = canonicalGuardrails(input.guardrails);
  const defNorm = canonicalGuardrails(AGENTS_MD_DEFAULTS.guardrails);
  if (norm.join(",") !== defNorm.join(",")) {
    params.set("guardrails", norm.length === 0 ? "none" : norm.join(","));
  }
  return params.toString();
}

// ---- Headless agent daemon builder ----------------------------------------

export function parseHeadlessDaemonParams(search: string): HeadlessDaemonInput {
  const params = new URLSearchParams(search);
  const rawTurns = Number.parseInt(params.get("turns") ?? "", 10);
  return {
    agent: pickOne(params.get("agent"), DAEMON_AGENTS, HEADLESS_DAEMON_DEFAULTS.agent),
    scheduler: pickOne(params.get("scheduler"), DAEMON_SCHEDULERS, HEADLESS_DAEMON_DEFAULTS.scheduler),
    cadence: pickOne(params.get("cadence"), DAEMON_CADENCES, HEADLESS_DAEMON_DEFAULTS.cadence),
    safety: pickOne(params.get("safety"), DAEMON_SAFETIES, HEADLESS_DAEMON_DEFAULTS.safety),
    maxTurns: Number.isFinite(rawTurns) ? clampMaxTurns(rawTurns) : HEADLESS_DAEMON_DEFAULTS.maxTurns,
    useFlock: params.get("flock") === "0" ? false : HEADLESS_DAEMON_DEFAULTS.useFlock,
  };
}

export function serializeHeadlessDaemonParams(input: HeadlessDaemonInput): string {
  const params = new URLSearchParams();
  if (input.agent !== HEADLESS_DAEMON_DEFAULTS.agent) params.set("agent", input.agent);
  if (input.scheduler !== HEADLESS_DAEMON_DEFAULTS.scheduler) params.set("scheduler", input.scheduler);
  if (input.cadence !== HEADLESS_DAEMON_DEFAULTS.cadence) params.set("cadence", input.cadence);
  if (input.safety !== HEADLESS_DAEMON_DEFAULTS.safety) params.set("safety", input.safety);
  const turns = clampMaxTurns(input.maxTurns);
  if (turns !== HEADLESS_DAEMON_DEFAULTS.maxTurns) params.set("turns", String(turns));
  if (input.useFlock !== HEADLESS_DAEMON_DEFAULTS.useFlock) params.set("flock", input.useFlock ? "1" : "0");
  return params.toString();
}

// ---- Subagent cost simulator ----------------------------------------------

export function parseSubagentCostParams(search: string): SubagentCostInput {
  const params = new URLSearchParams(search);
  return {
    model: pickOne(params.get("model"), SUBAGENT_MODELS, SUBAGENT_COST_DEFAULTS.model),
    subagents: clampInt(params.get("subagents"), 0, 12, SUBAGENT_COST_DEFAULTS.subagents),
    turnsPerAgent: clampInt(params.get("turns"), 5, 80, SUBAGENT_COST_DEFAULTS.turnsPerAgent),
    mcpServers: clampInt(params.get("mcp"), 0, 15, SUBAGENT_COST_DEFAULTS.mcpServers),
    cacheHitPct: clampInt(params.get("cache"), 0, 95, SUBAGENT_COST_DEFAULTS.cacheHitPct),
    subagentTier: pickOne(params.get("tier"), SUBAGENT_TIERS, SUBAGENT_COST_DEFAULTS.subagentTier),
  };
}

export function serializeSubagentCostParams(input: SubagentCostInput): string {
  const params = new URLSearchParams();
  if (input.model !== SUBAGENT_COST_DEFAULTS.model) params.set("model", input.model);
  if (input.subagents !== SUBAGENT_COST_DEFAULTS.subagents) params.set("subagents", String(input.subagents));
  if (input.turnsPerAgent !== SUBAGENT_COST_DEFAULTS.turnsPerAgent) params.set("turns", String(input.turnsPerAgent));
  if (input.mcpServers !== SUBAGENT_COST_DEFAULTS.mcpServers) params.set("mcp", String(input.mcpServers));
  if (input.cacheHitPct !== SUBAGENT_COST_DEFAULTS.cacheHitPct) params.set("cache", String(input.cacheHitPct));
  if (input.subagentTier !== SUBAGENT_COST_DEFAULTS.subagentTier) params.set("tier", input.subagentTier);
  return params.toString();
}

// ---- Prompt-cache prefix auditor ------------------------------------------

export function parsePromptCacheParams(search: string): PromptCacheInput {
  const params = new URLSearchParams(search);
  return {
    preset: pickOne(params.get("preset"), CACHE_AUDIT_PRESETS, PROMPT_CACHE_DEFAULTS.preset),
    model: pickOne(params.get("model"), CACHE_AUDIT_MODELS, PROMPT_CACHE_DEFAULTS.model),
    turnsPerSession: clampInt(params.get("turns"), 5, 100, PROMPT_CACHE_DEFAULTS.turnsPerSession),
    sessionsPerMonth: clampInt(params.get("sessions"), 5, 300, PROMPT_CACHE_DEFAULTS.sessionsPerMonth),
  };
}

export function serializePromptCacheParams(input: PromptCacheInput): string {
  const params = new URLSearchParams();
  if (input.preset !== PROMPT_CACHE_DEFAULTS.preset) params.set("preset", input.preset);
  if (input.model !== PROMPT_CACHE_DEFAULTS.model) params.set("model", input.model);
  if (input.turnsPerSession !== PROMPT_CACHE_DEFAULTS.turnsPerSession) params.set("turns", String(input.turnsPerSession));
  if (input.sessionsPerMonth !== PROMPT_CACHE_DEFAULTS.sessionsPerMonth) params.set("sessions", String(input.sessionsPerMonth));
  return params.toString();
}

// ---- Agent webhook debugger -----------------------------------------------

export function parseWebhookDebuggerParams(search: string): WebhookDebuggerInput {
  const params = new URLSearchParams(search);
  const rawPort = Number.parseInt(params.get("port") ?? "", 10);
  return {
    preset: pickOne(params.get("preset"), WEBHOOK_PRESETS, WEBHOOK_DEBUGGER_DEFAULTS.preset),
    runtime: pickOne(params.get("runtime"), CATCHER_RUNTIMES, WEBHOOK_DEBUGGER_DEFAULTS.runtime),
    port: Number.isFinite(rawPort) ? clampPort(rawPort) : WEBHOOK_DEBUGGER_DEFAULTS.port,
  };
}

export function serializeWebhookDebuggerParams(input: WebhookDebuggerInput): string {
  const params = new URLSearchParams();
  if (input.preset !== WEBHOOK_DEBUGGER_DEFAULTS.preset) params.set("preset", input.preset);
  if (input.runtime !== WEBHOOK_DEBUGGER_DEFAULTS.runtime) params.set("runtime", input.runtime);
  const port = clampPort(input.port);
  if (port !== WEBHOOK_DEBUGGER_DEFAULTS.port) params.set("port", String(port));
  return params.toString();
}

// ---- Agent environment preflight ------------------------------------------

export function parsePreflightParams(search: string): PreflightInput {
  const params = new URLSearchParams(search);
  return {
    target: pickOne(params.get("target"), PREFLIGHT_TARGETS, PREFLIGHT_DEFAULTS.target),
    workload: pickOne(params.get("workload"), PREFLIGHT_WORKLOADS, PREFLIGHT_DEFAULTS.workload),
    sample: pickOne(params.get("sample"), PREFLIGHT_SAMPLES, PREFLIGHT_DEFAULTS.sample),
  };
}

export function serializePreflightParams(input: PreflightInput): string {
  const params = new URLSearchParams();
  if (input.target !== PREFLIGHT_DEFAULTS.target) params.set("target", input.target);
  if (input.workload !== PREFLIGHT_DEFAULTS.workload) params.set("workload", input.workload);
  if (input.sample !== PREFLIGHT_DEFAULTS.sample) params.set("sample", input.sample);
  return params.toString();
}

// ---- Browser glue ---------------------------------------------------------

/** The current query string, or "" where there is no window (server render, tests without a DOM). */
export function currentSearch(): string {
  try {
    return typeof window === "undefined" ? "" : window.location.search;
  } catch {
    return "";
  }
}

/**
 * The current query string with this tool's own keys replaced by `next` (a query
 * string without the leading "?"). Keys the tool does not own, such as utm tags
 * or a referral code, are kept in place.
 */
export function mergeSearch(current: string, ownKeys: readonly string[], next: string): string {
  const merged = new URLSearchParams(current);
  for (const key of ownKeys) merged.delete(key);
  for (const [key, value] of new URLSearchParams(next)) merged.append(key, value);
  return merged.toString();
}

/** The page's own address with this query string, hash kept. */
export function urlWithSearch(search: string): string {
  const query = search.replace(/^\?/, "");
  const { pathname, hash } = window.location;
  return `${pathname}${query ? `?${query}` : ""}${hash}`;
}

/**
 * Write the tool's answers into the address bar without adding a history entry
 * or re-rendering the route. Other query keys are kept, and nothing is written
 * when the address would not change.
 */
export function replaceToolSearch(next: string, ownKeys: readonly string[]): void {
  try {
    const merged = mergeSearch(window.location.search, ownKeys, next);
    if (merged === window.location.search.replace(/^\?/, "")) return;
    window.history.replaceState(null, "", urlWithSearch(merged));
  } catch {
    // History can be blocked (sandboxed frames, some previews). The tool still works.
  }
}

/** Absolute link to the current setup, for the "copy link" button: only the tool's own answers. */
export function absoluteLinkFor(search: string): string {
  const query = search.replace(/^\?/, "");
  const { origin, pathname } = window.location;
  return `${origin}${pathname}${query ? `?${query}` : ""}`;
}
