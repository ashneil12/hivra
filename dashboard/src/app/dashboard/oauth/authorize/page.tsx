"use client";

import { Suspense, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ShieldCheck, AlertCircle } from "lucide-react";
import { useOncePerKey } from "@/hooks/primitives";

const TIERS = [
  { id: "hub:read", label: "Inspect hosts & computers", desc: "List paired hosts, cloud computers, services, jobs, and security posture." },
  { id: "hub:write", label: "Launch & manage computers", desc: "Launch, start, stop, resize computers, manage jobs, and use fleet models." },
  { id: "hub:exec", label: "Run commands & manage secrets", desc: "Execute shell commands on hosts/computers and manage encrypted Fleet Secrets (includes write)." },
] as const;

const BLOCKED_REDIRECT_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:"]);

function isSafeOAuthRedirect(rawUri: string): boolean {
  try {
    const parsed = new URL(rawUri);
    return !BLOCKED_REDIRECT_SCHEMES.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

function displayOrigin(rawUri: string): string {
  try {
    return new URL(rawUri).origin;
  } catch {
    return rawUri;
  }
}

function OAuthAuthorizeInner() {
  const sp = useSearchParams();
  const clientId = sp.get("client_id") ?? "";
  const redirectUri = sp.get("redirect_uri") ?? "";
  const codeChallenge = sp.get("code_challenge") ?? "";
  const codeChallengeMethod = sp.get("code_challenge_method") ?? "S256";
  const state = sp.get("state") ?? "";
  const scopeParam = sp.get("scope") ?? "hub:read";

  const [clientName, setClientName] = useState<string | null>(null);
  const [verifiedRedirect, setVerifiedRedirect] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>(["hub:read"]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const validateSeqRef = useRef(0);

  const requestKey = `${clientId}|${redirectUri}|${codeChallenge}|${scopeParam}`;
  useOncePerKey(requestKey, () => {
    const seq = ++validateSeqRef.current;
    const controller = new AbortController();
    setClientName(null);
    setVerifiedRedirect(null);
    setError(null);
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      scope: scopeParam,
    });
    fetch(`/api/oauth/authorize?${qs.toString()}`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (validateSeqRef.current !== seq) return;
        const json = (await res.json().catch(() => null)) as {
          client?: { clientName: string };
          redirectUri?: string;
          requestedScopes?: string[];
          error?: string;
        } | null;
        if (validateSeqRef.current !== seq) return;
        if (!res.ok || !json) {
          setError(json?.error || "Invalid OAuth authorization request.");
          return;
        }
        setClientName(json.client?.clientName ?? "MCP Client");
        setVerifiedRedirect(json.redirectUri ?? redirectUri);
        if (Array.isArray(json.requestedScopes)) setSelected(json.requestedScopes);
      })
      .catch(() => {
        if (controller.signal.aborted || validateSeqRef.current !== seq) return;
        setError("Could not validate OAuth authorization request.");
      });
    return () => controller.abort();
  });

  async function approve() {
    if (busyRef.current || !clientName) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, redirectUri, codeChallenge, scopes: selected, state }),
      });
      const json = (await res.json().catch(() => null)) as { redirectTo?: string; error?: string } | null;
      if (!res.ok || !json?.redirectTo) {
        setError(json?.error || "Authorization failed.");
        return;
      }
      if (!isSafeOAuthRedirect(json.redirectTo)) {
        setError("Authorization redirect URI uses an unsupported scheme.");
        return;
      }
      window.location.assign(json.redirectTo);
    } catch {
      setError("Network error while authorizing client.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-[#09090b] text-zinc-100 p-6">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950/90 p-7 shadow-2xl space-y-6">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">Authorize MCP Client</h1>
            <p className="text-xs text-zinc-400">
              {error
                ? "Authorization request could not be validated."
                : clientName
                  ? `${clientName} wants to connect to your Hivra Hub.`
                  : "Validating client request..."}
            </p>
            {verifiedRedirect ? (
              <p className="text-[11px] text-zinc-500 mt-1">
                Redirects to: <code className="text-zinc-300">{displayOrigin(verifiedRedirect)}</code>
              </p>
            ) : null}
          </div>
        </div>

        {error ? (
          <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300 flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="space-y-2">
          {TIERS.map((tier) => {
            const hasExec = selected.includes("hub:exec");
            const checked = selected.includes(tier.id) || (tier.id === "hub:write" && hasExec);
            const locked = tier.id === "hub:read" || (tier.id === "hub:write" && hasExec);
            const disabled = Boolean(error) || locked;
            return (
              <label
                key={tier.id}
                className={`flex items-start gap-3 rounded-xl border border-zinc-800 p-3 ${error ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={(e) => {
                    if (e.target.checked) {
                      const next = tier.id === "hub:exec"
                        ? [...new Set([...selected, "hub:write", "hub:exec"])]
                        : [...new Set([...selected, tier.id])];
                      setSelected(next);
                    } else {
                      setSelected(selected.filter((s) => s !== tier.id));
                    }
                  }}
                />
                <span className="text-xs">
                  <strong className="block text-zinc-100">{tier.label}</strong>
                  <span className="text-zinc-400">{tier.desc}</span>
                </span>
              </label>
            );
          })}
        </div>

        <button
          type="button"
          disabled={busy || !clientName || Boolean(error)}
          onClick={approve}
          className="w-full rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:hover:bg-zinc-800 disabled:text-zinc-400 disabled:cursor-not-allowed text-zinc-950 font-semibold py-2.5 text-sm"
        >
          {busy ? "Authorizing..." : "Allow access"}
        </button>
      </div>
    </main>
  );
}

export default function OAuthAuthorizePage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#09090b]" />}>
      <OAuthAuthorizeInner />
    </Suspense>
  );
}
