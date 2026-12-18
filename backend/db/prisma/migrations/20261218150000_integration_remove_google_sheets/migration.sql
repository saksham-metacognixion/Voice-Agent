-- 18 Dec: Google Sheets leaves the integrations catalogue. It never had a connector, so its
-- three automations could be switched on and never sent anything.
-- Hand-written. The switches go first: both tables reference the catalogue with ON DELETE RESTRICT.
-- `audit_log` rows that name these ids are history and stay.

DELETE FROM "integration_deliveries"
WHERE "automation_id" IN ('lead_created_sheets_row', 'call_completed_sheets_row', 'call_missed_sheets_row');

DELETE FROM "workspace_automations"
WHERE "automation_id" IN ('lead_created_sheets_row', 'call_completed_sheets_row', 'call_missed_sheets_row');

DELETE FROM "integration_automations"
WHERE "id" IN ('lead_created_sheets_row', 'call_completed_sheets_row', 'call_missed_sheets_row');
