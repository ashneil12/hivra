"use client";

import { useState } from "react";
import { useOncePerKey } from "@/hooks/primitives";
import { isLocalAuthMode } from "@/lib/self-host/config";

interface HeldApproval {
  id: string;
  host_node_id: string;
  command: string;
  risk_level: string;
  risk_reasons: string[];
  state: string;
  via: string;
  created_at: string;
}

interface SshGrant {
  id: string;
  host_node_id: string;
  login_user: string;
  key_type: string;
  fingerprint: string;
  status: string;
  expires_at: string;
}

interface FixProposal {
  id: string;
  host_node_id: string;
  title: string;
  confidence: string;
  state: string;
  actions: Array<{ type: string; service?: string; why: string }>;
}

interface SecretVault {
  id: string;
  name: string;
  base_url: string;
  status: string;
  kv_mount: string;
}

interface DaemonCert {
  id: string;
  host_node_id: string;
  serial_hex: string;
  not_after: string;
  active: boolean;
}

interface HostPolicySummary {
  id: string;
  name: string;
  isDefault: boolean;
  position: number;
  settings: { daemonUpdates?: string; egressMode?: string; allowAgents?: boolean };
}

interface SpendBudgetSummary {
  id: string;
  scope_type: string;
  scope_id: string;
  window_period: string;
  max_usd: number | null;
  used_usd: number;
  evaluation?: { action: string; summary: string };
}

interface SelfHostHealthSummary {
  status?: string;
  scheduler?: { status: string; lastBeatAt: string | null; ageSeconds: number | null };
}

export default function OpsSecurityCenterPage() {
  const [approvals, setApprovals] = useState<HeldApproval[]>([]);
  const [grants, setGrants] = useState<SshGrant[]>([]);
  const [proposals, setProposals] = useState<FixProposal[]>([]);
  const [vaults, setVaults] = useState<SecretVault[]>([]);
  const [certs, setCerts] = useState<DaemonCert[]>([]);
  const [policies, setPolicies] = useState<HostPolicySummary[]>([]);
  const [budgets, setBudgets] = useState<SpendBudgetSummary[]>([]);
  const [health, setHealth] = useState<SelfHostHealthSummary | null>(null);
  const [passkeyCount, setPasskeyCount] = useState<number | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);

  const [sshHostId, setSshHostId] = useState("");
  const [sshLoginUser, setSshLoginUser] = useState("ubuntu");
  const [sshPubKey, setSshPubKey] = useState("");
  const [sshTtlHours, setSshTtlHours] = useState(24);

  const [budgetScopeId, setBudgetScopeId] = useState("default");
  const [budgetMaxUsd, setBudgetMaxUsd] = useState("25");
  const [budgetError, setBudgetError] = useState<string | null>(null);

  const [s3Endpoint, setS3Endpoint] = useState("");
  const [s3Region, setS3Region] = useState("us-east-1");
  const [s3Bucket, setS3Bucket] = useState("");
  const [s3AccessKey, setS3AccessKey] = useState("");
  const [s3SecretKey, setS3SecretKey] = useState("");
  const [s3Result, setS3Result] = useState<string | null>(null);

  async function refreshAll() {
    const [appRes, sshRes, fixRes, vaultRes, certRes, polRes, budRes, healthRes] = await Promise.all([
      fetch("/api/infrastructure/command-approvals?state=held").catch(() => null),
      fetch("/api/infrastructure/ssh-access").catch(() => null),
      fetch("/api/infrastructure/fix-proposals?state=needs_approval").catch(() => null),
      fetch("/api/infrastructure/secret-vaults").catch(() => null),
      fetch("/api/infrastructure/daemon-certs").catch(() => null),
      fetch("/api/infrastructure/host-policies").catch(() => null),
      fetch("/api/infrastructure/spend-budgets").catch(() => null),
      fetch("/api/self-host/health").catch(() => null),
    ]);

    if (appRes?.ok) setApprovals(((await appRes.json()) as { approvals?: HeldApproval[] }).approvals ?? []);
    if (sshRes?.ok) setGrants(((await sshRes.json()) as { grants?: SshGrant[] }).grants ?? []);
    if (fixRes?.ok) setProposals(((await fixRes.json()) as { proposals?: FixProposal[] }).proposals ?? []);
    if (vaultRes?.ok) setVaults(((await vaultRes.json()) as { vaults?: SecretVault[] }).vaults ?? []);
    if (certRes?.ok) setCerts(((await certRes.json()) as { certificates?: DaemonCert[] }).certificates ?? []);
    if (polRes?.ok) setPolicies(((await polRes.json()) as { policies?: HostPolicySummary[] }).policies ?? []);
    if (budRes?.ok) setBudgets(((await budRes.json()) as { budgets?: SpendBudgetSummary[] }).budgets ?? []);

    const healthData =
      healthRes && healthRes.status !== 404
        ? ((await healthRes.json().catch(() => null)) as (SelfHostHealthSummary & { mode?: string }) | null)
        : null;
    if (healthRes) setHealth(healthData);

    if (isLocalAuthMode() || healthData?.mode === "self-host") {
      const pkRes = await fetch("/api/self-host/auth/passkeys").catch(() => null);
      if (pkRes?.ok) {
        const data = (await pkRes.json().catch(() => null)) as { passkeys?: unknown[] } | null;
        setPasskeyCount(Array.isArray(data?.passkeys) ? data.passkeys.length : 0);
      } else if (pkRes?.status === 404) {
        setPasskeyCount(null);
      }
    } else {
      setPasskeyCount(null);
    }
  }

  useOncePerKey("ops-center-initial-load", () => {
    void refreshAll();
  });

  async function decideApproval(approvalId: string, action: "approve" | "deny") {
    setStatusMessage(null);
    const res = await fetch("/api/infrastructure/command-approvals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, approvalId }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    setStatusMessage(res.ok ? `Command ${action === "approve" ? "approved and queued" : "denied"}.` : data.error || "Action failed.");
    if (res.ok) await refreshAll();
  }

  async function decideProposal(proposalId: string, action: "approve" | "decline") {
    setStatusMessage(null);
    const res = await fetch("/api/infrastructure/fix-proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, proposalId }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    setStatusMessage(res.ok ? `Fix proposal ${action}d.` : data.error || "Action failed.");
    if (res.ok) await refreshAll();
  }

  async function handleConsoleUnlock(event: React.FormEvent) {
    event.preventDefault();
    setUnlockBusy(true);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/security/console-unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: unlockPassword }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setStatusMessage(data.error || "Console unlock failed.");
      else {
        setUnlockPassword("");
        setStatusMessage("Console unlocked for 15 minutes.");
      }
    } finally {
      setUnlockBusy(false);
    }
  }

  async function handleCreateSshGrant(event: React.FormEvent) {
    event.preventDefault();
    const res = await fetch("/api/infrastructure/ssh-access", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostNodeId: sshHostId, loginUser: sshLoginUser, publicKey: sshPubKey, ttlHours: sshTtlHours }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    setStatusMessage(res.ok ? "JIT SSH access granted." : data.error || "Failed to grant SSH access.");
    if (res.ok) {
      setSshPubKey("");
      await refreshAll();
    }
  }

  async function revokeGrant(id: string) {
    const res = await fetch(`/api/infrastructure/ssh-access?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) {
      setStatusMessage("SSH access grant revoked.");
      await refreshAll();
    }
  }

  async function deleteVault(id: string) {
    const res = await fetch(`/api/infrastructure/secret-vaults?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) {
      setStatusMessage("External vault removed.");
      await refreshAll();
    }
  }

  async function revokeCert(id: string) {
    const res = await fetch(`/api/infrastructure/daemon-certs?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) {
      setStatusMessage("Daemon mTLS certificate revoked.");
      await refreshAll();
    }
  }

  async function handleSaveBudget(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = budgetMaxUsd.trim();
    const parsedMaxUsd = trimmed === "" ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(parsedMaxUsd) || parsedMaxUsd <= 0) {
      setBudgetError("Enter a valid positive USD amount (greater than 0).");
      return;
    }
    setBudgetError(null);
    const res = await fetch("/api/infrastructure/spend-budgets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scopeType: "agent", scopeId: budgetScopeId, maxUsd: parsedMaxUsd }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    setStatusMessage(res.ok ? "Spend circuit breaker saved." : data.error || "Failed to save budget.");
    if (res.ok) await refreshAll();
  }

  async function handleS3Probe(event: React.FormEvent) {
    event.preventDefault();
    setS3Result("Testing S3 write access...");
    const res = await fetch("/api/self-host/backups/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: s3Endpoint,
        region: s3Region,
        bucket: s3Bucket,
        accessKey: s3AccessKey,
        secretKey: s3SecretKey,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    setS3Result(data.ok ? "Write probe succeeded." : data.error || "Probe failed.");
  }

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-800 pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Ops &amp; Security Center</h1>
          <p className="text-sm text-neutral-400">
            Command risk approvals, 15-minute Console Lock, JIT SSH grants, Diagnose &amp; Fix, OpenBao vaults, Daemon mTLS, and self-host diagnostics.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer" className="rounded border border-neutral-700 px-3 py-1.5 hover:bg-neutral-800">
            OpenAPI 3.1 Spec
          </a>
          <a href="/.well-known/mcp/server-card.json" target="_blank" rel="noreferrer" className="rounded border border-neutral-700 px-3 py-1.5 hover:bg-neutral-800">
            MCP Server Card
          </a>
          <a href="/api/self-host/support-bundle" className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500">
            Download Support Bundle
          </a>
        </div>
      </header>

      {statusMessage ? (
        <div role="status" className="rounded border border-neutral-700 bg-neutral-900 px-4 py-2 text-sm">{statusMessage}</div>
      ) : null}

      <section className="grid gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-4 space-y-3">
          <h2 className="text-base font-medium">Held High-Risk Command Approvals ({approvals.length})</h2>
          {approvals.length === 0 ? (
            <p className="text-sm text-neutral-400">No commands currently held for approval.</p>
          ) : (
            <ul className="space-y-2">
              {approvals.map((item) => (
                <li key={item.id} className="rounded border border-neutral-800 p-3 text-sm space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs uppercase text-amber-400">{item.risk_level} ({item.via})</span>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => void decideApproval(item.id, "approve")} className="rounded bg-emerald-700 px-2 py-1 text-xs text-white">Approve</button>
                      <button type="button" onClick={() => void decideApproval(item.id, "deny")} className="rounded bg-red-800 px-2 py-1 text-xs text-white">Deny</button>
                    </div>
                  </div>
                  <code className="block truncate rounded bg-neutral-900 px-2 py-1 text-xs">{item.command}</code>
                </li>
              ))}
            </ul>
          )}

          <form onSubmit={(e) => void handleConsoleUnlock(e)} className="flex gap-2 border-t border-neutral-800 pt-3">
            <input type="password" value={unlockPassword} onChange={(e) => setUnlockPassword(e.target.value)} placeholder="Operator password (15-min Console Unlock)" className="flex-1 rounded border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-xs" />
            <button type="submit" disabled={unlockBusy || !unlockPassword} className="rounded border border-neutral-600 px-3 py-1.5 text-xs hover:bg-neutral-800">Unlock</button>
          </form>
        </div>

        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-4 space-y-3">
          <h2 className="text-base font-medium">JIT SSH Access Grants ({grants.length})</h2>
          <form onSubmit={(e) => void handleCreateSshGrant(e)} className="grid grid-cols-2 gap-2 text-xs">
            <input value={sshHostId} onChange={(e) => setSshHostId(e.target.value)} placeholder="Host Node UUID" className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input value={sshLoginUser} onChange={(e) => setSshLoginUser(e.target.value)} placeholder="Login User (ubuntu)" className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input value={sshPubKey} onChange={(e) => setSshPubKey(e.target.value)} placeholder="ssh-ed25519 AAAA..." className="col-span-2 rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <select value={sshTtlHours} onChange={(e) => setSshTtlHours(Number(e.target.value))} className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5">
              <option value={1}>1 hour</option>
              <option value={24}>24 hours</option>
              <option value={168}>7 days</option>
              <option value={720}>30 days</option>
            </select>
            <button type="submit" className="rounded border border-neutral-600 py-1.5 font-medium hover:bg-neutral-800">Grant Expiring SSH</button>
          </form>
          {grants.length > 0 ? (
            <ul className="space-y-1.5 pt-2">
              {grants.map((g) => (
                <li key={g.id} className="flex items-center justify-between rounded border border-neutral-800 p-2 text-xs">
                  <div>
                    <div className="font-medium">{g.login_user} ({g.key_type})</div>
                    <div className="font-mono text-neutral-400">{g.fingerprint}</div>
                  </div>
                  {g.status === "active" ? (
                    <button type="button" onClick={() => void revokeGrant(g.id)} className="rounded border border-red-700 px-2 py-1 text-red-300">Revoke</button>
                  ) : (
                    <span className="text-neutral-500">{g.status}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </section>

      <section className="grid gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-4 space-y-3">
          <h2 className="text-base font-medium">Diagnose &amp; Propose Fix ({proposals.length})</h2>
          {proposals.length === 0 ? (
            <p className="text-sm text-neutral-400">No pending remediation proposals.</p>
          ) : (
            <ul className="space-y-2">
              {proposals.map((p) => (
                <li key={p.id} className="rounded border border-neutral-800 p-3 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{p.title} ({p.confidence})</span>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => void decideProposal(p.id, "approve")} className="rounded bg-emerald-700 px-2 py-1 text-white">Approve</button>
                      <button type="button" onClick={() => void decideProposal(p.id, "decline")} className="rounded bg-neutral-700 px-2 py-1 text-white">Decline</button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-4 space-y-3">
          <h2 className="text-base font-medium">OpenBao Vaults ({vaults.length}) &amp; Daemon mTLS Certs ({certs.length})</h2>
          <div className="space-y-2 text-xs">
            {vaults.map((v) => (
              <div key={v.id} className="flex items-center justify-between rounded border border-neutral-800 px-3 py-2">
                <span>Vault: <strong>{v.name}</strong> ({v.status})</span>
                <button type="button" onClick={() => void deleteVault(v.id)} className="text-red-400 hover:underline">Remove</button>
              </div>
            ))}
            {certs.map((c) => (
              <div key={c.id} className="flex items-center justify-between rounded border border-neutral-800 px-3 py-2">
                <span className="font-mono">mTLS {c.serial_hex.slice(0, 12)}… ({c.active ? "active" : "revoked/expired"})</span>
                {c.active ? <button type="button" onClick={() => void revokeCert(c.id)} className="text-red-400 hover:underline">Revoke</button> : null}
              </div>
            ))}
            {vaults.length === 0 && certs.length === 0 ? (
              <p className="text-sm text-neutral-400">No external secret vaults or daemon client certificates registered yet.</p>
            ) : null}
          </div>
        </div>
      </section>

      <section className="grid gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-4 space-y-3">
          <h2 className="text-base font-medium">Self-Host Health, Passkeys &amp; S3 Backup Probe</h2>
          <div className="flex flex-wrap gap-3 text-xs text-neutral-300">
            <span>Panel: <strong>{health?.status ?? "hosted / n/a"}</strong></span>
            <span>Scheduler: <strong>{health?.scheduler?.status ?? "n/a"}</strong></span>
            <span>Passkeys: <strong>{passkeyCount ?? "n/a"}</strong></span>
          </div>
          <form onSubmit={(e) => void handleS3Probe(e)} className="grid grid-cols-2 gap-2 text-xs">
            <input name="s3Endpoint" value={s3Endpoint} onChange={(e) => setS3Endpoint(e.target.value)} placeholder="Endpoint (s3.us-east-1.amazonaws.com)" className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input name="s3Region" value={s3Region} onChange={(e) => setS3Region(e.target.value)} placeholder="Region" className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input name="s3Bucket" value={s3Bucket} onChange={(e) => setS3Bucket(e.target.value)} placeholder="Bucket" className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input name="s3AccessKey" value={s3AccessKey} onChange={(e) => setS3AccessKey(e.target.value)} placeholder="Access Key" className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input name="s3SecretKey" type="password" value={s3SecretKey} onChange={(e) => setS3SecretKey(e.target.value)} placeholder="Secret Key" className="col-span-2 rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <button type="submit" className="col-span-2 rounded border border-neutral-600 py-1.5 font-medium hover:bg-neutral-800">
              Test S3 Write Probe
            </button>
          </form>
          {s3Result ? <p data-testid="s3-probe-result" className="text-xs text-neutral-300">{s3Result}</p> : null}
        </div>

        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-4 space-y-3">
          <h2 className="text-base font-medium">Fleet Policies ({policies.length}) &amp; Spend Breakers ({budgets.length})</h2>
          <form onSubmit={(e) => void handleSaveBudget(e)} className="flex gap-2 text-xs">
            <input value={budgetScopeId} onChange={(e) => setBudgetScopeId(e.target.value)} placeholder="Agent / Scope ID" className="flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5" />
            <input
              value={budgetMaxUsd}
              onChange={(e) => {
                setBudgetMaxUsd(e.target.value);
                if (budgetError) setBudgetError(null);
              }}
              aria-invalid={budgetError ? true : undefined}
              placeholder="Max USD"
              className="w-24 rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5"
            />
            <button type="submit" className="rounded border border-neutral-600 px-3 py-1.5 hover:bg-neutral-800">Save Cap</button>
          </form>
          {budgetError ? (
            <p role="alert" className="text-xs text-red-400">
              {budgetError}
            </p>
          ) : null}
          <div className="space-y-2 text-xs">
            {policies.map((p) => (
              <div key={p.id} className="flex items-center justify-between rounded border border-neutral-800 px-3 py-2">
                <span>{p.name}{p.isDefault ? " (default)" : ""}</span>
                <span className="text-neutral-400">updates={p.settings.daemonUpdates ?? "auto"}, egress={p.settings.egressMode ?? "open"}</span>
              </div>
            ))}
            {budgets.map((b) => (
              <div key={b.id} className="flex items-center justify-between rounded border border-neutral-800 px-3 py-2">
                <span>{b.scope_type}:{b.scope_id} ({b.window_period})</span>
                <span className="font-mono text-neutral-300">
                  ${Number(b.used_usd).toFixed(2)} / {b.max_usd !== null ? `$${Number(b.max_usd).toFixed(2)}` : "∞"} ({b.evaluation?.action ?? "allow"})
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}
