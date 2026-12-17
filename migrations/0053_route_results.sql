-- Results per smart-routing rule and A/B variant. The redirect puts the route
-- a click took ("rule", or "rule.variant" in a split, "-" for the default
-- destination of a link with rules) in the signed click token and on the
-- checkout click it records, so the visit, its goals and its payments can be
-- grouped by the variant that brought them. '' for links without rules and
-- for visits from before this column.
ALTER TABLE web_sessions ADD COLUMN link_route TEXT NOT NULL DEFAULT '';
ALTER TABLE link_clicks ADD COLUMN route TEXT NOT NULL DEFAULT '';
