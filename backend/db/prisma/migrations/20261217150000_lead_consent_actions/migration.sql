-- Calling consent recorded on a lead after it was created, and taken back (ADR 0053 §17),
-- plus the count of existing leads a HubSpot import filled an empty detail on (ADR 0055).
-- Additive: two nullable or defaulted columns and one wider check.

-- Who agreed, as the member recording it was told. The member is `attested_by_user_id`.
ALTER TABLE "consent_records" ADD COLUMN "given_by" text;

-- The card's timeline gains `consent` (recorded / withdrawn).
ALTER TABLE "lead_activities" DROP CONSTRAINT "lead_activities_type_check";
ALTER TABLE "lead_activities" ADD CONSTRAINT "lead_activities_type_check"
  CHECK ("type" IN ('import', 'rule', 'dial', 'call', 'stage', 'field_update', 'note', 'task', 'dnc', 'handoff', 'stuck', 'merge', 'consent'));

ALTER TABLE "integration_imports" ADD COLUMN "updated_count" integer NOT NULL DEFAULT 0;
