-- Read-only report: free-trial grants per customer (ADR 0057).
--
-- One row per person who received more than one trial grant, as the creator of the
-- workspace (`audit_log` `workspace.created`) or, when no such row exists, as its owner.
-- Writes nothing. Run as the owner or portal_admin:
--
--   psql "$ADMIN_DATABASE_URL" -f backend/db/scripts/trial-grants-audit.sql
--
-- Set `\set all 1` before including it to list every customer with a trial, not only
-- the repeats.

\if :{?all}
\else
  \set all 0
\endif

WITH trial_rows AS (
  SELECT l.tenant_id, l.delta, l.created_at
  FROM credit_ledger l
  WHERE l.reason = 'trial'
),
creator AS (
  SELECT DISTINCT ON (a.target_id) a.target_id::uuid AS tenant_id, a.actor_user_id AS user_id
  FROM audit_log a
  WHERE a.action = 'workspace.created' AND a.actor_user_id IS NOT NULL
  ORDER BY a.target_id, a.created_at
),
owner AS (
  SELECT DISTINCT ON (m.tenant_id) m.tenant_id, m.user_id
  FROM memberships m
  WHERE m.role = 'owner'
  ORDER BY m.tenant_id, m.created_at
),
attributed AS (
  SELECT t.tenant_id, t.delta, t.created_at,
         COALESCE(c.user_id, o.user_id) AS user_id,
         CASE WHEN c.user_id IS NOT NULL THEN 'creator' WHEN o.user_id IS NOT NULL THEN 'owner' ELSE 'none' END AS attributed_by
  FROM trial_rows t
  LEFT JOIN creator c ON c.tenant_id = t.tenant_id
  LEFT JOIN owner o ON o.tenant_id = t.tenant_id
),
per_workspace AS (
  SELECT a.*,
         tn.name AS workspace_name,
         (SELECT COALESCE(SUM(l.delta), 0) FROM credit_ledger l WHERE l.tenant_id = a.tenant_id) AS balance,
         (SELECT COUNT(*) FROM purchases p WHERE p.tenant_id = a.tenant_id AND p.status IN ('paid', 'refunded')) AS paid_purchases,
         (SELECT COALESCE(SUM(p.credits), 0) FROM purchases p WHERE p.tenant_id = a.tenant_id AND p.status = 'paid') AS purchased_credits,
         (SELECT COALESCE(-SUM(l.delta), 0) FROM credit_ledger l WHERE l.tenant_id = a.tenant_id AND l.reason IN ('call', 'transfer')) AS credits_used_on_calls
  FROM attributed a
  JOIN tenants tn ON tn.id = a.tenant_id
),
per_customer AS (
  SELECT user_id,
         COUNT(*) AS trial_grants,
         SUM(delta) AS trial_credits,
         SUM(delta) - MIN(delta) FILTER (WHERE created_at = first_at) AS repeat_trial_credits,
         SUM(balance) AS balance_all_trial_workspaces,
         SUM(paid_purchases) AS paid_purchases,
         SUM(purchased_credits) AS purchased_credits,
         SUM(credits_used_on_calls) AS credits_used_on_calls,
         string_agg(attributed_by, ',' ORDER BY created_at) AS attributed_by,
         string_agg(workspace_name || ' (' || tenant_id || ')', '; ' ORDER BY created_at) AS workspaces,
         MIN(created_at) AS first_trial_at,
         MAX(created_at) AS last_trial_at
  FROM (SELECT p.*, MIN(created_at) OVER (PARTITION BY user_id) AS first_at FROM per_workspace p) x
  GROUP BY user_id
)
SELECT u.email, pc.*
FROM per_customer pc
LEFT JOIN users u ON u.id = pc.user_id
WHERE pc.trial_grants > 1 OR :all = 1
ORDER BY pc.trial_grants DESC, pc.trial_credits DESC;

-- Totals, and the trial rows that could not be attributed to anyone.
WITH trial_rows AS (
  SELECT l.tenant_id, l.delta FROM credit_ledger l WHERE l.reason = 'trial'
),
who AS (
  SELECT t.tenant_id, t.delta,
         COALESCE(
           (SELECT a.actor_user_id FROM audit_log a
             WHERE a.action = 'workspace.created' AND a.target_id = t.tenant_id::text AND a.actor_user_id IS NOT NULL
             ORDER BY a.created_at LIMIT 1),
           (SELECT m.user_id FROM memberships m WHERE m.tenant_id = t.tenant_id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1)
         ) AS user_id
  FROM trial_rows t
),
per_user AS (
  SELECT user_id, COUNT(*) AS n, SUM(delta) AS credits, MIN(delta) AS one_grant FROM who WHERE user_id IS NOT NULL GROUP BY user_id
)
SELECT
  (SELECT COUNT(*) FROM trial_rows)                                   AS trial_rows,
  (SELECT COUNT(*) FROM (SELECT tenant_id FROM trial_rows GROUP BY tenant_id HAVING COUNT(*) > 1) d) AS workspaces_with_two_trial_rows,
  (SELECT COUNT(*) FROM per_user)                                     AS customers_with_a_trial,
  (SELECT COUNT(*) FROM per_user WHERE n > 1)                         AS customers_with_repeats,
  (SELECT COALESCE(SUM(n - 1), 0) FROM per_user WHERE n > 1)          AS repeat_grants,
  (SELECT COALESCE(SUM(credits - one_grant), 0) FROM per_user WHERE n > 1) AS repeat_credits,
  (SELECT COUNT(*) FROM who WHERE user_id IS NULL)                    AS unattributed_trial_rows;
