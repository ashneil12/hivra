import { createHash } from "node:crypto";
import { offeredAgentTiles } from "@/components/launch/launch-tiles";
import {
  CATALOG_APP_PINNED_DIGEST_RUNTIME_ID,
  PORTABLE_HIVRA_PROVISIONER_VERSION,
  PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS,
  provisionerVersionMeetsRuntimeMinimum,
} from "@/lib/infrastructure/portable-provisioner-contract";
import { canCertifyCatalog } from "../catalog-certifier-access";
import { getCatalogAppManifest, UNIVERSAL_CATALOG_IDS } from "../catalog-manifests";
import { hasCurrentCatalogCertification, matchesCatalogCertificate } from "../catalog-manifests/certification";
import { launchHivraAgentForUser } from "../launch-agent";

const mockFrom = jest.fn();
jest.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: (...args: unknown[]) => mockFrom(...args) } }));
jest.mock("@/lib/logger", () => jest.requireActual("@/test-utils").createLoggerMock());
jest.mock("../catalog-manifests/certification-allowlist.json", () => {
  const { createHash } = jest.requireActual<typeof import("node:crypto")>("node:crypto");
  const { UNIVERSAL_CATALOG_MANIFESTS } = jest.requireActual<
    typeof import("../catalog-manifests/manifests")
  >("../catalog-manifests/manifests");
  const manifest = UNIVERSAL_CATALOG_MANIFESTS.find((entry) => entry.id === "it-tools")!;
  return {
    apps: {
      "it-tools": {
        manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
        provisionerVersion: "2026.11.25.2",
      },
    },
  };
});
jest.mock("../catalog-manifests/client-meta.json", () => {
  const fs = jest.requireActual<typeof import("node:fs")>("node:fs");
  const path = jest.requireActual<typeof import("node:path")>("node:path");
  const data = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../catalog-manifests/client-meta.json"), "utf8"),
  ) as { cpuOptions: number[][]; ramOptions: number[][]; tuples: unknown[][] };
  return {
    ...data,
    tuples: data.tuples.map((t) => {
      const next = [...t];
      next[19] = t[0] === "it-tools" ? 1 : 0;
      return next;
    }),
  };
});

const OWNER = "user_CertifierFixture";
const CANARY = {
  HIVRA_CATALOG_CERTIFIER_OWNER_ID: OWNER,
  VERCEL: "1",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
  VERCEL_GIT_COMMIT_REF: "canary",
  VERCEL_GIT_REPO_OWNER: "ashneil12",
  VERCEL_GIT_REPO_SLUG: "hivra",
};

afterEach(() => jest.restoreAllMocks());

it("matches the exact manifest hash and never grants another revision or app", () => {
  const certified = getCatalogAppManifest("it-tools")!;
  expect(hasCurrentCatalogCertification(certified)).toBe(true);
  expect(hasCurrentCatalogCertification({ ...certified, description: "Changed revision" })).toBe(false);
  expect(hasCurrentCatalogCertification(getCatalogAppManifest("dufs")!)).toBe(false);
});

it("keeps an unpinned predecessor pass when the current provisioner bumps, but pins require their exact admitted seal", () => {
  const base = getCatalogAppManifest("it-tools")!;
  if (base.runtime.kind !== "docker-web") throw new Error("Expected a Docker web fixture");
  const pinned = { ...base, runtime: { ...base.runtime, imageDigest: "sha256:" + "a".repeat(64) } };
  const digest = (manifest: typeof base) => createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  expect(PORTABLE_HIVRA_PROVISIONER_VERSION).not.toBe("2026.11.25.2");
  expect(matchesCatalogCertificate(base, {
    manifestSha256: digest(base), provisionerVersion: "2026.11.25.2",
  })).toBe(true);
  expect(matchesCatalogCertificate(pinned, {
    manifestSha256: digest(pinned), provisionerVersion: "2026.11.25.2",
  })).toBe(false);
  expect(matchesCatalogCertificate(pinned, {
    manifestSha256: digest(pinned), provisionerVersion: "2026.11.26.1",
  })).toBe(true);
  expect(matchesCatalogCertificate(base, {
    manifestSha256: digest(base), provisionerVersion: "2026.11.25.1",
  })).toBe(false);
});

it("offers all registered Verified and Community Catalog apps when enabled (Verified first) and hides them when disabled", () => {
  jest.replaceProperty(process, "env", { ...process.env, NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG: "1" });
  const hosted = offeredAgentTiles({ selfHosted: false });
  const hostedIds = hosted.map((tile) => tile.id);
  expect(hostedIds).toEqual(expect.arrayContaining([...UNIVERSAL_CATALOG_IDS]));
  expect(hosted.find((tile) => tile.id === "it-tools")?.catalogTier).toBe("verified");
  expect(hosted.find((tile) => tile.id === "dufs")?.catalogTier).toBe("community");
  expect(hostedIds.indexOf("it-tools")).toBeLessThan(hostedIds.indexOf("dufs"));
  expect(offeredAgentTiles({ selfHosted: true }).map((tile) => tile.id))
    .toEqual(expect.arrayContaining([...UNIVERSAL_CATALOG_IDS]));
});

it("requires both exact Canary metadata and an authenticated, configured owner", () => {
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY })).toBe(true);
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY, VERCEL_GIT_REPO_SLUG: "hivra-cloud" })).toBe(true);
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY, VERCEL_GIT_REPO_SLUG: "other" })).toBe(false);
  expect(canCertifyCatalog(null, { ...process.env, ...CANARY })).toBe(false);
  expect(canCertifyCatalog("user_Other", { ...process.env, ...CANARY })).toBe(false);
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY, VERCEL_PROJECT_PRODUCTION_URL: "hivra.cloud" })).toBe(false);
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY, VERCEL_GIT_COMMIT_REF: "main" })).toBe(false);
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY, VERCEL_ENV: "preview" })).toBe(false);
  expect(canCertifyCatalog(OWNER, { ...process.env, ...CANARY, HIVRA_CATALOG_CERTIFIER_OWNER_ID: undefined })).toBe(false);
});

it("refuses catalog launches when the flag is off and admits both Verified and Community Catalog apps when enabled", async () => {
  jest.replaceProperty(process, "env", { ...process.env, ...CANARY, NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG: "0" });
  const blocked = await launchHivraAgentForUser("user_Other", {
    type: "dufs", deployment: { mode: "hivra-managed" },
  });
  expect(blocked.status).toBe(400);
  expect(await blocked.text()).toContain("aren't enabled");
  expect(mockFrom).not.toHaveBeenCalled();

  jest.replaceProperty(process, "env", { ...process.env, ...CANARY, NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG: "1" });
  mockFrom.mockImplementation(() => {
    throw new Error("reached_persistence");
  });
  for (const appType of ["it-tools", "dufs"] as const) {
    mockFrom.mockClear();
    const res = await launchHivraAgentForUser("user_Other", {
      type: appType,
      deployment: { mode: "hivra-managed" },
    });
    expect(res.status).not.toBe(400);
    expect(mockFrom).toHaveBeenCalled();
  }

  const selfManagedDeployment = {
    mode: "self-managed",
    connectionId: "11111111-1111-4111-8111-111111111111",
    targetId: "22222222-2222-4222-8222-222222222222",
    expectedConnectionRevision: 1,
  };
  mockFrom.mockClear();
  const selfManagedCommunity = await launchHivraAgentForUser("user_Other", {
    type: "dufs",
    cpu: 2,
    ram: 4,
    deployment: selfManagedDeployment,
  });
  expect(selfManagedCommunity.status).not.toBe(400);
  expect(selfManagedCommunity.status).not.toBe(409);
  expect(mockFrom).toHaveBeenCalled();

  mockFrom.mockClear();
  const selfManagedPinned = await launchHivraAgentForUser("user_Other", {
    type: "rustpad",
    cpu: 2,
    ram: 4,
    deployment: selfManagedDeployment,
  });
  // Self-managed digest-pinned catalog apps are unlocked and proceed to target
  // verification (Proxmox target + provisioner >= 2026.11.26.1).
  expect(selfManagedPinned.status).not.toBe(400);
  expect(selfManagedPinned.status).not.toBe(409);
  expect(mockFrom).toHaveBeenCalled();
  expect(PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS[CATALOG_APP_PINNED_DIGEST_RUNTIME_ID]).toBe("2026.11.26.1");
  expect(provisionerVersionMeetsRuntimeMinimum("2026.11.25.2", CATALOG_APP_PINNED_DIGEST_RUNTIME_ID)).toBe(false);
  expect(provisionerVersionMeetsRuntimeMinimum("2026.11.26.1", CATALOG_APP_PINNED_DIGEST_RUNTIME_ID)).toBe(true);

  jest.replaceProperty(process, "env", {
    ...process.env,
    ...CANARY,
    VERCEL_PROJECT_PRODUCTION_URL: "hivra.cloud",
    VERCEL_GIT_COMMIT_REF: "main",
    NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG: "1",
  });
  mockFrom.mockClear();
  const managedNonCanaryPinnedBlocked = await launchHivraAgentForUser("user_Other", {
    type: "rustpad",
    cpu: 2,
    ram: 4,
    deployment: { mode: "hivra-managed" },
  });
  expect(managedNonCanaryPinnedBlocked.status).toBe(409);
  expect(mockFrom).not.toHaveBeenCalled();
});
