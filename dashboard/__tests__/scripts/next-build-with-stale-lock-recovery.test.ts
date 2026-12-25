import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  DEFAULT_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB,
  nextBuildCommand,
  nextBuildEnvironment,
  prepareNextBuildLock,
  resolveNextBuildMaxOldSpaceSizeMb,
} from "../../scripts/next-build-with-stale-lock-recovery.cjs";

function makeProjectDir(): string {
  return mkdtempSync(path.join(tmpdir(), "hermes-next-lock-"));
}

function writeLock(projectDir: string, payload: unknown): string {
  const lockPath = path.join(projectDir, ".next", "dev", "lock");
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, typeof payload === "string" ? payload : JSON.stringify(payload));
  return lockPath;
}

describe("next-build-with-stale-lock-recovery", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = makeProjectDir();
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("gives the Next build parent a 6 GiB V8 heap by default (matching dashboard typecheck)", () => {
    expect(DEFAULT_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB).toBe(6144);
    expect(nextBuildCommand("/tmp/next-bin", [], {})).toEqual([
      process.execPath,
      "--max-old-space-size=6144",
      "/tmp/next-bin",
      "build",
    ]);
  });

  it("propagates the default 6 GiB heap limit to Next's build-time typecheck child", () => {
    expect(nextBuildEnvironment({ NODE_ENV: "test", NODE_OPTIONS: "--trace-warnings" })).toEqual({
      NODE_ENV: "test",
      NODE_OPTIONS: "--trace-warnings --max-old-space-size=6144",
    });
    expect(nextBuildEnvironment({ NODE_ENV: "test" }).NODE_OPTIONS).toBe("--max-old-space-size=6144");
  });

  it("honors a valid NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB override for both parent and child", () => {
    const env = {
      NODE_ENV: "test",
      NODE_OPTIONS: "--trace-warnings",
      NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB: "8192",
    };

    expect(resolveNextBuildMaxOldSpaceSizeMb(env)).toBe(8192);
    expect(nextBuildCommand("/tmp/next-bin", ["--webpack"], env)).toEqual([
      process.execPath,
      "--max-old-space-size=8192",
      "/tmp/next-bin",
      "build",
      "--webpack",
    ]);
    expect(nextBuildEnvironment(env).NODE_OPTIONS).toBe(
      "--trace-warnings --max-old-space-size=8192",
    );
  });

  it("falls back to default when NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB is blank and rejects invalid overrides", () => {
    expect(resolveNextBuildMaxOldSpaceSizeMb({ NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB: "   " })).toBe(6144);

    for (const invalid of ["0", "512", "65536", "8192MB", "4096 --inspect", "-4096", "4096.5"]) {
      expect(() =>
        resolveNextBuildMaxOldSpaceSizeMb({ NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB: invalid }),
      ).toThrow(RangeError);
    }
  });

  it("removes a stale Next dev lock when the recorded process is gone", () => {
    const lockPath = writeLock(projectDir, {
      pid: 12345,
      port: 3020,
      hostname: "localhost",
      appUrl: "http://localhost:3020",
    });
    const warnings: unknown[][] = [];

    const result = prepareNextBuildLock({
      cwd: projectDir,
      isPidActive: () => false,
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });

    expect(result.status).toBe("stale");
    expect(result.removed).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(JSON.stringify(warnings)).toContain("removed stale Next dev lock");
    expect(JSON.stringify(warnings)).toContain("12345");
  });

  it("keeps an active Next dev lock so a real dev server is not disturbed", () => {
    const lockPath = writeLock(projectDir, {
      pid: 23456,
      port: 3020,
      hostname: "localhost",
      appUrl: "http://localhost:3020",
    });
    const warnings: unknown[][] = [];

    const result = prepareNextBuildLock({
      cwd: projectDir,
      isPidActive: () => true,
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });

    expect(result.status).toBe("active");
    expect(result.removed).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.stringify(warnings)).toContain("active Next dev lock");
  });

  it("leaves unreadable lock contents in place instead of guessing", () => {
    const lockPath = writeLock(projectDir, "not-json");
    const warnings: unknown[][] = [];

    const result = prepareNextBuildLock({
      cwd: projectDir,
      isPidActive: () => false,
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });

    expect(result.status).toBe("unknown");
    expect(result.removed).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.stringify(warnings)).toContain("could not prove stale");
  });
});
