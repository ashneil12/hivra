"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Bot, ChevronDown, Cloud, Plus } from "lucide-react";

import {
  HivraAgentsPanel,
  type HermesInstanceLite,
} from "@/components/dashboard/command-center/HivraAgentsPanel";
import { AGENTS } from "@/lib/hivra/agent-catalog";
import { isFreeCloudAgentEnabled } from "@/lib/lite-agents/flag";
import { buildLaunchHref, launchProfileForAgentType } from "@/lib/hivra/launch-navigation";
import { resourceInventory } from "@/lib/workspace/resource-inventory";
import { AttachedAgentsList } from "./AttachedAgentsList";
import styles from "./AgentsPage.module.css";

/** Every agent Launch can start, each opening its own plan there. */
const LAUNCHABLE_AGENTS = AGENTS.flatMap((agent) => {
  const profile = agent.available && agent.resourceKind !== "computer"
    ? launchProfileForAgentType(agent.id)
    : null;
  return profile ? [{ agent, href: buildLaunchHref({ start: true, profile }) }] : [];
});
// Height of the opened catalog that must already show before it is scrolled to.
const CATALOG_PEEK = 120;

type InstanceSummary = {
  id: string;
  name: string;
  provider?: string | null;
  status: string;
  config?: { model?: unknown } | null;
};

export function AgentsPage() {
  const router = useRouter();
  const [hermesInstances, setHermesInstances] = useState<HermesInstanceLite[]>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const catalogBodyRef = useRef<HTMLDivElement>(null);

  const loadHermesInstances = useCallback(async (force = false) => {
    setLoading(true);
    try {
      await resourceInventory.load("hermes", { force });
      const state = resourceInventory.getSnapshot().hermes;
      const payload = state.body as { data?: InstanceSummary[] } | undefined;
      if (state.failed || !state.hasBody || !Array.isArray(payload?.data)) {
        throw new Error(
          state.error || "Could not load existing Hermes agents.",
        );
      }
      setHermesInstances(
        payload.data
          .filter((instance) => instance.status !== "deleted")
          .map((instance) => ({
            id: instance.id,
            name: instance.name,
            provider: instance.provider || undefined,
            status: instance.status,
            model:
              typeof instance.config?.model === "string"
                ? instance.config.model
                : null,
          })),
      );
      setError(null);
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : "Could not load existing Hermes agents.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHermesInstances();
  }, [loadHermesInstances]);

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div>
          <p className={styles.kicker}>
            <Bot size={13} aria-hidden />
            Your workspace
          </p>
          <h1>Agents</h1>
          <p>Find your agent and return to its work.</p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {isFreeCloudAgentEnabled() ? (
            <Link className={styles.primaryButton} href="/dashboard/free-agent">
              <Cloud size={14} aria-hidden />
              Free cloud agent
            </Link>
          ) : null}
          <Link
            className={styles.primaryButton}
            href="/dashboard/launch?kind=agent&start=1"
          >
            <Plus size={14} aria-hidden />
            Launch agent
          </Link>
        </div>
      </header>
      <HivraAgentsPanel
        hermesInstances={hermesInstances}
        hermesLoading={loading}
        hermesError={error}
        onRetryHermes={() => void loadHermesInstances(true)}
        onOpenInstance={(id) =>
          router.push(`/dashboard/instances/${encodeURIComponent(id)}`)
        }
        onOpenConsole={(id) =>
          router.push(`/dashboard/instances/${encodeURIComponent(id)}/console`)
        }
      />
      <AttachedAgentsList />
      <details
        className={styles.catalog}
        onToggle={(event) => {
          const details = event.currentTarget;
          const body = catalogBodyRef.current;
          if (!details.open || !body) return;
          // On phones the body can open below the fold (or behind the bottom
          // navigation, its scroll margin). Bring the section heading to the
          // top so the tap visibly did something and collapse stays in reach.
          const reserved =
            Number.parseFloat(getComputedStyle(body).scrollMarginBlockEnd) || 0;
          if (
            body.getBoundingClientRect().top + CATALOG_PEEK >
            window.innerHeight - reserved
          )
            details.scrollIntoView?.({ block: "start" });
        }}
      >
        <summary>
          <span>
            <strong>Browse agents you can launch</strong>
            <small>
              Pick one to see its plan: where it runs, its size and what it costs.
            </small>
          </span>
          <ChevronDown size={15} className={styles.disclosureIcon} aria-hidden />
        </summary>
        <div ref={catalogBodyRef} className={styles.catalogBody}>
          <ul className={styles.runtimeList}>
            {LAUNCHABLE_AGENTS.map(({ agent, href }) => (
              <li key={agent.id}>
                <Link href={href} aria-label={`Launch ${agent.name}`}>
                  <strong>{agent.name}</strong>
                  <span>{agent.tagline}</span>
                  <small>
                    Launch <ArrowRight size={12} aria-hidden />
                  </small>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </details>
    </main>
  );
}
