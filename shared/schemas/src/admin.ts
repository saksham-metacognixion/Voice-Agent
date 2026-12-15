import { z } from 'zod';
import { agentStatus, agentTier, memberRole, planTier, reasonCode, staffRole } from './enums.js';
import { isoDateTime, paginationQuery, uuid } from './common.js';
import { pricingConfig } from './pricing.js';
import { currencyCode, currencyRounding, fxRateText, fxSource, roundingMode } from './currency.js';
import { phoneNumberStatus } from './numbers.js';
import { callSummary } from './calls.js';
import { jobStatus } from './agents.js';
import { ledgerEntryResponse, purchaseStatus } from './wallet.js';
import { isTimeZone } from './business-hours.js';
import { assignableRole, countryCode } from './workspaces.js';
import { callerIdVia, kycDetails, kycStatus } from './outbound.js';
import { INTEGRATION_DELIVERY_STATUSES, automationId, integrationConnectionStatus, integrationEvent, integrationProvider } from './integrations.js';

/*
 * Admin console (admin spec §4, §9 — D12). Every shape a staff route reads or answers
 * with. Staff routes live under `/admin/*`, are verified against the staff tenant only,
 * and never return a Prisma row as-is: the fields here are the contract, chosen so an
 * ops person can run the business without a database client and nothing here leaks a
 * secret (no SIP passwords, no provider keys, no raw Stripe objects).
 */

// ---------------------------------------------------------------------------- me

/** admin §2.2 — what a role may do, from `staff_role_limits`. Read by the shell for permission-aware actions. */
export const staffLimits = z.object({
  credit_adjust_max_per_action: z.number().nullable(),
  credit_adjust_max_per_day: z.number().nullable(),
  refund_max_cents: z.number().int().nullable(),
  can_listen_recordings: z.boolean(),
  can_change_plan: z.boolean(),
  can_pause_tenant: z.boolean(),
  can_edit_pricing_draft: z.boolean(),
  can_publish_pricing: z.boolean(),
  can_edit_agent_stack: z.boolean(),
  can_publish_agent_stack: z.boolean(),
  can_manage_flags: z.boolean(),
  can_view_as_customer: z.boolean(),
  can_act_as_customer: z.boolean(),
  can_delete_customer_data: z.boolean(),
  can_manage_staff: z.boolean(),
  can_export: z.boolean(),
});
export type StaffLimits = z.infer<typeof staffLimits>;

/** GET /admin/me — the signed-in staff member, their role and its limits. */
export const staffMeResponse = z.object({
  id: uuid,
  email: z.string(),
  name: z.string().nullable(),
  role: staffRole,
  limits: staffLimits,
  /** Open view-as sessions this person started (admin §7.4), for the banner. */
  impersonations: z.array(z.lazy(() => impersonationResponse)),
});
export type StaffMeResponse = z.infer<typeof staffMeResponse>;

// ---------------------------------------------------------------------------- KPIs (SA1, Appendix A)

export const adminRange = z.enum(['7d', '30d', '90d']);
export type AdminRange = z.infer<typeof adminRange>;

export const adminKpisQuery = z.object({ range: adminRange.default('30d') });
export type AdminKpisQuery = z.infer<typeof adminKpisQuery>;

export const kpiDay = z.object({
  /** YYYY-MM-DD, UTC. */
  day: z.string(),
  calls: z.number().int(),
  credits_used: z.number(),
  signups: z.number().int(),
  /** Every currency's cents added together. Only meaningful while one currency sells; charts read `sales_by_currency`. */
  sales_cents: z.number().int(),
  /** The day's paid sales per currency. Amounts in different currencies are never one figure. */
  sales_by_currency: z.array(z.object({ currency: z.string(), cents: z.number().int() })).default([]),
});

export const adminKpisResponse = z.object({
  range: adminRange,
  from: isoDateTime,
  to: isoDateTime,
  customers: z.object({
    total: z.number().int(),
    /** ≥ 1 connected call or paid purchase in the trailing 30 days (Appendix A). */
    active: z.number().int(),
    onboarding: z.number().int(),
    paused: z.number().int(),
    /** Balance ≤ 0 for more than three days (SA2 "At risk"). */
    at_risk: z.number().int(),
    new_in_range: z.number().int(),
  }),
  agents: z.object({ live: z.number().int(), draft: z.number().int(), paused: z.number().int() }),
  numbers: z.object({
    active: z.number().int(),
    provisioning: z.number().int(),
    released_in_range: z.number().int(),
  }),
  /** Σ paid purchases in range, by currency (cents), and pack counts. */
  credit_sales: z.object({
    by_currency: z.array(
      z.object({
        currency: z.string(),
        amount_cents: z.number().int(),
        purchases: z.number().int(),
      }),
    ),
    by_pack: z.array(
      z.object({ pack_id: z.string(), purchases: z.number().int(), credits: z.number().int() }),
    ),
  }),
  credits_used: z.object({
    total: z.number(),
    standard: z.number(),
    premium: z.number(),
    test: z.number(),
  }),
  calls: z.object({
    connected: z.number().int(),
    declined: z.number().int(),
    declined_by_reason: z.record(z.number().int()),
    minutes: z.number(),
  }),
  wallet: z.object({
    /** Σ unexpired `credit_lots.credits_remaining` — the deferred liability in credits. */
    outstanding_credits: z.number(),
    expired_in_range: z.number(),
  }),
  /** `allowance` is null when no platform limit is set (`CONCURRENCY_PLATFORM_LIMIT`) — never a 0 to divide by. */
  concurrency: z.object({ live: z.number().int().nullable(), allowance: z.number().int().nullable() }),
  knowledge: z.object({ bases: z.number().int() }),
  /** SA1 "needs attention" — links into SA12 / SA2. */
  attention: z.object({
    failed_jobs_24h: z.number().int(),
    unprocessed_webhooks: z.number().int(),
    overdue_rentals: z.number().int(),
    open_alerts: z.number().int(),
    pending_purchases: z.number().int(),
    /** D13: `activate-agent` jobs that failed in the last 24 h (SA7 provisioning queue). */
    failed_activations_24h: z.number().int(),
    /** D13: auto top-ups abandoned in the last 24 h (SA9 failed top-ups). */
    failed_topups_24h: z.number().int(),
    /** D13: paid workspaces older than 7 days that never finished the wizard, not paused. */
    onboarding_stuck: z.number().int(),
  }),
  series: z.array(kpiDay),
});
export type AdminKpisResponse = z.infer<typeof adminKpisResponse>;

export const funnelStep = z.object({ key: z.string(), label: z.string(), count: z.number().int() });

/** GET /admin/kpis/funnel — sign-up → live, cohort = tenants created in range. */
export const adminFunnelResponse = z.object({
  range: adminRange,
  cohort_size: z.number().int(),
  steps: z.array(funnelStep),
  /** Tenants that paid ÷ tenants that signed up (Appendix A "Activation rate"). */
  activation_rate: z.number().nullable(),
  /** Median minutes sign-up → onboarding_completed_at (Appendix A "Time to live"). */
  median_minutes_to_live: z.number().nullable(),
  /** Where the unfinished ones are stuck: onboarding_step → count. */
  stuck_by_step: z.array(z.object({ step: z.number().int(), count: z.number().int() })),
});
export type AdminFunnelResponse = z.infer<typeof adminFunnelResponse>;

// ---------------------------------------------------------------------------- customers (SA2)

export const adminCustomerStatus = z.enum(['active', 'onboarding', 'paused', 'at_risk', 'churned']);
export type AdminCustomerStatus = z.infer<typeof adminCustomerStatus>;

export const adminCustomersQuery = paginationQuery.extend({
  q: z.string().trim().min(1).max(120).optional(),
  plan: planTier.optional(),
  status: adminCustomerStatus.optional(),
  country: z.string().length(2).optional(),
  sort: z.enum(['created_at', 'name', 'balance', 'last_activity']).default('created_at'),
  order: z.enum(['asc', 'desc']).default('desc'),
});
export type AdminCustomersQuery = z.infer<typeof adminCustomersQuery>;

export const adminCustomerSummary = z.object({
  id: uuid,
  name: z.string(),
  country: z.string(),
  plan_tier: planTier,
  status: adminCustomerStatus,
  paused_reason: z.string().nullable(),
  onboarding_step: z.number().int(),
  onboarding_completed_at: isoDateTime.nullable(),
  balance: z.number(),
  last_pack_credits: z.number().nullable(),
  usage_30d: z.number(),
  agents_live: z.number().int(),
  agents_total: z.number().int(),
  numbers_active: z.number().int(),
  owner_email: z.string().nullable(),
  last_activity_at: isoDateTime.nullable(),
  flags: z.array(z.string()),
  custom_deal: z.boolean(),
  created_at: isoDateTime,
});
export type AdminCustomerSummary = z.infer<typeof adminCustomerSummary>;

export const adminOverrides = z.object({
  concurrency_cap: z.number().int().nullable(),
  kb_allowance: z.number().int().nullable(),
  max_agents: z.number().int().nullable(),
  max_numbers: z.number().int().nullable(),
  reason: z.string().nullable(),
  updated_at: isoDateTime.nullable(),
});

/** GET /admin/customers/:id — the SA2 header and Overview tab. */
export const adminCustomerDetail = adminCustomerSummary.extend({
  timezone: z.string(),
  website: z.string().nullable(),
  concurrency_cap: z.number().int(),
  kb_allowance: z.number().int(),
  stripe_customer_id: z.string().nullable(),
  /** ADR 0049: the currency the workspace is charged in, and whether a paid purchase has locked it for the customer. */
  currency: currencyCode.default('USD'),
  currency_locked: z.boolean().default(false),
  paused_at: isoDateTime.nullable(),
  auto_topup_enabled: z.boolean(),
  members: z.number().int(),
  calls_30d: z.number().int(),
  purchases_paid: z.number().int(),
  /** Paid purchases in the workspace's current currency only. Other currencies are in `lifetime_sales`. */
  lifetime_sales_cents: z.number().int(),
  /**
   * Paid purchases per currency they were charged in (ADR 0049). A workspace staff moved to
   * another currency has sales in both, and two currencies are never added together.
   */
  lifetime_sales: z.array(z.object({ currency: currencyCode, amount_cents: z.number().int() })).default([]),
  overrides: adminOverrides.nullable(),
  open_alerts: z.number().int(),
  /** Open impersonation sessions on this workspace, any staff member. */
  impersonations_open: z.number().int(),
});
export type AdminCustomerDetail = z.infer<typeof adminCustomerDetail>;

export const adminMemberResponse = z.object({
  id: uuid,
  user_id: uuid,
  email: z.string(),
  name: z.string().nullable(),
  role: memberRole,
  mfa_enabled: z.boolean(),
  locked_at: isoDateTime.nullable(),
  joined_at: isoDateTime,
});
export type AdminMemberResponse = z.infer<typeof adminMemberResponse>;

export const adminCustomerWallet = z.object({
  balance: z.number(),
  last_pack_credits: z.number().nullable(),
  lots: z.array(
    z.object({
      id: uuid,
      purchase_id: uuid.nullable(),
      credits_total: z.number(),
      credits_remaining: z.number(),
      expires_at: isoDateTime,
      created_at: isoDateTime,
    }),
  ),
  ledger: z.array(ledgerEntryResponse),
  ledger_next_cursor: z.string().nullable(),
  adjustments: z.array(
    z.object({
      id: uuid,
      ledger_id: uuid,
      delta: z.number(),
      reason_code: reasonCode,
      note: z.string().nullable(),
      customer_text: z.string().nullable(),
      staff_email: z.string().nullable(),
      created_at: isoDateTime,
    }),
  ),
});
export type AdminCustomerWallet = z.infer<typeof adminCustomerWallet>;

export const adminPurchaseResponse = z.object({
  id: uuid,
  tenant_id: uuid,
  pack_id: z.string().nullable(),
  amount_cents: z.number().int(),
  currency: z.string(),
  /** ADR 0049: the published price the amount was converted from and the rate used; all null when it was charged at the published price. */
  base_amount_cents: z.number().int().nullable().default(null),
  base_currency: z.string().nullable().default(null),
  fx_rate: z.string().nullable().default(null),
  fx_rate_date: z.string().nullable().default(null),
  credits: z.number().int(),
  status: purchaseStatus,
  is_auto_topup: z.boolean(),
  failure_reason: z.string().nullable(),
  stripe_session_id: z.string().nullable(),
  stripe_payment_intent: z.string().nullable(),
  invoice_url: z.string().nullable(),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});
export type AdminPurchaseResponse = z.infer<typeof adminPurchaseResponse>;

export const adminAgentResponse = z.object({
  id: uuid,
  tenant_id: uuid,
  tenant_name: z.string(),
  name: z.string(),
  template_id: z.string().nullable(),
  industry: z.string().nullable(),
  tier: agentTier,
  status: agentStatus,
  draft_version: z.number().int().nullable(),
  published_version: z.number().int().nullable(),
  numbers: z.array(z.object({ id: uuid, e164: z.string().nullable(), status: phoneNumberStatus })),
  knowledge_sources: z.number().int(),
  calls_7d: z.number().int(),
  deleted_at: isoDateTime.nullable(),
  created_at: isoDateTime,
});
export type AdminAgentResponse = z.infer<typeof adminAgentResponse>;

export const adminNumberResponse = z.object({
  id: uuid,
  tenant_id: uuid,
  tenant_name: z.string(),
  agent_id: uuid.nullable(),
  agent_name: z.string().nullable(),
  e164: z.string().nullable(),
  type: z.string(),
  status: phoneNumberStatus,
  paused_at: isoDateTime.nullable(),
  /** QA-104: the staff pause, apart from the customer's own switch (`paused_at`). */
  staff_paused_at: isoDateTime.nullable().default(null),
  staff_paused_reason: z.string().nullable().default(null),
  staff_paused_ticket_id: z.number().int().nullable().default(null),
  forwarding_status: z.string().nullable(),
  rental_credits: z.number().int(),
  next_rental_at: isoDateTime.nullable(),
  rental_overdue_since: isoDateTime.nullable(),
  error: z.string().nullable(),
  calls_7d: z.number().int(),
  /** D18: may be shown as an outbound caller ID. Defaulted so an older console still parses. */
  caller_id_verified: z.boolean().default(false),
  caller_id_verified_via: callerIdVia.nullable().default(null),
  created_at: isoDateTime,
});
export type AdminNumberResponse = z.infer<typeof adminNumberResponse>;

/** POST /admin/numbers/:id/resync — the number, and whether the platform binding had drifted. */
export const adminNumberResyncResponse = adminNumberResponse.extend({ updated: z.boolean() });
export type AdminNumberResyncResponse = z.infer<typeof adminNumberResyncResponse>;

export const adminNumbersQuery = paginationQuery.extend({
  q: z.string().trim().min(1).max(60).optional(),
  status: phoneNumberStatus.optional(),
  tenant_id: uuid.optional(),
  /** `true`: only numbers with an unpaid rental (SA1 "Overdue number rentals" links here). */
  rental_overdue: z.enum(['true', 'false']).optional(),
});
export type AdminNumbersQuery = z.infer<typeof adminNumbersQuery>;

export const adminAgentsQuery = paginationQuery.extend({
  q: z.string().trim().min(1).max(60).optional(),
  status: agentStatus.optional(),
  tenant_id: uuid.optional(),
});
export type AdminAgentsQuery = z.infer<typeof adminAgentsQuery>;

export const adminCallsQuery = paginationQuery.extend({
  tenant_id: uuid.optional(),
  status: z.enum(['registered', 'in_progress', 'ended', 'analyzed', 'missed']).optional(),
  q: z.string().trim().min(1).max(80).optional(),
  /** Only calls staff flagged (admin §9 call flag). */
  flagged: z.enum(['true', 'false']).optional(),
});
export type AdminCallsQuery = z.infer<typeof adminCallsQuery>;

/** Staff see the customer's row plus who it belongs to; never the transcript in a list. */
export const adminCallResponse = callSummary.extend({
  tenant_id: uuid,
  tenant_name: z.string(),
  agent_name: z.string().nullable(),
  retell_cost_cents: z.number().int().nullable(),
  /** Staff flagged the call for a second look, with this note (admin §9). */
  flagged_at: isoDateTime.nullable(),
  flag_note: z.string().nullable(),
  /** Credits staff refunded for this call, once (`refund-call-…` adjustment), else null. */
  refunded_credits: z.number().nullable(),
});
export type AdminCallResponse = z.infer<typeof adminCallResponse>;

/** Every customer-affecting staff write carries a reason (admin §10, Appendix B). */
/** The longest note a staff reason accepts; the console's textarea reads the same number (QA-050). */
export const STAFF_NOTE_MAX = 1000;
/** View-as notes are shorter: they are shown on the customer-side banner record. */
export const IMPERSONATE_NOTE_MAX = 500;
/** Pricing publish and rollback notes; the console's dialogs read the same number (QA-053). */
export const PRICING_NOTE_MAX = 500;

/** The reason fields, for a request that carries its own payload beside them. */
const staffActionFields = {
  reason_code: reasonCode,
  note: z.string().trim().min(1).max(STAFF_NOTE_MAX).optional(),
  ticket_id: z.number().int().positive().optional(),
};
const noteWithOther = (v: { reason_code: string; note?: string }): boolean =>
  v.reason_code !== 'other' || Boolean(v.note);
const noteWithOtherIssue = { message: 'A note is required with reason "other".', path: ['note'] };

export const staffActionRequest = z.object(staffActionFields).refine(noteWithOther, noteWithOtherIssue);
export type StaffActionRequest = z.infer<typeof staffActionRequest>;

/**
 * PATCH /admin/customers/:id — SA2 "Edit profile" (admin §9). The fields a customer
 * cannot fix alone or asks support to: name, country, timezone, website. Plan, caps and
 * credits have their own routes; at least one field must change.
 */
export const adminCustomerUpdateRequest = z
  .object({
    ...staffActionFields,
    name: z.string().trim().min(2).max(80).optional(),
    country: countryCode.optional(),
    timezone: z.string().min(1).max(64).refine(isTimeZone, 'Not a time zone we recognise').optional(),
    website: z.string().url().max(300).nullable().optional(),
  })
  .refine(noteWithOther, noteWithOtherIssue)
  .refine(
    (v) => v.name !== undefined || v.country !== undefined || v.timezone !== undefined || v.website !== undefined,
    { message: 'Change at least one field.', path: ['name'] },
  );
export type AdminCustomerUpdateRequest = z.infer<typeof adminCustomerUpdateRequest>;

/** GET /admin/customers/:id/kyc — D18 business verification, as submitted (ADR 0031 §1). */
export const adminKycResponse = z.object({
  tenant_id: uuid,
  tenant_name: z.string(),
  status: kycStatus,
  submitted_at: isoDateTime.nullable(),
  decided_at: isoDateTime.nullable(),
  reason: z.string().nullable(),
  details: kycDetails.nullable(),
});
export type AdminKycResponse = z.infer<typeof adminKycResponse>;

/**
 * POST /admin/customers/:id/kyc — staff approve or reject the submission. A rejection
 * carries the sentence the customer reads (`customer_reason`); the audit note stays ours.
 * `verified` may also be withdrawn later with `rejected`, which stops outbound at once.
 */
export const adminKycDecisionRequest = z
  .object({
    ...staffActionFields,
    decision: z.enum(['verified', 'rejected']),
    customer_reason: z.string().trim().min(1).max(300).optional(),
  })
  .refine(noteWithOther, noteWithOtherIssue)
  .refine((v) => v.decision !== 'rejected' || Boolean(v.customer_reason), {
    message: 'Tell the customer why.',
    path: ['customer_reason'],
  });
export type AdminKycDecisionRequest = z.infer<typeof adminKycDecisionRequest>;

/**
 * POST /admin/numbers/:id/caller-id — D18: confirm a SIP import is the customer's to show as
 * a caller ID (an LOA or a bill seen by staff), or revoke any number's (spam complaints).
 */
export const adminCallerIdRequest = z
  .object({ ...staffActionFields, verified: z.boolean() })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminCallerIdRequest = z.infer<typeof adminCallerIdRequest>;

/**
 * PATCH /admin/customers/:id/members/:mid — a member's role, as the customer's own
 * PATCH /members/:id: admin, editor or viewer. The owner is never changed here; ownership
 * moves only by the owner's transfer (§6.1).
 */
export const adminMemberUpdateRequest = z
  .object({ ...staffActionFields, role: assignableRole })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminMemberUpdateRequest = z.infer<typeof adminMemberUpdateRequest>;

const overrideCap = z.number().int().min(0).max(10_000).nullable();

/**
 * PUT /admin/customers/:id/overrides — SA2 per-customer caps (admin §4 SA2, §5.3: tier
 * defaults ∘ tenant overrides). The whole set is replaced: a cap sent as `null` (or left
 * out) falls back to the plan's. The reason is required — a custom deal is a commercial
 * decision — and it becomes `tenant_overrides.reason`.
 */
export const adminOverridesRequest = z
  .object({
    ...staffActionFields,
    concurrency_cap: overrideCap.default(null),
    kb_allowance: overrideCap.default(null),
    max_agents: overrideCap.default(null),
    max_numbers: overrideCap.default(null),
  })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminOverridesRequest = z.infer<typeof adminOverridesRequest>;

/**
 * POST /admin/calls/:id/refund — give back what the call cost (both legs of a transferred
 * call), once per call however many tickets or screens ask: the same adjustment the SA4
 * `refund_call` macro makes, under the same key.
 */
export const adminCallRefundRequest = z
  .object({ ...staffActionFields, customer_text: z.string().trim().min(1).max(200).optional() })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminCallRefundRequest = z.infer<typeof adminCallRefundRequest>;

/** POST /admin/calls/:id/flag — set or clear the flag. Flagging says why: the note is required. */
export const adminCallFlagRequest = z
  .object({ ...staffActionFields, flagged: z.boolean() })
  .refine(noteWithOther, noteWithOtherIssue)
  .refine((v) => !v.flagged || Boolean(v.note), { message: 'Say why the call is flagged.', path: ['note'] });
export type AdminCallFlagRequest = z.infer<typeof adminCallFlagRequest>;

// ---------------------------------------------------------------------------- platform settings (admin §9 `PUT /admin/settings`)

/**
 * The platform knobs that were environment variables. A key set from the console wins over
 * its env var; a key never set falls back to it, then to the default.
 */
export const platformSettings = z.object({
  /** The voice platform's concurrent-call allowance for our account; null = not monitored. */
  concurrency_platform_limit: z.number().int().min(1).max(100_000).nullable(),
  /** Share of a concurrency cap (a workspace's, or the platform allowance) that raises the alert. */
  concurrency_alert_pct: z.number().int().min(1).max(100),
  /** Nightly reconciliation alerts above this drift. */
  reconcile_drift_threshold_pct: z.number().min(0).max(100),
  /** ADR 0049: where the USD/CAD rate is read from. One source today; a setting so a second needs no schema change. */
  fx_source: fxSource,
  /** Hours between successful exchange-rate refreshes. 24 = once a day. */
  fx_refresh_interval_hours: z.number().int().min(1).max(168),
  /** The newest stored rate is "stale" (ops alerted, still used) once its business day is this many days old. */
  fx_stale_after_days: z.number().int().min(1).max(30),
  /** A new rate further than this many percent from the last stored one is refused and ops alerted: a misprint must not reprice every pack. */
  fx_max_move_pct: z.number().int().min(1).max(50),
  /** A converted CAD price is rounded to a multiple of this many cents. 100 = a whole dollar. */
  cad_rounding_step_cents: currencyRounding.shape.step_cents,
  cad_rounding_mode: roundingMode,
  /**
   * D17 "Call my phone": countries a test call may ring beyond the calling number's and the
   * workspace's own, when the number is typed with its country code. Empty = none. Staff-only
   * because the minutes to another country cost several times a domestic call (ADR 0029 addendum).
   */
  test_call_extra_countries: z.array(countryCode).max(20),
});
export type PlatformSettings = z.infer<typeof platformSettings>;
export const platformSettingKey = platformSettings.keyof();
export type PlatformSettingKey = z.infer<typeof platformSettingKey>;

export const adminSettingsResponse = z.object({
  settings: platformSettings,
  /** Where each value comes from: set in the console, an environment variable, or the default. */
  source: z.record(platformSettingKey, z.enum(['console', 'env', 'default'])),
  updated_at: isoDateTime.nullable(),
  updated_by_email: z.string().nullable(),
});
export type AdminSettingsResponse = z.infer<typeof adminSettingsResponse>;

/** PUT /admin/settings — the keys sent are set; `reset` puts keys back on their env var / default. */
export const adminSettingsUpdateRequest = z
  .object({ ...staffActionFields, ...platformSettings.partial().shape, reset: z.array(platformSettingKey).max(Object.keys(platformSettings.shape).length).optional() })
  .refine(noteWithOther, noteWithOtherIssue)
  .refine(
    (v) => Object.keys(platformSettings.shape).some((k) => v[k as PlatformSettingKey] !== undefined) || Boolean(v.reset?.length),
    { message: 'Change at least one setting.', path: ['concurrency_platform_limit'] },
  );
export type AdminSettingsUpdateRequest = z.infer<typeof adminSettingsUpdateRequest>;

/** PUT /admin/concurrency/allowance — the one setting the Concurrency tab edits in place. */
export const adminConcurrencyAllowanceRequest = z
  .object({ ...staffActionFields, allowance: platformSettings.shape.concurrency_platform_limit })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminConcurrencyAllowanceRequest = z.infer<typeof adminConcurrencyAllowanceRequest>;

// ---------------------------------------------------------------------------- currencies and the exchange rate (ADR 0049)

/** PUT /admin/customers/:id/currency — a staff change of the workspace currency, with a reason like every customer-affecting write. */
export const adminCustomerCurrencyRequest = z
  .object({ ...staffActionFields, currency: currencyCode })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminCustomerCurrencyRequest = z.infer<typeof adminCustomerCurrencyRequest>;

/** One stored rate: units of `quote_currency` per one `base_currency`, for one business day. */
export const exchangeRateResponse = z.object({
  id: uuid,
  base_currency: currencyCode,
  quote_currency: currencyCode,
  rate: fxRateText,
  observed_on: z.string(),
  source: z.string(),
  series: z.string(),
  /** When this row was first stored, and the last successful refresh that still found it the newest. */
  fetched_at: isoDateTime,
  confirmed_at: isoDateTime,
});
export type ExchangeRateResponse = z.infer<typeof exchangeRateResponse>;

/** GET /admin/pricing/fx — what SA5 shows beside the packs: base and derived prices, the rate in force and how it is configured. */
export const adminFxResponse = z.object({
  base_currency: currencyCode,
  quote_currency: currencyCode,
  /** The rate prices are converted with now; null until the first successful refresh. */
  in_force: exchangeRateResponse.extend({ age_days: z.number().int(), stale: z.boolean() }).nullable(),
  /** The last refresh that reached the source and read a rate, whether or not the rate was new. */
  last_refresh_at: isoDateTime.nullable(),
  next_refresh_due_at: isoDateTime.nullable(),
  settings: z.object({
    fx_source: fxSource,
    fx_refresh_interval_hours: z.number().int(),
    fx_stale_after_days: z.number().int(),
    rounding: currencyRounding,
  }),
  pricing_version: z.number().int(),
  packs: z.array(
    z.object({
      pack_id: z.string(),
      name: z.string(),
      active: z.boolean(),
      credits: z.number().int(),
      base_price_cents: z.number().int(),
      base_currency: currencyCode,
      /** The price in `quote_currency` at the rate in force; null while there is no rate, or for a pack not published in the base currency. */
      derived_price_cents: z.number().int().nullable(),
    }),
  ),
  /** Newest first, the last 30 business days stored. */
  history: z.array(exchangeRateResponse),
});
export type AdminFxResponse = z.infer<typeof adminFxResponse>;

/** POST /admin/pricing/fx/refresh — ask the source now. `failed` keeps the rate in force and says why. */
export const adminFxRefreshResponse = z.object({
  outcome: z.enum(['stored', 'unchanged', 'failed']),
  error: z.string().nullable(),
  fx: adminFxResponse,
});
export type AdminFxRefreshResponse = z.infer<typeof adminFxRefreshResponse>;

// ---------------------------------------------------------------------------- reconciliation (SA12, §14.2)

export const reconciliationStatus = z.enum(['ok', 'drift', 'partial', 'provider_error']);

export const adminReconciliationsQuery = paginationQuery.extend({ status: reconciliationStatus.optional() });
export type AdminReconciliationsQuery = z.infer<typeof adminReconciliationsQuery>;

/** One `reconciliation_runs` row: a UTC day of the platform's calls against ours. */
export const adminReconciliationRun = z.object({
  id: uuid,
  window_start: isoDateTime,
  window_end: isoDateTime,
  status: reconciliationStatus,
  provider_calls: z.number().int(),
  internal_calls: z.number().int(),
  matched_calls: z.number().int(),
  /** Platform calls we have no row for — each one never billed. First 50. */
  missing_ids: z.array(z.string()),
  missing_count: z.number().int(),
  /** Our calls the platform does not know in the window. First 50. */
  extra_ids: z.array(z.string()),
  extra_count: z.number().int(),
  provider_seconds: z.number().int(),
  internal_seconds: z.number().int(),
  drift_pct: z.number(),
  threshold_pct: z.number(),
  alerted_at: isoDateTime.nullable(),
  error: z.string().nullable(),
  updated_at: isoDateTime,
});
export type AdminReconciliationRun = z.infer<typeof adminReconciliationRun>;

/** POST /admin/reconciliations/run — one UTC day (default yesterday), never today or the future. */
export const adminReconciliationRunRequest = z
  .object({ ...staffActionFields, date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A day as YYYY-MM-DD').optional() })
  .refine(noteWithOther, noteWithOtherIssue);
export type AdminReconciliationRunRequest = z.infer<typeof adminReconciliationRunRequest>;

export const adminCreditAdjustRequest = z
  .object({
    /** Credits to add (positive) or remove (negative). Never zero. 2 dp. */
    delta: z
      .number()
      .refine((v) => v !== 0, 'Delta cannot be zero')
      .refine((v) => Math.abs(v) <= 1_000_000, 'Delta is out of range'),
    reason_code: reasonCode,
    note: z.string().trim().min(1).max(1000).optional(),
    /** Shown to the customer in D5 beside the ledger row. */
    customer_text: z.string().trim().min(1).max(200).optional(),
    ticket_id: z.number().int().positive().optional(),
    /**
     * One per intended adjustment (the console makes one when the dialog opens). A second
     * request with the same key — a double click, a retry after a timeout, a second tab —
     * answers the first adjustment instead of moving credits again. It becomes the adjustment id.
     */
    idempotency_key: uuid.optional(),
  })
  .refine((v) => v.reason_code !== 'other' || Boolean(v.note), {
    message: 'A note is required with reason "other".',
    path: ['note'],
  });
export type AdminCreditAdjustRequest = z.infer<typeof adminCreditAdjustRequest>;

export const adminCreditAdjustResponse = z.object({
  adjustment_id: uuid,
  ledger_id: uuid,
  delta: z.number(),
  balance_after: z.number(),
});
export type AdminCreditAdjustResponse = z.infer<typeof adminCreditAdjustResponse>;

export const adminTenantStatusResponse = z.object({
  id: uuid,
  paused: z.boolean(),
  paused_at: isoDateTime.nullable(),
  paused_reason: z.string().nullable(),
});
export type AdminTenantStatusResponse = z.infer<typeof adminTenantStatusResponse>;

// ---------------------------------------------------------------------------- users (SA3)

export const adminUsersQuery = paginationQuery.extend({
  q: z.string().trim().min(1).max(120).optional(),
  tenant_id: uuid.optional(),
});
export type AdminUsersQuery = z.infer<typeof adminUsersQuery>;

export const adminUserResponse = z.object({
  id: uuid,
  email: z.string(),
  name: z.string().nullable(),
  mfa_enabled: z.boolean(),
  /** From Auth0 when the Management API is configured; null when it is not reachable. */
  email_verified: z.boolean().nullable(),
  locked_at: isoDateTime.nullable(),
  locked_reason: z.string().nullable(),
  /** SA3 force logout / lock: tokens issued at or before this are refused by the API. */
  sessions_revoked_at: isoDateTime.nullable(),
  created_at: isoDateTime,
  memberships: z.array(z.object({ tenant_id: uuid, tenant_name: z.string(), role: memberRole })),
});
export type AdminUserResponse = z.infer<typeof adminUserResponse>;

export const adminUserActionResponse = z.object({
  user: adminUserResponse,
  /** `applied` = the identity provider was updated; `skipped` = no Management API configured (dev), local state only. */
  /** `failed` only on force logout: our own revocation held, the identity provider refused (see `provider_error`). */
  provider: z.enum(['applied', 'skipped', 'failed']),
  /** Force logout's failure, or a lock whose session revoke the provider refused (QA-042). */
  provider_error: z.string().nullable().optional(),
});
export type AdminUserActionResponse = z.infer<typeof adminUserActionResponse>;

// ---------------------------------------------------------------------------- jobs (SA12)

export const queueJobState = z.enum([
  'missing',
  'unknown',
  'completed',
  'failed',
  'delayed',
  'active',
  'waiting',
  'waiting-children',
  'prioritized',
]);

export const adminJobsQuery = paginationQuery.extend({
  status: jobStatus.optional(),
  type: z.string().trim().min(1).max(60).optional(),
  tenant_id: uuid.optional(),
});
export type AdminJobsQuery = z.infer<typeof adminJobsQuery>;

export const adminJobResponse = z.object({
  id: uuid,
  type: z.string(),
  status: jobStatus,
  tenant_id: uuid.nullable(),
  tenant_name: z.string().nullable(),
  agent_id: uuid.nullable(),
  created_at: isoDateTime,
  updated_at: isoDateTime,
  started_at: isoDateTime.nullable(),
  finished_at: isoDateTime.nullable(),
  /** Attempts made so far, from the queue when it still holds the job, else from the row. */
  attempts: z.number().int(),
  queue_state: queueJobState.nullable(),
  error: z.string().nullable(),
  customer_reason: z.string().nullable(),
  can_retry: z.boolean(),
  can_discard: z.boolean(),
  /** `steps_json`, staff-only. Bounded to what fits a detail panel. */
  steps: z.record(z.unknown()),
});
export type AdminJobResponse = z.infer<typeof adminJobResponse>;

// ---------------------------------------------------------------------------- webhooks (SA12)

export const webhookProcessingStatus = z.enum(['processed', 'pending', 'failed']);

export const adminWebhookEventsQuery = paginationQuery.extend({
  provider: z.enum(['retell', 'stripe', 'auth']).optional(),
  status: webhookProcessingStatus.optional(),
  q: z.string().trim().min(1).max(120).optional(),
  tenant_id: uuid.optional(),
});
export type AdminWebhookEventsQuery = z.infer<typeof adminWebhookEventsQuery>;

export const adminWebhookEventResponse = z.object({
  id: uuid,
  provider: z.string(),
  external_id: z.string(),
  event_type: z.string(),
  status: webhookProcessingStatus,
  tenant_id: uuid.nullable(),
  tenant_name: z.string().nullable(),
  received_at: isoDateTime,
  processed_at: isoDateTime.nullable(),
  error: z.string().nullable(),
  queue_state: queueJobState.nullable(),
  attempts: z.number().int().nullable(),
});
export type AdminWebhookEventResponse = z.infer<typeof adminWebhookEventResponse>;

export const adminWebhookEventDetail = adminWebhookEventResponse.extend({
  /**
   * The stored body. Staff-only; a Stripe event carries no card data and a Retell one no key.
   * Recording links, transcripts and the call summary are blanked unless the viewer's role
   * has `can_listen_recordings` (QA-033), and every view is audited (`webhook.payload_viewed`).
   */
  payload: z.unknown(),
  /** True when this viewer's copy had recording or transcript fields blanked. */
  payload_redacted: z.boolean(),
});
export type AdminWebhookEventDetail = z.infer<typeof adminWebhookEventDetail>;

export const adminWebhookReplayResponse = z.object({
  event: adminWebhookEventResponse,
  outcome: z.string(),
  reason: z.string().nullable(),
});
export type AdminWebhookReplayResponse = z.infer<typeof adminWebhookReplayResponse>;

// ---------------------------------------------------------------------------- flags and kill switches (SA12)

export const adminFeatureFlag = z.object({
  key: z.string(),
  description: z.string().nullable(),
  default_on: z.boolean(),
  rollout_pct: z.number().int().min(0).max(100),
  tenant_overrides: z.record(z.boolean()),
});
export type AdminFeatureFlag = z.infer<typeof adminFeatureFlag>;

/**
 * A feature-flag key: lower-case letters, digits and underscores, 2–64 characters. The
 * API refuses anything else and the console validates with the same pattern (QA-046).
 */
export const FLAG_KEY_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * A flag change moves what customers see, so it carries a reason like every other staff
 * write (admin Appendix B, QA-035): required, and a note required with `other`.
 */
export const adminUpsertFlagRequest = z
  .object({
    description: z.string().trim().max(300).nullable().optional(),
    default_on: z.boolean().optional(),
    rollout_pct: z.number().int().min(0).max(100).optional(),
    tenant_overrides: z.record(z.boolean()).optional(),
    reason_code: reasonCode,
    note: z.string().trim().min(1).max(500).optional(),
  })
  .refine((v) => v.reason_code !== 'other' || Boolean(v.note), {
    message: 'A note is required with reason "other".',
    path: ['note'],
  });
export type AdminUpsertFlagRequest = z.infer<typeof adminUpsertFlagRequest>;

export const adminKillSwitch = z.object({
  key: z.string(),
  description: z.string(),
  on: z.boolean(),
  /** `on` and not past `expires_at`. */
  active: z.boolean(),
  reason: z.string().nullable(),
  set_by: uuid.nullable(),
  set_by_email: z.string().nullable(),
  expires_at: isoDateTime.nullable(),
  updated_at: isoDateTime.nullable(),
});
export type AdminKillSwitch = z.infer<typeof adminKillSwitch>;

/**
 * Both directions carry an Appendix B reason code (every customer-affecting staff write
 * does; review, 28 Sep). `reason` is the free-text line shown on the SA12 card while the
 * switch is on; it defaults to the code and note.
 */
export const adminSetKillSwitchRequest = z
  .object({
    on: z.boolean(),
    reason_code: reasonCode,
    note: z.string().trim().min(1).max(1000).optional(),
    ticket_id: z.number().int().positive().optional(),
    reason: z.string().trim().min(1).max(300).optional(),
    expires_at: isoDateTime.nullable().optional(),
  })
  .refine((v) => v.reason_code !== 'other' || Boolean(v.note), {
    message: 'A note is required with reason "other".',
    path: ['note'],
  });
export type AdminSetKillSwitchRequest = z.infer<typeof adminSetKillSwitchRequest>;

export const adminFlagsResponse = z.object({
  flags: z.array(adminFeatureFlag),
  kill_switches: z.array(adminKillSwitch),
});
export type AdminFlagsResponse = z.infer<typeof adminFlagsResponse>;

// ---------------------------------------------------------------------------- pricing (SA5, admin §5)

export const stripeSyncStatus = z.enum(['pending', 'synced', 'skipped', 'failed']);

export const stripePriceRow = z.object({
  pack_id: z.string(),
  currency: z.string(),
  stripe_product_id: z.string(),
  stripe_price_id: z.string(),
  active: z.boolean(),
});

/** What happened to Stripe for one published version (admin §5.2 step 3). */
export const stripeSyncResult = z.object({
  status: stripeSyncStatus,
  synced_at: isoDateTime.nullable(),
  error: z.string().nullable(),
  prices: z.array(stripePriceRow),
});
export type StripeSyncResult = z.infer<typeof stripeSyncResult>;

export const adminPricingVersion = z.object({
  version: z.number().int(),
  published_at: isoDateTime.nullable(),
  effective_at: isoDateTime.nullable(),
  published_by: uuid.nullable(),
  published_by_email: z.string().nullable(),
  change_summary: z.string().nullable(),
  grandfather_mode: z.string().nullable(),
  /** In effect now: the newest version whose `effective_at` has passed. */
  is_current: z.boolean(),
  /** Published with a date that has not arrived yet. It can be cancelled until then. */
  is_scheduled: z.boolean().default(false),
  stripe_sync: stripeSyncResult,
  packs: z.number().int(),
});
export type AdminPricingVersion = z.infer<typeof adminPricingVersion>;

export const adminPricingVersionDetail = adminPricingVersion.extend({ config: pricingConfig });
export type AdminPricingVersionDetail = z.infer<typeof adminPricingVersionDetail>;

export const adminPricingDraftResponse = z.object({
  /** null when no draft exists: the editor starts from the current config. */
  id: uuid.nullable(),
  based_on_version: z.number().int().nullable(),
  current_version: z.number().int(),
  config: pricingConfig,
  edited_by: uuid.nullable(),
  edited_by_email: z.string().nullable(),
  updated_at: isoDateTime.nullable(),
});
export type AdminPricingDraftResponse = z.infer<typeof adminPricingDraftResponse>;

export const adminPricingDraftRequest = z.object({ config: pricingConfig });
export type AdminPricingDraftRequest = z.infer<typeof adminPricingDraftRequest>;

export const pricingChange = z.object({
  /** Dotted path, e.g. `rates.premium_per_min`, `packs.growth.price_cents`. */
  path: z.string(),
  before: z.unknown(),
  after: z.unknown(),
});

/** Margin per tier from the Retell cost inputs (admin §5.4, Appendix A). */
/**
 * One pack's margin for one tier (admin §5.4): what a minute earns at that pack's price per
 * credit against what it costs on the platform, priced from the itemised cost inputs and
 * the tier's current stack (ADR 0038). Every active pack is checked — the floor binds the
 * cheapest credit, not the dearest.
 */
export const pricingMargin = z.object({
  pack_id: z.string(),
  tier: agentTier,
  /** Cents the customer pays for one minute of this tier at this pack's price per credit. */
  revenue_cents_per_min: z.number(),
  /**
   * Platform cost of one minute of this tier on a bought number in the dearest country
   * listed, with a knowledge base in use; null when an input it needs is missing.
   */
  cost_cents_per_min: z.number().nullable(),
  margin_pct: z.number().nullable(),
  floor_pct: z.number().nullable(),
  below_floor: z.boolean(),
  /** The cost inputs this tier's stack needs and the table does not have, e.g. `llm:gpt-4.1`. */
  missing: z.array(z.string()).default([]),
});

export const stripePlannedAction = z.object({
  pack_id: z.string(),
  currency: z.string(),
  action: z.enum(['reuse', 'create', 'archive']),
  detail: z.string(),
});

export const adminPricingPreviewResponse = z.object({
  current_version: z.number().int(),
  next_version: z.number().int(),
  has_draft: z.boolean(),
  changes: z.array(pricingChange),
  packs: z.object({
    added: z.array(z.string()),
    /** Gone from the config altogether. Refused for a pack bought in the last 12 months. */
    removed: z.array(z.string()),
    /** Still in the config with Active switched off: no longer sold, never a removal. */
    deactivated: z.array(z.string()).default([]),
    changed: z.array(z.string()),
  }),
  margins: z.array(pricingMargin),
  stripe: z.array(stripePlannedAction),
  /** Every reason publish will refuse (admin §5.4): the margin ones a super admin may override, and the hard ones. */
  blockers: z.array(z.string()),
  /** The subset of `blockers` no override lifts (removing a pack bought in the last 12 months). */
  hard_blockers: z.array(z.string()).default([]),
  /** Versions published with a date still ahead. A newer publish replaces each from the moment it takes effect. */
  scheduled: z.array(z.object({ version: z.number().int(), effective_at: isoDateTime })).default([]),
  warnings: z.array(z.string()),
});
export type AdminPricingPreviewResponse = z.infer<typeof adminPricingPreviewResponse>;

/**
 * Publishing or rolling back pricing changes what every customer pays, so it carries a
 * reason like every other customer-affecting staff write (admin Appendix B, QA-039).
 */
export const adminPricingPublishRequest = z
  .object({
    effective_at: isoDateTime.optional(),
    grandfather_mode: z
      .enum(['keep_until_next_purchase', 'apply_now'])
      .default('keep_until_next_purchase'),
    change_summary: z.string().trim().min(1).max(500).optional(),
    /** Publish past a margin-floor blocker (super admin, with a note). */
    override_margin: z.boolean().default(false),
    reason_code: reasonCode,
    note: z.string().trim().min(1).max(PRICING_NOTE_MAX).optional(),
    ticket_id: z.number().int().positive().optional(),
  })
  .refine((v) => v.reason_code !== 'other' || Boolean(v.note), {
    message: 'A note is required with reason "other".',
    path: ['note'],
  });
export type AdminPricingPublishRequest = z.infer<typeof adminPricingPublishRequest>;

/** Rollback takes publish's checks too (QA-040): the margin floor can be overridden the same way. */
export const adminPricingRollbackRequest = z
  .object({
    override_margin: z.boolean().default(false),
    reason_code: reasonCode,
    note: z.string().trim().min(1).max(PRICING_NOTE_MAX).optional(),
    ticket_id: z.number().int().positive().optional(),
  })
  .refine((v) => v.reason_code !== 'other' || Boolean(v.note), {
    message: 'A note is required with reason "other".',
    path: ['note'],
  });
export type AdminPricingRollbackRequest = z.infer<typeof adminPricingRollbackRequest>;

const costCents = z.number().min(0).max(100_000);
const costKey = z.string().trim().min(1).max(60);

/**
 * `PUT /admin/retell-costs` — what the voice platform charges us, itemised as admin SA5 asks
 * ("voice infra, TTS per provider, LLM per model, telephony per country, add-ons, monthly
 * fixed") and mirroring portal spec §4 (ADR 0038). US cents. Used for the margin preview and
 * COGS estimates only; what a call actually cost is the platform's own `call_cost`.
 *
 * The in-call model is billed per minute, not per token (ADR 0037), so there are no token
 * rates here; the brief → prompt model is a per-generation cost outside the per-minute margin.
 */
export const retellCostInputs = z.object({
  /** The platform's voice engine, on every call (§4.1). */
  voice_engine_cents_per_min: costCents,
  /**
   * Text-to-speech by voice provider (`cartesia`, `platform`, `elevenlabs`…), or
   * `provider:voice_model` where the model sets the price (`elevenlabs:eleven_multilingual_v2`).
   */
  tts_cents_per_min: z.record(costKey, costCents),
  /** The in-call LLM by the platform's model id (`gpt-4.1-mini`). */
  llm_cents_per_min: z.record(costKey, costCents),
  /** Telephony on a number bought through the platform, by ISO country. BYO SIP and web calls cost none. */
  telephony_cents_per_min: z.record(z.string().regex(/^[A-Z]{2}$/), costCents),
  /** Knowledge-base retrieval, per minute of a call that uses one. */
  knowledge_base_cents_per_min: costCents,
  /** Post-call analysis: flat per call, by analysis model (ADR 0037 §2). Shown beside the margin, not in it. */
  analysis_cents_per_call: z.record(costKey, costCents),
  /** Monthly fixed costs, for COGS: per bought number, per concurrency slot and per knowledge base past the free allowance. */
  monthly_cents: z.object({
    phone_number: costCents,
    concurrency_slot: costCents,
    knowledge_base: costCents,
  }),
  /** Publish is blocked below this gross margin unless a super admin overrides (admin §5.4: default 35 %). */
  margin_floor_pct: z.number().min(0).max(100),
});
export type RetellCostInputs = z.infer<typeof retellCostInputs>;

export const adminRetellCostsResponse = z.object({
  version: z.number().int().nullable(),
  costs: retellCostInputs.nullable(),
  updated_by_email: z.string().nullable(),
  updated_at: isoDateTime.nullable(),
});
export type AdminRetellCostsResponse = z.infer<typeof adminRetellCostsResponse>;

// ---------------------------------------------------------------------------- impersonation (admin §7.4)

export const impersonationMode = z.enum(['view']);

/** Starting a view-as session is a customer-affecting staff action: the reason is chosen, never defaulted (review, 28 Sep). */
export const adminImpersonateRequest = z
  .object({
    mode: impersonationMode.default('view'),
    reason_code: reasonCode,
    note: z.string().trim().min(1).max(IMPERSONATE_NOTE_MAX).optional(),
    ticket_id: z.number().int().positive().optional(),
  })
  .refine((v) => v.reason_code !== 'other' || Boolean(v.note), {
    message: 'A note is required with reason "other".',
    path: ['note'],
  });
export type AdminImpersonateRequest = z.infer<typeof adminImpersonateRequest>;

export const impersonationResponse = z.object({
  id: uuid,
  tenant_id: uuid,
  tenant_name: z.string(),
  staff_id: uuid,
  staff_email: z.string().nullable(),
  mode: impersonationMode,
  started_at: isoDateTime,
  expires_at: isoDateTime,
  ended_at: isoDateTime.nullable(),
  /**
   * Where the staff member opens the read-only portal. Set on the create response and on
   * `POST /admin/impersonations/:id/open` (a fresh key for an open session — the console
   * banner's "Open portal" after the portal tab was closed); null on the lists.
   */
  portal_url: z.string().nullable(),
});
export type ImpersonationResponse = z.infer<typeof impersonationResponse>;

export const endedResponse = z.object({ ended: z.boolean() });
export type EndedResponse = z.infer<typeof endedResponse>;

/** GET /impersonation — what the portal shows in its banner while a staff session is active. */
export const impersonationContext = z.object({
  id: uuid,
  tenant_id: uuid,
  tenant_name: z.string(),
  mode: impersonationMode,
  staff_email: z.string().nullable(),
  expires_at: isoDateTime,
});
export type ImpersonationContext = z.infer<typeof impersonationContext>;

// ---------------------------------------------------------------------------- search (admin §3)

export const adminSearchQuery = z.object({
  q: z.string().trim().min(2).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type AdminSearchQuery = z.infer<typeof adminSearchQuery>;

export const adminSearchEntity = z.enum([
  'customer',
  'user',
  'agent',
  'number',
  'call',
  'job',
  'webhook_event',
  'purchase',
]);
export type AdminSearchEntity = z.infer<typeof adminSearchEntity>;

export const adminSearchResult = z.object({
  type: adminSearchEntity,
  id: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  status: z.string().nullable(),
  tenant_id: uuid.nullable(),
  tenant_name: z.string().nullable(),
});
export type AdminSearchResult = z.infer<typeof adminSearchResult>;

export const adminSearchResponse = z.object({ q: z.string(), results: z.array(adminSearchResult) });
export type AdminSearchResponse = z.infer<typeof adminSearchResponse>;

// ---------------------------------------------------------------------------- system health (admin §3 health strip)

export const healthSignal = z.enum(['ok', 'warn', 'down', 'unknown']);

export const adminHealthCheck = z.object({
  signal: healthSignal,
  detail: z.string().nullable(),
  latency_ms: z.number().nullable(),
});

export const adminSystemHealthResponse = z.object({
  time: isoDateTime,
  env: z.string(),
  api: adminHealthCheck,
  postgres: adminHealthCheck,
  redis: adminHealthCheck,
  worker: adminHealthCheck.extend({
    last_seen: isoDateTime.nullable(),
    schedulers: z.number().int().nullable(),
  }),
  retell: adminHealthCheck,
  stripe: adminHealthCheck.extend({
    last_webhook_at: isoDateTime.nullable(),
    unprocessed: z.number().int(),
  }),
  webhooks: adminHealthCheck.extend({ unprocessed: z.number().int(), failed: z.number().int() }),
  jobs: adminHealthCheck.extend({ failed_24h: z.number().int(), queued: z.number().int() }),
  concurrency: adminHealthCheck.extend({
    live: z.number().int().nullable(),
    /** Null when no platform limit is set. */
    allowance: z.number().int().nullable(),
  }),
  kill_switches_on: z.array(z.string()),
});
export type AdminSystemHealthResponse = z.infer<typeof adminSystemHealthResponse>;

/**
 * D14 diagnostics: a test ops alert through every configured sink (Slack is the webhook
 * sink), with what each answered. The log line is always written as well.
 */
export const adminTestAlertResponse = z.object({
  delivered: z.array(z.object({ sink: z.string(), ok: z.boolean(), error: z.string().optional() })),
});
export type AdminTestAlertResponse = z.infer<typeof adminTestAlertResponse>;

// ---------------------------------------------------------------------------- audit (SA14)

/**
 * The SA14 filters, shared by the list and the CSV export. `staff` and `customer` are what
 * a person types — part of an email or a name, or a pasted id — because the console never
 * shows a staff id and shows a workspace id only on the Customer 360 header (QA: audit
 * filters needed a UUID). The `_id` forms stay for links.
 */
export const adminAuditFilters = z.object({
  staff_id: uuid.optional(),
  /** Part of a staff email or name, case ignored; an id is matched exactly. */
  staff: z.string().trim().min(1).max(120).optional(),
  tenant_id: uuid.optional(),
  /** Part of a customer (workspace) name, case ignored; an id is matched exactly. */
  customer: z.string().trim().min(1).max(120).optional(),
  action: z.string().trim().min(1).max(80).optional(),
  target_id: z.string().trim().min(1).max(120).optional(),
});
export type AdminAuditFilters = z.infer<typeof adminAuditFilters>;

export const adminAuditQuery = paginationQuery.extend(adminAuditFilters.shape);
export type AdminAuditQuery = z.infer<typeof adminAuditQuery>;

/** GET /admin/audit/export — the filtered rows as CSV, newest first, at most this many. */
export const ADMIN_AUDIT_EXPORT_MAX_ROWS = 10_000;

export const adminAuditEntry = z.object({
  id: uuid,
  staff_id: uuid,
  staff_email: z.string().nullable(),
  action: z.string(),
  target_type: z.string().nullable(),
  target_id: z.string().nullable(),
  tenant_id: uuid.nullable(),
  tenant_name: z.string().nullable(),
  reason_code: reasonCode.nullable(),
  note: z.string().nullable(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  ip: z.string().nullable(),
  impersonation_id: uuid.nullable(),
  request_id: z.string().nullable(),
  created_at: isoDateTime,
});
export type AdminAuditEntry = z.infer<typeof adminAuditEntry>;

/** The customer-visible `audit_log` rows for one workspace, as staff see them (SA2 Audit tab). */
export const adminCustomerAuditEntry = z.object({
  id: uuid,
  action: z.string(),
  target_type: z.string().nullable(),
  target_id: z.string().nullable(),
  actor_email: z.string().nullable(),
  ip: z.string().nullable(),
  meta: z.unknown().nullable(),
  created_at: isoDateTime,
});
export type AdminCustomerAuditEntry = z.infer<typeof adminCustomerAuditEntry>;

export const adminCustomerAuditQuery = paginationQuery.extend({
  source: z.enum(['customer', 'staff']).default('customer'),
});
export type AdminCustomerAuditQuery = z.infer<typeof adminCustomerAuditQuery>;

/**
 * The admin §2.2 matrix as the routes apply it (`@StaffRoles`): one list per group, read by
 * the controllers and by the console's permission checks, so a button the API would answer
 * 403 FORBIDDEN_ROLE to is never enabled because a limit was ticked in SA13 (QA-048).
 * The finer `staff_role_limits` are checked on top, in both places.
 */
export const STAFF_ROUTE_ROLES = {
  /** Agent, number, user and workspace pause/resume, the support desk's writes. */
  mutate: ['super_admin', 'ops', 'support'],
  /** Credit adjustments, refunds and top-up actions. */
  money: ['super_admin', 'ops', 'finance', 'support'],
  /** Jobs, webhook replays, flags and kill switches. */
  system: ['super_admin', 'ops'],
  /** Per-customer caps (tenant overrides): a custom deal, so ops or finance, not the support desk. */
  commercial: ['super_admin', 'ops', 'finance'],
  /** The pricing draft and the cost inputs. */
  pricingEdit: ['super_admin', 'finance'],
  /** Pricing publish and rollback. */
  pricingPublish: ['super_admin'],
  /** Starting a read-only view-as session. */
  viewAs: ['super_admin', 'ops', 'finance', 'support'],
  /** A stored webhook body (QA-033); its contents are narrowed again by `can_listen_recordings`. */
  payloadView: ['super_admin', 'ops', 'finance', 'support'],
  /** D18: a business verification verdict and a caller ID verified or revoked — compliance decisions. */
  compliance: ['super_admin', 'ops'],
} as const satisfies Record<string, ReadonlyArray<z.infer<typeof staffRole>>>;

// ---------------------------------------------------------------------------- integrations (ADR 0055)

/** SA2 Integrations: a workspace's connections to other products and the automations it switched on. No token, and not the address of the person who connected. */
export const adminCustomerIntegrationsResponse = z.object({
  connections: z.array(
    z.object({
      provider: integrationProvider,
      status: integrationConnectionStatus,
      /** The connected account as the other product names it (a HubSpot account id). */
      account_id: z.string(),
      account_name: z.string().nullable(),
      connected_at: isoDateTime,
    }),
  ),
  automations: z.array(
    z.object({
      id: automationId,
      name: z.string(),
      app_name: z.string(),
      enabled: z.boolean(),
      changed_at: isoDateTime,
    }),
  ),
});
export type AdminCustomerIntegrations = z.infer<typeof adminCustomerIntegrationsResponse>;

export const adminIntegrationDeliveriesQuery = paginationQuery.extend({
  status: z.enum(INTEGRATION_DELIVERY_STATUSES).optional(),
});
export type AdminIntegrationDeliveriesQuery = z.infer<typeof adminIntegrationDeliveriesQuery>;

/**
 * One lead event owed to another product, and how the send went. `last_*` is what the last
 * failed try met and stays on a row that went through later. `last_error` is machine words
 * only (the other product's error category, `timeout`, a socket code), never its message.
 */
export const adminIntegrationDelivery = z.object({
  id: uuid,
  provider: integrationProvider,
  automation_id: automationId,
  /** Null when the automation has left the catalogue. */
  automation_name: z.string().nullable(),
  event: integrationEvent,
  lead_id: uuid,
  status: z.enum(INTEGRATION_DELIVERY_STATUSES),
  /** Why it is waiting, or how it settled: `unavailable`, `needs_reconnect`, `gave_up`, `rejected_<status>`, `expired`, a skip or an ambiguity. */
  reason: z.string().nullable(),
  attempts: z.number().int().min(0),
  /** When a pending row is tried next; null once settled. */
  next_attempt_at: isoDateTime.nullable(),
  /** The record in the other product, once sent. */
  external_id: z.string().nullable(),
  created_at: isoDateTime,
  settled_at: isoDateTime.nullable(),
  last_step: z.string().nullable(),
  last_status: z.number().int().nullable(),
  last_error: z.string().nullable(),
  last_attempt_at: isoDateTime.nullable(),
});
export type AdminIntegrationDelivery = z.infer<typeof adminIntegrationDelivery>;
