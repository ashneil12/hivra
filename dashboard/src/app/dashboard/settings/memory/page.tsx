// Shared account memory (Wave 5.1) — the user writes what EVERY one of their
// agents should know. The blob is read-only fanned out into each NEW Hivra box's
// USER.md at bootstrap. Existing boxes keep their own evolving USER.md (no
// write-back), so per-box isolation is preserved.
//
// Server shell: Clerk-gates the route, then renders the self-contained client
// editor which loads/saves via /api/account/memory.

import { auth } from "@clerk/nextjs/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { DashboardPageShell } from "@/components/layout/DashboardPageShell";
import { AccountMemoryEditor } from "@/components/dashboard/AccountMemoryEditor";
import { SharedMemorySettingsPanel } from "@/components/dashboard/SharedMemorySettingsPanel";
import styles from "../Settings.module.css";

export const dynamic = "force-dynamic";

export default async function AccountMemoryPage() {
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");
  const sharedMemoryEnabled = true;

  return (
    <DashboardPageShell maxWidth={824} padding="clamp(1rem, 3vw, 2rem)" topPadding="clamp(1rem, 3vw, 2rem)">
      <div className={styles.page}>
        <header className={styles.header}>
          <Link href="/dashboard/settings" className={styles.backLink}>
            <ArrowLeft size={14} aria-hidden="true" />Back to settings
          </Link>
          <h1 className={styles.title}>Shared agent memory<span aria-hidden="true">.</span></h1>
          <p className={styles.intro}>
            Shared Memory lets connected agents look up notes as you update them. Warm-start notes
            give new agents a copy of your instructions at launch. Editing those notes won’t update existing agents.
          </p>
        </header>

        <div className={styles.sections}>
          {sharedMemoryEnabled ? (
            <section className={styles.group} aria-labelledby="live-shared-memory-heading">
              <h2 id="live-shared-memory-heading" className={styles.groupHeading}>
                Live Shared Memory &amp; GBrain
              </h2>
              <SharedMemorySettingsPanel />
            </section>
          ) : null}

          <section className={styles.group} aria-labelledby="warm-start-memory-heading">
            <h2 id="warm-start-memory-heading" className={styles.groupHeading}>
              Warm-start notes (USER.md)
            </h2>
            <AccountMemoryEditor />
          </section>
        </div>
      </div>
    </DashboardPageShell>
  );
}
