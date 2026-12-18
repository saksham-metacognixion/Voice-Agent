-- ADR 0056 (18 Dec), inbound: a view of Zoho CRM's Leads module is brought in as leads.
-- Hand-written and additive: one wider check. A Zoho run is a row of the same table, and the
-- "one running per workspace and provider" index already covers it.

ALTER TABLE "integration_imports" DROP CONSTRAINT "integration_imports_provider_check";
ALTER TABLE "integration_imports" ADD CONSTRAINT "integration_imports_provider_check" CHECK ("provider" IN ('hubspot', 'zoho'));
