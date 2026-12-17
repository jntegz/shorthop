// What kind of automated visitor a bot is, from the name analytics gave it
// (src/worker/analytics.ts, BOT_PATTERNS). Stats store bots by name; these
// groups are worked out when they are read, so they need no stored data and
// apply to every day already rolled up. A name added to the analytics list
// belongs here too (test/analytics.test.ts checks).

export const BOT_GROUPS = ["preview", "ai-agent", "ai-crawler", "search", "scanner", "other"] as const;
export type BotGroup = (typeof BOT_GROUPS)[number];

export const BOT_GROUP_LABEL: Record<BotGroup, string> = {
  preview: "Link previews",
  "ai-agent": "AI agents",
  "ai-crawler": "AI crawlers",
  search: "Search engines",
  scanner: "Scanners and scripts",
  other: "Other bots",
};

export const BOT_GROUP_HELP: Record<BotGroup, string> = {
  preview: "Apps drawing a preview card when the link is shared (LinkedIn, WhatsApp, Slack…), and browsers loading it ahead of a click.",
  "ai-agent": "An AI assistant opening the link because someone asked it to (ChatGPT, Claude, Perplexity…).",
  "ai-crawler": "AI companies collecting pages for training or for their search.",
  search: "Search engines indexing the link.",
  scanner: "Email security scanners, monitors, scripts and visits from hosting networks.",
  other: "Bots that say they are bots without saying who they are.",
};

const BY_NAME: Record<string, BotGroup> = {
  LinkedIn: "preview",
  Facebook: "preview",
  Telegram: "preview",
  Discord: "preview",
  WhatsApp: "preview",
  Slack: "preview",
  "X/Twitter": "preview",
  "Skype/Teams": "preview",
  Pinterest: "preview",
  Reddit: "preview",
  Prefetch: "preview",
  "AI agent": "ai-agent",
  "AI crawler": "ai-crawler",
  Apple: "search",
  Google: "search",
  Bing: "search",
  Yandex: "search",
  Baidu: "search",
  DuckDuckGo: "search",
  "SEO crawler": "scanner",
  "Email scanner": "scanner",
  Monitor: "scanner",
  "HTTP client": "scanner",
  Datacenter: "scanner",
  "HEAD request": "scanner",
  "No user agent": "scanner",
  "Other bot": "other",
};

/** The group of a bot name; names this list doesn't know (and the rollup's "(other)") are "other". */
export function botGroup(name: string): BotGroup {
  return Object.hasOwn(BY_NAME, name) ? BY_NAME[name]! : "other";
}

/** Every name with a group of its own, for the test that keeps this list and the analytics patterns together. */
export const GROUPED_BOT_NAMES: readonly string[] = Object.keys(BY_NAME);

export interface BotGroupRow {
  group: BotGroup;
  bots: number;
  /** The bot names in it, most hits first. */
  names: { name: string; bots: number }[];
}

/**
 * Bot hits by group, largest first, without empty groups. `total` is the
 * period's bot total: breakdowns keep only their top rows, so whatever the
 * named rows don't account for is added to "other" and the groups always add
 * up to the total.
 */
export function groupBots(rows: readonly { value: string; bots: number }[], total: number): BotGroupRow[] {
  const groups = new Map<BotGroup, BotGroupRow>(BOT_GROUPS.map((g) => [g, { group: g, bots: 0, names: [] }]));
  let named = 0;
  for (const r of rows) {
    if (!(r.bots > 0)) continue;
    const g = groups.get(botGroup(r.value))!;
    g.bots += r.bots;
    g.names.push({ name: r.value, bots: r.bots });
    named += r.bots;
  }
  if (total > named) groups.get("other")!.bots += total - named;
  return [...groups.values()]
    .filter((g) => g.bots > 0)
    .map((g) => ({ ...g, names: g.names.sort((a, b) => b.bots - a.bots) }))
    .sort((a, b) => b.bots - a.bots || BOT_GROUPS.indexOf(a.group) - BOT_GROUPS.indexOf(b.group));
}

/** "120 previews · 30 AI · 50 other": the bots KPI's note. Empty when there were no bots. */
export function botGroupsNote(groups: readonly BotGroupRow[], fmt: (n: number) => string): string {
  const of = (...gs: BotGroup[]) => groups.filter((g) => gs.includes(g.group)).reduce((s, g) => s + g.bots, 0);
  const parts: [number, string][] = [
    [of("preview"), "previews"],
    [of("ai-agent", "ai-crawler"), "AI"],
    [of("search", "scanner", "other"), "other"],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, label]) => `${fmt(n)} ${label}`)
    .join(" · ");
}
