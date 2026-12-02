"use client";

import { useCallback, useEffect, useState } from "react";

interface LanHostCapabilities {
  cpuCores?: number;
  memoryGb?: number;
  dockerAvailable?: boolean;
  wslAvailable?: boolean;
  lidClosedAwake?: boolean;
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

const HOST_ENABLE_CMD = "npx @hivra/cli host enable --lid-closed";

function formatPlatform(platform: string): string {
  if (platform === "windows") return "Windows";
  if (platform === "darwin") return "macOS";
  return "Linux";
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
  const [generatingJoin, setGeneratingJoin] = useState(false);
  const [joinInfo, setJoinInfo] = useState<{ joinCommand: string; expiresAt: string } | null>(null);
  const [copiedJoin, setCopiedJoin] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadHosts = useCallback(async () => {
    try {
      const response = await fetch("/api/infrastructure/lan-hosts", { cache: "no-store" });
      if (!response.ok) return;
      const body = await response.json();
      const data = body?.data ?? body;
      if (Array.isArray(data?.hosts)) setHosts(data.hosts);
      setLocalDiscoverySupported(Boolean(data?.localDiscoverySupported));
    } catch {
      // Keep UI quiet on transient load failure.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHosts();
  }, [loadHosts]);

  async function scanNetwork() {
    setScanning(true);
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
      if (!data?.supported) {
        setMessage("LAN auto-discovery runs in self-hosted Hivra or Hivra Desktop. Use manual LAN pairing or the Hivra CLI on hosted cloud.");
      } else if (list.length === 0) {
        setMessage("No nearby Hivra Host laptops found yet. Run Host Mode on your spare PC/Mac and scan again.");
      }
    } catch {
      setError("Network scan failed.");
    } finally {
      setScanning(false);
    }
  }

  async function submitPair(event: React.FormEvent) {
    event.preventDefault();
    const address = pairTarget ? pairTarget.address : manualAddress.trim();
    const port = pairTarget ? pairTarget.daemonPort : 41235;
    if (!address || !pairingCode.trim()) return;

    setPairing(true);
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
      setManualAddress("");
      setPairingCode("");
      setShowManualPair(false);
      setMessage("Host paired and online.");
      await loadHosts();
    } catch {
      setError("Could not reach the host to complete pairing.");
    } finally {
      setPairing(false);
    }
  }

  async function generateJoinCommand() {
    setGeneratingJoin(true);
    setError(null);
    setMessage(null);
    setCopiedJoin(false);
    try {
      const response = await fetch("/api/infrastructure/lan-hosts/claim-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const body = await response.json().catch(() => ({}));
      const data = body?.data ?? body;
      if (!response.ok || typeof data?.joinCommand !== "string") {
        setError(body?.error || "Could not generate a join command.");
        return;
      }
      setJoinInfo({
        joinCommand: data.joinCommand,
        expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
      });
    } catch {
      setError("Could not generate a join command.");
    } finally {
      setGeneratingJoin(false);
    }
  }

  async function copyJoinCommand() {
    if (!joinInfo) return;
    try {
      await navigator.clipboard.writeText(joinInfo.joinCommand);
      setCopiedJoin(true);
    } catch {
      setCopiedJoin(false);
    }
  }

  async function removeHost(id: string) {
    setError(null);
    try {
      const response = await fetch(`/api/infrastructure/lan-hosts/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        setError("Could not remove host.");
        return;
      }
      setHosts((prev) => prev.filter((item) => item.id !== id));
    } catch {
      setError("Could not remove host.");
    }
  }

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
            Local Network &amp; Spare Laptops
          </p>
          <h2 style={{ fontSize: 18, fontWeight: 600, margin: "4px 0 4px" }}>
            Home &amp; Spare-Laptop Hosts
          </h2>
          <p style={{ fontSize: 13, opacity: 0.78, margin: 0 }}>
            Turn an old Windows, Mac, or Linux laptop into a lid-closed, low-power Hivra Host and discover it automatically on your Wi-Fi.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={generateJoinCommand}
            disabled={generatingJoin}
            style={{
              padding: "8px 14px",
              fontSize: 12,
              fontWeight: 600,
              cursor: generatingJoin ? "wait" : "pointer",
              border: "1px solid currentColor",
              background: "transparent",
            }}
          >
            {generatingJoin ? "Generating…" : "Generate 5-min join command"}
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
          <button
            type="button"
            onClick={() => {
              setPairTarget(null);
              setShowManualPair((prev) => !prev);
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
            {showManualPair ? "Close manual pair" : "Pair by IP & code"}
          </button>
        </div>
      </div>

      {joinInfo ? (
        <div style={{ marginTop: 12, padding: "12px 14px", fontSize: 12, border: "1px solid currentColor", background: "rgba(127,127,127,0.06)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>One-time 5-minute join command (works on any Wi-Fi, outbound HTTPS only):</strong>
            <button
              type="button"
              onClick={copyJoinCommand}
              style={{
                padding: "4px 10px",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                border: "1px solid currentColor",
                background: "transparent",
              }}
            >
              {copiedJoin ? "Copied" : "Copy command"}
            </button>
          </div>
          <pre style={{ margin: "8px 0 4px", padding: "8px 10px", overflowX: "auto", fontSize: 11, background: "rgba(0,0,0,0.08)" }}>
            <code>{joinInfo.joinCommand}</code>
          </pre>
          <span style={{ fontSize: 11, opacity: 0.72 }}>
            Single-use token — exchanges directly over HTTPS so your permanent host key never crosses local Wi-Fi.
          </span>
        </div>
      ) : null}

      <div style={{ marginTop: 12, padding: "10px 12px", fontSize: 12, background: "rgba(127,127,127,0.08)" }}>
        <strong>On your spare laptop:</strong> open Hivra Desktop → <em>Host Mode</em>, or run{" "}
        <code>{HOST_ENABLE_CMD}</code>
      </div>

      {error ? (
        <p role="alert" style={{ marginTop: 12, fontSize: 12, color: "var(--red, #b91c1c)" }}>
          {error}
        </p>
      ) : null}
      {message ? (
        <p style={{ marginTop: 12, fontSize: 12, opacity: 0.85 }}>{message}</p>
      ) : null}

      {discovered.length > 0 ? (
        <div style={{ marginTop: 14 }}>
          <p className="mono" style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: "0.12em", opacity: 0.7 }}>
            Nearby hosts discovered
          </p>
          <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
            {discovered.map((host) => (
              <div
                key={host.nodeId}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "10px 12px",
                  border: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
                  gap: 12,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ fontSize: 13 }}>
                  <strong>{host.name}</strong> ({formatPlatform(host.platform)}/{host.arch}) ·{" "}
                  <code>{host.address}:{host.daemonPort}</code> · hint <code>{host.pairingHint}</code>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPairTarget(host);
                    setShowManualPair(true);
                  }}
                  style={{ padding: "6px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer" }}
                >
                  Pair
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {showManualPair ? (
        <form onSubmit={submitPair} style={{ marginTop: 14, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
          {!pairTarget ? (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              LAN IP address
              <input
                type="text"
                placeholder="192.168.1.42"
                value={manualAddress}
                onChange={(e) => setManualAddress(e.target.value)}
                required
                style={{ padding: "7px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.2))", minWidth: 160 }}
              />
            </label>
          ) : (
            <div style={{ fontSize: 12, padding: "8px 0" }}>
              Pairing <strong>{pairTarget.name}</strong> ({pairTarget.address})
            </div>
          )}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            Pairing code
            <input
              type="text"
              placeholder="ABCD-1234"
              value={pairingCode}
              onChange={(e) => setPairingCode(e.target.value)}
              required
              style={{ padding: "7px 10px", border: "1px solid var(--etched-border, rgba(0,0,0,0.2))", minWidth: 140 }}
            />
          </label>
          <button
            type="submit"
            disabled={pairing}
            style={{ padding: "8px 14px", fontSize: 12, fontWeight: 600, cursor: pairing ? "wait" : "pointer" }}
          >
            {pairing ? "Pairing…" : "Confirm pair"}
          </button>
        </form>
      ) : null}

      {!loading && hosts.length > 0 ? (
        <div style={{ display: "grid", gap: 10, marginTop: 16 }}>
          {hosts.map((host) => (
            <div
              key={host.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "12px 14px",
                border: "1px solid var(--etched-border, rgba(0,0,0,0.12))",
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
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: host.status === "online" ? "rgba(22,163,74,0.14)" : "rgba(127,127,127,0.15)",
                      color: host.status === "online" ? "#15803d" : "inherit",
                    }}
                  >
                    {host.status === "online" ? "Online" : "Offline"}
                  </span>
                </div>
                <div style={{ fontSize: 12, opacity: 0.78, marginTop: 4 }}>
                  {formatPlatform(host.platform)}/{host.arch}
                  {host.capabilities.cpuCores ? ` · ${host.capabilities.cpuCores} CPU` : ""}
                  {host.capabilities.memoryGb ? ` · ${host.capabilities.memoryGb} GB RAM` : ""}
                  {host.capabilities.dockerAvailable ? " · Docker" : ""}
                  {host.capabilities.lidClosedAwake ? " · Lid-closed awake" : ""}
                  {host.lanAddresses[0] ? ` · ${host.lanAddresses[0]}` : ""}
                </div>
              </div>
              <button
                type="button"
                onClick={() => removeHost(host.id)}
                style={{ padding: "6px 12px", fontSize: 12, cursor: "pointer" }}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
