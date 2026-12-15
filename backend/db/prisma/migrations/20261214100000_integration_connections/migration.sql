-- ADR 0055: a workspace's connection to another product (HubSpot first).
-- Hand-written: `prisma migrate dev` will not regenerate the RLS or the grants. Additive only.

-- One connection per workspace per provider. The refresh token is an envelope (AES-256-GCM,
-- data key wrapped by KMS), never the token; access tokens are not stored.
CREATE TABLE "integration_connections" (
  "id"                 uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"          uuid NOT NULL,
  "provider"           text NOT NULL,
  "account_id"         text NOT NULL,
  "account_name"       text,
  "account_email"      text,
  "refresh_token_json" jsonb NOT NULL,
  "scopes"             text[] NOT NULL DEFAULT ARRAY[]::text[],
  "status"             text NOT NULL DEFAULT 'active',
  "connected_by"       uuid,
  "connected_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at"         timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"         timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "integration_connections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integration_connections_provider_check" CHECK ("provider" IN ('hubspot')),
  CONSTRAINT "integration_connections_status_check" CHECK ("status" IN ('active', 'needs_reconnect')),
  CONSTRAINT "integration_connections_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "integration_connections_connected_by_fkey" FOREIGN KEY ("connected_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "integration_connections_tenant_provider_key" ON "integration_connections" ("tenant_id", "provider");

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_connections" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "integration_connections" TO portal_admin;

ALTER TABLE "integration_connections" ENABLE ROW LEVEL SECURITY;

CREATE POLICY integration_connections_tenant_isolation ON "integration_connections" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());

CREATE POLICY integration_connections_admin_all ON "integration_connections" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);
