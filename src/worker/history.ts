// Link change history in D1 (link_versions). Every write path records the
// link's state after the change in the same batch as the change itself, so
// history and links can't drift apart.

import { HISTORY_ACTIONS, parseHistoryPolicy, snapshotOf, type HistoryAction, type HistoryPolicy, type StoredSnapshot } from "../shared/history";
import { parseFile } from "../shared/files";
import type { DeletedLinkDTO, DeletedLinksDTO, VersionDTO } from "../shared/types";
import { getSetting, nowSec, setSettingStmt, type LinkRow } from "./db";

/** SQL for a version's snapshot, built from a `links` row (keep in step with snapshotOf). */
export const SNAPSHOT_SQL = `json_object('target', target, 'active', active, 'expires_at', expires_at, 'utm', utm, 'utm_template', utm_template,
  'pass_query', pass_query, 'title', title, 'tags', tags, 'notes', notes, 'broken', broken, 'replacement', replacement, 'off_redirect', off_redirect,
  'monitor', monitor, 'routing', routing, 'preview', preview, 'qr', qr, 'password_hash', password_hash, 'max_clicks', max_clicks, 'bio', bio, 'file', file, 'backup_url', backup_url, 'source', source, 'imported_clicks', imported_clicks, 'created_at', created_at)`;

/** Most versions returned for one link. */
const LIST_LIMIT = 200;

export function versionStmt(
  db: D1Database,
  row: LinkRow,
  action: HistoryAction,
  actor: string,
  opts: { at?: number; restoredFrom?: number } = {},
): D1PreparedStatement {
  // Except for a delete, only while the link exists: an edit that lost a race
  // with a delete must not leave a newer version that hides the delete.
  const exists = action === "delete" ? "" : " WHERE EXISTS (SELECT 1 FROM links WHERE domain = ?1 AND slug = ?2)";
  return db
    .prepare(`INSERT INTO link_versions (domain, slug, at, action, actor, snapshot, restored_from) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7${exists}`)
    .bind(row.domain, row.slug, opts.at ?? nowSec(), action, actor, JSON.stringify(snapshotOf(row)), opts.restoredFrom ?? null);
}

/**
 * A version of the link as D1 holds it right after an edit made with `rev`
 * (updateStmt in src/worker/api/links.ts), in the same batch: it records what
 * the link now is, a concurrent edit's fields included, and nothing at all if
 * this edit didn't go through.
 */
export function savedVersionStmt(
  db: D1Database,
  row: Pick<LinkRow, "domain" | "slug">,
  rev: string,
  action: HistoryAction,
  actor: string,
  opts: { at?: number; restoredFrom?: number } = {},
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO link_versions (domain, slug, at, action, actor, snapshot, restored_from)
       SELECT domain, slug, ?1, ?2, ?3, ${SNAPSHOT_SQL}, ?4 FROM links WHERE domain = ?5 AND slug = ?6 AND rev = ?7`,
    )
    .bind(opts.at ?? nowSec(), action, actor, opts.restoredFrom ?? null, row.domain, row.slug, rev);
}

interface VersionRow {
  id: number;
  at: number;
  action: string;
  actor: string;
  snapshot: string;
  restored_from: number | null;
}

function toDTO(r: VersionRow): VersionDTO | null {
  try {
    const snapshot = JSON.parse(r.snapshot) as StoredSnapshot;
    const action = (HISTORY_ACTIONS as readonly string[]).includes(r.action) ? (r.action as HistoryAction) : "update";
    return { id: r.id, at: r.at, action, actor: r.actor, snapshot, restoredFrom: r.restored_from };
  } catch {
    return null;
  }
}

/** What the admin sees of a password hash: only that it's set, and whether it changed. */
async function fingerprint(hash: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hash)));
  return `set:${[...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A link's versions, newest first. A link created again after a delete lists its earlier life too. */
export async function listVersions(db: D1Database, domain: string, slug: string): Promise<VersionDTO[]> {
  const { results } = await db
    .prepare("SELECT id, at, action, actor, snapshot, restored_from FROM link_versions WHERE domain = ? AND slug = ? ORDER BY id DESC LIMIT ?")
    .bind(domain, slug, LIST_LIMIT)
    .all<VersionRow>();
  const versions = results.map(toDTO).filter((v): v is VersionDTO => v !== null);
  for (const v of versions) if (v.snapshot.password_hash) v.snapshot.password_hash = await fingerprint(v.snapshot.password_hash);
  return versions;
}

export async function getVersion(db: D1Database, domain: string, slug: string, id: number): Promise<VersionDTO | null> {
  const r = await db
    .prepare("SELECT id, at, action, actor, snapshot, restored_from FROM link_versions WHERE domain = ? AND slug = ? AND id = ?")
    .bind(domain, slug, id)
    .first<VersionRow>();
  return r ? toDTO(r) : null;
}

const POLICY_KEY = "history_policy";

/** How long deleted links and earlier versions are kept (Settings → Links → Link history). */
export async function historyPolicy(db: D1Database): Promise<HistoryPolicy> {
  return parseHistoryPolicy(await getSetting(db, POLICY_KEY));
}

/** Saved now, applied by the next daily cleanup (pruneHistory): a shorter time chosen by mistake can be put back until then. */
export async function saveHistoryPolicy(db: D1Database, policy: HistoryPolicy): Promise<void> {
  await setSettingStmt(db, POLICY_KEY, JSON.stringify(policy)).run();
}

/** Everything after this is kept; 0, so everything, for "keep forever". */
const keptSince = (days: number | null, now: number): number => (days === null ? 0 : now - days * 86400);

type DeletedRow = { id: number; domain: string; slug: string; at: number; actor: string; snapshot: string };

/** hideProtected leaves out where a password-protected link went. */
function toDeleted(rows: DeletedRow[], opts: { hideProtected?: boolean } = {}): DeletedLinkDTO[] {
  return rows.flatMap((r) => {
    try {
      const s = JSON.parse(r.snapshot) as StoredSnapshot;
      const hidden = opts.hideProtected && s.password_hash;
      return [{ versionId: r.id, domain: r.domain, slug: r.slug, deletedAt: r.at, actor: r.actor, target: hidden ? "" : s.target, fileName: hidden ? null : (parseFile(s.file)?.name ?? null), title: s.title }];
    } catch {
      return [];
    }
  });
}

/** SQL: whether the link in row `v` has a version after it. */
const newerThan = (v: string) => `EXISTS (SELECT 1 FROM link_versions n WHERE n.domain = ${v}.domain AND n.slug = ${v}.slug AND n.id > ${v}.id)`;
/** SQL: a link's latest version is `v`, and no link has the slug now. */
const GONE = `NOT ${newerThan("v")} AND NOT EXISTS (SELECT 1 FROM links l WHERE l.domain = v.domain AND l.slug = v.slug)`;
/** Deleted links that can still be restored: the latest version of each is a delete, and no link has the slug now. */
const DELETED_SQL = `SELECT v.id, v.domain, v.slug, v.at, v.actor, v.snapshot FROM link_versions v WHERE ${GONE}`;

/** Deleted links returned at once. */
export const DELETED_PAGE = 200;

/** A page of deleted links that can still be restored, newest first. `next` goes in as `before` for the one after it. */
export async function deletedLinks(db: D1Database, opts: { before?: number; hideProtected?: boolean; now?: number } = {}): Promise<DeletedLinksDTO> {
  const { deletedDays } = await historyPolicy(db);
  const { results } = await db
    .prepare(`${DELETED_SQL} AND v.action = 'delete' AND v.at > ?1 AND v.id < ?2 ORDER BY v.id DESC LIMIT ${DELETED_PAGE + 1}`)
    .bind(keptSince(deletedDays, opts.now ?? nowSec()), opts.before ?? Number.MAX_SAFE_INTEGER)
    .all<DeletedRow>();
  const page = results.slice(0, DELETED_PAGE);
  return { links: toDeleted(page, opts), next: results.length > DELETED_PAGE ? page.at(-1)!.id : null, keepDays: deletedDays };
}

/** One deleted link, if it can still be restored, however many were deleted after it. */
export async function deletedLink(db: D1Database, domain: string, slug: string, now = nowSec()): Promise<DeletedLinkDTO | null> {
  const { deletedDays } = await historyPolicy(db);
  const { results } = await db
    .prepare(`${DELETED_SQL} AND v.domain = ?2 AND v.slug = ?3 AND +v.action = 'delete' AND +v.at > ?1`)
    .bind(keptSince(deletedDays, now), domain, slug)
    .all<DeletedRow>();
  return toDeleted(results)[0] ?? null;
}

/**
 * Daily cleanup, as the workspace chose: earlier versions past their time
 * (keeping each link's latest), and every version of a link deleted longer ago
 * than it can be restored. Does nothing for what is kept forever.
 */
export async function pruneHistory(db: D1Database, now = nowSec()): Promise<void> {
  const { deletedDays, versionDays } = await historyPolicy(db);
  const stmts: D1PreparedStatement[] = [];
  if (versionDays !== null) {
    stmts.push(
      db
        .prepare(
          `DELETE FROM link_versions WHERE at < ?1 AND ${newerThan("link_versions")}`,
        )
        .bind(keptSince(versionDays, now)),
    );
  }
  if (deletedDays !== null) {
    stmts.push(
      db
        .prepare(
          `DELETE FROM link_versions WHERE (domain, slug) IN (
             SELECT v.domain, v.slug FROM link_versions v WHERE v.action = 'delete' AND v.at <= ?1 AND ${GONE})`,
        )
        .bind(keptSince(deletedDays, now)),
    );
  }
  if (stmts.length) await db.batch(stmts);
}
