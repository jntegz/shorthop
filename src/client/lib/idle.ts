// Stops the page refreshing itself once nobody has used it for a while:
// Analytics Engine queries and D1 rows are rationed (10,000 and 5 million a day
// on Free), and a tab left open would go on spending them.
//
// TanStack Query already skips every timed refresh of a page that isn't focused,
// so an idle page is reported as one. Its timers keep running, which is why
// refreshing goes on by itself once someone is back.

import { focusManager } from "@tanstack/react-query";

const IDLE_AFTER_MS = 10 * 60_000;

export function pauseWhenIdle(after = IDLE_AFTER_MS): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    if (document.visibilityState !== "visible") return;
    clearTimeout(timer);
    timer = setTimeout(() => focusManager.setFocused(false), after);
    // Back to what the browser says. After a pause this also refreshes what has gone stale.
    focusManager.setFocused(undefined);
  };
  for (const ev of ["pointerdown", "keydown", "focus"] as const) window.addEventListener(ev, touch, { passive: true });
  document.addEventListener("visibilitychange", touch);
  touch();
}
