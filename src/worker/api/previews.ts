import { Hono } from "hono";
import { PREVIEW_IMAGE_MAX_BYTES } from "../../shared/preview";
import { fetchPreviewSchema } from "../../shared/schemas";
import { readCapped } from "../body";
import { selfHosts } from "../domains";
import { validate, type AppEnv } from "../hono";
import { fetchDestinationPreview, savePreviewImage, uploadsUsedUp } from "../preview";
import { aiAvailable, suggestSlugs, suggestTags, writePreview } from "../ai";
import { reportTagProblems, tagCounts } from "./links";

export const previewsApi = new Hono<AppEnv>()
  /** Uploads a preview image: the raw bytes as the body. The link refers to it once saved. */
  .post("/images", async (c) => {
    // Each upload is a KV write, and those are what links are saved with: per person a minute, and for everyone a day.
    if (!(await withinLimit(c.env, `upload:${c.get("identity")}`))) return c.json({ error: TOO_MANY_UPLOADS }, 429);
    const full = await uploadsUsedUp(c.env);
    if (full) return c.json({ error: full }, 429);
    const body = await readCapped(c.req.raw, PREVIEW_IMAGE_MAX_BYTES);
    if (!body) return c.json({ error: "The image must be 5 MB or smaller." }, 413);
    const result = await savePreviewImage(c.env, body.buffer as ArrayBuffer);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const { key, width, height, type, bytes } = result;
    return c.json({ image: { kind: "upload" as const, key, width, height }, type, bytes }, 201);
  })

  /** Workers AI: three slug ideas for a destination. */
  .post("/ai/slug", validate("json", fetchPreviewSchema), async (c) => {
    const page = await aiPage(c.env, c.get("identity"), c.req.valid("json").url, selfHosts(c.env, c.req.raw));
    if ("error" in page) return c.json({ error: page.error }, page.status);
    try {
      return c.json({ slugs: await suggestSlugs(c.env, page) });
    } catch (err) {
      return c.json({ error: aiFailed(err) }, 502);
    }
  })

  /** Workers AI: up to three of the workspace's own tags that fit a destination, without those this person may not add. */
  .post("/ai/tags", validate("json", fetchPreviewSchema), async (c) => {
    // Before the tags are read: a refused request costs no query.
    const notNow = await aiRefusal(c.env, c.get("identity"));
    if (notNow) return c.json({ error: notNow.error }, notNow.status);
    let tags = (await tagCounts(c.env.DB)).map((t) => t.tag);
    const refused = await reportTagProblems(c, tags);
    tags = tags.filter((t) => !refused.has(t));
    // Nothing to choose from: no need to read the page or ask the model.
    if (!tags.length) return c.json({ tags });
    const page = await pageForAi(c.req.valid("json").url, selfHosts(c.env, c.req.raw));
    try {
      return c.json({ tags: await suggestTags(c.env, page, tags) });
    } catch (err) {
      return c.json({ error: aiFailed(err) }, 502);
    }
  })

  /** Workers AI: a preview title and description written from the destination's own. */
  .post("/ai/preview", validate("json", fetchPreviewSchema), async (c) => {
    const page = await aiPage(c.env, c.get("identity"), c.req.valid("json").url, selfHosts(c.env, c.req.raw));
    if ("error" in page) return c.json({ error: page.error }, page.status);
    try {
      return c.json(await writePreview(c.env, page));
    } catch (err) {
      return c.json({ error: aiFailed(err) }, 502);
    }
  })

  /** Reads a page's own title, description and image, to start a preview from. Per person, on the public limiter's budget. */
  .post("/fetch", validate("json", fetchPreviewSchema), async (c) => {
    if (!(await withinLimit(c.env, `preview:${c.get("identity")}`))) return c.json({ error: "Too many previews in a minute. Try again shortly." }, 429);
    const result = await fetchDestinationPreview(c.req.valid("json").url, fetch, selfHosts(c.env, c.req.raw));
    if ("error" in result) return c.json({ error: result.error }, 422);
    return c.json(result);
  });

export const TOO_MANY_UPLOADS = "Too many uploads in a minute. Try again shortly.";

/** One request against PUBLIC_LIMITER (120 a minute), or another limiter, under `key`. A limiter error lets it through. */
export async function withinLimit(env: Env, key: string, limiter: RateLimit = env.PUBLIC_LIMITER): Promise<boolean> {
  try {
    return (await limiter.limit({ key })).success;
  } catch (err) {
    console.error(JSON.stringify({ message: "rate limiter failed", error: String(err) }));
    return true;
  }
}

type AiRefusal = { error: string; status: 501 | 429 };
type AiPage = { url: string; title: string; description: string };

/** Why AI can't answer for this person now, or null: 501 without the AI binding, 429 when asked too often. */
async function aiRefusal(env: Env, identity: string): Promise<AiRefusal | null> {
  if (!aiAvailable(env)) return { error: "Workers AI isn't set up: add the AI binding (docs/CLOUDFLARE-FREE-TIER.md).", status: 501 };
  // Per person, on the public limiter's budget: the free allowance is shared by everyone.
  if (!(await withinLimit(env, `ai:${identity}`))) return { error: "Too many suggestions in a minute. Try again shortly.", status: 429 };
  return null;
}

/** The destination's title and description, empty when it can't be read. */
async function pageForAi(url: string, ownHosts: readonly string[]): Promise<AiPage> {
  const page = await fetchDestinationPreview(url, fetch, ownHosts);
  return "error" in page ? { url, title: "", description: "" } : { url: page.url, title: page.title, description: page.description };
}

/** Checks AI can answer for this person, then reads the destination. */
async function aiPage(env: Env, identity: string, url: string, ownHosts: readonly string[]): Promise<AiPage | AiRefusal> {
  return (await aiRefusal(env, identity)) ?? pageForAi(url, ownHosts);
}

function aiFailed(err: unknown): string {
  console.error(JSON.stringify({ message: "workers ai failed", error: String(err) }));
  return "Workers AI didn't answer. Try again in a moment.";
}
