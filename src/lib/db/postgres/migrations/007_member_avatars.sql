-- Profile pictures for members.
--
-- WHY THIS IS NOT A ROW IN `media`
--
-- `media` is the gym's public gallery: photos of the space, the equipment, the
-- classes. Those are published (`published boolean DEFAULT true`) and served to
-- anonymous visitors by `/api/media/[id]`. A member's profile picture is a
-- different kind of object with different rules:
--
--   * it identifies a PERSON, so it is not published to the world;
--   * it is small and bounded (the server resizes it, see below), whereas a
--     gallery photo is kept at full resolution on purpose;
--   * deleting a member must delete it, which a shared table with a different
--     lifecycle would have to remember to do.
--
-- Folding the two into `media` would mean a discriminator column plus two access
-- rules on every read. A separate table costs one join and makes the access rule
-- structural instead of conditional.
--
-- WHY NOT A COLUMN ON `members`
--
-- The same reason `floor_plan` is not a `site_config` value: `listMembers()` is
-- called by the admin roster, the check-in screen and the retention cron. An
-- avatar column would either drag N blobs into every roster query or force every
-- call site to remember to omit it. Keeping it in its own table means the blob is
-- fetched only when a picture is actually being shown.
--
-- SIZE
--
-- The server resizes to at most 512 px on the long edge before storing (see
-- `src/lib/images.ts`). Measured: a 7 MiB phone photo becomes 37 KiB, and a
-- 3000x3000 noisy test image at 400 px becomes 17 KiB. So a thousand members
-- cost roughly 37 MB, which is why this can live in the database and stay covered
-- by `pg_dump` along with everything else.
--
-- The gym gallery is deliberately NOT resized beyond what the browser already
-- does: those photos are shown at full width on the site.

CREATE TABLE IF NOT EXISTS member_avatars (
  -- One picture per member, so the member id IS the key. ON DELETE CASCADE means
  -- erasing a member (GDPR erasure, `eraseMember`) takes the photo with it —
  -- a profile photo is personal data and must not outlive the account.
  member_id   TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  data        BYTEA NOT NULL,
  mime_type   TEXT NOT NULL,
  width       INTEGER NOT NULL,
  height      INTEGER NOT NULL,
  size_bytes  INTEGER NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS member_avatars_tenant_idx ON member_avatars (tenant_id);

-- Isolation, matching every other tenant table. `FORCE` matters: without it the
-- table owner bypasses the policy and one gym's photos become readable by any
-- code path that connects as the owner.
ALTER TABLE member_avatars ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_avatars FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON member_avatars;
CREATE POLICY tenant_isolation ON member_avatars
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- The application role may read and write pictures. GRANT is idempotent, so
-- re-running this file is safe.
GRANT SELECT, INSERT, UPDATE, DELETE ON member_avatars TO nexusfit_app;
