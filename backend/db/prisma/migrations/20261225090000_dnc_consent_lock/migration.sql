-- The do-not-call trigger read each lead's consent without a lock, so consent being recorded on
-- a lead in another transaction was not seen and stayed on a number that had just been listed.
-- It now locks the lead rows of the number as it reads them: a grant in flight is waited for and
-- then withdrawn, and a grant that starts later waits for this insert and finds the number listed
-- (`LeadsService.loadLocked` takes the same row lock before it reads the list).
CREATE OR REPLACE FUNCTION app.withdraw_consent_on_dnc() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  l record;
BEGIN
  FOR l IN
    SELECT ld.id, ld.contact_id, ld.consent_source
    FROM contacts p JOIN leads ld ON ld.contact_id = p.id AND ld.tenant_id = p.tenant_id
    WHERE p.tenant_id = NEW.tenant_id AND p.phone_e164 = NEW.e164
    ORDER BY ld.id
    FOR UPDATE OF ld
  LOOP
    UPDATE consent_suggestions SET status = 'cancelled', cancel_reason = 'dnc', resolved_at = now()
    WHERE lead_id = l.id AND status = 'pending';
    IF l.consent_source <> 'none' THEN
      INSERT INTO consent_records (tenant_id, contact_id, lead_id, kind, source, captured_at, evidence_text)
      VALUES (NEW.tenant_id, l.contact_id, l.id, 'withdrawn', l.consent_source, now(), 'Added to the do-not-call list.');
      UPDATE leads SET consent_source = 'none', consent_at = NULL WHERE id = l.id;
      INSERT INTO lead_activities (tenant_id, lead_id, type, payload_json, actor_type)
      VALUES (NEW.tenant_id, l.id, 'consent', jsonb_build_object('kind', 'withdrawn', 'source', l.consent_source, 'via', 'dnc'), 'system');
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
