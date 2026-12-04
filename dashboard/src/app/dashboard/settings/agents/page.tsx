import Link from 'next/link';
import { auth } from '@clerk/nextjs/server';
import { ArrowLeft } from 'lucide-react';
import { DashboardPageShell } from '@/components/layout/DashboardPageShell';
import { ConnectAgentPanel, type AgentKeySummary } from '@/components/agents/ConnectAgentPanel';
import { listCliHubTokens } from '@/lib/infrastructure/cli-auth';
import styles from '../Settings.module.css';

export const dynamic = 'force-dynamic';

export default async function ConnectAgentsSettingsPage() {
  let initialKeys: AgentKeySummary[] = [];
  try {
    const { userId } = await auth();
    if (userId) {
      initialKeys = await listCliHubTokens(userId);
    }
  } catch {
    initialKeys = [];
  }

  return (
    <DashboardPageShell
      maxWidth={824}
      padding="clamp(1rem, 3vw, 2rem)"
      topPadding="clamp(1rem, 3vw, 2rem)"
    >
      <div className={styles.page}>
        <header className={styles.header}>
          <Link href="/dashboard/settings" className={styles.backLink}>
            <ArrowLeft size={14} aria-hidden="true" />
            Back to settings
          </Link>
          <h1 className={styles.title}>
            Connect External Agents<span aria-hidden="true">.</span>
          </h1>
          <p className={styles.intro}>
            Give Claude Code, Cursor, Codex, Windsurf, Hermes, or any MCP-compatible agent on your computer scoped access to manage your Hivra computers and Custom Services.
          </p>
        </header>

        <ConnectAgentPanel initialKeys={initialKeys} />
      </div>
    </DashboardPageShell>
  );
}
