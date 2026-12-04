/** @jest-environment node */

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildWebUIBootstrapScript,
  buildWebUICaddyfile,
  buildWebUICompose,
  buildWebUIProvisioningArtifacts,
  type WebUIDeployParams,
} from "@/lib/services/webui-instance-builder";
import type { RuntimeCustomService } from "@/lib/custom-services";

const baseParams: WebUIDeployParams = {
  instanceId: "inst-custom-1",
  containerName: "agent-inst-custom-1",
  fqdn: "agent.example.com",
  cpuLimit: 2,
  ramLimit: 4096,
  llmApiKey: "provider-key",
  inferenceProvider: "custom",
  defaultModel: "deepseek-v3.2",
  baseUrl: "https://crof.ai/v1",
  webuiPassword: "dashboard-master-token",
};

const sampleService: RuntimeCustomService = {
  id: "svc-1",
  slug: "task-sync",
  name: "Task Sync",
  port: 8100,
  startCommand: "python3 /workspace/task-sync/server.py",
  workingDir: "/workspace/task-sync",
  enabled: true,
  authToken: "hsvc_" + "9".repeat(64),
};

describe("WebUI custom services integration", () => {
  it("produces byte-identical Caddyfile when no custom services are configured", () => {
    const withoutOpt = buildWebUICaddyfile("agent.example.com", "agent-1", "master-tok", {
      instanceId: "1",
    });
    const withEmpty = buildWebUICaddyfile("agent.example.com", "agent-1", "master-tok", {
      instanceId: "1",
      customServices: [],
    });
    expect(withEmpty).toBe(withoutOpt);
    expect(withoutOpt).not.toContain("@customServicesUnauthed");
  });

  it("places scoped /services routes BEFORE webfree/public/dashboard handlers and isolates tokens", () => {
    const caddy = buildWebUICaddyfile("agent.example.com", "agent-1", "master-tok", {
      instanceId: "1",
      customServices: [sampleService],
    });

    const svcHandlerIdx = caddy.indexOf("handle @custom_svc_task_sync_bearer");
    const svcUnauthedIdx = caddy.indexOf("handle @customServicesUnauthed");
    const desktopDocIdx = caddy.indexOf("handle @hermesDesktopDocument");
    const authBearerIdx = caddy.indexOf("handle @authBearer");

    expect(svcHandlerIdx).toBeGreaterThan(0);
    expect(svcUnauthedIdx).toBeGreaterThan(svcHandlerIdx);
    expect(desktopDocIdx).toBeGreaterThan(svcUnauthedIdx);
    expect(authBearerIdx).toBeGreaterThan(svcUnauthedIdx);

    // Service token never appears in @authBearer or @desktopBearer
    const authBearerLine = caddy
      .split("\n")
      .find((line) => line.includes("@authBearer header Authorization"));
    expect(authBearerLine).toContain("master-tok");
    expect(authBearerLine).not.toContain(sampleService.authToken);
  });

  it("mounts custom-services dir read-only in compose and stages manifest atomically in bootstrap", () => {
    const artifacts = buildWebUIProvisioningArtifacts({
      ...baseParams,
      customServices: [sampleService],
    });

    expect(artifacts.composeYaml).toContain(
      "- ./custom-services:/opt/hermes-platform/custom-services:ro",
    );
    expect(artifacts.customServicesManifestFile).not.toContain(sampleService.authToken);
    expect(JSON.parse(artifacts.customServicesManifestFile).services).toHaveLength(1);

    const script = buildWebUIBootstrapScript(artifacts, baseParams, { mode: "update" });
    expect(script).toContain('mkdir -p "$INSTANCE_DIR/custom-services"');
    expect(script).toContain("mv -f custom-services/manifest.json.tmp custom-services/manifest.json");
  });

  it("compiles and executes the embedded Python gateway-supervisor custom services loop with env scrubbing", () => {
    const compose = buildWebUICompose({
      ...baseParams,
      image: "ghcr.io/ashneil12/hermes-webui:stable",
      agentImage: "ghcr.io/ashneil12/vanilla-hermes-agent:stable",
      customServices: [sampleService],
    });

    const pyStart = compose.indexOf("exec python3 - <<'PY'\n");
    const pyEnd = compose.indexOf("\n          PY\n", pyStart);
    expect(pyStart).toBeGreaterThan(0);
    expect(pyEnd).toBeGreaterThan(pyStart);

    const rawPy = compose
      .slice(pyStart + "exec python3 - <<'PY'\n".length, pyEnd)
      .split("\n")
      .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
      .join("\n");

    const tmp = mkdtempSync(join(tmpdir(), "hivra-custom-svc-test-"));
    try {
      const pyFile = join(tmp, "supervisor.py");
      writeFileSync(pyFile, rawPy, "utf8");

      // 1. Verify valid Python syntax
      const compile = spawnSync("python3", ["-m", "py_compile", pyFile], { encoding: "utf8" });
      expect(compile.status).toBe(0);

      // 2. Run a real behavior harness against manage_custom_services extracted from the exact script
      const workspaceDir = join(tmp, "workspace");
      const hermesHome = join(tmp, "hermes-home");
      const manifestDir = join(tmp, "manifest-dir");
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(hermesHome, { recursive: true });
      mkdirSync(manifestDir, { recursive: true });
      const manifestPath = join(manifestDir, "manifest.json");
      const envDumpPath = join(workspaceDir, "env_dump.json");
      writeFileSync(
        join(workspaceDir, "svc.py"),
        `import json, os, time\nopen(${JSON.stringify(envDumpPath)}, "w").write(json.dumps(dict(os.environ)))\ntime.sleep(30)\n`,
        "utf8",
      );

      const harnessCode = `
import json, os, sys, time
from pathlib import Path

src = Path(${JSON.stringify(pyFile)}).read_text(encoding="utf-8")
# Slice off the infinite while True loop so we can drive manage_custom_services directly
cut = src.index(chr(10) + "while True:")
ns = {}
exec(compile(src[:cut], "supervisor.py", "exec"), ns)

ns["CUSTOM_SERVICES_MANIFEST"] = Path(${JSON.stringify(manifestPath)})
ns["base_home"] = Path(${JSON.stringify(hermesHome)})
orig_resolve = ns["resolve_custom_service_cwd"]
ns["resolve_custom_service_cwd"] = lambda _raw: Path(${JSON.stringify(workspaceDir)})
orig_build_env = ns["build_custom_service_env"]
def patched_env(slug, port):
    e = orig_build_env(slug, port)
    e["HIVRA_SERVICE_DATA_DIR"] = str(Path(${JSON.stringify(workspaceDir)}) / "services" / slug / "data")
    return e
ns["build_custom_service_env"] = patched_env

# Patch data dir mkdir path for macOS test host where /workspace doesn't exist
manifest = {
    "version": 1,
    "services": [{
        "slug": "task-sync",
        "port": 8100,
        "enabled": True,
        "workingDir": ${JSON.stringify(workspaceDir)},
        "startCommand": "python3 svc.py"
    }]
}
Path(${JSON.stringify(manifestPath)}).write_text(json.dumps(manifest), encoding="utf-8")
# Override Path('/workspace/services/...') mkdir by executing manage_custom_services with a temp patch on Path.mkdir
orig_mkdir = Path.mkdir
def safe_mkdir(self, *args, **kwargs):
    if str(self).startswith("/workspace"):
        return
    return orig_mkdir(self, *args, **kwargs)
Path.mkdir = safe_mkdir

ns["manage_custom_services"]()
assert "task-sync" in ns["custom_service_children"], "expected task-sync to start"
# Wait briefly for child to write env_dump.json
for _ in range(40):
    if Path(${JSON.stringify(envDumpPath)}).exists():
        break
    time.sleep(0.1)
assert Path(${JSON.stringify(envDumpPath)}).exists(), "child did not write env dump"

# Bump restartNonce and verify supervisor restarts the process with a new PID
first_pid = ns["custom_service_children"]["task-sync"].pid
manifest["services"][0]["restartNonce"] = "r2"
Path(${JSON.stringify(manifestPath)}).write_text(json.dumps(manifest), encoding="utf-8")
ns["manage_custom_services"]()
assert "task-sync" in ns["custom_service_children"], "expected task-sync to relaunch after restartNonce"
assert ns["custom_service_children"]["task-sync"].pid != first_pid, "expected new PID after restartNonce"

# Disable service and verify supervisor stops it
manifest["services"][0]["enabled"] = False
Path(${JSON.stringify(manifestPath)}).write_text(json.dumps(manifest), encoding="utf-8")
ns["manage_custom_services"]()
assert "task-sync" not in ns["custom_service_children"], "expected task-sync to stop when disabled"
print("HARNESS_OK")
`;

      const run = spawnSync("python3", ["-c", harnessCode], {
        encoding: "utf8",
        env: {
          ...process.env,
          HERMES_HOME: hermesHome,
          HERMES_WEBUI_AGENT_DIR: join(hermesHome, "hermes-agent"),
          API_SERVER_KEY: "super-secret-dashboard-key",
          OPENAI_API_KEY: "sk-secret-llm-key",
          HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: "super-secret-password",
        },
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("HARNESS_OK");

      const dumpedEnv = JSON.parse(readFileSync(envDumpPath, "utf8")) as Record<string, string>;
      expect(dumpedEnv.HOST).toBe("0.0.0.0");
      expect(dumpedEnv.PORT).toBe("8100");
      expect(dumpedEnv.HIVRA_SERVICE_SLUG).toBe("task-sync");
      expect(dumpedEnv.HIVRA_SERVICE_PREFIX).toBe("/services/task-sync");
      expect(dumpedEnv.API_SERVER_KEY).toBeUndefined();
      expect(dumpedEnv.OPENAI_API_KEY).toBeUndefined();
      expect(dumpedEnv.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
