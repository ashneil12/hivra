export type ProgramStatusState = "idle" | "working" | "done" | "blocked" | "error";
export type ProgramBlockedKind = "permission" | "question" | "auth";

export interface ProgramStatusRecord {
  id: string;
  state: ProgramStatusState;
  kind?: ProgramBlockedKind;
  app?: string;
  title?: string;
  msg?: string;
  progress?: number;
  updatedAt: string;
}

export interface TabProgramStatusSummary {
  state: ProgramStatusState;
  kind?: ProgramBlockedKind;
  app?: string;
  title?: string;
  msg?: string;
  progress?: number;
  recordId: string;
  updatedAt: string;
}

const MAX_OSC_7501_BYTES = 4096;
const STATUS_KEY_RE = /^[a-z]+$/;
const STATUS_VAL_RE = /^[A-Za-z0-9_.,+/=-]*$/;
const STATUS_ID_SEG_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const VALID_STATES = new Set<string>(["idle", "working", "done", "blocked", "error", "clear"]);
const VALID_BLOCKED_KINDS = new Set<string>(["permission", "question", "auth"]);

const EXECUTABLE_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".command",
  ".app",
  ".exe",
  ".msi",
  ".bat",
  ".cmd",
  ".ps1",
  ".dmg",
  ".pkg",
  ".deb",
  ".rpm",
  ".py",
  ".rb",
  ".pl",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".jar",
  ".bin",
  ".run",
]);

export function isValidStatusId(id: string): boolean {
  if (id === "") return true;
  if (id.length > 256) return false;
  return id.split("/").every((seg) => STATUS_ID_SEG_RE.test(seg));
}

function decodeBase64SingleLine(raw: string): string | null {
  if (raw === "") return "";
  try {
    const padded = raw.length % 4 === 0 ? raw : raw + "=".repeat(4 - (raw.length % 4));
    let bytes: Uint8Array;
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(padded, "base64");
      const trimEq = (s: string) => { let e = s.length; while (e > 0 && s.charCodeAt(e - 1) === 61) e -= 1; return s.slice(0, e); };
      if (trimEq(buf.toString("base64")) !== trimEq(raw)) {
        return null;
      }
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      const binary = atob(padded);
      bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    for (let i = 0; i < decoded.length; i++) {
      const cp = decoded.charCodeAt(i);
      if ((cp >= 0x00 && cp <= 0x1f) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
        return null;
      }
    }
    return decoded;
  } catch {
    return null;
  }
}

export type ParsedOsc7501 =
  | { kind: "query" }
  | { kind: "clear"; id: string }
  | { kind: "report"; record: ProgramStatusRecord };

export function parseOsc7501Body(body: string, now: Date = new Date()): ParsedOsc7501 | null {
  const trimmed = body.trim();
  if (trimmed === "?") {
    return { kind: "query" };
  }
  if (!trimmed || body.length > MAX_OSC_7501_BYTES) {
    return null;
  }

  const kv: Record<string, string> = {};
  for (const pair of body.split(":")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!STATUS_KEY_RE.test(key)) continue;
    if (!STATUS_VAL_RE.test(val)) {
      if (key === "id" || key === "state" || key === "msg" || key === "title") {
        return null;
      }
      continue;
    }
    kv[key] = val;
  }

  const state = kv.state;
  if (!state || !VALID_STATES.has(state)) {
    return null;
  }

  const id = kv.id ?? "";
  if (!isValidStatusId(id)) {
    return null;
  }

  if (state === "clear") {
    return { kind: "clear", id };
  }

  const record: ProgramStatusRecord = {
    id,
    state: state as ProgramStatusState,
    updatedAt: now.toISOString(),
  };

  if (kv.app) record.app = kv.app;
  if (state === "blocked" && kv.kind && VALID_BLOCKED_KINDS.has(kv.kind)) {
    record.kind = kv.kind as ProgramBlockedKind;
  }
  if (kv.title !== undefined) {
    const decoded = decodeBase64SingleLine(kv.title);
    if (decoded === null) return null;
    record.title = decoded;
  }
  if (kv.msg !== undefined) {
    const decoded = decodeBase64SingleLine(kv.msg);
    if (decoded === null) return null;
    record.msg = decoded;
  }
  if (kv.progress !== undefined && kv.progress !== "") {
    if (!/^\d+$/.test(kv.progress)) return null;
    const progress = Number(kv.progress);
    if (progress < 0 || progress > 100) return null;
    record.progress = progress;
  }

  return { kind: "report", record };
}

const STATE_PRIORITY: Record<ProgramStatusState, number> = {
  blocked: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1,
};

export class ProgramStatusStore {
  private records = new Map<string, ProgramStatusRecord>();

  apply(parsed: ParsedOsc7501): boolean {
    if (parsed.kind === "query") return false;
    if (parsed.kind === "clear") {
      if (parsed.id === "") {
        const had = this.records.size > 0;
        this.records.clear();
        return had;
      }
      const prefix = `${parsed.id}/`;
      let removed = false;
      for (const key of [...this.records.keys()]) {
        if (key === parsed.id || key.startsWith(prefix)) {
          this.records.delete(key);
          removed = true;
        }
      }
      return removed;
    }

    const rec = { ...parsed.record };
    if (!rec.app && rec.id !== "") {
      let cur = rec.id;
      while (true) {
        const slash = cur.lastIndexOf("/");
        if (slash < 0) {
          const root = this.records.get("");
          if (root?.app) rec.app = root.app;
          break;
        }
        cur = cur.slice(0, slash);
        const parent = this.records.get(cur);
        if (parent?.app) {
          rec.app = parent.app;
          break;
        }
      }
    }
    this.records.set(rec.id, rec);
    return true;
  }

  clearTransient(): boolean {
    let changed = false;
    for (const [id, rec] of this.records.entries()) {
      if (rec.state === "working" || rec.state === "blocked") {
        this.records.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  acknowledgeTerminal(): boolean {
    let changed = false;
    for (const [id, rec] of this.records.entries()) {
      if (rec.state === "done" || rec.state === "error") {
        this.records.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  fullReset(): boolean {
    const had = this.records.size > 0;
    this.records.clear();
    return had;
  }

  snapshot(): ProgramStatusRecord[] {
    return [...this.records.values()];
  }

  effectiveSummary(): TabProgramStatusSummary | null {
    let best: ProgramStatusRecord | null = null;
    let bestPrio = -1;
    for (const rec of this.records.values()) {
      const prio = STATE_PRIORITY[rec.state];
      if (prio > bestPrio || (prio === bestPrio && best && rec.updatedAt > best.updatedAt)) {
        best = rec;
        bestPrio = prio;
      }
    }
    if (!best) return null;
    return {
      state: best.state,
      kind: best.kind,
      app: best.app,
      title: best.title,
      msg: best.msg,
      progress: best.progress,
      recordId: best.id,
      updatedAt: best.updatedAt,
    };
  }
}

export function areTabProgramSummariesEqual(
  a: TabProgramStatusSummary | null,
  b: TabProgramStatusSummary | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.kind === b.kind &&
    a.app === b.app &&
    a.title === b.title &&
    a.msg === b.msg &&
    a.progress === b.progress &&
    a.recordId === b.recordId
  );
}

export type TerminalOscEvent =
  | { type: "osc7501"; parsed: ParsedOsc7501 }
  | { type: "prompt" }
  | { type: "reset" }
  | { type: "file_link"; uri: string };

type ScanState = "normal" | "esc" | "osc" | "osc_esc";

export class TerminalOscScanner {
  private state: ScanState = "normal";
  private buf = "";
  private overflow = false;

  feed(chunk: string, now: Date = new Date()): TerminalOscEvent[] {
    const events: TerminalOscEvent[] = [];
    for (let i = 0; i < chunk.length; i++) {
      if (this.state === "normal") {
        const nextEsc = chunk.indexOf("\x1b", i);
        if (nextEsc < 0) {
          return events;
        }
        i = nextEsc;
        this.state = "esc";
        continue;
      }
      const ch = chunk[i];
      const code = chunk.charCodeAt(i);
      if (this.state === "esc") {
        if (ch === "]") {
          this.buf = "";
          this.overflow = false;
          this.state = "osc";
        } else if (ch === "c") {
          events.push({ type: "reset" });
          this.state = "normal";
        } else {
          this.state = "normal";
        }
      } else if (this.state === "osc") {
        if (code === 0x07) {
          if (!this.overflow) {
            this.flushOsc(events, now);
          }
          this.buf = "";
          this.overflow = false;
          this.state = "normal";
        } else if (code === 0x1b) {
          this.state = "osc_esc";
        } else if (this.buf.length < MAX_OSC_7501_BYTES + 64) {
          this.buf += ch;
        } else {
          this.overflow = true;
        }
      } else if (this.state === "osc_esc") {
        if (ch === "\\") {
          if (!this.overflow) {
            this.flushOsc(events, now);
          }
          this.buf = "";
          this.overflow = false;
          this.state = "normal";
        } else if (ch === "]") {
          this.buf = "";
          this.overflow = false;
          this.state = "osc";
        } else {
          this.buf = "";
          this.overflow = false;
          this.state = "normal";
        }
      }
    }
    return events;
  }

  private flushOsc(events: TerminalOscEvent[], now: Date) {
    const semi = this.buf.indexOf(";");
    if (semi <= 0) return;
    const code = this.buf.slice(0, semi);
    const body = this.buf.slice(semi + 1);
    if (code === "7501") {
      const parsed = parseOsc7501Body(body, now);
      if (parsed) events.push({ type: "osc7501", parsed });
    } else if (code === "133" && (body === "A" || body.startsWith("A;"))) {
      events.push({ type: "prompt" });
    } else if (code === "8") {
      const nextSemi = body.indexOf(";");
      if (nextSemi >= 0) {
        const uri = body.slice(nextSemi + 1).trim();
        if (/^file:\/\//i.test(uri)) {
          events.push({ type: "file_link", uri });
        }
      }
    }
  }
}

export function sanitizeDisplayUri(uri: string, maxLen = 140): string {
  const stripped = uri.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 1)}…` : stripped;
}

export function isPotentiallyExecutableFile(uriOrPath: string): boolean {
  const raw = uriOrPath.split("?")[0].split("#")[0].trim();
  // Remote UNC / non-local file:// hostnames always require explicit confirmation.
  const hostMatch = raw.match(/^file:\/\/([^/]+)\//i);
  if (hostMatch && hostMatch[1].toLowerCase() !== "localhost") {
    return true;
  }
  let decoded = raw;
  for (let pass = 0; pass < 3; pass++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return true;
    }
  }
  const cleaned = decoded.trim().toLowerCase();
  const slash = cleaned.lastIndexOf("/");
  const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  if (!base) return false;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return cleaned.includes("/bin/") || cleaned.includes("/sbin/");
  }
  return EXECUTABLE_EXTENSIONS.has(base.slice(dot));
}
