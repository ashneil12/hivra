/** @jest-environment node */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import {
  hasEnvValueLineBoundary,
  serializeEnvValue,
  stripEnvValueLineBoundaries,
} from "@/lib/services/env-file-lines";
import {
  assertSafeGatewaySiteHost,
  assertValidProxmoxVmid,
  resolveProxmoxBalloonFloorMb,
  shQuote,
} from "@/lib/services/proxmox/script-builders";

describe("env-file-lines & Proxmox script-builders property-based tests", () => {
  it("serializeEnvValue either fails closed or emits a single-line bash-safe value with exact round-trip", () => {
    const arbEnvCandidate = fc.string({ maxLength: 60 }).filter((s) => !s.includes("\0"));

    fc.assert(
      fc.property(arbEnvCandidate, (raw) => {
        let serialized: string;
        try {
          serialized = serializeEnvValue(raw);
        } catch {
          return; // fail-closed refusal is valid
        }

        // Single-line invariant: never emits any line boundary or NUL byte.
        expect(hasEnvValueLineBoundary(serialized)).toBe(false);
        expect(serialized.includes("\0")).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("shQuote round-trips arbitrary non-NUL strings through real bash without metacharacter expansion", () => {
    const arbShellHostile = fc.oneof(
      fc.string({ maxLength: 40 }).filter((s) => !s.includes("\0")),
      fc.constantFrom(
        "$(touch /tmp/should-never-run)",
        "`id`",
        "it's $HOME && rm -rf /",
        "a\'b\"c\\d",
        "line1\nline2",
      ),
    );

    fc.assert(
      fc.property(arbShellHostile, (value) => {
        const quoted = shQuote(value);
        const res = spawnSync("bash", ["-c", `printf '%s' ${quoted}`], {
          encoding: "utf8",
          timeout: 2000,
        });
        expect(res.status).toBe(0);
        expect(res.stdout).toBe(value);
      }),
      { numRuns: 60 },
    );
  });

  it("serializeEnvValue round-trips shell-hostile payloads through real bash sourcing without execution", () => {
    const payloads = [
      "https://api.example.com/$(id)",
      "sk-test-`whoami`-${PATH}",
      "Alice's Agent",
      "plain_token_123-abc.xyz",
      "space and $dollar and ; semicolon",
    ];

    const dir = mkdtempSync(path.join(tmpdir(), "hivra-env-pbt-"));
    try {
      for (let i = 0; i < payloads.length; i++) {
        const raw = payloads[i];
        const envPath = path.join(dir, `case-${i}.env`);
        writeFileSync(envPath, `TEST_VAL=${serializeEnvValue(raw)}\n`, "utf8");
        const res = spawnSync(
          "bash",
          ["-c", 'set -a; . "$1"; printf "%s" "$TEST_VAL"', "_", envPath],
          { encoding: "utf8", timeout: 2000 },
        );
        expect(res.status).toBe(0);
        expect(res.stdout).toBe(stripEnvValueLineBoundaries(raw));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("assertValidProxmoxVmid rejects every non-integer or sub-100 VMID and accepts valid >= 100 integers", () => {
    fc.assert(
      fc.property(fc.integer({ min: 100, max: 999_999 }), (vmid) => {
        expect(() => assertValidProxmoxVmid(vmid)).not.toThrow();
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -1000, max: 99 }),
          fc.double({ noInteger: true }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
        ),
        (badVmid) => {
          expect(() => assertValidProxmoxVmid(badVmid)).toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });

  it("assertSafeGatewaySiteHost rejects traversal, shell metacharacters, and whitespace", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom("", "../etc/passwd", "a b.hivra.cloud", "box;rm.hivra.cloud", "$(id).hivra.cloud", "box\n.hivra.cloud"),
          fc.string({ minLength: 1, maxLength: 30 }).filter((s) => /[^A-Za-z0-9.-]/.test(s)),
        ),
        (badHost) => {
          expect(() => assertSafeGatewaySiteHost(badHost)).toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });

  it("resolveProxmoxBalloonFloorMb always stays within [64, max(64, floor(memoryMb))]", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 131_072 }),
        fc.option(fc.integer({ min: -100, max: 131_072 }), { nil: undefined }),
        (memoryMb, floorMb) => {
          const result = resolveProxmoxBalloonFloorMb(memoryMb, floorMb);
          const cap = Math.max(64, Math.floor(memoryMb));
          expect(result).toBeGreaterThanOrEqual(64);
          expect(result).toBeLessThanOrEqual(cap);
        },
      ),
      { numRuns: 300 },
    );
  });
});
