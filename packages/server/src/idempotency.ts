/**
 * Deduplication for the control plane.
 *
 * Everything sparktop does over HTTP is either a read or a natural assignment:
 * the snapshot a second scrape returns is the one the first returned, `docker
 * stop` on an already-stopped container is the same end state as a stop on a
 * running one. The control routes are the exception. `docker restart` on a
 * serving node, and `compose up -d --force-recreate` under an image swap, are
 * not assignments: running them twice interrupts the machine twice, and the
 * second interruption is the one nobody asked for. A retried POST, a double
 * click on Confirm, a proxy that re-sends a request whose response was lost, a
 * dashboard reopened after a timeout: all of them arrive here as the same
 * request twice, and this is what makes the second one a replay of the first
 * answer rather than a second action.
 *
 * A key alone is not enough, and the three failure modes below are the reason
 * this is a small state machine rather than a `Map` of responses:
 *
 *  - **A concurrent duplicate is not a replay.** The first request is still
 *    running, so there is no answer to hand back. Answering 409 makes the
 *    second caller wait instead of acting, which is the whole point.
 *  - **A key reused for a different action is not a replay either.** Handing
 *    back the first action's result for a second, unrelated body would report a
 *    success the caller never asked for. The stored fingerprint turns that into
 *    a 409.
 *  - **The state has to end.** Entries are held for a window and the store is
 *    capped, so a control plane that is used for a year does not accumulate a
 *    record per action for a year. A forgotten key simply stops deduplicating,
 *    which is the safe direction: the operation runs once more rather than being
 *    wrongly suppressed.
 *
 * The store is in-process and does not survive a restart. That is a deliberate
 * limit rather than an oversight: a key is only useful for the few minutes a
 * retry lives, and a server that restarts has lost the SSH connection and the
 * in-flight action anyway.
 */

/** Entries held at once. Roughly the largest realistic burst of operator actions. */
export const IDEMPOTENCY_MAX_ENTRIES = 256;

/**
 * How long a completed action stays replayable.
 *
 * Must outlast the retry horizon, which for a control action is the operation
 * itself: `applyImageSwap` runs three steps of up to 30 minutes each, so a
 * client that gave up on the connection may well come back with the same key
 * two hours later. Anything shorter expires the answer while the first run is
 * still plausible, and the retry then re-interrupts the node.
 */
export const IDEMPOTENCY_RETENTION_MS = 3 * 60 * 60_000;

/** An operation is one of these, and only these. */
export type ClaimOutcome = "run" | "replay" | "in-progress" | "conflict";

export interface StoredResponse {
  status: number;
  /**
   * The response headers, flattened. A replay has to look like the original
   * to the client, and the API's own headers (content type, and the
   * no-sniff / no-frame / no-referrer set every JSON response carries) are part
   * of what it looks like.
   */
  headers: Record<string, string>;
  body: string;
}

interface Entry {
  /** What the first request was, so a reused key is refused rather than replayed. */
  fingerprint: string;
  state: "in-progress" | "done";
  response: StoredResponse | null;
  /** When the entry was last written, which is what the retention window runs on. */
  at: number;
}

export class IdempotencyStore {
  /** Insertion-ordered, so the oldest entry is the first one the Map yields. */
  private entries = new Map<string, Entry>();

  constructor(
    private readonly retentionMs: number = IDEMPOTENCY_RETENTION_MS,
    private readonly maxEntries: number = IDEMPOTENCY_MAX_ENTRIES,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * Take ownership of `key` for `fingerprint`, or say why it cannot be taken.
   *
   * The caller runs the operation only on `run`. Every other outcome is a
   * response to return instead, and `replay` carries the first run's own status
   * and body so a retry sees what the original caller saw.
   */
  claim(key: string, fingerprint: string): { outcome: ClaimOutcome; response?: StoredResponse } {
    const now = this.now();
    this.evict(now);
    const existing = this.entries.get(key);

    if (existing) {
      if (existing.fingerprint !== fingerprint) return { outcome: "conflict" };
      if (existing.state === "in-progress") return { outcome: "in-progress" };
      return { outcome: "replay", response: existing.response! };
    }

    this.entries.set(key, { fingerprint, state: "in-progress", response: null, at: now });
    // Re-run the sweep: the cap is enforced on what is held, not on what was
    // held when the caller arrived, so a burst cannot sit one over the limit
    // between two claims.
    this.evict(now);
    return { outcome: "run" };
  }

  /** Record the answer, so a later retry of the same key replays it. */
  complete(key: string, response: StoredResponse): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    existing.state = "done";
    existing.response = response;
    existing.at = this.now();
  }

  /**
   * Release a claim that never reached the node.
   *
   * A 4xx the operator can fix, or a validation failure raised before anything
   * was executed, must not be frozen for the retention window: the corrected
   * retry carries the same key and has to be able to run. Only a request that
   * reached the node and came back a failure keeps its claim, because that one
   * may have changed the machine.
   */
  release(key: string): void {
    this.entries.delete(key);
  }

  /** Entries currently held, for diagnostics and tests. */
  get size(): number {
    return this.entries.size;
  }

  private evict(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.at >= this.retentionMs) this.entries.delete(key);
      else break;
    }
    // Still over the cap after the window: the newest answers are the ones a
    // retry is likely to want, so the oldest give way.
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/** Header carrying the caller's key for one logical operation. */
export const IDEMPOTENCY_HEADER = "idempotency-key";

/**
 * A caller-supplied key, or null when there is none.
 *
 * Bounded and restricted to printable ASCII because the value is echoed into
 * logs and the response: an unbounded header from an untrusted client would
 * otherwise be a way to write arbitrary bytes into both.
 */
export function readIdempotencyKey(req: Request): string | null {
  const raw = req.headers.get(IDEMPOTENCY_HEADER);
  if (!raw) return null;
  const key = raw.trim();
  if (key.length === 0 || key.length > 128) return null;
  return /^[\x21-\x7e]+$/.test(key) ? key : null;
}

/**
 * What one request would do, as text to compare against a stored claim.
 *
 * Two requests with the same key are the same operation only if they would do
 * the same thing. The node is in here because the key is chosen per action by
 * the UI and a script that reused one across nodes would otherwise get the
 * first node's answer for the second.
 */
export function fingerprint(parts: readonly (string | number | boolean | null | undefined)[]): string {
  return JSON.stringify(parts.map((p) => p ?? null));
}
