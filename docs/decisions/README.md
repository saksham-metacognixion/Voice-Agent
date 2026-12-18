# Architecture decision records

One file per decision, numbered, never rewritten in place. If a decision changes, add a new ADR and mark
the old one superseded.

[../architecture.md](../architecture.md) is the map that ties these together — diagrams plus the
reasoning per subsystem. Where it and an ADR disagree, the ADR wins.

| #                                                      | Title                                                                                       | Status                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------- |
| [0001](0001-tech-stack.md)                             | Tech stack                                                                                  | accepted                      |
| [0002](0002-auth-provider-auth0.md)                    | Auth provider: Auth0 (supersedes ADR 0001 auth row)                                         | accepted (SDK row → 0008)     |
| [0003](0003-retell-findings.md)                        | Retell findings from the P0 spike (§21), incl. the Redis-down policy                        | accepted                      |
| [0004](0004-backend-hosting-aws-ec2.md)                | Backend hosting: AWS EC2 (supersedes ADR 0001 hosting row)                                  | accepted                      |
| [0005](0005-frontend-hosting-aws-amplify.md)           | Frontend hosting: AWS Amplify Hosting / CloudFront (supersedes ADR 0001 Vercel)             | superseded by 0008            |
| [0006](0006-tenancy-rls-and-append-only.md)            | Tenancy in Postgres: two roles, RLS, append-only history                                    | accepted                      |
| [0007](0007-llm-provider-openai.md)                    | LLM for prompt generation: OpenAI (supersedes ADR 0001 LLM row)                             | superseded by 0009            |
| [0008](0008-frontend-hosting-s3-cloudfront.md)         | Frontend hosting: S3 + CloudFront + ACM, static export (supersedes 0005)                    | accepted                      |
| [0009](0009-llm-provider-anthropic.md)                 | LLM for prompt generation: back to Anthropic, `claude-sonnet-5` (supersedes 0007)           | accepted                      |
| [0010](0010-wallet-ledger-and-pricing-config.md)       | Wallet ledger semantics, pricing config shape, Stripe webhook retries                       | accepted (§5 amended by 0011) |
| [0011](0011-call-runtime-and-queues.md)                | Call runtime: credit reservations, the queue hand-off, the recording proxy                  | accepted                      |
| [0012](0012-prompting-pipeline-and-agent-lifecycle.md) | The prompting pipeline and the agent lifecycle (D5)                                         | accepted                      |
| [0013](0013-provisioning-activation-and-billing.md)    | Knowledge, numbers, activation and billing (D6)                                             | accepted                      |
| [0014](0014-recurring-operations-and-staging.md)       | Recurring operations, notifications, the API contract and the staging stack (D7)            | accepted                      |
| [0015](0015-domain-and-aws-account-bootstrap.md)       | The domain (oraly.ai) and the AWS backend stack as one CloudFormation template              | accepted                      |
| [0016](0016-postgres-on-rds.md)                        | Postgres on Amazon RDS, private, in the environment stack (supersedes the Neon row of 0001) | accepted                      |
| [0017](0017-portal-foundation.md)                      | The portal foundation: session, §6.4 gating, theme tokens, SSE + polling (D8)               | accepted                      |
| [0018](0018-customer-dashboard.md)                     | The customer dashboard D1–D3 (D10)                                                          | accepted                      |
| [0019](0019-dashboard-d4-d7-mobile.md)                 | The dashboard D4–D7, one SSE stream, the bottom tab bar (D11)                               | accepted                      |
| [0020](0020-restaurant-menu-and-agent-identity.md)     | The restaurant menu as a knowledge role, the agent identity block                           | accepted                      |
| [0021](0021-admin-console.md)                          | The admin console: staff API, audit, pricing publish with Stripe sync, view-as (D12)        | accepted                      |
| [0022](0022-admin-p1-close.md)                         | The P1 admin close: tickets, refunds, staff invites, provisioning queue, D13 QA (D13)       | accepted                      |
| [0023](0023-brief-documents.md)                        | Business documents in the brief: a menu or price list on W2, verbatim in the prompt        | accepted                      |
| [0024](0024-knowledge-after-payment.md)                | What the agent knows comes after payment: W4 after go-live, auto-republish of a new base   | accepted                      |
| [0025](0025-production-hardening.md)                   | D14 hardening: disposable email ×2, origin check + API budget, OTel traces + Sentry errors, RDS PITR drill | accepted                      |
| [0026](0026-arabic-and-rtl.md)                          | Arabic + RTL in the portal: next-intl without routing, per-browser choice, pre-paint `dir`, logical CSS, API copy translated by id | accepted                      |
| [0027](0027-arabic-agents.md)                           | Arabic agents for KSA and the UAE: `ar-AE` as ours, `accurate` STT, the language block, curated Gulf voices | accepted                      |
| [0028](0028-p2-transfer-hours-knowledge-sip.md)         | D16: transfer leg as its own ledger row folded from stored events, per-number date overrides, knowledge use per call, SIP re-verify by OPTIONS + digest, Arabic over fr-CA | accepted (§5 amended by 0030) |
| [0029](0029-p2-call-my-phone-forwarding-test-widget.md) | D17: "Call my phone", the forwarding test as an inbound decline, the website widget as a public key | accepted                      |
| [0030](0030-canadian-french-portal.md)                  | Canadian French in the portal beside Arabic: `fr-CA` as the locale id, `matchLocale`, one glossary | accepted                      |
| [0031](0031-p2-outbound-click-to-call-compliance.md) | D18: outbound click-to-call behind its compliance gates | accepted |
| [0032](0032-qa-batch-spec-gaps-d2-d6.md) | QA batch, 28 Oct: the D2–D6 spec gaps and three console fixes | accepted |
| [0033](0033-admin-p1-gaps-and-sessions.md) | The admin P1 gaps from 28 Oct QA, and the portal's own-session list | accepted |
| [0034](0034-migrations-on-deploy.md) | Migrations run on every deploy, before the code restarts | accepted |
| [0035](0035-audit-defects-privacy-fraud-revenue.md) | The 29 Oct audit's §6.1 defects: recording off, retention, caller countries, first-month rental, `{{business_open}}` | accepted |
| [0036](0036-sign-in-session-and-money-protection.md) | Sign-in, sessions, MFA and money protection (§6.2, §6.3, §17) | accepted |
| [0037](0037-p0-close-incall-model-and-call-cost.md) | P0 close: Standard-tier in-call model is GPT-4.1 mini (§20 #3), a real call priced against the pricing page | accepted |
| [0038](0038-prompt-system-gaps-variables-lint-stack-costs.md) | Prompt-system gaps: every §9.7 variable on every channel, the transfer-tool and Arabic checks, stack v2, itemised cost inputs, the generation target | accepted (owner sign-off pending on two calls) |
| [0039](0039-wizard-w1-w3-close.md) | The W1–W3 wizard close: Save and exit as the §6.4 dismissal, the footer, the industry catalogue, the brief's presets and services free text, FAQ routing, the country default and the automatic voice | accepted (owner sign-off pending on three calls) |

Template:

```markdown
# ADR NNNN — Title

- Status: proposed | accepted | superseded by ADR NNNN
- Date: YYYY-MM-DD
- Deciders:

## Context

## Decision

## Alternatives considered

## Consequences
```
- [0017 — Portal foundation: session, gating, theme tokens, local issuer](0017-portal-foundation.md)
- [0046 — The 17 Nov QA batch: rules the screen had and the server did not](0046-17-nov-qa-batch.md)
- [0047 — W2 "Speak or type": guided questions that fill the brief](0047-w2-speak-or-type.md)
- [0048 — The 18 Nov QA batch: pricing publishes and the staff console](0048-18-nov-qa-batch-pricing.md)
- [0049 — USD and CAD: workspace currency, the Bank of Canada rate, derived CAD prices](0049-usd-cad-currency.md)
- [0050 — Booking during a call: what the voice platform does with a tool of ours](0050-booking-tool-calls.md)
- [0051 — Google Calendar: connecting the account and choosing a calendar](0051-google-calendar-connection.md)
- [0052 — Booking: settings, free times and double-booking protection](0052-booking-settings-availability-double-booking.md)
- [0053 — Leads (CRM): dialing a consented lead, the AI after a call, and the data model](0053-leads-module-foundation.md)
- [0054 — Leads (CRM): connecting other CRMs, in P1 (proposed)](0054-crm-integrations-in-p1.md)
- [0055 — Integrations: a direct HubSpot connector, then Mailchimp (proposed; would supersede 0054 §1)](0055-hubspot-connector.md)
- [0056 — Integrations: Zoho CRM, the connection, sending a lead and importing a view (proposed)](0056-zoho-crm-connector.md)
