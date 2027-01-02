"use client";

// Keeps an embedded computer surface (terminal, live browser, native agent
// interface) signed in for as long as it is on screen.
//
// A surface signs in with the box's `surfaceAuth: post-cookie-v1` handshake:
// probe the public /api/meta (never send a bearer to an unverified runtime),
// then POST the token to /auth/bootstrap from a hidden form whose target is
// the surface's own frame, so the credential never lands in a URL.
//
// Current gateways save those sign-ins (as digests, bound to the box token),
// so an ordinary restart (runtime update, crash, reboot) keeps the frame's
// cookie valid. Their `bootId` is the epoch of that saved store, not of the
// process: it changes only when sign-ins were actually lost (the first start
// of a gateway that saves them, a token rotation, a store that was corrupt or
// could not be saved). Older gateways kept sign-ins in memory only and
// advertise no bootId, so their restarts left each reconnect a 401 while the
// dashboard still showed the surface as ready. While the surface is mounted and
// active it re-probes /api/meta on window focus, the `online` event, the page
// becoming visible and every 30 s, and when the bootId changed (or appeared,
// or disappeared, i.e. the gateway was replaced by one with a different store)
// it signs in again. An unchanged bootId, or a gateway that never had one,
// never reloads a loaded frame. A surface whose check failed recovers by
// itself once a later probe succeeds.
//
// Each sign-in is a new `generation`, and hosts key their iframe on it: the
// bootstrap is POSTed into a freshly mounted frame with the same name, never
// into the loaded one. Navigating a frame that has already loaded a document
// adds a joint session history entry, so Back would reload the surface (and
// end a terminal's shell, or trip ttyd's leave prompt) instead of leaving the
// page. The first navigation of a new frame replaces its initial about:blank
// and adds none.
//
// Runtimes that serve their own interface at `nativeSurface` (DeepSeek) answer
// 503 there until their process is up. A surface for that path waits, polling
// with backoff, for `nativeReady: true` before it bootstraps, and goes back to
// waiting whenever a loaded one reports itself down. The wait is bounded: a
// gateway that stays unreachable is reported as unreachable, and a start that
// takes longer than the limit is reported as failed, with Try again.

import { useEffect, useRef, useState } from "react";
import { clientLog } from "@/lib/client/logger";

export type SurfaceAccessStatus =
  | "checking"
  | "starting"
  | "stalled"
  | "ready"
  | "upgrade-required"
  | "unavailable";
type ProbeStatus = "starting" | "ready" | "upgrade-required" | "unavailable";

export const SURFACE_RECHECK_INTERVAL_MS = 30_000;
/** Delays between probes after a failed probe. */
export const SURFACE_RETRY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
/** Faster delays while a verified gateway reports its embedded app is still starting. */
export const SURFACE_STARTING_BACKOFF_MS = [500, 1_000, 1_500, 2_000, 3_000] as const;
/**
 * How long a native interface may take to start before the wait is reported as
 * failed. DeepSeek gives its own start 90 s (deepseek-harness/runtime-process.cjs)
 * and systemd retries it 5 s later, so this covers one failed attempt and most
 * of a second.
 */
export const SURFACE_NATIVE_START_LIMIT_MS = 180_000;
/**
 * How long a gateway may stay unreachable during that wait before it is
 * reported as unreachable. A restart (RestartSec=5 plus node start-up) fits.
 */
export const SURFACE_UNREACHABLE_GRACE_MS = 20_000;
// focus and visibilitychange usually fire together; one probe answers both.
const EVENT_PROBE_THROTTLE_MS = 2_000;
const PROBE_TIMEOUT_MS = 10_000;
// Opaque on this side; the shape check only keeps junk out of comparisons.
const BOOT_ID = /^[A-Za-z0-9_-]{8,128}$/;

interface RuntimeProbe {
  status: ProbeStatus;
  bootId: string | null;
  agentKind: string | null;
  /** Why the check failed, for diagnostics only. Never carries the token. */
  failure: string | null;
}

interface SurfaceAccess {
  key: string;
  token: string;
  status: Exclude<SurfaceAccessStatus, "checking">;
  bootId: string | null;
  agentKind: string | null;
  /** Sign-ins made for this key; each one mounts a new frame. */
  generation: number;
  /** When the current wait for a native interface began. */
  waitingSince: number | null;
  /** First failed probe of an unbroken run of failures during that wait. */
  unreachableSince: number | null;
}

export interface SurfaceEndpoints {
  origin: string;
  bootstrapUrl: string;
  metadataUrl: string;
  /** Local path + query the bootstrap redirects the frame to. */
  destination: string;
  pathname: string;
}

/** A malformed stored surface URL fails closed (null) instead of navigating. */
export function surfaceEndpoints(url: string): SurfaceEndpoints | null {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.searchParams.has("token") ||
      /[\s;*'"]/.test(parsed.origin)
    ) {
      return null;
    }
    return {
      origin: parsed.origin,
      bootstrapUrl: `${parsed.origin}/auth/bootstrap`,
      metadataUrl: `${parsed.origin}/api/meta`,
      destination: `${parsed.pathname}${parsed.search}`,
      pathname: parsed.pathname,
    };
  } catch {
    return null;
  }
}

function unavailableProbe(failure: string | null): RuntimeProbe {
  return { status: "unavailable", bootId: null, agentKind: null, failure };
}

function classifyRuntime(metadata: unknown, pathname: string): RuntimeProbe {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return unavailableProbe("metadata is not a JSON object");
  }
  const record = metadata as Record<string, unknown>;
  const agentKind = typeof record.agentKind === "string" ? record.agentKind : null;
  if (record.surfaceAuth === "post-cookie-v1") {
    const rawBootId = typeof record.bootId === "string" && BOOT_ID.test(record.bootId) ? record.bootId : null;
    const hermesEpoch = (pathname === "/hermes" || pathname === "/hermes/")
      && typeof record.hermesSurfaceEpoch === "number"
      && Number.isSafeInteger(record.hermesSurfaceEpoch)
      && record.hermesSurfaceEpoch >= 0
      ? record.hermesSurfaceEpoch
      : null;
    const bootId = rawBootId && hermesEpoch !== null ? `${rawBootId}:hermes-${hermesEpoch}` : rawBootId;
    const waitingForNative = typeof record.nativeSurface === "string" && record.nativeSurface === pathname
      && record.nativeReady !== true;
    return { status: waitingForNative ? "starting" : "ready", bootId, agentKind, failure: null };
  }
  // A runtime that names itself but not this protocol needs an update; never
  // fall back to an older, URL-token handshake.
  return agentKind
    ? { status: "upgrade-required", bootId: null, agentKind, failure: null }
    : unavailableProbe("metadata names neither an agent nor surfaceAuth");
}

/** The gateway's /api/meta answer, or why there was none. */
export type SurfaceMetadata =
  | { metadata: unknown; failure: null; fetchedAt: number }
  | { metadata: null; failure: string | null; fetchedAt: number };

async function fetchMetadata(metadataUrl: string, signal?: AbortSignal): Promise<SurfaceMetadata> {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort);
  const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, PROBE_TIMEOUT_MS);
  let stage = "request";
  const failed = (failure: string | null): SurfaceMetadata => ({ metadata: null, failure, fetchedAt: Date.now() });
  try {
    // Nonsecret runtime metadata only: no credentials, no bearer. An old or
    // unreachable runtime must never fall back to putting it in a URL.
    const response = await fetch(metadataUrl, { cache: "no-store", credentials: "omit", signal: controller.signal });
    if (!response.ok) return failed(`metadata answered HTTP ${response.status}`);
    stage = "metadata body";
    return { metadata: await response.json(), failure: null, fetchedAt: Date.now() };
  } catch (error) {
    // The surface went away: nothing to report.
    if (signal?.aborted) return failed(null);
    if (timedOut) return failed(`no answer within ${PROBE_TIMEOUT_MS / 1_000} s`);
    // Network, CORS and TLS failures all surface here as a bare TypeError.
    return failed(`${stage} failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

function classifyMetadata(result: SurfaceMetadata, pathname: string): RuntimeProbe {
  return result.failure !== null || result.metadata === null
    ? unavailableProbe(result.failure)
    : classifyRuntime(result.metadata, pathname);
}

const GATEWAY_ENTRY_PATHS = new Set(["/app", "/app/", "/openbot", "/openbot/", "/nuphos", "/nuphos/"]);
const OPENBOT_SETUP_ACTION = 'action="/openbot/setup"';

function entryProbePathFor(pathname: string, agentKind: string | null, surface: string): string | null {
  if (GATEWAY_ENTRY_PATHS.has(pathname)) return pathname;
  // Universal catalog apps (e.g. Chroma with dashboardPath="/docs/") still expose
  // bux-hivra-chat's gateway-owned /app/ readiness entry.
  if (surface === "agent-runtime" && agentKind === "catalog-app") return "/app/";
  return null;
}

/**
 * Probes a gateway-owned entry path (/app/, /openbot/, /nuphos/) AFTER
 * /api/meta has already verified `surfaceAuth: "post-cookie-v1"`.
 *
 * Only these three paths are probed from the browser because bux-hivra-chat
 * owns them directly and always sets managementCors(res). Proxied app paths
 * (/openclaw/, /aeon/, /hermes/, /agent-zero/) are gated server-side instead.
 */
async function probeEntryReadiness(
  origin: string,
  pathname: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ status: "ready" | "starting" | "unavailable"; failure: string | null }> {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort);
  const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`${origin}${pathname}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { status: "ready", failure: null };
    }
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return { status: "starting", failure: null };
    }
    if (response.status === 200) {
      if (pathname === "/openbot" || pathname === "/openbot/") {
        const body = typeof response.text === "function" ? await response.text().catch(() => "") : "";
        if (signal?.aborted) return { status: "unavailable", failure: null };
        if (timedOut) return { status: "unavailable", failure: `entry check timed out after ${PROBE_TIMEOUT_MS / 1_000} s` };
        if (body.includes(OPENBOT_SETUP_ACTION)) {
          return { status: "ready", failure: null };
        }
      } else {
        await response.body?.cancel?.().catch(() => undefined);
      }
      return { status: "starting", failure: null };
    }
    if (response.status === 404) {
      return { status: "ready", failure: null };
    }
    return { status: "unavailable", failure: `entry check answered HTTP ${response.status}` };
  } catch (error) {
    if (signal?.aborted) return { status: "unavailable", failure: null };
    if (timedOut) return { status: "unavailable", failure: `entry check timed out after ${PROBE_TIMEOUT_MS / 1_000} s` };
    return { status: "unavailable", failure: `entry check failed: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

async function refineEntryProbe(
  probe: RuntimeProbe,
  origin: string,
  entryPath: string | null,
  token: string,
  signal?: AbortSignal,
): Promise<RuntimeProbe> {
  if (probe.status !== "ready" || !entryPath) return probe;
  const entry = await probeEntryReadiness(origin, entryPath, token, signal);
  if (entry.status === "ready") return probe;
  return {
    ...probe,
    status: entry.status,
    failure: entry.failure,
  };
}

async function probeRuntime(metadataUrl: string, pathname: string, signal: AbortSignal): Promise<RuntimeProbe> {
  return classifyMetadata(await fetchMetadata(metadataUrl, signal), pathname);
}

/**
 * One page's shared first check of a computer's gateway. Every terminal,
 * session tab and embedded surface of that computer opens on the same
 * /api/meta answer instead of asking again, and the page can start it before
 * any surface mounts. Only an answer from a gateway that takes the bearer by
 * POST (and whose own interface is not still starting) is reused, and only for
 * SURFACE_RECHECK_INTERVAL_MS, so a surface opened later still learns the
 * current bootId. A changed credential and "Try again" always ask afresh.
 * Background re-checks never use it: they exist to notice a restart.
 */
export interface SurfaceMetadataCache {
  read(metadataUrl: string, token: string, fresh?: boolean): Promise<SurfaceMetadata>;
  /**
   * Returns an already-verified, still-fresh reusable metadata answer
   * synchronously for this URL and credential, or null if none is ready yet.
   */
  peek?(metadataUrl: string, token: string): SurfaceMetadata | null;
}
export function createSurfaceMetadataCache(): SurfaceMetadataCache {
  const entries = new Map<string, { token: string; result: Promise<SurfaceMetadata>; resolved: SurfaceMetadata | null }>();
  const isExpired = (resolved: SurfaceMetadata | null) =>
    resolved !== null && Date.now() - resolved.fetchedAt >= SURFACE_RECHECK_INTERVAL_MS;
  return {
    peek(metadataUrl, token) {
      const known = entries.get(metadataUrl);
      if (!known || known.token !== token || !known.resolved) return null;
      if (isExpired(known.resolved)) {
        entries.delete(metadataUrl);
        return null;
      }
      return known.resolved;
    },
    read(metadataUrl, token, fresh = false) {
      const known = entries.get(metadataUrl);
      if (known && known.token === token && !fresh) {
        if (isExpired(known.resolved)) {
          entries.delete(metadataUrl);
        } else {
          return known.result;
        }
      }
      if (entries.size >= 128 && !entries.has(metadataUrl)) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      const entry: { token: string; result: Promise<SurfaceMetadata>; resolved: SurfaceMetadata | null } = {
        token,
        result: fetchMetadata(metadataUrl),
        resolved: null,
      };
      entries.set(metadataUrl, entry);
      const forget = () => { if (entries.get(metadataUrl) === entry) entries.delete(metadataUrl); };
      void entry.result.then((result) => {
        const record = result.metadata && typeof result.metadata === "object" ? result.metadata as Record<string, unknown> : null;
        const reusable = record?.surfaceAuth === "post-cookie-v1" && record.nativeReady !== false;
        if (!reusable) {
          forget();
          return;
        }
        if (entries.get(metadataUrl) === entry) {
          entry.resolved = result;
          window.setTimeout(forget, SURFACE_RECHECK_INTERVAL_MS);
        }
      }, forget);
      return entry.result;
    },
  };
}

// Surfaces retry on their own, so a stuck one must leave a trail (DevTools and
// ops events): one line when the check starts failing or its reason changes,
// not one per retry. Origin and reason only; the probe never carries the token.
// `surface` names what is being probed — the agent's own runtime UI, its
// terminal, its browser — because a flat "computer-surface" reads as remote
// desktop infrastructure on every box, including agents that ship none.
// `expected` is false for a surface this agent kind may legitimately not
// have: a failed check then stays client-side instead of paging ops about an
// expected-absent thing.
function reportProbe(probe: RuntimeProbe, origin: string, surface: string, expected: boolean, lastFailure: { current: string | null }) {
  if (probe.failure === lastFailure.current) return;
  lastFailure.current = probe.failure;
  if (!probe.failure || !expected) return;
  clientLog.warn("computer surface check failed", {
    // An allow-listed client source, so the ops event is accepted for everyone.
    source: "client.diagnostic",
    surface,
    failureType: "hivra_surface_metadata_unavailable",
    origin,
    reason: probe.failure,
  });
}

function firstAccess(key: string, token: string, probe: RuntimeProbe, now: number): SurfaceAccess {
  return {
    key,
    token,
    status: probe.status,
    bootId: probe.bootId,
    agentKind: probe.agentKind,
    generation: probe.status === "ready" ? 1 : 0,
    waitingSince: probe.status === "starting" ? now : null,
    unreachableSince: null,
  };
}

/** The next state after a background re-probe; the same object when nothing changes. */
function advance(previous: SurfaceAccess, probe: RuntimeProbe, now: number): SurfaceAccess {
  const agentKind = probe.agentKind ?? previous.agentKind;
  const signIn = (): SurfaceAccess => ({
    ...previous,
    status: "ready",
    bootId: probe.bootId,
    agentKind,
    generation: previous.generation + 1,
    waitingSince: null,
    unreachableSince: null,
  });
  const wait = (): SurfaceAccess => ({
    ...previous,
    status: "starting",
    bootId: probe.bootId,
    agentKind,
    waitingSince: now,
    unreachableSince: null,
  });

  switch (previous.status) {
    case "ready":
      // A native interface that reports itself down is showing its 503 in the
      // frame, whatever the bootId says (older gateways have none): wait for
      // it again, then sign in afresh.
      if (probe.status === "starting") return wait();
      // Otherwise only a different sign-in epoch invalidates the frame's
      // session. A failed probe (network blip, gateway mid-restart) or an
      // unchanged bootId (an ordinary restart keeps its saved sign-ins) leaves
      // the loaded surface and its own reconnect alone. A bootId that appears
      // (update from a gateway that kept sign-ins in memory) or disappears
      // (rollback to one) means they were lost too; a gateway that never had
      // one never reloads.
      if (probe.status !== "ready" || probe.bootId === previous.bootId) return previous;
      return signIn();
    case "starting":
    case "stalled": {
      if (probe.status === "ready") return signIn();
      if (probe.status === "upgrade-required") {
        return { ...previous, status: "upgrade-required", bootId: null, agentKind, waitingSince: null, unreachableSince: null };
      }
      // A gateway restart takes seconds. One that stays unreachable is
      // reported as unreachable, not as an interface that is still starting.
      const unreachableSince = probe.status === "unavailable" ? previous.unreachableSince ?? now : null;
      if (unreachableSince !== null && now - unreachableSince >= SURFACE_UNREACHABLE_GRACE_MS) {
        return { ...previous, status: "unavailable", waitingSince: null, unreachableSince: null };
      }
      // Never claim progress indefinitely. Past the limit the wait is reported
      // as failed (a crash-looping start keeps answering "not ready"), and a
      // later ready answer still opens the surface.
      const overdue = previous.waitingSince !== null && now - previous.waitingSince >= SURFACE_NATIVE_START_LIMIT_MS;
      const status = previous.status === "stalled" || overdue ? "stalled" : "starting";
      if (status === previous.status && unreachableSince === previous.unreachableSince) return previous;
      return { ...previous, status, agentKind, unreachableSince };
    }
    default:
      // No frame on screen (unreachable, outdated gateway): a failed probe
      // keeps the current message, and any successful answer moves on.
      if (probe.status === "unavailable" || probe.status === previous.status) return previous;
      if (probe.status === "ready") return signIn();
      if (probe.status === "starting") return wait();
      return { ...previous, status: probe.status, bootId: null, agentKind, waitingSince: null, unreachableSince: null };
  }
}

const AGENT_KIND_START_NAMES: Readonly<Record<string, string>> = {
  "deepseek-harness": "DeepSeek",
  openbot: "OpenBot",
  nuphos: "Nuphos",
  openclaw: "OpenClaw",
  "agent-zero": "Agent Zero",
  aeon: "Aeon",
  hermes: "Hermes",
};

/** Status copy while a runtime starts its own interface, and once it has not. */
export function nativeStartCopy(agentKind: string | null, displayName?: string | null) {
  const trimmedDisplay = typeof displayName === "string" ? displayName.trim() : "";
  const name = agentKind === "deepseek-harness"
    ? "DeepSeek"
    : trimmedDisplay || (agentKind ? AGENT_KIND_START_NAMES[agentKind] ?? null : null);
  return {
    starting: {
      title: `Starting ${name ?? "the agent"}…`,
      detail: `${name ?? "The agent"} is still starting on this computer. It opens here as soon as it’s ready.`,
    },
    stalled: {
      title: `${name ?? "The agent"} hasn’t started`,
      detail: `${name ?? "The agent"} didn’t finish starting on this computer. Check its status in Manage, then try again.`,
    },
  };
}

function cachedReadyAccess(
  metadataCache: SurfaceMetadataCache | null,
  metadataUrl: string,
  token: string | null,
  pathname: string,
  surface: string,
  probeKey: string,
): { access: SurfaceAccess; fetchedAt: number } | null {
  if (!metadataCache?.peek || !metadataUrl || !token) return null;
  const cached = metadataCache.peek(metadataUrl, token);
  if (!cached) return null;
  const probe = classifyMetadata(cached, pathname);
  if (probe.status !== "ready") return null;
  // Gateway-owned entry paths (/app/, /openbot/, /nuphos/, catalog-app) still
  // verify their entry route after /api/meta before bootstrapping the frame.
  if (entryProbePathFor(pathname, probe.agentKind, surface) !== null) return null;
  return { access: firstAccess(probeKey, token, probe, cached.fetchedAt), fetchedAt: cached.fetchedAt };
}

export function useSurfaceBootstrap({ url, token, active = true, recheck = 0, metadataCache = null, surface = "computer-surface", expected = true }: {
  url: string;
  token: string | null;
  active?: boolean;
  /** Changing this re-checks the gateway at once (e.g. right after it restarted). */
  recheck?: number;
  /** The page's shared first check of this computer (see SurfaceMetadataCache). */
  metadataCache?: SurfaceMetadataCache | null;
  /** Which surface this is, for diagnostics (the ops event's `surface` field). */
  surface?: string;
  /** False when this agent kind may legitimately not ship this surface: a failed check never becomes an ops event. */
  expected?: boolean;
}) {
  const endpoints = surfaceEndpoints(url);
  const origin = endpoints?.origin ?? "";
  const metadataUrl = endpoints?.metadataUrl ?? "";
  const bootstrapUrl = endpoints?.bootstrapUrl ?? "";
  const destination = endpoints?.destination ?? "";
  const pathname = endpoints?.pathname ?? "";
  const formRef = useRef<HTMLFormElement>(null);
  const lastProbeAt = useRef(0);
  const lastRecheckRef = useRef(recheck);
  const lastFailure = useRef<string | null>(null);
  const [probeVersion, setProbeVersion] = useState(0);
  const probeKey = `${metadataUrl}|${pathname}|${surface}:${probeVersion}`;
  const [initialWarm] = useState(() =>
    cachedReadyAccess(metadataCache, metadataUrl, token, pathname, surface, probeKey),
  );
  const [access, setAccess] = useState<SurfaceAccess | null>(() => initialWarm?.access ?? null);
  const hasCreds = Boolean(metadataUrl && token);
  const accessKey = hasCreds ? `${probeKey}|${token}` : "";
  const [prevAccessKey, setPrevAccessKey] = useState(accessKey);
  const [resetVersion, setResetVersion] = useState(0);
  if (prevAccessKey !== accessKey) {
    setPrevAccessKey(accessKey);
    setAccess(null);
    setResetVersion((version) => version + 1);
  }
  const initialWarmRef = useRef<{ key: string; cache: SurfaceMetadataCache | null; fetchedAt: number } | null>(
    initialWarm ? { key: accessKey, cache: metadataCache, fetchedAt: initialWarm.fetchedAt } : null,
  );
  const current = access?.key === probeKey && access.token === token ? access : null;
  const status: SurfaceAccessStatus = !metadataUrl || !token ? "unavailable" : current?.status ?? "checking";
  const generation = current?.generation ?? 0;
  const currentBootId = current?.bootId ?? null;
  const bootIdRef = useRef<string | null>(null);
  useEffect(() => {
    bootIdRef.current = currentBootId;
  }, [currentBootId]);

  // First check for this surface, token and explicit retry. The page's shared
  // check answers it when there is one; "Try again" (probeVersion) asks afresh.
  useEffect(() => {
    if (!metadataUrl || !token) {
      initialWarmRef.current = null;
      return;
    }
    if (
      probeVersion === 0
      && resetVersion === 0
      && initialWarmRef.current?.key === accessKey
      && initialWarmRef.current.cache === metadataCache
    ) {
      // If the cache entry aged out or was invalidated between render and effect,
      // leave lastProbeAt unseeded (0) so the background effect runs one advance()
      // check instead of launching a parallel read() that could race firstAccess().
      const stillFresh = metadataCache?.peek?.(metadataUrl, token) !== null;
      lastProbeAt.current = Math.max(
        lastProbeAt.current,
        stillFresh ? initialWarmRef.current.fetchedAt : 0,
      );
      return;
    }
    initialWarmRef.current = null;
    const controller = new AbortController();
    const answer = metadataCache
      ? metadataCache.read(metadataUrl, token, probeVersion > 0)
      : fetchMetadata(metadataUrl, controller.signal);
    void answer.then(async (result) => {
      if (controller.signal.aborted) return;
      let probe = classifyMetadata(result, pathname);
      const entryPath = entryProbePathFor(pathname, probe.agentKind, surface);
      if (probe.status === "ready" && entryPath) {
        probe = await refineEntryProbe(probe, origin, entryPath, token, controller.signal);
        if (controller.signal.aborted) return;
      }
      const now = Date.now();
      lastProbeAt.current = now;
      reportProbe(probe, origin, surface, expected, lastFailure);
      setAccess((previous) =>
        previous && previous.key === probeKey && previous.token === token
          ? advance(previous, probe, now)
          : firstAccess(probeKey, token, probe, now),
      );
    });
    return () => controller.abort();
  }, [accessKey, expected, metadataCache, metadataUrl, origin, pathname, probeKey, probeVersion, resetVersion, surface, token]);

  // Each generation signs its own, newly mounted frame in (hosts key the
  // iframe on it). The bearer only ever travels in this POST body.
  useEffect(() => {
    if (status !== "ready" || generation < 1 || !bootstrapUrl || !destination || !token) return;
    formRef.current?.requestSubmit();
  }, [status, generation, bootstrapUrl, destination, token]);

  const currentAgentKind = current?.agentKind ?? null;

  // Background re-checks while mounted and active.
  useEffect(() => {
    if (!metadataUrl || !token || !active || status === "checking") return;
    // Once an entry-gated surface (/app/, /openbot/, /nuphos/) has stalled past
    // the start limit, stop background polling: hitting the entry path every 30 s
    // would bump agentAppLastUsedAt and block idle sleep, and /api/meta alone
    // cannot prove the app started. The user's "Try again" button re-checks both.
    if (status === "stalled" && entryProbePathFor(pathname, currentAgentKind, surface) !== null) return;
    let disposed = false;
    let inFlight: AbortController | null = null;
    let again = false;
    let attempt = 0;
    let retry: number | undefined;
    // Waiting for a runtime or for an unreachable gateway: keep asking with
    // backoff. An outdated gateway needs an update first and a failed start
    // needs attention, so those are left to the regular checks.
    const unsettled = status === "starting" || status === "unavailable";
    const probe = () => {
      if (disposed) return;
      if (inFlight) { again = true; return; }
      window.clearTimeout(retry);
      const controller = new AbortController();
      inFlight = controller;
      void probeRuntime(metadataUrl, pathname, controller.signal).then(async (metaProbe) => {
        if (disposed) return;
        // Never touch /app/, /openbot/, or /nuphos/ on routine 30 s checks of an
        // already-loaded frame: server.js counts entry hits as user activity,
        // which would prevent idle sleep. Only verify entry readiness while
        // unsettled or when bootId changed and a re-sign-in is about to happen.
        const entryPath = entryProbePathFor(pathname, metaProbe.agentKind, surface);
        const shouldCheckEntry = metaProbe.status === "ready"
          && entryPath !== null
          && (status === "starting" || status === "unavailable" || (status === "ready" && metaProbe.bootId !== bootIdRef.current));
        const result = shouldCheckEntry
          ? await refineEntryProbe(metaProbe, origin, entryPath, token, controller.signal)
          : metaProbe;
        if (disposed) return;
        const now = Date.now();
        lastProbeAt.current = now;
        reportProbe(result, origin, surface, expected, lastFailure);
        setAccess((previous) => previous && previous.key === probeKey && previous.token === token
          ? advance(previous, result, now) : previous);
        // A failed probe on a loaded frame is often a gateway mid-restart:
        // look again soon so a changed bootId is seen in seconds, not 30 s.
        if (unsettled || result.status === "unavailable") {
          const backoff = status === "starting" || result.status === "starting"
            ? SURFACE_STARTING_BACKOFF_MS
            : SURFACE_RETRY_BACKOFF_MS;
          const delay = backoff[Math.min(attempt, backoff.length - 1)];
          attempt += 1;
          retry = window.setTimeout(() => { if (document.visibilityState !== "hidden") probe(); }, delay);
        } else {
          attempt = 0;
        }
      }).finally(() => {
        if (inFlight === controller) inFlight = null;
        if (again && !disposed) { again = false; probe(); }
      });
    };
    const probeUnlessRecent = () => {
      if (Date.now() - lastProbeAt.current >= EVENT_PROBE_THROTTLE_MS) probe();
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (unsettled) probe();
      else probeUnlessRecent();
    };
    window.addEventListener("focus", probeUnlessRecent);
    // Not throttled: the probe just before going offline may have failed.
    window.addEventListener("online", probe);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "hidden") probe();
    }, SURFACE_RECHECK_INTERVAL_MS);
    // (Re)activation, e.g. a retained terminal's tab selected again, is when a
    // restart that happened out of view shows up. Right after a probe settled
    // this surface, an unsettled one just starts its backoff instead.
    const isExplicitRecheck = lastRecheckRef.current !== recheck;
    lastRecheckRef.current = recheck;
    if (isExplicitRecheck || Date.now() - lastProbeAt.current >= EVENT_PROBE_THROTTLE_MS) probe();
    else if (unsettled) {
      const initialBackoff = status === "starting" ? SURFACE_STARTING_BACKOFF_MS : SURFACE_RETRY_BACKOFF_MS;
      retry = window.setTimeout(() => { if (document.visibilityState !== "hidden") probe(); }, initialBackoff[0]);
      attempt = 1;
    }
    return () => {
      disposed = true;
      window.removeEventListener("focus", probeUnlessRecent);
      window.removeEventListener("online", probe);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(interval);
      window.clearTimeout(retry);
      inFlight?.abort();
    };
    // recheck is a trigger: re-running this effect probes at once (above).
  }, [active, currentAgentKind, expected, metadataUrl, origin, pathname, probeKey, recheck, status, surface, token]);

  const agentKind = current?.agentKind ?? null;
  const copy = nativeStartCopy(agentKind);
  return {
    status,
    agentKind,
    /** Key for the surface's iframe: a new frame for every sign-in. */
    generation,
    starting: copy.starting,
    stalled: copy.stalled,
    origin,
    bootstrapUrl,
    destination,
    formRef,
    retry: () => setProbeVersion((version) => version + 1),
  };
}
