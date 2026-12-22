// Small lists the redirect path needs from D1 (which websites are tracked,
// which payment providers are connected), so a click never waits for them.

import { withTimeout } from "./db";
import type { Background } from "./webhooks";

/** How old a list may get before a click has it read again. */
const FRESH_MS = 60_000;
/** Longest a click waits, and only in an isolate that has no list yet. */
const WAIT_MS = 500;
/** After a read that failed or never came back, the next is this much later. */
const RETRY_MS = 5_000;

/**
 * One such list, kept per isolate. An old one is used as it is while a new one
 * is read in the background. Requests share the list, never a promise for it:
 * one started by a request that has ended may never settle.
 */
export class ClickCache<T> {
  private kept: { value: T; at: number } | null = null;
  private triedAt = 0;
  /** Counts resets, so a read from before one can't bring the old list back. */
  private round = 0;

  constructor(
    private readonly what: string,
    private readonly read: (db: D1Database) => Promise<T>,
    /** Used while there is nothing else. */
    private readonly nothing: T,
  ) {}

  /** The list. Never throws. */
  async get(db: D1Database, ctx: Background): Promise<T> {
    if (this.kept) {
      const now = Date.now();
      if (now - this.kept.at >= FRESH_MS && now - this.triedAt >= RETRY_MS) ctx.waitUntil(this.load(db));
      return this.kept.value;
    }
    const loading = this.load(db);
    // Also when the answer goes out without needing the list: the next click has it then.
    ctx.waitUntil(loading);
    try {
      await withTimeout(loading, WAIT_MS, `${this.what} read`);
    } catch (err) {
      console.error(JSON.stringify({ message: `${this.what} read failed`, error: String(err) }));
    }
    // D1 is slow or down: without the list for now, rather than every click waiting for it.
    this.kept ??= { value: this.nothing, at: Date.now() - FRESH_MS };
    return this.kept.value;
  }

  reset(): void {
    this.kept = null;
    this.triedAt = 0;
    this.round++;
  }

  private async load(db: D1Database): Promise<void> {
    const round = this.round;
    this.triedAt = Date.now();
    try {
      const value = await this.read(db);
      if (round === this.round) this.kept = { value, at: Date.now() };
    } catch (err) {
      console.error(JSON.stringify({ message: `${this.what} read failed`, error: String(err) }));
    }
  }
}
