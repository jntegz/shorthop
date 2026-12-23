-- A bio page's social links are destinations too: any https:// address can be
-- one, so destination checks and the malware lookup see them like its buttons.
-- Email addresses aren't checked. Keep in step with bioUrls (src/shared/bio.ts).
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
WHERE l.bio IS NOT NULL AND json_extract(b.value, '$.url') IS NOT NULL
UNION
SELECT l.domain, l.slug, l.title, json_extract(s.value, '$.url'), l.target, l.active, l.broken, l.monitor, l.expires_at
FROM links l, json_each(CASE WHEN json_valid(l.bio) THEN l.bio END, '$.socials') s
WHERE l.bio IS NOT NULL AND json_extract(s.value, '$.url') LIKE 'https://%';

-- Pages saved before this were looked up without their social links: the
-- half-hourly backlog looks them up again. "Trusted anyway" stays.
UPDATE links SET unsafe_at = NULL, unsafe_tried_at = NULL
WHERE bio IS NOT NULL AND unsafe_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM json_each(CASE WHEN json_valid(links.bio) THEN links.bio END, '$.socials') s WHERE json_extract(s.value, '$.url') LIKE 'https://%'
);

-- Uploads of the last 24 hours are counted before each new one (uploadsPerDay
-- in src/worker/plan.ts).
CREATE INDEX preview_images_created ON preview_images (created_at);
