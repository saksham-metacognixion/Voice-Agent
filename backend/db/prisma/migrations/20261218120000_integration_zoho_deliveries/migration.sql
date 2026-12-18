-- ADR 0055 (Zoho, 18 Dec): lead events are sent to Zoho CRM as well.
-- Hand-written and additive: two wider checks and two catalogue rows. The triggers that write
-- the outbox already take the provider from the automation's app, so they are unchanged.

ALTER TABLE "integration_links" DROP CONSTRAINT "integration_links_provider_check";
ALTER TABLE "integration_links" ADD CONSTRAINT "integration_links_provider_check" CHECK ("provider" IN ('hubspot', 'zoho'));

ALTER TABLE "integration_deliveries" DROP CONSTRAINT "integration_deliveries_provider_check";
ALTER TABLE "integration_deliveries" ADD CONSTRAINT "integration_deliveries_provider_check" CHECK ("provider" IN ('hubspot', 'zoho'));

-- The catalogue rows are made here as well as by the seed: a deploy migrates and does not seed.
-- `app_name` in lower case is the connection's provider, which is how a row finds its connection.
INSERT INTO "integration_automations" ("id", "name", "description", "event", "app_name", "position")
VALUES
  ('lead_created_zoho_lead', 'New lead to Zoho CRM lead',
   'When a lead is created, add them to Zoho CRM as a lead.',
   'lead.created', 'Zoho', 15),
  ('stage_changed_zoho_lead', 'Stage change to Zoho CRM lead',
   'When a lead moves to another stage, update the matching Zoho CRM lead.',
   'lead.stage_changed', 'Zoho', 33)
ON CONFLICT ("id") DO NOTHING;
