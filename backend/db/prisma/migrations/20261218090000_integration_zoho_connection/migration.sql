-- ADR 0055: Zoho CRM as a second product a workspace can connect. The connection only:
-- links, deliveries and imports still take 'hubspot' alone until Zoho sends anything.
-- Hand-written and additive: code from before this migration never writes a 'zoho' row.

ALTER TABLE "integration_connections" DROP CONSTRAINT "integration_connections_provider_check";
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_provider_check" CHECK ("provider" IN ('hubspot', 'zoho'));

-- A Zoho account lives in one data centre. `region` is the one Zoho named at sign-in (it picks
-- the token server and the client secret); `api_domain` is where that account's API is asked.
-- Both are null for a product that has one address for everybody.
ALTER TABLE "integration_connections" ADD COLUMN "region" text;
ALTER TABLE "integration_connections" ADD COLUMN "api_domain" text;
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_zoho_region_check"
  CHECK ("provider" <> 'zoho' OR ("region" IS NOT NULL AND "api_domain" IS NOT NULL));
