/** @jest-environment node */

import {
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockAuthenticateCliHubToken = jest.fn();
const mockEnforceRateLimit = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

jest.mock("@/lib/infrastructure/cli-auth", () => {
  const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
  return {
    ...actual,
    authenticateCliHubToken: (...args: unknown[]) => mockAuthenticateCliHubToken(...args),
  };
});

jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: (...args: unknown[]) => mockEnforceRateLimit(...args),
}));

import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  BREAK_GLASS_TOKEN_PATTERN,
  buildOwnerStepUpSignMessage,
  canonicalJson,
  computeEd25519PublicKeySha256,
  createBreakGlassGrantForOwner,
  createFailClosedLocalBreakGlassVerifier,
  createSignedAuditEntry,
  handleCreateAccessGrantRoute,
  handleListAccessGrantsRoute,
  handleReadAccessLogRoute,
  handleReadAttestationRoute,
  handleRevokeAccessGrantRoute,
  hashBreakGlassToken,
  pushAccessdRevocation,
  readInstanceAttestationForOwner,
  readUnifiedAccessLogForOwner,
  registerBreakGlassStepUpVerifier,
  registerEncryptedRouteAuthResolver,
  resolveSandboxSecurityContract,
  revokeBreakGlassGrantForOwner,
  sanitizeEncryptedAccessErrorMessage,
  signBreakGlassTokenAsOwner,
  signLockdownReceipt,
  verifyBreakGlassToken,
  type EncryptedAccessDbClient,
} from "@/lib/security/encrypted-sandboxes";
import {
  CONSOLE_LOCK_COOKIE,
  createConsoleUnlockToken,
} from "@/lib/security/console-lock";

const USER_ID = "user_owner_1";
const OTHER_USER_ID = "user_attacker_2";
const COMPUTER_ID = "11111111-1111-4111-8111-111111111111";
const SANDBOX_ID = "22222222-2222-4222-8222-222222222222";
const LEGACY_ID = "33333333-3333-4333-8333-333333333333";
const LUKS_UUID = "44444444-4444-4444-8444-444444444444";
const CONSOLE_SECRET = "test-console-lock-signing-secret-123456";
const FAKE_CLI_TOKEN = "hvu_" + "b".repeat(64);

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

interface FakeTables {
  hivra_agents: Array<Record<string, unknown>>;
  hivra_instance_encryption_keys: Array<Record<string, unknown>>;
  hivra_break_glass_grants: Array<Record<string, unknown>>;
  hivra_access_audit_chain: Array<Record<string, unknown>>;
  hivra_computer_access_log: Array<Record<string, unknown>>;
}

function createFakeDb(seed: Partial<FakeTables> = {}) {
  const tables: FakeTables = {
    hivra_agents: seed.hivra_agents ? [...seed.hivra_agents] : [],
    hivra_instance_encryption_keys: seed.hivra_instance_encryption_keys
      ? [...seed.hivra_instance_encryption_keys]
      : [],
    hivra_break_glass_grants: seed.hivra_break_glass_grants
      ? [...seed.hivra_break_glass_grants]
      : [],
    hivra_access_audit_chain: seed.hivra_access_audit_chain
      ? [...seed.hivra_access_audit_chain]
      : [],
    hivra_computer_access_log: seed.hivra_computer_access_log
      ? [...seed.hivra_computer_access_log]
      : [],
  };
  const insertedGrants: Array<Record<string, unknown>> = [];

  const from = (tableName: keyof FakeTables) => {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let orderSpec: { col: string; ascending: boolean } | null = null;
    let limitCount: number | null = null;
    let op: "select" | "insert" | "update" = "select";
    let pendingRow: Record<string, unknown> | null = null;
    let updatePatch: Record<string, unknown> | null = null;

    const execute = () => {
      const rows = tables[tableName];
      if (op === "insert" && pendingRow) {
        const copy = { ...pendingRow };
        rows.push(copy);
        if (tableName === "hivra_break_glass_grants") {
          insertedGrants.push(copy);
        }
        return [copy];
      }
      if (op === "update" && updatePatch) {
        const matched: Array<Record<string, unknown>> = [];
        for (const row of rows) {
          if (filters.every((fn) => fn(row))) {
            Object.assign(row, updatePatch);
            matched.push({ ...row });
          }
        }
        return matched;
      }
      let out = rows.filter((row) => filters.every((fn) => fn(row))).map((r) => ({ ...r }));
      if (orderSpec) {
        const { col, ascending } = orderSpec;
        out.sort((a, b) => {
          const av = a[col];
          const bv = b[col];
          if (typeof av === "number" && typeof bv === "number") {
            return ascending ? av - bv : bv - av;
          }
          const as = String(av ?? "");
          const bs = String(bv ?? "");
          return ascending ? as.localeCompare(bs) : bs.localeCompare(as);
        });
      }
      if (limitCount !== null) {
        out = out.slice(0, limitCount);
      }
      return out;
    };

    const builder = {
      select() {
        return builder;
      },
      insert(row: Record<string, unknown>) {
        op = "insert";
        pendingRow = row;
        return builder;
      },
      update(patch: Record<string, unknown>) {
        op = "update";
        updatePatch = patch;
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return builder;
      },
      neq(col: string, val: unknown) {
        filters.push((row) => row[col] !== val);
        return builder;
      },
      in(col: string, vals: readonly unknown[]) {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      gt(col: string, val: unknown) {
        filters.push((row) => String(row[col] ?? "") > String(val));
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderSpec = { col, ascending: opts?.ascending !== false };
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      async maybeSingle() {
        const res = execute();
        return { data: res[0] ?? null, error: null };
      },
      async single() {
        const res = execute();
        return { data: res[0] ?? null, error: res[0] ? null : { message: "No row" } };
      },
      then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
        resolve?: ((v: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
        reject?: ((e: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve({ data: execute(), error: null }).then(resolve, reject);
      },
    };
    return builder;
  };

  const db: EncryptedAccessDbClient = {
    from: (tableName: string) => from(tableName as keyof FakeTables),
  };

  return { db, tables, insertedGrants };
}

function makeSignedReceiptFixture(
  instanceId: string,
  guestKeys: { publicKeyPem: string; privateKeyPem: string },
) {
  const guestPubkeySha256 = computeEd25519PublicKeySha256(guestKeys.publicKeyPem);
  const receipt = signLockdownReceipt(
    {
      lockdownVersion: 1,
      instanceId,
      recordedAt: "2026-12-29T06:00:00.000Z",
      luksActive: true,
      luksUuid: LUKS_UUID,
      sshKeysPurged: true,
      cloudInitDisabled: true,
      qgaExecDisabled: true,
      serialConsoleDisabled: true,
      accessdSha256: "a".repeat(64),
      guestPubkeySha256,
    },
    guestKeys.privateKeyPem,
  );
  return {
    guestPubkeySha256,
    lockdownReceiptJson: {
      guestPublicKeyPem: guestKeys.publicKeyPem,
      receipt,
    },
  };
}

describe("Encrypted access REST API, break-glass grants, audit chain, attestation & sandbox security contract", () => {
  const cpKeys = makeEd25519Pair();
  const guestKeys = makeEd25519Pair();
  const ownerKeys = makeEd25519Pair();

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnforceRateLimit.mockReturnValue(null);
    registerBreakGlassStepUpVerifier(null);
    registerEncryptedRouteAuthResolver(null);
  });

  afterEach(() => {
    registerBreakGlassStepUpVerifier(null);
    registerEncryptedRouteAuthResolver(null);
  });

  it("enforces machine/CLI credential fail-closed 403 step_up_required on direct mint while allowing pending_approval (15m auto-expiry) with zero raw hbg_ token", async () => {
    const { guestPubkeySha256, lockdownReceiptJson } = makeSignedReceiptFixture(COMPUTER_ID, guestKeys);
    const { db, insertedGrants } = createFakeDb({
      hivra_agents: [
        {
          id: COMPUTER_ID,
          user_id: USER_ID,
          name: "prod-computer",
          status: "running",
          computer_substrate: "proxmox",
          gvisor_sandbox_id: null,
        },
      ],
      hivra_instance_encryption_keys: [
        {
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          encryption_tier: "standard-encrypted",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: guestPubkeySha256,
          owner_auth_pubkey: null,
          lockdown_receipt_json: lockdownReceiptJson,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: null,
          shredded_at: null,
        },
      ],
    });

    mockAuthenticateCliHubToken.mockResolvedValue({
      userId: USER_ID,
      tokenId: "tok_cli_1",
      scopes: ["computers:read", "computers:manage"],
    });

    // Direct mint with CLI bearer token MUST fail closed 403 step_up_required
    const directMintReq = new NextRequest(
      `https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/access-grants`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopes: ["logs:read"],
          ttlSeconds: 1800,
          granteeLabel: "Hivra Support",
          reason: "Investigate stuck service",
        }),
      },
    );
    const directRes = await handleCreateAccessGrantRoute(directMintReq, COMPUTER_ID, {
      db,
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      stepUpVerifier: createFailClosedLocalBreakGlassVerifier({ consoleLockSecret: CONSOLE_SECRET }),
    });
    expect(directRes.status).toBe(403);
    const directJson = await directRes.json();
    expect(directJson.error.code).toBe("step_up_required");
    expect(insertedGrants).toHaveLength(0);

    // Pending approval request with CLI bearer token succeeds 202 with 15m expiry and ZERO hbg_ token
    const fixedNow = new Date("2026-12-29T07:00:00.000Z");
    const pendingReq = new NextRequest(
      `https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/access-grants`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mode: "pending_approval",
          scopes: ["logs:read", "network:diag"],
          ttlSeconds: 1800,
          granteeLabel: "Hivra Support",
          reason: "Check DNS routing",
        }),
      },
    );
    const pendingRes = await handleCreateAccessGrantRoute(pendingReq, COMPUTER_ID, {
      db,
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      now: () => fixedNow,
    });
    expect(pendingRes.status).toBe(202);
    const pendingText = await pendingRes.text();
    expect(BREAK_GLASS_TOKEN_PATTERN.test(pendingText)).toBe(false);
    const pendingJson = JSON.parse(pendingText);
    expect(pendingJson.status).toBe("pending_approval");
    expect(pendingJson.approvalUrl).toContain(`/dashboard/agent/${COMPUTER_ID}?tab=security&approveGrant=`);
    expect(pendingJson.approvalExpiresAt).toBe("2026-12-29T07:15:00.000Z");
    expect(insertedGrants[0]?.token_sha256).toBeNull();
  });

  it("mints one-time hbg_ token after interactive step-up, stores ONLY token_sha256, never returns token on GET, verifies negative token attacks, and revokes idempotently with signed hivra-accessd push", async () => {
    const { guestPubkeySha256, lockdownReceiptJson } = makeSignedReceiptFixture(SANDBOX_ID, guestKeys);
    const { db, insertedGrants } = createFakeDb({
      hivra_agents: [
        {
          id: SANDBOX_ID,
          user_id: USER_ID,
          name: "ci-sandbox",
          status: "running",
          computer_substrate: "gvisor",
          gvisor_sandbox_id: "55555555-5555-4555-8555-555555555555",
        },
      ],
      hivra_instance_encryption_keys: [
        {
          instance_id: SANDBOX_ID,
          user_id: USER_ID,
          encryption_tier: "standard-encrypted",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: guestPubkeySha256,
          owner_auth_pubkey: null,
          lockdown_receipt_json: lockdownReceiptJson,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: null,
          shredded_at: null,
        },
      ],
    });

    const nowSec = 1766991600; // 2026-12-29T07:00:00Z
    const nowDate = new Date(nowSec * 1000);
    const unlockCookie = createConsoleUnlockToken({
      userId: USER_ID,
      secret: CONSOLE_SECRET,
      nowSeconds: nowSec,
    });
    mockAuth.mockResolvedValue({ userId: USER_ID });

    // Cross-origin cookie POST must fail 403 forbidden
    const crossOriginReq = new NextRequest(
      `https://hivra.cloud/api/v1/sandboxes/${SANDBOX_ID}/access-grants`,
      {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          cookie: `${CONSOLE_LOCK_COOKIE}=${unlockCookie}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopes: ["logs:read"],
          ttlSeconds: 900,
          granteeLabel: "Support",
          reason: "CSRF probe",
        }),
      },
    );
    const csrfRes = await handleCreateAccessGrantRoute(crossOriginReq, SANDBOX_ID, {
      db,
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      stepUpVerifier: createFailClosedLocalBreakGlassVerifier({ consoleLockSecret: CONSOLE_SECRET }),
      now: () => nowDate,
    });
    expect(csrfRes.status).toBe(403);
    expect((await csrfRes.json()).error.code).toBe("forbidden");

    // Valid same-origin interactive step-up mint succeeds 201
    const mintReq = new NextRequest(
      `https://hivra.cloud/api/v1/sandboxes/${SANDBOX_ID}/access-grants`,
      {
        method: "POST",
        headers: {
          origin: "https://hivra.cloud",
          "sec-fetch-site": "same-origin",
          cookie: `${CONSOLE_LOCK_COOKIE}=${unlockCookie}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopes: ["logs:read", "files:read"],
          ttlSeconds: 900,
          granteeType: "hivra_support",
          granteeLabel: "Hivra Support",
          reason: "Inspect build output",
        }),
      },
    );
    const mintRes = await handleCreateAccessGrantRoute(mintReq, SANDBOX_ID, {
      db,
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      tokenEnvironment: "canary",
      stepUpVerifier: createFailClosedLocalBreakGlassVerifier({ consoleLockSecret: CONSOLE_SECRET }),
      now: () => nowDate,
    });
    expect(mintRes.status).toBe(201);
    const mintJson = await mintRes.json();
    expect(mintJson.token).toMatch(/^hbg_canary_/);
    expect(mintJson.grant.targetType).toBe("sandbox");

    // DB stores ONLY token_sha256, NEVER raw token
    expect(insertedGrants).toHaveLength(1);
    expect(insertedGrants[0].token_sha256).toBe(hashBreakGlassToken(mintJson.token));
    expect(JSON.stringify(insertedGrants[0])).not.toContain(mintJson.token);

    // Negative token verification proofs (valid, scope escalation, wrong instance, expired, revoked replay)
    const validCheck = verifyBreakGlassToken({
      token: mintJson.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cpKeys.publicKeyPem,
      expectedTargetId: SANDBOX_ID,
      expectedTenantId: USER_ID,
      expectedGuestPubkeySha256: guestPubkeySha256,
      requiredScope: "logs:read",
      nowSeconds: nowSec + 10,
    });
    expect(validCheck.ok).toBe(true);

    const scopeEscCheck = verifyBreakGlassToken({
      token: mintJson.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cpKeys.publicKeyPem,
      expectedTargetId: SANDBOX_ID,
      expectedGuestPubkeySha256: guestPubkeySha256,
      requiredScope: "shell:interactive",
      nowSeconds: nowSec + 10,
    });
    expect(scopeEscCheck).toMatchObject({ ok: false, code: "scope_denied" });

    const wrongInstanceCheck = verifyBreakGlassToken({
      token: mintJson.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cpKeys.publicKeyPem,
      expectedTargetId: COMPUTER_ID,
      expectedGuestPubkeySha256: guestPubkeySha256,
      nowSeconds: nowSec + 10,
    });
    expect(wrongInstanceCheck).toMatchObject({ ok: false, code: "wrong_target" });

    const expiredCheck = verifyBreakGlassToken({
      token: mintJson.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cpKeys.publicKeyPem,
      expectedTargetId: SANDBOX_ID,
      expectedGuestPubkeySha256: guestPubkeySha256,
      nowSeconds: nowSec + 1000,
    });
    expect(expiredCheck).toMatchObject({ ok: false, code: "expired" });

    const replayRevokedCheck = verifyBreakGlassToken({
      token: mintJson.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cpKeys.publicKeyPem,
      expectedTargetId: SANDBOX_ID,
      expectedGuestPubkeySha256: guestPubkeySha256,
      revokedJtis: new Set([mintJson.jti]),
      nowSeconds: nowSec + 10,
    });
    expect(replayRevokedCheck).toMatchObject({ ok: false, code: "revoked" });

    // GET list never returns raw token or token_sha256
    const listReq = new NextRequest(
      `https://hivra.cloud/api/v1/sandboxes/${SANDBOX_ID}/access-grants`,
      { method: "GET" },
    );
    const listRes = await handleListAccessGrantsRoute(listReq, SANDBOX_ID, {
      db,
      now: () => nowDate,
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(mintJson.token);
    expect(listText).not.toContain(insertedGrants[0].token_sha256 as string);

    // Non-owner cannot revoke
    mockAuth.mockResolvedValueOnce({ userId: OTHER_USER_ID });
    const otherRevokeReq = new NextRequest(
      `https://hivra.cloud/api/v1/access-grants/${mintJson.grantId}`,
      {
        method: "DELETE",
        headers: { origin: "https://hivra.cloud", "sec-fetch-site": "same-origin" },
      },
    );
    const otherRevokeRes = await handleRevokeAccessGrantRoute(otherRevokeReq, mintJson.grantId, { db });
    expect(otherRevokeRes.status).toBe(404);

    // Owner DELETE revokes + pushes signed revocation matching hivra-accessd domain
    const deliveredPayloads: Array<{ instanceId: string; payload: { grantId: string; jti: string; revokedAt: string; signature: string } }> = [];
    const revokeReq = new NextRequest(
      `https://hivra.cloud/api/v1/access-grants/${mintJson.grantId}`,
      {
        method: "DELETE",
        headers: { origin: "https://hivra.cloud", "sec-fetch-site": "same-origin" },
      },
    );
    const revokeRes = await handleRevokeAccessGrantRoute(revokeReq, mintJson.grantId, {
      db,
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      accessdTransport: async (req) => {
        deliveredPayloads.push(req);
        return { delivered: true, sessionsTerminated: 2, deliveryStatus: "delivered" };
      },
      now: () => nowDate,
    });
    expect(revokeRes.status).toBe(200);
    const revokeJson = await revokeRes.json();
    expect(revokeJson).toMatchObject({
      grantId: mintJson.grantId,
      status: "revoked",
      sessionsTerminated: 2,
      alreadyRevoked: false,
    });
    expect(deliveredPayloads).toHaveLength(1);
    const pushed = deliveredPayloads[0];
    const verifyMsg = Buffer.from(
      `hivra-break-glass-revoke-v1\0${canonicalJson({
        grantId: pushed.payload.grantId,
        instanceId: pushed.instanceId,
        jti: pushed.payload.jti,
        revokedAt: pushed.payload.revokedAt,
      })}`,
      "utf8",
    );
    expect(
      cryptoVerify(
        null,
        verifyMsg,
        createPublicKey(cpKeys.publicKeyPem),
        Buffer.from(pushed.payload.signature, "base64url"),
      ),
    ).toBe(true);

    // Second DELETE is idempotent
    const secondRevoke = await revokeBreakGlassGrantForOwner(
      { userId: USER_ID, grantId: mintJson.grantId },
      { db, now: () => nowDate },
    );
    expect(secondRevoke.alreadyRevoked).toBe(true);
    expect(secondRevoke.status).toBe("revoked");

    // Revoking with a mismatched expectedInstanceId fails closed 404
    await expect(
      revokeBreakGlassGrantForOwner(
        { userId: USER_ID, grantId: mintJson.grantId, expectedInstanceId: COMPUTER_ID },
        { db, now: () => nowDate },
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("rejects invalid TTL, invalid scopes, legacy unencrypted instances, and Strict Owner-Key Mode downgrade/replay", async () => {
    const { guestPubkeySha256, lockdownReceiptJson } = makeSignedReceiptFixture(COMPUTER_ID, guestKeys);
    const { db } = createFakeDb({
      hivra_agents: [
        { id: COMPUTER_ID, user_id: USER_ID, name: "strict-vm", status: "running", computer_substrate: "proxmox", gvisor_sandbox_id: null },
        { id: LEGACY_ID, user_id: USER_ID, name: "legacy-vm", status: "running", computer_substrate: "proxmox", gvisor_sandbox_id: null },
      ],
      hivra_instance_encryption_keys: [
        {
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          encryption_tier: "standard-encrypted",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: guestPubkeySha256,
          owner_auth_pubkey: ownerKeys.publicKeyPem,
          lockdown_receipt_json: lockdownReceiptJson,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: null,
          shredded_at: null,
        },
      ],
    });

    // Invalid TTL (< 300 and > 14400)
    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "cookie",
          sessionOrigin: "web",
          body: { scopes: ["logs:read"], ttlSeconds: 299, granteeLabel: "Support", reason: "Too short" },
        },
        { db },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_ttl" });

    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "cookie",
          sessionOrigin: "web",
          body: { scopes: ["logs:read"], ttlSeconds: 14401, granteeLabel: "Support", reason: "Too long" },
        },
        { db },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_ttl" });

    // Invalid scope
    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "cookie",
          sessionOrigin: "web",
          body: { scopes: ["root:everything"], ttlSeconds: 1800, granteeLabel: "Support", reason: "Bad scope" },
        },
        { db },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_scope" });

    // Legacy unencrypted instance returns 409 legacy_instance_unencrypted with upgradePath
    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: LEGACY_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "cookie",
          sessionOrigin: "web",
          body: { scopes: ["logs:read"], ttlSeconds: 1800, granteeLabel: "Support", reason: "Legacy test" },
        },
        { db },
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "legacy_instance_unencrypted",
      details: { upgradePath: `/dashboard/agent/${LEGACY_ID}?tab=security&upgrade=encrypted` },
    });

    // Strict Owner-Key Mode refuses plain cookie re-auth without owner key signature
    const nowSec = 1766991600;
    const unlockCookie = createConsoleUnlockToken({
      userId: USER_ID,
      secret: CONSOLE_SECRET,
      nowSeconds: nowSec,
    });
    const usedChallenges = new Set<string>();
    const verifier = createFailClosedLocalBreakGlassVerifier({
      consoleLockSecret: CONSOLE_SECRET,
      consumeOwnerChallenge: ({ challenge }) => {
        if (usedChallenges.has(challenge)) return false;
        usedChallenges.add(challenge);
        return true;
      },
    });
    await expect(
      createBreakGlassGrantForOwner(
        {
          request: new Request("https://hivra.cloud/api/v1/computers/test", {
            headers: { cookie: `${CONSOLE_LOCK_COOKIE}=${unlockCookie}` },
          }),
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "cookie",
          sessionOrigin: "web",
          body: { scopes: ["logs:read"], ttlSeconds: 600, granteeLabel: "Support", reason: "Downgrade probe" },
        },
        {
          db,
          stepUpVerifier: verifier,
          controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
          now: () => new Date(nowSec * 1000),
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "owner_signature_invalid" });

    // Strict Owner-Key Mode MUST fail closed if owner step-up signature is provided WITHOUT dual-signed hbg_ owner token signature
    const challengeMissingTokenSig = "challenge-missing-tok-sig-123456";
    const missingTokMsg = buildOwnerStepUpSignMessage({
      userId: USER_ID,
      targetId: COMPUTER_ID,
      challenge: challengeMissingTokenSig,
      scopes: ["logs:read"],
      ttlSeconds: 600,
    });
    const missingTokStepUpSig = cryptoSign(null, missingTokMsg, ownerKeys.privateKeyPem).toString("base64url");
    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "bearer",
          sessionOrigin: "cli",
          body: {
            scopes: ["logs:read"],
            ttlSeconds: 600,
            granteeLabel: "Owner Debug",
            reason: "Missing owner token signature",
            ownerChallenge: challengeMissingTokenSig,
            ownerSignatureBase64Url: missingTokStepUpSig,
          },
        },
        {
          db,
          stepUpVerifier: verifier,
          controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
          tokenEnvironment: "canary",
          now: () => new Date(nowSec * 1000),
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "owner_signature_invalid" });

    // Tampered ownerTokenSignatureBase64Url MUST fail closed and persist nothing
    const badGrantId = "88888888-8888-4888-8888-888888888888";
    const badJti = "99999999-9999-4999-8999-999999999999";
    const badChallenge = "challenge-tampered-tok-sig-12345";
    const badStepUpSig = cryptoSign(
      null,
      buildOwnerStepUpSignMessage({
        userId: USER_ID,
        targetId: COMPUTER_ID,
        challenge: badChallenge,
        scopes: ["logs:read"],
        ttlSeconds: 600,
      }),
      ownerKeys.privateKeyPem,
    ).toString("base64url");
    const wrongKeySigned = signBreakGlassTokenAsOwner(
      {
        environment: "canary",
        grantId: badGrantId,
        jti: badJti,
        tenantId: USER_ID,
        targetType: "computer",
        targetId: COMPUTER_ID,
        guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Owner Debug", actorId: "hivra_support" },
        scopes: ["logs:read"],
        reason: "Wrong owner key token signature",
        ttlSeconds: 600,
        nowSeconds: nowSec,
      },
      cpKeys.privateKeyPem, // signed by wrong key!
    );
    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "bearer",
          sessionOrigin: "cli",
          body: {
            scopes: ["logs:read"],
            ttlSeconds: 600,
            granteeLabel: "Owner Debug",
            reason: "Wrong owner key token signature",
            ownerChallenge: badChallenge,
            ownerSignatureBase64Url: badStepUpSig,
            ownerTokenGrantId: badGrantId,
            ownerTokenJti: badJti,
            ownerTokenIssuedAt: nowSec,
            ownerTokenSignatureBase64Url: wrongKeySigned.ownerTokenSignatureBase64Url,
          },
        },
        {
          db,
          stepUpVerifier: verifier,
          controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
          tokenEnvironment: "canary",
          now: () => new Date(nowSec * 1000),
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "owner_signature_invalid" });

    // Valid single-use owner-key step-up + dual-signed hbg_ owner token signature succeeds,
    // AND hivra-accessd verifyBreakGlassToken({ ownerPublicKeyPem, requireOwnerSignature: true }) PASSES!
    const dualGrantId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const dualJti = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const challenge = "challenge-single-use-1234567890";
    const msg = buildOwnerStepUpSignMessage({
      userId: USER_ID,
      targetId: COMPUTER_ID,
      challenge,
      scopes: ["logs:read"],
      ttlSeconds: 600,
    });
    const ownerSig = cryptoSign(null, msg, ownerKeys.privateKeyPem).toString("base64url");
    const ownerTokenSigned = signBreakGlassTokenAsOwner(
      {
        environment: "canary",
        grantId: dualGrantId,
        jti: dualJti,
        tenantId: USER_ID,
        targetType: "computer",
        targetId: COMPUTER_ID,
        guestPubkeySha256,
        grantee: { type: "hivra_support", label: "Owner Debug", actorId: "hivra_support" },
        scopes: ["logs:read"],
        reason: "Verified owner key",
        ttlSeconds: 600,
        nowSeconds: nowSec,
      },
      ownerKeys.privateKeyPem,
    );
    const okGrant = await createBreakGlassGrantForOwner(
      {
        userId: USER_ID,
        instanceId: COMPUTER_ID,
        hubOrigin: "https://hivra.cloud",
        authChannel: "bearer",
        sessionOrigin: "cli",
        body: {
          scopes: ["logs:read"],
          ttlSeconds: 600,
          granteeLabel: "Owner Debug",
          reason: "Verified owner key",
          ownerChallenge: challenge,
          ownerSignatureBase64Url: ownerSig,
          ownerTokenGrantId: dualGrantId,
          ownerTokenJti: dualJti,
          ownerTokenIssuedAt: nowSec,
          ownerTokenSignatureBase64Url: ownerTokenSigned.ownerTokenSignatureBase64Url,
        },
      },
      {
        db,
        stepUpVerifier: verifier,
        controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
        tokenEnvironment: "canary",
        now: () => new Date(nowSec * 1000),
      },
    );
    expect(okGrant.kind).toBe("active");
    if (okGrant.kind !== "active") throw new Error("Expected active grant");
    const accessdStrictCheck = verifyBreakGlassToken({
      token: okGrant.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cpKeys.publicKeyPem,
      ownerPublicKeyPem: ownerKeys.publicKeyPem,
      requireOwnerSignature: true,
      expectedTargetId: COMPUTER_ID,
      expectedTenantId: USER_ID,
      expectedGuestPubkeySha256: guestPubkeySha256,
      requiredScope: "logs:read",
      nowSeconds: nowSec + 5,
    });
    expect(accessdStrictCheck).toMatchObject({ ok: true, ownerSigned: true });

    // Replaying the same challenge MUST fail closed
    await expect(
      createBreakGlassGrantForOwner(
        {
          userId: USER_ID,
          instanceId: COMPUTER_ID,
          hubOrigin: "https://hivra.cloud",
          authChannel: "bearer",
          sessionOrigin: "cli",
          body: {
            scopes: ["logs:read"],
            ttlSeconds: 600,
            granteeLabel: "Owner Debug",
            reason: "Replay probe",
            ownerChallenge: challenge,
            ownerSignatureBase64Url: ownerSig,
            ownerTokenGrantId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            ownerTokenJti: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            ownerTokenIssuedAt: nowSec,
            ownerTokenSignatureBase64Url: ownerTokenSigned.ownerTokenSignatureBase64Url,
          },
        },
        {
          db,
          stepUpVerifier: verifier,
          controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
          tokenEnvironment: "canary",
          now: () => new Date(nowSec * 1000),
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "owner_signature_invalid" });
  });

  it("merges access log and detects audit-chain tampering on ?verify=true", async () => {
    const { guestPubkeySha256, lockdownReceiptJson } = makeSignedReceiptFixture(COMPUTER_ID, guestKeys);
    const e1 = createSignedAuditEntry({
      instanceId: COMPUTER_ID,
      seq: 1,
      eventAt: "2026-12-29T06:10:00.000Z",
      actorClass: "owner",
      channel: "exec:bounded",
      summary: { exitCode: 0 },
      prevHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
      guestPrivateKeyPem: guestKeys.privateKeyPem,
    });
    const e2 = createSignedAuditEntry({
      instanceId: COMPUTER_ID,
      seq: 2,
      eventAt: "2026-12-29T06:15:00.000Z",
      actorClass: "break_glass",
      grantId: "66666666-6666-4666-8666-666666666666",
      channel: "logs:read",
      summary: { file: "app.log" },
      prevHash: e1.entryHash,
      guestPrivateKeyPem: guestKeys.privateKeyPem,
    });

    const { db, tables } = createFakeDb({
      hivra_agents: [
        { id: COMPUTER_ID, user_id: USER_ID, name: "vm-1", status: "running", computer_substrate: "proxmox", gvisor_sandbox_id: null },
      ],
      hivra_instance_encryption_keys: [
        {
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          encryption_tier: "standard-encrypted",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: guestPubkeySha256,
          owner_auth_pubkey: null,
          lockdown_receipt_json: lockdownReceiptJson,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: null,
          shredded_at: null,
        },
      ],
      hivra_access_audit_chain: [e1, e2].map((e, idx) => ({
        id: idx + 1,
        instance_id: e.instanceId,
        user_id: USER_ID,
        seq: e.seq,
        event_at: e.eventAt,
        actor_class: e.actorClass,
        grant_id: e.grantId,
        channel: e.channel,
        summary_json: e.summary,
        prev_hash: e.prevHash,
        entry_hash: e.entryHash,
        guest_sig: e.guestSig,
      })),
      hivra_computer_access_log: [
        {
          agent_id: COMPUTER_ID,
          user_id: USER_ID,
          hour: "2026-12-29T06:00:00.000Z",
          actor_class: "system",
          actor_label: "hivra-scheduler",
          channel: "status",
          programs: ["qm"],
          count: 1,
          first_at: "2026-12-29T06:05:00.000Z",
          last_at: "2026-12-29T06:05:00.000Z",
        },
      ],
      hivra_break_glass_grants: [
        {
          id: "66666666-6666-4666-8666-666666666666",
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          grantee_type: "hivra_support",
          status: "revoked",
          first_used_at: "2026-12-29T06:15:00.000Z",
        },
      ],
    });

    mockAuth.mockResolvedValue({ userId: USER_ID });
    const req = new NextRequest(
      `https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/access-log?verify=true`,
      { method: "GET" },
    );
    const res = await handleReadAccessLogRoute(req, COMPUTER_ID, { db });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.chainVerification).toMatchObject({ verified: true, valid: true, entryCount: 2, latestSeq: 2 });
    expect(json.staffAccessCount).toBe(1);
    expect(json.breakGlassSessions).toBe(1);
    expect(json.truncated).toBe(false);
    expect(json.chainTruncated).toBe(false);
    expect(json.events).toHaveLength(3);

    // Tamper with entry #2 summary_json -> MUST fail verification with brokenAtSeq = 2
    tables.hivra_access_audit_chain[1].summary_json = { file: "tampered.log" };
    const tampered = await readUnifiedAccessLogForOwner(
      { userId: USER_ID, instanceId: COMPUTER_ID, verify: true },
      { db },
    );
    expect(tampered.chainVerification).toMatchObject({
      verified: true,
      valid: false,
      brokenAtSeq: 2,
    });
  });

  it("returns honest Tier 1 posture, Tier 2 attestation verification (rejecting debugDisabled=false), and legacy unencrypted status", async () => {
    const { guestPubkeySha256, lockdownReceiptJson } = makeSignedReceiptFixture(COMPUTER_ID, guestKeys);
    const { guestPubkeySha256: sbxSha, lockdownReceiptJson: sbxReceipt } = makeSignedReceiptFixture(SANDBOX_ID, guestKeys);
    const { db, tables } = createFakeDb({
      hivra_agents: [
        { id: COMPUTER_ID, user_id: USER_ID, name: "tier1", status: "running", computer_substrate: "proxmox", gvisor_sandbox_id: null },
        { id: SANDBOX_ID, user_id: USER_ID, name: "tier2", status: "running", computer_substrate: "gvisor", gvisor_sandbox_id: "77777777-7777-4777-8777-777777777777" },
        { id: LEGACY_ID, user_id: USER_ID, name: "legacy", status: "running", computer_substrate: "proxmox", gvisor_sandbox_id: null },
      ],
      hivra_instance_encryption_keys: [
        {
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          encryption_tier: "standard-encrypted",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: guestPubkeySha256,
          owner_auth_pubkey: null,
          lockdown_receipt_json: lockdownReceiptJson,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: null,
          shredded_at: null,
        },
        {
          instance_id: SANDBOX_ID,
          user_id: USER_ID,
          encryption_tier: "confidential-sev-snp",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: sbxSha,
          owner_auth_pubkey: ownerKeys.publicKeyPem,
          lockdown_receipt_json: sbxReceipt,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: {
            verified: true,
            hardware: "amd-sev-snp",
            verifiedAt: "2026-12-29T06:01:00.000Z",
            measurementDigest: "b".repeat(96),
            tcbVersion: "1.55.0",
            debugDisabled: true,
            rawQuoteBase64: "Q".repeat(64),
            certChainPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
            referenceManifestUrl: "https://hivra.cloud/attestation/reference-v1.json",
          },
          shredded_at: null,
        },
      ],
    });

    mockAuth.mockResolvedValue({ userId: USER_ID });
    const tier1Res = await handleReadAttestationRoute(
      new NextRequest(`https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/attestation`),
      COMPUTER_ID,
      { db },
    );
    expect(tier1Res.status).toBe(200);
    const tier1 = await tier1Res.json();
    expect(tier1).toMatchObject({
      encryptionTier: "standard-encrypted",
      encryptedAtRest: true,
      zeroStandingAccess: true,
      hardwareMemoryEncryption: false,
      lockdownVerified: true,
    });

    const tier2 = await readInstanceAttestationForOwner(
      { userId: USER_ID, instanceId: SANDBOX_ID },
      { db },
    );
    expect(tier2).toMatchObject({
      encryptionTier: "confidential-sev-snp",
      hardwareMemoryEncryption: true,
      attestationVerified: true,
    });

    // Flip debugDisabled to false -> MUST fail closed
    (tables.hivra_instance_encryption_keys[1].attestation_quote_json as Record<string, unknown>).debugDisabled = false;
    const tier2Debug = await readInstanceAttestationForOwner(
      { userId: USER_ID, instanceId: SANDBOX_ID },
      { db },
    );
    expect(tier2Debug).toMatchObject({
      encryptionTier: "confidential-sev-snp",
      hardwareMemoryEncryption: false,
      attestationVerified: false,
    });

    // Unverified Tier 2 quote JSON (`verified` omitted or false) or missing `verifiedAt` MUST fail closed
    (tables.hivra_instance_encryption_keys[1].attestation_quote_json as Record<string, unknown>).debugDisabled = true;
    (tables.hivra_instance_encryption_keys[1].attestation_quote_json as Record<string, unknown>).verified = false;
    const tier2Unverified = await readInstanceAttestationForOwner(
      { userId: USER_ID, instanceId: SANDBOX_ID },
      { db },
    );
    expect(tier2Unverified).toMatchObject({
      encryptionTier: "confidential-sev-snp",
      hardwareMemoryEncryption: false,
      attestationVerified: false,
    });

    (tables.hivra_instance_encryption_keys[1].attestation_quote_json as Record<string, unknown>).verified = true;
    (tables.hivra_instance_encryption_keys[1].attestation_quote_json as Record<string, unknown>).verifiedAt = "not-a-timestamp";
    const tier2BadTimestamp = await readInstanceAttestationForOwner(
      { userId: USER_ID, instanceId: SANDBOX_ID },
      { db },
    );
    expect(tier2BadTimestamp).toMatchObject({
      encryptionTier: "confidential-sev-snp",
      hardwareMemoryEncryption: false,
      attestationVerified: false,
    });

    // Missing signed lockdown receipt or guestPublicKeyPem MUST fail closed even when lockdown_verified_at is set
    tables.hivra_instance_encryption_keys[0].lockdown_receipt_json = null;
    const missingReceiptTier1 = await readInstanceAttestationForOwner(
      { userId: USER_ID, instanceId: COMPUTER_ID },
      { db },
    );
    expect(missingReceiptTier1).toMatchObject({
      encryptionTier: "standard-encrypted",
      lockdownVerified: false,
      zeroStandingAccess: false,
    });

    const legacy = await readInstanceAttestationForOwner(
      { userId: USER_ID, instanceId: LEGACY_ID },
      { db },
    );
    expect(legacy).toMatchObject({
      encryptionTier: "legacy-unencrypted",
      encryptedAtRest: false,
      zeroStandingAccess: false,
      hardwareMemoryEncryption: false,
    });
  });

  it("handles concurrent pending_approval -> active and active -> revoked transitions atomically via CAS during revocation", async () => {
    const raceGrantId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const raceJti = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const { db: baseDb, tables } = createFakeDb({
      hivra_break_glass_grants: [
        {
          id: raceGrantId,
          jti: raceJti,
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          grantee_label: "Support",
          scopes: ["logs:read"],
          status: "pending_approval",
          expires_at: "2026-12-29T08:00:00.000Z",
          revoked_at: null,
        },
      ],
    });

    // Intercept the first UPDATE so the grant transitions pending_approval -> active right before CAS runs
    let simulatedApprovalOnce = false;
    const raceDb: EncryptedAccessDbClient = {
      from(tableName: string) {
        const inner = baseDb.from(tableName);
        return {
          select: (cols?: string) => inner.select(cols),
          insert: (vals: Record<string, unknown>) => inner.insert(vals),
          update: (patch: Record<string, unknown>) => {
            if (tableName === "hivra_break_glass_grants" && !simulatedApprovalOnce) {
              simulatedApprovalOnce = true;
              tables.hivra_break_glass_grants[0].status = "active";
            }
            return inner.update(patch);
          },
        };
      },
    };

    const delivered: Array<{ instanceId: string; jti: string }> = [];
    const result = await revokeBreakGlassGrantForOwner(
      { userId: USER_ID, grantId: raceGrantId },
      {
        db: raceDb,
        controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
        accessdTransport: async ({ instanceId, payload }) => {
          delivered.push({ instanceId, jti: payload.jti });
          return { delivered: true, sessionsTerminated: 1, deliveryStatus: "delivered" };
        },
      },
    );

    expect(result).toMatchObject({
      grantId: raceGrantId,
      status: "revoked",
      sessionsTerminated: 1,
      deliveryStatus: "delivered",
      alreadyRevoked: false,
    });
    expect(delivered).toEqual([{ instanceId: COMPUTER_ID, jti: raceJti }]);

    // Concurrent active -> revoked transition must return idempotent alreadyRevoked: true without pushing to accessd
    const race2GrantId = "88888888-8888-4888-8888-888888888888";
    const { db: baseDb2, tables: tables2 } = createFakeDb({
      hivra_break_glass_grants: [
        {
          id: race2GrantId,
          jti: "99999999-9999-4999-8999-999999999999",
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          grantee_label: "Support",
          scopes: ["logs:read"],
          status: "active",
          expires_at: "2026-12-29T08:00:00.000Z",
          revoked_at: null,
        },
      ],
    });
    let simulatedRevokeOnce = false;
    const raceDb2: EncryptedAccessDbClient = {
      from(tableName: string) {
        const inner = baseDb2.from(tableName);
        return {
          select: (cols?: string) => inner.select(cols),
          insert: (vals: Record<string, unknown>) => inner.insert(vals),
          update: (patch: Record<string, unknown>) => {
            if (tableName === "hivra_break_glass_grants" && !simulatedRevokeOnce) {
              simulatedRevokeOnce = true;
              tables2.hivra_break_glass_grants[0].status = "revoked";
              tables2.hivra_break_glass_grants[0].revoked_at = "2026-12-29T07:01:00.000Z";
            }
            return inner.update(patch);
          },
        };
      },
    };
    const delivered2: unknown[] = [];
    const res2 = await revokeBreakGlassGrantForOwner(
      { userId: USER_ID, grantId: race2GrantId },
      {
        db: raceDb2,
        controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
        accessdTransport: async (req) => {
          delivered2.push(req);
          return { delivered: true, sessionsTerminated: 1, deliveryStatus: "delivered" };
        },
      },
    );
    expect(res2).toMatchObject({
      grantId: race2GrantId,
      status: "revoked",
      alreadyRevoked: true,
      sessionsTerminated: 0,
    });
    expect(delivered2).toHaveLength(0);
  });

  it("enforces targetType route matching, flags truncated >1000 audit logs, and guards accessd gateway URL protocol and path prefix", async () => {
    const { guestPubkeySha256, lockdownReceiptJson } = makeSignedReceiptFixture(COMPUTER_ID, guestKeys);
    const manyEntries = Array.from({ length: 1001 }, (_, idx) => ({
      id: idx + 1,
      instance_id: COMPUTER_ID,
      user_id: USER_ID,
      seq: idx + 1,
      event_at: "2026-12-29T06:00:00.000Z",
      actor_class: "owner",
      grant_id: null,
      channel: "exec:bounded",
      summary_json: { i: idx + 1 },
      prev_hash: AUDIT_CHAIN_GENESIS_PREV_HASH,
      entry_hash: "a".repeat(64),
      guest_sig: "b".repeat(86),
    }));
    const { db } = createFakeDb({
      hivra_agents: [
        { id: COMPUTER_ID, user_id: USER_ID, name: "vm-1", status: "running", computer_substrate: "proxmox", gvisor_sandbox_id: null },
        { id: SANDBOX_ID, user_id: USER_ID, name: "sbx-1", status: "running", computer_substrate: "gvisor", gvisor_sandbox_id: "55555555-5555-4555-8555-555555555555" },
      ],
      hivra_instance_encryption_keys: [
        {
          instance_id: COMPUTER_ID,
          user_id: USER_ID,
          encryption_tier: "standard-encrypted",
          storage_mode: "persistent",
          kek_provider: "hivra-openbao",
          luks_uuid: LUKS_UUID,
          guest_pubkey_sha256: guestPubkeySha256,
          owner_auth_pubkey: null,
          lockdown_receipt_json: lockdownReceiptJson,
          lockdown_verified_at: "2026-12-29T06:01:00.000Z",
          attestation_quote_json: null,
          shredded_at: null,
        },
      ],
      hivra_access_audit_chain: manyEntries,
    });

    // Mismatched route targetType MUST return 404 not_found
    mockAuth.mockResolvedValue({ userId: USER_ID });
    const wrongTypeRes = await handleReadAttestationRoute(
      new NextRequest(`https://hivra.cloud/api/v1/sandboxes/${COMPUTER_ID}/attestation`),
      COMPUTER_ID,
      { db },
      "sandbox",
    );
    expect(wrongTypeRes.status).toBe(404);
    expect((await wrongTypeRes.json()).error.code).toBe("not_found");

    const wrongTypeLogRes = await handleReadAccessLogRoute(
      new NextRequest(`https://hivra.cloud/api/v1/computers/${SANDBOX_ID}/access-log`),
      SANDBOX_ID,
      { db },
      "computer",
    );
    expect(wrongTypeLogRes.status).toBe(404);

    // >1,000 audit entries MUST set truncated: true and chainTruncated: true
    const truncatedLog = await readUnifiedAccessLogForOwner(
      { userId: USER_ID, instanceId: COMPUTER_ID, expectedTargetType: "computer", verify: false },
      { db },
    );
    expect(truncatedLog.truncated).toBe(true);
    expect(truncatedLog.chainTruncated).toBe(true);

    // accessd gateway URL refuses plaintext non-loopback http:// and preserves path prefix
    const fetchedUrls: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      fetchedUrls.push(String(url));
      return new Response(JSON.stringify({ sessionsTerminated: 1 }), { status: 200 });
    }) as unknown as typeof fetch;

    const refusedPublicHttp = await pushAccessdRevocation({
      instanceId: COMPUTER_ID,
      grantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      jti: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      revokedAt: "2026-12-29T07:00:00.000Z",
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      env: { HIVRA_ACCESSD_GATEWAY_URL: "http://gateway.example.com/accessd" },
      fetchImpl: mockFetch,
    });
    expect(refusedPublicHttp.delivered).toBe(false);
    expect(refusedPublicHttp.reason).toBe("accessd_gateway_unconfigured");
    expect(fetchedUrls).toHaveLength(0);

    const loopbackPrefix = await pushAccessdRevocation({
      instanceId: COMPUTER_ID,
      grantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      jti: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      revokedAt: "2026-12-29T07:00:00.000Z",
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      env: { HIVRA_ACCESSD_GATEWAY_URL: "http://127.0.0.1:8080/internal-gw/" },
      fetchImpl: mockFetch,
    });
    expect(loopbackPrefix).toMatchObject({ delivered: true, sessionsTerminated: 1 });
    expect(fetchedUrls[0]).toBe(`http://127.0.0.1:8080/internal-gw/instances/${COMPUTER_ID}/v1/revocations`);

    const httpsPrefix = await pushAccessdRevocation({
      instanceId: COMPUTER_ID,
      grantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      jti: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      revokedAt: "2026-12-29T07:00:00.000Z",
      controlPlanePrivateKeyPem: cpKeys.privateKeyPem,
      env: { HIVRA_ACCESSD_GATEWAY_URL: "https://gw.hivra.cloud/accessd" },
      fetchImpl: mockFetch,
    });
    expect(httpsPrefix).toMatchObject({ delivered: true, sessionsTerminated: 1 });
    expect(fetchedUrls[1]).toBe(`https://gw.hivra.cloud/accessd/instances/${COMPUTER_ID}/v1/revocations`);
  });

  it("resolves Sandbox+CI security contract with ephemeral-shred default for CI tags and fail-closed capability_unsupported", () => {
    const standardDefault = resolveSandboxSecurityContract(undefined);
    expect(standardDefault).toMatchObject({
      requestedTier: "standard",
      encryptionTier: "standard-encrypted",
      storageMode: "persistent",
      kekProvider: "hivra-openbao",
      gvisorEncryptionMode: "luks2-loopback",
      strictOwnerKeyMode: false,
    });

    const ciDefault = resolveSandboxSecurityContract(undefined, { tags: ["ci"] });
    expect(ciDefault).toMatchObject({
      encryptionTier: "standard-encrypted",
      storageMode: "ephemeral-shred",
      kekProvider: "ephemeral-none",
      gvisorEncryptionMode: "ephemeral-shred",
    });

    expect(() =>
      resolveSandboxSecurityContract(
        { encryptionTier: "confidential", confidentialHardware: "amd-sev-snp" },
        { supportedConfidentialHardware: [], providerLabel: "hetzner" },
      ),
    ).toThrow(/not supported/i);

    try {
      resolveSandboxSecurityContract(
        { encryptionTier: "confidential", confidentialHardware: "intel-tdx" },
        { supportedConfidentialHardware: ["amd-sev-snp"], providerLabel: "aws" },
      );
      throw new Error("Expected capability_unsupported");
    } catch (err) {
      expect(err).toMatchObject({ status: 422, code: "capability_unsupported" });
    }

    const supportedConf = resolveSandboxSecurityContract(
      {
        encryptionTier: "confidential",
        confidentialHardware: "intel-tdx",
        ownerAuthPubkey: ownerKeys.publicKeyPem,
      },
      { supportedConfidentialHardware: ["amd-sev-snp", "intel-tdx"], providerLabel: "gcp" },
    );
    expect(supportedConf).toMatchObject({
      encryptionTier: "confidential-tdx",
      confidentialHardware: "intel-tdx",
      strictOwnerKeyMode: true,
    });
    expect(supportedConf.ownerAuthPubkeySha256).toMatch(/^[0-9a-f]{64}$/);

    // Error sanitizer removes internal runtime names and em-dashes
    const sanitized = sanitizeEncryptedAccessErrorMessage("gVisor runsc failed — proxmox error");
    expect(sanitized).not.toMatch(/gvisor|runsc|proxmox|—/i);
  });
});
