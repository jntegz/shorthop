// Secrets a Deploy to Cloudflare install has no way to generate. When the
// SESSION_SECRET or VISITOR_SALT Wrangler secret is missing, a random value is
// created once, kept in D1 and used instead; a Wrangler secret, once set,
// always wins. Installs made with `npm run setup` set both and never read D1
// for them.

import { toBase64Url } from "../shared/password";
import { withTimeout } from "./db";

const GENERATED = {
  SESSION_SECRET: "generated_session_secret",
  VISITOR_SALT: "generated_visitor_salt",
} as const;
type Name = keyof typeof GENERATED;
const NAMES = Object.keys(GENERATED) as Name[];

// Per isolate: the values never change once written. Not a promise for them:
// one started by a request that has ended may never settle for the others.
let loaded: Record<Name, string> | null = null;
/** Longest a click waits for them, in an isolate that has none yet. */
const BRIEF_WAIT_MS = 1_000;
/** After a read that failed, clicks go on without them for this long. */
const RETRY_MS = 5_000;
let failedAt = 0;

async function load(db: D1Database): Promise<Record<Name, string>> {
  const stored = db.prepare("SELECT key, value FROM settings WHERE key IN (?, ?)").bind(GENERATED.SESSION_SECRET, GENERATED.VISITOR_SALT);
  let { results: rows } = await stored.all<{ key: string; value: string }>();
  const missing = NAMES.filter((n) => !rows.some((r) => r.key === GENERATED[n]));
  if (missing.length) {
    // The first request of an install. Several may get here at once: the first value written is kept by all.
    const results = await db.batch<{ key: string; value: string }>([
      ...missing.map((n) =>
        db
          .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING")
          .bind(GENERATED[n], toBase64Url(crypto.getRandomValues(new Uint8Array(32)))),
      ),
      stored,
    ]);
    rows = results.at(-1)?.results ?? [];
  }
  const value = (n: Name) => rows.find((r) => r.key === GENERATED[n])?.value ?? "";
  return (loaded = { SESSION_SECRET: value("SESSION_SECRET"), VISITOR_SALT: value("VISITOR_SALT") });
}

/** Tests only: forget the values read in this isolate. */
export function resetGeneratedSecretsCache(): void {
  loaded = null;
  failedAt = 0;
}

// The envs withGeneratedSecrets filled in, and with what.
const filledFromD1 = new WeakMap<Env, Name[]>();

/** The secrets this env (as withGeneratedSecrets returned it) took from D1. */
export function secretsFromD1(env: Env): Name[] {
  return filledFromD1.get(env) ?? [];
}

/** The Wrangler secrets this env lacks, and so takes from D1. */
export function generatedSecretNames(env: Env): Name[] {
  return NAMES.filter((n) => !(env[n] ?? ""));
}

/**
 * The env with any missing SESSION_SECRET or VISITOR_SALT filled in from D1.
 * If D1 can't be read, the env is returned as it is: the admin then stays
 * closed (no session secret), and clicks are still recorded.
 *
 * With `brief` (a click, a public image: needsSecrets in src/worker/index.ts), it
 * waits a second at most, and the read goes on behind the answer for the next
 * one. Everything else (the admin, payment webhooks, website visits, cron runs)
 * can't do its work without them, and waits for D1's answer.
 */
export async function withGeneratedSecrets(env: Env, brief?: Pick<ExecutionContext, "waitUntil">): Promise<Env> {
  const missing = generatedSecretNames(env);
  if (!missing.length) return env;
  if (brief && !loaded && Date.now() - failedAt < RETRY_MS) return env;
  try {
    let values = loaded;
    if (!values) {
      const reading = load(env.DB);
      brief?.waitUntil(reading.catch(() => undefined));
      values = await (brief ? withTimeout(reading, BRIEF_WAIT_MS, "generated secrets read") : reading);
    }
    const filled: Env = { ...env, ...Object.fromEntries(missing.map((n) => [n, values[n]])) };
    filledFromD1.set(filled, missing);
    return filled;
  } catch (err) {
    failedAt = Date.now();
    console.error(JSON.stringify({ message: "generated secrets unavailable", error: String(err) }));
    return env;
  }
}
