import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { Config } from "../config.js";
import { IMAP_MAX_POLL_MS } from "../config.js";
import type { Logger } from "../logger.js";

// SCRIPTURE_ANCHOR: mail-answer | Proverbs 15:23 | Verse: Joy comes to a man with the reply of his mouth. How good is a word at the right time!
// Verification-code regex. Six digits, separated by word boundaries.
// Tightening this further (e.g. exact 6-digit-only) is fine; loosening risks false matches.
const CODE_RE = /\b(\d{6})\b/;

export interface FetchCodeOptions {
  subjectPattern?: string;
  since?: number;
}

// Polls the inbox for a verification code message. Hard-clamped to IMAP_MAX_POLL_MS.
//
// Credential discipline:
//   - IMAP_USER / IMAP_PASS read from `config` (which read from env on init).
//   - Never logged. The pino redact list also covers them, but we don't even
//     pass them into a log object.
//   - On any error path we log only the *type* of failure, not the underlying
//     message (which IMAP libraries occasionally include the URI in).
export async function fetchVerificationCode(
  config: Config,
  logger: Logger,
  opts: FetchCodeOptions = {},
): Promise<string> {
  if (!config.IMAP_HOST || !config.IMAP_USER || !config.IMAP_PASS) {
    throw new Error("IMAP not configured (IMAP_HOST/USER/PASS)");
  }

  let subjectMatches: (subject: string) => boolean;
  let loggedPattern: string;
  if (opts.subjectPattern !== undefined) {
    const needle = opts.subjectPattern.trim().toLowerCase();
    if (!needle || needle.length > 256) {
      throw new Error("IMAP_INVALID_SUBJECT_PATTERN");
    }
    subjectMatches = (subject: string) => subject.toLowerCase().includes(needle);
    loggedPattern = opts.subjectPattern.trim();
  } else {
    const subjectRegex = new RegExp(config.IMAP_CODE_SUBJECT_PATTERN, "i");
    subjectMatches = (subject: string) => subjectRegex.test(subject);
    loggedPattern = subjectRegex.source;
  }
  const since = new Date(opts.since ?? Date.now() - 5 * 60_000);

  // Hard cap: regardless of caller intent, we do not poll longer than IMAP_MAX_POLL_MS.
  const deadline = Date.now() + IMAP_MAX_POLL_MS;
  const pollIntervalMs = 3_000;

  const client = new ImapFlow({
    host: config.IMAP_HOST,
    port: config.IMAP_PORT,
    secure: config.IMAP_TLS,
    auth: { user: config.IMAP_USER, pass: config.IMAP_PASS },
    socketTimeout: 15_000,
    greetingTimeout: 10_000,
    connectionTimeout: 10_000,
    logger: false, // do not let imapflow write its own debug logs (could include creds in URIs)
  });
  if (typeof client.on === "function") {
    client.on("error", () => {
      // Prevent async IMAP socket drops from crashing the sidecar with an unhandled EventEmitter error.
    });
  }

  try {
    await client.connect();
  } catch {
    // Deliberately do not log the underlying error message — imapflow has been
    // known to include the connection URI (with creds) in some error paths.
    throw new Error("IMAP_CONNECT_FAILED");
  }

  try {
    while (Date.now() < deadline) {
      const code = await scanOnce(client, config.IMAP_MAILBOX, subjectMatches, since);
      if (code) {
        logger.info({ source: "imap", subject_pattern: loggedPattern }, "verification code found");
        return code;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollIntervalMs, remaining));
    }
    throw new Error("IMAP_CODE_TIMEOUT");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "IMAP_CODE_TIMEOUT" || msg === "IMAP_INVALID_SUBJECT_PATTERN") {
      throw err;
    }
    throw new Error("IMAP_POLL_FAILED");
  } finally {
    let logoutTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const logoutPromise = Promise.resolve(client.logout()).catch(() => undefined);
      await Promise.race([
        logoutPromise,
        new Promise<void>((resolve) => {
          logoutTimer = setTimeout(resolve, 3_000);
          logoutTimer.unref?.();
        }),
      ]);
    } catch {
      // swallow — we tried, the connection is going away anyway
    } finally {
      if (logoutTimer) clearTimeout(logoutTimer);
    }
    try {
      if (typeof client.close === "function") client.close();
    } catch {
      // ignore
    }
  }
}

async function scanOnce(
  client: ImapFlow,
  mailbox: string,
  subjectMatches: (subject: string) => boolean,
  since: Date,
): Promise<string | undefined> {
  const lock = await client.getMailboxLock(mailbox);
  try {
    // Pass 1: envelopes only. Bodies are the expensive part of every poll, so
    // they are downloaded below for matching messages only.
    const matches: { uid: number; subject: string }[] = [];
    // Pad IMAP SEARCH SINCE by 24h so UTC/server-timezone midnight boundaries never drop fresh mail;
    // exact millisecond filtering below enforces the real `since` cutoff.
    const searchSince = new Date(since.getTime() - 24 * 60 * 60_000);
    for await (const msg of client.fetch({ since: searchSince }, { envelope: true, uid: true, internalDate: true })) {
      const msgTime = msg.internalDate
        ? new Date(msg.internalDate).getTime()
        : msg.envelope?.date
          ? new Date(msg.envelope.date).getTime()
          : Number.NaN;
      if (Number.isFinite(msgTime) && msgTime < since.getTime()) continue;
      const subject = msg.envelope?.subject ?? "";
      if (subjectMatches(subject)) matches.push({ uid: msg.uid, subject });
    }
    // Newest first (UIDs grow as mail arrives), so a fresh code wins over an
    // already-used one that is still inside the window.
    matches.sort((a, b) => b.uid - a.uid);

    for (const { uid, subject } of matches) {
      // Try the subject first — many providers include the code in the subject line.
      const inSubject = subject.match(CODE_RE);
      if (inSubject) return inSubject[1];

      // Then parse the body of this one message. simpleParser handles MIME, HTML→text, etc.
      const full = await client.fetchOne(uid, { source: true }, { uid: true });
      if (full && full.source) {
        const parsed = await simpleParser(full.source);
        const text = parsed.text ?? "";
        const inBody = text.match(CODE_RE);
        if (inBody) return inBody[1];
      }
    }
  } finally {
    lock.release();
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
