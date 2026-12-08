"use client";

import { Suspense, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { CheckCircle2, Terminal, AlertCircle, ArrowLeft } from "lucide-react";

function CliAuthApproveContent() {
  const searchParams = useSearchParams();
  const initialCode = searchParams.get("code") ?? "";
  const [userCode, setUserCode] = useState(initialCode);
  const [submitting, setSubmitting] = useState(false);
  const [approvedLabel, setApprovedLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  async function handleApprove(event: React.FormEvent) {
    event.preventDefault();
    if (submittingRef.current || userCode.trim().length < 8) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/cli/auth/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userCode }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; label?: string; error?: string } | null;
      if (!res.ok) {
        setError(json?.error || "Could not approve this sign-in code.");
        return;
      }
      setApprovedLabel(json?.label || "Coding Agent");
    } catch {
      setError("Network error while approving sign-in. Try again.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-[#09090b] text-zinc-100 p-6">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950/90 p-7 shadow-2xl space-y-6">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <Terminal className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">Connect Coding Agents to Hivra</h1>
            <p className="text-xs text-zinc-400">
              Approve T3 Code, Claude Code, Codex, Cursor, Windsurf, or @hivra/cli to see your computers.
            </p>
          </div>
        </div>

        {approvedLabel ? (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-3">
            <div className="flex items-center gap-2 text-emerald-300 font-medium text-sm">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>Connected ({approvedLabel})</span>
            </div>
            <p className="text-xs text-zinc-300 leading-relaxed">
              You can close this tab and return to your terminal or coding agent. Your connected home laptops and Hivra Cloud computers are ready.
            </p>
            <Link
              href="/dashboard/infrastructure"
              className="inline-flex items-center gap-1.5 text-xs text-emerald-300 hover:text-emerald-200 underline underline-offset-4"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Infrastructure
            </Link>
          </div>
        ) : (
          <form onSubmit={handleApprove} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="cli-user-code" className="block text-xs font-medium text-zinc-300">
                Verification code
              </label>
              <input
                id="cli-user-code"
                type="text"
                value={userCode}
                onChange={(e) => setUserCode(e.target.value.toUpperCase())}
                placeholder="ABCD-1234"
                autoComplete="off"
                spellCheck={false}
                required
                className="w-full rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 text-center font-mono text-xl tracking-[0.25em] text-white placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
              />
              <p className="text-[11px] text-zinc-500">
                Make sure this matches the 8-character code shown in your terminal before approving.
              </p>
            </div>

            {error ? (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300 flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            ) : null}

            <button
              type="submit"
              disabled={submitting || userCode.trim().length < 8}
              className="w-full rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 disabled:hover:bg-emerald-500 text-zinc-950 font-semibold text-sm py-3 px-4 transition-colors"
            >
              {submitting ? "Approving..." : "Approve & Connect Coding Agents"}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}

export default function CliAuthPage() {
  return (
    <Suspense fallback={
      <main className="min-h-screen flex items-center justify-center bg-[#09090b] text-zinc-400 text-sm">
        Loading sign-in verification...
      </main>
    }>
      <CliAuthApproveContent />
    </Suspense>
  );
}
