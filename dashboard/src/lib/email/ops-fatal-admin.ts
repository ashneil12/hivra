import "server-only";

import { createHmac } from "node:crypto";

import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import { SITE_URL } from "@/lib/seo-urls";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

function warnFatalAdminTransport(message: string, context: Record<string, unknown>): void {
  // Emit structured JSON directly instead of importing `@/lib/logger`, which
  // imports `reportOpsEvent` -> `sendOpsFatalAdminAlert` (breaking the cycle).
  // eslint-disable-next-line no-console
  console.warn(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "warn",
      msg: message,
      ...context,
    }),
  );
}

// Generic admin-paging transport for FATAL ops events. Mirrors the wiring
// of email/resource-watchdog-admin.ts (same RESEND_API_KEY / RESEND_FROM_EMAIL
// / HERMES_ADMIN_ALERT_EMAIL envs, same best-effort posture) but is keyed on
// an ops-event fingerprint rather than a cpu_sustained flag, so the single
// reportOpsEvent() chokepoint can page on ANY fatal class — Caddy wedge,
// host-origin-unreachable, migration drift, cron dead-man — the first time it
// fires. Telegram is an optional second channel for operators who watch a
// chat faster than email; it no-ops when the bot envs are unset.
//
// Dedupe is owned by the caller: reportOpsEvent only invokes this on the
// INSERT branch (first sighting of a fingerprint), so an extended outage that
// keeps re-reporting the same fingerprint pages exactly once. We do NOT add a
// second dedupe layer here.

export interface OpsFatalAdminAlertInput {
  fingerprint: string;
  source: string;
  title: string;
  message: string;
  route?: string | null;
  instanceId?: string | null;
  userId?: string | null;
  /**
   * Already-sanitized ops-event metadata (reportOpsEvent runs it through
   * sanitizeOpsMetadata first). Rendered as a compact Details block so a page
   * carries its diagnosis bundle — customer/box context, timeline, probe
   * results — instead of making the receiver open the ops feed first.
   */
  metadata?: Record<string, unknown>;
}

export interface OpsFatalAdminAlertResult {
  emailSent: boolean;
  telegramSent: boolean;
  webhookSent: boolean;
}

export type OpsAlertWebhookUrlValidation =
  | { ok: true; url: string }
  | { ok: false; reason: string };

export interface OpsFatalWebhookPayload {
  event: "ops_fatal_alert";
  fingerprint: string;
  source: string;
  title: string;
  message: string;
  route: string | null;
  instanceId: string | null;
  userId: string | null;
  metadata: Record<string, unknown> | null;
  opsFeedUrl: string;
  sentAt: string;
}

const SUBJECT_PREFIX = "[hermes-fatal]";

// Diagnosis bundles are meant to be read on a phone lock screen, so keep the
// rendered metadata compact: single-line JSON, hard-capped.
const EMAIL_METADATA_LIMIT = 2400;
const TELEGRAM_METADATA_LIMIT = 900;
const WEBHOOK_METADATA_LIMIT = 4000;
const WEBHOOK_TITLE_LIMIT = 300;
const WEBHOOK_MESSAGE_LIMIT = 2000;
const WEBHOOK_MAX_STRING_LENGTH = 1000;
const WEBHOOK_MAX_ARRAY_ITEMS = 25;
const WEBHOOK_MAX_OBJECT_KEYS = 40;
const WEBHOOK_MAX_DEPTH = 5;
const WEBHOOK_TIMEOUT_MS = 5000;
const WEBHOOK_SENSITIVE_KEY_PATTERN =
  /token|secret|password|authorization|cookie|api[-_]?key|session|bearer|pepper|credentials|private[-_]?key|webhook/i;

function truncateUtf16Safe(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return `${value.slice(0, end)}…`;
}

function sanitizeWebhookString(value: string, limit: number): string {
  const redacted = redactSensitiveCommandOutput(value, Math.max(value.length, limit));
  return truncateUtf16Safe(redacted, limit);
}

function sanitizeWebhookMetadataValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > WEBHOOK_MAX_DEPTH) return "[DEPTH_LIMIT]";
  if (value == null) return value;
  if (typeof value === "string") {
    return sanitizeWebhookString(value, WEBHOOK_MAX_STRING_LENGTH);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "function") {
    return "[FUNCTION]";
  }
  if (typeof value === "symbol") {
    return "[SYMBOL]";
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    try {
      if (value instanceof Date) {
        return Number.isFinite(value.getTime()) ? value.toISOString() : null;
      }
      if (value instanceof URL) {
        return sanitizeWebhookString(value.toString(), WEBHOOK_MAX_STRING_LENGTH);
      }
      if (value instanceof RegExp) {
        return truncateUtf16Safe(value.toString(), WEBHOOK_MAX_STRING_LENGTH);
      }
      if (Array.isArray(value)) {
        return value
          .slice(0, WEBHOOK_MAX_ARRAY_ITEMS)
          .map((item) => sanitizeWebhookMetadataValue(item, depth + 1, seen));
      }
      if (value instanceof Error) {
        return {
          name: truncateUtf16Safe(String(value.name ?? "Error"), 120),
          message: sanitizeWebhookString(String(value.message ?? ""), WEBHOOK_MAX_STRING_LENGTH),
        };
      }
      const entries = Object.entries(value as Record<string, unknown>).slice(
        0,
        WEBHOOK_MAX_OBJECT_KEYS,
      );
      return Object.fromEntries(
        entries.map(([key, nestedValue]) => {
          if (WEBHOOK_SENSITIVE_KEY_PATTERN.test(key)) {
            return [key, "[REDACTED]"];
          }
          return [key, sanitizeWebhookMetadataValue(nestedValue, depth + 1, seen)];
        }),
      );
    } finally {
      seen.delete(value);
    }
  }
  return sanitizeWebhookString(String(value), WEBHOOK_MAX_STRING_LENGTH);
}

function buildWebhookMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!metadata) return null;
  let sanitized: Record<string, unknown>;
  let json: string;
  try {
    sanitized = sanitizeWebhookMetadataValue(
      metadata,
      0,
      new WeakSet<object>(),
    ) as Record<string, unknown>;
    json = JSON.stringify(sanitized);
  } catch {
    return null;
  }
  if (!json || json === "{}") return null;
  if (json.length <= WEBHOOK_METADATA_LIMIT) {
    return sanitized;
  }
  return {
    _truncated: true,
    preview: truncateUtf16Safe(json, WEBHOOK_METADATA_LIMIT),
  };
}

function buildWebhookPayload(input: OpsFatalAdminAlertInput): OpsFatalWebhookPayload {
  return {
    event: "ops_fatal_alert",
    fingerprint: input.fingerprint,
    source: sanitizeWebhookString(input.source, 160),
    title: sanitizeWebhookString(input.title, WEBHOOK_TITLE_LIMIT),
    message: sanitizeWebhookString(input.message, WEBHOOK_MESSAGE_LIMIT),
    route: input.route ? sanitizeWebhookString(input.route, 500) : null,
    instanceId: input.instanceId ?? null,
    userId: input.userId ?? null,
    metadata: buildWebhookMetadata(input.metadata),
    opsFeedUrl: `${SITE_URL}/dashboard/ops`,
    sentAt: new Date().toISOString(),
  };
}

/**
 * Fail-closed validator for `OPS_ALERT_WEBHOOK_URL`.
 * Enforces HTTPS-only, rejects embedded credentials, private/internal hostnames,
 * single-label hosts, and every loopback/link-local/RFC1918/reserved IP range.
 */
export function validateOpsAlertWebhookUrl(rawUrl: string): OpsAlertWebhookUrlValidation {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https_required" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "embedded_credentials" };
  }

  if (parsed.hostname.includes("..")) {
    return { ok: false, reason: "invalid_hostname" };
  }

  let host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  if (!host) {
    return { ok: false, reason: "missing_host" };
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "ip6-localhost"
  ) {
    return { ok: false, reason: "private_hostname" };
  }

  const safety = checkOutboundUrlSafety(parsed.toString(), { allowPrivateNetwork: false });
  if (!safety.ok) {
    return { ok: false, reason: safety.reason };
  }

  if (!host.includes(".") && !host.includes(":")) {
    return { ok: false, reason: "single_label_host" };
  }

  parsed.hash = "";
  return { ok: true, url: parsed.toString() };
}

function extractSafeWebhookErrorCode(err: unknown): string {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^[A-Z0-9_:-]{1,64}$/i.test(code)) {
      return code;
    }
    const ssrfMatch = /^(ssrf_blocked:[a-z0-9_]+)/i.exec(current.message);
    if (ssrfMatch) {
      return ssrfMatch[1];
    }
    if (current.name === "TimeoutError" || current.name === "AbortError") {
      return "timeout";
    }
    current = (current as { cause?: unknown }).cause;
  }
  return err instanceof Error ? "fetch_error" : "unknown";
}

function formatAlertMetadata(metadata: Record<string, unknown> | undefined, limit: number): string | null {
  if (!metadata) return null;
  let json: string;
  try {
    json = JSON.stringify(metadata);
  } catch {
    return null;
  }
  if (!json || json === "{}") return null;
  return json.length > limit ? `${json.slice(0, limit)}…` : json;
}

function buildEmailText(input: OpsFatalAdminAlertInput): string {
  const metadataBlock = formatAlertMetadata(input.metadata, EMAIL_METADATA_LIMIT);
  return [
    `${SUBJECT_PREFIX} ${input.source}: ${input.title}`,
    "",
    input.message,
    "",
    `Source: ${input.source}`,
    input.route ? `Route: ${input.route}` : null,
    input.instanceId ? `Instance: ${input.instanceId}` : null,
    input.userId ? `User: ${input.userId}` : null,
    metadataBlock ? `Details: ${metadataBlock}` : null,
    `Fingerprint: ${input.fingerprint}`,
    "",
    `Ops feed: ${SITE_URL}/dashboard/ops`,
    "",
    "This pages once per fingerprint. The same outage re-reporting will not page again until it archives and recurs.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

async function sendEmail(input: OpsFatalAdminAlertInput): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const fromAddress = process.env.RESEND_FROM_EMAIL ?? "noreply@hermesos.cloud";
  const adminEmail = process.env.HERMES_ADMIN_ALERT_EMAIL?.trim();

  if (!apiKey || !adminEmail) {
    // Unconfigured is not an error — many environments (preview, local) have
    // no admin transport. Stay silent like resource-watchdog-admin does.
    return false;
  }

  try {
    // Dynamic import keeps `resend` out of every reportOpsEvent caller's
    // server bundle; only the fatal-first-sighting path pays for it.
    const { Resend } = await import("resend");
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send(
      {
        from: fromAddress,
        to: adminEmail,
        subject: `${SUBJECT_PREFIX} ${input.source}: ${input.title}`.slice(0, 180),
        text: buildEmailText(input),
      },
      // Idempotency on the fingerprint hardens against a double-fire if two
      // cron invocations race the same INSERT (the DB unique index already
      // dedupes the row; this dedupes the page).
      { idempotencyKey: `ops-fatal/${input.fingerprint}` },
    );
    if (error) {
      warnFatalAdminTransport("ops-fatal admin email send failed", {
        source: "ops-fatal-admin",
        failureType: "resend_send_failed",
        opsSource: input.source,
        errorName: error.name,
        errorMessage: error.message,
      });
      return false;
    }
    return true;
  } catch (err) {
    warnFatalAdminTransport("ops-fatal admin email threw", {
      source: "ops-fatal-admin",
      failureType: "resend_send_threw",
      opsSource: input.source,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function sendTelegram(input: OpsFatalAdminAlertInput): Promise<boolean> {
  const botToken = process.env.TELEGRAM_ADMIN_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (!botToken || !chatId) {
    return false;
  }

  const metadataBlock = formatAlertMetadata(input.metadata, TELEGRAM_METADATA_LIMIT);
  const text =
    `🚨 ${SUBJECT_PREFIX} ${input.source}\n${input.title}\n\n${input.message}` +
    (input.instanceId ? `\n\nInstance: ${input.instanceId}` : "") +
    (metadataBlock ? `\n\nDetails: ${metadataBlock}` : "") +
    `\n${SITE_URL}/dashboard/ops`;

  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) {
      warnFatalAdminTransport("ops-fatal admin telegram send failed", {
        source: "ops-fatal-admin",
        failureType: "telegram_send_failed",
        opsSource: input.source,
        status: res.status,
      });
      return false;
    }
    return true;
  } catch (err) {
    warnFatalAdminTransport("ops-fatal admin telegram threw", {
      source: "ops-fatal-admin",
      failureType: "telegram_send_threw",
      opsSource: input.source,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function sendWebhook(input: OpsFatalAdminAlertInput): Promise<boolean> {
  const rawWebhookUrl = process.env.OPS_ALERT_WEBHOOK_URL?.trim();
  if (!rawWebhookUrl) {
    return false;
  }

  const validated = validateOpsAlertWebhookUrl(rawWebhookUrl);
  if (!validated.ok) {
    warnFatalAdminTransport("ops-fatal admin webhook skipped due to invalid URL", {
      source: "ops-fatal-admin",
      failureType: "webhook_url_invalid",
      reason: validated.reason,
      opsSource: input.source,
    });
    return false;
  }

  try {
    const safeFingerprint = input.fingerprint.replace(/[^A-Za-z0-9._:/-]+/g, "").slice(0, 128);
    const rawBody = JSON.stringify(buildWebhookPayload(input));
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Hivra-Idempotency-Key": `ops-fatal/${safeFingerprint}`,
    };

    const bearerToken = process.env.OPS_ALERT_WEBHOOK_BEARER_TOKEN?.trim();
    if (bearerToken) {
      if (!/^[\x21-\x7e]+$/.test(bearerToken)) {
        warnFatalAdminTransport("ops-fatal admin webhook skipped due to invalid bearer token", {
          source: "ops-fatal-admin",
          failureType: "webhook_header_invalid",
          opsSource: input.source,
        });
        return false;
      }
      headers.Authorization = `Bearer ${bearerToken}`;
    }

    const hmacSecret = process.env.OPS_ALERT_WEBHOOK_HMAC_SECRET?.trim();
    if (hmacSecret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", hmacSecret)
        .update(`${timestamp}.${rawBody}`)
        .digest("hex");
      headers["X-Hivra-Timestamp"] = timestamp;
      headers["X-Hivra-Signature-256"] = `sha256=${signature}`;
    }

    const res = await ssrfSafeFetch(
      validated.url,
      {
        method: "POST",
        headers,
        body: rawBody,
        redirect: "error",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      },
      { allowPrivateNetwork: false },
    );
    await res.body?.cancel?.().catch(() => undefined);
    if (!res.ok) {
      warnFatalAdminTransport("ops-fatal admin webhook send failed", {
        source: "ops-fatal-admin",
        failureType: "webhook_send_failed",
        opsSource: input.source,
        status: res.status,
      });
      return false;
    }
    return true;
  } catch (err) {
    warnFatalAdminTransport("ops-fatal admin webhook threw", {
      source: "ops-fatal-admin",
      failureType: "webhook_send_threw",
      opsSource: input.source,
      errorName: err instanceof Error ? err.name : "UnknownError",
      errorCode: extractSafeWebhookErrorCode(err),
    });
    return false;
  }
}

/**
 * Best-effort admin page for a first-sighting fatal ops event. NEVER throws —
 * the caller (reportOpsEvent) treats reporting as fire-and-forget and must not
 * have a transport hiccup mask the event write. Returns which channels fired
 * so a test can assert wiring without real network.
 */
export async function sendOpsFatalAdminAlert(
  input: OpsFatalAdminAlertInput,
): Promise<OpsFatalAdminAlertResult> {
  const [emailSent, telegramSent, webhookSent] = await Promise.all([
    sendEmail(input).catch(() => false),
    sendTelegram(input).catch(() => false),
    sendWebhook(input).catch(() => false),
  ]);
  return { emailSent, telegramSent, webhookSent };
}
