import "server-only";

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import os from "node:os";

import { LOCAL_MIGRATIONS } from "@/lib/generated/migrations-manifest";
import { SecretRedactor } from "./redactor";
import { createZipBuffer } from "./zip";

export const MAX_LOG_TAIL_BYTES = 1_048_576;
export const MAX_LOG_TAIL_LINES = 500;
const MAX_LINE_CHARS = 4_000;

export interface SupportBundleOptions {
  env?: Record<string, string | undefined>;
  logPath?: string | null;
  health?: Record<string, unknown>;
}

export function readBoundedLogTail(
  logPath: string | null | undefined,
  redactor: SecretRedactor,
  maxLines = MAX_LOG_TAIL_LINES,
): string {
  if (!logPath || !existsSync(logPath)) return "";
  try {
    const size = statSync(logPath).size;
    const readBytes = Math.min(size, MAX_LOG_TAIL_BYTES);
    const offset = Math.max(0, size - readBytes);
    const buf = Buffer.alloc(readBytes);
    const fd = openSync(logPath, "r");
    try {
      readSync(fd, buf, 0, readBytes, offset);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    if (offset > 0 && lines.length > 0) lines.shift();
    const trimmed = lines
      .slice(-maxLines)
      .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line));
    return redactor.redactText(trimmed.join("\n"));
  } catch {
    return "";
  }
}

export function buildSupportBundleZip(options: SupportBundleOptions = {}): Buffer {
  const env = options.env ?? process.env;
  const redactor = SecretRedactor.fromEnv(env);

  const summary = redactor.redactValue({
    generatedAt: new Date().toISOString(),
    panel: {
      version: env.HIVRA_PANEL_VERSION || env.npm_package_version || "dev",
      authMode: env.HIVRA_AUTH_MODE || "unknown",
      appUrl: env.NEXT_PUBLIC_APP_URL || null,
      nodeEnv: env.NODE_ENV || "unknown",
    },
    runtime: {
      node: process.version,
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpus: os.cpus().length,
      uptimeSeconds: Math.floor(process.uptime()),
    },
    configuredEnvKeys: Object.keys(env).sort(),
  });

  const health = redactor.redactValue(
    options.health ?? {
      status: "ok",
      checkedAt: new Date().toISOString(),
    },
  );

  const migrations = {
    expectedCount: LOCAL_MIGRATIONS.length,
    latestExpected:
      LOCAL_MIGRATIONS.length > 0 ? LOCAL_MIGRATIONS[LOCAL_MIGRATIONS.length - 1] : null,
  };

  const logTail = readBoundedLogTail(options.logPath ?? env.HIVRA_LOG_FILE, redactor);

  return createZipBuffer([
    { name: "summary.json", content: `${JSON.stringify(summary, null, 2)}\n` },
    { name: "health.json", content: `${JSON.stringify(health, null, 2)}\n` },
    { name: "migrations.json", content: `${JSON.stringify(migrations, null, 2)}\n` },
    { name: "logs-tail.txt", content: logTail || "No local log file configured.\n" },
  ]);
}
