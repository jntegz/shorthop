-- Which unit rule a stored amount follows. Until now the decimals of a currency
-- came from the JavaScript runtime, which gives some none although payment
-- providers count them in hundredths (HUF, IDR, COP and PKR among them). The
-- list is fixed now (minorFactor in src/shared/sites.ts), and every amount says
-- which rule it was stored by (src/worker/revenue/units.ts). 0 is before the
-- fixed list, which is what the version before this one goes on writing until
-- the new one is deployed.
ALTER TABLE payments ADD COLUMN amount_units INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN amount_units INTEGER NOT NULL DEFAULT 0;

-- Since when a subscription's price can't be told ahead (tiered, metered), when
-- it had another before. Payments made before that say nothing about it.
ALTER TABLE subscriptions ADD COLUMN price_unknown_at INTEGER;

-- What was stored wrongly is corrected by the new version, in its first
-- half-hourly run. Not here, because the old one still runs for a moment and
-- would write over it. A new install has nothing to correct.
INSERT INTO settings (key, value) SELECT 'amount_units_pending', '1' WHERE EXISTS (SELECT 1 FROM sites) ON CONFLICT (key) DO NOTHING;
