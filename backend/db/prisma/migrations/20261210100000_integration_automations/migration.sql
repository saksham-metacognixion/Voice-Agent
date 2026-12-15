-- The integrations catalogue (Settings → Integrations) and what each workspace has switched
-- on. Additive only. Nothing here runs an automation.

-- The catalogue: global, staff-managed, read by everyone (as `funnel_templates`).
CREATE TABLE "integration_automations" (
  "id"          text NOT NULL,
  "name"        text NOT NULL,
  "description" text NOT NULL,
  "event"       text NOT NULL,
  "app_name"    text NOT NULL,
  "position"    integer NOT NULL DEFAULT 0,
  "active"      boolean NOT NULL DEFAULT true,
  "created_at"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "integration_automations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_automations_id_check" CHECK ("id" ~ '^[a-z0-9_]{3,60}$'),
  CONSTRAINT "integration_automations_event_check" CHECK ("event" IN ('lead.created', 'lead.stage_changed', 'call.completed', 'call.missed'))
);

-- One row per automation a workspace has ever switched on. Switching off keeps the row.
CREATE TABLE "workspace_automations" (
  "id"            uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"     uuid NOT NULL,
  "automation_id" text NOT NULL,
  "enabled"       boolean NOT NULL DEFAULT true,
  "changed_by"    uuid,
  "changed_at"    timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at"    timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workspace_automations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workspace_automations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "workspace_automations_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "integration_automations"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "workspace_automations_tenant_automation_key" ON "workspace_automations" ("tenant_id", "automation_id");

GRANT SELECT ON TABLE "integration_automations" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_automations" TO portal_admin;

GRANT SELECT, INSERT, UPDATE ON TABLE "workspace_automations" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "workspace_automations" TO portal_admin;

ALTER TABLE "workspace_automations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_automations_tenant_isolation ON "workspace_automations" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY workspace_automations_admin_all ON "workspace_automations" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);
