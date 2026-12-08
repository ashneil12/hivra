import net from "node:net";
import { NextRequest } from "next/server";

import { trustedClientAddressHeader } from "@/lib/infrastructure/trusted-client-address";

const DEFAULT_MIN_IN_FLIGHT_MS = 10 * 60_000;
let nextReservationToken = 0;

type RateLimitRecord = {
  count: number;
  lastReset: number;
  windowMs?: number;
  /** Active reserved slots mapped from reservation token to expiry epoch ms. */
  inFlightSlots?: Map<number, number>;
  /** Failed reserved runs since failureWindowStart. */
  failures?: number;
  failureWindowStart?: number;
};

function pruneExpiredInFlight(record: RateLimitRecord, now: number): number {
  const slots = record.inFlightSlots;
  if (!slots || slots.size === 0) return 0;
  let pruned = 0;
  for (const [token, expiresAt] of slots) {
    if (expiresAt <= now) {
      slots.delete(token);
      pruned += 1;
    }
  }
  if (pruned > 0) {
    record.count = Math.max(0, record.count - pruned);
  }
  return pruned;
}

// In-memory store. Every serverless instance, and every cold start, has its own
// copy, so a limit here is a brake on a burst that lands on one instance and
// not a cap on the whole app: the real ceiling is the limit times the number of
// live instances, and it resets when an instance restarts. Do not make it the
// only control in front of money, a credential check or a data-changing action;
// put a database constraint or a provider-side rule behind it. Self-host runs as
// one long-lived process, where the same code is an effective limit.
//
// There is no shared store in this repo (no Redis or KV dependency, and no
// counter table or function in the migrations), so a global limit would need a
// new migration and a new dependency on the hot path of every limited route.
const MAX_STORE_ENTRIES = 50_000;
const store = new Map<string, RateLimitRecord>();

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_STORE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export interface RateLimitConfig {
  limit: number;
  windowMs: number;
  /** Maximum duration an unsettled reservation remains in-flight before expiring. */
  maxInFlightMs?: number;
}

export type RateLimitResult =
  | { success: true }
  | { success: false; retryAfterMs: number };

function retryAfterMs(record: RateLimitRecord, config: RateLimitConfig, now: number): number {
  return Math.max(0, record.lastReset + config.windowMs - now);
}

/**
 * Basic fixed-window rate limiter. A refusal says how long until the window
 * resets, so callers can send an honest Retry-After.
 */
export function enforceRateLimit(identifier: string, config: RateLimitConfig): RateLimitResult {
  const now = Date.now();
  const record = store.get(identifier);

  if (!record || now - record.lastReset > config.windowMs) {
    // Reset or initial
    setBoundedMapEntry(store, identifier, { count: 1, lastReset: now });
    return { success: true };
  }

  if (record.count >= config.limit) {
    return { success: false, retryAfterMs: retryAfterMs(record, config, now) };
  }

  record.count += 1;
  store.set(identifier, record);
  return { success: true };
}

export interface ReservationRateLimitConfig extends RateLimitConfig {
  /**
   * Failed runs allowed per window before the next run must wait. A failure
   * gives its slot back so a fixed cause can be retried at once, but the work
   * still costs something (an SSH connection to someone's server), so repeated
   * failures are capped separately.
   */
  failureLimit?: number;
}

export type RateLimitRefusalReason = "in_flight" | "recent_success" | "repeated_failures";

export type RateLimitReservation =
  | {
      success: true;
      /** Ends the reserved run. A failed run gives its slot back (and counts
       * toward the failure cap); a successful one keeps it, and the window
       * restarts from the success. Idempotent. */
      settle: (outcome: "succeeded" | "failed") => void;
    }
  | { success: false; retryAfterMs: number; inFlight: boolean; reason: RateLimitRefusalReason };

/**
 * A fixed-window limit that counts only work that is still running or that
 * succeeded. The slot is taken when the work starts, so concurrent attempts
 * are refused, and returned if the work fails, so a person who fixes the cause
 * can try again straight away. A success holds the slot for a full window
 * from the moment it succeeded. With failureLimit, that many failures in a
 * window also make the next run wait.
 */
export function reserveRateLimit(identifier: string, config: ReservationRateLimitConfig): RateLimitReservation {
  const now = Date.now();
  let record = store.get(identifier);
  if (record) {
    pruneExpiredInFlight(record, now);
  }
  if (!record || now - record.lastReset > config.windowMs) {
    // Runs still within their in-flight lease carry across a window rollover so
    // a rollover never admits a concurrent second run, while expired leases are
    // pruned above so an aborted caller cannot deadlock the key.
    const activeSlots = record?.inFlightSlots && record.inFlightSlots.size > 0 ? record.inFlightSlots : undefined;
    record = {
      count: activeSlots?.size ?? 0,
      lastReset: now,
      windowMs: config.windowMs,
      inFlightSlots: activeSlots,
      failures: record?.failures,
      failureWindowStart: record?.failureWindowStart,
    };
    store.set(identifier, record);
  }
  if (record.count >= config.limit) {
    const inFlight = (record.inFlightSlots?.size ?? 0) > 0;
    return {
      success: false,
      retryAfterMs: retryAfterMs(record, config, now),
      inFlight,
      reason: inFlight ? "in_flight" : "recent_success",
    };
  }
  if (config.failureLimit !== undefined && record.failureWindowStart !== undefined) {
    if (now - record.failureWindowStart > config.windowMs) {
      record.failures = 0;
      record.failureWindowStart = undefined;
    } else if ((record.failures ?? 0) >= config.failureLimit) {
      return {
        success: false,
        retryAfterMs: Math.max(0, record.failureWindowStart + config.windowMs - now),
        inFlight: false,
        reason: "repeated_failures",
      };
    }
  }

  const maxInFlightMs =
    config.maxInFlightMs !== undefined && Number.isFinite(config.maxInFlightMs) && config.maxInFlightMs > 0
      ? config.maxInFlightMs
      : Math.max(config.windowMs * 2, DEFAULT_MIN_IN_FLIGHT_MS);
  const slotToken = ++nextReservationToken;
  if (!record.inFlightSlots) {
    record.inFlightSlots = new Map();
  }
  record.inFlightSlots.set(slotToken, now + maxInFlightMs);
  record.count += 1;
  let settled = false;
  return {
    success: true,
    settle: (outcome) => {
      if (settled) return;
      settled = true;
      const current = store.get(identifier);
      if (!current) return;
      const settledAt = Date.now();
      pruneExpiredInFlight(current, settledAt);
      const wasActive = Boolean(current.inFlightSlots?.delete(slotToken));
      if (outcome === "succeeded") {
        current.lastReset = settledAt;
        current.failures = 0;
        current.failureWindowStart = undefined;
        if (!wasActive) {
          current.count += 1;
        }
        return;
      }
      if (wasActive) {
        current.count = Math.max(0, current.count - 1);
      }
      if (current.failureWindowStart === undefined || settledAt - current.failureWindowStart > config.windowMs) {
        current.failures = 0;
        current.failureWindowStart = settledAt;
      }
      current.failures = (current.failures ?? 0) + 1;
    },
  };
}

type FailureBudgetRecord = {
  /** Attempts counted since the last quiet stretch. */
  attempts: number;
  /** When the most recent attempt was counted. */
  lastAttemptAt: number;
  /** Lockouts since the budget last went quiet. */
  lockouts: number;
  /** Attempts are refused until this time. */
  lockedUntil: number;
};

const failureBudgetStore = new Map<string, FailureBudgetRecord>();

export interface FailureBudgetConfig {
  /** Attempts allowed before a lockout starts. */
  maxAttempts: number;
  /** A gap this long with no counted attempt forgets the attempts so far. The first lockout lasts this long. */
  windowMs: number;
  /** Longest lockout. Each repeat lockout doubles the one before, up to this. */
  maxLockoutMs: number;
}

/**
 * A budget for guessing one secret, keyed on the account being guessed, not on
 * the caller: a caller can choose what address it presents. Each attempt is
 * counted when it starts, so attempts that overlap cannot all get past the limit.
 * Once `maxAttempts` are counted, attempts are refused until a lockout ends. Each
 * repeat lockout doubles, up to `maxLockoutMs`. A caller that succeeds clears the
 * budget with resetFailureBudget, so only unsuccessful attempts build up.
 *
 * Quiet time ends the build-up: `windowMs` with no counted attempt forgets the
 * attempts so far, and an hour without a lockout starts the backoff again.
 */
export function reserveFailureBudget(identifier: string, config: FailureBudgetConfig): RateLimitResult {
  const now = Date.now();
  const record: FailureBudgetRecord = failureBudgetStore.get(identifier) ?? {
    attempts: 0,
    lastAttemptAt: now,
    lockouts: 0,
    lockedUntil: 0,
  };
  if (now < record.lockedUntil) {
    return { success: false, retryAfterMs: record.lockedUntil - now };
  }
  if (now - record.lastAttemptAt > config.windowMs) {
    record.attempts = 0;
  }
  if (record.lockouts > 0 && now - record.lockedUntil > config.maxLockoutMs) {
    record.lockouts = 0;
  }
  record.attempts += 1;
  record.lastAttemptAt = now;
  if (record.attempts >= config.maxAttempts) {
    record.lockouts += 1;
    record.attempts = 0;
    record.lockedUntil = now + Math.min(config.windowMs * 2 ** (record.lockouts - 1), config.maxLockoutMs);
  }
  setBoundedMapEntry(failureBudgetStore, identifier, record);
  return { success: true };
}

/** Clears a failure budget after a successful attempt. */
export function resetRateLimitStoreForTest(): void {
  store.clear();
  failureBudgetStore.clear();
}

export function resetFailureBudget(identifier: string): void {
  failureBudgetStore.delete(identifier);
}

/**
 * Parses the RIGHTMOST entry of an address header. A proxy appends the address
 * it saw to the end of the list, so only the last entry was written by the
 * proxy nearest to us; everything to its left came from further out, and a
 * client can put anything there. An invalid last entry is "no address": we
 * never walk left to a client-supplied one.
 */
function parseRightmostIp(rawValue: string | null): string | null {
  if (!rawValue) {
    return null;
  }

  const entries = rawValue.split(",");
  let candidate = entries[entries.length - 1]?.trim() ?? "";
  if (!candidate) {
    return null;
  }

  // RFC 7239 Forwarded header directives are semicolon-separated (e.g. for=192.0.2.60;proto=https;by=...).
  if (candidate.includes(";")) {
    const directives = candidate.split(";").map((part) => part.trim());
    const forDirective = directives.find((part) => part.toLowerCase().startsWith("for="));
    if (forDirective) {
      candidate = forDirective.slice(4).trim();
    } else {
      candidate = directives[0] ?? "";
    }
  } else if (candidate.toLowerCase().startsWith("for=")) {
    candidate = candidate.slice(4).trim();
  }

  if (candidate.startsWith('"') && candidate.endsWith('"')) {
    candidate = candidate.slice(1, -1).trim();
  }

  if (candidate.startsWith("[") && candidate.includes("]")) {
    candidate = candidate.slice(1, candidate.indexOf("]")).trim();
  } else if (candidate.includes(":") && net.isIP(candidate) === 0) {
    const colonIdx = candidate.lastIndexOf(":");
    const portPart = colonIdx >= 0 ? candidate.slice(colonIdx + 1) : "";
    const withoutPort = colonIdx > 0 && portPart.length > 0 && /^\d+$/.test(portPart) ? candidate.slice(0, colonIdx) : candidate;
    if (net.isIP(withoutPort) === 4) {
      candidate = withoutPort;
    }
  }

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(candidate);
  if (mapped && net.isIP(mapped[1]) === 4) {
    candidate = mapped[1];
  }

  return net.isIP(candidate) ? candidate : null;
}

const NO_ADDRESS = "127.0.0.1";

/**
 * The calling machine's address, for rate-limit keys and checkout metadata.
 *
 * Reads only headers the hosting platform writes, never one a client can
 * choose:
 * - On Vercel: `x-vercel-forwarded-for`, then `x-real-ip`, then
 *   `x-forwarded-for`. Vercel overwrites all three on every request with the
 *   address that connected to it.
 * - Self-hosted with HIVRA_TRUSTED_CLIENT_ADDRESS_HEADER: that header only
 *   (the same setting the server-enrollment card trusts).
 * - Otherwise: the rightmost `x-forwarded-for` hop. Next does not add a hop from
 *   the socket, so this is only trustworthy when the proxy in front overwrites
 *   or appends the header. Where it does neither, the caller chooses the value.
 * A list keeps only its rightmost hop. With no usable address the key is the
 * shared NO_ADDRESS bucket, never a guess from another header.
 *
 * `cf-connecting-ip` is never read. Neither Canary nor production is behind
 * Cloudflare, and on a direct request anyone can send it, which let a caller
 * pick a fresh rate-limit key per request. If a deployment is ever put behind
 * a Cloudflare proxy, name the header in HIVRA_TRUSTED_CLIENT_ADDRESS_HEADER
 * only if the origin accepts nothing but Cloudflare's edges.
 */
export function getIP(req: NextRequest | Request, env: Record<string, string | undefined> = process.env): string {
  if (env.VERCEL === "1") {
    return (
      parseRightmostIp(req.headers.get("x-vercel-forwarded-for")) ??
      parseRightmostIp(req.headers.get("x-real-ip")) ??
      parseRightmostIp(req.headers.get("x-forwarded-for")) ??
      NO_ADDRESS
    );
  }

  const configuredHeader = trustedClientAddressHeader(env);
  return parseRightmostIp(req.headers.get(configuredHeader ?? "x-forwarded-for")) ?? NO_ADDRESS;
}

// Periodic cleanup to prevent Memory Leaks in longer-living Node containers
if (typeof setInterval !== "undefined") {
  const interval = setInterval(() => {
    const now = Date.now();
    for (const [key, record] of Array.from(store.entries())) {
      pruneExpiredInFlight(record, now);
      const activeInFlight = record.inFlightSlots?.size ?? 0;
      const lastUpdate = Math.max(record.lastReset, record.failureWindowStart ?? 0);
      const retentionMs = Math.max(60 * 60 * 1000, record.windowMs ?? 0);
      if (activeInFlight === 0 && now - lastUpdate > retentionMs) {
        store.delete(key);
      }
    }
    for (const [key, record] of Array.from(failureBudgetStore.entries())) {
      // An hour with no counted attempt and no lockout in force ends the backoff.
      if (now - Math.max(record.lastAttemptAt, record.lockedUntil) > 60 * 60 * 1000) {
        failureBudgetStore.delete(key);
      }
    }
  }, 10 * 60 * 1000);
  
  if (interval.unref) {
    interval.unref();
  }
}
