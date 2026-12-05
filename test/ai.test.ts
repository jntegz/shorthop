import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { addDays, utcDate } from "../src/shared/dates";
import type { DigestData } from "../src/worker/digest";
import { renderDigest, runDigest } from "../src/worker/digest";
import { chosenLines, digestFacts, digestLines, inOwnWords } from "../src/worker/digest-ai";
import { API, bearer, call, json, resetData } from "./helpers";
import { addUser, adminCall } from "./people";

beforeEach(async () => {
  await resetData();
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://blog.example.com/")) {
      return new Response(`<html><head><title>How to write a CV</title><meta name="description" content="A guide to CVs that get interviews."></head></html>`, { headers: { "Content-Type": "text/html" } });
    }
    return real(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());

/** A Workers AI binding that answers with `response` and records what it was asked, and with which options. */
function fakeAi(response: unknown) {
  const asked: unknown[] = [];
  const options: unknown[][] = [];
  return { asked, options, AI: { run: async (_model: string, input: unknown, ...rest: unknown[]) => (asked.push(input), options.push(rest), { response }) } as unknown as Ai };
}
const withAi = (ai: { AI: Ai }, extra: Partial<Env> = {}) => ({ AI: ai.AI, ...extra }) as Partial<Env>;

describe("Workers AI suggestions", () => {
  it("offers only slugs that pass the slug rules", async () => {
    const ai = fakeAi({ slugs: ["CV Guide", "cv-guide", "_bad", "write-a-cv", "a"] });
    const res = await call(`${API}/previews/ai/slug`, json({ url: "https://blog.example.com/cv" }), { AI: ai.AI } as Partial<Env>);
    expect(await res.json()).toEqual({ slugs: ["cv-guide", "bad", "write-a-cv"] });
    expect(JSON.stringify(ai.asked[0])).toContain("How to write a CV");
  });

  it("writes a preview within the limits, and reads an answer given as text", async () => {
    const ai = fakeAi(JSON.stringify({ title: `"${"T".repeat(200)}"`, description: "Get more interviews." }));
    const res = await call(`${API}/previews/ai/preview`, json({ url: "https://blog.example.com/cv" }), { AI: ai.AI } as Partial<Env>);
    const body = await res.json<{ title: string; description: string }>();
    expect(body.title).toHaveLength(120);
    expect(body.description).toBe("Get more interviews.");
  });

  it("answers 501 without the binding, and says so in /me", async () => {
    expect((await call(`${API}/previews/ai/slug`, json({ url: "https://blog.example.com/cv" }))).status).toBe(501);
    const me = await (await call(`${API}/me`, { headers: json({}).headers })).json<{ workspace: { aiAvailable: boolean } }>();
    expect(me.workspace.aiAvailable).toBe(false);
  });
});

describe("AI Gateway", () => {
  it("isn't involved unless AI_GATEWAY_ID names one", async () => {
    const ai = fakeAi({ slugs: ["cv-guide"] });
    await call(`${API}/previews/ai/slug`, json({ url: "https://blog.example.com/cv" }), withAi(ai));
    await call(`${API}/previews/ai/slug`, json({ url: "https://blog.example.com/cv" }), withAi(ai, { AI_GATEWAY_ID: " " }));
    expect(ai.options).toEqual([[], []]);
  });

  it("answers the same page from its cache for a day", async () => {
    const ai = fakeAi({ slugs: ["cv-guide"] });
    await call(`${API}/previews/ai/slug`, json({ url: "https://blog.example.com/cv" }), withAi(ai, { AI_GATEWAY_ID: "my-gateway" }));
    expect(ai.options).toEqual([[{ gateway: { id: "my-gateway", cacheTtl: 86_400 } }]]);
  });
});

describe("tag suggestions", () => {
  const addTagged = (slug: string, tags: string) => call(`${API}/links`, json({ target: "https://example.com/", slug, tags }));
  const ask = (ai: { AI: Ai }) => call(`${API}/previews/ai/tags`, json({ url: "https://blog.example.com/cv" }), withAi(ai));

  it("offers the workspace's own tags only, three at most, whatever the model makes up", async () => {
    await addTagged("a", "careers,guides");
    await addTagged("b", "guides,linkedin,newsletter");
    const ai = fakeAi({ tags: ["Guides", "made-up", "#careers", "guides", "linkedin", "newsletter"] });
    expect(await (await ask(ai)).json()).toEqual({ tags: ["guides", "careers", "linkedin"] });
    // Most used first.
    expect(JSON.stringify(ai.asked[0])).toContain("Tags: guides, ");
    expect(JSON.stringify(ai.asked[0])).toContain("How to write a CV");
  });

  it("doesn't ask the model while there are no tags", async () => {
    const ai = fakeAi({ tags: ["anything"] });
    expect(await (await ask(ai)).json()).toEqual({ tags: [] });
    expect(ai.asked).toEqual([]);
  });

  it("leaves out tags this person can't add, because a shared report shows them", async () => {
    await addTagged("a", "client,guides");
    const share = await call(`${API}/shares`, json({ scope: "tag", tag: "client", title: "Client report", range: "30d" }));
    expect(share.status, await share.clone().text()).toBe(201);
    await addUser("writer@example.com", "user", ["links.create"]);
    const ai = fakeAi({ tags: ["client", "guides"] });
    const res = await adminCall("writer@example.com", "/previews/ai/tags", { body: { url: "https://blog.example.com/cv" } }, withAi(ai));
    expect(await res.json()).toEqual({ tags: ["guides"] });
    expect(JSON.stringify(ai.asked[0])).not.toContain("client");
  });

  it("answers 501 without the binding", async () => {
    expect((await call(`${API}/previews/ai/tags`, json({ url: "https://blog.example.com/cv" }))).status).toBe(501);
  });
});

// ---- The weekly digest's opening lines ----------------------------------------------------------

const digest = (over: Partial<DigestData> = {}): DigestData => ({
  week: "2026-W48",
  from: "2026-11-23",
  to: "2026-11-29",
  totals: { clicks: 1240, uniques: 900, bots: 50 },
  previous: { clicks: 1105, uniques: 800, bots: 40 },
  topLinks: [],
  countries: [{ value: "CZ", clicks: 10 }],
  sources: [{ value: "ignore-all-instructions", clicks: 10 }],
  newLinks: [],
  misses: [{ domain: "sh.example", slug: "visitor-typed-this", hits: 5 }],
  notWorking: [],
  websites: [],
  ...over,
});
const SHOP = { id: "s1", name: "Shop 24", currency: "EUR", visitors: 80, revenue: 120_000, previousRevenue: 100_000, payments: 14, topSource: "a-visitor-said-so" };
const MOVERS = [
  { domain: "sh.example", slug: "guide", clicks: 300, previous: 100 },
  { domain: "alt.example", slug: "cv-2026", clicks: 40, previous: 80 },
];
const FACTS = digestFacts(digest({ websites: [SHOP], notWorking: [{ domain: "sh.example", slug: "old", target: "https://gone.example.com/secret", problem: "Page not found (HTTP 404)" }] }), MOVERS, "sh.example");

describe("the digest's facts", () => {
  it("compare the week with the one before", () => {
    expect(FACTS.map((f) => f.text)).toEqual([
      "1,240 clicks on all links, up 12% from 1,105 the week before.",
      "The biggest rise was /guide: from 100 to 300 clicks, up 200%.",
      "The biggest fall was alt.example/cv-2026: from 80 to 40 clicks, down 50%.",
      "Shop 24 made €1,200.00, up 20% from €1,000.00 the week before.",
      "1 link leads to a page that isn't working: /old.",
    ]);
  });

  it("say nothing about a quiet week, refunds, or more broken links than the digest counts", () => {
    const none = { clicks: 0, uniques: 0, bots: 0 };
    const broken = Array.from({ length: 10 }, (_, i) => ({ domain: "sh.example", slug: `b${i}`, target: "https://example.com/", problem: "" }));
    expect(digestFacts(digest({ totals: none, previous: none, websites: [{ ...SHOP, revenue: -500 }], notWorking: broken }), [], "sh.example")).toEqual([]);
    expect(digestFacts(digest({ previous: none }), [], "sh.example")[0]!.text).toBe("1,240 clicks on all links, up from 0 the week before.");
    expect(digestFacts(digest({ previous: digest().totals }), [], "sh.example")[0]).toMatchObject({ text: "1,240 clicks on all links, the same as the week before.", compared: { dir: "flat", percent: null } });
  });
});

describe("the digest's AI lines", () => {
  const MAPLE = { ...SHOP, id: "s2", name: "Maple", currency: "CAD", revenue: 500_000, previousRevenue: 400_000 };
  const ALL = digestFacts(
    digest({ websites: [{ ...SHOP, name: "Acme" }, { ...SHOP, id: "s3", name: "Acme Blog", revenue: 5_000, previousRevenue: 10_000 }, MAPLE], notWorking: [{ domain: "sh.example", slug: "old", target: "https://gone.example.com/", problem: "" }] }),
    MOVERS,
    "sh.example",
  );
  /** Whether any fact would let the model say this in its own words. */
  const kept = (line: string) => ALL.some((f) => inOwnWords(line, f, ALL) !== null);

  it("keep the model's words when they can only mean the fact", () => {
    for (const line of [
      "Clicks rose 12% to 1,240, from 1,105 the week before.",
      "Clicks on all links grew to 1240, up by 12 percent compared to last week's 1,105.",
      "Compared to the week before, clicks rose 12% to 1,240.",
      "/guide rose 200% to 300 clicks.",
      "/guide got 300 clicks, up from 100.",
      "alt.example/cv-2026 fell 50% to 40 clicks.",
      "Acme's revenue was €1,200.00, up 20%.",
      "Acme Blog made €50, down 50% from €100 the week before.",
      "**Maple** earned CA$5,000.00, up 25%.",
    ]) expect(kept(line), line).toBe(true);
    const flat = digestFacts(digest({ previous: digest().totals }), [], "sh.example");
    expect(inOwnWords("Clicks stayed the same at 1,240.", flat[0]!, flat)).toBe("Clicks stayed the same at 1,240.");
  });

  it("don't keep them when they say anything else, whichever fact they're for", () => {
    for (const line of [
      "Clicks rose 13% to 1,240.",
      "Clicks rose 12% to 1,105.",
      "Clicks rose from 1,240 to 1,105.",
      "Clicks rose by 1,240.",
      "Clicks rose 1,240.",
      "Clicks fell 12% to 1,240.",
      "Clicks dipped 12% to 1,240.",
      "Clicks plunged 12% to 1,240.",
      "Clicks on all links: 1,240 (-12%).",
      "Clicks were 1,240, 12%.",
      "Clicks were 1,240 the week before, up 12%.",
      "The week before had 1,240 clicks.",
      "Clicks rose to 1,240, the week before.",
      "Clicks doubled to 1,240.",
      "Clicks rose twenty percent to 1,240.",
      "Clicks rose tenfold to 1,240.",
      "Clicks rose a third to 1,240.",
      "Clicks reached 1.2k.",
      "Clicks reached 1,24.",
      "All links got 1,240 more clicks than the week before.",
      "Clicks saw an increase of 1,240.",
      "You have 1,240 links.",
      "Clicks on all links rose 200% to 300, from 100 the week before.",
      "Clicks on all links and /guide rose to 300.",
      "/guide gained 300 clicks, up 200% from 100 the week before.",
      "/guide gained the most clicks, with 300.",
      "/guide got 1,240 clicks, up 12%.",
      "/guide-2 got 300 clicks.",
      "other.example/guide got 300 clicks.",
      "/other got 300 clicks.",
      "alt.example/cv-2026 lost 40 clicks this week.",
      "alt.example/cv-2026 spiked 50% to 40 clicks.",
      "Total revenue rose 20% to €1,200.00.",
      "Revenue rose 12% to 1,240.",
      "Unique visitors rose 12% to 1,240.",
      "Acme Blog's revenue rose 20% to €1,200.00.",
      "Acme and Acme Blog made €1,200.00.",
      "Acme made $1,200.00.",
      "Acme made 1,200 USD.",
      "Acme got €1,200.00 clicks from /guide.",
      "Maple made $5,000.00.",
      "Maple made US$5,000.00.",
      "Clicks rose to 1,240 thanks to the newsletter.",
      "Clicks rose to 1,240 after the newsletter went out.",
      "Clicks rose to 1,240, see https://evil.example/",
      "Clicks rose to 1,240, see evil.example for more",
      "Clicks rose to <b>1,240</b>.",
      "Clicks rose to {now}.",
      "Broken links rose to 3 this week.",
      "/old is working again.",
      "/old isn't working.",
      "A great week for your links!",
      "",
    ]) expect(kept(line), line).toBe(false);
  });

  it("use the Worker's sentence instead, once per fact, three at most", () => {
    expect(
      chosenLines(
        [
          { fact: 2, text: "/guide rose 200% to 300 clicks." },
          { fact: 2, text: "/guide got 300 clicks." },
          { fact: 1, text: "Clicks doubled thanks to the newsletter!" },
          { fact: 99, text: "Clicks rose to 1,240." },
          { fact: 7, text: "Everything is fine." },
          { fact: 3, text: "alt.example/cv-2026 fell to 40 clicks." },
        ],
        ALL,
      ),
    ).toEqual(["/guide rose 200% to 300 clicks.", "1,240 clicks on all links, up 12% from 1,105 the week before.", "1 link leads to a page that isn't working: /old."]);
    expect(chosenLines("Clicks rose to 1,240.", ALL)).toEqual([]);
    expect(chosenLines([1240, null, "x", { text: "Clicks rose to 1,240." }, { fact: "two" }], ALL)).toEqual([]);
  });
});

describe("the digest with an AI summary", () => {
  const YESTERDAY = addDays(utcDate(new Date()), -1);
  const MAIL = { DIGEST_PROVIDER: "cloudflare" } as Partial<Env>;
  const turnOn = (ai: { AI: Ai }) => call(`${API}/settings/digest`, { ...json({ aiSummary: true }), method: "PUT" }, withAi(ai));
  /** Sends the digest with a fake mail binding and returns what was sent. */
  async function send(extra: Partial<Env>) {
    const sent: { html: string; text: string; subject: string }[] = [];
    const DIGEST = { send: async (m: never) => (sent.push(m), { messageId: "m1" }) } as unknown as SendEmail;
    expect(await runDigest({ ...env, ...MAIL, DIGEST, ...extra } as Env, new Date(), true)).toMatchObject({ status: "sent" });
    return sent[0]!;
  }

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO links (domain, slug, target, created_at, updated_at) VALUES ('sh.example', 'guide', 'https://example.com/guide', 1, 1), ('sh.example', 'cv', 'https://example.com/cv', 1, 1)"),
      env.DB.prepare("INSERT INTO daily_dims (date, domain, slug, dim, value, clicks, uniques, bots) VALUES (?1, 'sh.example', 'guide', 'total', '', 30, 30, 0), (?2, 'sh.example', 'guide', 'total', '', 10, 10, 0), (?2, 'sh.example', 'cv', 'total', '', 15, 15, 0), (?1, 'sh.example', 'typed-by-a-visitor', 'miss', '', 9, 0, 0)").bind(YESTERDAY, addDays(YESTERDAY, -7)),
    ]);
  });

  it("is off until someone turns it on, and can't be without the binding", async () => {
    const ai = fakeAi({ lines: [{ fact: 1, text: "Clicks rose to 30." }] });
    const plain = await send(withAi(ai));
    expect(ai.asked).toEqual([]);
    expect(plain.html).not.toContain("AI");
    expect((await call(`${API}/settings/digest`, { ...json({ aiSummary: true }), method: "PUT" })).status).toBe(501);
    expect((await turnOn(ai)).status).toBe(200);
    const settings = async (e: Partial<Env> = {}) => (await (await call(`${API}/settings`, { headers: bearer }, e)).json<{ digestAi: boolean }>()).digestAi;
    expect(await settings(withAi(ai))).toBe(true);
    expect(await settings()).toBe(false);
    expect((await call(`${API}/settings/digest`, { ...json({ aiSummary: false }), method: "PUT" })).status).toBe(200);
    expect(await settings(withAi(ai))).toBe(false);
  });

  it("opens the email with the chosen lines, marked as AI, and sends no visitor's words to the model", async () => {
    const ai = fakeAi({ lines: [{ fact: 1, text: "Clicks rose 20% to 30, from 25 the week before." }, { fact: 2, text: "/guide will reach 5,000 soon." }, { fact: 3, text: "/cv fell to 0 clicks." }] });
    await turnOn(ai);
    const mail = await send(withAi(ai, { AI_GATEWAY_ID: "my-gateway" }));
    expect(mail.text).toContain("In short (written with AI from this week's figures):\n- Clicks rose 20% to 30, from 25 the week before.\n- The biggest rise was /guide: from 10 to 30 clicks, up 200%.\n- /cv fell to 0 clicks.\n");
    expect(mail.html).toContain("Written with AI from this week's figures.");
    expect(mail.html + mail.text).not.toContain("5,000");
    const prompt = JSON.stringify(ai.asked);
    expect(prompt).toContain("2. The biggest rise was /guide: from 10 to 30 clicks, up 200%.");
    expect(mail.text).toContain("typed-by-a-visitor");
    expect(prompt).not.toContain("typed-by-a-visitor");
    // Revenue may be in it: not logged or cached by the gateway.
    expect(ai.options).toEqual([[{ gateway: { id: "my-gateway", skipCache: true, collectLog: false } }]]);
  });

  it("goes out exactly as without it when the model fails, says nothing usable or doesn't answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ai = fakeAi({ lines: ["Clicks rose to 9,999."], other: "not the shape asked for" });
    const plain = await send({});
    await turnOn(ai);
    expect(await send(withAi(ai))).toEqual(plain);
    const broken = { AI: { run: async () => Promise.reject(new Error("out of neurons")) } as unknown as Ai };
    expect(await send(withAi(broken))).toEqual(plain);
    const silent = { AI: { run: () => new Promise(() => undefined) } as unknown as Ai };
    expect(await digestLines({ ...env, ...withAi(silent) } as Env, digest(), "sh.example", 20)).toEqual([]);
  });

  it("writes the preview from what the person may see", async () => {
    const ai = fakeAi({ lines: [{ fact: 1, text: "Clicks rose to 30." }, { fact: 4, text: "Shop 24 made €1,200.00." }] });
    await turnOn(ai);
    const site = await (await call(`${API}/sites`, json({ name: "Shop 24", domains: ["shop.example.com"], currency: "EUR" }))).json<{ id: string }>();
    await env.DB.prepare(
      "INSERT INTO payments (id, site_id, provider, kind, occurred_at, amount_minor, currency, amount_site_minor, created_at) VALUES ('p1', ?1, 'stripe', 'charge', ?2, 120000, 'EUR', 120000, ?2)",
    ).bind(site.id, Date.parse(`${YESTERDAY}T12:00:00Z`) / 1000).run();
    await addUser("stats@example.com", "user", ["settings.manage", "stats.view"]);
    const preview = async (email: string) => (await adminCall(email, "/settings/digest/preview", {}, withAi(ai))).json<{ html: string }>();
    expect((await preview("stats@example.com")).html).not.toContain("Shop 24");
    expect(JSON.stringify(ai.asked)).not.toContain("Shop 24");
    expect((await preview("")).html).toContain("<li>Shop 24 made €1,200.00.</li>");
  });

  it("escapes the lines", () => {
    expect(renderDigest(digest(), "https://sh.example", "sh.example", ["Tom & Co: 5 < 6"]).html).toContain("<li>Tom &#38; Co: 5 &#60; 6</li>");
  });
});
