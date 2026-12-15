import type { AdminIntegrationDelivery } from '@portal/schemas';
import type { BadgeProps } from '@portal/ui';

type Variant = NonNullable<BadgeProps['variant']>;
type Delivery = Pick<AdminIntegrationDelivery, 'status' | 'reason' | 'attempts' | 'last_step' | 'last_status' | 'last_error'>;

export const DELIVERY_STATUSES: Array<{ value: AdminIntegrationDelivery['status']; label: string }> = [
  { value: 'pending', label: 'Waiting' },
  { value: 'sent', label: 'Sent' },
  { value: 'failed', label: 'Failed' },
  { value: 'ambiguous', label: 'Several matches' },
  { value: 'skipped', label: 'Skipped' },
];

export function deliveryStatusLabel(status: string): string {
  return DELIVERY_STATUSES.find((s) => s.value === status)?.label ?? status;
}

export function deliveryStatusVariant(status: string): Variant {
  switch (status) {
    case 'sent':
      return 'success';
    case 'failed':
      return 'danger';
    case 'ambiguous':
      return 'warning';
    case 'pending':
      return 'info';
    default:
      return 'outline';
  }
}

const REASONS: Record<string, string> = {
  unavailable: 'Will be tried again',
  needs_reconnect: 'Waiting for the customer to reconnect',
  gave_up: 'Gave up after the last try',
  expired: 'Dropped after 7 days unsent',
  switched_off: 'The automation was switched off',
  not_in_plan: 'The plan no longer includes integrations',
  not_available: 'The workspace’s flag is off',
  not_connected: 'The app was disconnected',
  lead_gone: 'The lead was deleted or merged',
  several_by_email: 'Several contacts share the lead’s email',
  several_by_phone: 'Several contacts share the lead’s phone number',
};

/** Why a row waits or how it settled, in words. A reason this build does not know is shown as stored. */
export function deliveryReasonText(row: Pick<Delivery, 'reason'>): string | null {
  if (!row.reason) return null;
  const refused = /^rejected_(\d{3})$/.exec(row.reason);
  if (refused) return `The app refused it (HTTP ${refused[1]})`;
  return REASONS[row.reason] ?? row.reason;
}

const STEPS: Record<string, string> = {
  refresh: 'Access token',
  'token open': 'Stored token',
  'token store': 'Stored token',
  search: 'Contact search',
  create: 'Contact create',
  update: 'Contact update',
  property: 'Property setup',
  'property group': 'Property setup',
  internal: 'Our own error',
};

/** What the last failed try met, as "Contact search · HTTP 403 · MISSING_SCOPES". Null when no try has failed. */
export function failedTryText(row: Pick<Delivery, 'last_step' | 'last_status' | 'last_error'>): string | null {
  const parts = [row.last_step ? (STEPS[row.last_step] ?? row.last_step) : null, row.last_status === null ? (row.last_step || row.last_error ? 'no answer' : null) : `HTTP ${row.last_status}`, row.last_error];
  // A dropped connection has no status and its own word (`timeout`, `ECONNRESET`): "no answer" then says nothing more.
  const shown = parts.filter((part, i) => part && !(i === 1 && part === 'no answer' && row.last_error));
  return shown.length ? shown.join(' · ') : null;
}
