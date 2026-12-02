import { createHash, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import os from "node:os";

import { loadOrCreateHostIdentity, stripTrailingSlashes, updateHostIdentity } from "./config.mjs";
import {
  collectLocalCapabilities,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DISCOVERY_PORT,
  formatHostBeacon,
  generatePairingCode,
  HIVRA_MULTICAST_ADDR,
  listLanIpv4Addresses,
  maskPairingCode,
  normalizePlatform,
  parseLanPacket,
} from "./lan-discovery.mjs";
import { applyPowerPolicy, restorePowerPolicy } from "./power-policy.mjs";

const MAX_PAIR_FAILURES = 5;
const PAIR_LOCKOUT_MS = 5 * 60 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readJsonBody(req, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

export function assertSafeHubUrl(rawUrl) {
  const cleaned = stripTrailingSlashes(rawUrl);
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error("Invalid hub URL.");
  }
  if (parsed.protocol === "https:") return cleaned;
  if (parsed.protocol === "http:") {
    const host = parsed.hostname;
    const isPrivate =
      host === "localhost" ||
      host === "127.0.0.1" ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);
    if (isPrivate) return cleaned;
  }
  throw new Error("Refusing to send claim credentials over insecure http:// to a public host. Use https://.");
}

export async function startHostDaemon({
  cliDir,
  name,
  discoveryPort = DEFAULT_DISCOVERY_PORT,
  daemonPort = DEFAULT_DAEMON_PORT,
  bindHost = "0.0.0.0",
  lidClosed = true,
  keepAwake = true,
  applyPower = false,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  hubUrl: initialHubUrl = "",
  claimToken: initialClaimToken = "",
  fetchImpl = globalThis.fetch,
} = {}) {
  let identity = loadOrCreateHostIdentity({ cliDir, name });
  let pairingCode = generatePairingCode();
  let failedAttempts = 0;
  let lockedUntilMs = 0;
  let heartbeatTimer = null;

  const powerResult = applyPower
    ? applyPowerPolicy({ lidClosed, keepAwake, dryRun: false, cliDir })
    : { applied: false, dryRun: true, plan: null, child: null };

  const capabilities = collectLocalCapabilities({
    lidClosedAwake: Boolean(lidClosed && (powerResult.applied || !applyPower)),
  });
  const sshFingerprintSha256 = createHash("sha256")
    .update(identity.publicKeyPem)
    .digest("base64");

  const sendHeartbeat = async () => {
    if (!identity.pairedHubUrl || !identity.heartbeatToken || typeof fetchImpl !== "function") {
      return { sent: false };
    }
    try {
      const response = await fetchImpl(`${identity.pairedHubUrl}/api/infrastructure/lan-hosts/heartbeat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${identity.heartbeatToken}`,
        },
        body: JSON.stringify({
          nodeId: identity.nodeId,
          lanAddresses: listLanIpv4Addresses(),
          daemonPort: actualDaemonPort,
          capabilities,
        }),
      });
      return { sent: response.ok, status: response.status };
    } catch {
      return { sent: false };
    }
  };

  const scheduleHeartbeats = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (!identity.pairedHubUrl || !identity.heartbeatToken) return;
    heartbeatTimer = setInterval(() => {
      void sendHeartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();
  };

  const httpServer = http.createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && req.url === "/v1/health") {
      return json(200, {
        ok: true,
        nodeId: identity.nodeId,
        name: identity.name,
        hostname: os.hostname(),
        platform: normalizePlatform(process.platform),
        arch: process.arch,
        paired: Boolean(identity.pairedHubUrl && identity.heartbeatToken),
        pairingHint: maskPairingCode(pairingCode),
        capabilities,
      });
    }

    if (req.method === "POST" && req.url === "/v1/pair") {
      const now = Date.now();
      if (lockedUntilMs > now) {
        return json(429, { error: "Too many invalid pairing attempts. Try again later." });
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : "Invalid request" });
      }

      const suppliedCode = typeof body?.pairingCode === "string" ? body.pairingCode.trim().toUpperCase() : "";
      if (!suppliedCode || !safeEqualStrings(suppliedCode, pairingCode)) {
        failedAttempts += 1;
        if (failedAttempts >= MAX_PAIR_FAILURES) {
          lockedUntilMs = now + PAIR_LOCKOUT_MS;
          failedAttempts = 0;
        }
        return json(401, { error: "Invalid pairing code." });
      }

      failedAttempts = 0;
      const rawHubUrl = typeof body?.hubUrl === "string" ? stripTrailingSlashes(body.hubUrl) : "";
      const claimToken = typeof body?.claimToken === "string" ? body.claimToken.trim() : "";
      const heartbeatToken = typeof body?.heartbeatToken === "string" ? body.heartbeatToken.trim() : "";

      // Rotate pairing code immediately so each code is single-use.
      pairingCode = generatePairingCode();

      let claimedHost = null;
      if (rawHubUrl && claimToken) {
        try {
          const claimed = await claimWithHub({ hubUrl: rawHubUrl, claimToken });
          claimedHost = claimed.host;
        } catch (error) {
          return json(502, {
            error: error instanceof Error ? error.message : "Failed to claim host token from hub.",
          });
        }
      } else if (rawHubUrl && heartbeatToken) {
        const safeHub = assertSafeHubUrl(rawHubUrl);
        identity = updateHostIdentity({ pairedHubUrl: safeHub, heartbeatToken }, cliDir);
        scheduleHeartbeats();
        void sendHeartbeat();
      }

      return json(200, {
        paired: true,
        ...(claimedHost ? { host: claimedHost } : {}),
        nodeId: identity.nodeId,
        name: identity.name,
        hostname: os.hostname(),
        platform: normalizePlatform(process.platform),
        arch: process.arch,
        daemonPort: actualDaemonPort,
        sshPort: 22,
        sshHostFingerprintSha256: `SHA256:${sshFingerprintSha256}`,
        lanAddresses: listLanIpv4Addresses(),
        capabilities,
      });
    }

    return json(404, { error: "Not found" });
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(daemonPort, bindHost, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const actualDaemonPort = httpServer.address().port;

  const udpSocket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  udpSocket.on("message", (msg, rinfo) => {
    const packet = parseLanPacket(msg);
    if (!packet || packet.type !== "discover") return;
    const beacon = Buffer.from(
      formatHostBeacon({
        nonce: packet.nonce,
        nodeId: identity.nodeId,
        name: identity.name,
        daemonPort: actualDaemonPort,
        pairingCode,
        capabilities,
      }),
      "utf8",
    );
    try {
      udpSocket.send(beacon, 0, beacon.length, rinfo.port, rinfo.address);
    } catch {
      // Best effort reply.
    }
  });

  await new Promise((resolve, reject) => {
    udpSocket.once("error", reject);
    udpSocket.bind(discoveryPort, () => {
      udpSocket.off("error", reject);
      try {
        udpSocket.addMembership(HIVRA_MULTICAST_ADDR);
      } catch {
        // Multicast membership optional on loopback-only interfaces.
      }
      resolve();
    });
  });

  const actualDiscoveryPort = udpSocket.address().port;

  async function claimWithHub({ hubUrl, claimToken }) {
    const safeHub = assertSafeHubUrl(hubUrl);
    const payload = {
      nodeId: identity.nodeId,
      name: identity.name,
      hostname: os.hostname(),
      platform: normalizePlatform(process.platform),
      arch: process.arch,
      lanAddresses: listLanIpv4Addresses(),
      daemonPort: actualDaemonPort,
      sshPort: 22,
      sshHostFingerprintSha256: `SHA256:${sshFingerprintSha256}`,
      capabilities,
    };
    const res = await fetchImpl(`${safeHub}/api/infrastructure/lan-hosts/claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${claimToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = await res.json().catch(() => ({}));
    const data = parsed?.data ?? parsed;
    if (!res.ok || typeof data?.heartbeatToken !== "string") {
      throw new Error(parsed?.error || `Hub claim failed (${res.status}).`);
    }
    identity = updateHostIdentity(
      { pairedHubUrl: safeHub, heartbeatToken: data.heartbeatToken },
      cliDir,
    );
    scheduleHeartbeats();
    void sendHeartbeat();
    return { host: data.host ?? null, hubUrl: safeHub };
  }

  let initialClaimResult = null;
  if (initialHubUrl && initialClaimToken) {
    initialClaimResult = await claimWithHub({
      hubUrl: initialHubUrl,
      claimToken: initialClaimToken,
    });
  }

  scheduleHeartbeats();

  return {
    nodeId: identity.nodeId,
    name: identity.name,
    daemonPort: actualDaemonPort,
    discoveryPort: actualDiscoveryPort,
    getPairingCode: () => pairingCode,
    capabilities,
    powerResult,
    initialClaimResult,
    claimWithHub,
    sendHeartbeat,
    async stop({ restorePower = false } = {}) {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      try {
        udpSocket.close();
      } catch {
        // Ignore already closed.
      }
      await new Promise((resolve) => httpServer.close(() => resolve()));
      if (powerResult.child && !powerResult.child.killed) {
        try {
          powerResult.child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
      }
      if (restorePower) {
        restorePowerPolicy({ cliDir });
      }
    },
  };
}
