import { SecretRedactor } from "@/lib/support-bundle/redactor";

export interface CastRecorderOptions {
  width?: number;
  height?: number;
  title?: string;
  startedAtMs?: number;
  maxBytes?: number;
  redactor?: SecretRedactor;
}

export class AsciinemaCastRecorder {
  private readonly startedAtMs: number;
  private readonly maxBytes: number;
  private readonly redactor: SecretRedactor;
  private readonly headerLine: string;
  private frames: Array<{ line: string; bytes: number }> = [];
  private headIdx = 0;
  private totalFrameBytes = 0;

  constructor(options: CastRecorderOptions = {}) {
    this.startedAtMs = options.startedAtMs ?? Date.now();
    this.maxBytes = options.maxBytes ?? 512 * 1024;
    this.redactor = options.redactor ?? SecretRedactor.fromEnv();
    this.headerLine = JSON.stringify({
      version: 2,
      width: options.width ?? 120,
      height: options.height ?? 36,
      timestamp: Math.floor(this.startedAtMs / 1000),
      ...(options.title ? { title: options.title } : {}),
    });
  }

  record(stream: "o" | "i", text: string, nowMs = Date.now()): void {
    const elapsed = Math.max(0, Number(((nowMs - this.startedAtMs) / 1000).toFixed(3)));
    const scrubbed = this.redactor.redactText(text);
    const line = JSON.stringify([elapsed, stream, scrubbed]);
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    this.frames.push({ line, bytes });
    this.totalFrameBytes += bytes;

    while (this.totalFrameBytes > this.maxBytes && this.frames.length - this.headIdx > 1) {
      this.totalFrameBytes -= this.frames[this.headIdx].bytes;
      this.headIdx += 1;
    }
    if (this.headIdx >= 256 && this.headIdx * 2 >= this.frames.length) {
      this.frames = this.frames.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  toCastString(): string {
    const active = this.headIdx === 0 ? this.frames : this.frames.slice(this.headIdx);
    return [this.headerLine, ...active.map((f) => f.line)].join("\n") + "\n";
  }
}

export function extractCastTail(castText: string, lastSeconds: number): string {
  const src = String(castText || "");
  const firstNl = src.indexOf("\n");
  if (firstNl < 0) return src;
  const header = src.slice(0, firstNl).replace(/\r$/, "");

  const windowSec = Number.isFinite(lastSeconds) && lastSeconds >= 0 ? lastSeconds : 0;
  let end = src.length;
  while (end > firstNl + 1 && (src.charCodeAt(end - 1) === 10 || src.charCodeAt(end - 1) === 13)) {
    end -= 1;
  }

  const keptReversed: string[] = [];
  let maxTs: number | null = null;

  while (end > firstNl + 1) {
    const prevNl = src.lastIndexOf("\n", end - 1);
    const lineStart = prevNl < firstNl ? firstNl + 1 : prevNl + 1;
    const raw = src.slice(lineStart, end).replace(/\r$/, "");
    end = prevNl;
    if (!raw) continue;

    let ts: number;
    try {
      const tuple = JSON.parse(raw) as [unknown, unknown, unknown];
      if (typeof tuple[0] !== "number" || !Number.isFinite(tuple[0])) continue;
      ts = tuple[0];
    } catch {
      continue;
    }

    if (maxTs === null) maxTs = ts;
    const cutoff = Math.max(0, maxTs - windowSec);
    if (ts < cutoff) break;
    keptReversed.push(raw);
  }

  keptReversed.reverse();
  return [header, ...keptReversed].join("\n") + "\n";
}
