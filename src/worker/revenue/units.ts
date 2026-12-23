// Which unit rule a stored amount follows: amount_units on payments and
// subscriptions (migration 0055). The decimals of a currency used to come from
// the JavaScript runtime, which gives some none although payment providers count
// them in hundredths. They are a fixed list now (minorFactor in src/shared/sites.ts).
//
//   0  stored before the list
//   1  stored by the list
//   2  stored before it, and corrected since

import { UNITS_PENDING_KEY } from "../../shared/backup-restore";
import { minorFactor, type SiteDTO } from "../../shared/sites";
import { getSetting } from "../db";
import { convertNow, refreshFx } from "./fx";

export const UNITS_NOW = 1;
const UNITS_CORRECTED = 2;

/** Currencies the runtime gave no decimals, and the list does. */
const WHOLE_BEFORE: ReadonlySet<string> = new Set(["AFN", "ALL", "COP", "HUF", "IDR", "IQD", "IRR", "KPW", "LAK", "LBP", "MMK", "PKR", "RSD", "SLL", "SOS", "SYP", "YER"]);
/** What sends amounts as people write them ("5000.00"), so the unit was chosen here. The others send minor units. */
const SENT_AS_WRITTEN: ReadonlySet<string> = new Set(["api", "paypal", "fastspring"]);

const list = (values: Iterable<string>) => [...values].map((v) => `'${v}'`).join(", ");
const siteCurrency = (table: string) => `(SELECT s.currency FROM sites s WHERE s.id = ${table}.site_id)`;

/**
 * Stripe sends ISK and UGX in hundredths although neither has a minor unit
 * (docs.stripe.com/currencies), so what was stored is 100 times too much, and
 * all of it a multiple of 100.
 */
const HUNDREDTHS = "amount_units = 0 AND provider = 'stripe' AND currency IN ('ISK', 'UGX') AND amount_minor % 100 = 0";

/**
 * Converted from or to HUF or IDR: off by a factor of 100. No other currency the
 * runtime was wrong about has exchange rates. Their own amount is right, unless
 * its unit was chosen here: then it may be in whole units, nothing in the row
 * says so, and it stays unmarked (docs/SETUP.md, Old amounts).
 */
const convertedWrongly = (table: string) => `amount_units = 0 AND currency != ${siteCurrency(table)}
  AND (currency IN ('HUF', 'IDR') OR ${siteCurrency(table)} IN ('HUF', 'IDR'))
  AND NOT (provider IN (${list(SENT_AS_WRITTEN)}) AND currency IN (${list(WHOLE_BEFORE)}))`;

/** What can be corrected for sure. What counted as 0 stays at 0; what is cleared (NULL) is converted again from the payment's own amount. */
const REPAIRS: readonly string[] = [
  // A tiered Stripe price was stored as 0. Where a payment came after the subscription's last event, it isn't free: the price is unknown, and that payment stands in for it.
  `UPDATE subscriptions SET amount_minor = NULL, mrr_site_minor = NULL, amount_units = ${UNITS_CORRECTED}
   WHERE amount_units = 0 AND provider = 'stripe' AND amount_minor = 0
     AND EXISTS (
       SELECT 1 FROM payments p
       WHERE p.site_id = subscriptions.site_id AND p.provider = 'stripe' AND p.subscription_id = substr(subscriptions.id, 8)
         AND p.kind = 'charge' AND p.amount_minor > 0 AND +p.occurred_at >= subscriptions.last_event_at - 3600
     )`,
  `UPDATE payments SET
     amount_minor = amount_minor / 100,
     amount_site_minor = CASE WHEN amount_site_minor = 0 THEN 0 WHEN currency = ${siteCurrency("payments")} THEN amount_minor / 100 END,
     fx_tried_at = NULL,
     amount_units = ${UNITS_CORRECTED}
   WHERE ${HUNDREDTHS}`,
  `UPDATE subscriptions SET amount_minor = amount_minor / 100, mrr_site_minor = NULL, amount_units = ${UNITS_CORRECTED} WHERE ${HUNDREDTHS}`,
  `UPDATE payments SET amount_site_minor = CASE WHEN amount_site_minor = 0 THEN 0 END, fx_tried_at = NULL, amount_units = ${UNITS_CORRECTED} WHERE ${convertedWrongly("payments")}`,
  `UPDATE subscriptions SET mrr_site_minor = NULL, amount_units = ${UNITS_CORRECTED} WHERE amount_minor IS NOT NULL AND interval_unit IS NOT NULL AND ${convertedWrongly("subscriptions")}`,
];

/** Whether amounts from before the list wait to be corrected: after the update (migration 0055), and after a backup from before it was restored. */
export async function amountUnitsPending(db: D1Database): Promise<boolean> {
  try {
    return (await getSetting(db, UNITS_PENDING_KEY)) !== null;
  } catch (err) {
    console.error(JSON.stringify({ message: "amount units read failed", error: String(err) }));
    return false;
  }
}

/** Corrects them, in one transaction, and converts what it can of what was cleared. The daily job does the rest. */
export async function repairAmountUnits(db: D1Database, fxDays: number, fxPending: number): Promise<void> {
  const done = await db.batch([...REPAIRS.map((sql) => db.prepare(sql)), db.prepare("DELETE FROM settings WHERE key = ?1").bind(UNITS_PENDING_KEY)]);
  const { converted } = await refreshFx(db, fxDays, undefined, fxPending);
  console.log(JSON.stringify({ message: "stored amounts corrected", rows: done.slice(0, -1).reduce((n, r) => n + r.meta.changes, 0), converted }));
}

// Per isolate: nothing from before the list is waiting any more.
let unitsSettled = false;
/** After a correction that failed, payments don't try it again for this long: each try can take until D1 gives up. */
const SETTLE_RETRY_MS = 60_000;
let settleFailedAt = 0;

/**
 * Before a payment or subscription is stored: amounts from before the list are
 * corrected now rather than at the next half-hourly run, so a new amount is never
 * compared with an old one. One read per isolate. The mark stays for that run:
 * the version before may still be storing its last requests.
 *
 * When that fails, the payment is stored all the same and the half-hourly run
 * corrects the old ones. Only where old and new amounts can't be told apart
 * (HUNDREDTHS) is it refused, for the provider to send again.
 */
export async function settleAmountUnits(db: D1Database, provider: string, currency: string | null | undefined): Promise<void> {
  if (unitsSettled) return;
  if (Date.now() - settleFailedAt >= SETTLE_RETRY_MS) {
    try {
      if ((await getSetting(db, UNITS_PENDING_KEY)) !== null) await db.batch(REPAIRS.map((sql) => db.prepare(sql)));
      unitsSettled = true;
      return;
    } catch (err) {
      settleFailedAt = Date.now();
      console.error(JSON.stringify({ message: "stored amounts not corrected yet", error: String(err) }));
    }
  }
  if (provider === "stripe" && (currency === "ISK" || currency === "UGX")) throw new Error("Amounts stored before the update aren't corrected yet");
}

/** Tests only: look again whether amounts wait. */
export function resetAmountUnits(): void {
  unitsSettled = false;
  settleFailedAt = 0;
}

interface StoredCharge {
  id: string;
  amount_minor: number;
  amount_site_minor: number | null;
  currency: string;
  amount_units: number;
}

/** What an amount stored before the list has to be multiplied by if it is in whole units, or 1 when it can't be. */
export function wholeUnitsFactor(provider: string, currency: string): number {
  return SENT_AS_WRITTEN.has(provider) && WHOLE_BEFORE.has(currency) ? minorFactor(currency) : 1;
}

/**
 * An old charge in whole units looks like one in hundredths, until far more is
 * taken back than was paid: 5,000 forint returned (500000) of a charge that says
 * 5000. Then the charge, and what was stored under it by the same rule, is
 * corrected, instead of the refund being cut to a hundredth of itself. Less than
 * twice the charge proves nothing: it can be a fee on top of a right amount, and
 * in whole units it is 2% of the charge at most, so cutting it loses little.
 * `taken` is all that is taken back: `now` in the list's units, `old` stored
 * before it, like the charge. Changes `charge` too.
 */
export async function correctWholeCharge(db: D1Database, site: SiteDTO, provider: string, charge: StoredCharge, taken: { now: number; old: number }): Promise<boolean> {
  const factor = wholeUnitsFactor(provider, charge.currency);
  const paid = Math.abs(charge.amount_minor);
  if (charge.amount_units !== 0 || factor === 1) return false;
  // Not possible in hundredths, and possible in whole units. Those were rounded, so the real charge can be half a unit more.
  if (taken.now + taken.old <= paid * 2 || taken.now + taken.old * factor > (paid + 0.5) * factor) return false;
  const { results } = await db
    .prepare("SELECT id, amount_minor, amount_site_minor, occurred_at FROM payments WHERE (id = ?1 OR parent_id = ?1) AND +site_id = ?2 AND currency = ?3 AND amount_units = 0")
    .bind(charge.id, site.id, charge.currency)
    .all<{ id: string; amount_minor: number; amount_site_minor: number | null; occurred_at: number }>();
  let corrected = false;
  const stmts: D1PreparedStatement[] = [];
  for (const r of results) {
    const amount = r.amount_minor * factor;
    // What counts as 0 until it is confirmed stays at 0.
    const siteAmount = r.amount_site_minor === 0 ? 0 : await convertNow(db, amount, charge.currency, site.currency, new Date(r.occurred_at * 1000).toISOString().slice(0, 10));
    stmts.push(db.prepare("UPDATE payments SET amount_minor = ?2, amount_site_minor = ?3, amount_units = ?4 WHERE id = ?1 AND amount_units = 0").bind(r.id, amount, siteAmount, UNITS_CORRECTED));
    if (r.id === charge.id) {
      Object.assign(charge, { amount_minor: amount, amount_site_minor: siteAmount, amount_units: UNITS_CORRECTED });
      corrected = true;
    }
  }
  if (stmts.length) await db.batch(stmts);
  return corrected;
}
