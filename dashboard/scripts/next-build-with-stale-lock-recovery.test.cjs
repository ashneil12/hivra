const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  nextBuildCommand,
  nextBuildEnvironment,
  resolveNextBuildMaxOldSpaceSizeMb,
} = require("./next-build-with-stale-lock-recovery.cjs");

test("forwards an explicitly selected Next build engine with the 6144 MB default heap", () => {
  const command = nextBuildCommand("/fixture/next", ["--webpack"], {});
  assert.equal(command[1], "--max-old-space-size=6144");
  assert.deepEqual(command.slice(-3), ["/fixture/next", "build", "--webpack"]);
});

test("applies NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB env override to command and NODE_OPTIONS", () => {
  const env = { NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB: "8192", NODE_OPTIONS: "--trace-warnings" };
  assert.equal(resolveNextBuildMaxOldSpaceSizeMb(env), 8192);
  assert.equal(nextBuildCommand("/fixture/next", [], env)[1], "--max-old-space-size=8192");
  assert.equal(
    nextBuildEnvironment(env).NODE_OPTIONS,
    "--trace-warnings --max-old-space-size=8192",
  );
});

test("rejects non-integer or out-of-range NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB overrides", () => {
  for (const invalid of ["512", "65536", "8G", "4096 --inspect"]) {
    assert.throws(
      () => resolveNextBuildMaxOldSpaceSizeMb({ NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB: invalid }),
      RangeError,
    );
  }
});
