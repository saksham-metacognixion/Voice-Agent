-- Calling consent heard on a call of ours, as a suggestion a member confirms (ADR 0053 §18).
-- Additive: one table, two wider checks, one new check, three triggers.

-- A lead may hold consent that was heard on a call. Only a confirmed suggestion writes it.
ALTER TABLE "leads" DROP CONSTRAINT "leads_consent_source_check";
ALTER TABLE "leads" ADD CONSTRAINT "leads_consent_source_check"
  CHECK ("consent_source" IN ('web_form', 'phone_optin', 'written', 'existing_customer', 'other', 'call', 'none'));

-- The after-call job has no user: a grant from a call always names the member who confirmed it.
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_call_grant_attested_check"
  CHECK ("kind" <> 'granted' OR "source" <> 'call' OR "attested_by_user_id" IS NOT NULL) NOT VALID;

CREATE TABLE "consent_suggestions" (
  "id"                uuid NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"         uuid NOT NULL,
  "lead_id"           uuid NOT NULL,
  "contact_id"        uuid NOT NULL,
  "call_id"           text NOT NULL,
  "call_at"           timestamp(3) NOT NULL,
  "caller_number"     text,
  -- The transcript's own turns. Cleared with the call's transcript (§17) unless confirmed first,
  -- when the consent record holds its own copy.
  "agent_question"    text,
  "caller_words"      text,
  "status"            text NOT NULL DEFAULT 'pending',
  -- withdrawn | dnc | lead_gone | superseded, for a cancelled one.
  "cancel_reason"     text,
  "reject_reason"     text,
  "resolved_by"       uuid,
  "resolved_at"       timestamp(3),
  "consent_record_id" uuid,
  "expires_at"        timestamp(3) NOT NULL,
  "created_at"        timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "consent_suggestions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "consent_suggestions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "consent_suggestions_lead_id_fkey" FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON UPDATE CASCADE,
  CONSTRAINT "consent_suggestions_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id"),
  CONSTRAINT "consent_suggestions_consent_record_id_fkey" FOREIGN KEY ("consent_record_id") REFERENCES "consent_records"("id"),
  CONSTRAINT "consent_suggestions_status_check" CHECK ("status" IN ('pending', 'confirmed', 'rejected', 'cancelled', 'expired')),
  -- Confirmed means a member did it and a consent record exists.
  CONSTRAINT "consent_suggestions_confirmed_check" CHECK ("status" <> 'confirmed' OR ("consent_record_id" IS NOT NULL AND "resolved_by" IS NOT NULL))
);
-- One suggestion per call: a replayed webhook adds nothing.
CREATE UNIQUE INDEX "consent_suggestions_call_id_key" ON "consent_suggestions" ("call_id");
-- One waiting per lead.
CREATE UNIQUE INDEX "consent_suggestions_one_pending_per_lead_idx" ON "consent_suggestions" ("lead_id") WHERE "status" = 'pending';
CREATE INDEX "consent_suggestions_tenant_id_status_idx" ON "consent_suggestions" ("tenant_id", "status");

-- The customer role reads suggestions and resolves them. It never creates one, never deletes
-- one and never touches what was heard.
GRANT SELECT ON TABLE "consent_suggestions" TO portal_app;
GRANT UPDATE ("status", "cancel_reason", "reject_reason", "resolved_by", "resolved_at", "consent_record_id") ON TABLE "consent_suggestions" TO portal_app;
GRANT SELECT, INSERT, UPDATE ON TABLE "consent_suggestions" TO portal_admin;

ALTER TABLE "consent_suggestions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "consent_suggestions_tenant_isolation" ON "consent_suggestions" FOR ALL TO portal_app
  USING (tenant_id = app.current_tenant_id()) WITH CHECK (tenant_id = app.current_tenant_id());
CREATE POLICY "consent_suggestions_admin_all" ON "consent_suggestions" FOR ALL TO portal_admin USING (true) WITH CHECK (true);

-- A suggestion is settled once. Nothing brings one back, whoever asks.
CREATE FUNCTION app.guard_consent_suggestion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'consent_suggestions: a settled suggestion cannot change status' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER consent_suggestions_settle_once
  BEFORE UPDATE ON "consent_suggestions"
  FOR EACH ROW EXECUTE FUNCTION app.guard_consent_suggestion();

-- A withdrawal ends what was waiting for that lead, whoever recorded it.
CREATE FUNCTION app.cancel_consent_suggestions_on_withdrawal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'withdrawn' AND NEW.lead_id IS NOT NULL THEN
    UPDATE consent_suggestions SET status = 'cancelled', cancel_reason = 'withdrawn', resolved_at = now()
    WHERE lead_id = NEW.lead_id AND status = 'pending';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER consent_records_cancel_suggestions
  AFTER INSERT ON "consent_records"
  FOR EACH ROW EXECUTE FUNCTION app.cancel_consent_suggestions_on_withdrawal();

-- A lead that is deleted or merged away takes its waiting suggestion with it.
CREATE FUNCTION app.cancel_consent_suggestions_on_lead_gone() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL) OR (NEW.merged_into_id IS NOT NULL AND OLD.merged_into_id IS NULL) THEN
    UPDATE consent_suggestions SET status = 'cancelled', cancel_reason = 'lead_gone', resolved_at = now()
    WHERE lead_id = NEW.id AND status = 'pending';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER leads_cancel_consent_suggestions
  AFTER UPDATE OF "deleted_at", "merged_into_id" ON "leads"
  FOR EACH ROW EXECUTE FUNCTION app.cancel_consent_suggestions_on_lead_gone();

-- A number put on the do-not-call list, from a lead's card, Settings or a call: every lead of
-- that number loses the consent it shows (a `withdrawn` record beside the grants, which stay)
-- and whatever suggestion was waiting. The list itself is what blocks a dial; this keeps the
-- lead from showing consent the person has taken back.
CREATE FUNCTION app.withdraw_consent_on_dnc() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  l record;
BEGIN
  FOR l IN
    SELECT ld.id, ld.contact_id, ld.consent_source
    FROM contacts p JOIN leads ld ON ld.contact_id = p.id AND ld.tenant_id = p.tenant_id
    WHERE p.tenant_id = NEW.tenant_id AND p.phone_e164 = NEW.e164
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
CREATE TRIGGER dnc_entries_withdraw_consent
  AFTER INSERT ON "dnc_entries"
  FOR EACH ROW EXECUTE FUNCTION app.withdraw_consent_on_dnc();

INSERT INTO "feature_flags" ("key", "description", "default_on", "rollout_pct")
VALUES ('leads_consent_suggestions', 'Leads: the after-call read suggests calling consent it heard on a call, for a member to confirm (ADR 0053 §18). Off until the accuracy run.', false, 0)
ON CONFLICT ("key") DO NOTHING;
