import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../src/playwright/session-manager.js";
import { fakeConfig, silentLogger } from "./_fakes.js";

const launches = vi.hoisted(() => ({ count: 0, routes: [] as string[], pageEvents: [] as string[] }));

// Stub Chromium: each launch takes a moment, so two starts overlap.
vi.mock("playwright", () => ({
  chromium: {
    launchPersistentContext: vi.fn(async () => {
      launches.count += 1;
      await new Promise((r) => setTimeout(r, 30));
      return {
        newPage: async () => ({
          setDefaultNavigationTimeout() {},
          setDefaultTimeout() {},
          on: (event: string) => {
            launches.pageEvents.push(event);
          },
          close: async () => {},
        }),
        route: async (pattern: string) => {
          launches.routes.push(`route ${pattern}`);
        },
        routeWebSocket: async () => {
          launches.routes.push("routeWebSocket");
        },
        close: async () => {},
      };
    }),
  },
}));

describe("SessionManager — concurrent starts", () => {
  it("concurrent starts for one identity share one persistent-context launch", async () => {
    launches.count = 0;
    const dir = mkdtempSync(join(tmpdir(), "session-manager-test-"));
    const config = fakeConfig({
      PROFILES_DIR: dir,
      DEFAULT_NAVIGATION_TIMEOUT_MS: 1000,
      DEFAULT_ACTION_TIMEOUT_MS: 1000,
    }) as never;
    const mgr = new SessionManager(config, silentLogger() as never);
    const [a, b] = await Promise.all([mgr.start("vex"), mgr.start("vex")]);
    expect(a.session_id).not.toBe(b.session_id);
    expect(launches.count).toBe(1);
    expect(mgr.contextCount()).toBe(1);
    expect(mgr.activeCount()).toBe(2);
  });

  it("guards every context's requests and WebSockets, and watches every page's navigations", async () => {
    launches.count = 0;
    launches.routes = [];
    launches.pageEvents = [];
    const dir = mkdtempSync(join(tmpdir(), "session-manager-test-"));
    const config = fakeConfig({
      PROFILES_DIR: dir,
      DEFAULT_NAVIGATION_TIMEOUT_MS: 1000,
      DEFAULT_ACTION_TIMEOUT_MS: 1000,
    }) as never;
    const mgr = new SessionManager(config, silentLogger() as never);
    await mgr.start("vex");
    expect(launches.routes).toEqual(["route **/*", "routeWebSocket"]);
    expect(launches.pageEvents).toEqual(expect.arrayContaining(["framenavigated", "response"]));
  });

  it("rejects path-traversal identities in resetIdentity without deleting sibling directories", async () => {
    const parent = mkdtempSync(join(tmpdir(), "session-manager-parent-"));
    const profilesDir = join(parent, "profiles");
    const victimDir = join(parent, "victim");
    mkdirSync(profilesDir, { recursive: true });
    mkdirSync(victimDir, { recursive: true });
    try {
      const config = fakeConfig({
        PROFILES_DIR: profilesDir,
        DEFAULT_NAVIGATION_TIMEOUT_MS: 1000,
        DEFAULT_ACTION_TIMEOUT_MS: 1000,
      }) as never;
      const mgr = new SessionManager(config, silentLogger() as never);
      await expect(mgr.resetIdentity("../victim")).rejects.toThrow(/identity must match/);
      expect(existsSync(victimDir)).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
