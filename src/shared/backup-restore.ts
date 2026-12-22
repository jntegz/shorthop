// Turns the rows of a backup into SQL (scripts/restore-backup.ts, docs/SETUP.md#restore).
//
// A backup leaves secrets out, and without people's details visitor ids too
// (src/worker/backup.ts). Some of those columns are required, so a restore fills
// them with values that can't open anything: what depended on a secret comes back
// switched off, for the owner to set up again. A visit whose visitor isn't in the
// backup comes back belonging to nobody, one anonymous visitor per visit.

export type BackupRow = Record<string, unknown>;

/** manifest.json's version. From 2, links say whether they had a password; from 3, their history and deleted links do too. */
export const BACKUP_VERSION = 3;
/** An older backup's links would come back open. */
export const LINK_PASSWORDS_VERSION = 2;

/** Tables that say which uploaded images and files are in use, and the lists of those. */
const USES_UPLOADS = ["links", "settings", "link_versions"];
const UPLOADS = ["preview_images", "files"];

/**
 * The order to load a backup's tables in. Loading can take days on Workers Free, and
 * the daily cleanup deletes images and files nothing uses: their lists come after
 * everything that does. Backups from before version 3 have link_versions later.
 */
export function restoreOrder(tables: string[]): string[] {
  const rank = (t: string) => (USES_UPLOADS.includes(t) ? 0 : UPLOADS.includes(t) ? 2 : 1);
  return tables.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || a.i - b.i).map(({ t }) => t);
}

/** A visitor id that belongs to nobody: matching and identify ignore it (ERASED_VISITOR_PREFIX in src/worker/revenue/match.ts). */
export const NOBODY_VISITOR_PREFIX = "erased_";

/** Never the output of a hash or of encryption, so nothing can match or decrypt it. */
const NO_SECRET = "restored-without-secret";

/** Settings about the old install's own backup job: the restored one starts afresh. */
const SKIPPED_SETTINGS = new Set(["backup_job", "backup_last"]);

/**
 * The columns a backup never holds (BACKUP_TABLES in src/worker/backup.ts
 * leaves them out). A restore drops them too: a backup that has them was
 * changed after it was made, and could bring in a known password hash.
 */
export const SECRET_COLUMNS = {
  links: ["password_hash"],
  users: ["password_hash", "session_epoch", "invite_hash", "reset_hash"],
  api_keys: ["hash"],
  webhooks: ["secret"],
  stat_shares: ["secret_hash", "secret_enc", "password_hash"],
  payment_connections: ["webhook_secret", "api_key"],
  tracked_clicks: ["ip_enc", "ip_key"],
} as const;

/** Settings rows a backup never holds (the session epoch, generated secrets, salts, logged-out sessions, owners' epochs and passkey tags). */
export function isSecretSetting(key: string): boolean {
  return (
    ["session_epoch", "generated_session_secret", "generated_visitor_salt"].includes(key) ||
    ["visitor_salt:", "revoked_session:", "owner_epoch:", "owner_passkeys:"].some((prefix) => key.startsWith(prefix))
  );
}

export interface RestoreReport {
  /** "domain/slug" of links that had a password: turned off. */
  passwordLinks: string[];
  people: number;
  apiKeys: number;
  webhooks: number;
  shares: number;
  /** Visits whose visitor isn't in the backup. */
  anonymousVisits: number;
}

export interface RestoreContext {
  now: number;
  /** A random id, such as crypto.randomUUID(). */
  random: () => string;
  report: RestoreReport;
}

export function newRestoreContext(now: number, random: () => string): RestoreContext {
  return { now, random, report: { passwordLinks: [], people: 0, apiKeys: 0, webhooks: 0, shares: 0, anonymousVisits: 0 } };
}

const RULES: Record<string, (row: BackupRow, c: RestoreContext) => BackupRow | null> = {
  // A link that had a password must not come back open to anyone with the address, nor show where it goes to
  // people who can't edit links. It is off, and has a password no one can enter until a new one is set.
  links: ({ password_protected: hadPassword, ...row }, c) => {
    if (!hadPassword) return row;
    c.report.passwordLinks.push(`${String(row.domain)}/${String(row.slug)}`);
    return { ...row, active: 0, password_hash: NO_SECRET };
  },
  // The same for its saved versions. A deleted link is brought back from its delete version, so that one is off too.
  // Not the others: History restores a version's on/off as it was, and with a password no one can enter, or the link's own.
  link_versions: (row) => {
    let snapshot: Record<string, unknown>;
    try {
      snapshot = JSON.parse(String(row.snapshot)) as Record<string, unknown>;
    } catch {
      return row;
    }
    // A backup never holds a version's password (it says password_protected instead): one that does was changed after it was made.
    const { password_protected: hadPassword, password_hash: planted, ...rest } = snapshot;
    if (!hadPassword && !planted) return row;
    return { ...row, snapshot: JSON.stringify({ ...rest, ...(row.action === "delete" ? { active: 0 } : {}), password_hash: NO_SECRET }) };
  },
  settings: (row) => (SKIPPED_SETTINGS.has(String(row.key)) || isSecretSetting(String(row.key)) ? null : row),
  // A new epoch: no session from before the restore fits it. They get a password through a new invite.
  users: (row, c) => {
    c.report.people++;
    return { ...row, session_epoch: c.random() };
  },
  api_keys: (row, c) => {
    c.report.apiKeys++;
    return { ...row, hash: `${NO_SECRET}:${String(row.id)}`, expires_at: c.now };
  },
  // The stored value can't be decrypted, so System status and the webhook's page ask for a new secret.
  webhooks: (row, c) => {
    c.report.webhooks++;
    return { ...row, secret: NO_SECRET, active: 0 };
  },
  stat_shares: (row, c) => {
    c.report.shares++;
    return { ...row, secret_hash: `${NO_SECRET}:${String(row.id)}`, secret_enc: NO_SECRET, revoked_at: row.revoked_at ?? c.now };
  },
  web_sessions: (row, c) => {
    if (row.visitor_id) return row;
    c.report.anonymousVisits++;
    return { ...row, visitor_id: `${NOBODY_VISITOR_PREFIX}${c.random().replace(/-/g, "").slice(0, 18)}` };
  },
};

/** Whether a backup has this table: anything else (two-factor secrets, sign-in records) was put in after it was made. */
export const isBackupTable = (table: string) => Object.hasOwn(TABLE_KEYS, table);

/** The row to insert for a row of a backup, or null to leave it out. Throws for a table no backup has. */
export function restoreRow(table: string, row: BackupRow, c: RestoreContext): BackupRow | null {
  if (!isBackupTable(table)) throw new Error(`A backup has no table "${table}": this one was changed after it was made.`);
  // Every real column is lower case. SQLite would read "Password_Hash" as password_hash, past the checks below.
  const odd = Object.keys(row).find((col) => !NAME.test(col));
  if (odd !== undefined) throw new Error(`A backup has no column "${odd}" in ${table}: this one was changed after it was made.`);
  const secret: readonly string[] = (SECRET_COLUMNS as Record<string, readonly string[]>)[table] ?? [];
  const kept = secret.length ? Object.fromEntries(Object.entries(row).filter(([col]) => !secret.includes(col))) : row;
  return RULES[table] ? RULES[table](kept, c) : kept;
}

/** A table or column name as the migrations write them. */
const NAME = /^[a-z_][a-z0-9_]*$/;

function identifier(name: string): string {
  if (!NAME.test(name)) throw new Error(`"${name}" isn't a table or column name.`);
  return `"${name}"`;
}

function sqlValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string") return v.split("\0").map((part) => `'${part.replace(/'/g, "''")}'`).join(" || char(0) || ");
  throw new Error(`A backup holds only text and numbers, not ${JSON.stringify(v)?.slice(0, 80)}.`);
}

/** Settings key: amounts stored before the fixed list of currency units wait to be corrected (src/worker/revenue/units.ts). */
export const UNITS_PENDING_KEY = "amount_units_pending";
export const UNITS_PENDING_SQL = `INSERT OR REPLACE INTO settings (key, value) VALUES ('${UNITS_PENDING_KEY}', '1');`;

/** A payment or subscription that may still have to be corrected (one from an old backup doesn't say). Load UNITS_PENDING_SQL with it: asking once too often does no harm. */
export function hasOldUnits(table: string, row: BackupRow): boolean {
  return (table === "payments" || table === "subscriptions") && !row.amount_units;
}

/** One row as SQL. It replaces a row with the same key, so a restore can be run again. */
export function insertSql(table: string, row: BackupRow): string {
  const cols = Object.keys(row);
  return `INSERT OR REPLACE INTO ${identifier(table)} (${cols.map(identifier).join(", ")}) VALUES (${cols.map((c) => sqlValue(row[c])).join(", ")});`;
}

/** Each backed-up table's primary key, in order: backups page along it (src/worker/backup.ts), and a restore finds a row by it (rowSql). */
export const TABLE_KEYS = {
  links: "domain, slug",
  settings: "key",
  users: "email",
  api_keys: "id",
  webhooks: "id",
  stat_shares: "id",
  utm_presets: "id",
  sites: "id",
  funnels: "id",
  payment_connections: "id",
  payments: "id",
  subscriptions: "id",
  privacy_requests: "id",
  erasure_ledger: "site_id, kind, hash",
  fx_rates: "date, currency",
  link_milestones: "domain, slug",
  target_checks: "target",
  link_versions: "id",
  preview_images: "key",
  files: "key",
  link_clicks: "ref",
  tracked_clicks: "id",
  tracked_click_details: "click_id",
  site_spikes: "site_id, source, detected_at",
  web_daily_events: "site_id, day, kind, name",
  web_visitors: "site_id, id",
  daily_stats: "date, domain, slug, country, device, source",
  daily_dims: "date, domain, slug, dim, value",
  web_sessions: "id",
} as const;

/** D1 refuses a longer statement. */
export const MAX_STATEMENT = 100_000;

const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s).length;
/** What one character adds to sqlValue's text: a quote is doubled, and a NUL is spliced in as char(0). */
const quoted = (ch: string) => (ch === "'" ? 2 : ch === "\0" ? 18 : bytes(ch));

/**
 * One row as statements D1 takes. Almost always one INSERT; a row too long for that (a large
 * setting, a bio page with many buttons in a version) is inserted with its longest texts left
 * empty, and UPDATEs add them back a part at a time. `keys`: the table's primary key, which the
 * UPDATEs find the row by. Load them together: the INSERT starts the row afresh, so the group
 * can run again.
 */
export function rowSql(table: string, row: BackupRow, keys: readonly string[], max = MAX_STATEMENT): string[] {
  const whole = insertSql(table, row);
  if (bytes(whole) <= max || !keys.length || keys.some((k) => row[k] === undefined)) return [whole];
  const first: BackupRow = { ...row };
  const later: [string, string][] = [];
  const texts = Object.keys(row)
    .filter((col) => !keys.includes(col) && typeof row[col] === "string")
    .sort((a, b) => bytes(String(row[b])) - bytes(String(row[a])));
  for (const col of texts) {
    if (bytes(insertSql(table, first)) <= max) break;
    later.push([col, String(row[col])]);
    first[col] = "";
  }
  const where = ` WHERE ${keys.map((k) => `${identifier(k)} = ${sqlValue(row[k])}`).join(" AND ")};`;
  const out = [insertSql(table, first)];
  for (const [col, value] of later) {
    const head = `UPDATE ${identifier(table)} SET ${identifier(col)} = ${identifier(col)} || `;
    // Room for the text itself: what the statement holds besides it, its quotes and a margin.
    const room = max - bytes(head) - bytes(where) - 64;
    let part = "";
    let size = 0;
    // By code point, so no character is cut in two.
    for (const ch of value) {
      if (size + quoted(ch) > room && part) {
        out.push(`${head}${sqlValue(part)}${where}`);
        part = "";
        size = 0;
      }
      part += ch;
      size += quoted(ch);
    }
    if (part) out.push(`${head}${sqlValue(part)}${where}`);
  }
  return out;
}

/** Last of a restore: sessions from before it stop working (logged-out ones aren't in a backup). */
export const newEpochSql = (c: RestoreContext): string => insertSql("settings", { key: "session_epoch", value: c.random() });
