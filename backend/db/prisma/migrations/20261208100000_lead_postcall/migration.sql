-- Leads: the post-call job and a stage's "hand off" call behaviour (CRM §9, §5.4; ADR 0053 §16).
-- Additive only.

-- When `lead-postcall` finished with a call. The update that sets it is the job's claim:
-- a replayed `call_analyzed` finds it set and writes nothing a second time.
ALTER TABLE "calls" ADD COLUMN "lead_processed_at" TIMESTAMP(3);

-- The funnel a stage whose call behaviour is `handoff` hands its leads to (CRM §5.4
-- "hand off to funnel X"). Null = no target chosen yet: nothing is handed off.
ALTER TABLE "stages" ADD COLUMN "handoff_funnel_id" UUID;
ALTER TABLE "stages"
  ADD CONSTRAINT "stages_handoff_funnel_id_fkey" FOREIGN KEY ("handoff_funnel_id") REFERENCES "funnels"("id") ON DELETE SET NULL ON UPDATE CASCADE;
