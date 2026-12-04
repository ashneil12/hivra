'use client';

import { ShieldCheck } from 'lucide-react';

export function BankrTrustFooter({ withdrawable = false, note }: { withdrawable?: boolean; note?: string }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        marginTop: 8,
        paddingTop: 10,
        borderTop: '1px solid var(--hg-stroke)',
      }}
    >
      <ShieldCheck size={11} style={{ opacity: 0.55, color: 'var(--ink-black)' }} />
      <span
        className="mono"
        style={{
          fontSize: 9,
          textTransform: 'uppercase',
          letterSpacing: '0.16em',
          fontWeight: 700,
          opacity: 0.55,
          color: 'var(--ink-black)',
        }}
      >
        Powered by{' '}
        <a
          href="https://bankr.bot"
          target="_blank"
          rel="noopener noreferrer"
          // Vertical padding on an inline link grows its hit area to 44px
          // without changing the line's layout.
          style={{ color: 'var(--gold-leaf)', textDecoration: 'none', letterSpacing: '0.16em', padding: '16px 0.35rem' }}
        >
          Bankr
        </a>
        {' · '}
        {note ?? (withdrawable ? 'your wallet · withdraw any time' : 'payment address on Base')}
      </span>
    </div>
  );
}
