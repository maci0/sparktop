import { describe, expect, test } from "bun:test";
import {
  IDEMPOTENCY_MAX_ENTRIES,
  IDEMPOTENCY_RETENTION_MS,
  IdempotencyStore,
  fingerprint,
  readIdempotencyKey,
} from "./idempotency.ts";

/** A store on a clock the test moves by hand, so retention needs no waiting. */
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function request(headers: Record<string, string>): Request {
  return new Request("http://sparktop.test/api/nodes/n1/container", { headers });
}

describe("IdempotencyStore", () => {
  test("a second claim on a live key is refused rather than acted on", () => {
    const s = new IdempotencyStore();
    const first = s.claim("k1", fingerprint(["n1", "restart"]));
    expect(first.outcome).toBe("run");

    // What the second click, or a re-sent request, sees while the first is
    // still pulling an image. There is no answer to replay yet, so it must not
    // be told to run.
    const second = s.claim("k1", fingerprint(["n1", "restart"]));
    expect(second.outcome).toBe("in-progress");
    expect(second.response).toBeUndefined();
  });

  test("a retry after completion replays the first response instead of running again", () => {
    const s = new IdempotencyStore();
    s.claim("k1", fingerprint(["n1", "restart"]));
    s.complete("k1", { status: 200, headers: {}, body: '{"ok":true}' });

    const retry = s.claim("k1", fingerprint(["n1", "restart"]));
    expect(retry.outcome).toBe("replay");
    expect(retry.response).toEqual({ status: 200, headers: {}, body: '{"ok":true}' });
  });

  test("a key reused for a different action is a conflict, not that action's replay", () => {
    const s = new IdempotencyStore();
    s.claim("k1", fingerprint(["n1", "restart"]));
    s.complete("k1", { status: 200, headers: {}, body: '{"ok":true}' });

    // Same key, different node and action. Replaying here would report a
    // success for work that never happened.
    expect(s.claim("k1", fingerprint(["n2", "stop"])).outcome).toBe("conflict");
  });

  test("a failure response is replayed too, since the node may already have changed", () => {
    const s = new IdempotencyStore();
    s.claim("k1", fingerprint(["n1", "swap", "vllm:1.2"]));
    s.complete("k1", { status: 500, headers: {}, body: '{"error":"compose exited 1"}' });

    const retry = s.claim("k1", fingerprint(["n1", "swap", "vllm:1.2"]));
    expect(retry.outcome).toBe("replay");
    expect(retry.response?.status).toBe(500);
  });

  test("a released claim lets a corrected retry with the same key run", () => {
    const s = new IdempotencyStore();
    s.claim("k1", fingerprint(["n1", "bad container name"]));
    s.release("k1");

    expect(s.claim("k1", fingerprint(["n1", "bad container name"])).outcome).toBe("run");
  });

  test("releasing a key that was never claimed is a no-op", () => {
    const s = new IdempotencyStore();
    s.release("never-claimed");
    expect(s.size).toBe(0);
  });

  test("state is bounded by the retention window", () => {
    const c = clock();
    const s = new IdempotencyStore(IDEMPOTENCY_RETENTION_MS, IDEMPOTENCY_MAX_ENTRIES, c.now);
    s.claim("old", fingerprint(["n1", "restart"]));
    s.complete("old", { status: 200, headers: {}, body: "{}" });

    c.advance(IDEMPOTENCY_RETENTION_MS);
    // Past the window the answer is gone, so the retry runs. A forgotten key
    // costs one extra execution, which beats a wrongly suppressed one.
    expect(s.claim("old", fingerprint(["n1", "restart"])).outcome).toBe("run");
    expect(s.size).toBe(1);
  });

  test("a window is not shortened by traffic: the newest entries survive a sweep", () => {
    const c = clock();
    const s = new IdempotencyStore(1_000, IDEMPOTENCY_MAX_ENTRIES, c.now);
    for (const k of ["a", "b", "c"]) {
      s.claim(k, fingerprint([k]));
      s.complete(k, { status: 200, headers: {}, body: "{}" });
    }
    c.advance(500);
    s.claim("d", fingerprint(["d"]));
    expect(s.size).toBe(4);

    c.advance(900);
    // The sweep is insertion-ordered, so everything stale goes at once and a
    // single claim is enough to trigger it. "d" is inside the window and stays.
    s.claim("e", fingerprint(["e"]));
    expect(s.size).toBe(2);
    expect(s.claim("e", fingerprint(["e"])).outcome).toBe("in-progress");
  });

  test("state is bounded by the entry cap, oldest first", () => {
    const c = clock();
    const s = new IdempotencyStore(1_000_000, 2, c.now);
    s.claim("a", fingerprint(["a"]));
    s.claim("b", fingerprint(["b"]));
    s.claim("c", fingerprint(["c"]));

    expect(s.size).toBe(2);
    // The two most recent keys still deduplicate; the evicted one does not.
    expect(s.claim("c", fingerprint(["c"])).outcome).toBe("in-progress");
    expect(s.claim("a", fingerprint(["a"])).outcome).toBe("run");
  });

  test("the stored response is handed back whole, headers included", () => {
    const s = new IdempotencyStore();
    const original = { status: 200, headers: { "content-type": "application/json; charset=utf-8" }, body: '{"ok":true}' };
    s.claim("k1", "fp");
    s.complete("k1", original);
    expect(s.claim("k1", "fp").response).toEqual(original);
  });

  test("the default bounds are finite", () => {
    expect(Number.isInteger(IDEMPOTENCY_MAX_ENTRIES)).toBe(true);
    expect(IDEMPOTENCY_MAX_ENTRIES).toBeGreaterThan(0);
    expect(IDEMPOTENCY_RETENTION_MS).toBeGreaterThan(0);
  });
});

describe("readIdempotencyKey", () => {
  test("reads a well-formed key", () => {
    expect(readIdempotencyKey(request({ "idempotency-key": "abc-123" }))).toBe("abc-123");
  });

  test("trims surrounding whitespace a client library may add", () => {
    expect(readIdempotencyKey(request({ "idempotency-key": " abc-123 " }))).toBe("abc-123");
  });

  test("refuses an absent, empty or oversized key", () => {
    expect(readIdempotencyKey(request({}))).toBeNull();
    expect(readIdempotencyKey(request({ "idempotency-key": "" }))).toBeNull();
    expect(readIdempotencyKey(request({ "idempotency-key": "   " }))).toBeNull();
    expect(readIdempotencyKey(request({ "idempotency-key": "x".repeat(129) }))).toBeNull();
    expect(readIdempotencyKey(request({ "idempotency-key": "x".repeat(128) }))).toBe("x".repeat(128));
  });

  test("refuses a key carrying anything a log line could not hold safely", () => {
    // A newline cannot arrive at all: the HTTP parser rejects it before the
    // handler runs, so the check below covers what does.
    expect(readIdempotencyKey(request({ "idempotency-key": "a b" }))).toBeNull();
    expect(readIdempotencyKey(request({ "idempotency-key": "é" }))).toBeNull();
    expect(readIdempotencyKey(request({ "idempotency-key": "a\tb" }))).toBeNull();
  });
});

describe("fingerprint", () => {
  test("distinguishes the operations a key must not be shared between", () => {
    const a = fingerprint(["n1", "restart", "vllm", 8080, true]);
    expect(a).not.toBe(fingerprint(["n1", "stop", "vllm", 8080, true]));
    expect(a).not.toBe(fingerprint(["n2", "restart", "vllm", 8080, true]));
    expect(a).toBe(fingerprint(["n1", "restart", "vllm", 8080, true]));
  });

  test("a missing field and a null one are the same operation", () => {
    // Both are "the caller named no timeout", so a retry that drops an absent
    // field must not look like a different request.
    expect(fingerprint(["n1", undefined])).toBe(fingerprint(["n1", null]));
  });

  test("fields cannot be shifted across the boundary by a different split", () => {
    expect(fingerprint(["n1", "restart", "vllm"])).not.toBe(fingerprint(["n1", "restartvllm"]));
  });
});
