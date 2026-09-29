/**
 * The clock every time-dependent decision in the collector reads.
 *
 * Poll cadence, reconnect backoff, debounce, probe timeouts and probe duration
 * are all intervals measured against something. Reading the ambient clock makes
 * those intervals unreproducible: a run cannot be replayed, a late poll cannot
 * be told apart from a slow one, and a clock step (NTP correction, a container
 * being suspended) silently changes what the collector does rather than only
 * what it reports.
 *
 * `now()` is monotonic and is what paces an interval. `wallNow()` is the
 * calendar and is what stamps a sample. Keeping them apart is deliberate:
 * elapsed time never comes off the calendar, and a timestamp never paces a wait.
 */

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface Clock {
  /** Monotonic milliseconds. Only differences between readings are meaningful. */
  now(): number;
  /** Wall-clock milliseconds since the epoch, for stamping records. */
  wallNow(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

/**
 * A clock the caller advances by hand.
 *
 * Nothing fires until `advance` is called, and nothing observes the passage of
 * time it was not told about. A simulation drives it step by step, so the same
 * sequence of advances produces the same sequence of polls, retries and
 * timeouts every run.
 */
export class ManualClock implements Clock {
  private ms = 0;
  private seq = 0;
  private running = false;
  private pending = Number.NEGATIVE_INFINITY;
  private timers = new Map<number, { at: number; seq: number; fn: () => void }>();

  now(): number {
    return this.ms;
  }

  wallNow(): number {
    return this.ms;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = ++this.seq;
    this.timers.set(id, { at: this.ms + Math.max(0, ms), seq: id, fn });
    return id as unknown as TimerHandle;
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers.delete(handle as unknown as number);
  }

  /** Timers still scheduled, for a harness that reports on what is outstanding. */
  get scheduled(): number {
    return this.timers.size;
  }

  /** Instant the next timer is due, or null when nothing is scheduled. */
  nextDue(): number | null {
    let soonest: number | null = null;
    for (const t of this.timers.values()) if (soonest === null || t.at < soonest) soonest = t.at;
    return soonest;
  }

  /**
   * Move time forward and fire everything due, oldest deadline first, ties
   * broken by scheduling order, so a run replays in the same sequence.
   *
   * Re-entrant calls — work a fired callback starts, such as a probe that
   * takes time to answer — extend the horizon of the call already in progress
   * rather than starting a second one. Time only ever moves forward, which is
   * what lets a caller trust that a difference between two readings is a
   * duration.
   */
  async advance(ms: number): Promise<void> {
    const target = this.ms + ms;
    if (this.running) {
      this.pending = Math.max(this.pending, target);
      await drainMicrotasks();
      return;
    }
    this.running = true;
    try {
      for (;;) {
        const limit = Math.max(target, this.pending);
        this.pending = Number.NEGATIVE_INFINITY;
        let due: { id: number; at: number; seq: number } | null = null;
        for (const [id, t] of this.timers) {
          if (t.at > limit) continue;
          if (!due || t.at < due.at || (t.at === due.at && t.seq < due.seq)) {
            due = { id, at: t.at, seq: t.seq };
          }
        }
        if (!due) {
          this.ms = Math.max(this.ms, limit);
          break;
        }
        this.ms = Math.max(this.ms, due.at);
        const timer = this.timers.get(due.id)!;
        this.timers.delete(due.id);
        timer.fn();
        await drainMicrotasks();
      }
    } finally {
      this.running = false;
    }
  }
}

/**
 * Let work the collector already started settle before the next simulated
 * instant. The wait is a real event-loop turn because a poll may still be
 * waiting on a real promise (reading a key file, opening a socket); simulated
 * time is not advanced by it.
 */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setTimeout(r, 0));
}
