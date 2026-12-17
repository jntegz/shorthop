// Link change history: the snapshot stored per version, and the field-level
// differences between two snapshots. Shared by the Worker and the admin.

import { parseQrStyle } from "./qr";
import type { LinkDTO } from "./types";

/** The fields a version records and a restore puts back. */
export const HISTORY_FIELDS = [
  "target",
  "routing",
  "preview",
  "qr",
  "password_hash",
  "max_clicks",
  "title",
  "active",
  "expires_at",
  "broken",
  "replacement",
  "off_redirect",
  "utm",
  "utm_template",
  "pass_query",
  "monitor",
  "backup_url",
  "tags",
  "notes",
  "bio",
  "file",
] as const;
export type HistoryField = (typeof HISTORY_FIELDS)[number];

export interface Snapshot {
  target: string;
  active: number;
  expires_at: number | null;
  utm: number;
  utm_template: string | null;
  pass_query: number;
  title: string | null;
  /** Comma-separated, as stored. */
  tags: string;
  notes: string;
  broken: number;
  /** "domain/slug" or null. */
  replacement: string | null;
  /** "home", "domain/slug" or null. Versions saved before it existed lack it. */
  off_redirect?: string | null;
  monitor: number;
  /** Smart routing JSON, or null. Versions saved before routing existed lack it. */
  routing?: string | null;
  /** Social preview JSON, or null. Versions saved before previews existed lack it. */
  preview?: string | null;
  /** QR design JSON, or null. Versions saved before designs existed lack it. */
  qr?: string | null;
  /** The password hash in storage; the admin only sees a fingerprint of it. */
  password_hash?: string | null;
  max_clicks?: number | null;
  /** Link-in-bio page JSON, or null. Versions saved before bio pages existed lack it. */
  bio?: string | null;
  /** Uploaded file JSON, or null. Versions saved before file links existed lack it. */
  file?: string | null;
  /** The backup destination, or null. Versions saved before backups existed lack it. */
  backup_url?: string | null;
}

/** What's stored: the restorable fields plus what re-creating a deleted link needs. */
export interface StoredSnapshot extends Snapshot {
  source: "native" | "import";
  imported_clicks: number | null;
  created_at: number;
}

export const HISTORY_ACTIONS = ["baseline", "create", "update", "import", "restore", "delete"] as const;
export type HistoryAction = (typeof HISTORY_ACTIONS)[number];

/** The choices in Settings → Links → Link history, in days; "keep forever" is null. */
export const DELETED_DAYS = [30, 90, 180, 365] as const;
export const VERSION_DAYS = [90, 365, 730] as const;

/** How long link history is kept. Links themselves are never deleted by time. */
export interface HistoryPolicy {
  /** A deleted link can be brought back for this long; null: forever. */
  deletedDays: (typeof DELETED_DAYS)[number] | null;
  /** Earlier versions of a link are dropped after this long; null: never. Its latest one is always kept. */
  versionDays: (typeof VERSION_DAYS)[number] | null;
}

/** Until an admin chooses otherwise. */
export const DEFAULT_HISTORY_POLICY: HistoryPolicy = { deletedDays: 90, versionDays: 365 };

/**
 * The stored policy. Nothing stored is the default; a stored value that can't
 * be read keeps everything, because the cleanup it controls can't be undone.
 */
export function parseHistoryPolicy(raw: string | null): HistoryPolicy {
  if (raw === null) return DEFAULT_HISTORY_POLICY;
  let stored: Partial<Record<keyof HistoryPolicy, unknown>> = {};
  try {
    stored = (JSON.parse(raw) as typeof stored | null) ?? {};
  } catch {
    // Unreadable: keeps everything.
  }
  const one = <T extends number>(options: readonly T[], v: unknown): T | null => options.find((d) => d === v) ?? null;
  return { deletedDays: one(DELETED_DAYS, stored.deletedDays), versionDays: one(VERSION_DAYS, stored.versionDays) };
}

/** 90 → "90 days", 365 → "1 year", 730 → "2 years". */
export function daysText(days: number): string {
  if (days % 365 !== 0) return `${days} days`;
  return days === 365 ? "1 year" : `${days / 365} years`;
}

/** Ends "You can restore it from Recently deleted …". */
export const restorableFor = (deletedDays: number | null): string => (deletedDays === null ? "at any time" : `for ${daysText(deletedDays)}`);

export interface FieldChange {
  field: HistoryField;
  before: Snapshot[HistoryField] | null;
  after: Snapshot[HistoryField];
}

/** The same JSON written the same way, whatever order its keys came in. */
function sortedJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortedJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedJson((v as Record<string, unknown>)[k])]));
  return v;
}

/** Fields stored as JSON: the admin writes its own copy of the object, so only what it says counts. */
const JSON_FIELDS: ReadonlySet<HistoryField> = new Set(["routing", "preview", "qr", "bio", "file"]);

/** Normalizes values so "" and null, or a missing monitor flag, don't count as changes. */
function norm(field: HistoryField, v: unknown): unknown {
  if (v === undefined || v === "") return field === "monitor" ? 1 : null;
  if (JSON_FIELDS.has(field) && typeof v === "string") {
    try {
      const parsed = JSON.parse(v) as unknown;
      // Only the rules matter, not when the split last changed. A QR design is compared as it's read, with today's defaults.
      const value = field === "routing" ? ((parsed as { rules?: unknown } | null)?.rules ?? null) : field === "qr" ? (parseQrStyle(v) ?? parsed) : parsed;
      return JSON.stringify(sortedJson(value));
    } catch {
      return v;
    }
  }
  return v;
}

/** The fields that differ, in HISTORY_FIELDS order. `before` null means "nothing before". */
export function diffSnapshots(before: Snapshot | null, after: Snapshot): FieldChange[] {
  if (!before) return [];
  const out: FieldChange[] = [];
  for (const field of HISTORY_FIELDS) {
    if (norm(field, before[field]) !== norm(field, after[field])) out.push({ field, before: before[field], after: after[field] });
  }
  return out;
}

export function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return diffSnapshots(a, b).length === 0;
}

/** A link as the admin has it (LinkDTO) as a snapshot, to compare versions with. */
export function snapshotOfLink(l: LinkDTO): Snapshot {
  return {
    target: l.target,
    active: l.active ? 1 : 0,
    expires_at: l.expiresAt,
    utm: l.utm ? 1 : 0,
    utm_template: l.utmTemplate,
    pass_query: l.passQuery ? 1 : 0,
    title: l.title,
    tags: l.tags.join(","),
    notes: l.notes,
    broken: l.broken ? 1 : 0,
    replacement: l.replacement ? `${l.replacement.domain}/${l.replacement.slug}` : null,
    off_redirect: l.offRedirect === "home" ? "home" : l.offRedirect ? `${l.offRedirect.domain}/${l.offRedirect.slug}` : null,
    monitor: l.neverCheck ? 2 : l.monitor ? 1 : 0,
    routing: l.routing ? JSON.stringify(l.routing) : null,
    preview: l.preview ? JSON.stringify(l.preview) : null,
    qr: l.qr ? JSON.stringify(l.qr) : null,
    // Only the history's fingerprints are comparable; "set" vs null is enough here.
    password_hash: l.protected ? "set" : null,
    max_clicks: l.maxClicks,
    // In the order it is stored (src/worker/files.ts linkFile).
    file: l.file ? JSON.stringify(l.file) : null,
    // Compared by what they say (diffSnapshots), so the order of the keys doesn't matter.
    bio: l.bio ? JSON.stringify(l.bio) : null,
    backup_url: l.backupUrl,
  };
}

/** Picks the history fields out of a link row (or anything shaped like one). */
export function snapshotOf<T extends StoredSnapshot>(row: T): StoredSnapshot {
  return {
    target: row.target,
    active: row.active,
    expires_at: row.expires_at,
    utm: row.utm,
    utm_template: row.utm_template,
    pass_query: row.pass_query,
    title: row.title,
    tags: row.tags,
    notes: row.notes,
    broken: row.broken,
    replacement: row.replacement,
    off_redirect: row.off_redirect ?? null,
    monitor: row.monitor ?? 1,
    routing: row.routing ?? null,
    preview: row.preview ?? null,
    qr: row.qr ?? null,
    password_hash: row.password_hash ?? null,
    max_clicks: row.max_clicks ?? null,
    bio: row.bio ?? null,
    file: row.file ?? null,
    backup_url: row.backup_url ?? null,
    source: row.source,
    imported_clicks: row.imported_clicks,
    created_at: row.created_at,
  };
}

export const FIELD_LABEL: Record<HistoryField, string> = {
  target: "Destination",
  routing: "Smart routing",
  preview: "Social preview",
  qr: "QR code design",
  password_hash: "Password",
  max_clicks: "Click limit",
  bio: "Bio page",
  file: "File",
  title: "Title",
  active: "Active",
  expires_at: "Expires",
  broken: "No longer working",
  replacement: "Replacement link",
  off_redirect: "While off, visitors go to",
  utm: "UTM parameters",
  utm_template: "UTM template",
  pass_query: "Pass query parameters",
  monitor: "Destination checks",
  backup_url: "Backup destination",
  tags: "Tags",
  notes: "Notes",
};

export const BOOLEAN_FIELDS: ReadonlySet<HistoryField> = new Set(["active", "broken", "utm", "pass_query"]);
/** links.monitor as the history shows it (MONITOR_DEFAULT, MONITOR_ON, MONITOR_NEVER in src/shared/link-check.ts). */
export const MONITOR_LABEL: Record<number, string> = { 0: "Off", 1: "On", 2: "Never" };
