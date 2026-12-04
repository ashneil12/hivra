import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const BENCH_ADAPTER_NAMES = Object.freeze([
  "hivra",
  "docker",
  "gvisor",
  "jasmine",
  "e2b",
  "daytona",
]);

function makeSkippedAdapter(name, reason) {
  return {
    name,
    configured: false,
    skipReason: reason,
    async create() {
      throw new Error(`${name} adapter not configured: ${reason}`);
    },
    async exec() {
      throw new Error(`${name} adapter not configured: ${reason}`);
    },
    async writeFile() {
      throw new Error(`${name} adapter not configured: ${reason}`);
    },
    async readFile() {
      throw new Error(`${name} adapter not configured: ${reason}`);
    },
    async destroy() {},
  };
}

function createDockerAdapter(name, runtimeFlag) {
  const image = process.env.FAIRBENCH_DOCKER_IMAGE || "alpine:3.20";
  return {
    name,
    configured: true,
    skipReason: null,
    async create() {
      const args = ["run", "-d", "--rm"];
      if (runtimeFlag) args.push("--runtime", runtimeFlag);
      args.push(image, "sleep", "300");
      const { stdout } = await execFileAsync("docker", args, { timeout: 60_000 });
      return { id: stdout.trim() };
    },
    async exec(handle, cmd) {
      const { stdout } = await execFileAsync("docker", ["exec", handle.id, "sh", "-lc", cmd], { timeout: 60_000 });
      return { stdout };
    },
    async writeFile(handle, guestPath, contentBase64) {
      await execFileAsync(
        "docker",
        ["exec", handle.id, "sh", "-lc", `printf '%s' "${contentBase64}" | base64 -d > "${guestPath}"`],
        { timeout: 60_000 },
      );
    },
    async readFile(handle, guestPath) {
      const { stdout } = await execFileAsync(
        "docker",
        ["exec", handle.id, "sh", "-lc", `base64 "${guestPath}" | tr -d '\n'`],
        { timeout: 60_000 },
      );
      return stdout.trim();
    },
    async destroy(handle) {
      await execFileAsync("docker", ["rm", "-f", handle.id], { timeout: 30_000 }).catch(() => {});
    },
  };
}

function createHttpSandboxAdapter(name, baseUrl, apiKey) {
  const cleanBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const headers = {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  return {
    name,
    configured: true,
    skipReason: null,
    async create() {
      const res = await fetch(`${cleanBase}/sandboxes`, { method: "POST", headers, body: JSON.stringify({}) });
      if (!res.ok) throw new Error(`${name} create failed: HTTP ${res.status}`);
      const data = await res.json();
      return { id: String(data.id ?? data.sandboxId) };
    },
    async exec(handle, cmd) {
      const res = await fetch(`${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({ cmd }),
      });
      if (!res.ok) throw new Error(`${name} exec failed: HTTP ${res.status}`);
      return res.json();
    },
    async writeFile(handle, guestPath, contentBase64) {
      const res = await fetch(`${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}/files`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ path: guestPath, contentBase64 }),
      });
      if (!res.ok) throw new Error(`${name} writeFile failed: HTTP ${res.status}`);
    },
    async readFile(handle, guestPath) {
      const res = await fetch(
        `${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}/files?path=${encodeURIComponent(guestPath)}`,
        { headers },
      );
      if (!res.ok) throw new Error(`${name} readFile failed: HTTP ${res.status}`);
      const data = await res.json();
      return String(data.contentBase64 ?? "");
    },
    async destroy(handle) {
      await fetch(`${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}`, { method: "DELETE", headers }).catch(
        () => {},
      );
    },
  };
}

export function createAdapters(env = process.env) {
  return {
    hivra: env.HIVRA_BENCH_URL
      ? createHttpSandboxAdapter("hivra", env.HIVRA_BENCH_URL, env.HIVRA_BENCH_API_KEY)
      : makeSkippedAdapter("hivra", "HIVRA_BENCH_URL not set"),
    docker: env.FAIRBENCH_ENABLE_DOCKER === "1"
      ? createDockerAdapter("docker", null)
      : makeSkippedAdapter("docker", "FAIRBENCH_ENABLE_DOCKER!=1"),
    gvisor: env.FAIRBENCH_ENABLE_GVISOR === "1"
      ? createDockerAdapter("gvisor", "runsc")
      : makeSkippedAdapter("gvisor", "FAIRBENCH_ENABLE_GVISOR!=1"),
    jasmine: env.JASMINE_BENCH_URL
      ? createHttpSandboxAdapter("jasmine", env.JASMINE_BENCH_URL, env.JASMINE_BENCH_API_KEY)
      : makeSkippedAdapter("jasmine", "JASMINE_BENCH_URL not set"),
    e2b: env.E2B_BENCH_URL && env.E2B_API_KEY
      ? createHttpSandboxAdapter("e2b", env.E2B_BENCH_URL, env.E2B_API_KEY)
      : makeSkippedAdapter("e2b", "E2B_BENCH_URL/E2B_API_KEY not set"),
    daytona: env.DAYTONA_BENCH_URL && env.DAYTONA_API_KEY
      ? createHttpSandboxAdapter("daytona", env.DAYTONA_BENCH_URL, env.DAYTONA_API_KEY)
      : makeSkippedAdapter("daytona", "DAYTONA_BENCH_URL/DAYTONA_API_KEY not set"),
  };
}
