import { mkdir, rm } from "node:fs/promises";
import { installNavigationRouteGuard, installPageNavigationWatchdog } from "../navigation-guard.js";
import { join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import type { BrowserContext, Page } from "playwright";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { cookieHost, type PlaywrightCookie } from "../cookies/parse.js";
import { assertCanSandbox, CHROMIUM_COMMON_ARGS, diskCacheArg, resolveChromiumExecutable } from "../browser/chromium.js";

interface Session {
  session_id: string;
  identity: string;
  page: Page;
  created_at: number;
  last_used_at: number;
}

// One persistent context per identity. Multiple sessions can share an identity
// (each gets its own Page within the same context) — matches the prompt's
// "One persistent context per named identity" requirement.
//
// Persistent context locks the userDataDir, so two SessionManager processes
// pointing at the same identity will conflict. That's intentional — we run one
// sidecar per VM.
// SCRIPTURE_ANCHOR: session-stewards | 1 Peter 4:10 | Verse: As each has received a gift, employ it in serving one another as good managers of grace.
const MAX_ACTIVE_SESSIONS = 16;
const IDLE_SESSION_TTL_MS = 15 * 60 * 1000;
const IDLE_REAP_INTERVAL_MS = 60 * 1000;

export class SessionManager {
  private contexts = new Map<string, BrowserContext>();
  // Launches still in progress, keyed by identity. Concurrent starts for one
  // identity share the launch; without this each would launch Chromium on the
  // same userDataDir and the second one's lock cleanup would break the first.
  private launching = new Map<string, Promise<BrowserContext>>();
  private resetting = new Map<string, Promise<void>>();
  private resetGeneration = new Map<string, number>();
  private contextLastUsed = new Map<string, number>();
  private pendingStarts = 0;
  private shuttingDown = false;
  private sessions = new Map<string, Session>();
  private reapTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.reapTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, IDLE_REAP_INTERVAL_MS);
    this.reapTimer.unref?.();
  }

  private async reapIdleSessions(): Promise<void> {
    const cutoff = Date.now() - IDLE_SESSION_TTL_MS;
    for (const [session_id, session] of [...this.sessions.entries()]) {
      if (session.last_used_at < cutoff) {
        this.logger.info({ session_id, identity: session.identity }, "reaping idle browser session");
        await this.end(session_id, { force: true }).catch(() => {});
      }
    }
    const activeIdentities = new Set([...this.sessions.values()].map((s) => s.identity));
    for (const [identity, ctx] of [...this.contexts.entries()]) {
      if (activeIdentities.has(identity) || this.resetting.has(identity)) continue;
      const lastUsed = this.contextLastUsed.get(identity) ?? 0;
      if (lastUsed < cutoff) {
        this.contexts.delete(identity);
        this.contextLastUsed.delete(identity);
        this.logger.info({ identity }, "reaping idle browser context");
        await ctx.close().catch(() => {});
      }
    }
  }

  activeCount(): number {
    return this.sessions.size;
  }

  contextCount(): number {
    return this.contexts.size;
  }

  async start(identity: string): Promise<{ session_id: string }> {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(identity)) {
      throw new Error("identity must match /^[a-z0-9][a-z0-9_-]{0,63}$/i");
    }
    if (this.shuttingDown) {
      throw new Error("session manager is shutting down");
    }
    if (this.sessions.size + this.pendingStarts >= MAX_ACTIVE_SESSIONS) {
      await this.reapIdleSessions();
      if (this.sessions.size + this.pendingStarts >= MAX_ACTIVE_SESSIONS) {
        throw new Error(`Too many active browser sessions (max ${MAX_ACTIVE_SESSIONS})`);
      }
    }

    this.pendingStarts += 1;
    try {
      while (this.resetting.has(identity)) {
        await this.resetting.get(identity)?.catch(() => {});
      }
      if (this.shuttingDown) {
        throw new Error("session manager is shutting down");
      }
      const genBefore = this.resetGeneration.get(identity) ?? 0;
      const ctx = await this.getOrCreateContext(identity);
      const page = await ctx.newPage();
      if (this.shuttingDown || (this.resetGeneration.get(identity) ?? 0) !== genBefore) {
        await page.close().catch(() => {});
        throw new Error("identity reset during session start");
      }
      installPageNavigationWatchdog(page);
      page.setDefaultNavigationTimeout(this.config.DEFAULT_NAVIGATION_TIMEOUT_MS);
      page.setDefaultTimeout(this.config.DEFAULT_ACTION_TIMEOUT_MS);

      const session_id = randomBytes(16).toString("hex");
      const now = Date.now();
      this.contextLastUsed.set(identity, now);
      this.sessions.set(session_id, {
        session_id,
        identity,
        page,
        created_at: now,
        last_used_at: now,
      });
      if (typeof page.on === "function") {
        page.on("close", () => {
          this.sessions.delete(session_id);
        });
      }
      return { session_id };
    } finally {
      this.pendingStarts -= 1;
    }
  }

  async end(session_id: string, opts?: { force?: boolean }): Promise<void> {
    const s = this.sessions.get(session_id);
    if (!s) return;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        s.page.close(),
        new Promise<never>((_res, rej) => {
          closeTimer = setTimeout(() => rej(new Error("page close timed out")), 5_000);
          closeTimer.unref?.();
        }),
      ]);
      this.sessions.delete(session_id);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message, session_id }, "page close failed");
      const alreadyClosed = typeof s.page.isClosed === "function" && s.page.isClosed();
      if (opts?.force || alreadyClosed) {
        this.sessions.delete(session_id);
      }
      throw err;
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
  }

  get(session_id: string): Session | undefined {
    const s = this.sessions.get(session_id);
    if (s) {
      const now = Date.now();
      s.last_used_at = now;
      this.contextLastUsed.set(s.identity, now);
    }
    return s;
  }

  /**
   * Import cookies into an identity's persistent context — the same context the
   * agent drives over CDP and the user watches over noVNC, so this logs that
   * browser into the user's accounts. addCookies() writes through to the
   * persistent userDataDir, so the login survives restarts. Values are never
   * logged.
   */
  async importCookies(
    identity: string,
    cookies: PlaywrightCookie[],
  ): Promise<{ imported: number; skipped: number; domains: string[] }> {
    if (!cookies.length) throw new Error("no cookies to import");
    const { ctx, release } = await this.resolveCookieTarget(identity);
    try {
      // addCookies is atomic: if ANY single cookie is malformed the whole call
      // throws ("Invalid cookie fields"). Try the fast bulk path first, then fall
      // back to per-cookie writes so a few unparseable cookies from a big "export
      // all" don't sink the entire import — we salvage every good one.
      let imported = 0;
      const importedCookies: PlaywrightCookie[] = [];
      try {
        await ctx.addCookies(cookies);
        imported = cookies.length;
        importedCookies.push(...cookies);
      } catch (bulkErr) {
        this.logger.warn(
          { identity, reason: (bulkErr as Error).message?.slice(0, 160) },
          "bulk cookie import failed; retrying per-cookie",
        );
        for (const c of cookies) {
          try {
            await ctx.addCookies([c]);
            imported += 1;
            importedCookies.push(c);
          } catch (err) {
            this.logger.warn(
              {
                identity,
                name: c.name,
                host: cookieHost(c),
                reason: (err as Error).message?.slice(0, 120),
              },
              "cookie skipped",
            );
          }
        }
      }

      const skipped = cookies.length - imported;
      const domains = [...new Set(importedCookies.map(cookieHost).filter(Boolean))].sort();
      this.logger.info({ identity, imported, skipped, domains }, "cookies imported");
      return { imported, skipped, domains };
    } finally {
      await release();
    }
  }

  /**
   * Pick the browser context that cookies should be written to — i.e. the one
   * the AGENT actually drives and the user watches over noVNC.
   *
   * In CDP mode (AGENT_CDP_ENABLED) that is the long-lived Chrome started by
   * docker/cdp-proxy.mjs on the "cdp" profile, NOT a SessionManager context: the
   * Vex toolset is suppressed in CDP mode, and a second Chromium can't even open
   * the "cdp" profile while that Chrome holds its SingletonLock. So we connect
   * over CDP to the running Chrome and write to its default context. Closing the
   * returned browser only disconnects our CDP client — the agent's Chrome (which
   * Playwright did not launch here) keeps running.
   *
   * Outside CDP mode we fall back to the identity's own persistent context.
   */
  private async resolveCookieTarget(
    identity: string,
  ): Promise<{ ctx: BrowserContext; release: () => Promise<void> }> {
    if (/^(1|true|yes|on)$/i.test(process.env.AGENT_CDP_ENABLED ?? "")) {
      const port = Number(process.env.AGENT_CDP_PORT || 9223);
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const ctx = browser.contexts()[0];
      if (!ctx) {
        await browser.close().catch(() => {});
        throw new Error("agent CDP browser has no context to import into");
      }
      return { ctx, release: () => browser.close().catch(() => {}) };
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(identity)) {
      throw new Error("identity must match /^[a-z0-9][a-z0-9_-]{0,63}$/i");
    }
    const ctx = await this.getOrCreateContext(identity);
    return { ctx, release: async () => {} };
  }

  // Wipe an identity's persistent context. Used by `flows/logout.yaml`.
  async resetIdentity(identity: string): Promise<void> {
    const existingReset = this.resetting.get(identity);
    if (existingReset) {
      await existingReset;
      return;
    }
    const runReset = (async () => {
      this.resetGeneration.set(identity, (this.resetGeneration.get(identity) ?? 0) + 1);
      while (this.launching.has(identity)) {
        await this.launching.get(identity)?.catch(() => {});
      }
      const ctx = this.contexts.get(identity);
      this.contexts.delete(identity);
      this.contextLastUsed.delete(identity);
      const ownedSessionIds = [...this.sessions]
        .filter(([, s]) => s.identity === identity)
        .map(([id]) => id);
      for (const id of ownedSessionIds) {
        const s = this.sessions.get(id);
        this.sessions.delete(id);
        if (!s) continue;
        try {
          await s.page.close();
        } catch (err) {
          this.logger.warn(
            { err: (err as Error).message, session_id: id },
            "page close failed during resetIdentity",
          );
        }
      }
      if (ctx) {
        try {
          await ctx.close();
        } catch (err) {
          this.logger.warn({ err: (err as Error).message, identity }, "context close failed");
        }
      }
      const dir = this.profileDir(identity);
      await rm(dir, { recursive: true, force: true });
    })().finally(() => {
      this.resetting.delete(identity);
    });
    this.resetting.set(identity, runReset);
    await runReset;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    const pendingLaunches = [...this.launching.values()];
    if (pendingLaunches.length > 0) {
      await Promise.allSettled(pendingLaunches);
    }
    const pendingResets = [...this.resetting.values()];
    if (pendingResets.length > 0) {
      await Promise.allSettled(pendingResets);
    }
    for (const [id] of [...this.sessions.entries()]) {
      try {
        await this.end(id, { force: true });
      } catch {
        /* logged in end(); context close below reaps the page */
      }
    }
    for (const [identity, ctx] of [...this.contexts.entries()]) {
      try {
        await ctx.close();
      } catch (err) {
        this.logger.warn({ err: (err as Error).message, identity }, "context close failed during shutdown");
      }
    }
    this.contexts.clear();
    this.contextLastUsed.clear();
  }

  private profileDir(identity: string): string {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(identity)) {
      throw new Error("identity must match /^[a-z0-9][a-z0-9_-]{0,63}$/i");
    }
    const base = resolve(this.config.PROFILES_DIR);
    const target = resolve(base, identity);
    if (!target.startsWith(base + sep)) {
      throw new Error("identity escapes PROFILES_DIR");
    }
    return target;
  }

  private async getOrCreateContext(identity: string): Promise<BrowserContext> {
    while (this.resetting.has(identity)) {
      await this.resetting.get(identity)?.catch(() => {});
    }
    if (this.shuttingDown) {
      throw new Error("session manager is shutting down");
    }
    const existing = this.contexts.get(identity);
    if (existing) {
      this.contextLastUsed.set(identity, Date.now());
      return existing;
    }
    const inFlight = this.launching.get(identity);
    if (inFlight) return inFlight;

    const launch = this.launchContext(identity).finally(() => {
      this.launching.delete(identity);
    });
    this.launching.set(identity, launch);
    return launch;
  }

  private async launchContext(identity: string): Promise<BrowserContext> {
    const genBefore = this.resetGeneration.get(identity) ?? 0;
    const dir = this.profileDir(identity);
    await mkdir(dir, { recursive: true });
    // A previous container left Chrome's Singleton* symlinks bound to its
    // now-dead hostname; Chromium then refuses to open the profile ("in use by
    // another process on another computer"). We only reach here when no live
    // context for this identity exists in THIS process, so clearing the stale
    // locks is safe and lets the relaunch succeed across restarts.
    for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      await rm(join(dir, lock), { force: true }).catch(() => {});
    }

    // Sandbox ON, always: this browser opens untrusted sites. See
    // src/browser/chromium.ts for why there is no --no-sandbox fallback.
    assertCanSandbox();
    const ctx = await chromium.launchPersistentContext(dir, {
      executablePath: resolveChromiumExecutable(),
      chromiumSandbox: true,
      headless: this.config.PLAYWRIGHT_HEADLESS,
      slowMo: this.config.PLAYWRIGHT_SLOW_MO_MS,
      viewport: { width: 1280, height: 800 },
      acceptDownloads: false,
      args: [
        ...CHROMIUM_COMMON_ARGS,
        // Cap the HTTP disk cache so a long-lived persistent context can't grow
        // the profile (and the mounted browser-state volume) unbounded. Mirrors
        // the CDP path's bound. See finding_browser_sidecar_bloat_root_cause.
        diskCacheArg(Number(process.env.SIDECAR_DISK_CACHE_MB ?? 256)),
      ],
      // Service-worker fetches bypass context.route, so they would bypass the
      // navigation guard below.
      serviceWorkers: "block",
    });
    // Abort any request (frames, iframes, subresources) aimed at a blocked
    // destination, so a page can't redirect itself somewhere /goto refuses.
    try {
      await installNavigationRouteGuard(ctx);
    } catch (err) {
      await ctx.close().catch(() => {});
      throw err;
    }
    if (this.shuttingDown) {
      await ctx.close().catch(() => {});
      throw new Error("session manager is shutting down");
    }
    if (this.resetting.has(identity) || (this.resetGeneration.get(identity) ?? 0) !== genBefore) {
      await ctx.close().catch(() => {});
      throw new Error("identity reset during context launch");
    }

    if (typeof ctx.pages === "function") {
      for (const existingPage of ctx.pages()) {
        installPageNavigationWatchdog(existingPage);
      }
    }
    if (typeof ctx.on === "function") {
      ctx.on("page", (p) => {
        installPageNavigationWatchdog(p);
      });
      ctx.on("close", () => {
        if (this.contexts.get(identity) === ctx) {
          this.contexts.delete(identity);
          this.contextLastUsed.delete(identity);
        }
        for (const [sid, session] of this.sessions) {
          if (session.identity === identity) {
            this.sessions.delete(sid);
          }
        }
      });
    }
    this.contexts.set(identity, ctx);
    this.contextLastUsed.set(identity, Date.now());
    this.logger.info({ identity, dir }, "persistent context opened");
    return ctx;
  }
}
