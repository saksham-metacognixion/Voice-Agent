-- ADR 0055 inbound (17 Dec): contacts of a HubSpot list brought in as leads, one run per row.
-- Hand-written: `prisma migrate dev` will not regenerate the RLS, the grants or the partial index.
-- Additive only: one table and one index.

CREATE TABLE "integration_imports" (
  "id"                  uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"           uuid NOT NULL,
  "provider"            text NOT NULL,
  "external_list_id"    text NOT NULL,
  "external_list_name"  text,
  "external_list_size"  integer,
  "funnel_id"           uuid,
  "status"              text NOT NULL DEFAULT 'running',
  -- Where the next page of the list starts; null before the first page.
  "cursor"              text,
  "read_count"          integer NOT NULL DEFAULT 0,
  "created_count"       integer NOT NULL DEFAULT 0,
  "existing_count"      integer NOT NULL DEFAULT 0,
  "no_phone_count"      integer NOT NULL DEFAULT 0,
  "invalid_phone_count" integer NOT NULL DEFAULT 0,
  "gone_count"          integer NOT NULL DEFAULT 0,
  "stopped"             text,
  "failure"             text,
  "started_by"          uuid,
  "finished_at"         timestamp(3),
  "created_at"          timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"          timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "integration_imports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_imports_provider_check" CHECK ("provider" IN ('hubspot')),
  CONSTRAINT "integration_imports_status_check" CHECK ("status" IN ('running', 'done', 'failed')),
  CONSTRAINT "integration_imports_finished_check" CHECK (("status" = 'running') = ("finished_at" IS NULL)),
  CONSTRAINT "integration_imports_failure_check" CHECK (("status" = 'failed') = ("failure" IS NOT NULL)),
  CONSTRAINT "integration_imports_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "integration_imports_funnel_id_fkey" FOREIGN KEY ("funnel_id") REFERENCES "funnels"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "integration_imports_started_by_fkey" FOREIGN KEY ("started_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
-- One run at a time per workspace and product: a second request collides here.
CREATE UNIQUE INDEX "integration_imports_one_running_idx" ON "integration_imports" ("tenant_id", "provider") WHERE "status" = 'running';
CREATE INDEX "integration_imports_tenant_created_idx" ON "integration_imports" ("tenant_id", "created_at" DESC);

-- A run asks, page by page, which of the list's contacts already are leads.
CREATE INDEX "integration_links_external_idx" ON "integration_links" ("tenant_id", "provider", "external_id");

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_imports" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_imports" TO portal_admin;

ALTER TABLE "integration_imports" ENABLE ROW LEVEL SECURITY;

CREATE POLICY integration_imports_tenant_isolation ON "integration_imports" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY integration_imports_admin_all ON "integration_imports" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);
