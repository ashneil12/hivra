import Link from "next/link";
import { auth, currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";

import { DashboardPageShell } from "@/components/layout/DashboardPageShell";
import { CatalogHealthConsole } from "@/components/ops/CatalogHealthConsole";
import { isOpsAdminUser, verifiedPrimaryEmailOf } from "@/lib/ops-access";
import { fetchCatalogHealthReport, parseCatalogHealthWindow } from "@/lib/ops-catalog-health";

export const dynamic = "force-dynamic";

export default async function OpsCatalogHealthPage(props: {
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { userId } = await auth();
  await auth.protect();
  const user = await currentUser();
  const userEmail = verifiedPrimaryEmailOf(user);
  const isOpsAdmin = isOpsAdminUser({ userId: userId || user?.id || null, email: userEmail });

  if (!isOpsAdmin) {
    redirect("/dashboard");
    return null;
  }

  const params = props.searchParams ? await props.searchParams : {};
  const windowParam = typeof params.window === "string" ? params.window : "7d";
  const window = parseCatalogHealthWindow(windowParam);
  const { report, error } = await fetchCatalogHealthReport(window);

  return (
    <DashboardPageShell
      maxWidth={1160}
      marginBottom="8rem"
      padding="0 clamp(16px, 5vw, 24px)"
      topPadding="1rem"
      style={{ position: "relative", zIndex: 1 }}
    >
      <div
        className="flex flex-col md:flex-row md:justify-between"
        style={{ gap: "1.5rem", alignItems: "flex-start", marginBottom: "2.5rem" }}
      >
        <div style={{ maxWidth: 900 }}>
          <p
            className="mono"
            style={{
              fontSize: 12,
              textTransform: "uppercase",
              letterSpacing: "0.1em",
              opacity: 0.5,
              color: "var(--ink-black)",
              fontWeight: 700,
              marginTop: "1rem",
              marginBottom: 0,
            }}
          >
            Catalog launch health
          </p>
          <h1
            className="serif"
            style={{
              fontSize: "clamp(2.4rem, 7vw, 3.4rem)",
              fontWeight: 400,
              lineHeight: 1,
              color: "var(--ink-black)",
              margin: 0,
              marginBottom: "0.5rem",
            }}
          >
            App launch monitor.
          </h1>
          <p style={{ color: "var(--text-secondary)", maxWidth: 920, lineHeight: 1.75, fontSize: "1.05rem", marginTop: "0.85rem" }}>
            Track catalog app and GitHub link launches, spot failing or stuck deployments quickly, and check certification coverage.
          </p>
        </div>
        <Link
          href="/dashboard/ops"
          className="action-button"
          style={{
            padding: "10px 20px",
            minHeight: 44,
            display: "inline-flex",
            alignItems: "center",
            fontSize: 10,
            letterSpacing: "0.1em",
            textDecoration: "none",
          }}
        >
          Incident feed
        </Link>
      </div>

      {error || !report ? (
        <div
          style={{
            border: "1px solid color-mix(in srgb, var(--hg-bad) 35%, transparent)",
            borderRadius: 10,
            padding: "1rem 1.25rem",
            color: "var(--hg-bad)",
          }}
        >
          {error ?? "Catalog health is unavailable."}
        </div>
      ) : (
        <CatalogHealthConsole initialReport={report} />
      )}
    </DashboardPageShell>
  );
}
