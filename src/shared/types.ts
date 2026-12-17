// Response shapes of the admin API, shared by the Worker and the SPA.

import type { HistoryAction, HistoryPolicy, StoredSnapshot } from "./history";
import type { BioPage } from "./bio";
import type { LinkFile } from "./files";
import type { CheckProblem, CheckScope, CheckState } from "./link-check";
import type { Actor, Permission, Role } from "./permissions";
import type { LinkPreview } from "./preview";
import type { QrStyle } from "./qr";
import type { Routing } from "./routing";
import type { TrackingConfig } from "./tracking";
import type { WebhookFieldSet } from "./webhooks";

/** "import" is every imported link (the name is older than the other sources). */
export type LinkSource = "native" | "import";

/** Shorteners the import can pull from by API. */
export const IMPORT_VENDORS = ["bitly", "rebrandly", "shortio", "dub"] as const;
export type ImportVendor = (typeof IMPORT_VENDORS)[number];
/** Where an imported link came from: a vendor, a CSV, or another Shorthop's JSON export. */
export const IMPORT_SOURCES = [...IMPORT_VENDORS, "csv", "json"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];
export const IMPORT_SOURCE_LABEL: Record<ImportSource, string> = {
  bitly: "Bitly",
  rebrandly: "Rebrandly",
  shortio: "Short.io",
  dub: "Dub",
  csv: "the imported file",
  json: "the other workspace",
};

export interface LinkDTO {
  /** The short domain the link lives on; slugs are unique per domain. */
  domain: string;
  slug: string;
  shortUrl: string;
  target: string;
  active: boolean;
  /** Unix seconds, or null for never. */
  expiresAt: number | null;
  utm: boolean;
  /** Per-link template; null means the default template applies. */
  utmTemplate: string | null;
  passQuery: boolean;
  title: string | null;
  tags: string[];
  notes: string;
  source: LinkSource;
  importedClicks: number | null;
  /** Imported links: where from (null for links made here, and for older imports without a record). */
  importFrom: ImportSource | null;
  /**
   * Cloudflare's security DNS flags the destination ("flagged": visitors are warned), or the owner trusts it anyway.
   * "backup": only the backup destination is flagged; visitors are warned when they're sent to it.
   */
  unsafe: "flagged" | "trusted" | "backup" | null;
  /** A link-in-bio page shown instead of redirecting; null for an ordinary link. */
  bio: BioPage | null;
  /** An uploaded file served instead of redirecting; null for an ordinary link. */
  file: LinkFile | null;
  /** Marked "no longer working": visitors see a notice instead of the target. */
  broken: boolean;
  /** The link that notice points to; null sends visitors to the site set in Settings. */
  replacement: { domain: string; slug: string } | null;
  /** Where visitors go while the link is off: null shows the not-found page, "home" the main site (FALLBACK_URL). */
  offRedirect: "home" | { domain: string; slug: string } | null;
  /** "Check that the destination works" is switched on (Link health). */
  monitor: boolean;
  /** Never checked, even when Link health checks every link. */
  neverCheck: boolean;
  /** Smart routing; null sends everyone to the target. */
  routing: Routing | null;
  /** What link-preview crawlers see; null lets them follow the redirect. */
  preview: LinkPreview | null;
  /** This link's QR code design; null uses the default. */
  qr: QrStyle | null;
  /** Visitors must enter a password (never returned itself). */
  protected: boolean;
  /** Most human clicks allowed; null for no limit. */
  maxClicks: number | null;
  /** Changes with every saved edit. Send it back as `version` to refuse a change made on top of an older state. */
  version: string;
  /** Advanced tracking (a click log with every detail, optionally IP addresses); null when off. */
  tracking: TrackingConfig | null;
  /** Where people go while destination checks find the target down; null for none. */
  backupUrl: string | null;
  /** The target is confirmed down, so people are sent to backupUrl right now. */
  usingBackup: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Periods the links list can count recent clicks over. */
export const LIST_PERIODS = ["7d", "14d", "30d", "90d", "180d", "365d", "all"] as const;
export type ListPeriod = (typeof LIST_PERIODS)[number];

export interface LinkListItem extends LinkDTO {
  /** Human clicks in the requested period (rollups plus today). */
  clicksPeriod: number;
  /** All-time human clicks tracked here (the previous shortener's are in importedClicks). */
  clicksTotal: number;
  /** The destination's last check; null when it was never checked. */
  check: { state: CheckState; problem: CheckProblem | null; httpStatus: number | null; checkedAt: number } | null;
  /** Shared statistics pages that work right now (Link page → Share). */
  shares: number;
}

/** Uploaded files behind short links (Settings → General → Files). */
export interface FilesDTO {
  /** An R2 bucket is bound as FILES. */
  available: boolean;
  /** One is bound as BACKUPS: R2 is on for this account, and the config has an r2_buckets list. */
  backups: boolean;
  /** All files together may take this much. */
  limitGb: number;
  files: number;
  bytes: number;
  /** Not used by any link now: kept so history and deleted links can be restored, or never saved. */
  unused: { files: number; bytes: number };
}

/** Link health → destination checks. */
export interface CheckSettings {
  /** Check destinations on a schedule (off until someone turns it on). */
  enabled: boolean;
  /** Email when a destination stops (or starts) working. */
  notify: boolean;
  /** How often a working destination is checked, in hours (1 to 720). */
  everyHours: number;
  /** "selected": only links switched on; "all": every link not set to never be checked. */
  scope: CheckScope;
}

/** One destination and the live links that point to it. */
export interface TargetCheckDTO {
  target: string;
  state: CheckState;
  /** When a person confirmed a destination that refuses checks (its state is then "ok"); null otherwise. */
  confirmedAt: number | null;
  httpStatus: number | null;
  problem: CheckProblem | null;
  /** Where redirects ended, when not at the target itself. */
  finalUrl: string | null;
  hops: number;
  ms: number | null;
  /** Failed checks in a row. */
  fails: number;
  /** Unix seconds; null until the first check. */
  checkedAt: number | null;
  lastOkAt: number | null;
  /** When the state last changed. */
  since: number | null;
  nextAt: number | null;
  /**
   * The links that lead there. `part`: as their destination, by a smart-routing rule, or from a bio page (a button, or the page's fallback).
   * `backup`, for a link's own destination: "used" while visitors go to the link's backup destination instead, "ready" when it has one, otherwise null.
   * `hasBackup`: the link has a backup destination, whichever part leads here (turning its checks off must remove it).
   */
  links: { domain: string; slug: string; title: string | null; part: "target" | "routing" | "bio"; backup: "ready" | "used" | null; hasBackup: boolean }[];
}

export interface LinkChecksDTO {
  settings: CheckSettings;
  items: TargetCheckDTO[];
  /** Live links that aren't checked: switched off (scope "selected") or set to never be checked. */
  excluded: number;
  /** Destinations waiting more than an hour past due, or never checked. */
  overdue: number;
  /** Most destinations the schedule can check in a day. */
  capacityPerDay: number;
  /** How often a working destination is really checked, in hours: settings.everyHours, or longer for large collections. */
  intervalHours: number;
  /** Most checks of one site in one scheduled run. */
  perHostPerRun: number;
  lastRun: JobRun | null;
}

export interface UtmPresetDTO {
  id: number;
  name: string;
  template: string;
  /** Links whose custom template is exactly this preset's. */
  links: number;
  updatedAt: number;
}

/** One saved state of a link (Link page → History). */
export interface VersionDTO {
  id: number;
  /** Unix seconds. */
  at: number;
  action: HistoryAction;
  /** Access email, "email · API key name", "admin · session …", "api-token · network …" or "system". */
  actor: string;
  /** The link after the change (before it, for a delete). */
  snapshot: StoredSnapshot;
  /** For a restore: the version it copied. */
  restoredFrom: number | null;
}

/** A capped link's counter (Link page → Protection). */
export interface CapDTO {
  limit: number | null;
  /** Clicks counted so far; null for someone without stats.view. */
  count: number | null;
}

export interface DeletedLinkDTO {
  /** The delete's version id. */
  versionId: number;
  domain: string;
  slug: string;
  deletedAt: number;
  actor: string;
  target: string;
  /** The file it served, when it did; null also when its destination is hidden. */
  fileName: string | null;
  title: string | null;
}

/** A page of deleted links (GET /deleted). */
export interface DeletedLinksDTO {
  links: DeletedLinkDTO[];
  /** Send it back as `before` for the next page; null on the last one. */
  next: number | null;
  /** How many days a deleted link can be brought back; null: for good. */
  keepDays: number | null;
}

export interface WebhookDTO {
  id: number;
  url: string;
  description: string;
  events: string[];
  active: boolean;
  /** link.clicked only for links with one of these tags; empty for every link. */
  clickTags: string[];
  /** How much it is sent about people. */
  fields: WebhookFieldSet;
  createdAt: number;
  /** Who created or last changed it, as history records them; null for webhooks from before this was kept. */
  changedBy: string | null;
  /** The API key that last changed it was revoked at this time: review it. Saving it clears this. */
  keyRevokedAt: number | null;
  /** Its address was set by someone who can't edit links: it isn't sent where password-protected links go. Saving it with Edit links clears this. */
  hidesProtected: boolean;
  /** False after its encryption key (ENCRYPTION_KEY or SESSION_SECRET) changed: rotate the secret. */
  secretReadable: boolean;
  /** Deliveries waiting for a retry. */
  retrying: number;
  /** It carries events this person may not see: url is only its origin. */
  urlHidden?: boolean;
  /** Deliveries given up on in the last 7 days. */
  failedRecent: number;
  last: { ok: boolean; httpStatus: number | null; at: number; error: string | null } | null;
}

export interface WebhookDeliveryDTO {
  id: string;
  eventId: string;
  type: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  /** Pending: when the next attempt is due. */
  nextAt: number | null;
  httpStatus: number | null;
  error: string | null;
  lastAt: number | null;
  durationMs: number | null;
  createdAt: number;
  /** The JSON body, exactly as signed. */
  payload: string;
}

export interface CheckRunDTO {
  checked: number;
  remaining: number;
}

export interface ImportRowResult {
  domain: string;
  slug: string;
  status: "created" | "updated" | "skipped" | "error";
  message?: string;
}

export const BULK_ACTIONS = ["enable", "disable", "addTag", "removeTag", "delete"] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export interface BulkResult {
  /** Links the action changed. */
  changed: number;
  /** Links already that way (enabling an enabled link). */
  unchanged: number;
  /** Links that weren't found, or whose change failed. */
  failed: { domain: string; slug: string; error: string }[];
}

export interface ImportResult {
  dryRun: boolean;
  created: number;
  updated: number;
  skipped: number;
  errors: number;
  rows: ImportRowResult[];
}

/** "custom" takes explicit from/to dates (see Period). */
export const RANGES = ["today", "7d", "14d", "30d", "90d", "180d", "270d", "365d", "all", "custom"] as const;
export type Range = (typeof RANGES)[number];

/** A stats period: a named range, or "custom" with inclusive UTC dates (YYYY-MM-DD). */
export interface Period {
  range: Range;
  from?: string;
  to?: string;
}

/** Breakdown dimensions shown on stats pages. */
export const DIMS = [
  "country",
  "device",
  "source",
  "city",
  "region",
  "os",
  "browser",
  "referrer",
  "language",
  "org",
  "bot",
  "route",
] as const;
export type Dim = (typeof DIMS)[number];

export interface Totals {
  clicks: number;
  /** Sum of daily unique visitors (the visitor hash rotates daily). */
  uniques: number;
  bots: number;
}

export interface SeriesPoint extends Totals {
  date: string;
}

export interface BreakdownRow {
  value: string;
  clicks: number;
  bots: number;
}

/**
 * The period before, of equal length, compared on completed days only (today
 * is still in progress). Null for "today" and "all time".
 */
export interface ComparisonDTO {
  /** The completed days of the selected period that are compared. */
  current: Totals & { from: string; to: string };
  previous: Totals & { from: string; to: string };
  /** Daily totals of the previous period, oldest first, for the chart overlay. */
  series: SeriesPoint[];
}

/** Several links' statistics together (a campaign report), with each link's own totals. */
export interface CampaignStatsDTO extends Omit<LinkStatsDTO, "domain" | "slug"> {
  links: (Totals & { domain: string; slug: string })[];
}

export interface LinkStatsDTO {
  domain: string;
  slug: string;
  range: Range;
  from: string;
  to: string;
  aeAvailable: boolean;
  totals: Totals;
  series: SeriesPoint[];
  dims: Record<Dim, BreakdownRow[]>;
  comparison: ComparisonDTO | null;
}

/** The account-wide stats page: the dashboard's summary plus every breakdown. */
export interface AccountStatsDTO extends OverviewDTO {
  dims: Record<Dim, BreakdownRow[]>;
}

export interface TopLink extends Totals {
  domain: string;
  slug: string;
  target: string | null;
  /** The file it opens, when it does. */
  fileName: string | null;
}

export interface OverviewDTO {
  range: Range;
  from: string;
  to: string;
  aeAvailable: boolean;
  totals: Totals;
  series: SeriesPoint[];
  comparison: ComparisonDTO | null;
  topLinks: TopLink[];
  countries: BreakdownRow[];
  sources: BreakdownRow[];
  devices: BreakdownRow[];
}

/** A visitor missing this many different paths in one UTC day is a scanner, whatever its user agent says. */
export const SCANNER_PATHS_PER_DAY = 5;

/**
 * What kinds of misses are recorded. A miss is a scanner probe when its path
 * looks like one and no link matches it even apart from case; otherwise it's
 * bot-only when only bots asked for it, and human when a person did. A kind
 * that isn't tracked isn't even written to Analytics Engine.
 */
export interface MissPolicy {
  /** People mistyping or opening old links. On by default. */
  trackHumans: boolean;
  /** Paths like /.env or /wp-login.php. Off by default. */
  trackProbes: boolean;
  /** Other paths only bots asked for. Off by default. */
  trackBots: boolean;
  /** Most recent probe paths kept when tracked. */
  probeLimit: (typeof NOISE_LIMITS)[number];
  /** Most recent bot-only paths kept when tracked. */
  botLimit: (typeof NOISE_LIMITS)[number];
  /** Days misses are kept. */
  retentionDays: (typeof MISS_RETENTION_DAYS)[number];
  /** Most recent human missed paths kept; 0 means no limit. */
  realLimit: (typeof REAL_MISS_LIMITS)[number];
}

export type MissKind = "human" | "probe" | "bot";
export const NOISE_LIMITS = [100, 250, 500] as const;
/** 30 days, 2 months, 3 months. A saved value that's no longer offered reads as the default. */
export const MISS_RETENTION_DAYS = [30, 60, 90] as const;
export const REAL_MISS_LIMITS = [100, 250, 500, 1000, 0] as const;

export const DEFAULT_MISS_POLICY: MissPolicy = {
  trackHumans: true,
  trackProbes: false,
  trackBots: false,
  probeLimit: 100,
  botLimit: 100,
  retentionDays: 90,
  realLimit: 1000,
};

export interface MissRow {
  domain: string;
  slug: string;
  hits: number;
  bots: number;
  /** Last UTC day it was requested. */
  lastSeen: string;
  /** State of a link with exactly this slug, if one exists. */
  link: "none" | "active" | "disabled" | "expired";
  /** An existing slug that differs only in letter case. */
  suggestion: string | null;
  /** Looks like a vulnerability scanner request (".env", ".php", "wp-…"), not a mistyped link. */
  probe: boolean;
}

export interface RecentHit {
  time: string;
  domain: string;
  slug: string;
  event: "click" | "bot" | "miss";
  country: string;
  city: string;
  device: string;
  os: string;
  browser: string;
  referrer: string;
  source: string;
  botName: string;
  /** Misses only: the visitor missed SCANNER_PATHS_PER_DAY or more paths in a day, so the report counts it as a bot. */
  scanner?: boolean;
}

export interface DomainRecord {
  type: "A" | "AAAA" | "CNAME";
  value: string;
}

/** Live setup state of a short domain (Settings → Short domains → Check setup). */
export interface DomainCheckDTO {
  domain: string;
  /** Listed in SHORT_DOMAINS. */
  configured: boolean;
  /** False when DNS knows neither the name nor a parent zone of it (not registered, or a typo). A subdomain of a registered zone exists. */
  exists: boolean;
  /** The name whose nameservers were found (the domain itself or its parent). */
  zone: string | null;
  nameservers: string[];
  /** Every nameserver is *.ns.cloudflare.com. */
  onCloudflare: boolean;
  /** A, AAAA and CNAME records on the name itself. */
  records: DomainRecord[];
  /** Whether https://<domain>/health is answered by this Worker. */
  serving: "yes" | "no";
  servingDetail: string;
  error: string | null;
  checkedAt: number;
}

/** Settings → Security: admins only. */
export interface SecurityDTO {
  /** The Access identity of this session ("admin" without Access). */
  email: string;
  /** ADMIN_AUTH: Cloudflare Access plus the password, or the password alone. */
  mode: "access+password" | "password";
  /** ACCESS_TEAM_DOMAIN, ACCESS_AUD and ADMIN_EMAIL are all set. */
  accessConfigured: boolean;
  /** False only on localhost without ADMIN_PASSWORD_HASH. */
  passwordConfigured: boolean;
  /** Unix seconds; null without a password session. */
  sessionExpiresAt: number | null;
  failedLogins24h: number;
  lockedNetworks: number;
  /** Unix seconds while every login is paused, otherwise null. */
  globalLockedUntil: number | null;
  /** Newest first. email is null for logins recorded before it was kept; method, before it was. */
  recent: { at: number; ok: boolean; country: string; email: string | null; method: "password" | "password+totp" | "password+recovery" | "passkey" | null }[];
  /** Accounts signed in from more than one network in the last 30 days: a shared password shows up here. */
  sharedSignIns: { email: string; networks: number }[];
  /** "Require two-factor sign-in for everyone". */
  require2fa: boolean;
  /** Owners and people with a password who haven't set up two-factor sign-in. */
  peopleWithout2fa: number;
}

/** One way someone completes sign-in besides their password. */
export interface TwoFactorFactorDTO {
  id: string;
  kind: "totp" | "passkey";
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** GET /me/security: your own two-factor sign-in. */
export interface TwoFactorDTO {
  factors: TwoFactorFactorDTO[];
  /** Unused recovery codes. */
  recoveryLeft: number;
  /** Whether an admin requires it for everyone. */
  required: boolean;
  /** Unix seconds this session signed in; null without a password session. */
  signedInAt: number | null;
  /** Changes need a sign-in at most this many seconds old. */
  reauthWindowSec: number;
}

/** GET /me: who is signed in, what they may do, and what every page needs. */
export interface MeDTO {
  email: string;
  name: string;
  role: Role;
  owner: boolean;
  permissions: Permission[];
  via: Actor["via"];
  /** False only on localhost without ADMIN_PASSWORD_HASH. */
  passwordConfigured: boolean;
  /** Unix seconds; null without a password session. */
  sessionExpiresAt: number | null;
  /** Admins only (otherwise null): whether the API_TOKEN secret is set, never its value. */
  apiTokenSet: boolean | null;
  /** Admins only (otherwise null): what API_TOKEN may do, "create" (read, create, import) or "full". */
  apiTokenScope: "create" | "full" | null;
  /** ADMIN_AUTH. With "password" there's no Access to tell people apart: everyone signed in is the owner. */
  authMode: "access+password" | "password";
  workspace: {
    defaultUtm: string;
    /** The first UTC day with stats or links: the earliest a custom period can start. */
    statsSince: string | null;
    /** Short domains, primary first. */
    domains: string[];
    primaryDomain: string;
    adminHost: string;
    /** Sample data from `npm run seed:dev`, or null. */
    demo: DemoDTO | null;
    /** Rows one import request may carry: sized to the Workers plan's subrequest limit. */
    importRows: number;
    /** Links one bulk action may change on this Workers plan. */
    bulkRows: number;
    /** Workers AI is bound: slug and preview suggestions are offered. */
    aiAvailable: boolean;
    /** An R2 bucket is bound as FILES: links can serve uploaded files. */
    filesAvailable: boolean;
    /** The Worker Loader is bound (Workers Paid): Code Mode at /api/mcp/code works. */
    codeMode: boolean;
    /** Which links Link health checks (the link form explains its switches by it). */
    checkScope: CheckScope;
    /** Automatic checking is activated on Link health: without it a backup destination is never used. */
    checksEnabled: boolean;
    /** How many days a deleted link can be brought back; null: for good. */
    deletedDays: number | null;
    /** Where "the main site" sends visitors (FALLBACK_URL). */
    fallbackUrl: string;
  };
}

/** Someone in Settings → People. Owners come from ADMIN_EMAIL. */
export interface PersonDTO {
  email: string;
  name: string;
  role: Role;
  owner: boolean;
  /** What they can do (everything for admins). */
  permissions: Permission[];
  /** invited: waiting for them to choose a password; expired: the invite ran out; paused: can't sign in for now. */
  status: "owner" | "active" | "invited" | "expired" | "paused";
  inviteExpiresAt: number | null;
  /** While paused: when it lifts by itself, or null until someone resumes them. */
  pausedUntil: number | null;
  pausedBy: string | null;
  lastLoginAt: number | null;
  createdAt: number | null;
  createdBy: string | null;
  /** Personal API keys they hold. */
  keys: number;
  /** Whether they have two-factor sign-in (an authenticator or a passkey). */
  twoFactor: boolean;
  /** Whether the person asking may change or remove them. */
  manageable: boolean;
}

export interface PeopleDTO {
  people: PersonDTO[];
  /** The roles the person asking may give. */
  assignableRoles: Role[];
  /** Whether invite links can be emailed to people, and if not why. */
  emailProblem: string | null;
}

/** A person just added or given a new invite: the link is shown once. */
export interface InviteDTO {
  person: PersonDTO;
  inviteUrl: string;
  inviteExpiresAt: number;
  /** Whether the link was also emailed to them, and why not if that was asked for and failed. */
  emailed: boolean;
  emailProblem: string | null;
}

/** Settings → Bot check: the optional Turnstile check on the password pages. */
export interface TurnstileDTO {
  enabled: boolean;
  siteKey: string;
  /** Whether the TURNSTILE_SECRET secret is set (it's never shown). */
  secretSet: boolean;
  /** The admin host, which the Turnstile widget must list. */
  hostname: string;
}

export interface ApiKeyDTO {
  id: string;
  name: string;
  owner: string;
  /** What the key was given (it never does more than its owner can). */
  permissions: Permission[];
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  expired: boolean;
}

/** POST /keys: the whole key, shown once. */
export interface NewApiKeyDTO {
  key: ApiKeyDTO;
  secret: string;
}

/** Email delivery services. Picked in Settings → Weekly digest, or DIGEST_PROVIDER in wrangler.jsonc. */
export const DIGEST_PROVIDERS = ["cloudflare", "resend", "emailit", "postmark", "sendgrid", "mailgun", "custom", "webhook", "off"] as const;
export type DigestProvider = (typeof DIGEST_PROVIDERS)[number];

export interface MailProviderDTO {
  id: DigestProvider;
  name: string;
  /** Why it can't send, or null when it could be used right now. */
  problem: string | null;
  /** Wrangler secrets it reads, and whether each is set (never their values). */
  secrets: { name: string; set: boolean }[];
}

export interface MailSetupDTO {
  provider: string;
  from: string;
  /** Config-only (DIGEST_TO). */
  to: string;
  mailgunDomain: string;
  mailgunRegion: "us" | "eu";
  /** True when the admin's choice overrides wrangler.jsonc. */
  customized: boolean;
  /** What wrangler.jsonc says, used after a reset. */
  defaults: { provider: string; from: string };
  providers: MailProviderDTO[];
}

export interface SettingsDTO {
  defaultUtm: string;
  /** The first UTC day with stats or links: the earliest a custom period can start. */
  statsSince: string | null;
  aeAvailable: boolean;
  lastRolled: string | null;
  /** Finished days the next rollup would summarize; null when up to date. */
  rollupPending: { from: string; to: string; days: number } | null;
  lastDigestWeek: string | null;
  /** The digest opens with lines written by Workers AI. */
  digestAi: boolean;
  /** How long link history is kept. */
  history: HistoryPolicy;
  /** Null for the API token, which doesn't see the recipient. */
  digestTo: string | null;
  /** Display name of the delivery provider (DIGEST_PROVIDER). */
  digestProvider: string;
  /** Why the digest can't be sent, or null when it's ready. */
  digestProblem: string | null;
  /** Short domains, primary first. */
  domains: string[];
  primaryDomain: string;
  /** Where the admin and the API are served (ADMIN_HOST or the primary domain). */
  adminHost: string;
  /** Links per domain, including domains no longer in SHORT_DOMAINS. */
  linksPerDomain: Record<string, number>;
  /** Sample data from `npm run seed:dev`, or null. */
  demo: DemoDTO | null;
  /** Admins signed in to the admin only, otherwise null. */
  security: SecurityDTO | null;
}

export interface DemoDTO {
  domain: string;
  links: number;
}

export interface PurgeDomainDTO {
  domain: string;
  /** Links removed by this call. */
  deleted: number;
  /** False while links are left: call again. */
  done: boolean;
}

export interface ApiError {
  error: string;
  details?: unknown;
}

export type HealthStatus = "ok" | "warn" | "error";

/** One line of Dashboard → System status. */
export interface HealthCheck {
  id: string;
  label: string;
  status: HealthStatus;
  detail: string;
  /** A command that fixes it, e.g. "npm run setup -- email". */
  fix?: string;
  /** Where the manual explains it, e.g. "docs/SETUP.md#email". */
  docs?: string;
  /** A warning about a deliberate setup choice: shown here, never emailed. */
  advisory?: boolean;
}

/** The outcome of a scheduled job, as last recorded. */
export interface JobRun {
  ok: boolean;
  /** Unix seconds. */
  at: number;
  error?: string;
}

/** The running version and the newest release (System status). */
export interface AppVersionDTO {
  /** package.json's version at build time, or "dev". */
  current: string;
  /** The newest release on GitHub; null until GitHub has answered. */
  latest: string | null;
  /** Its release page. */
  url: string | null;
  /** Unix seconds: when GitHub was last asked. */
  checkedAt: number | null;
  updateAvailable: boolean;
}

export interface SystemHealthDTO {
  checks: HealthCheck[];
  /** Worst status across the checks that aren't advisory. */
  status: HealthStatus;
  checkedAt: number;
  /** Where alerts go, or null when email can't be sent. */
  alertsTo: string | null;
  lastAlert: JobRun | null;
}

/** Periods a shared statistics page offers, shortest first. */
export const SHARE_RANGES = ["7d", "30d", "90d", "365d", "all"] as const;
export type ShareRange = (typeof SHARE_RANGES)[number];

/** A read-only statistics page for one link (Link page → Share). */
export interface ShareDTO {
  id: string;
  /** The page's address; null when it can't be decrypted (its encryption key changed), or for a report with revenue when the caller lacks revenue.view. */
  url: string | null;
  status: "active" | "expired" | "revoked";
  /** Unix seconds, or null until revoked. */
  expiresAt: number | null;
  protected: boolean;
  /** Longest period viewers can pick; null for any. */
  rangeLimit: ShareRange | null;
  showRecent: boolean;
  createdBy: string;
  createdAt: number;
  revokedAt: number | null;
  views: number;
  lastViewedAt: number | null;
  /** What it shows: one link, every link with a tag, or a picked set (campaign reports). */
  scope: "link" | "tag" | "set";
  /** Campaign reports: the page heading. */
  title: string | null;
  tag: string | null;
  /** scope "set": "domain/slug" of each link. */
  links: string[] | null;
  /** Campaign reports: revenue credited to the links is shown. */
  showRevenue: boolean;
}

/** Most links a campaign report covers. */
export const MAX_REPORT_LINKS = 50;
