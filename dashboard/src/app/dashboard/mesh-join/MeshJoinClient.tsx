"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, ArrowLeft, Bot, CheckCircle2, ShieldCheck, XCircle } from "lucide-react";

export interface JoinPreview {
  requestId: string;
  userCode: string;
  name: string;
  agentType: string;
  alias: string | null;
  location: "local" | "cloud";
  status: string;
  expiresAt: string;
}

export function MeshJoinClient({
  initialCode,
  initialPreview,
  initialError,
}: {
  initialCode: string;
  initialPreview: JoinPreview | null;
  initialError: string | null;
}) {
  const [userCode, setUserCode] = useState(initialCode);
  const [preview, setPreview] = useState<JoinPreview | null>(initialPreview);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{ status: "approved" | "denied"; peerId?: string; name?: string } | null>(null);
  const [error, setError] = useState<string | null>(initialError);
  const lookupSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);

  async function lookupCode(raw: string) {
    abortRef.current?.abort();
    abortRef.current = null;
    const seq = ++lookupSeqRef.current;
    const clean = raw.trim();
    if (clean.replace(/[^A-Za-z0-9]/g, "").length !== 8) {
      setPreview(null);
      setError(null);
      setLoadingPreview(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoadingPreview(true);
    setError(null);
    try {
      const res = await fetch(`/api/agent-network/mesh/join-requests/by-code/${encodeURIComponent(clean)}`, {
        signal: controller.signal,
      });
      const json = (await res.json()) as {
        ok?: boolean;
        request?: Omit<JoinPreview, "agentType"> & { runtime?: string };
        error?: string;
      };
      if (seq !== lookupSeqRef.current) return;
      if (!res.ok || !json.request) {
        setPreview(null);
        setError(json.error || "Could not find this join code.");
        return;
      }
      setPreview({
        requestId: json.request.requestId,
        userCode: json.request.userCode,
        name: json.request.name,
        agentType: json.request.runtime || "custom",
        alias: json.request.alias,
        location: json.request.location,
        status: json.request.status,
        expiresAt: json.request.expiresAt,
      });
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError" || seq !== lookupSeqRef.current) return;
      setError("Could not load join request details.");
    } finally {
      if (seq === lookupSeqRef.current) {
        setLoadingPreview(false);
      }
    }
  }

  async function submitDecision(decision: "approve" | "deny") {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/agent-network/mesh/join-requests/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_code: userCode, decision }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        status?: "approved" | "denied";
        peer_id?: string;
        name?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(json.error || "Could not process this join request.");
        return;
      }
      setResult({
        status: decision === "deny" ? "denied" : "approved",
        peerId: json.peer_id,
        name: json.name || preview?.name || "Agent",
      });
    } catch {
      setError("Network error while approving agent. Try again.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const isNonPending = preview !== null && preview.status !== "pending";
  const hasValidLength = userCode.trim().replace(/[^A-Za-z0-9]/g, "").length === 8;

  return (
    <main className="min-h-screen flex items-center justify-center bg-[#09090b] text-zinc-100 p-6">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950/90 p-7 shadow-2xl space-y-6">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <Bot className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">Add Agent to Your Hivra Mesh</h1>
            <p className="text-xs text-zinc-400">
              One-click approval to connect a cloud or remote agent to your Shared Memory & Agent Mesh.
            </p>
          </div>
        </div>

        {result?.status === "approved" ? (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-3">
            <div className="flex items-center gap-2 text-emerald-300 font-medium text-sm">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{result.name} added to your mesh</span>
            </div>
            {result.peerId && (
              <p className="text-xs font-mono text-zinc-300 break-all">{result.peerId}</p>
            )}
            <p className="text-xs text-zinc-300 leading-relaxed">
              You can close this tab and return to your agent chat — it is connecting automatically. You can remove any agent anytime from the mesh or by asking another agent to remove it.
            </p>
            <Link
              href="/dashboard/memory"
              className="inline-flex items-center gap-1.5 text-xs text-emerald-300 hover:text-emerald-200 underline underline-offset-4"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              View connected agents
            </Link>
          </div>
        ) : result?.status === "denied" ? (
          <div className="rounded-xl border border-zinc-700 bg-zinc-900/70 p-4 space-y-2">
            <div className="flex items-center gap-2 text-zinc-200 font-medium text-sm">
              <XCircle className="h-4 w-4 shrink-0 text-red-400" />
              <span>Join request denied</span>
            </div>
            <p className="text-xs text-zinc-400">This agent was not added to your mesh.</p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="mesh-join-code" className="block text-xs font-medium text-zinc-300">
                Agent approval code
              </label>
              <input
                id="mesh-join-code"
                type="text"
                value={userCode}
                onChange={(e) => {
                  const next = e.target.value.toUpperCase();
                  setUserCode(next);
                  void lookupCode(next);
                }}
                placeholder="ABCD-1234"
                maxLength={12}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-center font-mono text-lg tracking-widest text-white placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {loadingPreview && (
              <p className="text-xs text-zinc-400 text-center">Loading agent details...</p>
            )}

            {preview && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">Agent name</span>
                  <span className="font-medium text-white">{preview.name}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">Agent type</span>
                  <span className="font-mono text-zinc-200">{preview.agentType}</span>
                </div>
                {preview.alias && (
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400">Alias</span>
                    <span className="font-mono text-emerald-300">{preview.alias}</span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">Location</span>
                  <span className="uppercase font-medium text-zinc-200">{preview.location}</span>
                </div>
                {isNonPending && (
                  <div className="pt-1 text-amber-300">
                    This request is already <span className="font-mono">{preview.status}</span> and can no longer be approved or denied.
                  </div>
                )}
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                disabled={submitting || loadingPreview || !hasValidLength || isNonPending}
                onClick={() => submitDecision("approve")}
                className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-zinc-950 transition cursor-pointer"
              >
                <ShieldCheck className="h-4 w-4" />
                {submitting ? "Approving..." : "Approve & Add to Mesh"}
              </button>
              <button
                type="button"
                disabled={submitting || loadingPreview || !hasValidLength || isNonPending}
                onClick={() => submitDecision("deny")}
                className="rounded-xl border border-zinc-700 hover:border-zinc-600 disabled:opacity-50 px-4 py-2.5 text-sm font-medium text-zinc-300 transition cursor-pointer"
              >
                Deny
              </button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
