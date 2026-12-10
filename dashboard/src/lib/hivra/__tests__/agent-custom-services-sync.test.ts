import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import {
  buildGuestCustomServicesManifestJson,
  HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
  normalizeCustomServiceWorkingDir,
  validateCustomServiceInput,
  type RuntimeCustomService,
} from "@/lib/custom-services";
import {
  buildHivraAgentCustomServicesProbeScript,
  buildHivraAgentCustomServicesSyncScript,
  HIVRA_CUSTOM_SERVICES_PROXY_SOURCE,
  systemdExecQuote,
} from "@/lib/hivra/agent-custom-services-sync";
import { parseCustomServicesProbeOutput } from "@/lib/services/custom-services-sync";
import { sanitizeHivraAgentRow } from "@/lib/hivra/agent-llm";

function startEchoServer(
  label: string,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            label,
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind echo server"));
        return;
      }
      resolve({
        server,
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to reserve port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function httpRequest(
  port: number,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function startProxyProcess(env: Record<string, string>): Promise<{
  proc: ChildProcess;
  stop: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-cs-proxy-"));
    const scriptPath = path.join(dir, "proxy.cjs");
    fs.writeFileSync(scriptPath, HIVRA_CUSTOM_SERVICES_PROXY_SOURCE, { mode: 0o644 });
    const proc = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill("SIGKILL");
        fs.rmSync(dir, { recursive: true, force: true });
        reject(new Error(`proxy failed to start in time: ${stderr}`));
      }
    }, 5000);
    proc.stdout?.on("data", (buf) => {
      if (!settled && buf.toString("utf8").includes("HIVRA_CUSTOM_SERVICES_PROXY_LISTENING")) {
        settled = true;
        clearTimeout(timer);
        resolve({
          proc,
          stop: async () => {
            if (!proc.killed) {
              proc.kill("SIGTERM");
              await new Promise((r) => proc.once("exit", r));
            }
            fs.rmSync(dir, { recursive: true, force: true });
          },
        });
      }
    });
    proc.stderr?.on("data", (buf) => {
      stderr += buf.toString("utf8");
    });
    proc.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fs.rmSync(dir, { recursive: true, force: true });
        reject(new Error(`proxy exited early (${code}): ${stderr}`));
      }
    });
  });
}

describe("agent-custom-services-sync — live scoped proxy", () => {
  it("enforces per-service SHA-256 token isolation, strips auth headers, and proxies non-service routes transparently", async () => {
    const chatServer = await startEchoServer("chat-8081");
    const tasksServer = await startEchoServer("tasks-svc");
    const notesServer = await startEchoServer("notes-svc");
    const proxyPort = await getFreePort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-cs-manifest-"));
    const manifestPath = path.join(tmpDir, "manifest.json");

    const tasksToken = `hsvc_${crypto.randomBytes(32).toString("hex")}`;
    const notesToken = `hsvc_${crypto.randomBytes(32).toString("hex")}`;
    const disabledToken = `hsvc_${crypto.randomBytes(32).toString("hex")}`;

    const services: RuntimeCustomService[] = [
      {
        id: "svc-tasks",
        slug: "tasks",
        name: "Tasks",
        port: tasksServer.port,
        workingDir: "/home/bux/services/tasks",
        enabled: true,
        authToken: tasksToken,
      },
      {
        id: "svc-notes",
        slug: "notes",
        name: "Notes",
        port: notesServer.port,
        workingDir: "/home/bux/services/notes",
        enabled: true,
        authToken: notesToken,
      },
      {
        id: "svc-disabled",
        slug: "paused",
        name: "Paused",
        port: notesServer.port,
        workingDir: "/home/bux/services/paused",
        enabled: false,
        authToken: disabledToken,
      },
    ];

    const manifestJson = buildGuestCustomServicesManifestJson(services);
    expect(manifestJson).not.toContain(tasksToken);
    expect(manifestJson).not.toContain(notesToken);
    expect(manifestJson).toContain("tokenSha256");
    fs.writeFileSync(manifestPath, manifestJson, { mode: 0o600 });

    const proxy = await startProxyProcess({
      HIVRA_CUSTOM_PROXY_PORT: String(proxyPort),
      HIVRA_CHAT_UPSTREAM_PORT: String(chatServer.port),
      HIVRA_CUSTOM_MANIFEST_PATH: manifestPath,
    });

    try {
      // 1. Valid Bearer token reaches /services/tasks/items?x=1 with stripped prefix & stripped auth/cookie/forwarding headers
      const okBearer = await httpRequest(proxyPort, "/services/tasks/items?x=1", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tasksToken}`,
          Cookie: "hivra_session=secret-cookie",
          Origin: "https://app.example.com",
          "X-Forwarded-For": "198.51.100.10",
          "CF-Connecting-IP": "203.0.113.20",
          "Content-Type": "application/json",
        },
        body: '{"title":"Buy milk"}',
      });
      expect(okBearer.status).toBe(200);
      expect(okBearer.headers["access-control-allow-origin"]).toBe("*");
      const okPayload = JSON.parse(okBearer.body);
      expect(okPayload.label).toBe("tasks-svc");
      expect(okPayload.url).toBe("/items?x=1");
      expect(okPayload.body).toBe('{"title":"Buy milk"}');
      expect(okPayload.headers.authorization).toBeUndefined();
      expect(okPayload.headers["x-hivra-service-token"]).toBeUndefined();
      expect(okPayload.headers.cookie).toBeUndefined();
      expect(okPayload.headers.origin).toBeUndefined();
      expect(okPayload.headers["x-forwarded-for"]).toBeUndefined();
      expect(okPayload.headers["cf-connecting-ip"]).toBeUndefined();
      expect(okPayload.headers["x-hivra-service"]).toBe("tasks");
      expect(okPayload.headers["x-forwarded-prefix"]).toBe("/services/tasks");

      // 1b. CORS preflight OPTIONS on /services/* succeeds without credentials
      const preflight = await httpRequest(proxyPort, "/services/tasks/items", {
        method: "OPTIONS",
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe("*");

      // 2. Valid X-Hivra-Service-Token works on exact /services/tasks root
      const okHeader = await httpRequest(proxyPort, "/services/tasks", {
        headers: { "X-Hivra-Service-Token": tasksToken },
      });
      expect(okHeader.status).toBe(200);
      expect(JSON.parse(okHeader.body).url).toBe("/");

      // 3. Missing or wrong token returns 401 with no-store
      const noToken = await httpRequest(proxyPort, "/services/tasks/items");
      expect(noToken.status).toBe(401);
      expect(noToken.headers["cache-control"]).toBe("no-store");

      // 4. Cross-service token (tasksToken on /services/notes) is rejected with 401
      const crossSlug = await httpRequest(proxyPort, "/services/notes/items", {
        headers: { Authorization: `Bearer ${tasksToken}` },
      });
      expect(crossSlug.status).toBe(401);

      // 5. Disabled, unknown, or dot-traversal slug returns 404
      const disabledRes = await httpRequest(proxyPort, "/services/paused/health", {
        headers: { Authorization: `Bearer ${disabledToken}` },
      });
      expect(disabledRes.status).toBe(404);
      const unknownRes = await httpRequest(proxyPort, "/services/missing/health", {
        headers: { Authorization: `Bearer ${tasksToken}` },
      });
      expect(unknownRes.status).toBe(404);
      const traversalRes = await httpRequest(proxyPort, "/services/tasks/../notes/items", {
        headers: { Authorization: `Bearer ${tasksToken}` },
      });
      expect(traversalRes.status).toBe(404);
      const encodedTraversalRes = await httpRequest(proxyPort, "/services/tasks/%2e%2e/notes", {
        headers: { Authorization: `Bearer ${tasksToken}` },
      });
      expect(encodedTraversalRes.status).toBe(404);
      const mixedTraversalRes = await httpRequest(proxyPort, "/services/tasks/%2e./notes", {
        headers: { Authorization: `Bearer ${tasksToken}` },
      });
      expect(mixedTraversalRes.status).toBe(404);

      // 6. Non-/services/* routes pass transparently to chat upstream preserving cookies
      const healthRes = await httpRequest(proxyPort, "/healthz", {
        headers: { Cookie: "hivra_session=owner-cookie" },
      });
      expect(healthRes.status).toBe(200);
      const healthPayload = JSON.parse(healthRes.body);
      expect(healthPayload.label).toBe("chat-8081");
      expect(healthPayload.url).toBe("/healthz");
      expect(healthPayload.headers.cookie).toBe("hivra_session=owner-cookie");

      // 7. Symlinked manifest fails closed (O_NOFOLLOW)
      const targetCopy = path.join(tmpDir, "real.json");
      fs.renameSync(manifestPath, targetCopy);
      fs.symlinkSync(targetCopy, manifestPath);
      const symlinkRes = await httpRequest(proxyPort, "/services/tasks/items", {
        headers: { Authorization: `Bearer ${tasksToken}` },
      });
      expect(symlinkRes.status).toBe(404);
    } finally {
      await proxy.stop();
      await Promise.all([chatServer.close(), tasksServer.close(), notesServer.close()]);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("agent-custom-services-sync — script and validation invariants", () => {
  it("validates /home/bux working directories and blocks reserved hivra-agent ports", () => {
    expect(
      normalizeCustomServiceWorkingDir("/home/bux/services/tasks", HIVRA_AGENT_CUSTOM_SERVICE_ROOT),
    ).toEqual({ ok: true, value: "/home/bux/services/tasks" });
    expect(
      normalizeCustomServiceWorkingDir("/etc/passwd", HIVRA_AGENT_CUSTOM_SERVICE_ROOT).ok,
    ).toBe(false);
    expect(
      normalizeCustomServiceWorkingDir("/home/bux/../root", HIVRA_AGENT_CUSTOM_SERVICE_ROOT).ok,
    ).toBe(false);

    for (const reservedPort of [8080, 8081, 9119, 9120, 7681, 7682, 9222]) {
      const check = validateCustomServiceInput(
        {
          name: "Tasks",
          slug: "tasks",
          port: reservedPort,
          workingDir: "/home/bux/services/tasks",
        },
        [],
        { workspaceRoot: HIVRA_AGENT_CUSTOM_SERVICE_ROOT },
      );
      expect(check.ok).toBe(false);
    }
  });

  it("builds a hardened guest sync script using sudo -u bux, no chown -R, systemd units, and healthz rollback", () => {
    const token = `hsvc_${"a".repeat(64)}`;
    const script = buildHivraAgentCustomServicesSyncScript({
      services: [
        {
          id: "svc-1",
          slug: "tasks",
          name: "Tasks",
          port: 8100,
          startCommand: "python3 server.py",
          workingDir: "/home/bux/services/tasks",
          enabled: true,
          authToken: token,
        },
      ],
      scaffold: {
        workingDir: "/home/bux/services/tasks",
        filename: "server.py",
        content: "print('ok')\n",
      },
    });

    expect(script).toContain("sudo -u bux");
    expect(script).not.toContain("chown -R");
    expect(script).not.toContain(token);
    expect(script).toContain("hivra-custom-services-proxy.service");
    expect(script).toContain("bux-hivra-chat.service.d/20-custom-services.conf");
    expect(script).toContain("hivra-custom-svc-tasks.service");
    expect(script).toContain("rollback_proxy");
    expect(script).toContain("CUSTOM_SERVICES_SYNC_OK");

    expect(systemdExecQuote("python3 server.py --port $PORT --fmt %s")).toBe(
      '"python3 server.py --port $$PORT --fmt %%s"',
    );
    expect(() => systemdExecQuote("echo ok\nUser=root")).toThrow();

    const sanitized = sanitizeHivraAgentRow({
      id: "agent-1",
      status: "running",
      custom_services: [{ id: "svc-1", authTokenEncrypted: "enc:secret" }],
      custom_services_version: 2,
    }) as Record<string, unknown>;
    expect(sanitized.custom_services).toBeUndefined();
    expect(sanitized.custom_services_version).toBeUndefined();

    const probe = buildHivraAgentCustomServicesProbeScript([{ slug: "tasks", port: 8100 }]);
    const probeRun = spawnSync("/bin/bash", [], { input: probe, encoding: "utf8" });
    expect(probeRun.status).toBe(0);
    expect(probeRun.stdout).toContain("HIVRA_CUSTOM_SERVICES_PROBE ");
    const parsedProbe = parseCustomServicesProbeOutput(probeRun.stdout);
    expect(parsedProbe.tasks).toBeDefined();
    expect(typeof parsedProbe.tasks.listening).toBe("boolean");
  });
});
