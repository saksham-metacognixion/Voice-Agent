-- ADR 0050 (1 Dec): the after-call check found the agent saying an appointment was booked
-- or confirmed on a call that has no confirmed booking. Set once by the worker; null = no mismatch found.
ALTER TABLE "calls" ADD COLUMN "booking_mismatch_at" timestamp(3);
