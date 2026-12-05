// Uploaded files behind short links (optional, an R2 bucket bound as FILES):
// storing them, the storage limit, and the signed address a visitor is sent to.
// Serving that address is file-response.ts.
//
// A click on the short link is counted there, once; the browser then fetches
// the file from /_f/<slug>/<signature>/<name>, as often and in as many pieces
// as it likes. PDF viewers and video players ask for a file in dozens of range
// requests, and each would otherwise be a click and use up a click limit.

import { cleanFileName, FILE_PATH, FILES_LIMIT_DEFAULT_GB, FILES_LIMIT_MAX_GB, fileType, GB, parseFile, type LinkFile } from "../shared/files";
import { getSetting, nowSec } from "./db";
import { equal, hmac } from "./link-password";

/** A file as the link's KV record holds it. */
export interface KvFile {
  /** key */
  k: string;
  /** name */
  n: string;
  /** type */
  t: string;
  /** size in bytes */
  s: number;
  /** always saved, never opened in the browser */
  d?: 1;
}

export const FILES_LIMIT_KEY = "files_limit_gb";

/** Where a file's bytes are in the bucket. A prefix, so the backup bucket can serve for both. */
export const objectKey = (key: string) => `files/${key}`;

export const filesAvailable = (env: Env): boolean => Boolean(env.FILES);

// ---- Storing ----------------------------------------------------------------------

export async function filesLimitGb(db: D1Database): Promise<number> {
  const n = Number(await getSetting(db, FILES_LIMIT_KEY));
  return Number.isInteger(n) && n >= 1 && n <= FILES_LIMIT_MAX_GB ? n : FILES_LIMIT_DEFAULT_GB;
}

export type UploadedFile = Omit<LinkFile, "download">;
export type SaveResult = { ok: true; file: UploadedFile } | { ok: false; status: 400 | 413 | 502; error: string };

function newKey(): string {
  const rand = crypto.getRandomValues(new Uint8Array(24));
  return [...rand].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
}

/**
 * Streams an upload to R2 under a new random key. The row is written first, in
 * one statement with the limit, so uploads at the same time can't pass it
 * together; a failed upload is deleted again, its row last. One that never finished (the
 * Worker stopped) leaves a row no link can have, which the daily cleanup removes.
 */
export async function saveFile(env: Env & { FILES: R2Bucket }, rawName: string, body: ReadableStream, bytes: number, by: string): Promise<SaveResult> {
  const name = cleanFileName(rawName);
  if (!name) return { ok: false, status: 400, error: "name: Give the file a name, such as deck.pdf." };
  const key = newKey();
  const type = fileType(name);
  const limitGb = await filesLimitGb(env.DB);
  const row = await env.DB.prepare(
    `INSERT INTO files (key, name, type, bytes, created_at, created_by, claimed_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?5 WHERE (SELECT COALESCE(SUM(bytes), 0) FROM files) + ?4 <= ?7 RETURNING key`,
  )
    .bind(key, name, type, bytes, nowSec(), by, limitGb * GB)
    .first();
  if (!row) {
    return {
      ok: false,
      status: 413,
      error: `There isn't room for this file: uploaded files together may take ${limitGb} GB. Someone who manages settings can free up space or raise the limit (Settings → General → Files).`,
    };
  }
  try {
    // R2 needs the length up front, and a body that turns out longer or shorter fails here.
    const sized = new FixedLengthStream(bytes);
    const [stored] = await Promise.all([
      env.FILES.put(objectKey(key), sized.readable, {
        // Never a type of its own: should the bucket be made public, nothing in it renders.
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: { name: encodeURIComponent(name) },
      }),
      body.pipeTo(sized.writable),
    ]);
    if (stored.size !== bytes) throw new Error(`stored ${stored.size} of ${bytes} bytes`);
  } catch (err) {
    console.error(JSON.stringify({ message: "file upload failed", error: String(err) }));
    // Should this fail too, the daily cleanup does it.
    await deleteMarked(env, await markForDeletion(env.DB, "key = ?1", key)).catch((e: unknown) => console.error(JSON.stringify({ message: "failed upload not deleted yet", error: String(e) })));
    return { ok: false, status: 502, error: "The upload didn't finish. Try again." };
  }
  // An upload slower than FREE_AFTER_SEC looks unused, and "Free up" may have taken its row meanwhile. Its bytes go too
  // then: nothing else would ever find or count them. Otherwise the hour before it counts as unused starts now.
  const kept = await env.DB.prepare("UPDATE files SET claimed_at = ?2 WHERE key = ?1 AND deleting = 0 RETURNING key").bind(key, nowSec()).first();
  if (!kept) {
    await env.FILES.delete(objectKey(key)).catch((e: unknown) => console.error(JSON.stringify({ message: "freed upload not deleted", key, error: String(e) })));
    return { ok: false, status: 502, error: "The upload took so long that its space was freed meanwhile. Try again." };
  }
  return { ok: true, file: { key, name, type, size: bytes } };
}

/**
 * The uploads there are for these keys, in one query, kept from being cleaned up while a link is saved with them.
 * With `by`, only that person's own (the identity that uploaded them); another's is as good as none.
 */
export async function claimUploads(db: D1Database, keys: string[], by: string | null): Promise<Map<string, UploadedFile>> {
  if (!keys.length) return new Map();
  const { results } = await db
    .prepare("UPDATE files SET claimed_at = ?2 WHERE deleting = 0 AND (?3 IS NULL OR created_by = ?3) AND key IN (SELECT value FROM json_each(?1)) RETURNING key, name, type, bytes AS size")
    .bind(JSON.stringify(keys), nowSec(), by)
    .all<UploadedFile>();
  return new Map(results.map((r) => [r.key, r]));
}

/**
 * For the batch in which links stop using files (as links.file held them). Visitors are still sent to them for a minute
 * or two, from Cloudflare's cached copies of the links, so "Free up" leaves them for as long as a new upload.
 */
export function releaseStmts(db: D1Database, files: (string | null | undefined)[]): D1PreparedStatement[] {
  const keys = files.flatMap((json) => parseFile(json)?.key ?? []);
  return keys.length ? [db.prepare("UPDATE files SET claimed_at = ?1 WHERE key IN (SELECT value FROM json_each(?2))").bind(nowSec(), JSON.stringify(keys))] : [];
}

/** The file a link is saved with: its name and how it opens are the link's, its type and size the upload's. */
export const linkFile = (upload: UploadedFile, wanted: { name?: string; download?: boolean }): LinkFile => ({
  key: upload.key,
  name: (wanted.name && cleanFileName(wanted.name)) || upload.name,
  type: upload.type,
  size: upload.size,
  download: wanted.download ?? false,
});

// ---- Cleaning up -------------------------------------------------------------------

/** Uploads a form was closed on, before they count as unused. */
const UNUSED_AFTER_SEC = 86400;
/** The same when someone asks for space now: long enough for a form that is still open, and for cached copies of a link to catch up. */
const FREE_AFTER_SEC = 3600;
/** R2 deletes at most this many objects in one call. */
const DELETE_MAX = 1000;

const NO_LINK_USES = `files.key NOT IN (SELECT COALESCE(json_extract(CASE WHEN json_valid(file) THEN file END, '$.key'), '') FROM links WHERE file IS NOT NULL)`;
const NO_VERSION_HOLDS = `files.key NOT IN (
  SELECT COALESCE(json_extract(CASE WHEN json_valid(f) THEN f END, '$.key'), '')
  FROM (SELECT json_extract(CASE WHEN json_valid(snapshot) THEN snapshot END, '$.file') AS f FROM link_versions) WHERE f IS NOT NULL)`;

type Marked = { key: string; bytes: number }[];

/** From here on no link can be saved with them. Decided and written in one statement, so a save at the same time either claims a file first or finds it gone. */
async function markForDeletion(db: D1Database, where: string, value: string | number): Promise<Marked> {
  const { results } = await db.prepare(`UPDATE files SET deleting = 1 WHERE key IN (SELECT key FROM files WHERE ${where} LIMIT ${DELETE_MAX}) RETURNING key, bytes`).bind(value).all<Marked[number]>();
  return results;
}

/** The bytes first, then the rows: cut short in between, they are found and deleted again. */
async function deleteMarked(env: Env & { FILES: R2Bucket }, marked: Marked): Promise<{ files: number; bytes: number }> {
  if (marked.length) {
    await env.FILES.delete(marked.map((r) => objectKey(r.key)));
    await env.DB.prepare("DELETE FROM files WHERE deleting = 1 AND key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(marked.map((r) => r.key))).run();
  }
  return { files: marked.length, bytes: marked.reduce((n, r) => n + r.bytes, 0) };
}

const deleteFiles = async (env: Env & { FILES: R2Bucket }, unused: string, before: number) => deleteMarked(env, await markForDeletion(env.DB, `deleting = 1 OR (claimed_at < ?1 AND ${unused})`, before));

/** Daily: files no link and no saved version uses, once they're a day old, and what an earlier run didn't finish. Three calls. */
export async function pruneFiles(env: Env, now = nowSec()): Promise<number> {
  if (!env.FILES) return 0;
  return (await deleteFiles(env as Env & { FILES: R2Bucket }, `${NO_LINK_USES} AND ${NO_VERSION_HOLDS}`, now - UNUSED_AFTER_SEC)).files;
}

/** Deletes files no link uses now, including those kept so that history can restore them. */
export function freeFiles(env: Env & { FILES: R2Bucket }, now = nowSec()): Promise<{ files: number; bytes: number }> {
  return deleteFiles(env, NO_LINK_USES, now - FREE_AFTER_SEC);
}

export interface FilesUsage {
  files: number;
  bytes: number;
  /** Not used by any link now; freeFiles would delete them. */
  unused: { files: number; bytes: number };
}

export async function filesUsage(db: D1Database, now = nowSec()): Promise<FilesUsage> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(unused), 0) AS unused, COALESCE(SUM(CASE WHEN unused THEN bytes ELSE 0 END), 0) AS unused_bytes
       FROM (SELECT bytes, deleting = 1 OR (claimed_at < ?1 AND ${NO_LINK_USES}) AS unused FROM files)`,
    )
    .bind(now - FREE_AFTER_SEC)
    .first<{ files: number; bytes: number; unused: number; unused_bytes: number }>();
  return { files: r?.files ?? 0, bytes: r?.bytes ?? 0, unused: { files: r?.unused ?? 0, bytes: r?.unused_bytes ?? 0 } };
}

// ---- The signed address -------------------------------------------------------------

/** How long one click's address works: long enough to watch or read something. */
const OPEN_TTL_SEC = 12 * 3600;
/** With a visit limit: long enough for a visit, not for passing the address around. */
const LIMITED_TTL_SEC = 4 * 3600;
/** With a password, in a browser that didn't enter it: a copied address. The one that did has its cookie, and OPEN_TTL_SEC. */
const COPIED_TTL_SEC = 30 * 60;
/** Different Cloudflare locations may hold different copies of a link for a minute or two after a change. */
const SETTLE_SEC = 120;

/**
 * The signature covers the file and the link's password, so replacing the file
 * or changing the password ends every address given out before, as it ends
 * remembered passwords (link-password.ts).
 */
const signed = (secret: string, domain: string, slug: string, file: KvFile, pw: string | undefined, at: number) =>
  hmac(secret, `link-file|${domain}/${slug}|${file.k}|${pw ?? ""}|${at}`);

/** Where a click on a file link is sent. */
export async function fileLocation(env: Env, origin: string, domain: string, slug: string, link: { f: KvFile; pw?: string }, now = nowSec()): Promise<string> {
  const mac = await signed(env.SESSION_SECRET, domain, slug, link.f, link.pw, now);
  return `${origin}${FILE_PATH}${encodeURIComponent(slug)}/${now.toString(36)}.${mac}/${encodeURIComponent(link.f.n)}`;
}

/** Whether an address is from a click of the last two minutes, going by its time alone. */
export function justClicked(token: string, now = nowSec()): boolean {
  const at = /^([0-9a-z]{6,8})\./.exec(token);
  return at !== null && now - Number.parseInt(at[1]!, 36) <= SETTLE_SEC;
}

/**
 * "ok": serve it. "old": a click from a while ago, or the link changed since:
 * back to the short link, which decides (and counts) afresh. "bad": made just
 * now and yet wrong; never a redirect, since the short link would give out the
 * same kind of address again and the browser would go round in circles.
 * `unlocked`: this browser has entered the link's password (file-response.ts).
 */
export async function checkFileToken(env: Env, domain: string, slug: string, link: { f: KvFile; pw?: string; mc?: number }, token: string, unlocked: boolean, now = nowSec()): Promise<"ok" | "old" | "bad"> {
  const m = /^([0-9a-z]{6,8})\.([A-Za-z0-9_-]{43})$/.exec(token);
  // Cut short when it was copied: nothing this short link gives out, so going back to it can't loop.
  if (!m) return "old";
  const at = Number.parseInt(m[1]!, 36);
  const age = now - at;
  if (age > (link.pw ? (unlocked ? OPEN_TTL_SEC : COPIED_TTL_SEC) : link.mc ? LIMITED_TTL_SEC : OPEN_TTL_SEC)) return "old";
  const bytes = new TextEncoder();
  // A minute ahead is another machine's clock; more was never signed here.
  if (age >= -60 && equal(bytes.encode(m[2]!), bytes.encode(await signed(env.SESSION_SECRET, domain, slug, link.f, link.pw, at)))) return "ok";
  return age > SETTLE_SEC ? "old" : "bad";
}
