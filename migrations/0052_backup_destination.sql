-- A backup destination: while destination checks find a link's own
-- destination down (failed several checks in a row), people are sent here
-- instead, and back as soon as it works again. backup_url is the owner's
-- setting; backup_on is the state, kept by the check runs (syncBackups in
-- src/worker/link-check.ts) and by saves. The KV record carries the backup
-- only while it is on, so the click path still reads one record.
ALTER TABLE links ADD COLUMN backup_url TEXT;
ALTER TABLE links ADD COLUMN backup_on INTEGER NOT NULL DEFAULT 0;

-- The check runs look for links whose state should change, and for the
-- destinations a backup depends on (checked more often): only these rows.
CREATE INDEX links_backup ON links (target) WHERE backup_url IS NOT NULL OR backup_on = 1;
