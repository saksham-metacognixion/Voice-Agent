-- ADR 0055 §5, §7: what a lead event owes another product, and which record there is the lead's.
-- Hand-written: `prisma migrate dev` will not regenerate the RLS, the grants or the trigger.
-- Additive only.

-- The record in the other product that a lead was matched to or created as. Later sends go to
-- this id and search for nothing.
CREATE TABLE "integration_links" (
  "id"          uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"   uuid NOT NULL,
  "provider"    text NOT NULL,
  "lead_id"     uuid NOT NULL,
  "external_id" text NOT NULL,
  "created_at"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "integration_links_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_links_provider_check" CHECK ("provider" IN ('hubspot')),
  CONSTRAINT "integration_links_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "integration_links_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "integration_links_tenant_provider_lead_key" ON "integration_links" ("tenant_id", "provider", "lead_id");

-- The outbox: one row per (automation, lead event). `pending` rows are sent by the worker,
-- oldest first per lead.
CREATE TABLE "integration_deliveries" (
  "id"               uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"        uuid NOT NULL,
  "provider"         text NOT NULL,
  "automation_id"    text NOT NULL,
  "event"            text NOT NULL,
  "lead_id"          uuid NOT NULL,
  "stage_history_id" uuid NOT NULL,
  "dedupe_key"       text NOT NULL,
  "status"           text NOT NULL DEFAULT 'pending',
  "reason"           text,
  "attempts"         integer NOT NULL DEFAULT 0,
  "next_attempt_at"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "external_id"      text,
  "settled_at"       timestamp(3),
  "created_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "integration_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_deliveries_provider_check" CHECK ("provider" IN ('hubspot')),
  CONSTRAINT "integration_deliveries_status_check" CHECK ("status" IN ('pending', 'sent', 'skipped', 'ambiguous', 'failed')),
  CONSTRAINT "integration_deliveries_settled_check" CHECK (("status" = 'pending') = ("settled_at" IS NULL)),
  CONSTRAINT "integration_deliveries_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "integration_deliveries_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "integration_automations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "integration_deliveries_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "integration_deliveries_dedupe_key" ON "integration_deliveries" ("dedupe_key");
CREATE INDEX "integration_deliveries_due_idx" ON "integration_deliveries" ("next_attempt_at") WHERE "status" = 'pending';
CREATE INDEX "integration_deliveries_lead_idx" ON "integration_deliveries" ("lead_id", "created_at");
CREATE INDEX "integration_deliveries_tenant_automation_idx" ON "integration_deliveries" ("tenant_id", "automation_id", "settled_at");

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_links" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_links" TO portal_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_deliveries" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_deliveries" TO portal_admin;

ALTER TABLE "integration_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "integration_deliveries" ENABLE ROW LEVEL SECURITY;

CREATE POLICY integration_links_tenant_isolation ON "integration_links" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY integration_links_admin_all ON "integration_links" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);

CREATE POLICY integration_deliveries_tenant_isolation ON "integration_deliveries" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY integration_deliveries_admin_all ON "integration_deliveries" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);

-- Every lead event is a `stage_history` row (a new lead enters with no `from_stage_id`), so the
-- outbox row is written here, in the transaction of the lead write itself, whichever service
-- or job made it. A row is written only for an automation the workspace has switched on whose
-- app is connected right now; the plan and the flags are asked when the row is sent.
-- A `skip` row is a stage passed on the way to the row that follows it, and a row that stays
-- at its stage is not a change.
CREATE FUNCTION app.queue_lead_integration_delivery() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lead_event text;
BEGIN
  IF NEW.from_stage_id IS NULL THEN
    lead_event := 'lead.created';
  ELSIF NEW.decision <> 'skip' AND NEW.from_stage_id <> NEW.to_stage_id THEN
    lead_event := 'lead.stage_changed';
  ELSE
    RETURN NEW;
  END IF;

  INSERT INTO integration_deliveries (tenant_id, provider, automation_id, event, lead_id, stage_history_id, dedupe_key)
  SELECT NEW.tenant_id, c.provider, a.id, a.event, NEW.lead_id, NEW.id, a.id || ':' || NEW.lead_id || ':' || NEW.id
  FROM workspace_automations w
  JOIN integration_automations a ON a.id = w.automation_id AND a.active AND a.event = lead_event
  JOIN integration_connections c ON c.tenant_id = w.tenant_id AND c.provider = lower(a.app_name) AND c.status = 'active'
  WHERE w.tenant_id = NEW.tenant_id AND w.enabled
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER stage_history_integration_delivery
  AFTER INSERT ON "stage_history"
  FOR EACH ROW EXECUTE FUNCTION app.queue_lead_integration_delivery();
