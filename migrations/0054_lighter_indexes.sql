-- Counting how often a visitor came back through a tracked link (its webhook
-- and emails say so) read every recorded click of that link.
CREATE INDEX tracked_clicks_visitor ON tracked_clicks (domain, slug, visitor, event);

-- Only a day's totals and its missed paths are looked up by kind across all
-- links. The other kinds (countries, devices, referrers…) are most of the
-- table, and each of their rows cost an index row at every nightly rollup.
-- Building it again writes one row per stored total and missed path, once.
DROP INDEX daily_dims_dim;
CREATE INDEX daily_dims_dim ON daily_dims (dim, date) WHERE dim = 'total' OR dim = 'miss';
