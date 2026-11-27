-- ADR 0051: the business's own Google Calendar, connected so the agent can book into it.
-- Hand-written: `prisma migrate dev` will not regenerate the RLS or the grants.

CREATE TYPE "calendar_connection_status" AS ENUM ('active', 'needs_reconnect');

-- One connection per workspace (`tenant_id` is unique). The refresh token is an envelope
-- (AES-256-GCM, data key wrapped by KMS), never the token; access tokens are not stored.
CREATE TABLE "calendar_connections" (
  "id"                 uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"          uuid NOT NULL,
  "provider"           text NOT NULL DEFAULT 'google',
  "account_email"      text,
  "refresh_token_json" jsonb NOT NULL,
  "scopes"             text[] NOT NULL DEFAULT ARRAY[]::text[],
  "status"             "calendar_connection_status" NOT NULL DEFAULT 'active',
  "calendar_id"        text,
  "calendar_name"      text,
  "calendar_timezone"  text,
  "connected_by"       uuid,
  "connected_at"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at"         timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"         timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "calendar_connections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_connections_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_connections_connected_by_fkey" FOREIGN KEY ("connected_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "calendar_connections_tenant_id_key" ON "calendar_connections" ("tenant_id");

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "calendar_connections" TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "calendar_connections" TO portal_admin;

ALTER TABLE "calendar_connections" ENABLE ROW LEVEL SECURITY;

CREATE POLICY calendar_connections_tenant_isolation ON "calendar_connections" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());

CREATE POLICY calendar_connections_admin_all ON "calendar_connections" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);
