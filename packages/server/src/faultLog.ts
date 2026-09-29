/**
 * Rate-limited fault reporting.
 *
 * Anything on the snapshot path runs about once a second, so logging a failure
 * where it happens turns a stuck disk into ~86,000 identical lines a day —
 * unbounded in `docker logs`, and burying whatever else went wrong. The first
 * occurrence is worth a line; the ten-thousandth is worth a count.
 */

export interface FaultLog {
  /** Report a failure, printing it only if it is new or the quiet period has passed. */
  fail(message: string): void;
  /** Clear the failure state, printing a recovery line if anything was reported. */
  ok(): void;
}

export function createFaultLog(what: string, quietMs = 60_000): FaultLog {
  // Null rather than 0 for "not currently failing": zero is a legitimate
  // timestamp, and using it as the sentinel makes the first report fire twice
  // for anyone whose clock is at the epoch.
  let since: number | null = null;
  let lastShown = 0;
  let suppressed = 0;
  return {
    fail(message: string): void {
      /*
       * Monotonic readings throughout. These measure how long a failure has
       * lasted and how long since the last line was printed; a backward
       * wall-clock step would make both differences negative, so the log stays
       * silent for exactly as long as the clock took to catch up, which is the
       * worst moment to swallow a repeating failure.
       */
      const now = performance.now();
      if (since === null) {
        since = now;
        lastShown = now;
        suppressed = 0;
        console.error(`sparktop: ${what} failed: ${message}`);
        return;
      }
      suppressed++;
      if (now - lastShown >= quietMs) {
        const mins = Math.round((now - since) / 60_000);
        console.error(
          `sparktop: ${what} still failing after ${mins}m (${suppressed} further occurrences): ${message}`
        );
        lastShown = now;
        suppressed = 0;
      }
    },
    ok(): void {
      if (since === null) return;
      const mins = Math.round((performance.now() - since) / 60_000);
      console.error(`sparktop: ${what} recovered after ${mins}m`);
      since = null;
      suppressed = 0;
    },
  };
}
