"use client";

import { useCallback, useRef, useState } from "react";

export interface FleetOsHostOption {
  id: string;
  name: string;
  status: "online" | "offline" | "revoked";
  platform: string;
  capabilities?: {
    gpu?: { vendor: string; name: string; vramGb?: number | null };
    tailnet?: { active: boolean; ipv4?: string | null; dnsName?: string | null; tailnetName?: string | null };
    nasMounts?: Array<{ filesystem: string; mountPoint: string; sizeGb: number; availGb: number }>;
  };
  settings?: {
    machineRole?: string;
    nasMountPoint?: string;
  };
}

interface FleetProject {
  id: string;
  name: string;
  slug: string;
  alphaHostId: string;
  alphaPath: string;
  peerTargets: Array<{ target: string; label?: string }>;
  syncMode: string;
  status: string;
  lastSyncedAt: string | null;
}

interface FleetPreview {
  id: string;
  hostId: string | null;
  computerId?: string | null;
  targetName?: string | null;
  label: string;
  slug: string;
  targetPort: number;
  accessMode: string;
  proxyPath: string;
  tailnetDirectUrl: string | null;
}

interface FleetModelAccount {
  id: string;
  label: string;
  provider: string;
  hostId: string | null;
  keyPreview: string | null;
  models: string[];
  priority: number;
  inCooldown: boolean;
  totalRequests: number;
  lastError: string | null;
}

interface FleetSecret {
  id: string;
  environment: string;
  projectSlug: string;
  keyName: string;
  valuePreview: string;
  lastInjectedAt: string | null;
}

interface FleetService {
  id: string;
  hostId: string;
  hostName: string | null;
  kind: string;
  name: string;
  port: number | null;
  shareUri: string | null;
  mountPoint: string | null;
  status: string;
}

type FleetTab = "projects" | "previews" | "models" | "secrets" | "services";

export function FleetOsPanel({ hosts }: { hosts: FleetOsHostOption[] }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<FleetTab>("projects");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  const [projects, setProjects] = useState<FleetProject[]>([]);
  const [previews, setPreviews] = useState<FleetPreview[]>([]);
  const [cloudComputers, setCloudComputers] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [models, setModels] = useState<FleetModelAccount[]>([]);
  const [secrets, setSecrets] = useState<FleetSecret[]>([]);
  const [services, setServices] = useState<FleetService[]>([]);

  // Form states
  const defaultHostId = hosts[0]?.id ?? "";
  const resolveHostId = (selected: string) =>
    hosts.some((h) => h.id === selected) ? selected : defaultHostId;
  const [projName, setProjName] = useState("");
  const [projSlug, setProjSlug] = useState("");
  const [projHostId, setProjHostId] = useState("");
  const [projPath, setProjPath] = useState("~/Projects/app");
  const [projPeer, setProjPeer] = useState("");

  const [prevLabel, setPrevLabel] = useState("");
  const [prevSlug, setPrevSlug] = useState("");
  const [prevHostId, setPrevHostId] = useState("");
  const [prevPort, setPrevPort] = useState("3000");

  const [modLabel, setModLabel] = useState("");
  const [modProvider, setModProvider] = useState<"openai" | "anthropic" | "openrouter" | "ollama-host" | "vllm-host">("anthropic");
  const [modKey, setModKey] = useState("");
  const [modHostId, setModHostId] = useState("");
  const [modModels, setModModels] = useState("");

  const [secEnv, setSecEnv] = useState("default");
  const [secProject, setSecProject] = useState("");
  const [secKeyName, setSecKeyName] = useState("");
  const [secValue, setSecValue] = useState("");

  const [svcName, setSvcName] = useState("");
  const [svcHostId, setSvcHostId] = useState("");
  const [svcKind, setSvcKind] = useState<"service" | "nas-share" | "runner" | "dashboard" | "database" | "model-server">("service");
  const [svcPort, setSvcPort] = useState("8080");
  const [svcShareUri, setSvcShareUri] = useState("");
  const [svcMountPoint, setSvcMountPoint] = useState("");

  const [dispatchCmd, setDispatchCmd] = useState("");
  const [dispatchRole, setDispatchRole] = useState("");
  const [dispatchSecretsEnv, setDispatchSecretsEnv] = useState("");
  const [dispatchOutput, setDispatchOutput] = useState<string | null>(null);

  const loadAbortRef = useRef<AbortController | null>(null);
  const loadGenRef = useRef(0);
  const actionBusyRef = useRef(false);
  const loadTab = useCallback(async (targetTab: FleetTab, { preserveSuccess = false } = {}) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const gen = ++loadGenRef.current;
    setBusy(true);
    setErrorMsg(null);
    if (!preserveSuccess) setSuccessMsg(null);
    try {
      const endpoint =
        targetTab === "projects"
          ? "/api/infrastructure/fleet/projects"
          : targetTab === "previews"
            ? "/api/infrastructure/fleet/previews"
            : targetTab === "models"
              ? "/api/infrastructure/fleet/models"
              : targetTab === "secrets"
                ? "/api/infrastructure/fleet/secrets"
                : "/api/infrastructure/fleet/services";
      const res = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
      const body = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: string };
      if (controller.signal.aborted || loadGenRef.current !== gen) return;
      if (!res.ok) throw new Error(body.error || "Failed to load Fleet OS data.");
      if (targetTab === "projects") setProjects((body.data?.projects as FleetProject[]) ?? []);
      if (targetTab === "previews") {
        setPreviews((body.data?.previews as FleetPreview[]) ?? []);
        fetch("/api/cli/computers", { cache: "no-store", signal: controller.signal })
          .then((r) => (r.ok ? r.json().catch(() => null) : null))
          .then((compBody) => {
            if (controller.signal.aborted || loadGenRef.current !== gen) return;
            const list = (compBody as { data?: { computers?: Array<{ id: string; name: string; status: string; execSupported?: boolean }> } } | null)?.data?.computers;
            if (Array.isArray(list)) setCloudComputers(list.filter((c) => c.execSupported !== false && c.status !== "deleted"));
          })
          .catch(() => {});
      }
      if (targetTab === "models") setModels((body.data?.accounts as FleetModelAccount[]) ?? []);
      if (targetTab === "secrets") setSecrets((body.data?.secrets as FleetSecret[]) ?? []);
      if (targetTab === "services") setServices((body.data?.services as FleetService[]) ?? []);
    } catch (err) {
      if (!controller.signal.aborted && loadGenRef.current === gen) {
        setErrorMsg(err instanceof Error ? err.message : "Could not load Fleet OS tab.");
      }
    } finally {
      if (loadGenRef.current === gen) setBusy(false);
    }
  }, []);

  function handleToggleOpen() {
    const next = !open;
    setOpen(next);
    if (next) void loadTab(tab);
  }

  function handleSelectTab(next: FleetTab) {
    setTab(next);
    setConfirmDeleteKey(null);
    void loadTab(next);
  }

  async function runAction(fallbackError: string, work: () => Promise<void>) {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    setBusy(true); setErrorMsg(null); setSuccessMsg(null);
    try { await work(); }
    catch (err) { setErrorMsg(err instanceof Error ? err.message : fallbackError); }
    finally { actionBusyRef.current = false; setBusy(false); }
  }

  async function deleteResource(targetTab: FleetTab, endpoint: string, label: string) {
    if (actionBusyRef.current) return;
    const key = `${targetTab}:${endpoint}`;
    if (confirmDeleteKey !== key) { setConfirmDeleteKey(key); return; }
    setConfirmDeleteKey(null);
    await runAction(`Failed to remove ${label}.`, async () => {
      const res = await fetch(endpoint, { method: "DELETE" });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || `Failed to remove ${label}.`);
      setSuccessMsg(`Removed ${label}.`);
      await loadTab(targetTab, { preserveSuccess: true });
    });
  }

  async function createProject(e: React.FormEvent) {
    e.preventDefault();
    if (actionBusyRef.current) return;
    const alphaHostId = resolveHostId(projHostId);
    if (!alphaHostId) {
      setErrorMsg("Pair at least one host before creating a shared project.");
      return;
    }
    if (!projName.trim() || !projSlug.trim() || !projPath.trim()) {
      setErrorMsg("Enter a project name, slug, and primary folder path.");
      return;
    }
    if (!projPeer.trim()) {
      setErrorMsg("Enter a remote Mutagen peer target (e.g. user@mac-machine:~/Projects/app).");
      return;
    }
    actionBusyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/infrastructure/fleet/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: projName.trim(),
          slug: projSlug.trim().toLowerCase(),
          alphaHostId,
          alphaPath: projPath.trim(),
          peerTargets: [{ target: projPeer.trim() }],
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || "Failed to add shared project.");
      setProjName("");
      setProjSlug("");
      setProjPeer("");
      setSuccessMsg("Shared project added.");
      await loadTab("projects", { preserveSuccess: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to create shared project.");
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  }

  async function runProjectAction(projectId: string, action: "sync_now" | "pause" | "resume") {
    await runAction("Sync action failed.", async () => {
      const res = await fetch(`/api/infrastructure/fleet/projects/${encodeURIComponent(projectId)}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || "Sync action failed.");
      setSuccessMsg(`Queued ${action} on host.`);
      await loadTab("projects", { preserveSuccess: true });
    });
  }

  const previewTargetOptions = [
    ...hosts.map((h) => ({ value: `host:${h.id}`, label: h.name })),
    ...cloudComputers.map((c) => ({ value: `computer:${c.id}`, label: `${c.name} (Cloud · ${c.status})` })),
  ];
  const resolvedPreviewTarget = previewTargetOptions.some((o) => o.value === prevHostId)
    ? prevHostId
    : previewTargetOptions[0]?.value ?? "";

  async function createPreview(e: React.FormEvent) {
    e.preventDefault();
    if (actionBusyRef.current) return;
    if (!resolvedPreviewTarget || !prevLabel.trim() || !prevSlug.trim()) {
      setErrorMsg("Enter a preview label, slug, and select a host or cloud computer.");
      return;
    }
    const [targetKind, targetId] = resolvedPreviewTarget.split(":");
    actionBusyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/infrastructure/fleet/previews", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(targetKind === "computer" ? { computerId: targetId } : { hostId: targetId }),
          label: prevLabel.trim(),
          slug: prevSlug.trim().toLowerCase(),
          targetPort: Number.parseInt(prevPort, 10) || 3000,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || "Failed to create preview link.");
      setPrevLabel("");
      setPrevSlug("");
      setSuccessMsg("Private preview link created.");
      await loadTab("previews", { preserveSuccess: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to create preview link.");
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  }

  async function createModelAccount(e: React.FormEvent) {
    e.preventDefault();
    if (actionBusyRef.current) return;
    const isLocal = modProvider === "ollama-host" || modProvider === "vllm-host";
    const resolvedLocalHostId = resolveHostId(modHostId);
    if (!modLabel.trim()) {
      setErrorMsg("Enter an account label.");
      return;
    }
    if (isLocal && !resolvedLocalHostId) {
      setErrorMsg("Select a paired host for local model routing.");
      return;
    }
    if (!isLocal && !modKey.trim()) {
      setErrorMsg("Enter an API key for this cloud model provider.");
      return;
    }
    actionBusyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/infrastructure/fleet/models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: modLabel.trim(),
          provider: modProvider,
          ...(isLocal ? { hostId: resolvedLocalHostId } : { apiKey: modKey.trim() }),
          models: modModels.split(",").map((s) => s.trim()).filter(Boolean),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || "Failed to add model gateway account.");
      setModLabel("");
      setModKey("");
      setModModels("");
      setSuccessMsg("Model account added to gateway pool.");
      await loadTab("models", { preserveSuccess: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to add model account.");
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  }

  async function saveSecret(e: React.FormEvent) {
    e.preventDefault();
    if (actionBusyRef.current) return;
    if (!secKeyName.trim() || !secValue.trim()) {
      setErrorMsg("Enter both a secret key name and value.");
      return;
    }
    actionBusyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/infrastructure/fleet/secrets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environment: secEnv.trim() || "default",
          projectSlug: secProject.trim().toLowerCase(),
          keyName: secKeyName.trim(),
          value: secValue.trim(),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || "Failed to save secret.");
      setSecKeyName("");
      setSecValue("");
      setSuccessMsg("Encrypted secret saved.");
      await loadTab("secrets", { preserveSuccess: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to save secret.");
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  }

  async function pinService(e: React.FormEvent) {
    e.preventDefault();
    if (actionBusyRef.current) return;
    const hostId = resolveHostId(svcHostId);
    if (!hostId || !svcName.trim()) {
      setErrorMsg("Enter a service name and select a host.");
      return;
    }
    actionBusyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/infrastructure/fleet/services", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId,
          kind: svcKind,
          name: svcName.trim(),
          ...(svcKind === "nas-share"
            ? { shareUri: svcShareUri.trim() || null, mountPoint: svcMountPoint.trim() || null }
            : { port: Number.parseInt(svcPort, 10) || null }),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || "Failed to pin service.");
      setSvcName("");
      setSvcShareUri("");
      setSvcMountPoint("");
      setSuccessMsg("Service pinned to network board.");
      await loadTab("services", { preserveSuccess: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to pin service.");
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  }

  async function checkServiceHealth(serviceId: string, serviceName: string) {
    await runAction("Health check failed.", async () => {
      const res = await fetch(`/api/infrastructure/fleet/services/${encodeURIComponent(serviceId)}`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { data?: { service?: FleetService }; error?: string };
      if (!res.ok) throw new Error(body.error || "Health check failed.");
      setSuccessMsg(`${serviceName}: ${body.data?.service?.status ?? "checked"}`);
      await loadTab("services", { preserveSuccess: true });
    });
  }

  async function runOverflowDispatch(e: React.FormEvent) {
    e.preventDefault();
    if (!dispatchCmd.trim()) { setErrorMsg("Enter a command to dispatch."); return; }
    setDispatchOutput(null);
    await runAction("Dispatch failed.", async () => {
      const res = await fetch("/api/infrastructure/fleet/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          command: dispatchCmd.trim(),
          ...(dispatchRole ? { preferredRole: dispatchRole } : {}),
          ...(dispatchSecretsEnv.trim() ? { secretsEnv: dispatchSecretsEnv.trim() } : {}),
          allowCloudOverflow: true,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: string };
      if (!res.ok) throw new Error(body.error || "Dispatch failed.");
      setDispatchOutput(JSON.stringify(body.data, null, 2));
      setSuccessMsg("Workload dispatched.");
      setDispatchCmd("");
    });
  }

  const hostNameById = new Map(hosts.map((h) => [h.id, h.name]));

  return (
    <div
      style={{
        marginTop: 20,
        paddingTop: 16,
        borderTop: "1px solid var(--etched-border, rgba(0,0,0,0.14))",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 14 }}>Fleet OS — Shared Projects, Previews, Model Gateway, Secrets &amp; Services</strong>
          <p style={{ margin: "2px 0 0", fontSize: 12, opacity: 0.74 }}>
            Replace manual Mutagen, Tailscale Serve, CLIProxy, Infisical, and homelab dashboards across your fleet.
          </p>
        </div>
        <button
          type="button"
          onClick={handleToggleOpen}
          style={{ padding: "6px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
        >
          {open ? "Hide Fleet OS" : "Open Fleet OS"}
        </button>
      </div>

      {open ? (
        <div style={{ marginTop: 14, display: "grid", gap: 12 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(
              [
                ["projects", "Shared Projects (Mutagen)"],
                ["previews", "Tailnet & Previews"],
                ["models", "Model Gateway"],
                ["secrets", "Fleet Secrets"],
                ["services", "Services, NAS & Overflow"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => handleSelectTab(id)}
                style={{
                  padding: "6px 10px",
                  fontSize: 12,
                  fontWeight: tab === id ? 700 : 500,
                  cursor: "pointer",
                  border: "1px solid currentColor",
                  background: tab === id ? "rgba(0,0,0,0.08)" : "transparent",
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {errorMsg ? <p style={{ margin: 0, fontSize: 12, color: "#b91c1c" }}>{errorMsg}</p> : null}
          {successMsg ? <p style={{ margin: 0, fontSize: 12, color: "#15803d" }}>{successMsg}</p> : null}

          {tab === "projects" ? (
            <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
              <form onSubmit={createProject} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <input placeholder="Project name (e.g. Pluto)" value={projName} onChange={(e) => setProjName(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }} />
                <input placeholder="slug (e.g. pluto)" value={projSlug} onChange={(e) => setProjSlug(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <select aria-label="Primary sync host" value={resolveHostId(projHostId)} onChange={(e) => setProjHostId(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }}>
                  {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
                <input placeholder="Alpha path (~/Projects/pluto)" value={projPath} onChange={(e) => setProjPath(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <input placeholder="Peer target (user@mac-machine:~/Projects/pluto)" value={projPeer} onChange={(e) => setProjPeer(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace", minWidth: 220 }} />
                <button type="submit" disabled={busy || hosts.length === 0} style={{ padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                  Add Shared Project
                </button>
              </form>
              {projects.length === 0 ? (
                <p style={{ margin: 0, opacity: 0.72 }}>No shared Mutagen projects yet.</p>
              ) : (
                projects.map((p) => (
                  <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.12))", flexWrap: "wrap" }}>
                    <div>
                      <strong>{p.name}</strong> (<code>{p.slug}</code>) · {p.status} · {hostNameById.get(p.alphaHostId) ?? p.alphaHostId}:<code>{p.alphaPath}</code>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" disabled={busy} onClick={() => void runProjectAction(p.id, "sync_now")} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>Sync Now</button>
                      <button type="button" disabled={busy} onClick={() => void runProjectAction(p.id, p.status === "paused" ? "resume" : "pause")} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>{p.status === "paused" ? "Resume" : "Pause"}</button>
                      <button type="button" disabled={busy} onClick={() => void deleteResource("projects", `/api/infrastructure/fleet/projects/${p.id}`, p.name)} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", background: "transparent" }}>
                        {confirmDeleteKey === `projects:/api/infrastructure/fleet/projects/${p.id}` ? "Confirm Delete" : "Delete"}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : null}

          {tab === "previews" ? (
            <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
              <form onSubmit={createPreview} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <input placeholder="Preview label (e.g. Ras Cloud)" value={prevLabel} onChange={(e) => setPrevLabel(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }} />
                <input placeholder="slug (e.g. ras-cloud)" value={prevSlug} onChange={(e) => setPrevSlug(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <select aria-label="Preview host" value={resolvedPreviewTarget} onChange={(e) => setPrevHostId(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }}>
                  {previewTargetOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                </select>
                <input type="number" aria-label="Preview port" value={prevPort} onChange={(e) => setPrevPort(e.target.value)} style={{ width: 84, padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <button type="submit" disabled={busy || previewTargetOptions.length === 0} style={{ padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                  Create Private Preview
                </button>
              </form>
              {previews.length === 0 ? (
                <p style={{ margin: 0, opacity: 0.72 }}>No private preview links created yet.</p>
              ) : (
                previews.map((pr) => (
                  <div key={pr.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.12))", flexWrap: "wrap" }}>
                    <div>
                      <strong>{pr.label}</strong> (<code>:{pr.targetPort}</code> on {pr.targetName ?? (pr.hostId ? (hostNameById.get(pr.hostId) ?? pr.hostId) : pr.computerId ?? "cloud")})
                      {pr.tailnetDirectUrl ? <> · Tailnet: <code>{pr.tailnetDirectUrl}</code></> : null}
                    </div>
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      {typeof pr.proxyPath === "string" && (pr.proxyPath.startsWith("/") && !pr.proxyPath.startsWith("//") || /^https?:\/\//i.test(pr.proxyPath)) ? (
                        <a href={pr.proxyPath} target="_blank" rel="noopener noreferrer" style={{ padding: "3px 8px", fontSize: 11, border: "1px solid currentColor", textDecoration: "none" }}>
                          Open Private Tunnel
                        </a>
                      ) : null}
                      <button type="button" disabled={busy} onClick={() => void deleteResource("previews", `/api/infrastructure/fleet/previews/${encodeURIComponent(pr.id)}`, pr.label)} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", background: "transparent" }}>
                        {confirmDeleteKey === `previews:/api/infrastructure/fleet/previews/${encodeURIComponent(pr.id)}` ? "Confirm Delete" : "Delete"}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : null}

          {tab === "models" ? (
            <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
              <p style={{ margin: 0, opacity: 0.78 }}>
                Point Claude Code, Codex, Cursor, or T3 Code at your pooled Fleet Model Gateway via <code>hivra models env</code>.
              </p>
              <form onSubmit={createModelAccount} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <input placeholder="Account label (e.g. Claude #2)" value={modLabel} onChange={(e) => setModLabel(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }} />
                <select aria-label="Model provider" value={modProvider} onChange={(e) => setModProvider(e.target.value as typeof modProvider)} style={{ padding: "5px 8px", fontSize: 12 }}>
                  <option value="anthropic">Anthropic</option>
                  <option value="openai">OpenAI / Codex</option>
                  <option value="openrouter">OpenRouter</option>
                  <option value="ollama-host">Local Ollama Host</option>
                  <option value="vllm-host">Local vLLM Host</option>
                </select>
                {modProvider === "ollama-host" || modProvider === "vllm-host" ? (
                  <select aria-label="Local model host" value={resolveHostId(modHostId)} onChange={(e) => setModHostId(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }}>
                    {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                  </select>
                ) : (
                  <input type="password" placeholder="API Key (stored encrypted)" value={modKey} onChange={(e) => setModKey(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                )}
                <input placeholder="Models (comma-separated or blank for *)" value={modModels} onChange={(e) => setModModels(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <button type="submit" disabled={busy} style={{ padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                  Add to Model Pool
                </button>
              </form>
              {models.length === 0 ? (
                <p style={{ margin: 0, opacity: 0.72 }}>No pooled model accounts configured yet.</p>
              ) : (
                models.map((m) => (
                  <div key={m.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.12))", flexWrap: "wrap" }}>
                    <div>
                      <strong>{m.label}</strong> · <code>{m.provider}</code> · priority {m.priority} · {m.inCooldown ? "COOLDOWN" : "READY"} · {m.totalRequests} reqs
                      {m.keyPreview ? <> · <code>{m.keyPreview}</code></> : null}
                      {m.lastError ? <div style={{ color: "#b91c1c", fontSize: 11, marginTop: 2 }}>Last error: {m.lastError}</div> : null}
                    </div>
                    <button type="button" disabled={busy} onClick={() => void deleteResource("models", `/api/infrastructure/fleet/models/${m.id}`, m.label)} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", background: "transparent" }}>
                      {confirmDeleteKey === `models:/api/infrastructure/fleet/models/${m.id}` ? "Confirm Delete" : "Delete"}
                    </button>
                  </div>
                ))
              )}
            </div>
          ) : null}

          {tab === "secrets" ? (
            <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
              <p style={{ margin: 0, opacity: 0.78 }}>
                Encrypted AES-256-GCM secrets injected server-side into ephemeral <code>0600</code> job environments — never echoed to agents or written to <code>.env</code> files.
              </p>
              <form onSubmit={saveSecret} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <input placeholder="Env (default)" value={secEnv} onChange={(e) => setSecEnv(e.target.value)} style={{ width: 96, padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <input placeholder="Project slug (optional)" value={secProject} onChange={(e) => setSecProject(e.target.value)} style={{ width: 140, padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <input placeholder="KEY_NAME" value={secKeyName} onChange={(e) => setSecKeyName(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <input type="password" placeholder="Secret value" value={secValue} onChange={(e) => setSecValue(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                <button type="submit" disabled={busy} style={{ padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                  Save Encrypted Secret
                </button>
              </form>
              {secrets.length === 0 ? (
                <p style={{ margin: 0, opacity: 0.72 }}>No fleet secrets stored yet.</p>
              ) : (
                secrets.map((s) => (
                  <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.12))", flexWrap: "wrap" }}>
                    <div>
                      <code>{s.environment}{s.projectSlug ? `/${s.projectSlug}` : ""}</code> · <strong>{s.keyName}</strong> · <code>{s.valuePreview}</code>
                    </div>
                    <button type="button" disabled={busy} onClick={() => void deleteResource("secrets", `/api/infrastructure/fleet/secrets/${s.id}`, s.keyName)} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", background: "transparent" }}>
                      {confirmDeleteKey === `secrets:/api/infrastructure/fleet/secrets/${s.id}` ? "Confirm Delete" : "Delete"}
                    </button>
                  </div>
                ))
              )}
            </div>
          ) : null}

          {tab === "services" ? (
            <div style={{ display: "grid", gap: 12, fontSize: 12 }}>
              <form onSubmit={pinService} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <input placeholder="Service / NAS name (e.g. rbench, storage-nas)" value={svcName} onChange={(e) => setSvcName(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }} />
                <select aria-label="Service kind" value={svcKind} onChange={(e) => setSvcKind(e.target.value as typeof svcKind)} style={{ padding: "5px 8px", fontSize: 12 }}>
                  <option value="service">Network Service</option>
                  <option value="runner">Runner (e.g. rbench)</option>
                  <option value="dashboard">Homelab Dashboard</option>
                  <option value="model-server">Local Model Server</option>
                  <option value="database">Database</option>
                  <option value="nas-share">NAS Storage Share</option>
                </select>
                <select aria-label="Service host" value={resolveHostId(svcHostId)} onChange={(e) => setSvcHostId(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }}>
                  {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
                {svcKind === "nas-share" ? (
                  <>
                    <input placeholder="smb://storage-nas/models" value={svcShareUri} onChange={(e) => setSvcShareUri(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                    <input placeholder="/Volumes/models" value={svcMountPoint} onChange={(e) => setSvcMountPoint(e.target.value)} style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                  </>
                ) : (
                  <input type="number" aria-label="Service port" value={svcPort} onChange={(e) => setSvcPort(e.target.value)} style={{ width: 84, padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                )}
                <button type="submit" disabled={busy || hosts.length === 0} style={{ padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                  Pin to Network Board
                </button>
              </form>
              {services.length === 0 ? (
                <p style={{ margin: 0, opacity: 0.72 }}>No pinned network services or NAS shares yet.</p>
              ) : (
                services.map((svc) => (
                  <div key={svc.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.12))", flexWrap: "wrap" }}>
                    <div>
                      <strong>{svc.name}</strong> ({svc.kind}) · {svc.hostName ?? svc.hostId}
                      {svc.port ? <> · <code>:{svc.port}</code></> : null}
                      {svc.shareUri ? <> · <code>{svc.shareUri}</code></> : null}
                      {" · "}<strong>{svc.status}</strong>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" disabled={busy} onClick={() => void checkServiceHealth(svc.id, svc.name)} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                        Check Health
                      </button>
                      <button type="button" disabled={busy} onClick={() => void deleteResource("services", `/api/infrastructure/fleet/services/${svc.id}`, svc.name)} style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", background: "transparent" }}>
                        {confirmDeleteKey === `services:/api/infrastructure/fleet/services/${svc.id}` ? "Confirm Delete" : "Delete"}
                      </button>
                    </div>
                  </div>
                ))
              )}

              <div style={{ borderTop: "1px solid var(--etched-border, rgba(0,0,0,0.12))", paddingTop: 10, display: "grid", gap: 6 }}>
                <strong>Smart Fleet Overflow Dispatch</strong>
                <form onSubmit={runOverflowDispatch} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <input placeholder="Command (routes to best online host or spills to Hivra Cloud)" value={dispatchCmd} onChange={(e) => setDispatchCmd(e.target.value)} style={{ flex: 1, minWidth: 220, padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                  <select aria-label="Preferred machine role" value={dispatchRole} onChange={(e) => setDispatchRole(e.target.value)} style={{ padding: "5px 8px", fontSize: 12 }}>
                    <option value="">Any role</option>
                    <option value="main-hub">main-hub</option>
                    <option value="cloud-overflow">cloud-overflow</option>
                    <option value="sync-peer">sync-peer</option>
                    <option value="nas-storage">nas-storage</option>
                  </select>
                  <input placeholder="Secrets env (optional)" value={dispatchSecretsEnv} onChange={(e) => setDispatchSecretsEnv(e.target.value)} style={{ width: 130, padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }} />
                  <button type="submit" disabled={busy || !dispatchCmd.trim()} style={{ padding: "5px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}>
                    Dispatch Workload
                  </button>
                </form>
                {dispatchOutput ? (
                  <pre style={{ margin: 0, padding: 8, fontSize: 11, overflow: "auto", border: "1px solid var(--etched-border, rgba(0,0,0,0.12))" }}>
                    {dispatchOutput}
                  </pre>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
