-- ADR 0052: booking settings per workspace, and one row per booking attempt.
-- Hand-written: `prisma migrate dev` will not regenerate the RLS, the grants, the partial
-- unique index or the exclusion constraint.

-- For "=" on uuid and text inside a GiST exclusion constraint. A trusted extension.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE "booking_settings" (
  "tenant_id"             uuid NOT NULL,
  "appointment_minutes"   integer NOT NULL,
  "buffer_before_minutes" integer NOT NULL DEFAULT 0,
  "buffer_after_minutes"  integer NOT NULL DEFAULT 0,
  "min_notice_minutes"    integer NOT NULL DEFAULT 60,
  "max_days_ahead"        integer NOT NULL DEFAULT 30,
  "hours_json"            jsonb NOT NULL,
  "updated_by"            uuid,
  "created_at"            timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"            timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "booking_settings_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "booking_settings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "booking_settings_lengths_check" CHECK (
    "appointment_minutes" > 0 AND "buffer_before_minutes" >= 0 AND "buffer_after_minutes" >= 0
    AND "min_notice_minutes" >= 0 AND "max_days_ahead" > 0
  )
);

-- `cancelled`: it was confirmed and the event is no longer in the calendar (the business
-- removed it there; there is no cancelling through us in v1).
CREATE TYPE "booking_status" AS ENUM ('pending', 'confirmed', 'failed', 'cancelled');

-- The id is also the calendar event's id (hex, no dashes), which is what lets an attempt
-- that was cut off be settled by asking the calendar whether the event exists.
CREATE TABLE "bookings" (
  "id"             uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"      uuid NOT NULL,
  "provider"       text NOT NULL DEFAULT 'google',
  "calendar_id"    text NOT NULL,
  "status"         "booking_status" NOT NULL DEFAULT 'pending',
  "starts_at"      timestamp(3) NOT NULL,
  "ends_at"        timestamp(3) NOT NULL,
  "timezone"       text NOT NULL,
  "caller_name"    text NOT NULL,
  "caller_phone"   text,
  "caller_email"   text,
  "notes"          text,
  "source"         text NOT NULL DEFAULT 'call',
  "call_id"        text,
  "agent_id"       uuid,
  "tool_call_id"   text,
  "event_link"     text,
  "failure_reason" text,
  "settled_at"     timestamp(3),
  "created_at"     timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"     timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bookings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bookings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "bookings_time_check" CHECK ("ends_at" > "starts_at"),
  -- Two bookings that hold their time never overlap on one calendar, whatever the code
  -- above did or did not lock. A failed or cancelled one holds nothing.
  CONSTRAINT "bookings_no_overlap_excl" EXCLUDE USING gist (
    "tenant_id" WITH =,
    "calendar_id" WITH =,
    tsrange("starts_at", "ends_at") WITH &&
  ) WHERE ("status" IN ('pending', 'confirmed'))
);

CREATE INDEX "bookings_tenant_id_starts_at_idx" ON "bookings" ("tenant_id", "starts_at");
CREATE INDEX "bookings_tenant_id_call_id_idx" ON "bookings" ("tenant_id", "call_id");

-- One attempt per tool invocation: the voice platform's retry repeats the id (ADR 0050).
CREATE UNIQUE INDEX "bookings_tool_call_once_idx" ON "bookings" ("tenant_id", "tool_call_id") WHERE "tool_call_id" IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "booking_settings" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "booking_settings" TO portal_admin;
GRANT SELECT, INSERT, UPDATE ON TABLE "bookings" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "bookings" TO portal_admin;

ALTER TABLE "booking_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bookings" ENABLE ROW LEVEL SECURITY;

CREATE POLICY booking_settings_tenant_isolation ON "booking_settings" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY booking_settings_admin_all ON "booking_settings" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);

CREATE POLICY bookings_tenant_isolation ON "bookings" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY bookings_admin_all ON "bookings" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);
