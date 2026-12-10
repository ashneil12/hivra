import { randomBytes } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_SCREENSHOTS = 200;

export async function pruneIdentityScreenshots(dir: string, identity: string): Promise<void> {
  const escaped = identity.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}-[0-9a-f]{32}-\\d+-[0-9a-f]{12}\\.png$`, "i");
  const entries = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((name) => pattern.test(name))
      .map((name) => unlink(join(dir, name)).catch(() => {})),
  );
}

async function pruneExcessScreenshots(dir: string): Promise<void> {
  const entries = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".png"));
  if (entries.length <= MAX_SCREENSHOTS) return;
  const stats = await Promise.all(
    entries.map(async (name) => {
      const s = await stat(join(dir, name)).catch(() => null);
      return { name, mtimeMs: s?.mtimeMs ?? 0 };
    }),
  );
  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const toDelete = stats.slice(0, stats.length - MAX_SCREENSHOTS);
  await Promise.all(toDelete.map((e) => unlink(join(dir, e.name)).catch(() => {})));
}
import rateLimit from "@fastify/rate-limit";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { SessionManager } from "../playwright/session-manager.js";
import type { Config } from "../config.js";
import { parseBody } from "./_validate.js";

// SCRIPTURE_ANCHOR: capture-remember | Psalm 77:11 | Verse: I will remember Yah's deeds; for I will remember your wonders of old.
const ScreenshotSchema = z.object({
  session_id: z.string(),
  full_page: z.boolean().optional(),
  base64: z.boolean().optional(),
});

const DEFAULT_CAPTURE_RATE_LIMIT = {
  max: 60,
  timeWindow: "1 minute",
} as const;

export function registerCaptureRoutes(
  app: FastifyInstance,
  deps: {
    sessions: SessionManager;
    config: Config;
    rateLimit?: { max?: number; timeWindow?: number | string };
  },
): void {
  app.register(async (scoped) => {
    await scoped.register(rateLimit, {
      max: deps.rateLimit?.max ?? DEFAULT_CAPTURE_RATE_LIMIT.max,
      timeWindow: deps.rateLimit?.timeWindow ?? DEFAULT_CAPTURE_RATE_LIMIT.timeWindow,
      errorResponseBuilder: () => ({
        statusCode: 429,
        ok: false,
        error: "RATE_LIMITED",
      }),
    });

    scoped.post("/screenshot", async (req, reply) => {
      const body = parseBody(req, reply, ScreenshotSchema);
      if (!body) return;
      const session = deps.sessions.get(body.session_id);
      if (!session) return reply.code(404).send({ ok: false, error: "SESSION_NOT_FOUND" });

      try {
        const buf = await session.page.screenshot({
          fullPage: body.full_page === true,
          type: "png",
        });

        await mkdir(deps.config.SCREENSHOTS_DIR, { recursive: true });
        const nonce = randomBytes(6).toString("hex");
        const filename = `${session.identity}-${session.session_id}-${Date.now()}-${nonce}.png`;
        const path = join(deps.config.SCREENSHOTS_DIR, filename);
        await writeFile(path, buf);
        void pruneExcessScreenshots(deps.config.SCREENSHOTS_DIR).catch(() => {});

        const base = { ok: true as const, path };
        return body.base64 ? { ...base, base64: buf.toString("base64") } : base;
      } catch (err) {
        return reply.code(500).send({ ok: false, error: "INTERNAL", message: (err as Error).message });
      }
    });
  });
}
