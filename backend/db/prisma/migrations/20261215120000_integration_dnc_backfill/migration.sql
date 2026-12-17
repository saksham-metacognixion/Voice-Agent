-- ADR 0055 addendum (15 Dec): do-not-call reaches the other product, and leads from before a
-- connection can be sent on request.
-- Hand-written: `prisma migrate dev` will not regenerate the checks or the trigger.
-- Additive only: a wider check, a column that may now be empty, one catalogue row, one trigger.

ALTER TABLE "integration_automations" DROP CONSTRAINT "integration_automations_event_check";
ALTER TABLE "integration_automations" ADD CONSTRAINT "integration_automations_event_check"
  CHECK ("event" IN ('lead.created', 'lead.stage_changed', 'lead.dnc_changed', 'call.completed', 'call.missed'));

-- A do-not-call change is not a stage event, so its row names no `stage_history` row.
ALTER TABLE "integration_deliveries" ALTER COLUMN "stage_history_id" DROP NOT NULL;

-- The catalogue row is made here as well as by the seed: a deploy migrates and does not seed.
INSERT INTO "integration_automations" ("id", "name", "description", "event", "app_name", "position")
VALUES ('dnc_changed_hubspot_contact', 'Do not call to HubSpot contact',
        'When a lead is put on or taken off your do-not-call list, mark the matching HubSpot contact.',
        'lead.dnc_changed', 'HubSpot', 35)
ON CONFLICT ("id") DO NOTHING;

-- Every do-not-call change is a `dnc_entries` row added or removed, whoever made it (a lead's
-- card, a call, Settings, the after-call job). One outbox row per lead of that number, written
-- in the same transaction. The row says only "this lead's do-not-call state changed": the
-- sender reads the list as it is when it sends, so an add and a remove in any order end right.
CREATE FUNCTION app.queue_dnc_integration_delivery() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entry dnc_entries%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN entry := OLD; ELSE entry := NEW; END IF;
  -- A workspace being deleted takes its list with it; nothing is owed for that.
  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = entry.tenant_id) THEN RETURN NULL; END IF;

  INSERT INTO integration_deliveries (tenant_id, provider, automation_id, event, lead_id, dedupe_key)
  SELECT entry.tenant_id, c.provider, a.id, a.event, l.id,
         a.id || ':' || l.id || ':dnc:' || entry.id || ':' || lower(TG_OP)
  FROM contacts p
  JOIN leads l ON l.contact_id = p.id AND l.tenant_id = p.tenant_id AND l.deleted_at IS NULL AND l.merged_into_id IS NULL
  JOIN workspace_automations w ON w.tenant_id = p.tenant_id AND w.enabled
  JOIN integration_automations a ON a.id = w.automation_id AND a.active AND a.event = 'lead.dnc_changed'
  JOIN integration_connections c ON c.tenant_id = w.tenant_id AND c.provider = lower(a.app_name) AND c.status = 'active'
  WHERE p.tenant_id = entry.tenant_id AND p.phone_e164 = entry.e164
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER dnc_entries_integration_delivery
  AFTER INSERT OR DELETE ON "dnc_entries"
  FOR EACH ROW EXECUTE FUNCTION app.queue_dnc_integration_delivery();
