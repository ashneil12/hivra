import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAttackChallengePatch,
  buildBlockHeaderRule,
  buildBlockPathRule,
  parseCliArgs,
} from "./emergency-mitigate.mjs";

test("parseCliArgs defaults to dry-run on hermesos and rejects unknown projects", () => {
  const args = parseCliArgs(["--block-path", "/api/debug"]);
  assert.equal(args.project, "hermesos");
  assert.equal(args.apply, false);
  assert.equal(args.blockPath, "/api/debug");

  assert.throws(() => parseCliArgs(["--project", "unknown-project"]), /Unsupported project/);
});

test("buildBlockPathRule normalizes path and refuses root slash", () => {
  const rule = buildBlockPathRule("api/vulnerable", "CVE-2026-0001");
  assert.equal(rule.action, "rules.insert");
  assert.equal(rule.value.conditionGroup[0].conditions[0].value, "/api/vulnerable");
  assert.equal(rule.value.action.mitigate.action, "deny");

  assert.throws(() => buildBlockPathRule("/", "oops"), /Refusing to block root/);
});

test("buildBlockHeaderRule supports existence and substring matching and rejects invalid header names", () => {
  const existsRule = buildBlockHeaderRule("Next-Action", null, "Block server actions");
  assert.deepEqual(existsRule.value.conditionGroup[0].conditions[0], {
    type: "header",
    key: "next-action",
    op: "ex",
  });

  const valueRule = buildBlockHeaderRule("X-Custom", "bad-payload", "Block payload");
  assert.deepEqual(valueRule.value.conditionGroup[0].conditions[0], {
    type: "header",
    key: "x-custom",
    op: "inc",
    value: "bad-payload",
  });

  assert.throws(() => buildBlockHeaderRule("bad header!", null, "nope"), /valid HTTP header/);
});

test("buildAttackChallengePatch requires explicit boolean", () => {
  assert.deepEqual(buildAttackChallengePatch(true), {
    action: "attackMode.update",
    value: { attackModeEnabled: true },
  });
  assert.throws(() => buildAttackChallengePatch(null), /requires --enable or --disable/);
});
