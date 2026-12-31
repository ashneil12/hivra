"use client";

import Link from "next/link";

import { PLANS } from "@/lib/subscription/plans";

import styles from "./SharedMemorySettingsPanel.module.css";

const formatPlanMonthlyPrice = (cents: number): string =>
  cents % 100 === 0 ? `$${cents / 100}/mo` : `$${(cents / 100).toFixed(2)}/mo`;

export type GbrainActionKind =
  | "plan"
  | "provision_managed"
  | "connect"
  | "migrate_to_gbrain"
  | "migrate_to_hivra_pg";

export interface SharedMemoryGbrainSectionProps {
  backend: "hivra_pg" | "gbrain" | undefined;
  eligible: boolean;
  eligibilityReason: string | null;
  managedGbrainAvailable: boolean;
  hasGbrainBearerToken: boolean;
  pool: {
    reservedCpu: number;
    burstCpu: number;
    reservedRamMb: number;
    scaleToZeroIdleMinutes: number;
  } | null;
  gbrainEndpoint: string;
  onGbrainEndpointChange: (value: string) => void;
  gbrainBearerToken: string;
  onGbrainBearerTokenChange: (value: string) => void;
  gbrainPlanResult: string | null;
  busyAction: string | null;
  onAction: (action: GbrainActionKind) => void;
}

export function SharedMemoryGbrainSection({
  backend,
  eligible,
  eligibilityReason,
  managedGbrainAvailable,
  hasGbrainBearerToken,
  pool,
  gbrainEndpoint,
  onGbrainEndpointChange,
  gbrainBearerToken,
  onGbrainBearerTokenChange,
  gbrainPlanResult,
  busyAction,
  onAction,
}: SharedMemoryGbrainSectionProps) {
  return (
    <section className={styles.section} aria-labelledby="gbrain-engine-heading">
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <span className={styles.eyebrow}>Dedicated gbrain Engine (Tier B)</span>
          <h2 id="gbrain-engine-heading" className={styles.heading}>
            {eligible ? "Dedicated gbrain available" : "gbrain Engine (Self-Hosted or Managed)"}
          </h2>
        </div>
        <span className={styles.badge}>
          {eligible ? "Managed + Self-Hosted" : "Self-Hosted Unlocked"}
        </span>
      </div>

      <p className={styles.subcopy}>
        Open-source gbrain is never locked — you can run it on your own server or VPS using your
        own machine&apos;s RAM and disk and connect your endpoint below on any plan. Switching to
        gbrain keeps Hivra&apos;s episodic zoom trees, Review Memory + 1-click Undo, Morning
        Brief, and ChatGPT/Claude/Gemini importer active on top.
      </p>

      {!eligible ? (
        <>
          <p className={styles.subcopy}>
            1-click managed gbrain inside your Hivra workspace runs inside your own workspace
            compute pool (~0.25 vCPU / 512 MB RAM when awake, 0 MB idle) and requires{" "}
            {PLANS.fleet.name} ({formatPlanMonthlyPrice(PLANS.fleet.price)}), {PLANS.command.name}{" "}
            ({formatPlanMonthlyPrice(PLANS.command.price)}), or a self-hosted deployment ($0) for
            the extra RAM headroom.
          </p>
          {eligibilityReason ? <p className={styles.subcopy}>{eligibilityReason}</p> : null}
          <div className={styles.actionsRow}>
            <Link href="/dashboard/billing?tab=plans" className={styles.secondaryButton}>
              View Plans
            </Link>
          </div>
        </>
      ) : (
        <p className={styles.subcopy}>
          Managed workspace pool profile (scale-to-zero):{" "}
          {pool
            ? `${pool.reservedCpu} vCPU reserved / ${pool.burstCpu} vCPU burst, ${pool.reservedRamMb} MB RAM, scales to zero after ${pool.scaleToZeroIdleMinutes}m idle`
            : "0.25 vCPU reserved / 1 vCPU burst, 512 MB RAM, scales to zero after 15m idle"}
          . Transferring between Hivra Shared Memory and gbrain switches running agents
          transparently on their next tool call.
        </p>
      )}

      {managedGbrainAvailable && eligible && backend !== "gbrain" ? (
        <div className={styles.actionsRow}>
          <button
            type="button"
            className={styles.primaryButton}
            disabled={busyAction !== null}
            onClick={() => onAction("provision_managed")}
          >
            {busyAction === "gbrain-provision_managed"
              ? "Upgrading & Transferring…"
              : "Upgrade & Transfer to Managed gbrain"}
          </button>
        </div>
      ) : null}

      <div className={styles.inlineForm}>
        <div className={styles.field}>
          <label htmlFor="gbrain-endpoint" className={styles.fieldLabel}>
            gbrain Endpoint URL (self-hosted or managed)
          </label>
          <input
            id="gbrain-endpoint"
            className={styles.input}
            type="url"
            placeholder="https://gbrain.example.com"
            value={gbrainEndpoint}
            onChange={(e) => onGbrainEndpointChange(e.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor="gbrain-token" className={styles.fieldLabel}>
            Bearer Token (optional)
          </label>
          <input
            id="gbrain-token"
            className={styles.input}
            type="password"
            placeholder={
              hasGbrainBearerToken
                ? "Saved encrypted token on file — leave blank to reuse"
                : "Enter bearer token if required by your endpoint"
            }
            value={gbrainBearerToken}
            onChange={(e) => onGbrainBearerTokenChange(e.target.value)}
          />
          {hasGbrainBearerToken ? (
            <span className={styles.subcopy}>
              Saved encrypted token on file — leave blank to reuse, or enter a new token to rotate.
            </span>
          ) : null}
        </div>

        <div className={styles.actionsRow}>
          {eligible ? (
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busyAction !== null}
              onClick={() => onAction("plan")}
            >
              {busyAction === "gbrain-plan" ? "Checking…" : "Check Launch Plan"}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={busyAction !== null}
            onClick={() => onAction("connect")}
          >
            {busyAction === "gbrain-connect" ? "Connecting…" : "Connect gbrain"}
          </button>
          {backend === "gbrain" ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null}
              onClick={() => onAction("migrate_to_hivra_pg")}
            >
              {busyAction === "gbrain-migrate_to_hivra_pg"
                ? "Transferring…"
                : "Transfer to Tier A"}
            </button>
          ) : (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null}
              onClick={() => onAction("migrate_to_gbrain")}
            >
              {busyAction === "gbrain-migrate_to_gbrain"
                ? "Transferring…"
                : "Transfer to gbrain"}
            </button>
          )}
        </div>

        {gbrainPlanResult ? (
          <pre className={styles.markdownBody}>{gbrainPlanResult}</pre>
        ) : null}
      </div>
    </section>
  );
}
