import { createHash, type Hash } from "node:crypto";

export const TELEMETRY_MARKERS = {
  SUMMARY: "::hivra-summary::",
  STEP: "::hivra-step::",
  PR: "::hivra-pr::",
  COST: "::hivra-cost::",
  ERROR: "::hivra-error::",
  SHOT: "::hivra-shot::",
  SHOT_PART: "::hivra-shot-part::",
} as const;

export const MAX_TELEMETRY_SHOTS = 3;
export const MAX_SHOT_BASE64_CHARS = 400_000;
const MAX_SHOT_HEADER_CHARS = 1024;
const BASE64_CHUNK_PATTERN = /^[A-Za-z0-9+/=]+$/;

export interface ParsedAgentShot {
  name: string;
  sha256: string;
  base64: string;
  verified: boolean;
}

export interface AgentTelemetrySnapshot {
  summary: string | null;
  steps: string[];
  prUrl: string | null;
  costUsd: number | null;
  errors: string[];
  shots: ParsedAgentShot[];
}

interface PendingShot {
  name: string;
  sha256: string;
  expectedParts: number;
  parts: string[];
  totalChars: number;
  hasher: Hash;
}

export class AgentTelemetryParser {
  private summary: string | null = null;
  private readonly steps: string[] = [];
  private prUrl: string | null = null;
  private costUsd: number | null = null;
  private readonly errors: string[] = [];
  private readonly shots: ParsedAgentShot[] = [];
  private pendingShot: PendingShot | null = null;

  feedLine(rawLine: string): boolean {
    if (!rawLine || !rawLine.includes("::hivra-")) return false;
    const line = rawLine.trim();
    if (!line.startsWith("::hivra-")) return false;

    if (line.startsWith(TELEMETRY_MARKERS.SUMMARY)) {
      this.summary = line.slice(TELEMETRY_MARKERS.SUMMARY.length).trim().slice(0, 2000) || null;
      return true;
    }
    if (line.startsWith(TELEMETRY_MARKERS.STEP)) {
      const step = line.slice(TELEMETRY_MARKERS.STEP.length).trim().slice(0, 300);
      if (step && this.steps.length < 100) this.steps.push(step);
      return true;
    }
    if (line.startsWith(TELEMETRY_MARKERS.PR)) {
      const url = line.slice(TELEMETRY_MARKERS.PR.length).trim();
      if (/^https:\/\//.test(url)) this.prUrl = url.slice(0, 500);
      return true;
    }
    if (line.startsWith(TELEMETRY_MARKERS.COST)) {
      const val = Number.parseFloat(line.slice(TELEMETRY_MARKERS.COST.length).trim());
      if (Number.isFinite(val) && val >= 0) this.costUsd = val;
      return true;
    }
    if (line.startsWith(TELEMETRY_MARKERS.ERROR)) {
      const err = line.slice(TELEMETRY_MARKERS.ERROR.length).trim().slice(0, 500);
      if (err && this.errors.length < 50) this.errors.push(err);
      return true;
    }
    if (line.startsWith(TELEMETRY_MARKERS.SHOT)) {
      this.pendingShot = null;
      if (this.shots.length >= MAX_TELEMETRY_SHOTS || line.length > MAX_SHOT_HEADER_CHARS) return true;
      try {
        const meta = JSON.parse(line.slice(TELEMETRY_MARKERS.SHOT.length).trim()) as {
          name?: unknown;
          sha256?: unknown;
          parts?: unknown;
        };
        const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim().slice(0, 80) : "shot.png";
        const sha256 = typeof meta.sha256 === "string" ? meta.sha256.trim().toLowerCase() : "";
        const expectedParts = typeof meta.parts === "number" && Number.isInteger(meta.parts) && meta.parts >= 1 && meta.parts <= 64 ? meta.parts : 0;
        if (/^[0-9a-f]{64}$/.test(sha256) && expectedParts > 0) {
          this.pendingShot = { name, sha256, expectedParts, parts: [], totalChars: 0, hasher: createHash("sha256") };
        }
      } catch {
        this.pendingShot = null;
      }
      return true;
    }
    if (line.startsWith(TELEMETRY_MARKERS.SHOT_PART) && this.pendingShot) {
      const chunk = line.slice(TELEMETRY_MARKERS.SHOT_PART.length).trim();
      if (!chunk || !BASE64_CHUNK_PATTERN.test(chunk)) {
        this.pendingShot = null;
        return true;
      }
      this.pendingShot.totalChars += chunk.length;
      if (this.pendingShot.totalChars > MAX_SHOT_BASE64_CHARS) {
        this.pendingShot = null;
        return true;
      }
      this.pendingShot.hasher.update(chunk, "utf8");
      this.pendingShot.parts.push(chunk);
      if (this.pendingShot.parts.length >= this.pendingShot.expectedParts) {
        const actualSha = this.pendingShot.hasher.digest("hex");
        this.shots.push({
          name: this.pendingShot.name,
          sha256: this.pendingShot.sha256,
          base64: this.pendingShot.parts.join(""),
          verified: actualSha === this.pendingShot.sha256,
        });
        this.pendingShot = null;
      }
      return true;
    }
    return false;
  }

  snapshot(): AgentTelemetrySnapshot {
    return {
      summary: this.summary,
      steps: [...this.steps],
      prUrl: this.prUrl,
      costUsd: this.costUsd,
      errors: [...this.errors],
      shots: [...this.shots],
    };
  }
}
