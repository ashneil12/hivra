import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { DashboardPageShell } from '@/components/layout/DashboardPageShell';
import { ConnectAgentPanel } from '@/components/agents/ConnectAgentPanel';
import styles from '../Settings.module.css';

export default function ConnectAgentsSettingsPage() {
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

        <ConnectAgentPanel />
      </div>
    </DashboardPageShell>
  );
}
