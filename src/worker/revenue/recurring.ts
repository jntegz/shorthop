// What a subscription costs, from its items.

import type { NormalizedSubscription } from "./types";

type Unit = NonNullable<NormalizedSubscription["intervalUnit"]>;

/** Months in one of each interval, for prices per month. */
const PER_MONTH: Record<Unit, number> = { day: 30.44, week: 4.345, month: 1, year: 1 / 12 };
const isUnit = (v: string | null): v is Unit => v !== null && Object.hasOwn(PER_MONTH, v);

/** A subscription's price per month, in its own minor units. */
export function monthlyMinor(amountMinor: number, unit: Unit, count: number): number {
  return Math.round((amountMinor * PER_MONTH[unit]) / Math.max(1, count || 1));
}

/**
 * A subscription's price: its items added up (a plan, extra seats, add-ons).
 * Items billed at different intervals are added per month. An item without a
 * price (tiered prices, say) leaves the whole amount unknown rather than too
 * low: the monthly value then follows the latest payment (subscriptionStats in
 * src/worker/web/queries.ts), and a price stored earlier no longer holds. No
 * items at all say nothing about the price.
 */
export function recurringTotal(items: { amount: number | null; unit: string | null; count: number }[]): Pick<NormalizedSubscription, "amountMinor" | "priceUnknown" | "intervalUnit" | "intervalCount"> {
  const first = items[0];
  if (!first) return { amountMinor: null, intervalUnit: null, intervalCount: 1 };
  const unit = isUnit(first.unit) ? first.unit : null;
  const known = items.every((i) => i.amount !== null);
  if (items.every((i) => i.unit === first.unit && i.count === first.count)) {
    if (!known) return { amountMinor: null, priceUnknown: true, intervalUnit: unit, intervalCount: first.count };
    return { amountMinor: Math.round(items.reduce((sum, i) => sum + i.amount!, 0)), intervalUnit: unit, intervalCount: first.count };
  }
  if (!known || !items.every((i) => isUnit(i.unit))) return { amountMinor: null, priceUnknown: true, intervalUnit: unit, intervalCount: first.count };
  return { amountMinor: items.reduce((sum, i) => sum + monthlyMinor(i.amount!, i.unit as Unit, i.count), 0), intervalUnit: "month", intervalCount: 1 };
}
