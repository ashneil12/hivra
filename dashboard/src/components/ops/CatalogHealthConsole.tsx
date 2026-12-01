"use client";

import { useCallback, useMemo, useState } from "react";
import {
  CATALOG_HEALTH_WINDOWS,
  type CatalogAppHealthRow,
  type CatalogHealthReport,
  type CatalogHealthWindow,
} from "@/lib/ops-catalog-health";

type MatrixFilter = "all" | "failing" | "certified" | "uncertified" | "github-byo";

const PAGE_SIZE = 50;

function formatShortTime(iso: string | null): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(parsed));
}

function statusPillStyle(status: CatalogAppHealthRow["certificationStatus"]) {
  if (status === "certified") {
    return {
      bg: "color-mix(in srgb, var(--hg-ok) 10%, transparent)",
      border: "color-mix(in srgb, var(--hg-ok) 28%, transparent)",
      text: "var(--hg-ok)",
      label: "Certified",
    };
  }
  if (status === "github-byo") {
    return {
      bg: "color-mix(in srgb, var(--hg-fg) 6%, transparent)",
      border: "color-mix(in srgb, var(--hg-fg) 18%, transparent)",
      text: "var(--ink-black)",
      label: "GitHub Link",
    };
  }
  return {
    bg: "color-mix(in srgb, var(--hg-warn) 10%, transparent)",
    border: "color-mix(in srgb, var(--hg-warn) 26%, transparent)",
    text: "var(--hg-warn)",
    label: "Pending",
  };
}

function buildFailureSummaryText(report: CatalogHealthReport): string {
  const lines = [
    `Hivra Catalog Launch Health (${report.window})`,
    `Generated: ${report.generatedAt}`,
    `Registered apps: ${report.summary.registeredCount} (${report.summary.certifiedCount} certified, ${report.summary.uncertifiedCount} pending)`,
    `Launches in window: ${report.summary.totalLaunches} | Pass rate: ${report.summary.overallPassRatePct !== null ? `${report.summary.overallPassRatePct}%` : "n/a"}`,
    `Failing apps: ${report.summary.failingAppCount} | Stuck launches: ${report.summary.stuckLaunches}`,
    "",
  ];
  for (const app of report.failingApps) {
    lines.push(
      `- ${app.name} (${app.appId}): ${app.failed} failed, ${app.stuck} stuck, ${app.opsErrorCount} ops errors, pass rate ${app.passRatePct !== null ? `${app.passRatePct}%` : "n/a"} | Last error: ${app.lastError ?? "none"}`,
    );
  }
  return lines.join("\n");
}

export function CatalogHealthConsole({ initialReport }: { initialReport: CatalogHealthReport }) {
  const [report, setReport] = useState<CatalogHealthReport>(initialReport);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MatrixFilter>("all");
  const [page, setPage] = useState(1);

  const loadWindow = useCallback(async (nextWindow: CatalogHealthWindow) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/ops/catalog-health?window=${encodeURIComponent(nextWindow)}`, {
        cache: "no-store",
      });
      const json = (await res.json()) as { ok?: boolean; report?: CatalogHealthReport; error?: string };
      if (!res.ok || !json.ok || !json.report) {
        setLoadError(json.error || "Could not refresh catalog health.");
        return;
      }
      setReport(json.report);
      setPage(1);
    } catch {
      setLoadError("Network error while refreshing catalog health.");
    } finally {
      setLoading(false);
    }
  }, []);

  const copySummary = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(buildFailureSummaryText(report));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }, [report]);

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    return report.apps.filter((app) => {
      if (filter === "failing" && app.failed === 0 && app.stuck === 0 && app.opsErrorCount === 0) return false;
      if (filter === "certified" && app.certificationStatus !== "certified") return false;
      if (filter === "uncertified" && app.certificationStatus !== "uncertified") return false;
      if (filter === "github-byo" && app.certificationStatus !== "github-byo") return false;
      if (q && !app.name.toLowerCase().includes(q) && !app.appId.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [report.apps, filter, search]);

  const totalPages = Math.max(1, Math.ceil(filteredApps.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleApps = filteredApps.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const { summary } = report;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1.75rem" }}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {CATALOG_HEALTH_WINDOWS.map((win) => {
            const active = report.window === win;
            return (
              <button
                key={win}
                type="button"
                disabled={loading}
                onClick={() => void loadWindow(win)}
                style={{
                  padding: "8px 14px",
                  border: "1px solid var(--etched-border)",
                  borderRadius: 7,
                  background: active ? "var(--ink-black)" : "var(--bg-surface)",
                  color: active ? "var(--vellum-bg)" : "var(--ink-black)",
                  fontSize: 12,
                  fontWeight: 700,
                  textTransform: "uppercase",
                  letterSpacing: "0.08em",
                  cursor: loading ? "wait" : "pointer",
                }}
              >
                Last {win}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="action-button"
            onClick={() => void copySummary()}
            style={{ padding: "8px 16px", fontSize: 11, letterSpacing: "0.08em" }}
          >
            {copied ? "Copied report" : "Copy failure report"}
          </button>
          <button
            type="button"
            className="action-button"
            disabled={loading}
            onClick={() => void loadWindow(report.window)}
            style={{ padding: "8px 16px", fontSize: 11, letterSpacing: "0.08em" }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          style={{
            border: "1px solid color-mix(in srgb, var(--hg-bad) 35%, transparent)",
            background: "color-mix(in srgb, var(--hg-bad) 8%, transparent)",
            color: "var(--hg-bad)",
            borderRadius: 10,
            padding: "0.85rem 1rem",
            fontSize: 13,
          }}
        >
          {loadError}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {[
          { label: "Registered Apps", value: String(summary.registeredCount) },
          { label: "Live Certified", value: String(summary.certifiedCount) },
          {
            label: "Launch Pass Rate",
            value: summary.overallPassRatePct !== null ? `${summary.overallPassRatePct}%` : "No data",
          },
          { label: "Failing Apps", value: String(summary.failingAppCount) },
          { label: "Stuck Launches", value: String(summary.stuckLaunches) },
          {
            label: "GitHub Link Deploys",
            value: `${summary.githubByoLaunches} (${summary.githubByoFailed} fail)`,
          },
        ].map((card) => (
          <div
            key={card.label}
            style={{
              border: "1px solid var(--etched-border)",
              borderRadius: 10,
              background: "var(--hg-glass)",
              padding: "1.1rem 1.15rem",
              boxShadow: "var(--hg-shadow-sm)",
            }}
          >
            <p
              className="mono"
              style={{
                fontSize: 10,
                textTransform: "uppercase",
                letterSpacing: "0.12em",
                color: "var(--text-muted)",
                marginBottom: 8,
              }}
            >
              {card.label}
            </p>
            <p style={{ fontSize: 22, lineHeight: 1.1, color: "var(--ink-black)", fontWeight: 700, margin: 0 }}>
              {card.value}
            </p>
          </div>
        ))}
      </div>

      <section
        aria-labelledby="failing-apps-heading"
        style={{
          border:
            report.failingApps.length > 0
              ? "1px solid color-mix(in srgb, var(--hg-bad) 32%, transparent)"
              : "1px solid color-mix(in srgb, var(--hg-ok) 32%, transparent)",
          borderRadius: 12,
          background:
            report.failingApps.length > 0
              ? "color-mix(in srgb, var(--hg-bad) 5%, var(--bg-surface))"
              : "color-mix(in srgb, var(--hg-ok) 5%, var(--bg-surface))",
          padding: "1.25rem",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2" style={{ marginBottom: "0.9rem" }}>
          <h2 id="failing-apps-heading" className="serif" style={{ fontSize: "1.5rem", margin: 0 }}>
            Apps needing attention ({report.failingApps.length})
          </h2>
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            Window: last {report.window}
          </span>
        </div>

        {report.failingApps.length === 0 ? (
          <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 14 }}>
            No catalog app or GitHub link launch failures recorded in the last {report.window}.
          </p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: "left", borderBottom: "1px solid var(--etched-border)" }}>
                  <th style={{ padding: "8px 10px" }}>App</th>
                  <th style={{ padding: "8px 10px" }}>Status</th>
                  <th style={{ padding: "8px 10px" }}>Attempts</th>
                  <th style={{ padding: "8px 10px" }}>Failed</th>
                  <th style={{ padding: "8px 10px" }}>Stuck</th>
                  <th style={{ padding: "8px 10px" }}>Pass Rate</th>
                  <th style={{ padding: "8px 10px" }}>Host</th>
                  <th style={{ padding: "8px 10px" }}>Last Error</th>
                </tr>
              </thead>
              <tbody>
                {report.failingApps.map((app) => {
                  const pill = statusPillStyle(app.certificationStatus);
                  return (
                    <tr key={app.appId} style={{ borderBottom: "1px solid var(--etched-border)" }}>
                      <td style={{ padding: "10px", fontWeight: 600 }}>
                        <div>{app.name}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {app.appId}
                        </div>
                      </td>
                      <td style={{ padding: "10px" }}>
                        <span
                          className="mono"
                          style={{
                            fontSize: 10,
                            padding: "3px 8px",
                            borderRadius: 999,
                            background: pill.bg,
                            border: `1px solid ${pill.border}`,
                            color: pill.text,
                          }}
                        >
                          {pill.label}
                        </span>
                      </td>
                      <td style={{ padding: "10px" }}>{app.attempts}</td>
                      <td style={{ padding: "10px", color: "var(--hg-bad)", fontWeight: 700 }}>{app.failed}</td>
                      <td style={{ padding: "10px", color: app.stuck > 0 ? "var(--hg-warn)" : "inherit" }}>
                        {app.stuck}
                      </td>
                      <td style={{ padding: "10px" }}>
                        {app.passRatePct !== null ? `${app.passRatePct}%` : "—"}
                      </td>
                      <td className="mono" style={{ padding: "10px", fontSize: 11 }}>
                        {app.hosts.length > 0 ? app.hosts.join(", ") : "—"}
                      </td>
                      <td style={{ padding: "10px", maxWidth: 360 }}>
                        <div style={{ color: "var(--ink-black)" }}>{app.lastError ?? "—"}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                          {formatShortTime(app.lastFailureAt)}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section
        aria-labelledby="recent-failures-heading"
        style={{
          border: "1px solid var(--etched-border)",
          borderRadius: 12,
          background: "var(--bg-surface)",
          padding: "1.25rem",
        }}
      >
        <h2 id="recent-failures-heading" className="serif" style={{ fontSize: "1.5rem", margin: "0 0 0.9rem 0" }}>
          Recent launch failures ({report.recentFailures.length})
        </h2>
        {report.recentFailures.length === 0 ? (
          <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 14 }}>
            No recent launch failure events in this time window.
          </p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: "left", borderBottom: "1px solid var(--etched-border)" }}>
                  <th style={{ padding: "8px 10px" }}>Time</th>
                  <th style={{ padding: "8px 10px" }}>App</th>
                  <th style={{ padding: "8px 10px" }}>Signal</th>
                  <th style={{ padding: "8px 10px" }}>Host</th>
                  <th style={{ padding: "8px 10px" }}>Detail</th>
                </tr>
              </thead>
              <tbody>
                {report.recentFailures.map((item) => (
                  <tr key={item.id} style={{ borderBottom: "1px solid var(--etched-border)" }}>
                    <td className="mono" style={{ padding: "9px 10px", fontSize: 11, whiteSpace: "nowrap" }}>
                      {formatShortTime(item.occurredAt)}
                    </td>
                    <td style={{ padding: "9px 10px", fontWeight: 600 }}>
                      <div>{item.name}</div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {item.githubRepo ? `${item.appId} · ${item.githubRepo}` : item.appId}
                      </div>
                    </td>
                    <td className="mono" style={{ padding: "9px 10px", fontSize: 11 }}>
                      {item.kind === "stuck-provisioning"
                        ? "Stuck launch"
                        : item.kind === "ops-event"
                          ? "Ops error"
                          : "Launch error"}
                    </td>
                    <td className="mono" style={{ padding: "9px 10px", fontSize: 11 }}>
                      {item.host ?? "—"}
                    </td>
                    <td style={{ padding: "9px 10px", maxWidth: 420 }}>{item.error}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section
        aria-labelledby="catalog-matrix-heading"
        style={{
          border: "1px solid var(--etched-border)",
          borderRadius: 12,
          background: "var(--bg-surface)",
          padding: "1.25rem",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3" style={{ marginBottom: "1rem" }}>
          <h2 id="catalog-matrix-heading" className="serif" style={{ fontSize: "1.5rem", margin: 0 }}>
            Full catalog status ({filteredApps.length})
          </h2>
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Search app name or slug..."
            aria-label="Search catalog apps"
            style={{
              padding: "8px 12px",
              borderRadius: 8,
              border: "1px solid var(--etched-border)",
              background: "var(--vellum-bg)",
              color: "var(--ink-black)",
              fontSize: 13,
              minWidth: 240,
            }}
          />
        </div>

        <div className="flex flex-wrap gap-2" style={{ marginBottom: "1rem" }}>
          {(
            [
              ["all", "All"],
              ["failing", "Failing"],
              ["certified", "Certified"],
              ["uncertified", "Pending certification"],
              ["github-byo", "GitHub Link"],
            ] as const
          ).map(([key, label]) => {
            const active = filter === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setFilter(key);
                  setPage(1);
                }}
                style={{
                  padding: "6px 12px",
                  borderRadius: 7,
                  border: "1px solid var(--etched-border)",
                  background: active ? "var(--ink-black)" : "var(--bg-surface)",
                  color: active ? "var(--vellum-bg)" : "var(--ink-black)",
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: "uppercase",
                  letterSpacing: "0.08em",
                  cursor: "pointer",
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid var(--etched-border)" }}>
                <th style={{ padding: "8px 10px" }}>App</th>
                <th style={{ padding: "8px 10px" }}>Certification</th>
                <th style={{ padding: "8px 10px" }}>Attempts</th>
                <th style={{ padding: "8px 10px" }}>Succeeded</th>
                <th style={{ padding: "8px 10px" }}>Failed / Stuck</th>
                <th style={{ padding: "8px 10px" }}>Pass Rate</th>
                <th style={{ padding: "8px 10px" }}>Median Boot</th>
              </tr>
            </thead>
            <tbody>
              {visibleApps.map((app) => {
                const pill = statusPillStyle(app.certificationStatus);
                return (
                  <tr key={app.appId} style={{ borderBottom: "1px solid var(--etched-border)" }}>
                    <td style={{ padding: "9px 10px", fontWeight: 600 }}>
                      <div>{app.name}</div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {app.appId}
                      </div>
                    </td>
                    <td style={{ padding: "9px 10px" }}>
                      <span
                        className="mono"
                        style={{
                          fontSize: 10,
                          padding: "3px 8px",
                          borderRadius: 999,
                          background: pill.bg,
                          border: `1px solid ${pill.border}`,
                          color: pill.text,
                        }}
                      >
                        {pill.label}
                      </span>
                    </td>
                    <td style={{ padding: "9px 10px" }}>{app.attempts}</td>
                    <td style={{ padding: "9px 10px" }}>{app.succeeded}</td>
                    <td
                      style={{
                        padding: "9px 10px",
                        color: app.failed + app.stuck > 0 ? "var(--hg-bad)" : "inherit",
                        fontWeight: app.failed + app.stuck > 0 ? 700 : 400,
                      }}
                    >
                      {app.failed} / {app.stuck}
                    </td>
                    <td style={{ padding: "9px 10px" }}>
                      {app.passRatePct !== null ? `${app.passRatePct}%` : "—"}
                    </td>
                    <td className="mono" style={{ padding: "9px 10px", fontSize: 11 }}>
                      {app.medianBootSeconds !== null ? `${app.medianBootSeconds}s` : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-3" style={{ marginTop: "1rem", fontSize: 12 }}>
            <span className="mono" style={{ color: "var(--text-muted)" }}>
              Page {safePage} of {totalPages} ({filteredApps.length} apps)
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                className="action-button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                style={{ padding: "6px 12px", fontSize: 11 }}
              >
                Previous
              </button>
              <button
                type="button"
                className="action-button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                style={{ padding: "6px 12px", fontSize: 11 }}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
