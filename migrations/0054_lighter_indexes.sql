-- Counting how often a visitor came back through a tracked link (its webhook
-- and emails say so) read every recorded click of that link.
CREATE INDEX tracked_clicks_visitor ON tracked_clicks (domain, slug, visitor, event);

-- Only a day's totals and its missed paths are looked up by kind across all
-- links. The other kinds (countries, devices, referrers…) are most of the
-- table, and each of their rows cost an index row at every nightly rollup.
-- Building it again writes one row per stored total and missed path, once.
DROP INDEX daily_dims_dim;
CREATE INDEX daily_dims_dim ON daily_dims (dim, date) WHERE dim = 'total' OR dim = 'miss';

-- Stripe sends ISK and UGX in hundredths although neither has a minor unit
-- (docs.stripe.com/currencies), so what was stored is 100 times too much. All
-- of it is a multiple of 100. What counted as 0 stays at 0. An amount in the
-- website's own currency is right at once. The daily job converts the rest,
-- and works out the monthly value of subscriptions.
UPDATE payments SET
  amount_minor = amount_minor / 100,
  amount_site_minor = CASE
    WHEN amount_site_minor = 0 THEN 0
    WHEN currency = (SELECT s.currency FROM sites s WHERE s.id = payments.site_id) THEN amount_minor / 100
  END,
  fx_tried_at = NULL
WHERE provider = 'stripe' AND currency IN ('ISK', 'UGX') AND amount_minor % 100 = 0;
UPDATE subscriptions SET amount_minor = amount_minor / 100, mrr_site_minor = NULL
WHERE provider = 'stripe' AND currency IN ('ISK', 'UGX') AND amount_minor % 100 = 0;
