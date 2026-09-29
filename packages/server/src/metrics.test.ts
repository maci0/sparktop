import { describe, expect, test } from "bun:test";
import { observeRequest, renderServerMetrics, serverMetrics, snapshotAgeSeconds } from "./metrics.ts";

/** Every non-comment line of an exposition, as `{name, labels, value}`. */
function samples(body: string): { name: string; labels: string; value: number }[] {
  return body
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{.*\})? (.+)$/.exec(line);
      if (!match?.[1]) throw new Error(`unparseable exposition line: ${line}`);
      return { name: match[1], labels: match[2] ?? "", value: Number(match[3]) };
    });
}

describe("server metrics", () => {
  test("a request is counted and timed under a bounded route label", () => {
    observeRequest("/api/nodes/:id/container", "POST", 200, 0.012);
    observeRequest("/api/nodes/:id/container", "POST", 500, 0.02);
    const body = renderServerMetrics();
    const counted = samples(body).filter(
      (s) => s.name === "sparktop_http_requests_total" && s.labels.includes('route="/api/nodes/:id/container"')
    );
    expect(counted).toEqual([
      {
        name: "sparktop_http_requests_total",
        labels: '{method="POST",route="/api/nodes/:id/container",status="2xx"}',
        value: 1,
      },
      {
        name: "sparktop_http_requests_total",
        labels: '{method="POST",route="/api/nodes/:id/container",status="5xx"}',
        value: 1,
      },
    ]);

    const hist = samples(body).filter(
      (s) => s.name === "sparktop_http_request_duration_seconds_count" && s.labels.includes('route="/api/nodes/:id/container"')
    );
    expect(hist[0]?.value).toBe(2);

    // Cumulative buckets are monotonic: a request can only be in one of them.
    const buckets = samples(body)
      .filter((s) => s.name === "sparktop_http_request_duration_seconds_bucket" && s.labels.includes('route="/api/nodes/:id/container"'))
      .map((s) => s.value);
    for (let i = 1; i < buckets.length; i++) {
      expect(buckets[i] ?? 0).toBeGreaterThanOrEqual(buckets[i - 1] ?? 0);
    }
  });

  test("every family is declared exactly once, and samples are parseable", () => {
    observeRequest("/api/snapshot", "GET", 200, 0.001);
    const body = renderServerMetrics();
    const declared = body.split("\n").filter((l) => l.startsWith("# TYPE")).map((l) => l.split(" ")[2]);
    expect(new Set(declared).size).toBe(declared.length);
    expect(declared).toContain("sparktop_http_request_duration_seconds");
    expect(body.endsWith("\n")).toBe(true);
    expect(() => samples(body)).not.toThrow();
  });

  test("snapshot age is absent before the first snapshot, not negative", () => {
    const beforeFirst = serverMetrics.lastSnapshotAt;
    const now = 1_000_000;
    serverMetrics.lastSnapshotAt = 0;
    expect(samples(renderServerMetrics(now)).some((s) => s.name === "sparktop_snapshot_age_seconds")).toBe(false);
    expect(snapshotAgeSeconds(now)).toBe(-1);

    serverMetrics.lastSnapshotAt = now - 5_000;
    const age = samples(renderServerMetrics(now)).find((s) => s.name === "sparktop_snapshot_age_seconds");
    expect(age?.value).toBe(5);
    serverMetrics.lastSnapshotAt = beforeFirst;
  });
});
