-- File links: a link that serves an uploaded file instead of redirecting
-- (src/shared/files.ts, src/worker/files.ts). NULL for ordinary links. The
-- target stays as the address older Workers (and a Worker without its FILES
-- bucket) send people to.
ALTER TABLE links ADD COLUMN file TEXT;

-- Uploaded files (bytes in R2 under "files/<key>"), so a link can only use one
-- that exists, the storage limit can be kept, and files nothing uses can be
-- found and deleted.
CREATE TABLE files (
  key        TEXT PRIMARY KEY,   -- random
  name       TEXT NOT NULL,      -- as uploaded
  type       TEXT NOT NULL,      -- from the name's extension (src/shared/files.ts)
  bytes      INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  -- When it was uploaded or last saved with a link: cleaning up leaves it alone
  -- for a while after, so a save that is still running doesn't lose its file.
  claimed_at INTEGER NOT NULL,
  -- 1 while its bytes are being deleted. The row goes after them, so nothing
  -- stays in R2 uncounted when a run is cut short: the next one finishes it.
  deleting   INTEGER NOT NULL DEFAULT 0
);

-- A file link isn't sent to its target or its routes, so destination checks
-- leave them out: a fallback address that is down says nothing about the link.
DROP VIEW link_destinations;

CREATE VIEW link_destinations AS
SELECT domain, slug, title, target AS url, target, active, broken, monitor, expires_at FROM links WHERE file IS NULL
UNION
SELECT l.domain, l.slug, l.title, json_extract(v.value, '$.url'), l.target, l.active, l.broken, l.monitor, l.expires_at
FROM links l, json_each(l.routing, '$.rules') r, json_each(r.value, '$.variants') v
WHERE l.file IS NULL AND l.routing IS NOT NULL AND json_extract(r.value, '$.enabled') = 1
UNION
SELECT l.domain, l.slug, l.title, json_extract(b.value, '$.url'), l.target, l.active, l.broken, l.monitor, l.expires_at
FROM links l, json_each(CASE WHEN json_valid(l.bio) THEN l.bio END, '$.blocks') b
WHERE l.bio IS NOT NULL AND json_extract(b.value, '$.url') IS NOT NULL;
