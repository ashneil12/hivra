import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalJson,
  mintBreakGlassToken,
  verifyAuditChain,
  verifyLockdownReceipt,
} from "../encrypted-sandboxes";

const ACCESSD_PATH = path.resolve(__dirname, "../../../../provisioner/accessd/hivra-accessd.mjs");
const REVOKE_SIGN_DOMAIN = "hivra-break-glass-revoke-v1\0";

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function signRevocation(params: {
  grantId: string;
  instanceId: string;
  jti: string;
  revokedAt: string;
  privateKeyPem: string;
}): string {
  const key = createPrivateKey(params.privateKeyPem);
  const msg = Buffer.from(
    `${REVOKE_SIGN_DOMAIN}${canonicalJson({
      grantId: params.grantId,
      instanceId: params.instanceId,
      jti: params.jti,
      revokedAt: params.revokedAt,
    })}`,
    "utf8",
  );
  return cryptoSign(null, msg, key).toString("base64url");
}

async function startAccessdProcess(env: Record<string, string>): Promise<{
  child: ChildProcess;
  baseUrl: string;
  guestPubkeySha256: string;
  stop: () => Promise<void>;
}> {
  const child: ChildProcess = spawn(process.execPath, [ACCESSD_PATH], {
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HIVRA_ACCESSD_HOST: "127.0.0.1",
      HIVRA_ACCESSD_PORT: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const started = await new Promise<{ port: number; guestPubkeySha256: string }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`hivra-accessd timed out starting. stderr=${stderr}`));
    }, 8_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const match = /hivra-accessd listening on 127\.0\.0\.1:(\d+) \(([0-9a-f]{64})\)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve({ port: Number(match[1]), guestPubkeySha256: match[2] });
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`hivra-accessd exited early (${code}). stderr=${stderr}`));
    });
  });

  return {
    child,
    baseUrl: `http://127.0.0.1:${started.port}`,
    guestPubkeySha256: started.guestPubkeySha256,
    async stop() {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(force);
          resolve();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(force);
          resolve();
        }
      });
    },
  };
}

describe("hivra-accessd — Real Daemon Process, Instant Kill & Tamper-Evident Audit", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-accessd-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies signed lockdown receipt, enforces scopes/path denylist, kills active grant processes on revoke, persists jti across restart, and produces verifiable hash-chained audit logs", async () => {
    const cp = makeEd25519Pair();
    const instanceId = randomUUID();
    const tenantId = "user_owner_42";

    const stateDir = path.join(tmpDir, "state");
    const workspaceDir = path.join(tmpDir, "workspace");
    const logDir = path.join(tmpDir, "logs");
    fs.mkdirSync(path.join(workspaceDir, ".ssh"), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "hello.txt"), "safe-workspace-data", "utf8");
    fs.writeFileSync(path.join(workspaceDir, ".env"), "SECRET_KEY=do_not_expose", "utf8");
    fs.writeFileSync(path.join(workspaceDir, ".ssh", "id_ed25519"), "PRIVATE_SSH_MATERIAL", "utf8");
    const fakeBreakGlassLeak = ["hbg", "live", "Ab3Cd5Ef7Gh9Jk2Mn4Pq6Rs8Tu0VwXyZ123456"].join("_");
    fs.writeFileSync(path.join(logDir, "agent.log"), `started ok token=${fakeBreakGlassLeak}\n`, "utf8");

    const baseEnv = {
      HIVRA_INSTANCE_ID: instanceId,
      HIVRA_TENANT_ID: tenantId,
      HIVRA_ACCESSD_STATE_DIR: stateDir,
      HIVRA_WORKSPACE_DIR: workspaceDir,
      HIVRA_LOG_DIR: logDir,
      HIVRA_CP_PUBLIC_KEY_PEM: cp.publicKeyPem,
      HIVRA_ENV: "canary",
      HIVRA_KILL_GRACE_MS: "250",
      HIVRA_LUKS_ACTIVE: "true",
      HIVRA_LUKS_UUID: randomUUID(),
      HIVRA_SSH_KEYS_PURGED: "true",
      HIVRA_CLOUD_INIT_DISABLED: "true",
      HIVRA_QGA_EXEC_DISABLED: "true",
      HIVRA_SERIAL_CONSOLE_DISABLED: "true",
    };

    const proc = await startAccessdProcess(baseEnv);
    try {
      // 1. Lockdown receipt verifies cleanly against guest Ed25519 identity
      const receiptRes = await fetch(`${proc.baseUrl}/v1/lockdown-receipt`).then((r) => r.json());
      const receiptCheck = verifyLockdownReceipt(receiptRes.receipt, receiptRes.guestPublicKeyPem, {
        instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
      });
      expect(receiptCheck).toEqual({ valid: true, reason: null });

      // 2. Unauthenticated exec fails closed (401)
      const unauthRes = await fetch(`${proc.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ argv: ["echo", "nope"] }),
      });
      expect(unauthRes.status).toBe(401);

      // 3. logs:read token reads redacted logs and cannot escalate to exec
      const logsGrant = mintBreakGlassToken({
        environment: "canary",
        tenantId,
        targetType: "sandbox",
        targetId: instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "staff_1" },
        scopes: ["logs:read"],
        reason: "Inspect redacted log",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });

      const logRead = await fetch(`${proc.baseUrl}/v1/logs/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${logsGrant.token}` },
        body: JSON.stringify({ file: "agent.log" }),
      });
      expect(logRead.status).toBe(200);
      const logBody = await logRead.json();
      expect(logBody.content).toContain("[REDACTED]");
      expect(logBody.content).not.toContain(fakeBreakGlassLeak);

      const escRes = await fetch(`${proc.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${logsGrant.token}` },
        body: JSON.stringify({ argv: ["echo", "escalate"] }),
      });
      expect(escRes.status).toBe(403);

      // 4. files:read reads normal files and blocks .env, .ssh, and traversal
      const filesGrant = mintBreakGlassToken({
        environment: "canary",
        tenantId,
        targetType: "sandbox",
        targetId: instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "staff_1" },
        scopes: ["files:read"],
        reason: "Inspect workspace file",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });

      const okFile = await fetch(`${proc.baseUrl}/v1/files/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${filesGrant.token}` },
        body: JSON.stringify({ path: "hello.txt" }),
      });
      expect(okFile.status).toBe(200);
      expect((await okFile.json()).content).toBe("safe-workspace-data");

      for (const forbidden of [".env", ".ssh/id_ed25519", "../state/ed25519.key"]) {
        const deniedFile = await fetch(`${proc.baseUrl}/v1/files/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${filesGrant.token}` },
          body: JSON.stringify({ path: forbidden }),
        });
        expect(deniedFile.status).toBe(403);
      }

      // 4b. network:diag blocks arbitrary file read / netns exec / getent shadow, allows read-only getent hosts
      const netGrant = mintBreakGlassToken({
        environment: "canary",
        tenantId,
        targetType: "sandbox",
        targetId: instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "staff_1" },
        scopes: ["network:diag"],
        reason: "Network connectivity check",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });

      for (const badNet of [
        { program: "ip", args: ["-force", "-batch", "/etc/passwd"] },
        { program: "ip", args: ["netns", "exec", "ns1", "id"] },
        { program: "ss", args: ["-F", "/etc/passwd"] },
        { program: "getent", args: ["shadow"] },
      ]) {
        const deniedNet = await fetch(`${proc.baseUrl}/v1/network/diag`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${netGrant.token}` },
          body: JSON.stringify(badNet),
        });
        expect(deniedNet.status).toBe(403);
      }

      const okNet = await fetch(`${proc.baseUrl}/v1/network/diag`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${netGrant.token}` },
        body: JSON.stringify({ program: "getent", args: ["hosts", "localhost"] }),
      });
      expect(okNet.status).toBe(200);

      // 5. exec:bounded long process -> signed revocation kills process < 3s & persists jti
      const execGrant = mintBreakGlassToken({
        environment: "canary",
        tenantId,
        targetType: "sandbox",
        targetId: instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "staff_1" },
        scopes: ["exec:bounded"],
        reason: "Debug hung process",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });

      const startedAt = Date.now();
      const longExecPromise = fetch(`${proc.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${execGrant.token}` },
        body: JSON.stringify({ argv: ["sleep", "30"], timeoutMs: 25_000 }),
      });

      await new Promise((r) => setTimeout(r, 150));

      const revokedAt = new Date().toISOString();
      const revokeSig = signRevocation({
        grantId: execGrant.payload.grantId,
        instanceId,
        jti: execGrant.payload.jti,
        revokedAt,
        privateKeyPem: cp.privateKeyPem,
      });

      const revokeRes = await fetch(`${proc.baseUrl}/v1/revocations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grantId: execGrant.payload.grantId,
          jti: execGrant.payload.jti,
          revokedAt,
          signature: revokeSig,
        }),
      });
      expect(revokeRes.status).toBe(200);
      expect((await revokeRes.json()).killedPids).toBeGreaterThanOrEqual(1);

      const execRes = await longExecPromise;
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(execRes.status).toBe(200);

      // Replay fails closed immediately
      const replayRes = await fetch(`${proc.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${execGrant.token}` },
        body: JSON.stringify({ argv: ["echo", "after-revoke"] }),
      });
      expect(replayRes.status).toBe(401);

      // 6. Unauthenticated /v1/audit-log fails closed (401); authenticated logs:read returns verifiable hash chain
      const unauthAudit = await fetch(`${proc.baseUrl}/v1/audit-log`);
      expect(unauthAudit.status).toBe(401);

      const auditRes = await fetch(`${proc.baseUrl}/v1/audit-log`, {
        headers: { Authorization: `Bearer ${logsGrant.token}` },
      }).then((r) => r.json());
      const chainResult = verifyAuditChain(auditRes.entries, auditRes.guestPublicKeyPem, {
        expectedInstanceId: instanceId,
      });
      expect(chainResult.valid).toBe(true);
      expect(chainResult.entryCount).toBeGreaterThanOrEqual(8);

      // 7. Restart preserves guest identity and refuses replay of previously revoked jti
      await proc.stop();
      const restarted = await startAccessdProcess(baseEnv);
      try {
        expect(restarted.guestPubkeySha256).toBe(proc.guestPubkeySha256);
        const replayAfterRestart = await fetch(`${restarted.baseUrl}/v1/exec`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${execGrant.token}` },
          body: JSON.stringify({ argv: ["echo", "after-restart"] }),
        });
        expect(replayAfterRestart.status).toBe(401);
      } finally {
        await restarted.stop();
      }
    } finally {
      await proc.stop();
    }
  });

  it("enforces Strict Owner-Key Mode and kills active sessions fail-closed when control-plane keepalive returns inactive", async () => {
    const cp = makeEd25519Pair();
    const owner = makeEd25519Pair();
    const instanceId = randomUUID();
    const tenantId = "user_strict_1";

    let keepaliveCalls = 0;
    const keepaliveServer = http.createServer((_req, res) => {
      keepaliveCalls += 1;
      // Unsigned `{ active: true }` spoof MUST fail closed (treated as inactive!)
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ active: true }));
    });
    const keepalivePort = await new Promise<number>((resolve) => {
      keepaliveServer.listen(0, "127.0.0.1", () => {
        const addr = keepaliveServer.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const proc = await startAccessdProcess({
      HIVRA_INSTANCE_ID: instanceId,
      HIVRA_TENANT_ID: tenantId,
      HIVRA_ACCESSD_STATE_DIR: path.join(tmpDir, "strict-state"),
      HIVRA_WORKSPACE_DIR: path.join(tmpDir, "strict-ws"),
      HIVRA_LOG_DIR: path.join(tmpDir, "strict-logs"),
      HIVRA_CP_PUBLIC_KEY_PEM: cp.publicKeyPem,
      HIVRA_OWNER_AUTH_PUBLIC_KEY_PEM: owner.publicKeyPem,
      HIVRA_STRICT_OWNER_KEY_MODE: "true",
      HIVRA_ENV: "live",
      HIVRA_KILL_GRACE_MS: "200",
      HIVRA_KEEPALIVE_INTERVAL_MS: "120",
      HIVRA_KEEPALIVE_URL: `http://127.0.0.1:${keepalivePort}/keepalive`,
    });

    try {
      // CP-only grant rejected even with valid control-plane signature
      const cpOnly = mintBreakGlassToken({
        environment: "live",
        tenantId,
        targetType: "computer",
        targetId: instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
        scopes: ["exec:bounded"],
        reason: "Attempt without owner sig",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });
      const denied = await fetch(`${proc.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cpOnly.token}` },
        body: JSON.stringify({ argv: ["echo", "nope"] }),
      });
      expect(denied.status).toBe(403);

      // Dual-signed grant starts and is killed fail-closed on inactive keepalive
      const dual = mintBreakGlassToken({
        environment: "live",
        tenantId,
        targetType: "computer",
        targetId: instanceId,
        guestPubkeySha256: proc.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
        scopes: ["exec:bounded"],
        reason: "Owner signed debug",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
        ownerPrivateKeyPem: owner.privateKeyPem,
      });

      const startedAt = Date.now();
      const execRes = await fetch(`${proc.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${dual.token}` },
        body: JSON.stringify({ argv: ["sleep", "20"], timeoutMs: 15_000 }),
      });
      expect(execRes.status).toBe(200);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(keepaliveCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await proc.stop();
      await new Promise<void>((resolve) => keepaliveServer.close(() => resolve()));
    }
  });

  it("preserves valid grant JTIs across graceful SIGTERM restart, coalesces concurrent revocations to one audit entry, and blocks NUL argv or non-system executables", async () => {
    const cp = makeEd25519Pair();
    const instanceId = randomUUID();
    const tenantId = "user_resilience_1";

    const stateDir = path.join(tmpDir, "resilience-state");
    const workspaceDir = path.join(tmpDir, "resilience-ws");
    const logDir = path.join(tmpDir, "resilience-logs");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const baseEnv = {
      HIVRA_INSTANCE_ID: instanceId,
      HIVRA_TENANT_ID: tenantId,
      HIVRA_ACCESSD_STATE_DIR: stateDir,
      HIVRA_WORKSPACE_DIR: workspaceDir,
      HIVRA_LOG_DIR: logDir,
      HIVRA_CP_PUBLIC_KEY_PEM: cp.publicKeyPem,
      HIVRA_ENV: "canary",
      HIVRA_KILL_GRACE_MS: "250",
    };

    const proc1 = await startAccessdProcess(baseEnv);
    let survivingGrantToken: string;
    try {
      const survivingGrant = mintBreakGlassToken({
        environment: "canary",
        tenantId,
        targetType: "sandbox",
        targetId: instanceId,
        guestPubkeySha256: proc1.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "staff_2" },
        scopes: ["exec:bounded", "logs:read"],
        reason: "Graceful restart resilience test",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });
      survivingGrantToken = survivingGrant.token;

      // Reject NUL byte in argv with audited 400 (never unaudited 500)
      const nulArgvRes = await fetch(`${proc1.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${survivingGrantToken}` },
        body: JSON.stringify({ argv: ["echo", "bad\u0000arg"] }),
      });
      expect(nulArgvRes.status).toBe(400);
      expect(await nulArgvRes.json()).toEqual({ error: "invalid_argv" });

      // Reject arbitrary non-system / relative executables with 403
      const badExecRes = await fetch(`${proc1.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${survivingGrantToken}` },
        body: JSON.stringify({ argv: ["/tmp/evil-binary", "arg"] }),
      });
      expect(badExecRes.status).toBe(403);
      expect(await badExecRes.json()).toEqual({ error: "executable_not_allowed" });

      // Reject invalid non-positive timeoutMs cleanly
      const badTimeoutRes = await fetch(`${proc1.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${survivingGrantToken}` },
        body: JSON.stringify({ argv: ["echo", "hi"], timeoutMs: -5 }),
      });
      expect(badTimeoutRes.status).toBe(400);
      expect(await badTimeoutRes.json()).toEqual({ error: "invalid_timeout" });

      // Start an active exec under survivingGrant, then trigger graceful SIGTERM restart
      const inFlightExec = fetch(`${proc1.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${survivingGrantToken}` },
        body: JSON.stringify({ argv: ["sleep", "30"], timeoutMs: 20_000 }),
      }).catch(() => null);
      await new Promise((r) => setTimeout(r, 150));

      const stopStarted = Date.now();
      await proc1.stop();
      expect(Date.now() - stopStarted).toBeLessThan(2_500);
      await inFlightExec;
    } finally {
      await proc1.stop();
    }

    // Restart daemon: survivingGrant MUST still be valid (not burned by daemon_shutdown)
    const proc2 = await startAccessdProcess(baseEnv);
    try {
      const afterRestartExec = await fetch(`${proc2.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${survivingGrantToken}` },
        body: JSON.stringify({ argv: ["echo", "still-valid"] }),
      });
      expect(afterRestartExec.status).toBe(200);
      const afterRestartBody = await afterRestartExec.json();
      expect(afterRestartBody.stdout.trim()).toBe("still-valid");

      // Concurrent revocations on an active grant coalesce and append exactly ONE grant_revoked entry
      const raceGrant = mintBreakGlassToken({
        environment: "canary",
        tenantId,
        targetType: "sandbox",
        targetId: instanceId,
        guestPubkeySha256: proc2.guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Support", actorId: "staff_2" },
        scopes: ["exec:bounded"],
        reason: "Concurrent revocation race test",
        ttlSeconds: 600,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      });

      const sleepReq = fetch(`${proc2.baseUrl}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${raceGrant.token}` },
        body: JSON.stringify({ argv: ["sleep", "30"], timeoutMs: 20_000 }),
      });
      await new Promise((r) => setTimeout(r, 150));

      const revokedAt = new Date().toISOString();
      const revokeSig = signRevocation({
        grantId: raceGrant.payload.grantId,
        instanceId,
        jti: raceGrant.payload.jti,
        revokedAt,
        privateKeyPem: cp.privateKeyPem,
      });
      const revokeBody = JSON.stringify({
        grantId: raceGrant.payload.grantId,
        jti: raceGrant.payload.jti,
        revokedAt,
        signature: revokeSig,
      });

      const [r1, r2, r3] = await Promise.all([
        fetch(`${proc2.baseUrl}/v1/revocations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: revokeBody,
        }),
        fetch(`${proc2.baseUrl}/v1/revocations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: revokeBody,
        }),
        fetch(`${proc2.baseUrl}/v1/revocations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: revokeBody,
        }),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      await sleepReq;

      const auditRes = await fetch(`${proc2.baseUrl}/v1/audit-log`, {
        headers: { Authorization: `Bearer ${survivingGrantToken}` },
      }).then((r) => r.json());
      const chainResult = verifyAuditChain(auditRes.entries, auditRes.guestPublicKeyPem, {
        expectedInstanceId: instanceId,
      });
      expect(chainResult.valid).toBe(true);
      const revokeEntries = auditRes.entries.filter(
        (entry: { channel: string; grantId: string | null }) =>
          entry.channel === "grant_revoked" && entry.grantId === raceGrant.payload.grantId,
      );
      expect(revokeEntries).toHaveLength(1);
    } finally {
      await proc2.stop();
    }
  });

  it("clears supplementary groups via setpriv --clear-groups on exec:bounded and blocks intermediate-dir symlink escapes in files:read/logs:read", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-accessd-sec-"));
    try {
      const stateDir = path.join(tmpDir, "state");
      const workspaceDir = path.join(tmpDir, "workspace");
      const logDir = path.join(tmpDir, "logs");
      const outsideDir = path.join(tmpDir, "outside");
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(path.join(workspaceDir, "nested"), { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret-outside");
      fs.writeFileSync(path.join(workspaceDir, "nested", "ok.txt"), "ok-nested");
      // Intermediate directory symlinks pointing outside workspaceDir / logDir
      fs.symlinkSync(outsideDir, path.join(workspaceDir, "escape-dir"));
      fs.symlinkSync(outsideDir, path.join(logDir, "escape-logdir"));

      // Mock setpriv wrapper script that records argv and executes the command after "--"
      const fakeSetpriv = path.join(tmpDir, "fake-setpriv.sh");
      const capturedArgsFile = path.join(tmpDir, "setpriv-args.txt");
      fs.writeFileSync(
        fakeSetpriv,
        `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${capturedArgsFile}"\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--" ]; then shift; break; fi\n  shift\ndone\nexec "$@"\n`,
        { mode: 0o755 },
      );

      const cp = makeEd25519Pair();
      const instanceId = "33333333-3333-4333-8333-333333333333";
      const tenantId = "user_sec_test";
      const cpPubFile = path.join(tmpDir, "cp.pub");
      fs.writeFileSync(cpPubFile, cp.publicKeyPem, { mode: 0o600 });

      // Directly test buildPrivilegeDroppedSpawnSpec via Node ESM import
      const accessdUrl = pathToFileURL(ACCESSD_PATH).href;
      const specCheck = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { buildPrivilegeDroppedSpawnSpec } from ${JSON.stringify(accessdUrl)};
           const s = buildPrivilegeDroppedSpawnSpec({ resolvedExecutable: "/usr/bin/id", args: ["-Gn"], execUid: 1001, execGid: 1001 });
           console.log(JSON.stringify(s));`,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(specCheck.trim())).toEqual({
        command: "/usr/bin/setpriv",
        argv: ["--reuid=1001", "--regid=1001", "--clear-groups", "--no-new-privs", "--", "/usr/bin/id", "-Gn"],
        usesSetpriv: true,
      });

      // Boot accessd with execUid/execGid + fakeSetpriv and verify live exec + symlink blocking
      const proc = await startAccessdProcess({
        HIVRA_INSTANCE_ID: instanceId,
        HIVRA_TENANT_ID: tenantId,
        HIVRA_ACCESSD_STATE_DIR: stateDir,
        HIVRA_WORKSPACE_DIR: workspaceDir,
        HIVRA_LOG_DIR: logDir,
        HIVRA_CP_PUBLIC_KEY_FILE: cpPubFile,
        HIVRA_ENV: "canary",
        HIVRA_EXEC_UID: "1001",
        HIVRA_EXEC_GID: "1001",
        HIVRA_SETPRIV_PATH: fakeSetpriv,
      });
      try {
        const grant = mintBreakGlassToken({
          environment: "canary",
          tenantId,
          targetType: "sandbox",
          targetId: instanceId,
          guestPubkeySha256: proc.guestPubkeySha256,
          grantee: { type: "hivra_support", label: "Support", actorId: "staff_sec" },
          scopes: ["exec:bounded", "files:read", "logs:read"],
          reason: "Security isolation test",
          ttlSeconds: 300,
          controlPlanePrivateKeyPem: cp.privateKeyPem,
        });

        const execRes = await fetch(`${proc.baseUrl}/v1/exec`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${grant.token}` },
          body: JSON.stringify({ argv: ["echo", "setpriv-ok"] }),
        });
        expect(execRes.status).toBe(200);
        const execBody = await execRes.json();
        expect(execBody.stdout.trim()).toBe("setpriv-ok");
        const setprivLines = fs.readFileSync(capturedArgsFile, "utf8").trim().split("\n");
        expect(setprivLines.slice(0, 5)).toEqual([
          "--reuid=1001",
          "--regid=1001",
          "--clear-groups",
          "--no-new-privs",
          "--",
        ]);
        expect(setprivLines[setprivLines.length - 1]).toBe("setpriv-ok");

        // Valid nested file succeeds
        const okNested = await fetch(`${proc.baseUrl}/v1/files/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${grant.token}` },
          body: JSON.stringify({ path: "nested/ok.txt" }),
        });
        expect(okNested.status).toBe(200);
        expect((await okNested.json()).content).toBe("ok-nested");

        // Intermediate-dir symlink escape blocked in files:read AND logs:read
        const fileSymlink = await fetch(`${proc.baseUrl}/v1/files/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${grant.token}` },
          body: JSON.stringify({ path: "escape-dir/secret.txt" }),
        });
        expect(fileSymlink.status).toBe(403);

        const logSymlink = await fetch(`${proc.baseUrl}/v1/logs/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${grant.token}` },
          body: JSON.stringify({ file: "escape-logdir/secret.txt" }),
        });
        expect(logSymlink.status).toBe(403);
      } finally {
        await proc.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
