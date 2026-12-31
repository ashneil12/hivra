"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { pollWhenVisible } from "@/lib/poll-when-visible";
import dynamic from "next/dynamic";
const FleetOsPanel = dynamic(() => import("./FleetOsPanel").then((m) => m.FleetOsPanel), { ssr: false });

interface LanHostCapabilities {
  cpuCores?: number;
  memoryGb?: number;
  dockerAvailable?: boolean;
  wslAvailable?: boolean;
  lidClosedAwake?: boolean;
  sunshineAvailable?: boolean;
  sunshinePort?: number;
  screenCaptureAvailable?: boolean;
  installedTools?: string[];
  gpu?: { vendor: string; name: string; vramGb?: number | null };
  localLlmRuntimes?: Array<{ name: string; port: number; models: string[] }>;
  tailnet?: { active: boolean; ipv4?: string | null; dnsName?: string | null; tailnetName?: string | null };
  nasMounts?: Array<{ filesystem: string; mountPoint: string; sizeGb: number; availGb: number }>;
}

interface LanHostSettings {
  lidClosedAwake: boolean;
  allowRemoteCommands: boolean;
  allowScreenStream: boolean;
  allowAgents: boolean;
  lanDiscoverable: boolean;
  agentIsolationMode?: "host" | "docker-subnet";
  agentSubnetCidr?: string;
  agentEgressPolicy?: "internet-no-lan" | "offline" | "lan-allowed";
  workspaceRoot?: string;
  maxAgentCpu?: number;
  maxAgentMemoryGb?: number;
  machineRole?: "general" | "main-hub" | "cloud-overflow" | "sync-peer" | "jump-point" | "nas-storage";
  roleTags?: string[];
  nasMountPoint?: string;
}

interface PairedLanHost {
  id: string;
  nodeId: string;
  name: string;
  hostname: string;
  platform: "windows" | "darwin" | "linux";
  arch: string;
  lanAddresses: string[];
  daemonPort: number;
  status: "online" | "offline" | "revoked";
  lastSeenAt: string;
  capabilities: LanHostCapabilities;
  settings?: LanHostSettings;
}

interface DiscoveredHost {
  nodeId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  address: string;
  daemonPort: number;
  pairingHint: string;
  capabilities: LanHostCapabilities;
}

interface ConnectedCliKey {
  id: string;
  label: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

interface HostJobSummary {
  id: string;
  command: string;
  status: string;
  pid: number | null;
  exitCode: number | null;
  durationMs: number;
}

interface HostCommandRecord {
  id: string;
  kind:
    | "shell"
    | "screenshot"
    | "input"
    | "desktop_stream_info"
    | "power"
    | "file_read"
    | "file_write"
    | "job_start"
    | "job_status"
    | "job_logs"
    | "job_kill"
    | "service_list";
  command: string;
  status: "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  resultJson: Record<string, unknown> | null;
  createdAt: string;
  completedAt: string | null;
}

const DEFAULT_SETTINGS: LanHostSettings = {
  lidClosedAwake: true,
  allowRemoteCommands: true,
  allowScreenStream: true,
  allowAgents: true,
  lanDiscoverable: true,
  agentIsolationMode: "host",
  agentSubnetCidr: "10.240.42.0/24",
  agentEgressPolicy: "internet-no-lan",
  workspaceRoot: "",
  maxAgentCpu: 2,
  maxAgentMemoryGb: 4,
};

const AGENT_PROMPT =
  "Use Hivra MCP to list my paired home hosts and run my project setup on my spare laptop.";

function formatShellCommandDisplay(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(trimmed) as {
      __hivraShellEnvelope?: number;
      command?: string;
      envRedactedKeys?: string[];
    };
    if (parsed && parsed.__hivraShellEnvelope === 1 && typeof parsed.command === "string") {
      const keys = Array.isArray(parsed.envRedactedKeys) && parsed.envRedactedKeys.length > 0
        ? ` [secrets: ${parsed.envRedactedKeys.join(", ")}]`
        : "";
      return `${parsed.command}${keys}`;
    }
  } catch {
    // Plain shell command starting with '{'.
  }
  return raw;
}

function formatPlatform(platform: string): string {
  if (platform === "windows") return "Windows";
  if (platform === "darwin") return "macOS";
  return "Linux";
}

function buildDeepLinkUrl(params: {
  hubUrl: string;
  claimToken: string;
  settings: LanHostSettings;
  name?: string;
}): string {
  const query = new URLSearchParams({
    hub: params.hubUrl,
    claim: params.claimToken,
    lid_closed: params.settings.lidClosedAwake ? "1" : "0",
    commands: params.settings.allowRemoteCommands ? "1" : "0",
    screen: params.settings.allowScreenStream ? "1" : "0",
    agents: params.settings.allowAgents ? "1" : "0",
    lan: params.settings.lanDiscoverable ? "1" : "0",
  });
  if (params.name?.trim()) {
    query.set("name", params.name.trim());
  }
  return `hivra://host/enable?${query.toString()}`;
}

export function LanHostsSection() {
  const [hosts, setHosts] = useState<PairedLanHost[]>([]);
  const [localDiscoverySupported, setLocalDiscoverySupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredHost[]>([]);
  const [pairTarget, setPairTarget] = useState<DiscoveredHost | null>(null);
  const [manualAddress, setManualAddress] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [pairing, setPairing] = useState(false);
  const [showManualPair, setShowManualPair] = useState(false);

  // 1-button Host Mode + Customize state
  const [showCustomize, setShowCustomize] = useState(false);
  const [showAdvancedCli, setShowAdvancedCli] = useState(false);
  const [setupSettings, setSetupSettings] = useState<LanHostSettings>(DEFAULT_SETTINGS);
  const [customHostName, setCustomHostName] = useState("");
  const [enablingThisHost, setEnablingThisHost] = useState(false);
  const [generatingJoin, setGeneratingJoin] = useState(false);
  const [joinInfo, setJoinInfo] = useState<{
    joinCommand: string;
    deepLink: string;
    expiresAt: string;
  } | null>(null);
  const [copiedJoin, setCopiedJoin] = useState(false);
  const [connectingAgents, setConnectingAgents] = useState(false);
  const [agentsConnectInfo, setAgentsConnectInfo] = useState<{
    cliCommand: string;
    mcpJson: string;
    deepLinkUrl: string;
    expiresAt: string;
  } | null>(null);
  const [copiedAgentsCmd, setCopiedAgentsCmd] = useState(false);
  const [copiedMcpJson, setCopiedMcpJson] = useState(false);

  // Active Remote Control workspace state
  const [activeHostId, setActiveHostId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"terminal" | "jobs" | "screen" | "settings">("terminal");
  const [jobInput, setJobInput] = useState("");
  const [showCliKeys, setShowCliKeys] = useState(false);
  const [cliKeys, setCliKeys] = useState<ConnectedCliKey[]>([]);
  const [loadingCliKeys, setLoadingCliKeys] = useState(false);
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null);
  const [commands, setCommands] = useState<HostCommandRecord[]>([]);
  const [shellInput, setShellInput] = useState("");
  const [sendingCommand, setSendingCommand] = useState(false);
  const [liveScreenAuto, setLiveScreenAuto] = useState(false);
  const [remoteTypeInput, setRemoteTypeInput] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [removingHostId, setRemovingHostId] = useState<string | null>(null);
  const [confirmRemoveHostId, setConfirmRemoveHostId] = useState<string | null>(null);
  const [subnetDrafts, setSubnetDrafts] = useState<Record<string, string>>({});
  const [workspaceDrafts, setWorkspaceDrafts] = useState<Record<string, string>>({});

  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const screenImgRef = useRef<HTMLImageElement | null>(null);

  const activeHost = hosts.find((h) => h.id === activeHostId) ?? null;

  const loadHosts = useCallback(async () => {
    try {
      const response = await fetch("/api/infrastructure/lan-hosts", { cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(body?.error || "Could not load paired home hosts.");
        return;
      }
      const data = body?.data ?? body;
      if (Array.isArray(data?.hosts)) setHosts(data.hosts);
      setLocalDiscoverySupported(Boolean(data?.localDiscoverySupported));
    } catch {
      // Leave previous state on transient network error.
    } finally {
      setLoading(false);
    }
  }, []);

  const activeHostIdRef = useRef(activeHostId); activeHostIdRef.current = activeHostId; const mutBusyRef = useRef<Set<string>>(new Set());
  const cmdAbortRef = useRef<AbortController | null>(null);
  const pendingTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const scheduleTimer = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => { pendingTimersRef.current = pendingTimersRef.current.filter((x) => x !== t); fn(); }, ms);
    pendingTimersRef.current.push(t);
  }, []);
  const clearPendingTimers = useCallback(() => { for (const t of pendingTimersRef.current) clearTimeout(t); pendingTimersRef.current = []; }, []);
  const loadCommands = useCallback(async (hostId: string) => {
    cmdAbortRef.current?.abort(); const controller = new AbortController(); cmdAbortRef.current = controller;
    try {
      const response = await fetch(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands?limit=20`, { cache: "no-store", signal: controller.signal });
      if (!response.ok || controller.signal.aborted || activeHostIdRef.current !== hostId) return;
      const body = await response.json().catch(() => null);
      if (controller.signal.aborted || activeHostIdRef.current !== hostId) return;
      const data = body?.data ?? body;
      if (Array.isArray(data?.commands)) setCommands(data.commands as HostCommandRecord[]);
    } catch { /* Transient fetch error. */ }
  }, []);

  useEffect(() => { void loadHosts(); return () => { cmdAbortRef.current?.abort(); clearPendingTimers(); }; }, [clearPendingTimers, loadHosts]);

  useEffect(() => {
    clearPendingTimers(); setCommands([]);
    if (!activeHostId) return;
    void loadCommands(activeHostId);
    const interval = setInterval(pollWhenVisible(() => Promise.all([loadCommands(activeHostId), loadHosts()])), 2500);
    return () => { clearInterval(interval); cmdAbortRef.current?.abort(); clearPendingTimers(); };
  }, [activeHostId, clearPendingTimers, loadCommands, loadHosts]);

  const queueCommand = useCallback(
    async (
      hostId: string,
      payload: {
        kind:
          | "shell"
          | "screenshot"
          | "input"
          | "desktop_stream_info"
          | "power"
          | "file_read"
          | "file_write"
          | "job_start"
          | "job_status"
          | "job_logs"
          | "job_kill"
          | "service_list";
        command?: string;
        timeoutSeconds?: number;
      },
    ) => {
      setSendingCommand(true);
      setError(null);
      try {
        const response = await fetch(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: payload.kind, command: payload.command ?? "", timeoutSeconds: payload.timeoutSeconds ?? 60 }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) { setError(body?.error || "Could not send command to host."); return false; }
        await loadCommands(hostId);
        return true;
      } catch {
        setError("Could not reach Hivra to queue the command.");
        return false;
      } finally { setSendingCommand(false); }
    },
    [loadCommands],
  );

  const hasPendingScreenshot = commands.some(
    (c) => c.kind === "screenshot" && (c.status === "queued" || c.status === "running"),
  );

  useEffect(() => {
    if (!activeHostId || !liveScreenAuto || activeTab !== "screen") return;
    if (activeHost?.status !== "online") return;
    const interval = setInterval(pollWhenVisible(() => {
      if (hasPendingScreenshot) return;
      return queueCommand(activeHostId, { kind: "screenshot", timeoutSeconds: 20 });
    }), 3000);
    return () => clearInterval(interval);
  }, [activeHostId, activeHost?.status, liveScreenAuto, activeTab, hasPendingScreenshot, queueCommand]);

  async function mintJoinInfo() {
    const response = await fetch("/api/infrastructure/lan-hosts/claim-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(customHostName.trim() ? { name: customHostName.trim() } : {}),
    });
    const body = await response.json().catch(() => ({}));
    const data = body?.data ?? body;
    if (!response.ok || typeof data?.claimToken !== "string" || typeof data?.hubUrl !== "string") {
      throw new Error(body?.error || "Could not generate a host connection token.");
    }
    const deepLink = buildDeepLinkUrl({
      hubUrl: data.hubUrl,
      claimToken: data.claimToken,
      settings: setupSettings,
      name: customHostName,
    });
    const shellQuote = (value: string) =>
      /^[A-Za-z0-9_.:/@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
    const cliFlags = [
      setupSettings.lidClosedAwake ? "--lid-closed" : "--lid-closed=false",
      setupSettings.allowRemoteCommands ? "" : "--no-commands",
      setupSettings.allowScreenStream ? "" : "--no-screen",
      customHostName.trim() ? `--name ${shellQuote(customHostName.trim())}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const joinCommand = `hivra host enable ${cliFlags} --hub ${shellQuote(data.hubUrl)} --claim-token ${shellQuote(data.claimToken)}`;
    return {
      joinCommand,
      deepLink,
      expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
    };
  }

  async function enableThisComputerOneButton() {
    setEnablingThisHost(true);
    setError(null);
    setMessage(null);
    setCopiedJoin(false);
    try {
      const info = await mintJoinInfo();
      setJoinInfo(info);
      // Hand off to the installed Hivra Desktop app (macOS, Windows, or Linux).
      if (typeof window !== "undefined") {
        const anchor = document.createElement("a");
        anchor.href = info.deepLink;
        anchor.style.display = "none";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      }
      setMessage(
        "Opening the Hivra app to turn this computer into a Hivra Host. Once it appears Online below, close the lid and put it in the corner.",
      );
      scheduleTimer(() => { void loadHosts(); }, 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enable Host Mode.");
    } finally {
      setEnablingThisHost(false);
    }
  }

  async function connectCodingAgents() {
    setConnectingAgents(true);
    setError(null);
    setMessage(null);
    setCopiedAgentsCmd(false);
    setCopiedMcpJson(false);
    try {
      const response = await fetch("/api/cli/auth/exchange-code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Coding Agents" }),
      });
      const body = await response.json().catch(() => ({}));
      const data = body?.data ?? body;
      if (!response.ok || typeof data?.code !== "string" || typeof data?.hubUrl !== "string") {
        throw new Error(body?.error || "Could not create a coding-agent connect link.");
      }
      const fallbackDeepLink = `hivra://agents/connect?hub=${encodeURIComponent(data.hubUrl)}&code=${encodeURIComponent(data.code)}`;
      const rawDeepLink = typeof data.deepLinkUrl === "string" ? data.deepLinkUrl.trim() : "";
      const deepLinkUrl = (() => { try { return rawDeepLink && new URL(rawDeepLink).protocol === "hivra:" ? rawDeepLink : fallbackDeepLink; } catch { return fallbackDeepLink; } })();
      const cliCommand = `hivra agents install --hub ${data.hubUrl} --code ${data.code}`;
      const mcpJson = JSON.stringify(
        {
          mcpServers: {
            hivra: {
              command: "hivra",
              args: ["mcp"],
            },
          },
        },
        null,
        2,
      );
      setAgentsConnectInfo({
        cliCommand,
        mcpJson,
        deepLinkUrl,
        expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
      });
      if (typeof window !== "undefined") {
        const anchor = document.createElement("a");
        anchor.href = deepLinkUrl;
        anchor.style.display = "none";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      }
      setMessage(
        "Opening the Hivra app to connect T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity. No desktop app yet? Copy the 1-line command below.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect coding agents.");
    } finally {
      setConnectingAgents(false);
    }
  }

  async function loadCliKeys() {
    setLoadingCliKeys(true);
    try {
      const response = await fetch("/api/cli/sessions", { cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(body?.error || "Could not load connected coding-agent keys.");
        return;
      }
      const data = body?.data ?? body;
      if (Array.isArray(data?.sessions)) {
        setCliKeys(data.sessions as ConnectedCliKey[]);
      }
    } catch {
      setError("Could not reach Hivra to load connected keys.");
    } finally {
      setLoadingCliKeys(false);
    }
  }

  async function revokeCliKey(keyId: string) {
    const lock = `revoke:${keyId}`; if (mutBusyRef.current.has(lock)) return; mutBusyRef.current.add(lock);
    setRevokingKeyId(keyId); setError(null);
    try {
      const response = await fetch(`/api/cli/sessions/${encodeURIComponent(keyId)}`, { method: "DELETE" });
      if (!response.ok) { const body = await response.json().catch(() => ({})); setError(body?.error || "Could not revoke coding-agent key."); return; }
      setCliKeys((prev) => prev.filter((k) => k.id !== keyId)); setMessage("Revoked coding-agent key immediately.");
    } catch { setError("Could not reach Hivra to revoke that key."); }
    finally { mutBusyRef.current.delete(lock); setRevokingKeyId(null); }
  }

  async function submitBackgroundJob(event: React.FormEvent) {
    event.preventDefault();
    if (!activeHostId || !jobInput.trim() || mutBusyRef.current.has("job")) return;
    mutBusyRef.current.add("job"); const cmd = jobInput.trim();
    try {
      const ok = await queueCommand(activeHostId, { kind: "job_start", command: JSON.stringify({ command: cmd }), timeoutSeconds: 30 });
      if (!ok) return;
      setJobInput("");
      const targetHostId = activeHostId; scheduleTimer(() => { if (activeHostIdRef.current === targetHostId) void queueCommand(targetHostId, { kind: "job_status", command: "{}", timeoutSeconds: 15 }); }, 600);
    } finally { mutBusyRef.current.delete("job"); }
  }

  async function generateJoinCommand() {
    setGeneratingJoin(true);
    setError(null);
    setMessage(null);
    setCopiedJoin(false);
    try {
      const info = await mintJoinInfo();
      setJoinInfo(info);
      setShowAdvancedCli(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate a join command.");
    } finally {
      setGeneratingJoin(false);
    }
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedJoin(true);
    } catch {
      setCopiedJoin(false);
    }
  }

  async function scanNetwork() {
    if (mutBusyRef.current.has("scan")) return; mutBusyRef.current.add("scan"); setScanning(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/infrastructure/lan-hosts/discover", {
        method: "POST",
      });
      const body = await response.json().catch(() => ({}));
      const data = body?.data ?? body;
      if (!response.ok) {
        setError(body?.error || "Could not scan local network.");
        return;
      }
      const list = Array.isArray(data?.hosts) ? (data.hosts as DiscoveredHost[]) : [];
      setDiscovered(list);
      if (data?.supported === false) {
        setMessage("Use the Hivra Desktop app on your Mac/PC for automatic Wi-Fi discovery.");
      } else if (list.length === 0) {
        setMessage("No nearby Hivra Host laptops found yet. Open the Hivra app on your spare laptop and turn on Host Mode.");
      }
    } catch {
      setError("Network scan failed.");
    } finally { mutBusyRef.current.delete("scan"); setScanning(false); }
  }

  async function submitPair(event: React.FormEvent) {
    event.preventDefault();
    const address = pairTarget ? pairTarget.address : manualAddress.trim();
    const port = pairTarget ? pairTarget.daemonPort : 41235;
    if (!address || !pairingCode.trim() || mutBusyRef.current.has("pair")) return;
    mutBusyRef.current.add("pair"); setPairing(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/infrastructure/lan-hosts/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address,
          port,
          pairingCode: pairingCode.trim().toUpperCase(),
          ...(pairTarget?.name ? { name: pairTarget.name } : {}),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(body?.error || "Pairing failed.");
        return;
      }
      setPairTarget(null);
      setPairingCode("");
      setShowManualPair(false);
      setMessage("Computer connected and online.");
      await loadHosts();
    } catch {
      setError("Could not reach the computer to complete pairing.");
    } finally { mutBusyRef.current.delete("pair"); setPairing(false); }
  }

  async function removeHost(id: string) {
    if (confirmRemoveHostId !== id) {
      setConfirmRemoveHostId(id);
      return;
    }
    const lock = `remove:${id}`; if (mutBusyRef.current.has(lock)) return; mutBusyRef.current.add(lock);
    setConfirmRemoveHostId(null); setRemovingHostId(id); setError(null);
    try {
      const response = await fetch(`/api/infrastructure/lan-hosts/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) { setError("Could not disconnect computer."); return; }
      if (activeHostId === id) { setActiveHostId(null); setLiveScreenAuto(false); }
      setHosts((prev) => prev.filter((item) => item.id !== id));
    } catch { setError("Could not disconnect computer."); }
    finally { mutBusyRef.current.delete(lock); setRemovingHostId(null); }
  }

  async function saveHostSettings(hostId: string, patch: Partial<LanHostSettings>) {
    const lock = `settings:${hostId}`; if (mutBusyRef.current.has(lock)) return; mutBusyRef.current.add(lock);
    setSavingSettings(true); setError(null);
    try {
      const response = await fetch(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
      });
      const body = await response.json().catch(() => ({}));
      const data = body?.data ?? body;
      if (!response.ok || !data?.host) { setError(body?.error || "Could not update host settings."); return; }
      setHosts((prev) => prev.map((item) => (item.id === hostId ? data.host : item)));
      setMessage("Host settings saved and synced.");
    } catch { setError("Could not save host settings."); }
    finally { mutBusyRef.current.delete(lock); setSavingSettings(false); }
  }

  async function submitShellCommand(event: React.FormEvent) {
    event.preventDefault();
    if (!activeHostId || !shellInput.trim()) return;
    const cmd = shellInput.trim();
    setShellInput("");
    await queueCommand(activeHostId, { kind: "shell", command: cmd });
  }

  async function handleScreenClick(event: React.MouseEvent<HTMLImageElement>) {
    if (!activeHostId || !screenImgRef.current) return;
    const rect = screenImgRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const normX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    await queueCommand(activeHostId, {
      kind: "input",
      command: JSON.stringify({ action: "click", x: Number(normX.toFixed(4)), y: Number(normY.toFixed(4)) }),
      timeoutSeconds: 15,
    });
    const targetHostId = activeHostId; scheduleTimer(() => { if (activeHostIdRef.current === targetHostId) void queueCommand(targetHostId, { kind: "screenshot", timeoutSeconds: 20 }); }, 600);
  }

  async function submitRemoteType(event: React.FormEvent) {
    event.preventDefault();
    if (!activeHostId || !remoteTypeInput) return;
    const text = remoteTypeInput;
    setRemoteTypeInput("");
    await queueCommand(activeHostId, {
      kind: "input",
      command: JSON.stringify({ action: "type", text, pressEnter: true }),
      timeoutSeconds: 15,
    });
    const targetHostId = activeHostId; scheduleTimer(() => { if (activeHostIdRef.current === targetHostId) void queueCommand(targetHostId, { kind: "screenshot", timeoutSeconds: 20 }); }, 600);
  }

  const latestScreenshotCmd = commands.find(
    (c) => c.kind === "screenshot" && c.status === "completed" && typeof c.resultJson?.imageDataUrl === "string",
  );
  const latestScreenshotUrl =
    typeof latestScreenshotCmd?.resultJson?.imageDataUrl === "string"
      ? latestScreenshotCmd.resultJson.imageDataUrl
      : null;

  return (
    <section
      aria-label="Home and spare-laptop hosts"
      style={{
        marginTop: 28,
        padding: 20,
        border: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
        background: "var(--bg-surface, transparent)",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <p className="mono" style={{ fontSize: 10, letterSpacing: "0.14em", textTransform: "uppercase", opacity: 0.7, margin: 0 }}>
            Your Computers &amp; Spare Laptops
          </p>
          <h2 style={{ fontSize: 18, fontWeight: 600, margin: "4px 0 4px" }}>
            Home &amp; Spare-Laptop Hosts
          </h2>
          <p style={{ fontSize: 13, opacity: 0.78, margin: 0 }}>
            Press one button on any Windows, Mac, or Linux laptop, close the lid, and control it like a secondary desktop or agent server from anywhere.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={enableThisComputerOneButton}
            disabled={enablingThisHost}
            style={{
              padding: "9px 16px",
              fontSize: 12,
              fontWeight: 700,
              cursor: enablingThisHost ? "wait" : "pointer",
              border: "1px solid currentColor",
              background: "currentColor",
              color: "var(--bg-page, #ffffff)",
            }}
          >
            <span style={{ filter: "invert(1)" }}>
              {enablingThisHost ? "Connecting…" : "Turn this computer into a Hivra Host"}
            </span>
          </button>
          <button
            type="button"
            onClick={connectCodingAgents}
            disabled={connectingAgents}
            style={{
              padding: "8px 14px",
              fontSize: 12,
              fontWeight: 600,
              cursor: connectingAgents ? "wait" : "pointer",
              border: "1px solid currentColor",
              background: "transparent",
            }}
          >
            {connectingAgents ? "Preparing…" : "Connect Coding Agents"}
          </button>
          <button
            type="button"
            onClick={() => {
              const next = !showCliKeys;
              setShowCliKeys(next);
              if (next) void loadCliKeys();
            }}
            style={{
              padding: "8px 14px",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
              border: "1px solid currentColor",
              background: "transparent",
            }}
          >
            {showCliKeys ? "Hide Connected Keys" : "Connected Keys"}
          </button>
          <button
            type="button"
            onClick={() => setShowCustomize((prev) => !prev)}
            style={{
              padding: "8px 14px",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
              border: "1px solid currentColor",
              background: "transparent",
            }}
          >
            {showCustomize ? "Hide Customize" : "Customize"}
          </button>
          {localDiscoverySupported ? (
            <button
              type="button"
              onClick={scanNetwork}
              disabled={scanning}
              style={{
                padding: "8px 14px",
                fontSize: 12,
                fontWeight: 600,
                cursor: scanning ? "wait" : "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              {scanning ? "Scanning LAN…" : "Scan local network"}
            </button>
          ) : null}
        </div>
      </div>

      {agentsConnectInfo ? (
        <div
          style={{
            marginTop: 14,
            padding: 14,
            border: "1px solid var(--etched-border, rgba(0,0,0,0.16))",
            background: "rgba(127,127,127,0.05)",
            display: "grid",
            gap: 10,
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>Connect T3 Code, Claude Code, Codex, Cursor, Windsurf &amp; Antigravity</strong>
            <button
              type="button"
              onClick={() => setAgentsConnectInfo(null)}
              style={{
                padding: "3px 8px",
                fontSize: 11,
                cursor: "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              Dismiss
            </button>
          </div>
          <p style={{ margin: 0, opacity: 0.8 }}>
            With the <a href="https://github.com/hivra-cloud/hivra/tree/main/services/hivra-cli#install-from-source">Hivra CLI installed</a>, run this command within five minutes to sign in and connect your coding agents.
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <code
              style={{
                flex: 1,
                minWidth: 220,
                padding: "8px 10px",
                background: "rgba(0,0,0,0.08)",
                fontSize: 11,
                overflowX: "auto",
                whiteSpace: "nowrap",
              }}
            >
              {agentsConnectInfo.cliCommand}
            </code>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard?.writeText(agentsConnectInfo.cliCommand);
                setCopiedAgentsCmd(true);
              }}
              style={{
                padding: "6px 12px",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              {copiedAgentsCmd ? "Copied command" : "Copy command"}
            </button>
          </div>
          <details>
            <summary style={{ cursor: "pointer", fontSize: 11, opacity: 0.8 }}>
              Manual MCP JSON snippet (T3 Code / Cursor / Claude Code)
            </summary>
            <div style={{ marginTop: 8, display: "grid", gap: 6 }}>
              <pre
                style={{
                  margin: 0,
                  padding: 10,
                  background: "rgba(0,0,0,0.08)",
                  fontSize: 11,
                  overflowX: "auto",
                }}
              >
                {agentsConnectInfo.mcpJson}
              </pre>
              <div>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard?.writeText(agentsConnectInfo.mcpJson);
                    setCopiedMcpJson(true);
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: "pointer",
                    border: "1px solid currentColor",
                    background: "transparent",
                  }}
                >
                  {copiedMcpJson ? "Copied MCP JSON" : "Copy MCP JSON"}
                </button>
              </div>
            </div>
          </details>
        </div>
      ) : null}

      {showCliKeys ? (
        <div
          style={{
            marginTop: 14,
            padding: 14,
            border: "1px solid var(--etched-border, rgba(0,0,0,0.16))",
            background: "rgba(127,127,127,0.05)",
            display: "grid",
            gap: 8,
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong>Connected Coding Agents &amp; CLI Keys ({cliKeys.length})</strong>
            <button
              type="button"
              onClick={() => void loadCliKeys()}
              disabled={loadingCliKeys}
              style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
            >
              {loadingCliKeys ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {cliKeys.length === 0 ? (
            <p style={{ margin: 0, opacity: 0.72 }}>
              No active CLI or coding-agent keys yet. Press Connect Coding Agents to link T3 Code, Claude Code, Codex, or Cursor.
            </p>
          ) : (
            <div style={{ display: "grid", gap: 6 }}>
              {cliKeys.map((k) => (
                <div
                  key={k.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 10px",
                    border: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
                    flexWrap: "wrap",
                  }}
                >
                  <div>
                    <strong>{k.label}</strong>
                    <div style={{ fontSize: 11, opacity: 0.72 }}>
                      Scopes: {k.scopes.join(", ")} · Last used: {k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "never"}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void revokeCliKey(k.id)}
                    disabled={revokingKeyId === k.id}
                    style={{
                      padding: "4px 10px",
                      fontSize: 11,
                      cursor: "pointer",
                      border: "1px solid rgba(185,28,28,0.45)",
                      color: "#b91c1c",
                      background: "transparent",
                    }}
                  >
                    {revokingKeyId === k.id ? "Revoking…" : "Revoke"}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {showCustomize ? (
        <div
          style={{
            marginTop: 14,
            padding: 14,
            border: "1px solid var(--etched-border, rgba(0,0,0,0.16))",
            background: "rgba(127,127,127,0.05)",
            display: "grid",
            gap: 10,
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>Host Customization (1:1 parity with CLI)</strong>
            <input
              type="text"
              placeholder="Optional computer name (e.g. Spare Windows)"
              value={customHostName}
              onChange={(e) => setCustomHostName(e.target.value)}
              style={{ padding: "5px 8px", fontSize: 12, minWidth: 240 }}
            />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={setupSettings.lidClosedAwake}
                onChange={(e) => setSetupSettings((s) => ({ ...s, lidClosedAwake: e.target.checked }))}
              />
              Keep awake with lid closed on AC power
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={setupSettings.allowRemoteCommands}
                onChange={(e) => setSetupSettings((s) => ({ ...s, allowRemoteCommands: e.target.checked }))}
              />
              Allow full remote terminal &amp; commands
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={setupSettings.allowScreenStream}
                onChange={(e) => setSetupSettings((s) => ({ ...s, allowScreenStream: e.target.checked }))}
              />
              Allow secondary desktop screen view &amp; control
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={setupSettings.allowAgents}
                onChange={(e) => setSetupSettings((s) => ({ ...s, allowAgents: e.target.checked }))}
              />
              Let my Hivra &amp; coding agents run tasks here
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={setupSettings.lanDiscoverable}
                onChange={(e) => setSetupSettings((s) => ({ ...s, lanDiscoverable: e.target.checked }))}
              />
              Auto-discover on local Wi-Fi
            </label>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingTop: 4 }}>
            <button
              type="button"
              onClick={generateJoinCommand}
              disabled={generatingJoin}
              style={{
                padding: "6px 12px",
                fontSize: 11,
                fontWeight: 600,
                cursor: generatingJoin ? "wait" : "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              {generatingJoin ? "Generating…" : "Generate 5-min join command"}
            </button>
            <button
              type="button"
              onClick={() => setShowManualPair((prev) => !prev)}
              style={{
                padding: "6px 12px",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              {showManualPair ? "Close manual IP pair" : "Pair by IP & code"}
            </button>
            <button
              type="button"
              onClick={() => setShowAdvancedCli((prev) => !prev)}
              style={{
                padding: "6px 12px",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              {showAdvancedCli ? "Hide CLI & Agents" : "CLI & Coding Agents"}
            </button>
          </div>

          {showAdvancedCli ? (
            <div style={{ padding: 10, background: "rgba(0,0,0,0.06)", display: "grid", gap: 6 }}>
              <div>
                <strong>1-sentence coding agent prompt (Claude Code / Codex / Cursor / Antigravity):</strong>
                <div style={{ marginTop: 4 }}>
                  <code>{AGENT_PROMPT}</code>
                </div>
              </div>
              {joinInfo ? (
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong>Terminal join command (single-use, expires in 5 min, outbound HTTPS):</strong>
                    <button
                      type="button"
                      onClick={() => copyText(joinInfo.joinCommand)}
                      style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
                    >
                      {copiedJoin ? "Copied" : "Copy command"}
                    </button>
                  </div>
                  <pre style={{ margin: "6px 0 0", padding: "8px 10px", overflowX: "auto", fontSize: 11, background: "rgba(0,0,0,0.08)" }}>
                    <code>{joinInfo.joinCommand}</code>
                  </pre>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {joinInfo && !showCustomize ? (
        <div style={{ marginTop: 12, padding: "10px 12px", fontSize: 12, border: "1px solid currentColor", background: "rgba(127,127,127,0.06)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span>
              <strong>Hivra Desktop app didn&apos;t open?</strong>{" "}
              <a href={joinInfo.deepLink} style={{ textDecoration: "underline" }}>
                Open Hivra app again
              </a>{" "}
              or copy the terminal command.
            </span>
            <button
              type="button"
              onClick={() => copyText(joinInfo.joinCommand)}
              style={{ padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
            >
              {copiedJoin ? "Copied CLI command" : "Copy CLI command"}
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" style={{ color: "#b91c1c", fontSize: 13, marginTop: 10 }}>
          {error}
        </p>
      ) : null}
      {message ? (
        <p style={{ fontSize: 13, marginTop: 10, opacity: 0.85 }}>{message}</p>
      ) : null}

      {discovered.length > 0 ? (
        <div style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
            Discovered on your local network ({discovered.length})
          </h3>
          <div style={{ display: "grid", gap: 8 }}>
            {discovered.map((item) => (
              <div
                key={item.nodeId}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "10px 12px",
                  border: "1px solid var(--etched-border, rgba(0,0,0,0.14))",
                  gap: 12,
                  flexWrap: "wrap",
                }}
              >
                <div>
                  <strong style={{ fontSize: 13 }}>{item.name}</strong>{" "}
                  <span style={{ fontSize: 12, opacity: 0.75 }}>
                    ({formatPlatform(item.platform)}/{item.arch} · {item.address}:{item.daemonPort})
                  </span>
                  <div style={{ fontSize: 11, opacity: 0.72, marginTop: 2 }}>
                    {item.capabilities.cpuCores ? `${item.capabilities.cpuCores} CPU` : ""}
                    {item.capabilities.memoryGb ? ` · ${item.capabilities.memoryGb} GB RAM` : ""}
                    {item.capabilities.dockerAvailable ? " · Docker ready" : ""}
                    {item.capabilities.lidClosedAwake ? " · Lid-closed awake" : ""}
                    {` · Code hint: ${item.pairingHint}`}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPairTarget(item);
                    setShowManualPair(false);
                    setPairingCode("");
                  }}
                  style={{
                    padding: "6px 12px",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    border: "1px solid currentColor",
                    background: "transparent",
                  }}
                >
                  Connect
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {pairTarget || showManualPair ? (
        <form
          onSubmit={submitPair}
          style={{
            marginTop: 14,
            padding: 14,
            border: "1px solid var(--etched-border, rgba(0,0,0,0.18))",
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
            alignItems: "flex-end",
          }}
        >
          {pairTarget ? (
            <div style={{ fontSize: 12 }}>
              <strong>Connecting {pairTarget.name}</strong> ({pairTarget.address})
            </div>
          ) : (
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              LAN IP address
              <input
                type="text"
                placeholder="192.168.1.42"
                value={manualAddress}
                onChange={(e) => setManualAddress(e.target.value)}
                required
                style={{ padding: "6px 8px", fontSize: 12, minWidth: 160 }}
              />
            </label>
          )}
          <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
            One-time pairing code
            <input
              type="text"
              placeholder="ABCD-1234"
              value={pairingCode}
              onChange={(e) => setPairingCode(e.target.value)}
              required
              style={{ padding: "6px 8px", fontSize: 12, minWidth: 140, textTransform: "uppercase" }}
            />
          </label>
          <button
            type="submit"
            disabled={pairing}
            style={{
              padding: "7px 14px",
              fontSize: 12,
              fontWeight: 600,
              cursor: pairing ? "wait" : "pointer",
              border: "1px solid currentColor",
              background: "transparent",
            }}
          >
            {pairing ? "Connecting…" : "Confirm"}
          </button>
        </form>
      ) : null}

      <div style={{ marginTop: 16 }}>
        {loading ? (
          <p style={{ fontSize: 13, opacity: 0.7 }}>Checking connected computers…</p>
        ) : hosts.length === 0 ? (
          <p style={{ fontSize: 13, opacity: 0.72 }}>
            No home computers connected yet. Open Hivra on your spare laptop and press <strong>Turn this computer into a Hivra Host</strong> — it will show up here automatically.
          </p>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {hosts.map((host) => {
              const isOpen = activeHostId === host.id;
              return (
                <div
                  key={host.id}
                  style={{
                    border: "1px solid var(--etched-border, rgba(0,0,0,0.14))",
                    padding: "12px 14px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 12,
                      flexWrap: "wrap",
                    }}
                  >
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>{host.name}</strong>
                        <span
                          style={{
                            fontSize: 11,
                            padding: "2px 7px",
                            borderRadius: 999,
                            background: host.status === "online" ? "rgba(22,163,74,0.14)" : "rgba(107,114,128,0.16)",
                            color: host.status === "online" ? "#15803d" : "inherit",
                            fontWeight: 600,
                          }}
                        >
                          {host.status === "online" ? "Online" : "Offline"}
                        </span>
                        {(host.settings ?? DEFAULT_SETTINGS).machineRole && (host.settings ?? DEFAULT_SETTINGS).machineRole !== "general" ? (
                          <span style={{ fontSize: 10, padding: "2px 6px", border: "1px solid currentColor", opacity: 0.85, fontFamily: "monospace" }}>
                            {(host.settings ?? DEFAULT_SETTINGS).machineRole}
                          </span>
                        ) : null}
                        {(host.settings ?? DEFAULT_SETTINGS).agentIsolationMode === "docker-subnet" ? (
                          <span style={{ fontSize: 10, padding: "2px 6px", border: "1px solid rgba(22,163,74,0.45)", color: "#15803d", fontFamily: "monospace" }}>
                            Docker Subnet
                          </span>
                        ) : null}
                        {!(host.settings ?? DEFAULT_SETTINGS).allowAgents ? (
                          <span style={{ fontSize: 10, padding: "2px 6px", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", fontWeight: 600 }}>
                            Agents Paused
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 12, opacity: 0.75, marginTop: 3 }}>
                        {formatPlatform(host.platform)}/{host.arch}
                        {host.capabilities.cpuCores ? ` · ${host.capabilities.cpuCores} CPU` : ""}
                        {host.capabilities.memoryGb ? ` · ${host.capabilities.memoryGb} GB RAM` : ""}
                        {host.capabilities.dockerAvailable ? " · Docker" : ""}
                        {host.capabilities.lidClosedAwake ? " · Lid-closed awake" : ""}
                        {host.capabilities.gpu ? ` · ${host.capabilities.gpu.name}${host.capabilities.gpu.vramGb ? ` (${host.capabilities.gpu.vramGb} GB)` : ""}` : ""}
                        {host.capabilities.localLlmRuntimes && host.capabilities.localLlmRuntimes.length > 0
                          ? ` · Local AI: ${host.capabilities.localLlmRuntimes.map((r) => `${r.name}${r.models.length ? ` (${r.models.length} models)` : ""}`).join(", ")}`
                          : ""}
                        {host.capabilities.tailnet?.active
                          ? ` · Tailnet: ${host.capabilities.tailnet.dnsName || host.capabilities.tailnet.ipv4 || "active"}`
                          : ""}
                        {host.capabilities.nasMounts && host.capabilities.nasMounts.length > 0
                          ? ` · NAS: ${host.capabilities.nasMounts.map((m) => `${m.mountPoint} (${m.availGb} GB free)`).join(", ")}`
                          : ""}
                        {host.capabilities.installedTools && host.capabilities.installedTools.length > 0
                          ? ` · Tools: ${host.capabilities.installedTools.slice(0, 6).join(", ")}`
                          : ""}
                        {host.lanAddresses[0] ? ` · ${host.lanAddresses[0]}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        disabled={savingSettings}
                        onClick={() => {
                          const currentlyAllowed = (host.settings ?? DEFAULT_SETTINGS).allowAgents;
                          void saveHostSettings(host.id, { allowAgents: !currentlyAllowed });
                        }}
                        style={{
                          padding: "6px 10px",
                          fontSize: 11,
                          fontWeight: 600,
                          cursor: "pointer",
                          border: "1px solid currentColor",
                          opacity: (host.settings ?? DEFAULT_SETTINGS).allowAgents ? 0.85 : 1,
                          background: "transparent",
                        }}
                      >
                        {(host.settings ?? DEFAULT_SETTINGS).allowAgents ? "Pause Agents" : "Resume Agents"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (isOpen) {
                            setActiveHostId(null);
                            setLiveScreenAuto(false);
                          } else {
                            setActiveHostId(host.id);
                            setActiveTab("terminal");
                            setCommands([]);
                          }
                        }}
                        style={{
                          padding: "6px 12px",
                          fontSize: 12,
                          fontWeight: 600,
                          cursor: "pointer",
                          border: "1px solid currentColor",
                          background: "transparent",
                        }}
                      >
                        {isOpen ? "Close Computer" : "Open Computer"}
                      </button>
                      <button
                        type="button"
                        disabled={removingHostId === host.id}
                        onClick={() => void removeHost(host.id)}
                        style={{
                          padding: "5px 10px",
                          fontSize: 11,
                          cursor: removingHostId === host.id ? "wait" : "pointer",
                          border: "1px solid rgba(185,28,28,0.4)",
                          color: "#b91c1c",
                          background: "transparent",
                        }}
                      >
                        {removingHostId === host.id
                          ? "Removing…"
                          : confirmRemoveHostId === host.id
                            ? "Confirm Remove"
                            : "Remove"}
                      </button>
                    </div>
                  </div>

                  {isOpen && activeHost ? (
                    <div
                      style={{
                        marginTop: 14,
                        paddingTop: 14,
                        borderTop: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
                      }}
                    >
                      <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
                        {(["terminal", "jobs", "screen", "settings"] as const).map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            onClick={() => {
                              setActiveTab(tab);
                              if (tab === "screen") {
                                void queueCommand(host.id, { kind: "screenshot", timeoutSeconds: 20 });
                              } else if (tab === "jobs") {
                                void queueCommand(host.id, { kind: "job_status", command: "{}", timeoutSeconds: 15 });
                              }
                            }}
                            style={{
                              padding: "6px 12px",
                              fontSize: 12,
                              fontWeight: activeTab === tab ? 700 : 500,
                              cursor: "pointer",
                              border: "1px solid currentColor",
                              opacity: activeTab === tab ? 1 : 0.65,
                              background: "transparent",
                            }}
                          >
                            {tab === "terminal"
                              ? "Terminal & Commands"
                              : tab === "jobs"
                                ? "Jobs & Services"
                                : tab === "screen"
                                  ? "Desktop Screen"
                                  : "Host Settings"}
                          </button>
                        ))}
                      </div>

                      {activeTab === "terminal" ? (
                        <div style={{ display: "grid", gap: 10 }}>
                          <form onSubmit={submitShellCommand} style={{ display: "flex", gap: 8 }}>
                            <input
                              type="text"
                              aria-label="Remote command"
                              placeholder={`Run any command on ${host.name} (e.g. uname -a, docker ps, git status)`}
                              value={shellInput}
                              onChange={(e) => setShellInput(e.target.value)}
                              style={{ flex: 1, padding: "8px 10px", fontSize: 12, fontFamily: "monospace" }}
                            />
                            <button
                              type="submit"
                              disabled={sendingCommand || !shellInput.trim()}
                              style={{
                                padding: "8px 14px",
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: sendingCommand ? "wait" : "pointer",
                                border: "1px solid currentColor",
                                background: "transparent",
                              }}
                            >
                              {sendingCommand ? "Sending…" : "Run"}
                            </button>
                          </form>
                          <div
                            style={{
                              maxHeight: 280,
                              overflowY: "auto",
                              background: "rgba(0,0,0,0.06)",
                              padding: 10,
                              fontFamily: "monospace",
                              fontSize: 11,
                              display: "grid",
                              gap: 10,
                            }}
                          >
                            {commands.filter((c) => c.kind === "shell").length === 0 ? (
                              <span style={{ opacity: 0.7 }}>
                                No commands run yet. Type a command above to run it directly on {host.name}.
                              </span>
                            ) : (
                              commands
                                .filter((c) => c.kind === "shell")
                                .map((cmd) => (
                                  <div key={cmd.id} style={{ borderBottom: "1px solid rgba(127,127,127,0.2)", paddingBottom: 8 }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                                      <strong>$ {formatShellCommandDisplay(cmd.command)}</strong>
                                      <span style={{ opacity: 0.7 }}>
                                        {cmd.status}
                                        {cmd.exitCode !== null ? ` (exit ${cmd.exitCode})` : ""}
                                      </span>
                                    </div>
                                    {cmd.stdout ? (
                                      <pre style={{ margin: "4px 0 0", whiteSpace: "pre-wrap" }}>{cmd.stdout}</pre>
                                    ) : null}
                                    {cmd.stderr ? (
                                      <pre style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", color: "#b91c1c" }}>
                                        {cmd.stderr}
                                      </pre>
                                    ) : null}
                                  </div>
                                ))
                            )}
                          </div>
                        </div>
                      ) : null}

                      {activeTab === "jobs" ? (
                        <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
                          <form onSubmit={submitBackgroundJob} style={{ display: "flex", gap: 8 }}>
                            <input
                              type="text"
                              aria-label="Background job command"
                              placeholder="Start async job (e.g. npm run build, pytest, or ollama serve)"
                              value={jobInput}
                              onChange={(e) => setJobInput(e.target.value)}
                              style={{ flex: 1, padding: "7px 10px", fontSize: 12, fontFamily: "monospace" }}
                            />
                            <button
                              type="submit"
                              disabled={sendingCommand || !jobInput.trim()}
                              style={{ padding: "7px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
                            >
                              Start Job
                            </button>
                            <button
                              type="button"
                              disabled={sendingCommand}
                              onClick={() => void queueCommand(host.id, { kind: "job_status", command: "{}", timeoutSeconds: 15 })}
                              style={{ padding: "7px 12px", fontSize: 12, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
                            >
                              Refresh
                            </button>
                          </form>
                          {(() => {
                            const statusCmd = commands.find(
                              (c) => c.kind === "job_status" && c.status === "completed" && Array.isArray(c.resultJson?.jobs),
                            );
                            const jobs = (statusCmd?.resultJson?.jobs as HostJobSummary[] | undefined) ?? [];
                            if (jobs.length === 0) {
                              return <p style={{ margin: 0, opacity: 0.72 }}>No background jobs reported yet.</p>;
                            }
                            return (
                              <div style={{ display: "grid", gap: 6 }}>
                                {jobs.map((j) => (
                                  <div
                                    key={j.id}
                                    style={{
                                      display: "flex",
                                      justifyContent: "space-between",
                                      alignItems: "center",
                                      gap: 8,
                                      padding: "8px 10px",
                                      border: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
                                      flexWrap: "wrap",
                                    }}
                                  >
                                    <div>
                                      <code>{j.id}</code> · <strong>{j.status}</strong> · <code>{j.command}</code>
                                    </div>
                                    <div style={{ display: "flex", gap: 6 }}>
                                      <button
                                        type="button"
                                        onClick={() => void queueCommand(host.id, { kind: "job_logs", command: JSON.stringify({ jobId: j.id, tailLines: 200 }), timeoutSeconds: 15 })}
                                        style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
                                      >
                                        Tail Logs
                                      </button>
                                      {j.status === "running" ? (
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            await queueCommand(host.id, { kind: "job_kill", command: JSON.stringify({ jobId: j.id }), timeoutSeconds: 15 });
                                            setTimeout(() => {
                                              void queueCommand(host.id, { kind: "job_status", command: "{}", timeoutSeconds: 15 });
                                            }, 400);
                                          }}
                                          style={{ padding: "3px 8px", fontSize: 11, cursor: "pointer", border: "1px solid rgba(185,28,28,0.45)", color: "#b91c1c", background: "transparent" }}
                                        >
                                          Kill
                                        </button>
                                      ) : null}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            );
                          })()}
                          {(() => {
                            const logsCmd = commands.find(
                              (c) => c.kind === "job_logs" && (c.status === "completed" || c.status === "failed"),
                            );
                            if (!logsCmd) return null;
                            const logJob = logsCmd.resultJson?.job as { id?: string; status?: string } | undefined;
                            const logText = [logsCmd.stdout, logsCmd.stderr].filter(Boolean).join("\n").trim();
                            return (
                              <div style={{ border: "1px solid var(--etched-border, rgba(0,0,0,0.12))", padding: 10, display: "grid", gap: 6 }}>
                                <div style={{ fontWeight: 600 }}>
                                  Job Logs {logJob?.id ? `(${logJob.id} · ${logJob.status ?? ""})` : ""}
                                </div>
                                <pre style={{ margin: 0, maxHeight: 220, overflow: "auto", fontSize: 11, whiteSpace: "pre-wrap", fontFamily: "monospace" }}>
                                  {logText || "(no output yet)"}
                                </pre>
                              </div>
                            );
                          })()}
                          <div style={{ borderTop: "1px solid var(--etched-border, rgba(0,0,0,0.12))", paddingTop: 10, display: "grid", gap: 8 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <div style={{ fontWeight: 600 }}>Listening Local Services (AI & Dev Ports)</div>
                              <button
                                type="button"
                                disabled={sendingCommand}
                                onClick={() => void queueCommand(host.id, { kind: "service_list", command: "{}", timeoutSeconds: 15 })}
                                style={{ padding: "5px 10px", fontSize: 11, cursor: "pointer", border: "1px solid currentColor", background: "transparent" }}
                              >
                                Scan Listening Services
                              </button>
                            </div>
                            {(() => {
                              const svcCmd = commands.find(
                                (c) => c.kind === "service_list" && c.status === "completed" && Array.isArray(c.resultJson?.services),
                              );
                              const services = (svcCmd?.resultJson?.services as Array<{ port: number; bindAddress: string; pid?: number | null; process?: string | null; label?: string | null }> | undefined) ?? [];
                              if (services.length === 0) {
                                return <p style={{ margin: 0, opacity: 0.72 }}>Click Scan Listening Services to discover Ollama, LM Studio, vLLM, or dev servers on this host.</p>;
                              }
                              return (
                                <div style={{ display: "grid", gap: 4 }}>
                                  {services.map((s) => (
                                    <div
                                      key={`${s.bindAddress}:${s.port}:${s.pid ?? ""}`}
                                      style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "5px 8px", border: "1px solid var(--etched-border, rgba(0,0,0,0.1))", fontFamily: "monospace", fontSize: 11 }}
                                    >
                                      <span>:{s.port} ({s.bindAddress})</span>
                                      <span>{s.label || s.process || "service"}{s.pid ? ` · pid ${s.pid}` : ""}</span>
                                    </div>
                                  ))}
                                </div>
                              );
                            })()}
                          </div>
                        </div>
                      ) : null}
                      {activeTab === "screen" ? (
                        <div style={{ display: "grid", gap: 10 }}>
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                            <button
                              type="button"
                              onClick={() => queueCommand(host.id, { kind: "screenshot", timeoutSeconds: 20 })}
                              disabled={sendingCommand}
                              style={{
                                padding: "6px 12px",
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: "pointer",
                                border: "1px solid currentColor",
                                background: "transparent",
                              }}
                            >
                              Refresh Screen
                            </button>
                            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
                              <input
                                type="checkbox"
                                checked={liveScreenAuto}
                                onChange={(e) => setLiveScreenAuto(e.target.checked)}
                              />
                              Live auto-refresh (every 3s)
                            </label>
                            {host.capabilities.sunshineAvailable && host.lanAddresses[0] ? (
                              <a
                                href={`moonlight://${host.lanAddresses[0]}`}
                                style={{
                                  padding: "6px 12px",
                                  fontSize: 12,
                                  fontWeight: 600,
                                  border: "1px solid currentColor",
                                  textDecoration: "none",
                                }}
                              >
                                Launch 60fps Stream (Moonlight)
                              </a>
                            ) : null}
                          </div>

                          {latestScreenshotUrl ? (
                            <div>
                              <img
                                ref={screenImgRef}
                                src={latestScreenshotUrl}
                                alt={`Live desktop screen of ${host.name}`}
                                onClick={handleScreenClick}
                                style={{
                                  width: "100%",
                                  maxHeight: 460,
                                  objectFit: "contain",
                                  border: "1px solid var(--etched-border, rgba(0,0,0,0.18))",
                                  cursor: "crosshair",
                                  background: "#000",
                                }}
                              />
                              <form onSubmit={submitRemoteType} style={{ display: "flex", gap: 8, marginTop: 8 }}>
                                <input
                                  type="text"
                                  placeholder="Click anywhere on the screen above, or type text + press Enter…"
                                  value={remoteTypeInput}
                                  onChange={(e) => setRemoteTypeInput(e.target.value)}
                                  style={{ flex: 1, padding: "7px 10px", fontSize: 12 }}
                                />
                                <button
                                  type="submit"
                                  disabled={!remoteTypeInput}
                                  style={{
                                    padding: "7px 12px",
                                    fontSize: 12,
                                    fontWeight: 600,
                                    cursor: "pointer",
                                    border: "1px solid currentColor",
                                    background: "transparent",
                                  }}
                                >
                                  Send Keys
                                </button>
                              </form>
                            </div>
                          ) : (
                            <p style={{ fontSize: 12, opacity: 0.75 }}>
                              Waiting for live desktop frame from {host.name}… Make sure Host Mode is running and screen capture is enabled.
                            </p>
                          )}
                        </div>
                      ) : null}

                      {activeTab === "settings" ? (
                        <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
                          {(
                            [
                              ["lidClosedAwake", "Keep awake with lid closed on AC power"],
                              ["allowRemoteCommands", "Allow full remote terminal & commands"],
                              ["allowScreenStream", "Allow desktop screen view & remote click/type"],
                              ["allowAgents", "Let my Hivra & coding agents run tasks here"],
                              ["lanDiscoverable", "Auto-discover on local Wi-Fi"],
                            ] as const
                          ).map(([key, label]) => {
                            const currentVal = (host.settings ?? DEFAULT_SETTINGS)[key];
                            return (
                              <label key={key} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                                <input
                                  type="checkbox"
                                  checked={currentVal}
                                  disabled={savingSettings}
                                  onChange={(e) => saveHostSettings(host.id, { [key]: e.target.checked })}
                                />
                                {label}
                              </label>
                            );
                          })}
                          <div
                            style={{
                              marginTop: 4,
                              paddingTop: 10,
                              borderTop: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
                              display: "grid",
                              gap: 8,
                            }}
                          >
                            <strong>Agent Subnet &amp; Workspace Isolation</strong>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8 }}>
                              <label style={{ display: "grid", gap: 4 }}>
                                <span style={{ opacity: 0.78 }}>Execution Isolation</span>
                                <select
                                  aria-label="Execution Isolation"
                                  value={(host.settings ?? DEFAULT_SETTINGS).agentIsolationMode ?? "host"}
                                  disabled={savingSettings}
                                  onChange={(e) =>
                                    saveHostSettings(host.id, {
                                      agentIsolationMode: e.target.value as "host" | "docker-subnet",
                                    })
                                  }
                                  style={{ padding: "5px 8px", fontSize: 12 }}
                                >
                                  <option value="host">Host shell (workspace jail optional)</option>
                                  <option value="docker-subnet">Dedicated Docker Agent Subnet (isolated)</option>
                                </select>
                              </label>
                              <label style={{ display: "grid", gap: 4 }}>
                                <span style={{ opacity: 0.78 }}>Subnet Egress Policy</span>
                                <select
                                  aria-label="Subnet Egress Policy"
                                  value={(host.settings ?? DEFAULT_SETTINGS).agentEgressPolicy ?? "internet-no-lan"}
                                  disabled={savingSettings}
                                  onChange={(e) =>
                                    saveHostSettings(host.id, {
                                      agentEgressPolicy: e.target.value as "internet-no-lan" | "offline" | "lan-allowed",
                                    })
                                  }
                                  style={{ padding: "5px 8px", fontSize: 12 }}
                                >
                                  <option value="internet-no-lan">Internet only (block home LAN &amp; metadata)</option>
                                  <option value="offline">Offline / air-gapped (--network=none)</option>
                                  <option value="lan-allowed">Allow LAN egress</option>
                                </select>
                              </label>
                              <label style={{ display: "grid", gap: 4 }}>
                                <span style={{ opacity: 0.78 }}>Agent Subnet CIDR (/24)</span>
                                <input
                                  type="text"
                                  aria-label="Agent Subnet CIDR"
                                  value={subnetDrafts[host.id] ?? (host.settings ?? DEFAULT_SETTINGS).agentSubnetCidr ?? "10.240.42.0/24"}
                                  disabled={savingSettings}
                                  onChange={(e) =>
                                    setSubnetDrafts((prev) => ({ ...prev, [host.id]: e.target.value }))
                                  }
                                  onBlur={(e) => {
                                    const val = e.target.value.trim();
                                    const savedVal = (host.settings ?? DEFAULT_SETTINGS).agentSubnetCidr ?? "10.240.42.0/24";
                                    if (val && val !== savedVal) {
                                      void saveHostSettings(host.id, { agentSubnetCidr: val }).then(() => {
                                        setSubnetDrafts((prev) => {
                                          const next = { ...prev };
                                          delete next[host.id];
                                          return next;
                                        });
                                      });
                                    }
                                  }}
                                  style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4 }}>
                                <span style={{ opacity: 0.78 }}>Machine Role</span>
                                <select
                                  aria-label="Machine Role"
                                  value={(host.settings ?? DEFAULT_SETTINGS).machineRole ?? "general"}
                                  disabled={savingSettings}
                                  onChange={(e) =>
                                    saveHostSettings(host.id, {
                                      machineRole: e.target.value as NonNullable<LanHostSettings["machineRole"]>,
                                    })
                                  }
                                  style={{ padding: "5px 8px", fontSize: 12 }}
                                >
                                  <option value="general">General worker</option>
                                  <option value="main-hub">Main hub (gateway / homelab)</option>
                                  <option value="cloud-overflow">Cloud overflow box</option>
                                  <option value="sync-peer">Mutagen sync peer</option>
                                  <option value="jump-point">Laptop jump point</option>
                                  <option value="nas-storage">NAS / model storage</option>
                                </select>
                              </label>
                              <label style={{ display: "grid", gap: 4 }}>
                                <span style={{ opacity: 0.78 }}>Workspace Root Jail (optional path)</span>
                                <input
                                  type="text"
                                  aria-label="Workspace Root Jail"
                                  placeholder="/srv/hivra-workspaces"
                                  value={workspaceDrafts[host.id] ?? (host.settings ?? DEFAULT_SETTINGS).workspaceRoot ?? ""}
                                  disabled={savingSettings}
                                  onChange={(e) =>
                                    setWorkspaceDrafts((prev) => ({ ...prev, [host.id]: e.target.value }))
                                  }
                                  onBlur={(e) => {
                                    const val = e.target.value.trim();
                                    const savedVal = (host.settings ?? DEFAULT_SETTINGS).workspaceRoot ?? "";
                                    if (val !== savedVal) {
                                      void saveHostSettings(host.id, { workspaceRoot: val }).then(() => {
                                        setWorkspaceDrafts((prev) => {
                                          const next = { ...prev };
                                          delete next[host.id];
                                          return next;
                                        });
                                      });
                                    }
                                  }}
                                  style={{ padding: "5px 8px", fontSize: 12, fontFamily: "monospace" }}
                                />
                              </label>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <FleetOsPanel hosts={hosts} />
    </section>
  );
}
