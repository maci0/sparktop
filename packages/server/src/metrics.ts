/**
 * Prometheus metrics for the sparktop server itself.
 *
 * `/metrics` projects the *cluster* (see `packages/core/src/prometheus.ts`),
 * which says how the Sparks are doing. Nothing there says how sparktop is
 * doing: whether it is answering requests, how fast, how many failed, whether
 * the collector is still producing snapshots. A server whose collector wedges
 * keeps serving a stale dashboard and an unchanged `sparktop_nodes_online`, so
 * every fleet graph goes flat without a single counter moving. These are the
 * series that make that failure visible.
 *
 * Label cardinality is bounded by construction. The `route` label is a template
 * (`/api/nodes/:id`), never the request path, so `/api/nodes/<uuid>` is one
 * series rather than one per node that ever existed.
 */

const BUCKETS_SEC = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

const labelKey = (pairs: Record<string, string>): string =>
  Object.keys(pairs)
    .sort()
    .map((k) => {
      const v = pairs[k] ?? "";
      return `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
    })
    .join(",");

interface Histogram {
  counts: number[];
  sum: number;
  count: number;
}

interface Labelled {
  key: string;
}

/** A labelled monotonic count. */
interface Counter extends Labelled {
  count: number;
}

interface Duration {
  key: string;
  hist: Histogram;
}

/** A labelled running total, as Prometheus exports it. */
interface Counter {
  key: string;
  count: number;
}

const newHistogram = (): Histogram => ({ counts: BUCKETS_SEC.map(() => 0), sum: 0, count: 0 });

/**
 * Sources `countError` is called with. Seeded at zero so the family is present
 * on a healthy server: an alert written as `rate(sparktop_server_errors_total[5m])
 * > 0` matches nothing, rather than everything, when the series is missing.
 */
const ERROR_SOURCES = ["request_failed", "control_failed", "history_write", "unhandled_rejection", "uncaught"] as const;

export const serverMetrics = {
  startedAt: Date.now(),

  /** `{route,method,status}` -> count. Status is the class, not the code. */
  requests: new Map<string, Counter>(),
  /** `{route,method}` -> histogram of server-side handling time. */
  durations: new Map<string, Duration>(),
  inFlight: new Map<string, Counter>(),
  /** `{source}` -> count. Sources are a fixed set named below. */
  errors: new Map<string, Counter>(),
  socketClients: 0,
  socketConnections: 0,
  snapshots: 0,
  /** Wall time of the last snapshot, for the age gauge. */
  lastSnapshotAt: 0,
};

function bump<T extends Labelled>(map: Map<string, T>, id: string, make: () => T): T {
  let entry = map.get(id);
  if (!entry) {
    entry = make();
    map.set(id, entry);
  }
  return entry;
}

export function observeRequest(route: string, method: string, status: number, seconds: number): void {
  const statusClass = `${Math.floor(status / 100)}xx`;
  bump(serverMetrics.requests, `${route}|${method}|${statusClass}`, () => ({
    key: labelKey({ route, method, status: statusClass }),
    count: 0,
  })).count++;

  const id = `${route}|${method}`;
  const entry = bump(serverMetrics.durations, id, () => ({
    key: labelKey({ route, method }),
    hist: newHistogram(),
  }));
  entry.hist.sum += seconds;
  entry.hist.count++;
  for (const [i, edge] of BUCKETS_SEC.entries()) {
    if (seconds <= edge) entry.hist.counts[i] = (entry.hist.counts[i] ?? 0) + 1;
  }
}

export function enterRequest(route: string): void {
  bump(serverMetrics.inFlight, route, () => ({ key: labelKey({ route }), count: 0 })).count++;
}

export function leaveRequest(route: string): void {
  const entry = serverMetrics.inFlight.get(route);
  if (entry) entry.count--;
}

/** Count a fault worth alerting on. */
export function countError(source: string): void {
  bump(serverMetrics.errors, source, () => ({ key: labelKey({ source }), count: 0 })).count++;
}

for (const source of ERROR_SOURCES) countError(source);
for (const entry of serverMetrics.errors.values()) entry.count = 0;

/** Age of the newest snapshot in seconds, or -1 when none has been produced. */
export function snapshotAgeSeconds(now = Date.now()): number {
  return serverMetrics.lastSnapshotAt === 0 ? -1 : (now - serverMetrics.lastSnapshotAt) / 1000;
}

export function renderServerMetrics(now = Date.now()): string {
  const out: string[] = [];
  const family = (name: string, type: string, help: string): void => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  };

  family("sparktop_server_up", "gauge", "1 while the sparktop server is serving.");
  out.push("sparktop_server_up 1");
  family("sparktop_server_uptime_seconds", "gauge", "Seconds since the server started.");
  out.push(`sparktop_server_uptime_seconds ${((now - serverMetrics.startedAt) / 1000).toFixed(3)}`);

  family("sparktop_http_requests_total", "counter", "HTTP responses sent, by route template and status class.");
  for (const e of serverMetrics.requests.values()) out.push(`sparktop_http_requests_total{${e.key}} ${e.count}`);

  family("sparktop_http_request_duration_seconds", "histogram", "Server-side request handling time in seconds.");
  for (const e of serverMetrics.durations.values()) {
    const { key, hist } = e;
    for (const [i, edge] of BUCKETS_SEC.entries()) {
      out.push(`sparktop_http_request_duration_seconds_bucket{${key},le="${edge}"} ${hist.counts[i] ?? 0}`);
    }
    out.push(`sparktop_http_request_duration_seconds_bucket{${key},le="+Inf"} ${hist.count}`);
    out.push(`sparktop_http_request_duration_seconds_sum{${key}} ${hist.sum.toFixed(6)}`);
    out.push(`sparktop_http_request_duration_seconds_count{${key}} ${hist.count}`);
  }

  family("sparktop_http_requests_in_flight", "gauge", "Requests currently being handled.");
  for (const e of serverMetrics.inFlight.values()) out.push(`sparktop_http_requests_in_flight{${e.key}} ${e.count}`);

  family("sparktop_websocket_clients", "gauge", "Dashboard clients connected to the snapshot stream.");
  out.push(`sparktop_websocket_clients ${serverMetrics.socketClients}`);
  family("sparktop_websocket_connections_total", "counter", "WebSocket connections accepted since start.");
  out.push(`sparktop_websocket_connections_total ${serverMetrics.socketConnections}`);

  family("sparktop_snapshots_total", "counter", "Cluster snapshots collected since start.");
  out.push(`sparktop_snapshots_total ${serverMetrics.snapshots}`);
  family("sparktop_snapshot_age_seconds", "gauge", "Age of the newest snapshot. Absent before the first one. A rising value with flat fleet metrics means the collector is wedged.");
  if (serverMetrics.lastSnapshotAt !== 0) {
    out.push(`sparktop_snapshot_age_seconds ${snapshotAgeSeconds(now).toFixed(3)}`);
  }

  family("sparktop_server_errors_total", "counter", "Faults observed by the server, by source.");
  for (const e of serverMetrics.errors.values()) out.push(`sparktop_server_errors_total{${e.key}} ${e.count}`);

  return out.join("\n") + "\n";
}
