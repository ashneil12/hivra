"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { Check, ExternalLink, Layers, LogOut, Search, Sparkles } from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import {
  useComposioConnect,
  useComposioConnectedApps,
  useComposioKey,
} from "@/lib/composio/use-composio-connect";
import styles from "./LiteAgentApp.module.css";

interface CatalogApp {
  slug: string;
  name: string;
  logo: string;
  category: string;
  toolCount: number;
}

const POPULAR_APPS: ReadonlyArray<{ slug: string; name: string; hint: string }> = [
  { slug: "gmail", name: "Gmail", hint: "Inbox & drafts" },
  { slug: "googlecalendar", name: "Calendar", hint: "Schedule & prep" },
  { slug: "posthog", name: "PostHog", hint: "Funnels & drop-offs" },
  { slug: "github", name: "GitHub", hint: "PRs & issues" },
  { slug: "slack", name: "Slack", hint: "Channels & DMs" },
  { slug: "notion", name: "Notion", hint: "Docs & notes" },
  { slug: "linear", name: "Linear", hint: "Tasks & sprints" },
  { slug: "googledrive", name: "Drive", hint: "Files & sheets" },
] as const;

function AppLogo({ slug, name }: { slug: string; name: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className={styles.inlineActionLogoFallback} aria-hidden="true">
        {(name.trim()[0] || slug[0] || "A").toUpperCase()}
      </span>
    );
  }
  return (
    <Image
      src={`https://logos.composio.dev/api/${encodeURIComponent(slug)}`}
      alt=""
      width={22}
      height={22}
      unoptimized
      className={styles.inlineActionLogoImg}
      onError={() => setFailed(true)}
    />
  );
}

export function LiteAgentComposioCard({
  agentName,
  highlightSlug,
  onStatusMessage,
  onConnectedChanged,
}: {
  agentName: string;
  highlightSlug?: string | null;
  onStatusMessage: (msg: { text: string; isError: boolean }) => void;
  onConnectedChanged?: () => void;
}) {
  const composioKey = useComposioKey();
  const composioConnect = useComposioConnect();
  const connectedApps = useComposioConnectedApps();

  const [keyInput, setKeyInput] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [removingKey, setRemovingKey] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [catalog, setCatalog] = useState<CatalogApp[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [extraConnected, setExtraConnected] = useState<Set<string>>(() => new Set());
  const catalogLoadedRef = useRef(false);
  const statusBatchSeqRef = useRef(0);
  const statusBatchAbortRef = useRef<AbortController | null>(null);
  const savingKeyRef = useRef(false);
  const removingKeyRef = useRef(false);

  const refreshAllConnected = useCallback(() => {
    connectedApps.refresh();
    onConnectedChanged?.();
  }, [connectedApps, onConnectedChanged]);

  const checkCatalogConnectedBatch = useCallback(
    (apps: CatalogApp[]) => {
      if (!composioKey.hasKey || apps.length === 0) return;
      statusBatchAbortRef.current?.abort();
      const controller = new AbortController();
      statusBatchAbortRef.current = controller;
      const seq = ++statusBatchSeqRef.current;
      const slugs = apps.map((a) => a.slug);
      void fetch("/api/account/composio/connected-apps", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slugs }),
        cache: "no-store",
        signal: controller.signal,
      })
        .then((res) => (res.ok ? res.json().catch(() => null) : null))
        .then((json: { data?: { apps?: string[] } } | null) => {
          if (statusBatchSeqRef.current !== seq || controller.signal.aborted) return;
          const active = json?.data?.apps;
          if (Array.isArray(active)) {
            const activeSet = new Set(active.filter((s): s is string => typeof s === "string").map((s) => s.toLowerCase()));
            setExtraConnected((prev) => {
              const next = new Set(prev);
              for (const s of slugs) {
                const lower = s.toLowerCase();
                if (activeSet.has(lower)) next.add(lower);
                else next.delete(lower);
              }
              return next;
            });
          }
        })
        .catch(() => {});
    },
    [composioKey.hasKey],
  );

  const searchQueryRef = useRef("");

  const loadCatalog = useCallback(() => {
    if (catalogLoadedRef.current || catalogLoading) return;
    catalogLoadedRef.current = true;
    setCatalogLoading(true);
    void fetch("/api/account/composio/catalog", { cache: "no-store" })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((json: { data?: { apps?: CatalogApp[] } } | null) => {
        const list = json?.data?.apps;
        if (Array.isArray(list)) {
          setCatalog(list);
          const q = searchQueryRef.current.trim().toLowerCase();
          if (q) {
            const matched = list
              .filter(
                (app) =>
                  app.name.toLowerCase().includes(q) ||
                  app.slug.toLowerCase().includes(q) ||
                  app.category.toLowerCase().includes(q),
              )
              .slice(0, 12);
            checkCatalogConnectedBatch(matched);
          }
        } else {
          catalogLoadedRef.current = false;
        }
      })
      .catch(() => {
        catalogLoadedRef.current = false;
      })
      .finally(() => {
        setCatalogLoading(false);
      });
  }, [catalogLoading, checkCatalogConnectedBatch]);

  const allConnected = useMemo(() => {
    const merged = new Set(connectedApps.apps);
    for (const s of extraConnected) merged.add(s);
    return merged;
  }, [connectedApps.apps, extraConnected]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return catalog
      .filter(
        (app) =>
          app.name.toLowerCase().includes(q) ||
          app.slug.toLowerCase().includes(q) ||
          app.category.toLowerCase().includes(q),
      )
      .slice(0, 12);
  }, [catalog, searchQuery]);

  const handleSaveKey = async () => {
    const trimmed = keyInput.trim();
    if (!trimmed || savingKeyRef.current) return;
    savingKeyRef.current = true;
    setSavingKey(true);
    try {
      const res = await composioKey.save(trimmed);
      if (res.ok) {
        setKeyInput("");
        refreshAllConnected();
        onStatusMessage({
          text: "Your Composio account is connected. Tap any app below to link it.",
          isError: false,
        });
      } else {
        onStatusMessage({
          text: res.message || "Could not verify that Composio key. Double-check your X-CONSUMER-API-KEY (ck_...).",
          isError: true,
        });
      }
    } finally {
      savingKeyRef.current = false;
      setSavingKey(false);
    }
  };

  const handleRemoveKey = async () => {
    if (removingKeyRef.current) return;
    removingKeyRef.current = true;
    setRemovingKey(true);
    try {
      const ok = await composioKey.remove();
      if (ok) {
        setExtraConnected(new Set());
        refreshAllConnected();
        onStatusMessage({ text: "Removed your Composio key.", isError: false });
      } else {
        onStatusMessage({ text: "Couldn't remove your Composio key right now.", isError: true });
      }
    } finally {
      removingKeyRef.current = false;
      setRemovingKey(false);
    }
  };

  const handleConnectApp = async (slug: string, label: string) => {
    const res = await composioConnect.launch(slug);
    if (!res.ok) {
      onStatusMessage({
        text: res.message || `Couldn't start ${label} connection. Try again.`,
        isError: true,
      });
    } else {
      onStatusMessage({
        text: `Finish signing in to ${label} in the popup. ${agentName} will pick it up automatically.`,
        isError: false,
      });
    }
  };

  if (!composioKey.enabled) {
    return (
      <section className={styles.detailSection}>
        <strong className={styles.detailSectionTitle}>
          <Layers size={14} aria-hidden="true" /> Connected apps
        </strong>
        <p className={styles.detailHint}>Connected apps are disabled on this deployment.</p>
      </section>
    );
  }

  return (
    <section className={styles.detailSection}>
      <div className={styles.detailSectionHead}>
        <strong className={styles.detailSectionTitle}>
          <Layers size={14} aria-hidden="true" /> Your apps (Composio)
        </strong>
        <span className={composioKey.hasKey ? styles.tagOk : styles.tagMuted}>
          {composioKey.loading
            ? "Checking…"
            : composioKey.hasKey
              ? allConnected.size > 0
                ? `${allConnected.size} connected`
                : "Ready"
              : "Not linked"}
        </span>
      </div>

      {!composioKey.hasKey ? (
        <div className={styles.composioSetupBox}>
          <p className={styles.detailHint}>
            {highlightSlug
              ? `Link your own Composio account once to connect ${highlightSlug} and 1,400+ apps to ${agentName} ($0 extra Hivra cost).`
              : `Connect your own Composio account so ${agentName} can work across Gmail, Calendar, PostHog, Slack, GitHub, Notion, and 1,400+ apps ($0 extra Hivra cost).`}
          </p>
          <ol className={styles.setupSteps}>
            <li>
              Open{" "}
              <a
                href="https://app.composio.dev"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.composioInlineLink}
              >
                Composio <ExternalLink size={11} aria-hidden="true" />
              </a>{" "}
              (free tier works) and go to <b>Install → MCP</b>.
            </li>
            <li>
              Copy your <code>X-CONSUMER-API-KEY</code> (starts with <code>ck_</code>).
            </li>
            <li>Paste it below — Hivra verifies it live and keeps it encrypted in your vault.</li>
          </ol>

          <label className={styles.field}>
            Your Composio consumer key
            <input
              type="password"
              autoComplete="off"
              className={styles.input}
              placeholder="ck_..."
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
            />
          </label>
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.primaryPillSmall}
              disabled={savingKey || keyInput.trim().length < 8}
              onClick={() => void handleSaveKey()}
            >
              {savingKey ? (
                <span aria-hidden="true">
                  <ThinkingOrb state="working" size={14} />
                </span>
              ) : (
                <Sparkles size={12} aria-hidden="true" />
              )}
              {savingKey ? "Verifying…" : "Connect Composio"}
            </button>
          </div>
          <div className={styles.composioPreviewRow} aria-label="Sample supported apps">
            {POPULAR_APPS.slice(0, 6).map((app) => (
              <span key={app.slug} className={styles.composioPreviewChip}>
                <AppLogo slug={app.slug} name={app.name} />
                <span>{app.name}</span>
              </span>
            ))}
          </div>
        </div>
      ) : (
        <>
          <p className={styles.detailHint}>
            Linked to your own Composio account{composioKey.keyPreview ? ` (${composioKey.keyPreview})` : ""}. Tap any app to connect it — {agentName} can use connected apps right away.
          </p>

          <div className={styles.composioAppGrid}>
            {POPULAR_APPS.map((app) => {
              const isConnected = allConnected.has(app.slug);
              const isLaunching = composioConnect.launching === app.slug;
              return (
                <button
                  key={app.slug}
                  type="button"
                  className={styles.composioAppTile}
                  data-connected={isConnected ? "true" : "false"}
                  disabled={isLaunching}
                  onClick={() => void handleConnectApp(app.slug, app.name)}
                >
                  <span className={styles.composioTileHead}>
                    <span className={styles.inlineActionLogo}>
                      <AppLogo slug={app.slug} name={app.name} />
                    </span>
                    {isConnected ? (
                      <span className={styles.tagOk}>
                        <Check size={10} aria-hidden="true" /> On
                      </span>
                    ) : (
                      <span className={styles.composioTileAction}>
                        {isLaunching ? "Opening…" : "Connect"}
                      </span>
                    )}
                  </span>
                  <strong className={styles.composioTileName}>{app.name}</strong>
                  <span className={styles.composioTileHint}>{app.hint}</span>
                </button>
              );
            })}
          </div>

          <label className={styles.field}>
            Search 1,400+ apps
            <div className={styles.searchInputWrap}>
              <Search size={13} aria-hidden="true" className={styles.searchInputIcon} />
              <input
                type="search"
                className={`${styles.input} ${styles.searchInputField}`}
                placeholder="Stripe, HubSpot, Jira, Shopify, Airtable…"
                value={searchQuery}
                onFocus={() => loadCatalog()}
                onChange={(e) => {
                  loadCatalog();
                  const next = e.target.value;
                  searchQueryRef.current = next;
                  setSearchQuery(next);
                  const q = next.trim().toLowerCase();
                  if (q && catalog.length > 0) {
                    const matches = catalog
                      .filter(
                        (a) =>
                          a.name.toLowerCase().includes(q) ||
                          a.slug.toLowerCase().includes(q) ||
                          a.category.toLowerCase().includes(q),
                      )
                      .slice(0, 12);
                    checkCatalogConnectedBatch(matches);
                  }
                }}
              />
            </div>
          </label>

          {catalogLoading && searchQuery.trim() && (
            <p className={styles.detailHint}>Loading Composio app directory…</p>
          )}

          {filteredCatalog.length > 0 && (
            <div className={styles.composioSearchList}>
              {filteredCatalog.map((app) => {
                const slugLower = app.slug.toLowerCase();
                const isConnected = allConnected.has(slugLower);
                const isLaunching = composioConnect.launching?.toLowerCase() === slugLower;
                return (
                  <div key={app.slug} className={styles.composioSearchRow}>
                    <span className={styles.inlineActionLogo}>
                      <AppLogo slug={app.slug} name={app.name} />
                    </span>
                    <div className={styles.composioSearchCopy}>
                      <strong>{app.name}</strong>
                      <span>{app.category}</span>
                    </div>
                    <button
                      type="button"
                      aria-label={`${isConnected ? "Reconnect" : "Connect"} ${app.name}`}
                      className={isConnected ? styles.taskNeutralBtn : styles.primaryPillSmall}
                      disabled={isLaunching}
                      onClick={() => void handleConnectApp(slugLower, app.name)}
                    >
                      {isConnected ? "Reconnect" : isLaunching ? "Opening…" : "Connect"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.taskNeutralBtn}
              disabled={removingKey}
              onClick={() => void handleRemoveKey()}
            >
              <LogOut size={12} aria-hidden="true" /> {removingKey ? "Removing…" : "Disconnect Composio key"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
