import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DOCKER_MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

export const BENCH_ADAPTER_NAMES = Object.freeze([
  "hivra",
  "docker",
  "gvisor",
  "jasmine",
  "e2b",
  "daytona",
]);

function stripTrailingSlashesLinear(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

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

function runDockerWithStdin(args, stdinText, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`docker command timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolve({ stdout, stderr });
        else reject(new Error(`docker exited ${code}: ${stderr.trim().slice(0, 200)}`));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText);
  });
}

export function createDockerAdapter(name, runtimeFlag, image = process.env.FAIRBENCH_DOCKER_IMAGE || "alpine:3.20") {
  return {
    name,
    configured: true,
    skipReason: null,
    async create() {
      const args = ["run", "-d", "--rm"];
      if (runtimeFlag) args.push("--runtime", runtimeFlag);
      args.push(image, "tail", "-f", "/dev/null");
      const { stdout } = await execFileAsync("docker", args, { timeout: 60_000, maxBuffer: DOCKER_MAX_BUFFER });
      const id = stdout.trim();
      if (!id) throw new Error(`${name} create returned empty container id`);
      return { id };
    },
    async exec(handle, cmd) {
      const { stdout } = await execFileAsync("docker", ["exec", handle.id, "sh", "-c", cmd], {
        timeout: 60_000,
        maxBuffer: DOCKER_MAX_BUFFER,
      });
      return { stdout };
    },
    async writeFile(handle, guestPath, contentBase64) {
      await runDockerWithStdin(
        ["exec", "-i", handle.id, "sh", "-c", 'base64 -d > "$1"', "--", guestPath],
        contentBase64,
        60_000,
      );
    },
    async readFile(handle, guestPath) {
      const { stdout } = await execFileAsync(
        "docker",
        ["exec", handle.id, "sh", "-c", 'OUT=$(base64 "$1") || exit 1; printf "%s" "$OUT" | tr -d "\n"', "--", guestPath],
        { timeout: 60_000, maxBuffer: DOCKER_MAX_BUFFER },
      );
      return stdout.trim();
    },
    async destroy(handle) {
      await execFileAsync("docker", ["rm", "-f", handle.id], { timeout: 30_000, maxBuffer: DOCKER_MAX_BUFFER }).catch(
        () => {},
      );
    },
  };
}

export function createHttpSandboxAdapter(name, baseUrl, apiKey, options = {}) {
  const cleanBase = stripTrailingSlashesLinear(baseUrl.trim());
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const headers = {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  return {
    name,
    configured: true,
    skipReason: null,
    async create() {
      const res = await fetchFn(`${cleanBase}/sandboxes`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`${name} create failed: HTTP ${res.status}`); }
      const data = await res.json();
      const rawId = data?.id ?? data?.sandboxId;
      if (typeof rawId !== "string" && typeof rawId !== "number") {
        throw new Error(`${name} create response missing sandbox id`);
      }
      const id = String(rawId).trim();
      if (!id) throw new Error(`${name} create response had empty sandbox id`);
      return { id };
    },
    async exec(handle, cmd) {
      const res = await fetchFn(`${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({ cmd }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`${name} exec failed: HTTP ${res.status}`); }
      const data = await res.json();
      if (typeof data?.exitCode === "number" && data.exitCode !== 0) {
        throw new Error(`${name} exec exited with code ${data.exitCode}`);
      }
      return data;
    },
    async writeFile(handle, guestPath, contentBase64) {
      const res = await fetchFn(`${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}/files`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ path: guestPath, contentBase64 }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`${name} writeFile failed: HTTP ${res.status}`);
    },
    async readFile(handle, guestPath) {
      const res = await fetchFn(
        `${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}/files?path=${encodeURIComponent(guestPath)}`,
        { headers, signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`${name} readFile failed: HTTP ${res.status}`); }
      const data = await res.json();
      return String(data?.contentBase64 ?? "");
    },
    async destroy(handle) {
      const res = await fetchFn(`${cleanBase}/sandboxes/${encodeURIComponent(handle.id)}`, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      await res?.body?.cancel().catch(() => {});
    },
  };
}

export function createAdapters(env = process.env) {
  return {
    hivra: env.HIVRA_BENCH_URL
      ? createHttpSandboxAdapter("hivra", env.HIVRA_BENCH_URL, env.HIVRA_BENCH_API_KEY)
      : makeSkippedAdapter("hivra", "HIVRA_BENCH_URL not set"),
    docker:
      env.FAIRBENCH_ENABLE_DOCKER === "1"
        ? createDockerAdapter("docker", null)
        : makeSkippedAdapter("docker", "FAIRBENCH_ENABLE_DOCKER!=1"),
    gvisor:
      env.FAIRBENCH_ENABLE_GVISOR === "1"
        ? createDockerAdapter("gvisor", "runsc")
        : makeSkippedAdapter("gvisor", "FAIRBENCH_ENABLE_GVISOR!=1"),
    jasmine: env.JASMINE_BENCH_URL
      ? createHttpSandboxAdapter("jasmine", env.JASMINE_BENCH_URL, env.JASMINE_BENCH_API_KEY)
      : makeSkippedAdapter("jasmine", "JASMINE_BENCH_URL not set"),
    e2b:
      env.E2B_BENCH_URL && env.E2B_API_KEY
        ? createHttpSandboxAdapter("e2b", env.E2B_BENCH_URL, env.E2B_API_KEY)
        : makeSkippedAdapter("e2b", "E2B_BENCH_URL/E2B_API_KEY not set"),
    daytona:
      env.DAYTONA_BENCH_URL && env.DAYTONA_API_KEY
        ? createHttpSandboxAdapter("daytona", env.DAYTONA_BENCH_URL, env.DAYTONA_API_KEY)
        : makeSkippedAdapter("daytona", "DAYTONA_BENCH_URL/DAYTONA_API_KEY not set"),
  };
}
