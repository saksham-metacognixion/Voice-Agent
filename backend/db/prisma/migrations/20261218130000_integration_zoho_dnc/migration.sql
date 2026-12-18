-- ADR 0056 (18 Dec): a do-not-call change is sent to Zoho CRM as well.
-- Hand-written and additive: one catalogue row. The trigger on `dnc_entries` already writes a
-- row for every switched-on `lead.dnc_changed` automation whose app is connected.

INSERT INTO "integration_automations" ("id", "name", "description", "event", "app_name", "position")
VALUES ('dnc_changed_zoho_lead', 'Do not call to Zoho CRM lead',
        'When a lead is put on or taken off your do-not-call list, mark the matching Zoho CRM lead.',
        'lead.dnc_changed', 'Zoho', 37)
ON CONFLICT ("id") DO NOTHING;
