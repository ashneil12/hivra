jest.mock("server-only", () => ({}));
const mockDb: { current: unknown } = { current: null };
jest.mock("@/lib/supabase", () => ({ get supabaseAdmin() { return mockDb.current; } }));
jest.mock("@/lib/hivra/agent-execution-context", () => ({ resolveHivraAgentExecutionContext: jest.fn() }));
jest.mock("@/lib/hivra/pinned-guest-seed", () => ({ buildPinnedGuestHostScript: jest.fn(), resolvePinnedGuestTarget: jest.fn() }));
jest.mock("@/lib/services/proxmox-instance-service", () => ({ runProxmoxHostScript: jest.fn() }));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

import { INSTALLED_MARKER, buildInboxInstallGuestScript, needsInstall, retryAfterMinutes, sweepInboxInstalls } from "../install";
import { INBOX_PLUGIN_FILES, INBOX_PLUGIN_VERSION } from "../plugin-bundle.generated";

describe("hivra-inbox plugin bundle", () => {
  it("matches the plugin files (run node scripts/generate-inbox-plugin-bundle.cjs after changing them)", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { bundle } = require(path.join(process.cwd(), "scripts", "generate-inbox-plugin-bundle.cjs"));
    const fresh = bundle();
    expect(fresh.version).toBe(INBOX_PLUGIN_VERSION);
    expect(fresh.files).toEqual(INBOX_PLUGIN_FILES);
  });
});

describe("buildInboxInstallGuestScript", () => {
  const script = buildInboxInstallGuestScript("https://canary.example.com");

  it("is valid bash that writes the plugin, the Hivra address and enables it with Hermes's own command", () => {
    expect(() => execFileSync("bash", ["-n"], { input: script })).not.toThrow();
    expect(script).toContain('P="$H/.hermes/plugins/hivra-inbox"');
    expect(script).toContain('"$HERMES" plugins enable hivra-inbox');
    expect(script).not.toMatch(/\b(?:gateway|systemctl)\s+(?:restart|reload)\b/);
    expect(script.indexOf('HIVRA_INBOX_RELOAD\necho')).toBeGreaterThan(script.indexOf('"$HERMES" plugins enable hivra-inbox'));
    expect(script).toContain(`${INSTALLED_MARKER} ${INBOX_PLUGIN_VERSION}`);
    expect(script).toContain(Buffer.from("https://canary.example.com").toString("base64"));
    for (const name of Object.keys(INBOX_PLUGIN_FILES)) expect(script).toContain(`"$P/${name}"`);
  });

  it("only runs on Hermes computers", () => {
    expect(script).toContain('= hermes ] || { echo "not a Hermes computer"');
  });

  it("refuses an address that is not a plain https origin", () => {
    expect(() => buildInboxInstallGuestScript("http://hivra.cloud")).toThrow();
    expect(() => buildInboxInstallGuestScript("https://hivra.cloud/x'; rm -rf /")).toThrow();
  });

  const liveHooks = ["pre_approval_request", "post_approval_response", "on_human_input_request", "on_human_input_resolved"];
  const active = { name: "hivra-inbox", activated_now: { hooks: liveHooks } };
  it.each([
    { label: "the loaded add-on registered all four hooks", receipt: { reloaded: true, activations: [active] }, status: 0 },
    { label: "no local gateway answered", receipt: null, status: 1 },
    { label: "the live reload was refused", receipt: { reloaded: false, activations: [active] }, status: 1 },
    { label: "only another add-on registered the hooks", receipt: { reloaded: true, activations: [{ ...active, name: "other" }] }, status: 1 },
    { label: "the add-on was discovered but a hook is missing", receipt: { reloaded: true, activations: [{ ...active, activated_now: { hooks: liveHooks.slice(1) } }] }, status: 1 },
    { label: "the add-on is missing a dependency", receipt: { reloaded: true, activations: [{ ...active, missing_dependencies: ["fixture-dep"] }] }, status: 1 },
  ])("requires a successful owner-gateway activation receipt when $label", ({ receipt, status }) => {
    const verifier = script.match(/<<'HIVRA_INBOX_RELOAD'\n([\s\S]+?)\nHIVRA_INBOX_RELOAD\n/)?.[1];
    expect(verifier).toBeDefined();
    const result = spawnSync("python3", ["-I", "-B", "-c", `
import json, sys, types
from pathlib import Path

raw, code = sys.argv[1:]
def reload_plugins(home):
    assert home == Path("/home/fixture/.hermes")
    return json.loads(raw)

control = types.ModuleType("gateway.control_socket")
control.reload_gateway_plugins = reload_plugins
sys.modules["gateway"] = types.ModuleType("gateway")
sys.modules["gateway.control_socket"] = control
sys.argv = ["-", "/home/fixture/.hermes"]
exec(code)
`, JSON.stringify(receipt), verifier!], { encoding: "utf8", timeout: 5_000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(status);
    expect(result.stdout).toBe("");
    if (status) expect(result.stderr).toMatch(/^Hermes gateway did not confirm/);
  });
});

describe("needsInstall", () => {
  const now = Date.parse("2026-11-12T12:00:00Z");
  it("installs once per version and backs off after failures", () => {
    expect(needsInstall(undefined, now)).toBe(true);
    expect(needsInstall({ agent_id: "a", version: INBOX_PLUGIN_VERSION, attempted_at: null, attempts: 0 }, now)).toBe(false);
    expect(needsInstall({ agent_id: "a", version: "0000000000000000", attempted_at: null, attempts: 0 }, now)).toBe(true);
    const failedAt = new Date(now - 10 * 60_000).toISOString();
    expect(needsInstall({ agent_id: "a", version: null, attempted_at: failedAt, attempts: 1 }, now)).toBe(false);
    expect(needsInstall({ agent_id: "a", version: null, attempted_at: failedAt, attempts: 1 }, now + 6 * 60_000)).toBe(true);
    expect(retryAfterMinutes(10)).toBe(360);
  });
});

describe("sweepInboxInstalls", () => {
  const before = process.env.HIVRA_INBOX_ANSWERS;
  afterEach(() => { process.env.HIVRA_INBOX_ANSWERS = before; });
  it("does nothing while the switch is off", async () => {
    delete process.env.HIVRA_INBOX_ANSWERS;
    await expect(sweepInboxInstalls()).resolves.toEqual({ state: "off" });
  });
});

describe("sweepInboxInstalls and sleeping computers", () => {
  const env = { answers: process.env.HIVRA_INBOX_ANSWERS, origin: process.env.NEXT_PUBLIC_APP_URL };
  afterEach(() => {
    mockDb.current = null;
    if (env.answers === undefined) delete process.env.HIVRA_INBOX_ANSWERS; else process.env.HIVRA_INBOX_ANSWERS = env.answers;
    if (env.origin === undefined) delete process.env.NEXT_PUBLIC_APP_URL; else process.env.NEXT_PUBLIC_APP_URL = env.origin;
  });

  it("only lists computers that are awake, so a sleeping one is never tried or counted as a failed attempt", async () => {
    process.env.HIVRA_INBOX_ANSWERS = "1";
    process.env.NEXT_PUBLIC_APP_URL = "https://canary.example.com";
    const eqCalls: Array<[string, unknown]> = [];
    const query: Record<string, unknown> = {};
    query.select = () => query;
    query.eq = (column: string, value: unknown) => { eqCalls.push([column, value]); return query; };
    query.order = () => query;
    query.limit = () => Promise.resolve({ data: [], error: null });
    mockDb.current = { from: (table: string) => { expect(table).toBe("hivra_agents"); return query; } };
    await expect(sweepInboxInstalls()).resolves.toEqual({ state: "ran", tried: 0, installed: 0, failed: 0 });
    expect(eqCalls).toEqual([["type", "hermes"], ["status", "running"], ["sleep_state", "awake"]]);
  });
});
