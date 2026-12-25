'use client';

import { useTranslations } from 'next-intl';
import { testCreditsNote } from '@/src/dashboard/wallet-view';
import { formatCreditsValue } from '@/src/lib/format';

/**
 * The line under a balance that holds free-trial credits (ADR 0059): they pay for browser
 * test calls only, so a balance of 170 with 20 of them covers 150 credits of real use.
 * Renders nothing for a wallet with no trial credits left.
 */
export function TestCreditsNote({ wallet, className }: { wallet: { balance: number; test_credits?: number | null }; className?: string }) {
  const t = useTranslations('shell.testCredits');
  const note = testCreditsNote(wallet);
  if (!note) return null;
  return (
    <p className={className} data-testid="test-credits-note">
      {note.kind === 'all' ? t('all') : t('part', { credits: formatCreditsValue(note.credits) })}
    </p>
  );
}
