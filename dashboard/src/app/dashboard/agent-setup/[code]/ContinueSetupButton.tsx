"use client";

// Ties the setup request to the signed-in person, then opens Launch with the
// agent preselected. On a refusal it says why and stays put.

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import styles from "./page.module.css";

export default function ContinueSetupButton({ code }: { code: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const go = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/agent-setup/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const body = await res.json().catch(() => null) as { data?: { launchPath?: string }; error?: string } | null;
      const launchPath = body?.data?.launchPath;
      const isValidLaunchPath =
        typeof launchPath === "string" &&
        (launchPath === "/dashboard/launch" ||
          launchPath.startsWith("/dashboard/launch?") ||
          launchPath.startsWith("/dashboard/launch/"));
      if (res.ok && isValidLaunchPath) {
        router.push(launchPath);
        return;
      }
      setError(body?.error ?? "Hivra couldn't continue this setup. Try again in a moment.");
    } catch {
      setError("Hivra couldn't reach the server. Check your connection and try again.");
    }
    busyRef.current = false;
    setBusy(false);
  };

  return (
    <>
      <button type="button" className={`action-button ${styles.primary}`} onClick={go} disabled={busy}>
        {busy ? "Opening Launch…" : "Continue to Launch"}
      </button>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </>
  );
}
