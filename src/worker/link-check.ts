// Destination checks: visits each link's target on a schedule and records
// whether it still loads. A target shared by several links is checked once.
//
// Budget: a Free-plan invocation may make 50 subrequests (fetches, KV and D1
// calls alike), and every redirect hop is one. A run's fetch budget and the
// number of destinations it looks at come from the Workers plan
// (src/worker/plan.ts), leaving room for the run's own D1 work and an email.
// A run stops starting new checks when its budget is nearly spent; whatever
// is left stays due and is picked up next time, the longest-waiting first.
//
// Safety: only links' own targets are ever fetched (never a URL from a
// request), redirects are followed by hand so every hop is checked against
// private and reserved addresses, bodies are never read, and no cookies or
// credentials are sent.

import { linkLabel } from "../shared/domains";
import { escapeHtml } from "../shared/html";
import {
  BLOCKED_INTERVAL,
  CHECK_SCOPES,
  CHECK_TIMEOUT_MS,
  DEFAULT_CHECK_SCOPE,
  DEFAULT_EVERY_HOURS,
  DOWN_AFTER_FAILS,
  MAX_EVERY_HOURS,
  MIN_EVERY_HOURS,
  classifyStatus,
  isCheckProblem,
  isChecked,
  isFetchableUrl,
  MAX_HOPS,
  MAX_PER_HOST_PER_RUN,
  MONITOR_DEFAULT,
  MONITOR_NEVER,
  MONITOR_ON,
  nextRecord,
  okIntervalFor,
  spreadByHost,
  problemText,
  STATE_LABEL,
  type CheckOutcome,
  type CheckProblem,
  type CheckRecord,
  type CheckScope,
  type CheckStatus,
} from "../shared/link-check";
import { CHECK_RUNS_PER_DAY } from "../shared/schedule";
import type { CheckSettings, LinkChecksDTO, TargetCheckDTO } from "../shared/types";
import { getSetting, nowSec, setSettingStmt } from "./db";
import { domainsOf } from "./domains";
import { MailerError, mailerStatus, sendMail, withMailSettings } from "./mailer";
import { planLimits } from "./plan";
import { emitAll } from "./webhooks";

/** Concurrent checks in a run. */
const POOL = 4;
/** A check is only started with at least this much budget left. */
const MIN_BUDGET_PER_CHECK = 3;
/** Spreads rechecks so they don't all fall due in the same run. */
const JITTER_SEC = 30 * 60;
/**
 * Runs a day that check destinations: the half-hourly cron in wrangler.jsonc
 * (48 slots), without the ones that do other work (src/shared/schedule.ts).
 * Sunday's backup takes a few more, once a week.
 */
export const RUNS_PER_DAY = CHECK_RUNS_PER_DAY;

/** Sent with every check. Browser-like, so fewer sites refuse it, and named, so site owners can tell what it is. */
export const CHECK_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 ShorthopLinkCheck/1.0";

const SETTINGS_KEY = "link_checks";
/** Off until someone presses "Activate automatic checking" on Link health, and then only for links switched on. */
export const DEFAULT_CHECK_SETTINGS: CheckSettings = { enabled: false, notify: true, everyHours: DEFAULT_EVERY_HOURS, scope: DEFAULT_CHECK_SCOPE };

const validEvery = (h: unknown): h is number => Number.isInteger(h) && (h as number) >= MIN_EVERY_HOURS && (h as number) <= MAX_EVERY_HOURS;

export async function getCheckSettings(db: D1Database): Promise<CheckSettings> {
  try {
    const saved = JSON.parse((await getSetting(db, SETTINGS_KEY)) ?? "{}") as Partial<CheckSettings>;
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_CHECK_SETTINGS.enabled,
      notify: typeof saved.notify === "boolean" ? saved.notify : DEFAULT_CHECK_SETTINGS.notify,
      everyHours: validEvery(saved.everyHours) ? saved.everyHours : DEFAULT_CHECK_SETTINGS.everyHours,
      scope: CHECK_SCOPES.includes(saved.scope as CheckScope) ? (saved.scope as CheckScope) : DEFAULT_CHECK_SETTINGS.scope,
    };
  } catch {
    return { ...DEFAULT_CHECK_SETTINGS };
  }
}

/**
 * Saves what's given over the saved settings. A new frequency or scope applies
 * now: working (and refusing) destinations are rescheduled from their last check
 * in the same batch, while failing ones keep their retry times. Destinations a
 * wider scope adds have never been checked, so they're due at once.
 */
export async function saveCheckSettings(env: Env, input: Partial<CheckSettings>): Promise<CheckSettings> {
  const db = env.DB;
  const prev = await getCheckSettings(db);
  const next: CheckSettings = {
    enabled: input.enabled ?? prev.enabled,
    notify: input.notify ?? prev.notify,
    everyHours: input.everyHours ?? prev.everyHours,
    scope: input.scope ?? prev.scope,
  };
  const writes = [setSettingStmt(db, SETTINGS_KEY, JSON.stringify(next))];
  // A new scope changes how many destinations share the schedule.
  if (next.everyHours !== prev.everyHours || next.scope !== prev.scope) {
    const { okInterval } = await schedule(env, nowSec(), next);
    writes.push(
      db
        .prepare(
          `UPDATE target_checks SET next_at = checked_at + CASE WHEN status = 'blocked' THEN MAX(?2, ?1) ELSE ?1 END + abs(random()) % ?3
           WHERE status IN ('ok', 'blocked')`,
        )
        .bind(okInterval, BLOCKED_INTERVAL, JITTER_SEC),
    );
  }
  await db.batch(writes);
  return next;
}

/** Outbound requests left in this invocation. */
export interface Budget {
  left: number;
}

class OutOfBudget extends Error {}

/** Cloudflare's own 52x answers say what went wrong between it and the site. */
function cloudflareProblem(status: number): CheckProblem | null {
  if (status === 530) return "dns";
  if (status === 525 || status === 526) return "tls";
  if (status === 522 || status === 524) return "timeout";
  if (status === 521 || status === 523) return "network";
  return null;
}

function errorProblem(err: unknown): CheckProblem {
  const name = (err as { name?: string } | null)?.name ?? "";
  const msg = String(err);
  if (name === "TimeoutError" || name === "AbortError" || /timed? ?out|aborted/i.test(msg)) return "timeout";
  if (/dns|resolve|not known|ENOTFOUND|no such host/i.test(msg)) return "dns";
  if (/tls|ssl|certificate|handshake/i.test(msg)) return "tls";
  return "network";
}

/**
 * Checks one URL: HEAD first, then GET where HEAD isn't answered properly,
 * following up to MAX_HOPS redirects by hand. Returns null when the budget ran
 * out before an answer (the target stays due).
 */
export async function checkUrl(target: string, budget: Budget, fetcher: typeof fetch = fetch): Promise<CheckOutcome | null> {
  const started = Date.now();
  const deadline = started + CHECK_TIMEOUT_MS;
  const done = (o: Omit<CheckOutcome, "ms">): CheckOutcome => ({ ...o, ms: Date.now() - started });
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return done({ kind: "fail", httpStatus: null, problem: "client_error", finalUrl: null, hops: 0 });
  }
  const finalUrl = () => (url.href === target ? null : url.href);

  const request = async (method: "HEAD" | "GET"): Promise<Response> => {
    if (budget.left <= 0) throw new OutOfBudget();
    budget.left--;
    const res = await fetcher(url.href, {
      method,
      redirect: "manual",
      cache: "no-store",
      headers: {
        "User-Agent": CHECK_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en;q=0.9",
      },
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
    // The body is never needed; release the connection.
    await res.body?.cancel().catch(() => undefined);
    return res;
  };

  try {
    for (let hops = 0; ; hops++) {
      if (!isFetchableUrl(url)) return done({ kind: "fail", httpStatus: null, problem: "unsafe_redirect", finalUrl: finalUrl(), hops });
      let res = await request("HEAD");
      // Plenty of servers answer HEAD wrongly; only a GET's answer is trusted for a failure.
      if (res.status >= 400) res = await request("GET");
      const location = res.headers.get("Location");
      if (res.status >= 300 && res.status < 400 && location) {
        if (hops >= MAX_HOPS) return done({ kind: "fail", httpStatus: res.status, problem: "too_many_redirects", finalUrl: finalUrl(), hops });
        try {
          url = new URL(location, url);
        } catch {
          return done({ kind: "fail", httpStatus: res.status, problem: "client_error", finalUrl: finalUrl(), hops });
        }
        continue;
      }
      const viaCloudflare = cloudflareProblem(res.status);
      if (viaCloudflare) return done({ kind: "fail", httpStatus: res.status, problem: viaCloudflare, finalUrl: finalUrl(), hops });
      const challenged = res.headers.get("cf-mitigated") === "challenge";
      const { kind, problem } = classifyStatus(res.status, challenged);
      return done({ kind, httpStatus: res.status, problem, finalUrl: finalUrl(), hops });
    }
  } catch (err) {
    if (err instanceof OutOfBudget) return null;
    return done({ kind: "fail", httpStatus: null, problem: errorProblem(err), finalUrl: finalUrl(), hops: 0 });
  }
}

interface CheckRow {
  target: string;
  status: CheckStatus;
  http_status: number | null;
  problem: string | null;
  final_url: string | null;
  hops: number;
  ms: number | null;
  fails: number;
  checked_at: number;
  last_ok_at: number | null;
  since: number;
  next_at: number;
  notified: number;
  /** When a person said a refused destination works; only read from SELECT * rows. */
  confirmed_at?: number | null;
}

const toRecord = (r: CheckRow): CheckRecord => ({ status: r.status, fails: r.fails, since: r.since, lastOkAt: r.last_ok_at, notified: r.notified === 1 });

/** SQL for "this link's destination is checked" by its own choice and the scope (keep in step with isChecked). */
export const checkedSql = (scope: CheckScope, column = "monitor") =>
  scope === "all" ? `${column} IN (${MONITOR_DEFAULT}, ${MONITOR_ON})` : `${column} = ${MONITOR_ON}`;

/**
 * Links whose destinations are checked: live (active, not expired, not marked
 * as not working) and chosen by checkedSql. Used on link_destinations, which
 * lists a link's target and every destination of its enabled routing rules.
 */
const MONITORED = (now: string, scope: CheckScope) => `active = 1 AND broken = 0 AND ${checkedSql(scope)} AND (expires_at IS NULL OR expires_at > ${now})`;

/** Targets due now, the longest-waiting first (never-checked ones before all). */
async function dueTargets(db: D1Database, scope: CheckScope, now: number, limit: number, only?: "problems"): Promise<{ target: string; row: CheckRow | null }[]> {
  const filter = only === "problems" ? "AND (c.target IS NULL OR c.status IN ('warning', 'down'))" : "AND (c.next_at IS NULL OR c.next_at <= ?1)";
  const { results } = await db
    .prepare(
      `SELECT t.target, c.status, c.http_status, c.problem, c.final_url, c.hops, c.ms, c.fails, c.checked_at, c.last_ok_at, c.since, c.next_at, c.notified
       FROM (SELECT DISTINCT url AS target FROM link_destinations WHERE ${MONITORED("?1", scope)}) t
       LEFT JOIN target_checks c ON c.target = t.target
       WHERE 1 = 1 ${filter}
       ORDER BY c.next_at IS NOT NULL, c.next_at
       LIMIT ?2`,
    )
    .bind(now, limit)
    .all<CheckRow & { status: CheckStatus | null }>();
  return results.map((r) => ({ target: r.target, row: r.status === null ? null : r }));
}

export interface CheckRunResult {
  checked: number;
  /** Due targets this run couldn't get to (budget or limit). */
  remaining: number;
  /** Targets that turned "down" in this run and haven't been emailed. */
  newlyDown: string[];
  /** Emailed-as-down targets that work again. */
  recovered: string[];
}

/** Distinct destinations that are checked, and how often a working one is: the chosen frequency, stretched for large collections. */
async function schedule(env: Env, now: number, { everyHours, scope }: Pick<CheckSettings, "everyHours" | "scope">): Promise<{ destinations: number; okInterval: number }> {
  const row = await env.DB.prepare(`SELECT COUNT(DISTINCT url) AS n FROM link_destinations WHERE ${MONITORED("?1", scope)}`).bind(now).first<{ n: number }>();
  const destinations = row?.n ?? 0;
  return { destinations, okInterval: okIntervalFor(destinations, RUNS_PER_DAY * planLimits(env).checkLimit, everyHours * 3600) };
}

/** Checks the given targets (in order, within the budget) and stores the results. */
async function checkAndStore(
  env: Env,
  items: { target: string; row: CheckRow | null }[],
  budget: Budget,
  fetcher: typeof fetch,
  settings: CheckSettings,
): Promise<CheckRunResult> {
  const now = nowSec();
  const { okInterval } = await schedule(env, now, settings);
  const queue = [...items];
  const results: { target: string; prev: CheckRow | null; outcome: CheckOutcome }[] = [];
  const worker = async () => {
    while (queue.length && budget.left >= MIN_BUDGET_PER_CHECK) {
      const item = queue.shift()!;
      const outcome = await checkUrl(item.target, budget, fetcher);
      if (outcome) results.push({ target: item.target, prev: item.row, outcome });
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL, items.length) }, worker));

  const newlyDown: string[] = [];
  const recovered: string[] = [];
  const stmt = env.DB.prepare(
    `INSERT INTO target_checks (target, status, http_status, problem, final_url, hops, ms, fails, checked_at, last_ok_at, since, next_at, notified)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     ON CONFLICT (target) DO UPDATE SET status = excluded.status, http_status = excluded.http_status, problem = excluded.problem,
       final_url = excluded.final_url, hops = excluded.hops, ms = excluded.ms, fails = excluded.fails, checked_at = excluded.checked_at,
       last_ok_at = excluded.last_ok_at, since = excluded.since, next_at = excluded.next_at, notified = excluded.notified,
       confirmed_at = CASE WHEN excluded.status = 'blocked' THEN target_checks.confirmed_at ELSE NULL END`,
  );
  const writes = results.map(({ target, prev, outcome }) => {
    const next = nextRecord(prev ? toRecord(prev) : null, outcome, now, okInterval);
    if (next.status === "down" && !next.notified) newlyDown.push(target);
    if (prev?.notified === 1 && next.status === "ok") recovered.push(target);
    const jitter = next.status === "ok" || next.status === "blocked" ? Math.floor(Math.random() * JITTER_SEC) : 0;
    return stmt.bind(
      target,
      next.status,
      outcome.httpStatus,
      outcome.problem,
      outcome.finalUrl,
      outcome.hops,
      outcome.ms,
      next.fails,
      now,
      next.lastOkAt,
      next.since,
      next.nextAt + jitter,
      next.notified ? 1 : 0,
    );
  });
  if (writes.length) await env.DB.batch(writes);
  await emitHealthChanges(env, results, now);
  return { checked: results.length, remaining: items.length - results.length, newlyDown, recovered };
}

/**
 * link.health_changed webhooks: a destination confirmed down, or working again
 * after being down. "Problem, confirming" isn't announced: it may be a blip.
 * Sent by the next cron run.
 */
async function emitHealthChanges(env: Env, results: { target: string; prev: CheckRow | null; outcome: CheckOutcome }[], now: number): Promise<void> {
  const changes = results.flatMap(({ target, prev, outcome }) => {
    const next = nextRecord(prev ? toRecord(prev) : null, outcome, now);
    const wentDown = next.status === "down" && prev?.status !== "down";
    const cameBack = prev?.status === "down" && next.status === "ok";
    return wentDown || cameBack ? [{ target, prev, outcome, next, wentDown }] : [];
  });
  if (!changes.length) return;
  // One query for every changed destination's links and one batch for the events, however many changed.
  const { results: links } = await env.DB.prepare(
    "SELECT DISTINCT url, domain, slug, title FROM link_destinations WHERE url IN (SELECT value FROM json_each(?1)) ORDER BY domain, slug",
  )
    .bind(JSON.stringify(changes.map((ch) => ch.target)))
    .all<{ url: string; domain: string; slug: string; title: string | null }>();
  await emitAll(
    env,
    changes.map(({ target, prev, outcome, next, wentDown }) => ({
      type: "link.health_changed" as const,
      data: {
        destination: target,
        state: wentDown ? "down" : "working",
        previous_state: prev?.status ?? "unchecked",
        problem: outcome.problem,
        http_status: outcome.httpStatus,
        failing_since: wentDown ? new Date(next.since * 1000).toISOString() : null,
        links: links.filter((l) => l.url === target).map(({ domain, slug, title }) => ({ domain, slug, title, short_url: `https://${domain}/${encodeURIComponent(slug)}` })),
      },
    })),
  );
}

/** The scheduled run: due targets, the email for changes, and cleanup of rows no link uses. */
export async function runLinkChecks(env: Env, opts: { budget?: Budget; fetcher?: typeof fetch; force?: boolean } = {}): Promise<CheckRunResult & { skipped?: string }> {
  const settings = await getCheckSettings(env.DB);
  if (!settings.enabled && !opts.force) return { checked: 0, remaining: 0, newlyDown: [], recovered: [], skipped: "Destination checks are turned off" };
  const { checkBudget, checkLimit } = planLimits(env);
  const budget = opts.budget ?? { left: checkBudget };
  // Look further ahead than one run's worth, so a site with many links can't fill the run.
  const due = spreadByHost(await dueTargets(env.DB, settings.scope, nowSec(), checkLimit * 4), checkLimit, MAX_PER_HOST_PER_RUN);
  const result = await checkAndStore(env, due, budget, opts.fetcher ?? fetch, settings);
  await env.DB.prepare("DELETE FROM target_checks WHERE target NOT IN (SELECT url FROM link_destinations)").run();
  if (settings.notify) await notifyChanges(env);
  return result;
}

/** "Check problems now": warnings, failures and never-checked targets, as far as one request's budget goes. */
export async function recheckProblems(env: Env, fetcher: typeof fetch = fetch): Promise<CheckRunResult> {
  const settings = await getCheckSettings(env.DB);
  const items = spreadByHost(await dueTargets(env.DB, settings.scope, nowSec(), 200, "problems"), 200, MAX_PER_HOST_PER_RUN * 2);
  const result = await checkAndStore(env, items, { left: planLimits(env).checkBudget }, fetcher, settings);
  if (settings.notify) await notifyChanges(env);
  return result;
}

interface LinkRef {
  domain: string;
  slug: string;
  title: string | null;
  target: string;
}

/**
 * Emails the owner about targets that became "not working" and haven't been
 * reported, and about reported ones that work again. Each is reported once.
 * Never throws: a failed email is retried with the next run.
 */
export async function notifyChanges(baseEnv: Env): Promise<{ sent: boolean; reason?: string }> {
  try {
    const env = await withMailSettings(baseEnv);
    const db = env.DB;
    const { results: down } = await db
      .prepare("SELECT * FROM target_checks WHERE status = 'down' AND notified = 0 ORDER BY since")
      .all<CheckRow>();
    // A recovered target has notified = 0 again, so "back" is tracked separately.
    const backKey = "link_checks_reported";
    const reported = new Set<string>(JSON.parse((await getSetting(db, backKey)) ?? "[]") as string[]);
    const { results: nowOk } = reported.size
      ? await db.prepare("SELECT target FROM target_checks WHERE status = 'ok' AND target IN (SELECT value FROM json_each(?1))").bind(JSON.stringify([...reported])).all<{ target: string }>()
      : { results: [] as { target: string }[] };
    const back = nowOk.map((r) => r.target);
    if (!down.length && !back.length) return { sent: false, reason: "Nothing new to report" };
    if (mailerStatus(env).problem) return { sent: false, reason: "Email can't be sent" };

    const targets = [...down.map((d) => d.target), ...back];
    const { results: links } = await db
      .prepare(`SELECT DISTINCT domain, slug, title, url AS target FROM link_destinations WHERE url IN (SELECT value FROM json_each(?1)) ORDER BY domain, slug`)
      .bind(JSON.stringify(targets))
      .all<LinkRef>();
    const { subject, text, html } = renderCheckEmail(env, down, back, links);
    await sendMail(env, { from: { email: env.DIGEST_FROM, name: "Shorthop" }, to: env.DIGEST_TO, subject, text, html });

    for (const d of down) reported.add(d.target);
    for (const t of back) reported.delete(t);
    // Targets no longer stored can't come back; drop them so the list stays small.
    await db.batch([
      db.prepare("UPDATE target_checks SET notified = 1 WHERE target IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(down.map((d) => d.target))),
      setSettingStmt(db, backKey, JSON.stringify([...reported].slice(-500))),
    ]);
    console.log(JSON.stringify({ message: "link check email sent", down: down.length, back: back.length }));
    return { sent: true };
  } catch (err) {
    const reason = err instanceof MailerError ? err.code : String(err);
    console.error(JSON.stringify({ message: "link check email failed", error: reason }));
    return { sent: false, reason };
  }
}

function renderCheckEmail(env: Env, down: CheckRow[], back: string[], links: LinkRef[]): { subject: string; text: string; html: string } {
  const { admin, primary } = domainsOf(env);
  const pageUrl = `https://${admin}/_admin/health`;
  const label = (l: LinkRef) => linkLabel(l.domain, l.slug, primary);
  const linksOf = (target: string) => links.filter((l) => l.target === target);
  const day = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

  const subject = down.length
    ? `Shorthop: ${down.length === 1 ? "a link stopped working" : `${down.length} links stopped working`}`
    : `Shorthop: ${back.length === 1 ? "a link works again" : `${back.length} links work again`}`;

  const textDown = down.map((d) => {
    const names = linksOf(d.target).map(label).join(", ") || "(no links)";
    return `- ${names}\n  ${d.target}\n  ${problemText(isCheckProblem(d.problem) ? d.problem : null, d.http_status)}, failing since ${day(d.since)}`;
  });
  const textBack = back.map((t) => `- ${linksOf(t).map(label).join(", ") || t}`);
  const text = [
    down.length ? `These destinations failed ${DOWN_AFTER_FAILS} or more checks in a row:\n\n${textDown.join("\n\n")}` : "",
    back.length ? `Working again:\n${textBack.join("\n")}` : "",
    `Mark a link as no longer working, or change its destination, on the Link health page:\n${pageUrl}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const item = (d: CheckRow) => {
    const own = linksOf(d.target);
    const names = own
      .map((l) => `<a href="https://${escapeHtml(admin)}/_admin/links/${encodeURIComponent(l.domain)}/${encodeURIComponent(l.slug)}" style="color:#6554c0;font-weight:600;text-decoration:none;">${escapeHtml(label(l))}</a>`)
      .join(", ");
    return `<li style="margin:0 0 12px;">${names || "(no links)"}<br><span style="color:#656b80;font-size:13px;word-break:break-all;">${escapeHtml(d.target)}</span><br><span style="font-size:13px;">${escapeHtml(problemText(isCheckProblem(d.problem) ? d.problem : null, d.http_status))} · failing since ${escapeHtml(day(d.since))}</span></li>`;
  };
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f8f9fc;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#222438;">
<div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #e6e8ef;border-radius:12px;padding:24px;">
  <div style="color:#6554c0;font-weight:700;font-size:14px;">Shorthop · Link health</div>
  ${down.length ? `<h1 style="font-size:18px;margin:8px 0 12px;">${escapeHtml(STATE_LABEL.down)}: ${down.length} ${down.length === 1 ? "destination" : "destinations"}</h1><ul style="padding-left:18px;margin:0 0 16px;">${down.map(item).join("")}</ul>` : ""}
  ${back.length ? `<h2 style="font-size:15px;margin:8px 0;">Working again</h2><p style="font-size:14px;margin:0 0 16px;">${back.map((t) => escapeHtml(linksOf(t).map(label).join(", ") || t)).join("<br>")}</p>` : ""}
  <p style="margin:16px 0 0;"><a href="${escapeHtml(pageUrl)}" style="display:inline-block;background:#6554c0;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:600;font-size:14px;">Open Link health</a></p>
</div></body></html>`;
  return { subject, text, html };
}

/** A person says a destination that refuses checks works (or takes that back). False when it isn't one. */
export async function confirmTarget(env: Env, target: string, confirmed: boolean): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE target_checks SET confirmed_at = ?1 WHERE target = ?2 AND status = 'blocked'")
    .bind(confirmed ? nowSec() : null, target)
    .run();
  return res.meta.changes > 0;
}

function toDTO(target: string, row: CheckRow | undefined, links: TargetCheckDTO["links"]): TargetCheckDTO {
  const confirmedAt = row?.status === "blocked" ? (row.confirmed_at ?? null) : null;
  return {
    target,
    // A refused destination a person confirmed counts as working until a check says otherwise.
    state: confirmedAt ? "ok" : (row?.status ?? "unchecked"),
    confirmedAt,
    httpStatus: row?.http_status ?? null,
    problem: row && isCheckProblem(row.problem) ? row.problem : null,
    finalUrl: row?.final_url ?? null,
    hops: row?.hops ?? 0,
    ms: row?.ms ?? null,
    fails: row?.fails ?? 0,
    checkedAt: row?.checked_at ?? null,
    lastOkAt: row?.last_ok_at ?? null,
    since: row?.since ?? null,
    nextAt: row?.next_at ?? null,
    links,
  };
}

type LinkPart = Pick<TargetCheckDTO["links"][number], "part">;
/** Where in the link a row of link_destinations (as d) comes from: what fixes it depends on that. */
const PART_SQL = `CASE WHEN EXISTS (SELECT 1 FROM links b WHERE b.domain = d.domain AND b.slug = d.slug AND b.bio IS NOT NULL) THEN 'bio' WHEN d.url = d.target THEN 'target' ELSE 'routing' END`;

/** Everything the Link health page shows. */
export async function listChecks(env: Env): Promise<Omit<LinkChecksDTO, "lastRun">> {
  const now = nowSec();
  const db = env.DB;
  const settings = await getCheckSettings(db);
  const [monitored, rows, excluded] = await Promise.all([
    db
      .prepare(`SELECT DISTINCT d.domain, d.slug, d.title, d.url AS target, ${PART_SQL} AS part FROM link_destinations d WHERE ${MONITORED("?1", settings.scope)} ORDER BY d.domain, d.slug`)
      .bind(now)
      .all<LinkRef & LinkPart>(),
    db.prepare("SELECT * FROM target_checks").all<CheckRow>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM links WHERE NOT (${checkedSql(settings.scope)}) AND active = 1 AND broken = 0 AND (expires_at IS NULL OR expires_at > ?1)`)
      .bind(now)
      .first<{ n: number }>(),
  ]);
  const byTarget = new Map(rows.results.map((r) => [r.target, r]));
  const grouped = new Map<string, TargetCheckDTO["links"]>();
  for (const l of monitored.results) {
    const list = grouped.get(l.target) ?? [];
    list.push({ domain: l.domain, slug: l.slug, title: l.title, part: l.part });
    grouped.set(l.target, list);
  }
  const items = [...grouped.entries()].map(([target, links]) => toDTO(target, byTarget.get(target), links));
  const overdue = items.filter((i) => i.nextAt !== null && i.nextAt < now - 3600).length + items.filter((i) => i.state === "unchecked").length;
  const { okInterval } = await schedule(env, now, settings);
  return { settings, items, excluded: excluded?.n ?? 0, overdue, capacityPerDay: RUNS_PER_DAY * planLimits(env).checkLimit, intervalHours: okInterval / 3600, perHostPerRun: MAX_PER_HOST_PER_RUN };
}

/**
 * One link's checks (its target, and any smart-routing destinations), or why it
 * isn't checked. With `hideProtected` (someone who can't edit links), a
 * password-protected link's results are left out, since they name where it goes,
 * and so are protected links among those using the same address: listing one
 * would confirm a guessed destination.
 */
export async function linkCheck(
  env: Env,
  domain: string,
  slug: string,
  { hideProtected = false }: { hideProtected?: boolean } = {},
): Promise<{ check: TargetCheckDTO | null; routed: TargetCheckDTO[]; monitored: boolean; reason: string | null; automatic: boolean; scope: CheckScope } | null> {
  const now = nowSec();
  const { enabled: automatic, scope } = await getCheckSettings(env.DB);
  const link = await env.DB.prepare("SELECT target, file IS NOT NULL AS file, active, broken, monitor, expires_at, password_hash FROM links WHERE domain = ? AND slug = ?")
    .bind(domain, slug)
    .first<{ target: string; file: number; active: number; broken: number; monitor: number; expires_at: number | null; password_hash: string | null }>();
  if (!link) return null;
  const reason =
    link.file
      ? "This link opens an uploaded file, so there is no destination to check."
      : link.monitor === MONITOR_NEVER
      ? "This link is set to never be checked."
      : !isChecked(link.monitor, scope)
        ? "Checks are turned off for this link."
        : !link.active
          ? "Disabled links aren't checked."
          : link.expires_at !== null && link.expires_at <= now
            ? "Expired links aren't checked."
            : link.broken
              ? "Links marked as no longer working aren't checked."
              : null;
  const { results: urls } = await env.DB.prepare("SELECT DISTINCT url FROM link_destinations WHERE domain = ? AND slug = ? AND url != target")
    .bind(domain, slug)
    .all<{ url: string }>();
  const all = [link.target, ...urls.map((u) => u.url)];
  const notProtected = hideProtected ? "AND NOT EXISTS (SELECT 1 FROM links p WHERE p.domain = d.domain AND p.slug = d.slug AND p.password_hash IS NOT NULL)" : "";
  const [rows, users] = await Promise.all([
    env.DB.prepare("SELECT * FROM target_checks WHERE target IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(all)).all<CheckRow>(),
    env.DB.prepare(`SELECT DISTINCT d.domain, d.slug, d.title, d.url AS target, ${PART_SQL} AS part FROM link_destinations d WHERE d.url IN (SELECT value FROM json_each(?1)) AND ${MONITORED("?2", scope)} ${notProtected} ORDER BY d.domain, d.slug`)
      .bind(JSON.stringify(all), now)
      .all<LinkRef & LinkPart>(),
  ]);
  const rowOf = new Map(rows.results.map((r) => [r.target, r]));
  const dto = (url: string) => toDTO(url, rowOf.get(url), users.results.filter((u) => u.target === url).map(({ domain, slug, title, part }) => ({ domain, slug, title, part })));
  const row = rowOf.get(link.target);
  const hidden = hideProtected && link.password_hash !== null;
  return {
    // A file link's target is only its fallback: another link's check of the same address isn't about this one.
    check: !hidden && !link.file && (row || !reason) ? dto(link.target) : null,
    routed: hidden || reason ? [] : urls.map((u) => dto(u.url)),
    monitored: reason === null,
    reason,
    automatic,
    scope,
  };
}

/** Checks every destination of one link now. False when none could be checked. */
export async function checkLinkNow(env: Env, domain: string, slug: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const { results } = await env.DB.prepare(
    `SELECT d.url AS target, c.status, c.http_status, c.problem, c.final_url, c.hops, c.ms, c.fails, c.checked_at, c.last_ok_at, c.since, c.next_at, c.notified
     FROM (SELECT DISTINCT url FROM link_destinations WHERE domain = ? AND slug = ?) d LEFT JOIN target_checks c ON c.target = d.url`,
  )
    .bind(domain, slug)
    .all<CheckRow & { status: CheckStatus | null }>();
  const settings = await getCheckSettings(env.DB);
  const result = await checkAndStore(env, results.map((r) => ({ target: r.target, row: r.status === null ? null : r })), { left: planLimits(env).checkBudget }, fetcher, settings);
  if (result.checked && settings.notify) await notifyChanges(env);
  return result.checked > 0;
}
