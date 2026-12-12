-- Restores the two `media` columns the Repository interface exposes.
--
-- `001_initial.sql` models media as (filename, mime_type, data, published). The
-- `Repository` interface hands callers a `DbMedia`:
--
--   { id, filename, mime, size, alt, created_at }
--
-- so two fields have nowhere to live:
--
--   * `alt` — the accessibility description. It is user-authored content, not
--     derivable: `Gallery.tsx` renders it as the image's `alt` text and its
--     caption, and `MediaTab.tsx` falls back to the filename when it is empty. A
--     derivation would silently replace an admin's description with a filename,
--     which is exactly the accessibility regression the column exists to avoid.
--   * `size` — the byte length reported to the admin UI (`formatSize(item.size)`
--     in `MediaTab.tsx`). It IS derivable from `octet_length(data)`, but SQLite
--     stored the value the uploader supplied, so it is stored here too and
--     backfilled for pre-existing rows below. Storing it keeps the interface's
--     contract (a `DbMedia` field, not a computed one) identical across drivers.
--
-- `published` is deliberately left alone: SQLite had no publication concept and
-- the interface exposes none, so every row is created published and the read
-- path does not filter on it. Adding a filter would be new behaviour, not a port.
--
-- Columns are added with `ADD COLUMN IF NOT EXISTS` and backfilled with a
-- statement that is a no-op once it has run, so re-applying this migration after
-- a crash is safe.

BEGIN;

ALTER TABLE media ADD COLUMN IF NOT EXISTS alt  TEXT    NOT NULL DEFAULT '';
ALTER TABLE media ADD COLUMN IF NOT EXISTS size INTEGER NOT NULL DEFAULT 0;

-- Backfill the byte length for rows that predate the column. `size = 0` with a
-- non-empty payload is the only state that needs repair; a genuinely empty
-- upload is correctly 0 and is left as-is.
UPDATE media
   SET size = octet_length(data)
 WHERE size = 0
   AND octet_length(data) > 0;

COMMIT;
