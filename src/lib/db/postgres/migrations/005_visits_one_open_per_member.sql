-- One open visit per member, enforced by the database.
--
-- `001_initial.sql` translated the SQLite schema but dropped a constraint:
-- SQLite had
--
--     CREATE UNIQUE INDEX idx_visits_one_open
--       ON visits (member_id) WHERE checked_out_at IS NULL;
--
-- and the Postgres version kept the *shape* of that index (`visits_open_idx`)
-- without the UNIQUE keyword. That is not a cosmetic difference. Under SQLite
-- every write was serialised and `checkInMember` ran inside `BEGIN IMMEDIATE`,
-- so a read-then-write of "is anyone inside? no -> insert" could not interleave.
-- Postgres runs those two steps concurrently for two requests, and with no unique
-- index both inserts succeed: the member is checked in twice, occupancy is
-- inflated, and the double check-in survives until the stale-visit sweep.
--
-- So the invariant goes back where it cannot be forgotten: a partial unique index
-- covering exactly the open visits. The application still reads first (it needs
-- the existing visit to answer `already_in`), but that read is now an
-- optimisation: the INSERT is what guarantees the invariant.
--
-- Scope note: `tenant_id` leads the index because that is the isolation
-- boundary; the predicate matches `visits_open_idx` so the planner can use either
-- for "who is inside" and the unique index also serves the open-visit lookup.
--
-- Deployment note: this index cannot be built over pre-existing duplicate open
-- visits, so the migration closes them first - using the same bounded rule the
-- idle sweep uses (close at the last activity, never later than now) rather than
-- deleting evidence. Migrations run as the privileged role in their own Job;
-- `nexusfit_app` needs no grant for an index.

BEGIN;

-- 1. Collapse any duplicates this schema previously permitted, keeping the most
--    recent open visit (the one a check-out would target) and closing the older
--    ones at their own last activity. Re-runnable: after it runs there is nothing
--    left to collapse.
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY tenant_id, member_id
           ORDER BY check_in_at DESC, id DESC
         ) AS rank
  FROM visits
  WHERE check_out_at IS NULL
)
UPDATE visits v
   SET check_out_at = LEAST(now(), GREATEST(v.last_activity_at, v.check_in_at))
  FROM ranked r
 WHERE v.id = r.id
   AND r.rank > 1;

-- 2. The invariant itself.
CREATE UNIQUE INDEX IF NOT EXISTS visits_one_open_per_member_idx
  ON visits (tenant_id, member_id)
  WHERE check_out_at IS NULL;

COMMIT;
