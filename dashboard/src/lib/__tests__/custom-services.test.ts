/** @jest-environment node */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCustomServiceEndpointUrl,
  buildHermesSetupPrompt,
  buildStarterServiceFile,
  CUSTOM_SERVICE_PRESETS,
  buildCustomServicesCaddyBlock,
  buildCustomServicesManifestJson,
  buildCustomServicesOptionsCaddyBlock,
  createStoredCustomService,
  getPublicCustomServices,
  getRuntimeCustomServices,
  MAX_CUSTOM_SERVICES_PER_INSTANCE,
  normalizeCustomServiceWorkingDir,
  validateCustomServiceInput,
  type RuntimeCustomService,
} from "@/lib/custom-services";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import { getPublicInstanceConfig } from "@/lib/instance-settings";

const TEST_ENCRYPTION_KEY = "a".repeat(64);

describe("custom-services domain", () => {
  const prevKey = process.env.ENCRYPTION_KEY;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
  });

  afterAll(() => {
    if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevKey;
  });

  it("validates slugs, reserved ports, workingDir traversal, duplicates, and max count", () => {
    expect(
      validateCustomServiceInput(
        {
          name: "Task Sync",
          slug: "task-sync",
          port: 8100,
          startCommand: "uv run uvicorn app:app --host 0.0.0.0 --port 8100",
          workingDir: "/workspace/task-sync",
        },
        [],
      ),
    ).toEqual({
      ok: true,
      value: {
        name: "Task Sync",
        slug: "task-sync",
        port: 8100,
        startCommand: "uv run uvicorn app:app --host 0.0.0.0 --port 8100",
        workingDir: "/workspace/task-sync",
        enabled: true,
      },
    });

    // Reserved slugs
    expect(
      validateCustomServiceInput({ name: "Bad", slug: "desktop", port: 8100 }, []),
    ).toEqual({ ok: false, error: expect.stringMatching(/reserved/i) });

    // Reserved internal ports (gateway 8642, profile range 8650-8670, dashboard 9119, sidecar 9090)
    for (const badPort of [80, 1023, 6080, 8642, 8655, 8787, 8789, 9090, 9119, 9223, 9224]) {
      const res = validateCustomServiceInput({ name: "Svc", slug: "svc", port: badPort }, []);
      expect(res.ok).toBe(false);
    }

    // Path traversal outside persistent volumes
    expect(normalizeCustomServiceWorkingDir("/etc")).toEqual({
      ok: false,
      error: expect.stringMatching(/persistent storage/i),
    });
    expect(normalizeCustomServiceWorkingDir("/workspace/../etc")).toEqual({
      ok: false,
      error: expect.stringMatching(/persistent storage/i),
    });
    expect(normalizeCustomServiceWorkingDir("/home/hermes/.hermes/apps/sync")).toEqual({
      ok: true,
      value: "/home/hermes/.hermes/apps/sync",
    });

    // Multi-line command rejected
    expect(
      validateCustomServiceInput(
        { name: "Svc", slug: "svc", port: 8100, startCommand: "echo a\necho b" },
        [],
      ),
    ).toEqual({ ok: false, error: expect.stringMatching(/single-line/i) });

    // Duplicates & max limit
    const existing = [
      { id: "1", slug: "task-sync", port: 8100 },
      { id: "2", slug: "s2", port: 8102 },
      { id: "3", slug: "s3", port: 8103 },
      { id: "4", slug: "s4", port: 8104 },
      { id: "5", slug: "s5", port: 8105 },
    ];
    expect(
      validateCustomServiceInput({ name: "Dup", slug: "task-sync", port: 8199 }, existing.slice(0, 1)),
    ).toEqual({ ok: false, error: expect.stringMatching(/slug/i) });
    expect(
      validateCustomServiceInput({ name: "DupPort", slug: "other", port: 8100 }, existing.slice(0, 1)),
    ).toEqual({ ok: false, error: expect.stringMatching(/port 8100/i) });
    expect(
      validateCustomServiceInput({ name: "TooMany", slug: "s6", port: 8106 }, existing),
    ).toEqual({ ok: false, error: expect.stringMatching(new RegExp(String(MAX_CUSTOM_SERVICES_PER_INSTANCE))) });
  });

  it("mints encrypted scoped tokens, redacts them from public config and command output, and omits them from manifest", () => {
    const { stored, token } = createStoredCustomService({
      name: "Task Sync",
      slug: "task-sync",
      port: 8100,
      startCommand: "node server.js",
      workingDir: "/workspace/task-sync",
      enabled: true,
    });

    expect(token).toMatch(/^hsvc_[a-f0-9]{64}$/);
    expect(stored.tokenPrefix).toBe(token.slice(0, 12));
    expect(stored.authTokenEncrypted).not.toContain(token);

    const config = { customServices: [stored] };
    const pubList = getPublicCustomServices(config);
    expect(pubList).toHaveLength(1);
    expect(JSON.stringify(pubList)).not.toContain(token);
    expect(JSON.stringify(pubList)).not.toContain(stored.authTokenEncrypted);

    const pubConfig = getPublicInstanceConfig(config);
    expect(JSON.stringify(pubConfig)).not.toContain(token);
    expect(JSON.stringify(pubConfig)).not.toContain(stored.authTokenEncrypted);

    const runtime = getRuntimeCustomServices(config);
    expect(runtime).toHaveLength(1);
    expect(runtime[0].authToken).toBe(token);

    const manifest = buildCustomServicesManifestJson(runtime);
    expect(manifest).not.toContain(token);
    expect(manifest).not.toContain("authToken");
    expect(JSON.parse(manifest)).toEqual({
      version: 1,
      services: [
        {
          slug: "task-sync",
          port: 8100,
          enabled: true,
          startCommand: "node server.js",
          workingDir: "/workspace/task-sync",
        },
      ],
    });

    expect(redactSensitiveCommandOutput(`curl -H "X: ${token}" https://box.test`)).not.toContain(token);
    expect(buildCustomServiceEndpointUrl("https://mybox.hermesos.cloud/", "task-sync")).toBe(
      "https://mybox.hermesos.cloud/services/task-sync",
    );
  });

  it("emits strictly isolated Caddyfile blocks and fail-closed 401 catch-all", () => {
    const svcToken = "hsvc_" + "1".repeat(64);
    const disabledToken = "hsvc_" + "2".repeat(64);
    const services: RuntimeCustomService[] = [
      {
        id: "1",
        slug: "task-sync",
        name: "Task Sync",
        port: 8100,
        enabled: true,
        authToken: svcToken,
      },
      {
        id: "2",
        slug: "paused-svc",
        name: "Paused",
        port: 8101,
        enabled: false,
        authToken: disabledToken,
      },
    ];

    expect(buildCustomServicesCaddyBlock("agent-123", [])).toBe("");
    expect(buildCustomServicesOptionsCaddyBlock([])).toBe("");

    const block = buildCustomServicesCaddyBlock("agent-123", services);
    expect(block).toContain(`header Authorization "Bearer ${svcToken}"`);
    expect(block).toContain(`header X-Hivra-Service-Token "${svcToken}"`);
    expect(block).toContain("path /services/task-sync /services/task-sync/*");
    expect(block).toContain("uri strip_prefix /services/task-sync");
    expect(block).toContain("reverse_proxy agent-123-gateway:8100");
    expect(block).toContain("header_up -Authorization");
    expect(block).toContain("header_up -X-Hivra-Service-Token");
    expect(block).toContain("header_up -Cookie");
    expect(block).toContain('header_down Access-Control-Allow-Origin "*"');
    expect(block).toContain('header_up X-Hivra-Service "task-sync"');
    expect(block).not.toContain(disabledToken);
    expect(block).toContain("@customServicesUnauthed path /services /services/*");
    expect(block).toMatch(/@customServicesUnauthed path \/services \/services\/\*[\s\S]*respond 401/);
  });

  it("generates syntactically valid Python+SQLite and Node starter servers and a tailored Hermes prompt", () => {
    expect(CUSTOM_SERVICE_PRESETS.map((p) => p.id)).toEqual([
      "python-sqlite",
      "fastapi-uv",
      "node-http",
      "custom",
    ]);

    const pyStarter = buildStarterServiceFile("python-sqlite");
    const nodeStarter = buildStarterServiceFile("node-http");
    expect(pyStarter.filename).toBe("server.py");
    expect(nodeStarter.filename).toBe("server.js");

    const tmp = mkdtempSync(join(tmpdir(), "hivra-starter-check-"));
    try {
      const pyPath = join(tmp, pyStarter.filename);
      const jsPath = join(tmp, nodeStarter.filename);
      writeFileSync(pyPath, pyStarter.content, "utf8");
      writeFileSync(jsPath, nodeStarter.content, "utf8");

      const pyCheck = spawnSync("python3", ["-m", "py_compile", pyPath], { encoding: "utf8" });
      expect(pyCheck.status).toBe(0);

      const jsCheck = spawnSync("node", ["--check", jsPath], { encoding: "utf8" });
      expect(jsCheck.status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const prompt = buildHermesSetupPrompt({
      name: "Task Sync",
      slug: "task-sync",
      port: 8100,
      workingDir: "/workspace/services/task-sync",
      startCommand: "python3 server.py",
      endpointUrl: "https://mybox.hermesos.cloud/services/task-sync",
    });
    expect(prompt).toContain("/workspace/services/task-sync");
    expect(prompt).toContain("0.0.0.0:8100");
    expect(prompt).toContain("HIVRA_SERVICE_DATA_DIR");
    expect(prompt).toContain("https://mybox.hermesos.cloud/services/task-sync");
  });
});

describe("custom-services hardening regressions", () => {
  it("strips trailing slashes in linear time without regex backtracking", () => {
    const manySlashes = "https://example.com" + "/".repeat(50000);
    expect(buildCustomServiceEndpointUrl(manySlashes, "api")).toBe("https://example.com/services/api");
    expect(normalizeCustomServiceWorkingDir("/workspace/app" + "/".repeat(100))).toEqual({
      ok: true,
      value: "/workspace/app",
    });
  });

  it("starter templates close SQLite connections, reject >1MiB with 413, and use unique temp files", () => {
    const py = buildStarterServiceFile("python-sqlite");
    expect(py.content).toContain("closing(get_db())");
    expect(py.content).toContain("413");
    expect(py.content).toContain("expected_json_object");

    const node = buildStarterServiceFile("node-http");
    expect(node.content).toContain("413");
    expect(node.content).toContain("crypto.randomUUID()");
    expect(node.content).toContain("expected_json_object");
  });
});
