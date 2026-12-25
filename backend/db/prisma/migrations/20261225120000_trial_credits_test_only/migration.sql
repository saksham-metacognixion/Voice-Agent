-- Trial credits pay for browser test calls only (ADR 0059). A lot the free trial created is
-- marked, and the wallet draws it down only for a test call placed from the browser; rental,
-- real calls and every other charge leave it alone.
ALTER TABLE "credit_lots" ADD COLUMN "test_only" BOOLEAN NOT NULL DEFAULT false;

-- Every lot a trial grant created, old or new. The grant's ledger row names its lot.
UPDATE "credit_lots" l SET "test_only" = true
WHERE EXISTS (SELECT 1 FROM "credit_ledger" g WHERE g.lot_id = l.id AND g.reason = 'trial' AND g.delta > 0);
