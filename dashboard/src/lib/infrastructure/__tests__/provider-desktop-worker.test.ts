import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildProviderDesktopWorkerPlan, parseProviderDesktopWorkerIdentity, parseProviderDesktopWorkerReceipt, type ProviderDesktopWorkerInput } from "../provider-desktop-worker";
import { buildProviderGuestWorkerPlan } from "../provider-guest-worker";
import { providerGuestBundleManifest } from "../provider-guest-bundle";
import { PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES } from "../portable-provisioner-contract";
import { receiverFixture } from "./first-boot-receiver.fixtures";

const clock = {bootId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", boottimeMs: 1000};
const input = {
  scope: {binding: receiverFixture().binding, providerServerId: "42"},
  agentId: "11111111-1111-4111-8111-111111111111", operationId: "22222222-2222-4222-8222-222222222222",
  assets: PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES.map(relativePath => ({relativePath,
    content: readFileSync(path.join(process.cwd(), "provisioner", relativePath))})),
  action: "start" as const, authority: {computerId: "11111111-1111-4111-8111-111111111111", controlOrigin: "https://canary.hermesos.cloud",
    access: {mode: "cloudflare-named" as const, hostname: "native.example.test", tunnelId: "33333333-3333-4333-8333-333333333333"}},
  launch: {version: 3 as const, computerSubstrate: "provider-vm" as const, agentKind: "linux-desktop" as const, wantBrowser: null,
    computerId: "11111111-1111-4111-8111-111111111111", controlOrigin: "https://canary.hermesos.cloud",
    model: "" as const, modelKey: "" as const, modelBaseUrl: "" as const,
    tunnelToken: Buffer.from(JSON.stringify({t: "33333333-3333-4333-8333-333333333333", s: "fixture-private-tunnel"})).toString("base64"), accessHostname: null, publicOrigin: "https://native.example.test"},
};
const recovery = () => ({scope: input.scope, agentId: input.agentId, operationId: input.operationId,
  action: "cancel" as const, identity: buildProviderDesktopWorkerPlan(input, clock).identity});
const encodedRequest = (script: string) => JSON.parse(Buffer.from(script.match(/base64.b64decode\("([A-Za-z0-9+/=]+)"/)![1], "base64").toString());

describe("staged private desktop provider controller", () => {
  it("retains .06.3 worker bytes and deadline when the prepared-image release becomes current", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.06.3", bundleSha256: "5ea99797e6a1f7b105d1af07c191585c386df5590bd65a3389f045a41466dbef" } });
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("19b21b088b11eef767673001117afb4987d2de28600a4c1fb7dffe3c44840a52");
    expect(plan.script).not.toContain("ce7b372f50ce3aa27bc1efa8fe1a08167ff477cec381a4ef9f93142c1e8b832e");
    expect(() => buildProviderDesktopWorkerPlan({ ...request, identity: prior }, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 })).toThrow();
  });


  it("retains .06.2 worker bytes and deadline when the prepared-image release becomes current", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.06.2", bundleSha256: "9ace71d709cb9aabd27f188c3a6f6ca98fe906d619f156a1b47928fa22c54aee" } });
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("2e60747237245c7e71912851a11992b7768ef7c99986d2bb52f35360cf1c6711");
    expect(plan.script).not.toContain("19b21b088b11eef767673001117afb4987d2de28600a4c1fb7dffe3c44840a52");
    expect(() => buildProviderDesktopWorkerPlan({ ...request, identity: prior }, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 })).toThrow();
  });

  it("retains .06.1 worker bytes and deadline when the prepared-image release becomes current", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.06.1", bundleSha256: "61ab17bececd79e77464acc2653bb549d811628544a36942302b597473d2900c" } });
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("0479130b44b65eb4d41e6c35a076ae119da81057589fa1ea1587fc110b06db8e");
    expect(plan.script).not.toContain("2e60747237245c7e71912851a11992b7768ef7c99986d2bb52f35360cf1c6711");
    expect(() => buildProviderDesktopWorkerPlan({ ...request, identity: prior }, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 })).toThrow();
  });
  it.each([
    ["2026.11.15.2", "49a8f66e3fca1577e7932a2338de16e9c04d77bc9eb130ae81ccb7ac3a692cef", "3554ebbcc4a6e92eac4b5850937ba1179c590db300e4071156922d52aa6a6fbb"],
    ["2026.11.15.1", "4729a8faca0ab45d854ad48423ee6d87bfb94e818ce27599817998fdf2ababd8", "48b7c4637d228f9bff6e909dfa996f0822172e560194e78bf79be21d9f6fd635"],
    ["2026.11.14.1", "03f424cd434b5142c8f482c67ad5b2a61787a5404a2cb8ec6a2ecd4fec72fd04", "1187804561d2293138eda8162f23f4ce4f35e5fa86c9171c1b35a6f3254d789a"],
    ["2026.11.13.6", "e402a4a3b2359852034c43354eac986014db92f354f204ea13728edcbf073f25", "2e3996e3ce750eb2be92b7ae2f168b94c2951db333b913fcb3f99d6a830c6ab1"],
    ["2026.11.13.5", "c7c400fdd3009867c86ed21610c765f077b03e038f1ddcbec75966304ac5bd9f", "dac65199affccaf5ed37a46a4ac8651384cffe04b15a4901acd697b17cb30b10"],
    ["2026.11.13.4", "b5266ae6dc98bef2f4134be25ac540703d3a8e641e8129ddd02caaaa747e3716", "b16aec8710cb07252e0e20919a3c71273664f7f983acb9d1bf7921ce3829d66f"],
    ["2026.11.13.3", "f0e86fbe69ab3a44378010da7058df2bcdfe4375ad49cd7921325c2602c7b6c3", "4c8558bea03db55790d1d4bfc086f52bf39ba2eed07425a2b183a57776c58954"],
    ["2026.11.13.2", "c89d66209b3f2019a1f0fab017b8e8631c2e6426ec1bd66c22ada361ea8bc72b", "5f3df66045f47cbf8fc303f7ae094f8403615d78657a888028c8faa31cc87a37"],
    ["2026.11.13.1", "19696e4692b2139538a76b2f2fbc5b78b15e83a8fa11cb271299183f9e9ca25d", "3177774e1a7a6ea88f95362ba4f7a167f53636525ef03beb96c105a2d55eb052"],
    ["2026.11.12.5", "2732136b7f6a94d42356c295f5414c90127e35d0608ee8bc2f74c2e3f4188f71", "6900bb616ab7449874567c8ed33f780dc8a6fce571786f1fd5cd468d29899a92"],
    ["2026.11.12.4", "65e603d9fa6930b1625be3bc89396286fa511f00df539eb99bc1a51554ffbba9", "ed590be9e1dde134bdba172cea0f182f2c1ab0b6e0681cd8e128257878b4024a"],
    ["2026.11.12.3", "12ea5f0465a901a5b27a6b780fa3f497bf26006346209f7a7028d2b413d1e1a9", "ccd68eccf4a4a25c88f67d88c9688244ae4b8adf0f6fa31b737436944954af94"],
    ["2026.11.12.2", "b42e5c39bbc4f7ce155816e8db4944a951a8040b1c4b80238df00ff575cd6737", "279c849b8ee4720a70d3509c453984f7098e6504cf2ac333f055201bfee9cf61"],
    ["2026.11.12.1", "d79a91eccf3d7aacc65efe2fdbe55e00f564caabc24f0ff4c0a5a324985d8e1c", "9abab12289cd7978348324e16278019d4668e521405d1e180d7c4dd3011427cf"],
    ["2026.11.11.7", "880754711e2f8bd3d57eaa11b8dc1be47780de107214f610d2fbbe261d32eb0e", "ee41d3606f887223a35a8c3845c5560cabd486372cb4e7717f63d384ef0c48b2"],
    ["2026.11.11.6", "f2148144fee2ab681d36c584d882198c8bded295c3f6375780919e113ad0ef86", "b053788bb30f0faaab1543510683987fbb2628f775436f311ec588e3235779af"],
    ["2026.11.11.5", "e4c439b7e1590de448c204232543a1a9e2b0ca695efd652d79f934e38e97c5cf", "a0c9fee41a68a6a73b3282c882673fe34fd3902da6cedb90febb3adfaa58d242"],
  ])("retains %s's exact worker for recovery", (provisionerVersion, bundleSha256, workerSha256) => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle, provisionerVersion, bundleSha256 } });
    expect(buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock).script).toContain(workerSha256);
  });
  it("retains .05.10's exact worker and cold-start deadline without adopting editor-release bytes", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.05.10", bundleSha256: "c48b6f0df47743e4fd4978b3a886e1fb68ee5cc163d51781cd8c7a4a539b7860" } });
    const retained = { ...request, identity: prior }, plan = buildProviderDesktopWorkerPlan(retained, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("b0838bdc61079929144590cc8f606f2ad22db35d4fa9062920548884d92f032c");
    expect(plan.script).not.toContain("0479130b44b65eb4d41e6c35a076ae119da81057589fa1ea1587fc110b06db8e");
    expect(() => buildProviderDesktopWorkerPlan(retained, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 })).toThrow();
    expect(() => buildProviderDesktopWorkerPlan(retained, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 1_200_000 })).not.toThrow();
  });
  it("retains .05.9's worker and cold-start deadline without adopting corrected guest bytes", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.05.9", bundleSha256: "89b5e64591d3cff0f2a4f28460ee9075221946ed37694ec5eb566c5a40af4127" } });
    const retained = { ...request, identity: prior }, plan = buildProviderDesktopWorkerPlan(retained, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("fc03785b18ddc8681a868c6cd7e6e1cda8b2fed97971af0909eb148c92db04d4");
    expect(plan.script).not.toContain("b0838bdc61079929144590cc8f606f2ad22db35d4fa9062920548884d92f032c");
    expect(() => buildProviderDesktopWorkerPlan(retained, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 })).toThrow();
    expect(() => buildProviderDesktopWorkerPlan(retained, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 1_200_000 })).not.toThrow();
  });
  it("retains .05.8's exact worker and twenty-minute cold-start fence", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.05.8", bundleSha256: "007b9fcf9b667da3264875682d0d72feabff5729b4d7adcc168f6a2dbbcdc545" } });
    const retained = { ...request, identity: prior };
    const plan = buildProviderDesktopWorkerPlan(retained, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("b0a63fa4dd0f077d71e86bcdef4e7c7f46ecd15a1ac45d8479fdecf7ba94b12f");
    expect(plan.script).not.toContain("fc03785b18ddc8681a868c6cd7e6e1cda8b2fed97971af0909eb148c92db04d4");
    expect(() => buildProviderDesktopWorkerPlan(retained, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 })).toThrow();
    expect(() => buildProviderDesktopWorkerPlan(retained, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 1_200_000 })).not.toThrow();
  });
  it("keeps .05.7 recovery pinned while admitting the bounded cold-start release", () => {
    const request = recovery();
    expect(request.identity.bundle.provisionerVersion).toBe("2026.12.01.3");
    const prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.05.7", bundleSha256: "d3631ea66b7d74084e1f29e7795f2459e6e215c4f97a6e231ccf480f3cb9ba9b" } });
    const oldClock = { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 480_000 };
    expect(() => buildProviderDesktopWorkerPlan(request, oldClock)).toThrow();
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, oldClock);
    expect(plan.script).toContain("3bc2aca851d67270b801e0885ac161c4cd71d274bc74ead91732f7a5e786bbd0");
    expect(plan.script).not.toContain("b0a63fa4dd0f077d71e86bcdef4e7c7f46ecd15a1ac45d8479fdecf7ba94b12f");
    expect(() => buildProviderDesktopWorkerPlan(request, { ...clock, boottimeMs: Number.MAX_SAFE_INTEGER - 1_200_000 })).not.toThrow();
  });
  it("retains the .01.2 desktop identity and worker after the guest auth and TLS hardening release", () => {
    const request = recovery();
    const prior = { ...request.identity, bundle: { ...request.identity.bundle, provisionerVersion: "2026.12.01.2" as const,
      bundleSha256: "6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a" } };
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("ab65e7234e81d99cf872e20b8060b87d22a1be6c28eb662d7f594a2b95c86707");
    expect(() => parseProviderDesktopWorkerIdentity({ ...prior, bundle: { ...prior.bundle, bundleSha256: request.identity.bundle.bundleSha256 } })).toThrow();
  });
  it("retains the .01.1 desktop identity and worker after the deepseek-harness CVE security release", () => {
    const request = recovery();
    const prior = { ...request.identity, bundle: { ...request.identity.bundle, provisionerVersion: "2026.12.01.1" as const,
      bundleSha256: "d6fb4109ae9fcf8698045355de61c979caf3eac969a5a801ce47ee6c061a995d" } };
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("bfc267d3e309fd11f537e2ae56109f65fca360c688fb7687218e45f2f0683929");
    expect(() => parseProviderDesktopWorkerIdentity({ ...prior, bundle: { ...prior.bundle, bundleSha256: request.identity.bundle.bundleSha256 } })).toThrow();
  });
  it("retains the .29.5 desktop identity and worker after the guest runtime performance release", () => {
    const request = recovery();
    const prior = { ...request.identity, bundle: { ...request.identity.bundle, provisionerVersion: "2026.11.29.5" as const,
      bundleSha256: "558f99c2f61d789283c2704a4f10bfcbcc09d3544c5e98000fee60e25d1f2fce" } };
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("1035bcb325638a3aab5903b11ebeb08d6f18ee0fa4f8a4bad0010728429fb77b");
    expect(() => parseProviderDesktopWorkerIdentity({ ...prior, bundle: { ...prior.bundle, bundleSha256: request.identity.bundle.bundleSha256 } })).toThrow();
  });
  it("retains the .27.3 desktop identity and worker after the stock boot release", () => {
    const request = recovery();
    const prior = { ...request.identity, bundle: { ...request.identity.bundle, provisionerVersion: "2026.11.27.3" as const,
      bundleSha256: "db5527a2e26b32897a5c7719acb3f428eb2619ea472820a7c9169f064c49c87d" } };
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("0b6bf6d183eb8fd4e7233895e54c663f945572e822cb18c2a886b28d36b588be");
    expect(() => parseProviderDesktopWorkerIdentity({ ...prior, bundle: { ...prior.bundle, bundleSha256: request.identity.bundle.bundleSha256 } })).toThrow();
  });
  it("retains .05.6 recovery with its original worker instead of the current bundle", () => {
    const request = recovery(), prior = parseProviderDesktopWorkerIdentity({ ...request.identity, bundle: { ...request.identity.bundle,
      provisionerVersion: "2026.09.05.6", bundleSha256: "1226dfc97e54f745b84b934e89246adc4453f85b3bdad1e14fc892d9ff5d1da4" } });
    const plan = buildProviderDesktopWorkerPlan({ ...request, identity: prior }, clock);
    expect(plan.identity).toEqual(prior);
    expect(plan.script).toContain("69d9f21cfb5e592ce1d0fa2f587cb22812c6bb7e9543fa7233780910951b4a42");
    expect(plan.script).not.toContain("3bc2aca851d67270b801e0885ac161c4cd71d274bc74ead91732f7a5e786bbd0");
    expect(() => parseProviderDesktopWorkerIdentity({ ...prior, bundle: { ...prior.bundle, provisionerVersion: "2026.09.05.7" } })).toThrow();
  });
  it("binds exact release and desktop closure bytes without changing public v1 admission", () => {
    const plan = buildProviderDesktopWorkerPlan(input, clock), manifest = providerGuestBundleManifest(input.scope, input.assets);
    const rows = manifest.filter(row => row.path === "remote-desktop/provider-service-owner.py")
      .map(row => [row.path, row.sha256, row.size, row.mode]);
    expect(plan.identity.desktopCleanup).toEqual({profile: "desktop-owned-services-v1",
      closureSha256: createHash("sha256").update(JSON.stringify(rows) + "\n").digest("hex")});
    expect(encodedRequest(plan.script)).toEqual({action: "start", identity: plan.identity, clock, manifest, launch: input.launch});
    expect(JSON.stringify(plan.identity)).not.toContain("fixture-private-tunnel");
    expect(plan.script).not.toContain("fixture-private-tunnel"); // Still private stdin, NEVER log scripts.
    expect(() => buildProviderGuestWorkerPlan(input as never, clock)).toThrow("Invalid provider guest worker request");
    expect(() => buildProviderGuestWorkerPlan(recovery() as never, clock)).toThrow("Invalid provider guest worker request");
  });
  it("requires the actual Python parser and desktop closure validator to accept the generated document", () => {
    const request = encodedRequest(buildProviderDesktopWorkerPlan(input, clock).script);
    const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", `import json, runpy, sys
worker = runpy.run_path("provisioner/hivra-provider-worker.py", run_name="fixture_worker")
installer = runpy.run_path("provisioner/hivra-install-agent.py", run_name="fixture_installer")
request = json.load(sys.stdin)
expected = worker["identity"](request["identity"])
worker["desktop_rows"](expected, request["manifest"])
worker["check_launch"](expected, installer["parse_launch"](worker["encode"](request["launch"]), provider_desktop=True))
`], {input: JSON.stringify(request), encoding: "utf8", timeout: 10_000});
    expect({status: result.status, stdout: result.stdout, stderr: result.stderr}).toEqual({status: 0, stdout: "", stderr: ""});
  });
  it.each(["modelKey", "modelBaseUrl", "model", "substrate", "kind", "version", "origin", "computer", "control", "authority_computer", "authority_tunnel", "extra", "both_access", "no_access"])(
    "rejects invalid %s before a command is produced", field => {
      const value = structuredClone(input) as unknown as {launch: Record<string, unknown>; authority: typeof input.authority; assets: typeof input.assets};
      value.assets = input.assets;
      if (["modelKey", "modelBaseUrl", "model"].includes(field)) value.launch[field] = "private-value";
      if (field === "substrate") value.launch.computerSubstrate = "proxmox-kvm";
      if (field === "kind") value.launch.agentKind = "codex";
      if (field === "version") value.launch.version = 1;
      if (field === "origin") value.launch.publicOrigin = "https://other.example.test";
      if (field === "computer") value.launch.computerId = input.operationId;
      if (field === "control") value.launch.controlOrigin = "https://other.example.test";
      if (field === "authority_computer") value.authority.computerId = input.operationId;
      if (field === "authority_tunnel") value.authority.access.tunnelId = input.operationId;
      if (field === "extra") value.launch.command = "arbitrary";
      if (field === "both_access") value.launch.accessHostname = "8-8-8-8.sslip.io";
      if (field === "no_access") value.launch.tunnelToken = null;
      expect(() => buildProviderDesktopWorkerPlan(value as ProviderDesktopWorkerInput, clock)).toThrow("Invalid provider desktop worker request");
    });
  it.each(["http://native.example.test", "https://native.example.test/", "https://native.example.test:443", "https://user@native.example.test",
    "https://Native.example.test", "https://xn--bcher-kva.example.test", "https://native.example.test?key=value", "https://native.example.test\n"])(
    "rejects non-canonical desktop origin %s", publicOrigin => {
      expect(() => buildProviderDesktopWorkerPlan({...input, launch: {...input.launch, publicOrigin}}, clock)).toThrow();
    });
  it("binds standalone direct HTTPS too and validates address octets", () => {
    const direct = {...input, authority: {...input.authority, access: {mode: "direct-https" as const, hostname: "8-8-8-8.sslip.io", tunnelId: null}}, launch: {...input.launch,
      tunnelToken: null, accessHostname: "8-8-8-8.sslip.io", publicOrigin: "https://8-8-8-8.sslip.io"}};
    expect(buildProviderDesktopWorkerPlan(direct, clock).identity.version).toBe(3);
    for (const hostname of ["203-0-113-9.sslip.io", "256-8-8-8.sslip.io", "008-8-8-8.sslip.io"]) {
      expect(() => buildProviderDesktopWorkerPlan({...direct, launch: {...direct.launch, accessHostname: hostname}}, clock)).toThrow();
    }
  });
  it.each(["hivra-provider-worker.py", "remote-desktop/install-guest.py", "remote-desktop/provider-service-owner.py", "remote-desktop/provider-service-plan.py", "README.md", "VERSION"])(
    "rejects drift in exact pinned release file %s", filename => {
      const assets = input.assets.map(asset => asset.relativePath === filename ? {...asset, content: Buffer.alloc(asset.content.length)} : asset);
      expect(() => buildProviderDesktopWorkerPlan({...input, assets}, clock)).toThrow();
    });
  it.each(["operation", "agent", "scope", "bundle", "closure", "profile", "old_version", "extra"])("rejects recovery identity drift: %s", field => {
    const value = recovery();
    if (field === "operation") value.identity.operationId = input.agentId;
    if (field === "agent") value.identity.agentId = input.operationId;
    if (field === "scope") value.identity.bundle.scopeSha256 = "f".repeat(64);
    if (field === "bundle") value.identity.bundle.bundleSha256 = "f".repeat(64);
    if (field === "closure") value.identity.desktopCleanup.closureSha256 = "f".repeat(64);
    if (field === "profile") Object.assign(value.identity.desktopCleanup, {profile: "other"});
    if (field === "old_version") Object.assign(value.identity.bundle, {provisionerVersion: "2026.08.31.2"});
    if (field === "extra") Object.assign(value.identity, {command: "private"});
    expect(() => buildProviderDesktopWorkerPlan(value, clock)).toThrow();
  });
  it("does not load the current installable bundle for original-operation recovery", () => {
    const input = recovery(), expected = buildProviderDesktopWorkerPlan(input, clock);
    try {
      jest.isolateModules(() => {
        jest.doMock("../portable-provisioner-contract", () => ({
          ...jest.requireActual("../portable-provisioner-contract"), PORTABLE_HIVRA_PROVISIONER_VERSION: "2099.01.01.1",
        }));
        const future = jest.requireActual<typeof import("../provider-desktop-worker")>("../provider-desktop-worker");
        expect(future.buildProviderDesktopWorkerPlan(input, clock)).toEqual(expected);
      });
    } finally { jest.dontMock("../portable-provisioner-contract"); }
    expect(encodedRequest(expected.script)).toEqual({action: "cancel", identity: input.identity, clock});
  });
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER - 479_999])("rejects unsafe guest clock %s", boottimeMs => {
    expect(() => buildProviderDesktopWorkerPlan(recovery(), {...clock, boottimeMs})).toThrow("Invalid provider desktop worker request");
  });
  it("parses the original strict identity without carrying access credentials", () => {
    const {identity} = recovery();
    expect(parseProviderDesktopWorkerIdentity(identity)).toEqual(identity);
    expect(() => parseProviderDesktopWorkerIdentity({...identity, tunnelToken: input.launch.tunnelToken}))
      .toThrow("Invalid provider desktop worker identity");
  });
  it("executes generated recovery wrappers against missing current, retained drift and pre-dispatch files", () => {
    const original = recovery();
    const fixture = Object.fromEntries((["status", "cancel"] as const).map(action => [action, {
      script: buildProviderDesktopWorkerPlan({...original, action}, clock).script,
      request: {action, identity: original.identity, clock},
    }]));
    const result = spawnSync("/usr/bin/python3", ["-I", "-B", "scripts/test-provider-native-controller.py"], {
      encoding: "utf8", timeout: 10_000, env: {PATH: "/usr/bin:/bin", LANG: "C", NODE_ENV: "test"},
      input: JSON.stringify({...fixture, source: input.assets.find(file => file.relativePath === "hivra-provider-worker.py")!.content.toString("base64")}),
    });
    expect({status: result.status, stdout: result.stdout, errors: result.status === 0 ? "" : result.stderr})
      .toEqual({status: 0, stdout: "", errors: ""});
    expect(result.stderr).toContain("Ran 1 test"); // 42 actual wrapper executions.
  });
  it("separates immutable installer outcomes from current-boot desktop cleanup proof", () => {
    const {identity} = recovery();
    const line = (value: unknown) => `HIVRA_PROVIDER_WORKER_V1 ${JSON.stringify(value)}\n`;
    const pending = {version: 3, identity, state: "failed", stopped: true, desktopCleanup: {state: "pending"}};
    const stopped = {...pending, desktopCleanup: {state: "verified_stopped", bootId: clock.bootId}};
    expect(parseProviderDesktopWorkerReceipt(line(pending), identity, clock)).toEqual(pending);
    expect(parseProviderDesktopWorkerReceipt(line(stopped), identity, clock)).toEqual(stopped);
    expect(parseProviderDesktopWorkerReceipt(line({...stopped, state: "succeeded"}), identity, clock).state).toBe("succeeded");
    const notStarted = {...stopped, state: "cancelled", desktopCleanup: {state: "not_started", bootId: clock.bootId}};
    expect(parseProviderDesktopWorkerReceipt(line(notStarted), identity, clock)).toEqual(notStarted);
    for (const invalid of [line({...stopped, version: 1}), line({...stopped, state: "running", stopped: false}),
      line({...stopped, desktopCleanup: {state: "verified_stopped"}}), line({...stopped, stopped: false}),
      line({...stopped, desktopCleanup: {state: "verified_stopped", bootId: input.agentId}}),
      line({...pending, desktopCleanup: {state: "pending", bootId: clock.bootId}}), line({...notStarted, state: "succeeded"}),
      line({...stopped, identity: {...identity, operationId: input.agentId}}), line(stopped) + "\n", line(stopped) + line(stopped),
      line(stopped).replace("\n", "\r\n"), "private\n" + line(stopped)]) {
      expect(() => parseProviderDesktopWorkerReceipt(invalid, identity, clock)).toThrow("Invalid provider desktop worker receipt");
    }
  });
});
