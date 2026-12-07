-- ADR 0053: the Leads tables (CRM spec §12) and the columns they add elsewhere. Additive only.
-- Hand-written: `prisma migrate dev` regenerates none of the RLS, grants, partial indexes or triggers.

-- Enums, where a wrong value would dial or bill someone.
CREATE TYPE "funnel_status" AS ENUM ('active', 'archived');
CREATE TYPE "stage_type" AS ENUM ('open', 'won', 'lost');
CREATE TYPE "lead_status" AS ENUM ('open', 'won', 'lost', 'unreachable', 'bad_number');
CREATE TYPE "call_queue_state" AS ENUM ('queued', 'dialing', 'done', 'cancelled');
CREATE TYPE "dial_outcome" AS ENUM ('reached', 'no_answer', 'busy', 'voicemail', 'failed', 'wrong_number', 'declined');
-- `entry` = the lead arrived at its first stage; `undo` = a person reversed an automatic move.
CREATE TYPE "stage_decision" AS ENUM ('entry', 'advance', 'skip', 'stay', 'stuck', 'lost', 'regress', 'manual', 'handoff', 'time_rule', 'undo');

-- The funnel template catalogue: global, staff-managed (admin SA6), read by everyone.
CREATE TABLE "funnel_templates" (
  "id"                     text NOT NULL,
  "name"                   text NOT NULL,
  "description"            text,
  "funnel_type"            text NOT NULL,
  "stages_json"            jsonb NOT NULL,
  "default_rules_json"     jsonb NOT NULL DEFAULT '{}',
  "industry_variants_json" jsonb NOT NULL DEFAULT '[]',
  "version"                integer NOT NULL DEFAULT 1,
  "active"                 boolean NOT NULL DEFAULT true,
  "updated_by"             uuid,
  "created_at"             timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"             timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "funnel_templates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "funnel_templates_funnel_type_check" CHECK ("funnel_type" IN ('inbound', 'outbound'))
);

CREATE TABLE "funnels" (
  "id"                   uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"            uuid NOT NULL,
  "name"                 text NOT NULL,
  "description"          text,
  "template_id"          text,
  "template_version"     integer,
  "industry"             text,
  "funnel_type"          text NOT NULL DEFAULT 'inbound',
  "is_default"           boolean NOT NULL DEFAULT false,
  "status"               "funnel_status" NOT NULL DEFAULT 'active',
  "entry_stage_id"       uuid,
  "create_from_inbound"  boolean NOT NULL DEFAULT false,
  "auto_apply_threshold" numeric(3, 2) NOT NULL DEFAULT 0.80,
  "stuck_touches"        integer NOT NULL DEFAULT 2,
  "stuck_days"           integer NOT NULL DEFAULT 7,
  "handoff_rules_json"   jsonb NOT NULL DEFAULT '[]',
  "duplicate_policy"     text NOT NULL DEFAULT 'skip',
  "targets_json"         jsonb,
  "agent_id"             uuid,
  "playbook_version"     integer NOT NULL DEFAULT 1,
  "created_by"           uuid,
  "created_at"           timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "funnels_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "funnels_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "funnels_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "funnel_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "funnels_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "funnels_funnel_type_check" CHECK ("funnel_type" IN ('inbound', 'outbound')),
  CONSTRAINT "funnels_duplicate_policy_check" CHECK ("duplicate_policy" IN ('skip', 'update_empty', 'overwrite', 'new_if_closed')),
  CONSTRAINT "funnels_threshold_check" CHECK ("auto_apply_threshold" >= 0 AND "auto_apply_threshold" <= 1),
  CONSTRAINT "funnels_stuck_check" CHECK ("stuck_touches" > 0 AND "stuck_days" > 0)
);
CREATE INDEX "funnels_tenant_id_status_idx" ON "funnels" ("tenant_id", "status");
-- One default funnel per workspace: where an inbound caller with no lead lands.
CREATE UNIQUE INDEX "funnels_one_default_idx" ON "funnels" ("tenant_id") WHERE "is_default" AND "status" = 'active';

-- `position` is the spec's `order` (a reserved word). `key` is what a CSV and the model's
-- answer are matched on. Soft-deleted: history references a stage for ever.
CREATE TABLE "stages" (
  "id"                    uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"             uuid NOT NULL,
  "funnel_id"             uuid NOT NULL,
  "key"                   text NOT NULL,
  "name"                  text NOT NULL,
  "type"                  "stage_type" NOT NULL DEFAULT 'open',
  "position"              integer NOT NULL,
  "description"           text,
  "agent_goal"            text,
  "exit_criterion"        text,
  "capture_fields_json"   jsonb NOT NULL DEFAULT '[]',
  "must_not"              text,
  "call_behaviour"        text NOT NULL DEFAULT 'auto_call',
  "task_template"         text,
  "cadence_override_json" jsonb,
  "stuck_touches"         integer,
  "stuck_days"            integer,
  "stuck_playbook_json"   jsonb,
  "time_rule_json"        jsonb,
  "sla_days"              integer,
  "alert_on_entry"        boolean NOT NULL DEFAULT false,
  "deleted_at"            timestamp(3),
  "created_at"            timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"            timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "stages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stages_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "stages_funnel_id_fkey" FOREIGN KEY ("funnel_id") REFERENCES "funnels"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "stages_call_behaviour_check" CHECK ("call_behaviour" IN ('auto_call', 'task', 'stop', 'handoff')),
  CONSTRAINT "stages_position_check" CHECK ("position" > 0),
  -- Deferred, so a reorder can swap two positions inside one transaction.
  CONSTRAINT "stages_funnel_id_position_key" UNIQUE ("funnel_id", "position") DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX "stages_funnel_id_key_key" ON "stages" ("funnel_id", "key");
CREATE INDEX "stages_tenant_id_idx" ON "stages" ("tenant_id");
-- At most one won and one lost stage per funnel; "at least one" is the service's check.
CREATE UNIQUE INDEX "stages_one_won_idx" ON "stages" ("funnel_id") WHERE "type" = 'won';
CREATE UNIQUE INDEX "stages_one_lost_idx" ON "stages" ("funnel_id") WHERE "type" = 'lost';

ALTER TABLE "funnels"
  ADD CONSTRAINT "funnels_entry_stage_id_fkey" FOREIGN KEY ("entry_stage_id") REFERENCES "stages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- No do-not-call columns: a contact's do-not-call state is a `dnc_entries` row for its
-- phone, the one list the callback gate already reads (ADR 0053 §3).
CREATE TABLE "contacts" (
  "id"         uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"  uuid NOT NULL,
  "phone_e164" text NOT NULL,
  "phone_type" text,
  "email"      text,
  "first_name" text,
  "last_name"  text,
  "company"    text,
  "timezone"   text,
  "language"   text,
  "created_at" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "contacts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contacts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "contacts_tenant_id_phone_e164_key" ON "contacts" ("tenant_id", "phone_e164");
CREATE INDEX "contacts_tenant_id_email_idx" ON "contacts" ("tenant_id", lower("email")) WHERE "email" IS NOT NULL;

-- `number_id` is the number the list dials from. `next_position` is the running index an
-- append takes its position from, under the row lock.
CREATE TABLE "lead_lists" (
  "id"                  uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"           uuid NOT NULL,
  "name"                text NOT NULL,
  "funnel_id"           uuid NOT NULL,
  "entry_stage_id"      uuid,
  "funnel_type"         text NOT NULL DEFAULT 'outbound',
  "agent_id"            uuid,
  "number_id"           uuid,
  "owner_user_id"       uuid,
  "rules_json"          jsonb NOT NULL DEFAULT '{}',
  "credits_cap"         numeric(12, 2),
  "credits_used"        numeric(12, 2) NOT NULL DEFAULT 0,
  "status"              text NOT NULL DEFAULT 'draft',
  "paused_reason"       text,
  "source_type"         text NOT NULL DEFAULT 'manual',
  "row_count"           integer NOT NULL DEFAULT 0,
  "dialed_count"        integer NOT NULL DEFAULT 0,
  "reached_count"       integer NOT NULL DEFAULT 0,
  "advanced_count"      integer NOT NULL DEFAULT 0,
  "next_position"       integer NOT NULL DEFAULT 1,
  "consent_attested_by" uuid,
  "consent_attested_at" timestamp(3),
  "created_at"          timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"          timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lead_lists_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lead_lists_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lead_lists_funnel_id_fkey" FOREIGN KEY ("funnel_id") REFERENCES "funnels"("id") ON UPDATE CASCADE,
  CONSTRAINT "lead_lists_entry_stage_id_fkey" FOREIGN KEY ("entry_stage_id") REFERENCES "stages"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "lead_lists_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "lead_lists_number_id_fkey" FOREIGN KEY ("number_id") REFERENCES "phone_numbers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "lead_lists_funnel_type_check" CHECK ("funnel_type" IN ('inbound', 'outbound')),
  CONSTRAINT "lead_lists_status_check" CHECK ("status" IN ('draft', 'running', 'paused', 'finished', 'archived')),
  CONSTRAINT "lead_lists_source_type_check" CHECK ("source_type" IN ('manual', 'email', 'fetch', 'endpoint', 'form'))
);
CREATE INDEX "lead_lists_tenant_id_status_idx" ON "lead_lists" ("tenant_id", "status");
CREATE INDEX "lead_lists_funnel_id_idx" ON "lead_lists" ("funnel_id");

-- Soft-deleted: calls and history reference a lead. `manual_hold` pauses automatic movement
-- after a manual move until the next touch (CRM §5.5).
CREATE TABLE "leads" (
  "id"                 uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"          uuid NOT NULL,
  "contact_id"         uuid NOT NULL,
  "funnel_id"          uuid NOT NULL,
  "stage_id"           uuid NOT NULL,
  "list_id"            uuid,
  "position"           integer,
  "owner_user_id"      uuid,
  "source"             text,
  "consent_source"     text NOT NULL DEFAULT 'none',
  "consent_at"         timestamp(3),
  "interest_level"     smallint,
  "status"             "lead_status" NOT NULL DEFAULT 'open',
  "lost_reason"        text,
  "value"              numeric(12, 2),
  "stuck"              boolean NOT NULL DEFAULT false,
  "stuck_since"        timestamp(3),
  "stuck_blocker"      text,
  "stuck_action_taken" text,
  "needs_review"       boolean NOT NULL DEFAULT false,
  "dial_paused"        boolean NOT NULL DEFAULT false,
  "manual_hold"        boolean NOT NULL DEFAULT false,
  "attempts"           integer NOT NULL DEFAULT 0,
  "touches"            integer NOT NULL DEFAULT 0,
  "touches_in_stage"   integer NOT NULL DEFAULT 0,
  "entered_stage_at"   timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_outcome"       text,
  "last_call_at"       timestamp(3),
  "next_action_type"   text NOT NULL DEFAULT 'none',
  "next_action_at"     timestamp(3),
  "fields_json"        jsonb NOT NULL DEFAULT '{}',
  "tags"               text[] NOT NULL DEFAULT '{}',
  "previous_lead_id"   uuid,
  "merged_into_id"     uuid,
  "deleted_at"         timestamp(3),
  "created_at"         timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"         timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "leads_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "leads_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "leads_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON UPDATE CASCADE,
  CONSTRAINT "leads_funnel_id_fkey" FOREIGN KEY ("funnel_id") REFERENCES "funnels"("id") ON UPDATE CASCADE,
  -- No action on delete: a stage that holds a lead cannot be deleted.
  CONSTRAINT "leads_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "stages"("id") ON UPDATE CASCADE,
  CONSTRAINT "leads_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lead_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "leads_previous_lead_id_fkey" FOREIGN KEY ("previous_lead_id") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "leads_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "leads_consent_source_check" CHECK ("consent_source" IN ('web_form', 'phone_optin', 'written', 'existing_customer', 'other', 'none')),
  -- CRM §5.5's list plus `not_now`, which the spec's own hand-off rules name (§5.5, A.1, A.2).
  CONSTRAINT "leads_lost_reason_check" CHECK ("lost_reason" IS NULL OR "lost_reason" IN ('not_interested', 'not_now', 'no_budget', 'chose_competitor', 'unreachable', 'wrong_number', 'disqualified', 'dnc', 'other')),
  -- A lost lead says why (CRM §5.5), and only a lost lead has a reason: `unreachable` and
  -- `bad_number` are parked where they stood, not lost (ADR 0053 §7).
  CONSTRAINT "leads_lost_needs_reason_check" CHECK (("status" = 'lost') = ("lost_reason" IS NOT NULL)),
  CONSTRAINT "leads_interest_level_check" CHECK ("interest_level" IS NULL OR "interest_level" BETWEEN 1 AND 5),
  CONSTRAINT "leads_next_action_type_check" CHECK ("next_action_type" IN ('dial', 'task', 'none', 'handoff'))
);
-- One live lead per contact per funnel (CRM §5.5). A parked lead (unreachable, bad number)
-- still holds the place, so the person coming back reopens it instead of starting a second.
CREATE UNIQUE INDEX "leads_one_live_per_contact_funnel_idx" ON "leads" ("contact_id", "funnel_id") WHERE "status" IN ('open', 'unreachable', 'bad_number') AND "deleted_at" IS NULL;
CREATE INDEX "leads_tenant_id_funnel_id_stage_id_idx" ON "leads" ("tenant_id", "funnel_id", "stage_id");
CREATE INDEX "leads_tenant_id_list_id_position_idx" ON "leads" ("tenant_id", "list_id", "position");
CREATE INDEX "leads_tenant_id_created_at_idx" ON "leads" ("tenant_id", "created_at" DESC);
CREATE INDEX "leads_contact_id_idx" ON "leads" ("contact_id");
CREATE INDEX "leads_stage_id_idx" ON "leads" ("stage_id");

CREATE TABLE "intake_channels" (
  "id"               uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"        uuid NOT NULL,
  "list_id"          uuid NOT NULL,
  "type"             text NOT NULL,
  "config_json"      jsonb NOT NULL DEFAULT '{}',
  "mapping_json"     jsonb,
  "dedupe_mode"      text NOT NULL DEFAULT 'skip',
  "token_hash"       text,
  "last_run_at"      timestamp(3),
  "last_result_json" jsonb,
  "active"           boolean NOT NULL DEFAULT true,
  "created_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "intake_channels_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "intake_channels_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "intake_channels_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lead_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "intake_channels_type_check" CHECK ("type" IN ('email', 'fetch', 'endpoint', 'form')),
  CONSTRAINT "intake_channels_dedupe_mode_check" CHECK ("dedupe_mode" IN ('skip', 'update_empty', 'overwrite', 'new_if_closed'))
);
CREATE INDEX "intake_channels_list_id_idx" ON "intake_channels" ("list_id");
-- The token in an address or an upload link is stored as its hash, and finds one channel.
CREATE UNIQUE INDEX "intake_channels_token_hash_key" ON "intake_channels" ("token_hash") WHERE "token_hash" IS NOT NULL;

CREATE TABLE "import_jobs" (
  "id"              uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"       uuid NOT NULL,
  "list_id"         uuid,
  "channel_id"      uuid,
  "file_name"       text,
  "status"          text NOT NULL DEFAULT 'parsing',
  "row_count"       integer NOT NULL DEFAULT 0,
  "valid_count"     integer NOT NULL DEFAULT 0,
  "error_count"     integer NOT NULL DEFAULT 0,
  "duplicate_count" integer NOT NULL DEFAULT 0,
  "committed_count" integer NOT NULL DEFAULT 0,
  "headers_json"    jsonb,
  "mapping_json"    jsonb,
  "dedupe_mode"     text,
  "rules_json"      jsonb,
  "errors_file_url" text,
  "error"           text,
  "started_by"      uuid,
  "created_at"      timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"      timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_jobs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "import_jobs_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lead_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "import_jobs_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "intake_channels"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "import_jobs_status_check" CHECK ("status" IN ('parsing', 'mapping', 'validated', 'committing', 'done', 'failed'))
);
CREATE INDEX "import_jobs_tenant_id_created_at_idx" ON "import_jobs" ("tenant_id", "created_at" DESC);

CREATE TABLE "import_rows" (
  "id"              uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"       uuid NOT NULL,
  "import_job_id"   uuid NOT NULL,
  "row_no"          integer NOT NULL,
  "raw_json"        jsonb NOT NULL,
  "normalised_json" jsonb,
  "status"          text NOT NULL DEFAULT 'ok',
  "error"           text,
  "lead_id"         uuid,
  CONSTRAINT "import_rows_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_rows_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "import_rows_import_job_id_fkey" FOREIGN KEY ("import_job_id") REFERENCES "import_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "import_rows_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "import_rows_status_check" CHECK ("status" IN ('ok', 'fixed', 'error', 'duplicate'))
);
-- A row is written once, and `lead_id` says whether the commit already reached it (CRM §14.1).
CREATE UNIQUE INDEX "import_rows_import_job_id_row_no_key" ON "import_rows" ("import_job_id", "row_no");
CREATE INDEX "import_rows_tenant_id_idx" ON "import_rows" ("tenant_id");

-- The dial queue: Postgres is the source of truth for who is due and in what order (ADR 0053 §3).
CREATE TABLE "call_queue" (
  "id"             uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"      uuid NOT NULL,
  "list_id"        uuid,
  "lead_id"        uuid NOT NULL,
  "due_at"         timestamp(3) NOT NULL,
  "priority"       integer NOT NULL DEFAULT 0,
  "position"       integer,
  "attempt_no"     integer NOT NULL DEFAULT 1,
  "reason"         text NOT NULL DEFAULT 'arrival',
  "approach"       text NOT NULL DEFAULT 'normal',
  "state"          "call_queue_state" NOT NULL DEFAULT 'queued',
  "blocked_reason" text,
  "claimed_at"     timestamp(3),
  "created_at"     timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"     timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "call_queue_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "call_queue_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "call_queue_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lead_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "call_queue_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON UPDATE CASCADE,
  CONSTRAINT "call_queue_reason_check" CHECK ("reason" IN ('arrival', 'retry', 'callback', 'manual', 'stuck_retry')),
  CONSTRAINT "call_queue_approach_check" CHECK ("approach" IN ('normal', 'alternate')),
  CONSTRAINT "call_queue_attempt_no_check" CHECK ("attempt_no" > 0)
);
CREATE INDEX "call_queue_order_idx" ON "call_queue" ("tenant_id", "list_id", "state", "due_at", "position");
-- What a tick asks: which workspaces have something due.
CREATE INDEX "call_queue_due_idx" ON "call_queue" ("due_at") WHERE "state" = 'queued';
-- A lead is waiting or ringing once. Two ticks cannot both hold it.
CREATE UNIQUE INDEX "call_queue_one_live_per_lead_idx" ON "call_queue" ("lead_id") WHERE "state" IN ('queued', 'dialing');

-- The lead's side of a dial. `outbound_call_id` is the placement record (ADR 0031);
-- a `declined` attempt never had one.
CREATE TABLE "dial_attempts" (
  "id"                   uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"            uuid NOT NULL,
  "lead_id"              uuid NOT NULL,
  "list_id"              uuid,
  "queue_id"             uuid,
  "outbound_call_id"     uuid,
  "call_id"              text,
  "attempt_no"           integer NOT NULL,
  "placed_at"            timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "outcome"              "dial_outcome",
  "declined_reason"      text,
  "disconnection_reason" text,
  "duration_s"           integer,
  "credits"              numeric(12, 2),
  "next_retry_at"        timestamp(3),
  "settled_at"           timestamp(3),
  "created_at"           timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "dial_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dial_attempts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "dial_attempts_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON UPDATE CASCADE,
  CONSTRAINT "dial_attempts_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lead_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "dial_attempts_queue_id_fkey" FOREIGN KEY ("queue_id") REFERENCES "call_queue"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "dial_attempts_outbound_call_id_fkey" FOREIGN KEY ("outbound_call_id") REFERENCES "outbound_calls"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
-- One attempt per number per lead: a retried placement collides instead of dialing twice.
CREATE UNIQUE INDEX "dial_attempts_lead_id_attempt_no_key" ON "dial_attempts" ("lead_id", "attempt_no");
CREATE UNIQUE INDEX "dial_attempts_call_id_key" ON "dial_attempts" ("call_id") WHERE "call_id" IS NOT NULL;
CREATE INDEX "dial_attempts_tenant_id_placed_at_idx" ON "dial_attempts" ("tenant_id", "placed_at" DESC);
CREATE INDEX "dial_attempts_list_id_idx" ON "dial_attempts" ("list_id");

CREATE TABLE "stage_history" (
  "id"            uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"     uuid NOT NULL,
  "lead_id"       uuid NOT NULL,
  "funnel_id"     uuid NOT NULL,
  "from_stage_id" uuid,
  "to_stage_id"   uuid NOT NULL,
  "decision"      "stage_decision" NOT NULL,
  "confidence"    numeric(3, 2),
  "evidence_json" jsonb,
  "reason"        text,
  "lost_reason"   text,
  "call_id"       text,
  "actor_type"    text NOT NULL,
  "actor_user_id" uuid,
  "created_at"    timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "stage_history_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stage_history_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "stage_history_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id"),
  CONSTRAINT "stage_history_funnel_id_fkey" FOREIGN KEY ("funnel_id") REFERENCES "funnels"("id"),
  -- No action on delete: a stage with history cannot be deleted.
  CONSTRAINT "stage_history_from_stage_id_fkey" FOREIGN KEY ("from_stage_id") REFERENCES "stages"("id"),
  CONSTRAINT "stage_history_to_stage_id_fkey" FOREIGN KEY ("to_stage_id") REFERENCES "stages"("id"),
  CONSTRAINT "stage_history_actor_type_check" CHECK ("actor_type" IN ('ai', 'user', 'system')),
  CONSTRAINT "stage_history_confidence_check" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1))
);
CREATE INDEX "stage_history_lead_id_created_at_idx" ON "stage_history" ("lead_id", "created_at");
CREATE INDEX "stage_history_tenant_id_funnel_id_created_at_idx" ON "stage_history" ("tenant_id", "funnel_id", "created_at");
CREATE INDEX "stage_history_to_stage_id_idx" ON "stage_history" ("to_stage_id");

CREATE TABLE "lead_activities" (
  "id"            uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"     uuid NOT NULL,
  "lead_id"       uuid NOT NULL,
  "type"          text NOT NULL,
  "payload_json"  jsonb,
  "call_id"       text,
  "actor_type"    text NOT NULL,
  "actor_user_id" uuid,
  "created_at"    timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lead_activities_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lead_activities_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lead_activities_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id"),
  CONSTRAINT "lead_activities_type_check" CHECK ("type" IN ('import', 'rule', 'dial', 'call', 'stage', 'field_update', 'note', 'task', 'dnc', 'handoff', 'stuck', 'merge')),
  CONSTRAINT "lead_activities_actor_type_check" CHECK ("actor_type" IN ('ai', 'user', 'system'))
);
CREATE INDEX "lead_activities_lead_id_created_at_idx" ON "lead_activities" ("lead_id", "created_at" DESC);
CREATE INDEX "lead_activities_tenant_id_created_at_idx" ON "lead_activities" ("tenant_id", "created_at" DESC);

-- `kind = withdrawn` is a person taking consent back; the grant before it stays on record.
CREATE TABLE "consent_records" (
  "id"                  uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"           uuid NOT NULL,
  "contact_id"          uuid NOT NULL,
  "lead_id"             uuid,
  "kind"                text NOT NULL DEFAULT 'granted',
  "source"              text NOT NULL,
  "captured_at"         timestamp(3),
  "evidence_text"       text,
  "import_job_id"       uuid,
  "call_id"             text,
  "attested_by_user_id" uuid,
  "created_at"          timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "consent_records_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "consent_records_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id"),
  CONSTRAINT "consent_records_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id"),
  CONSTRAINT "consent_records_import_job_id_fkey" FOREIGN KEY ("import_job_id") REFERENCES "import_jobs"("id"),
  CONSTRAINT "consent_records_kind_check" CHECK ("kind" IN ('granted', 'withdrawn')),
  CONSTRAINT "consent_records_source_check" CHECK ("source" IN ('web_form', 'phone_optin', 'written', 'existing_customer', 'other', 'call'))
);
CREATE INDEX "consent_records_contact_id_created_at_idx" ON "consent_records" ("contact_id", "created_at" DESC);
CREATE INDEX "consent_records_tenant_id_idx" ON "consent_records" ("tenant_id");

CREATE TABLE "review_items" (
  "id"                      uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"               uuid NOT NULL,
  "lead_id"                 uuid NOT NULL,
  "call_id"                 text,
  "suggestion_json"         jsonb NOT NULL,
  "exit_criterion_snapshot" text,
  "status"                  text NOT NULL DEFAULT 'open',
  "resolved_by"             uuid,
  "resolved_at"             timestamp(3),
  "override_to_stage_id"    uuid,
  "created_at"              timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "review_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "review_items_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "review_items_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON UPDATE CASCADE,
  CONSTRAINT "review_items_override_to_stage_id_fkey" FOREIGN KEY ("override_to_stage_id") REFERENCES "stages"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "review_items_status_check" CHECK ("status" IN ('open', 'accepted', 'overridden'))
);
-- One judgement per call: a replayed post-call job collides instead of asking twice.
CREATE UNIQUE INDEX "review_items_call_id_key" ON "review_items" ("call_id") WHERE "call_id" IS NOT NULL;
CREATE INDEX "review_items_tenant_id_status_created_at_idx" ON "review_items" ("tenant_id", "status", "created_at");
CREATE INDEX "review_items_lead_id_idx" ON "review_items" ("lead_id");

-- `dedupe_key` makes a rule-made task exactly-once ("stuck:<lead>:<stage>:<since>").
CREATE TABLE "tasks" (
  "id"               uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"        uuid NOT NULL,
  "lead_id"          uuid NOT NULL,
  "title"            text NOT NULL,
  "due_at"           timestamp(3),
  "assignee_user_id" uuid,
  "origin"           text NOT NULL DEFAULT 'manual',
  "status"           text NOT NULL DEFAULT 'open',
  "dedupe_key"       text,
  "completed_at"     timestamp(3),
  "completed_by"     uuid,
  "created_by"       uuid,
  "created_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "tasks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tasks_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "tasks_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON UPDATE CASCADE,
  CONSTRAINT "tasks_origin_check" CHECK ("origin" IN ('stage_rule', 'stuck', 'ai', 'manual', 'time_rule')),
  CONSTRAINT "tasks_status_check" CHECK ("status" IN ('open', 'done', 'cancelled'))
);
CREATE UNIQUE INDEX "tasks_tenant_id_dedupe_key_key" ON "tasks" ("tenant_id", "dedupe_key") WHERE "dedupe_key" IS NOT NULL;
CREATE INDEX "tasks_tenant_id_status_due_at_idx" ON "tasks" ("tenant_id", "status", "due_at");
CREATE INDEX "tasks_lead_id_idx" ON "tasks" ("lead_id");

-- The workspace's default call rules per funnel type (CRM §7.1, screen C5).
CREATE TABLE "playbooks" (
  "id"          uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"   uuid NOT NULL,
  "funnel_type" text NOT NULL,
  "is_default"  boolean NOT NULL DEFAULT true,
  "rules_json"  jsonb NOT NULL,
  "updated_by"  uuid,
  "created_at"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "playbooks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "playbooks_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "playbooks_funnel_type_check" CHECK ("funnel_type" IN ('inbound', 'outbound'))
);
CREATE UNIQUE INDEX "playbooks_tenant_id_funnel_type_key" ON "playbooks" ("tenant_id", "funnel_type");

ALTER TABLE "calls"
  ADD COLUMN "lead_id" uuid,
  ADD COLUMN "dial_attempt_id" uuid,
  ADD CONSTRAINT "calls_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "calls_dial_attempt_id_fkey" FOREIGN KEY ("dial_attempt_id") REFERENCES "dial_attempts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "calls_lead_id_idx" ON "calls" ("lead_id") WHERE "lead_id" IS NOT NULL;

ALTER TABLE "agents"
  ADD COLUMN "funnel_id" uuid,
  ADD CONSTRAINT "agents_funnel_id_fkey" FOREIGN KEY ("funnel_id") REFERENCES "funnels"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The `funnels.playbook_version` this version's stage playbook was written from.
ALTER TABLE "agent_versions" ADD COLUMN "playbook_version" integer;

-- A dial to a lead is an outbound attempt like a callback, but returns no call,
-- so `source_call_id` is no longer required.
ALTER TABLE "outbound_calls"
  ADD COLUMN "source" text NOT NULL DEFAULT 'callback',
  ADD COLUMN "lead_id" uuid,
  ALTER COLUMN "source_call_id" DROP NOT NULL,
  ADD CONSTRAINT "outbound_calls_source_check" CHECK ("source" IN ('callback', 'lead')),
  ADD CONSTRAINT "outbound_calls_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  -- Each source names what it rings: a callback its call, a dial its lead.
  ADD CONSTRAINT "outbound_calls_source_target_check" CHECK (
    ("source" = 'callback' AND "source_call_id" IS NOT NULL) OR ("source" = 'lead' AND "lead_id" IS NOT NULL)
  ) NOT VALID;
ALTER TABLE "outbound_calls" VALIDATE CONSTRAINT "outbound_calls_source_target_check";
CREATE INDEX "outbound_calls_tenant_id_source_local_day_idx" ON "outbound_calls" ("tenant_id", "source", "local_day");

-- Grants. Default deny: the customer role gets only what is listed.
GRANT SELECT ON TABLE "funnel_templates" TO portal_app;

GRANT SELECT, INSERT, UPDATE ON TABLE
  "funnels", "contacts", "lead_lists", "leads", "import_jobs", "import_rows",
  "call_queue", "dial_attempts", "review_items", "tasks", "playbooks"
  TO portal_app;
-- A stage with no lead and no history may be deleted; a channel may be removed.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "stages", "intake_channels" TO portal_app;
-- History: insert and read, never change.
GRANT SELECT, INSERT ON TABLE "stage_history", "lead_activities", "consent_records" TO portal_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "funnel_templates", "funnels", "stages", "contacts", "lead_lists", "leads",
  "intake_channels", "import_jobs", "import_rows", "call_queue", "dial_attempts",
  "review_items", "tasks", "playbooks"
  TO portal_admin;
GRANT SELECT, INSERT ON TABLE "consent_records" TO portal_admin;
-- UPDATE for the §17 retention redaction only; the trigger below refuses anything else.
GRANT SELECT, INSERT, UPDATE ON TABLE "stage_history", "lead_activities" TO portal_admin;

-- History is append-only for every role. The columns named in TG_ARGV quote a caller and
-- may be cleared, never rewritten: §17 retention purges the transcript they came from.
CREATE OR REPLACE FUNCTION app.reject_history_rewrite() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  col     text;
  new_row jsonb;
  old_row jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'append_only_violation: DELETE on % is not allowed', TG_TABLE_NAME
      USING ERRCODE = '42501', HINT = 'History is append-only. Write a compensating row instead.';
  END IF;

  new_row := to_jsonb(NEW);
  old_row := to_jsonb(OLD);
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF (new_row -> col) IS DISTINCT FROM (old_row -> col) AND (new_row -> col) <> 'null'::jsonb THEN
      RAISE EXCEPTION 'append_only_violation: % on % may only be cleared, not rewritten', col, TG_TABLE_NAME
        USING ERRCODE = '42501', HINT = 'History is append-only. Write a compensating row instead.';
    END IF;
    new_row := new_row - col;
    old_row := old_row - col;
  END LOOP;

  IF new_row IS DISTINCT FROM old_row THEN
    RAISE EXCEPTION 'append_only_violation: UPDATE on % is not allowed', TG_TABLE_NAME
      USING ERRCODE = '42501', HINT = 'History is append-only. Write a compensating row instead.';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER stage_history_append_only
  BEFORE UPDATE OR DELETE ON "stage_history"
  FOR EACH ROW EXECUTE FUNCTION app.reject_history_rewrite('evidence_json', 'reason');

CREATE TRIGGER lead_activities_append_only
  BEFORE UPDATE OR DELETE ON "lead_activities"
  FOR EACH ROW EXECUTE FUNCTION app.reject_history_rewrite('payload_json');

CREATE TRIGGER consent_records_append_only
  BEFORE UPDATE OR DELETE ON "consent_records"
  FOR EACH ROW EXECUTE FUNCTION app.reject_history_mutation();

-- RLS: the workspace predicate for the customer role, everything for the admin role.
-- `funnel_templates` is a global catalogue and has none, like `templates`.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'funnels', 'stages', 'contacts', 'lead_lists', 'leads', 'intake_channels',
    'import_jobs', 'import_rows', 'call_queue', 'dial_attempts', 'stage_history',
    'lead_activities', 'consent_records', 'review_items', 'tasks', 'playbooks'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO portal_app
         USING (tenant_id = app.current_tenant_id())
         WITH CHECK (tenant_id = app.current_tenant_id())',
      t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO portal_admin USING (true) WITH CHECK (true)',
      t || '_admin_all', t);
  END LOOP;
END
$$;
