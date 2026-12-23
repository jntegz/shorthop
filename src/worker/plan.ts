// What one invocation may spend on bulk work, by Workers plan.
//
// Every fetch, KV, D1 or Durable Object call a Worker makes is a subrequest,
// and one invocation (a request, or a cron run with everything its waitUntil
// started) gets 50 of them on Workers Free and 10,000 on Paid. Anything over
// fails with "Too many subrequests" partway through. Bulk paths size their
// pages from here so a Free install never hits that, while Paid installs keep
// the larger pages. WORKERS_PLAN comes from the Wrangler config; anything but
// "paid" is treated as Free, the safe direction.

export interface PlanLimits {
  /** Links one /resync or domain-purge page republishes or deletes: one KV call each. */
  bulkPage: number;
  /** Rows one import request may carry: one KV write each, plus the import's own queries. */
  importRows: number;
  /** Links one bulk action (enable, disable, tag, delete) changes: up to one KV call each. */
  bulkRows: number;
  /** Links a bulk delete removes from KV a second time, the last changed first (sweepDeleted in src/worker/api/links.ts). */
  bulkSweep: number;
  /** Calls one import pull may make to another shortener's API (a page each, or a click total). */
  pullCalls: number;
  /** Calls one weekly-backup run may make: a D1 read and an R2 write per page of a table. */
  backupCalls: number;
  /** Hosts one half-hourly run looks up at the security DNS (links never checked, or not finished when saved). */
  unsafeLookups: number;
  /** Links one half-hourly run republishes with a warning after finding them flagged: one KV write each. */
  unsafePublishes: number;
  /** Links one check run (or Check now) switches to their backup destination or back: one KV write each. */
  backupPublishes: number;
  /** Calls a check run (or Check now) keeps back from checkBudget, when any link has a backup: those writes and the three D1 calls around them (syncBackups). */
  backupReserve: number;
  /** Hosts one save or import request looks up at the security DNS right away; the half-hourly run does the rest. */
  inlineLookups: number;
  /** Webhook deliveries one request attempts right away after an action; the cron sends the rest. */
  deliveriesNow: number;
  /** Tracked links one tracking-policy change republishes right away (a KV write and two D1 reads each); the click-time check covers the rest. */
  policyPublishes: number;
  /** Outbound requests one destination-check run may spend (a redirect hop is one). */
  checkBudget: number;
  /** Most destinations one check run looks at. */
  checkLimit: number;
  /** Webhook deliveries one cron run sends before its other work. */
  cronDeliveries: number;
  /** Analytics Engine query sets (about 14 fetches each) one rollup run may make; the rest waits for the next run. */
  rollupCollects: number;
  /** Days of website page and goal totals one 02:30 run copies to D1 (three Analytics Engine queries and a D1 batch each). */
  webRollupDays: number;
  /** Names kept per website, day and list (pages, goals, outbound or checkout links), the most used first. Visitors' browsers send them, so anyone can invent any number. */
  webRollupNames: number;
  /** The same for one day of all websites together, shared evenly between the lists: two D1 rows written each. */
  webRollupRows: number;
  /** Unused uploads removed per cleanup run: one KV delete and one D1 delete each. */
  prunedUploads: number;
  /** Images (previews, QR logos, avatars) the workspace may upload in 24 hours: one KV write each, of the 1,000 a day links are saved with on Free. */
  uploadsPerDay: number;
  /** KV operations the purge's final sweep of leftover keys may spend. */
  purgeSweep: number;
  /** Days of exchange rates one revenue run may fetch. */
  fxDays: number;
  /** Payments one revenue run converts (one row written each; the rates come with one query). */
  fxPending: number;
  /** Unmatched payments one revenue run tries again (up to about eight D1 calls each). */
  rematchPayments: number;
  /** The same for one request: "Match again", and a server naming a visitor's email. */
  rematchNow: number;
  /**
   * D1 calls a webhook carrying several events (FastSpring) may have made and still start another
   * event, which can take about 16. What doesn't fit waits for the provider's retry (revenue/ingest.ts).
   */
  webhookBatchCalls: number;
  /** D1 rows website events may write per UTC day (src/worker/web/budget.ts): a typical visit writes about eight. */
  collectRows: number;
  /** Wrong API keys and tokens recorded in D1 per day, all networks together (src/worker/auth.ts): one row written each. */
  apiFailureWrites: number;
  /** Return-page references one site can store per UTC day, counted per isolate (src/worker/revenue/match.ts). */
  claimsPerDay: number;
  /** Consent withdrawals one site records per UTC day (src/worker/web/erasure.ts): about three D1 rows written each. */
  withdrawalsPerDay: number;
  /** Old visits one daily retention run removes across all sites: about seven D1 rows written each (src/worker/web/privacy.ts). */
  prunedVisits: number;
  /** Rows one step of re-applying erasures reads, each hashed up to four times (CPU, on Free above all). */
  reapplyRows: number;
  /** Pages of past payments one import request reads from a provider (src/worker/api/sites.ts). */
  importPages: number;
  /** Payments on one such page: each costs up to about nineteen D1 queries (matching, currency, storing). */
  importPayments: number;
}

export const PAID: PlanLimits = {
  bulkPage: 200,
  importRows: 100,
  bulkRows: 100,
  bulkSweep: 100,
  pullCalls: 200,
  backupCalls: 400,
  unsafeLookups: 20,
  unsafePublishes: 100,
  backupPublishes: 100,
  backupReserve: 0,
  inlineLookups: 100,
  deliveriesNow: 10,
  policyPublishes: 200,
  checkBudget: 40,
  checkLimit: 25,
  cronDeliveries: 6,
  rollupCollects: Number.POSITIVE_INFINITY,
  webRollupDays: 30,
  webRollupNames: 5_000,
  webRollupRows: Number.POSITIVE_INFINITY,
  prunedUploads: 200,
  uploadsPerDay: 5_000,
  purgeSweep: 900,
  fxDays: 10,
  fxPending: 500,
  rematchPayments: 300,
  rematchNow: 100,
  webhookBatchCalls: Number.POSITIVE_INFINITY,
  collectRows: Number.POSITIVE_INFINITY,
  apiFailureWrites: Number.POSITIVE_INFINITY,
  claimsPerDay: 50_000,
  withdrawalsPerDay: 20_000,
  prunedVisits: 20_000,
  reapplyRows: 1000,
  importPages: 5,
  importPayments: 100,
};

// Each figure leaves room for the D1 reads and writes around it, so a run
// stays under 50 even with webhooks subscribed and an email to send.
export const FREE: PlanLimits = {
  bulkPage: 40,
  importRows: 20,
  bulkRows: 20,
  bulkSweep: 10,
  pullCalls: 40,
  backupCalls: 40,
  unsafeLookups: 3,
  unsafePublishes: 3,
  backupPublishes: 2,
  backupReserve: 5,
  // A full import leaves about ten calls; a link has at most 101 destinations.
  inlineLookups: 8,
  deliveriesNow: 2,
  policyPublishes: 10,
  checkBudget: 20,
  checkLimit: 10,
  cronDeliveries: 2,
  rollupCollects: 2,
  // The run has its invocation to itself: a week of days, so it catches up after a missed run.
  webRollupDays: 7,
  // The lists show 200. Even a week caught up in one run stays under half of the day's rows.
  webRollupNames: 500,
  webRollupRows: 3_000,
  prunedUploads: 15,
  // At most a tenth of the day's KV writes, and half of KV's 1 GB if each is as large as allowed.
  uploadsPerDay: 100,
  purgeSweep: 40,
  fxDays: 1,
  // One query and one batch, however many: this limits the rows, not the calls.
  fxPending: 200,
  rematchPayments: 2,
  // Beside about fifteen calls for the session, the site and the exchange rates.
  rematchNow: 3,
  // 17, one more event (16) and about 17 around them (the connection, recording the event, announcing) make 50.
  webhookBatchCalls: 17,
  // 60,000 of D1's 100,000 rows written a day: about 7,000 typical visits (about five rows for
  // a visit's first event, three for each later one). The rest stays for logins, links and payments.
  collectRows: 60_000,
  // A script with a stale key failing once a minute is 1,440 a day. Past this, wrong credentials are still refused.
  apiFailureWrites: 5_000,
  // Far more than real return pages; references cost rows from the same budget.
  claimsPerDay: 2_000,
  // Far more than real withdrawals; their rows come out of the same budget.
  withdrawalsPerDay: 1_000,
  // About 14,000 rows written a day at most, beside the visits being recorded.
  prunedVisits: 2_000,
  reapplyRows: 100,
  // One page of two a call: an invocation may make 50 D1 queries, and the admin keeps calling with the cursor.
  importPages: 1,
  importPayments: 2,
};

export function isPaidPlan(env: Pick<Env, "WORKERS_PLAN">): boolean {
  return env.WORKERS_PLAN === "paid";
}

export function planLimits(env: Pick<Env, "WORKERS_PLAN">): PlanLimits {
  return isPaidPlan(env) ? PAID : FREE;
}
