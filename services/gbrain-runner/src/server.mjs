import crypto from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

import {
  GBRAIN_PINNED_VERSION,
  RunnerHttpError,
  createGbrainSupervisor,
  validateOrgId,
} from "./supervisor.mjs";
import { handleHivraBridgeRpc, isHivraBridgeTool } from "./hivra-mcp-bridge.mjs";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function timingSafeBearerMatch(authHeader, expectedSecret) {
  if (typeof expectedSecret !== "string" || !expectedSecret) return false;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;

  const expectedDigest = crypto.createHash("sha256").update(expectedSecret).digest();
  const providedDigest = crypto.createHash("sha256").update(provided).digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(new RunnerHttpError("Request body too large", 413));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new RunnerHttpError("Invalid JSON request body", 400));
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new RunnerHttpError(err.message || "Request stream error", 400));
    });
  });
}

function decodeOrgIdSegment(rawSegment) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new RunnerHttpError("Malformed orgId encoding", 400);
  }
  return validateOrgId(decoded);
}

export function createGbrainRunnerServer({ supervisor, secret } = {}) {
  const activeSupervisor = supervisor || createGbrainSupervisor();
  const runnerSecret =
    secret !== undefined ? secret : process.env.HIVRA_GBRAIN_RUNNER_SECRET || "";

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const rawUrl = req.url || "/";
      const pathname = rawUrl.split("?")[0] || "/";

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pinnedVersion: GBRAIN_PINNED_VERSION,
          activeOrgs: activeSupervisor.listStatus().length,
        });
        return;
      }

      if (!timingSafeBearerMatch(req.headers.authorization, runnerSecret)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      if (method === "GET" && pathname === "/orgs") {
        sendJson(res, 200, {
          ok: true,
          pinnedVersion: GBRAIN_PINNED_VERSION,
          orgs: activeSupervisor.listStatus(),
        });
        return;
      }

      // Match /orgs/<orgId>/<action> without collapsing encoded traversal segments
      const orgActionMatch = pathname.match(/^\/orgs\/(.+)\/(mcp|wake|sleep)$/);
      if (orgActionMatch && method === "POST") {
        const [, rawOrgSegment, action] = orgActionMatch;
        const orgId = decodeOrgIdSegment(rawOrgSegment);

        if (action === "wake") {
          const { worker, coldStart, wakeMs } =
            await activeSupervisor.ensureRunning(orgId);
          sendJson(res, 200, {
            ok: true,
            orgId,
            port: worker.port,
            coldStart,
            wakeMs,
          });
          return;
        }

        if (action === "sleep") {
          const result = await activeSupervisor.sleepOrg(orgId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (action === "mcp") {
          const rpcBody = await readJsonBody(req);
          const isBridgeCall =
            rpcBody &&
            typeof rpcBody === "object" &&
            rpcBody.method === "tools/call" &&
            isHivraBridgeTool(rpcBody.params?.name);
          const result = isBridgeCall
            ? await handleHivraBridgeRpc({ supervisor: activeSupervisor, orgId, rpcBody })
            : await activeSupervisor.proxyMcp(orgId, rpcBody);
          const headers = {
            "X-Gbrain-Wake-Ms": String(result.wakeMs),
            "X-Gbrain-Cold-Start": result.coldStart ? "true" : "false",
          };
          if (typeof result.body === "string") {
            res.writeHead(result.status, {
              "Content-Type": result.contentType,
              ...headers,
            });
            res.end(result.body);
          } else {
            sendJson(res, result.status, result.body, headers);
          }
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      if (err instanceof RunnerHttpError) {
        const extra = err.status === 413 ? { Connection: "close" } : {};
        sendJson(res, err.status, { ok: false, error: err.message }, extra);
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : "Internal server error",
      });
    }
  });

  return server;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 8790);
  const supervisor = createGbrainSupervisor();
  const server = createGbrainRunnerServer({ supervisor });

  server.listen(port, host, () => {
    console.log(
      `[gbrain-runner] listening on http://${host}:${port} (pinned ${GBRAIN_PINNED_VERSION})`
    );
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await new Promise((resolve) => server.close(() => resolve()));
    await supervisor.shutdownAll();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
