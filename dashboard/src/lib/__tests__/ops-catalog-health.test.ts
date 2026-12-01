/** @jest-environment node */
import {
  buildCatalogHealthReport,
  parseCatalogHealthWindow,
  STUCK_PROVISIONING_MS,
  type CatalogHealthAgentRow,
  type CatalogHealthOpsEventRow,
} from "@/lib/ops-catalog-health";
import { UNIVERSAL_CATALOG_MANIFESTS } from "@/lib/hivra/catalog-manifests";

describe("ops-catalog-health", () => {
  const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
  const sampleManifests = UNIVERSAL_CATALOG_MANIFESTS.slice(0, 3);
  const certifiedIds = new Set([sampleManifests[0].id]);

  it("parses valid windows and falls back to 7d", () => {
    expect(parseCatalogHealthWindow("24h")).toBe("24h");
    expect(parseCatalogHealthWindow("7d")).toBe("7d");
    expect(parseCatalogHealthWindow("30d")).toBe("30d");
    expect(parseCatalogHealthWindow("99d")).toBe("7d");
    expect(parseCatalogHealthWindow(null)).toBe("7d");
  });

  it("aggregates successes, errors, stuck provisioning, github-app, and ops events", () => {
    const appA = sampleManifests[0].id;
    const appB = sampleManifests[1].id;
    const agents: CatalogHealthAgentRow[] = [
      {
        id: "a1",
        type: appA,
        name: "App A 1",
        status: "running",
        error: null,
        proxmox_host: "node-1",
        created_at: new Date(nowMs - 600_000).toISOString(),
        provisioned_at: new Date(nowMs - 510_000).toISOString(),
      },
      {
        id: "a2",
        type: appA,
        name: "App A 2",
        status: "error",
        error: "Container health probe timed out",
        proxmox_host: "node-2",
        created_at: new Date(nowMs - 300_000).toISOString(),
        provisioned_at: null,
      },
      {
        id: "a3",
        type: appB,
        name: "App B Stuck",
        status: "provisioning",
        error: null,
        proxmox_host: "node-1",
        created_at: new Date(nowMs - STUCK_PROVISIONING_MS - 120_000).toISOString(),
        provisioned_at: null,
      },
      {
        id: "a4",
        type: "github-app",
        name: "n8n-byo",
        status: "running",
        error: null,
        proxmox_host: "node-1",
        created_at: new Date(nowMs - 200_000).toISOString(),
        provisioned_at: new Date(nowMs - 120_000).toISOString(),
      },
      {
        id: "a5",
        type: "claude-code",
        name: "Non-catalog",
        status: "error",
        error: "Ignored non-catalog type",
        proxmox_host: "node-1",
        created_at: new Date(nowMs - 100_000).toISOString(),
        provisioned_at: null,
      },
    ];

    const opsEvents: CatalogHealthOpsEventRow[] = [
      {
        id: "ev-1",
        source: "hivra/agents",
        severity: "error",
        title: "Placement blocked",
        message: "No managed host available",
        instance_id: null,
        metadata: { agentType: "github-app", catalogFailure: true, githubRepo: "n8n-io/n8n", proxmoxHost: "node-3" },
        last_seen_at: new Date(nowMs - 60_000).toISOString(),
        occurrence_count: 2,
      },
    ];

    const report = buildCatalogHealthReport({
      window: "24h",
      agents,
      opsEvents,
      manifests: sampleManifests,
      certifiedIds,
      nowMs,
    });

    expect(report.summary.registeredCount).toBe(3);
    expect(report.summary.certifiedCount).toBe(1);
    expect(report.summary.uncertifiedCount).toBe(2);
    expect(report.summary.totalLaunches).toBe(4);
    expect(report.summary.succeededLaunches).toBe(2);
    expect(report.summary.failedLaunches).toBe(1);
    expect(report.summary.stuckLaunches).toBe(1);
    expect(report.summary.overallPassRatePct).toBe(50);
    expect(report.summary.githubByoLaunches).toBe(1);
    expect(report.summary.opsFailureEvents).toBe(2);
    expect(report.summary.failingAppCount).toBe(3);

    expect(report.failingApps[0].appId).toBe("github-app");
    expect(report.failingApps[0].opsErrorCount).toBe(2);

    const rowA = report.apps.find((r) => r.appId === appA)!;
    expect(rowA.passRatePct).toBe(50);
    expect(rowA.medianBootSeconds).toBe(90);
    expect(rowA.hosts).toEqual(["node-1", "node-2"]);

    const rowB = report.apps.find((r) => r.appId === appB)!;
    expect(rowB.stuck).toBe(1);
    expect(rowB.passRatePct).toBe(0);

    expect(report.recentFailures.length).toBe(3);
    expect(report.recentFailures[0].githubRepo).toBe("n8n-io/n8n");
  });
});
