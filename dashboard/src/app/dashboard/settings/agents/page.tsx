import Link from 'next/link';
import { headers } from 'next/headers';
import { auth } from '@clerk/nextjs/server';
import { ArrowLeft } from 'lucide-react';
import { DashboardPageShell } from '@/components/layout/DashboardPageShell';
import { ConnectAgentPanel, type AgentKeySummary } from '@/components/agents/ConnectAgentPanel';
import { listCliHubTokens } from '@/lib/infrastructure/cli-auth';
import styles from '../Settings.module.css';

export const dynamic = 'force-dynamic';

async function resolveMcpEndpointUrl(): Promise<string> {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      return `${new URL(configured).origin}/api/cli/mcp`;
    } catch {
      // Fall through to request headers.
    }
  }
  const h = await headers();
  const host = (h.get('x-forwarded-host') || h.get('host') || '').split(',')[0]?.trim();
  const proto = (h.get('x-forwarded-proto') || 'https').split(',')[0]?.trim() || 'https';
  if (host) {
    return `${proto}://${host}/api/cli/mcp`;
  }
  return 'https://hivra.cloud/api/cli/mcp';
}

export default async function ConnectAgentsSettingsPage() {
  let initialKeys: AgentKeySummary[] = [];
  const [mcpUrl, authResult] = await Promise.all([
    resolveMcpEndpointUrl(),
    auth().catch(() => ({ userId: null })),
  ]);
  if (authResult.userId) {
    try {
      initialKeys = await listCliHubTokens(authResult.userId);
    } catch {
      initialKeys = [];
    }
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
            Give Claude Code, Cursor, Codex, OpenCode, Windsurf, Hermes, or any MCP-compatible agent on your computer scoped access to manage your Hivra computers and Custom Services.
          </p>
        </header>

        <ConnectAgentPanel initialKeys={initialKeys} initialMcpUrl={mcpUrl} />
      </div>
    </DashboardPageShell>
  );
}
