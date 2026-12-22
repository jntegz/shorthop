// How fresh live statistics are, and how often they refresh: "Updated 20
// seconds ago · New clicks take a minute or two to appear (?) · Refresh".

import { focusManager } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { utcDate } from "../../../shared/dates";
import type { Period } from "../../../shared/types";
import { ago } from "../../lib/format";
import { STATS_HELP } from "../../lib/help";
import { cn } from "../../lib/utils";
import { HelpTip } from "./HelpTip";

const LIVE_INTERVAL_MS = 60_000;
/** Polling stops after this long without anyone using the page: Analytics Engine queries and D1 rows are rationed (10,000 and 5 million a day on Free). */
const IDLE_AFTER_MS = 10 * 60_000;

let lastActive = Date.now();
const touch = () => {
  if (document.visibilityState !== "visible") return;
  const idle = Date.now() - lastActive >= IDLE_AFTER_MS;
  lastActive = Date.now();
  // Back after a pause: refresh what's on the page, which also starts the polling again.
  if (idle) focusManager.onFocus();
};
for (const ev of ["pointerdown", "keydown", "focus"] as const) window.addEventListener(ev, touch, { passive: true });
document.addEventListener("visibilitychange", touch);

/** Whether the period reaches today, so new clicks can still appear in it. */
export function includesToday(p: Period): boolean {
  return p.range !== "custom" || !p.to || p.to >= utcDate();
}

/** For useQuery's refetchInterval: every `ms` while the page is in use (hidden tabs never poll). */
export function whileActive(ms: number): () => number | false {
  return () => (Date.now() - lastActive < IDLE_AFTER_MS ? ms : false);
}

/** For useQuery's refetchInterval: every minute while the period includes today and the page is in use. */
export function liveInterval(p: Period): (() => number | false) | false {
  return includesToday(p) ? whileActive(LIVE_INTERVAL_MS) : false;
}

/**
 * "Updated 20 seconds ago · New clicks take a minute or two to appear · Refresh".
 * `note` replaces the middle part (null hides it). Renders nothing before the first answer.
 */
export function StatsFreshness({ updatedAt, fetching, onRefresh, className, note }: { updatedAt: number; fetching: boolean; onRefresh: () => void; className?: string; note?: ReactNode }) {
  // Re-render now and then so "20 seconds ago" stays true.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);
  if (!updatedAt) return null;
  return (
    <span className={cn("hits-fresh", className)}>
      <span aria-live="polite">{fetching ? "Updating…" : `Updated ${ago(Math.floor(updatedAt / 1000))}`}</span>
      {note === null ? null : (
        <>
          <span aria-hidden className="hits-fresh-sep">·</span>
          {note ?? (
            <span className="hits-fresh-note">
              New clicks take a minute or two to appear
              <HelpTip help={STATS_HELP.live} />
            </span>
          )}
        </>
      )}
      <span aria-hidden className="hits-fresh-sep">·</span>
      <button type="button" className="ui-text-button hits-fresh-btn" onClick={onRefresh} disabled={fetching}>
        Refresh
      </button>
    </span>
  );
}
