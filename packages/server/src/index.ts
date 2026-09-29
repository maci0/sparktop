/**
 * sparktop server: collects from every configured node and serves the web UI.
 *
 * Runs on Bun's native HTTP/WebSocket server. Snapshots are pushed to clients
 * as they are produced rather than polled, so the UI's update rate is the
 * collector's rate with no extra latency.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createStaticHandler } from "./static.ts";
import { EXIT_USAGE, USAGE, UsageError, parseOptions, type ServerOptions } from "./options.ts";
import {
  PROMETHEUS_CONTENT_TYPE,
  renderPrometheus,
  ClusterMonitor,
  HistoryDb,
  HistoryStore,
  createUpdateState,
  buildNodeConfig,
  configPath,
  envInt,
  loadConfig,
  MIN_FAST_INTERVAL_MS,
  MIN_SLOW_INTERVAL_MS,
  nodesFromEnv,
  nodeIdentity,
  safeEqual,
  upsertNodeConfig,
  applyImageSwap,
  containerAction,
  controlEnabled,
  listImages,
  planImageSwap,
  pullImage,
  saveConfig,
  testNodeConnection,
  toPublicNode,
  validateConfig,
  type AppConfig,
  type ClusterSnapshot,
  type NodeInput,
  type ServerMessage,
} from "@sparktop/core";
import { errorFields, log, type LogFields } from "./logger.ts";
import { IdempotencyStore, fingerprint, readIdempotencyKey } from "./idempotency.ts";
import {
  countError,
  enterRequest,
  leaveRequest,
  observeRequest,
  renderServerMetrics,
  serverMetrics,
  snapshotAgeSeconds,
} from "./metrics.ts";

/*
 * Read from the manifest rather than repeated as a literal, so a release bump
 * cannot leave the running server reporting the previous version.
 */
const VERSION: string = await (async () => {
  try {
    const pkg = await Bun.file(join(import.meta.dir, "..", "..", "..", "package.json")).json();
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
})();

const raw = process.argv.slice(2);
let opts: ServerOptions;
try {
  opts = parseOptions(raw);
} catch (e) {
  if (!(e instanceof UsageError)) throw e;
  // Usage goes to stderr, since stdout is the startup report a supervisor may
  // be reading.
  console.error(`sparktop: ${e.message}\n\n${USAGE}`);
  process.exit(EXIT_USAGE);
}
if (opts.help) {
  console.log(`sparktop server: collects from a cluster and serves the web UI\n\n${USAGE}`);
  process.exit(0);
}
if (opts.version) {
  console.log(`sparktop ${VERSION}`);
  process.exit(0);
}

const PORT = opts.port;
const HOST = opts.host;
/** When set, all API and WebSocket access requires this bearer token. */
const API_TOKEN = process.env.SPARKTOP_TOKEN ?? "";
/** Static assets, produced by `bun run build:web`. */
const WEB_ROOT = resolve(opts.webRoot ?? join(import.meta.dir, "..", "..", "web", "dist"));
const serveStatic = createStaticHandler(WEB_ROOT);

/**
 * Last rendered *cluster* scrape body, keyed by the snapshot it came from.
 *
 * Only the projection is cached. The server's own series change between
 * snapshots, so they are appended per scrape rather than baked into the cache.
 */
let metricsCache: { ts: number; body: string } = { ts: -1, body: "" };

const cfgPath = opts.config ?? configPath();

/**
 * A config that cannot be read is an operator error, not a crash: the message
 * names the file and the reason, and exits before the server claims a port.
 */
async function loadConfigOrExit(path: string): Promise<AppConfig> {
  try {
    return await loadConfig(path);
  } catch (e) {
    console.error(`sparktop: ${(e as Error).message}`);
    process.exit(1);
  }
}

const config: AppConfig = await loadConfigOrExit(cfgPath);

/*
 * Env-declared nodes are additive and win on host collision, so a container can
 * be pointed at a cluster with SPARKTOP_NODES without a config file, while a
 * mounted config still works.
 */
const envNodes = nodesFromEnv();
if (envNodes.length) {
  const envHosts = new Set(envNodes.map((n) => `${n.username}@${n.host}:${n.port}`));
  config.nodes = config.nodes.filter((n) => !envHosts.has(`${n.username}@${n.host}:${n.port}`)).concat(envNodes);
}

const envFastMs = envInt("SPARKTOP_FAST_MS", { min: MIN_FAST_INTERVAL_MS });
const envSlowMs = envInt("SPARKTOP_SLOW_MS", { min: MIN_SLOW_INTERVAL_MS });
if (envFastMs !== undefined) config.fastIntervalMs = envFastMs;
if (envSlowMs !== undefined) config.slowIntervalMs = envSlowMs;
// Catches the combination rather than either value: a fast tier at or above the
// slow one runs the cheap checks as often as the expensive ones.
validateConfig(config, "config:");

const history = new HistoryStore(config.historySize);
const monitor = new ClusterMonitor(config);

/*
 * Durable history, alongside the in-memory ring.
 *
 * The ring backs the live charts and holds minutes; this holds weeks of run
 * sessions and downsampled throughput. Disabled with SPARKTOP_DATA=off for
 * deployments that would rather keep the container stateless.
 */
const retentionDays = envInt("SPARKTOP_RETENTION_DAYS", { min: 1, max: 3650 });
const sampleIntervalMs = envInt("SPARKTOP_SAMPLE_MS", { min: 1_000, max: 3_600_000 });
/* `off` is a sentinel, anything else is the database path. */
const dataSetting = (process.env.SPARKTOP_DATA ?? "").trim();
const durable =
  dataSetting.toLowerCase() === "off"
    ? null
    : new HistoryDb(dataSetting || undefined, {
        ...(retentionDays !== undefined ? { retentionDays } : {}),
        ...(sampleIntervalMs !== undefined ? { sampleIntervalMs } : {}),
      });

let latest: ClusterSnapshot | null = null;

/**
 * Report a repeating fault once, then rarely, then once more when it clears.
 *
 * Anything on the snapshot path runs once per broadcast, about every five
 * seconds at the default fast interval, so logging a failure where it happens
 * turns a stuck disk into ~17,000 identical lines a day — unbounded in
 * `docker logs`, and burying whatever else went wrong. The first occurrence is
 * worth a line; the ten-thousandth is worth a count.
 */
function makeFaultLog(what: string, source: string, quietMs = 60_000) {
  // Null rather than 0 for "not currently failing": zero is a legitimate
  // timestamp, and using it as the sentinel makes the first report fire twice
  // for anyone whose clock is at the epoch.
  let since: number | null = null;
  let lastShown = 0;
  let suppressed = 0;
  return {
    fail(message: string, detail: LogFields = {}): void {
      /*
       * Monotonic readings throughout. These measure how long a failure has
       * lasted and how long since the last line was printed; a backward
       * wall-clock step would make both differences negative, so the log stays
       * silent for exactly as long as the clock took to catch up, which is the
       * worst moment to swallow a repeating failure.
       */
      const now = performance.now();
      countError(source);
      if (since === null) {
        since = now;
        lastShown = now;
        suppressed = 0;
        log.error(`${what} failed`, { fault: what, ...detail, err: message });
        return;
      }
      suppressed++;
      if (now - lastShown >= quietMs) {
        const mins = Math.round((now - since) / 60_000);
        log.error(`${what} still failing`, {
          fault: what,
          ...detail,
          failingForMin: mins,
          suppressedSinceLast: suppressed,
          err: message,
        });
        lastShown = now;
        suppressed = 0;
      }
    },
    ok(): void {
      if (since === null) return;
      const mins = Math.round((performance.now() - since) / 60_000);
      log.warn(`${what} recovered`, { fault: what, failingForMin: mins });
      since = null;
      suppressed = 0;
    },
  };
}

const historyFault = makeFaultLog("history write", "history_write");

/**
 * Log node state transitions, once each.
 *
 * A node that goes unreachable is visible in the dashboard and in
 * `sparktop_node_up`, but a `docker logs` tail of a server whose whole job is
 * watching other machines said nothing at all about it. A per-snapshot log
 * would be ~17,000 lines a day per dead node, so this reports the edge, not
 * the state: the transition and how long it lasted when it ends.
 */
const nodeState = new Map<string, { status: string; since: number }>();

function logNodeTransitions(snap: ClusterSnapshot): void {
  const now = snap.ts;
  const seen = new Set<string>();
  for (const n of snap.nodes) {
    seen.add(n.id);
    const prev = nodeState.get(n.id);
    if (prev?.status === n.status) continue;
    if (prev) {
      const downMs = now - prev.since;
      // Coming back up is the good news; losing the node is the bad news.
      if (n.status === "online") {
        log.info("node online", { node: n.id, label: n.label, outOf: prev.status, downMs, probeMs: n.probeMs });
      } else {
        log.warn("node not online", { node: n.id, label: n.label, from: prev.status, to: n.status, upMs: downMs, err: n.error });
      }
    } else if (n.status === "online") {
      log.info("node discovered", { node: n.id, label: n.label, status: n.status, host: n.host });
    } else {
      // A node that never answered is a failed connection, not a discovery.
      log.warn("node unreachable", { node: n.id, label: n.label, status: n.status, host: n.host, err: n.error });
    }
    nodeState.set(n.id, { status: n.status, since: now });
  }
  for (const [id, prev] of nodeState) {
    if (seen.has(id)) continue;
    nodeState.delete(id);
    probeFaults.delete(id);
    log.warn("node removed from cluster", { node: id, lastStatus: prev.status });
  }
}

const updateState = createUpdateState({
  latest: () => latest,
  collector: (nodeId) => monitor.collector(nodeId),
});

monitor.on("snapshot", (snap) => {
  latest = snap;
  serverMetrics.snapshots++;
  serverMetrics.lastSnapshotAt = snap.ts;
  logNodeTransitions(snap);
  history.record(snap);
  try {
    durable?.record(snap);
    historyFault.ok();
  } catch (e) {
    // A failing disk must not take the live dashboard down with it.
    historyFault.fail((e as Error).message);
  }
  broadcast({ type: "snapshot", data: snap });
});

/*
 * A slow poll that fails is invisible from outside: the node stays online, the
 * dashboard keeps rendering the previous inventory, and the fast tier carries
 * on. Rate limited per node for the same reason as any other per-interval
 * fault, and reported once more when it clears so a node that has been quietly
 * failing is distinguishable from one that never failed at all.
 */
const probeFaults = new Map<string, ReturnType<typeof makeFaultLog>>();

function probeFault(nodeId: string, error: string | null): void {
  let f = probeFaults.get(nodeId);
  if (!f) {
    f = makeFaultLog(`slow probe on ${nodeId}`, "slow_probe");
    probeFaults.set(nodeId, f);
  }
  if (error === null) f.ok();
  else f.fail(error, { node: nodeId });
}

monitor.on("slowPoll", probeFault);

monitor.start();

// ---------------------------------------------------------------------------
// WebSocket fan-out
// ---------------------------------------------------------------------------

interface SocketData {
  id: number;
  /** The HTTP request that upgraded, so a socket can be traced back to a request. */
  requestId: string;
}

let nextSocketId = 1;
const sockets = new Set<Bun.ServerWebSocket<SocketData>>();

function broadcast(msg: ServerMessage): void {
  if (!sockets.size) return;
  const payload = JSON.stringify(msg);
  for (const ws of sockets) {
    // A slow or dead client must not stall the collector.
    try {
      ws.send(payload);
    } catch (e) {
      // A slow or dead client must not stall the collector. The close handler
      // is what normally removes it; this is the backstop for a socket that
      // fails on send without ever reporting a close.
      sockets.delete(ws);
      serverMetrics.socketClients = sockets.size;
      log.debug("websocket send failed, dropping client", { socketId: ws.data.id, ...errorFields(e) });
    }
  }
}

/** The config the client needs: node list without secrets, plus intervals. */
function publicConfig() {
  return {
    nodes: monitor.config.nodes.map(toPublicNode),
    fastIntervalMs: monitor.config.fastIntervalMs,
    slowIntervalMs: monitor.config.slowIntervalMs,
  };
}

const configMessage = (): ServerMessage => ({ type: "config", data: publicConfig() });

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });

const err = (message: string, status = 400): Response => json({ error: message }, status);

/**
 * Read a JSON request body, or hand back the 400 that says it is not one.
 *
 * Every mutating route needs the same guard, and the shape it accepts differs
 * per route, so the body type is the caller's to name.
 */
async function readBody<T>(req: Request): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, value: (await req.json()) as T };
  } catch {
    return { ok: false, response: err("Invalid JSON body") };
  }
}

/**
 * Claims held for control actions, keyed by the caller's idempotency key.
 *
 * Bounded by both a count and a retention window, so a long-lived server does
 * not accumulate a record per action forever.
 */
const controlClaims = new IdempotencyStore();

/**
 * Run a control action at most once per caller-supplied key.
 *
 * A restart, a pull or a compose recreate interrupts a machine that may be
 * serving, so the second arrival of the same request has to be answered from
 * what the first one did rather than acted on again. The routes that only
 * preview an action do not come through here: they change nothing, and
 * requiring a key to ask what would happen would be a barrier to asking.
 *
 * `fp` describes the operation itself, so a key carried over from another
 * action is refused rather than answered with the wrong result.
 */
async function oncePerKey(req: Request, fp: string, act: () => Promise<Response>): Promise<Response> {
  const key = readIdempotencyKey(req);
  if (!key) {
    return err(
      "This action needs an Idempotency-Key header. Generate one per action (a UUID is fine) and " +
        "reuse it for every retry of the same action, so a repeated request is not executed twice.",
      400
    );
  }
  const claim = controlClaims.claim(key, fp);
  if (claim.outcome === "replay") {
    const stored = claim.response!;
    return new Response(stored.body, { status: stored.status, headers: { ...stored.headers, "idempotency-replayed": "true" } });
  }
  if (claim.outcome === "in-progress") {
    return err("An identical action is already running. Wait for it to finish rather than starting a second one.", 409);
  }
  if (claim.outcome === "conflict") {
    return err("This Idempotency-Key was already used for a different action. Use a new key for a new action.", 409);
  }

  /*
   * If `act` throws, the claim is deliberately left held: the command may have
   * reached the node before the connection failed, and releasing it would let a
   * retry interrupt the machine a second time. The operator is not stuck, since
   * choosing to run it again means sending a new key.
   */
  const res = await act();
  const body = await res.text();
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    headers[name] = value;
  });

  /*
   * A 4xx here was decided before anything ran: an unparseable body, a
   * container name that failed validation, controls turned off, no such node.
   * The node is untouched, so the claim is released and the operator can
   * correct the request and send it again under the same key. A 5xx may mean
   * the command reached the node and failed part way, so that answer is kept
   * and replayed rather than re-run.
   */
  if (res.status >= 500) controlClaims.complete(key, { status: res.status, headers, body });
  else controlClaims.release(key);

  return new Response(body, { status: res.status, headers });
}

/**
 * One percent-decoded path segment, or null when the escape is malformed.
 *
 * `decodeURIComponent` throws a URIError on a truncated or non-hex escape,
 * and a bad request that arrives as an exception here is a 500 naming an
 * internal error rather than the 400 the caller wrote. Decoded exactly once:
 * the segment arrives still percent-encoded, so a second pass would turn
 * `%2520` into a space.
 */
function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Request instrumentation
// ---------------------------------------------------------------------------

/**
 * Route template for logs and metrics.
 *
 * Collapsed to a fixed set, because a raw path makes every node id and every
 * `?days=` value a new time series. Two servers polling `/api/snapshot` every
 * second must not produce a line each, so successful reads are counted and
 * timed but not logged.
 */
function routeOf(pathname: string): string {
  if (pathname === "/api/health" || pathname === "/api/ready") return pathname;
  if (pathname === "/ws" || pathname === "/metrics") return pathname;
  if (pathname === "/api/snapshot" || pathname === "/api/history" || pathname === "/api/config") return pathname;
  if (pathname === "/api/updates") return pathname;
  if (pathname === "/api/runs" || pathname === "/api/runs/samples") return pathname;
  if (pathname === "/api/control") return pathname;
  if (pathname === "/api/nodes") return pathname;
  if (pathname === "/api/nodes/test") return "/api/nodes/test";
  if (/^\/api\/nodes\/[^/]+\/(images|container|swap)$/.test(pathname)) {
    return `/api/nodes/:id/${pathname.split("/").pop()}`;
  }
  if (/^\/api\/nodes\/[^/]+$/.test(pathname)) return "/api/nodes/:id";
  if (pathname.startsWith("/api/")) return "api:other";
  return "static";
}

/** Requests slower than this are logged, since a slow endpoint and a failing one look alike from outside. */
const SLOW_REQUEST_MS = envInt("SPARKTOP_SLOW_REQUEST_MS", { fallback: 1_000, min: 1 });

function requestId(req: Request): string {
  const incoming = req.headers.get("x-request-id");
  if (incoming && /^[A-Za-z0-9._-]{1,64}$/.test(incoming)) return incoming;
  return crypto.randomUUID();
}

/**
 * Log the requests an operator actually needs to see.
 *
 * A success on a read path is counted and left in the metrics; a 5xx, a
 * rejected auth, a slow handler or a change to the fleet is a line. Control
 * actions are logged in full because they stop and start other people's
 * containers, and the log is the only record of who asked and what it returned.
 */
function logRequestOutcome(
  route: string,
  method: string,
  requestIdValue: string,
  status: number,
  ms: number,
  authed: boolean,
  failed?: unknown
): void {
  const base: LogFields = { route, method, requestId: requestIdValue, status, durationMs: Math.round(ms * 100) / 100 };
  if (failed !== undefined) {
    countError("request_failed");
    log.fail("request failed", failed, base);
    return;
  }
  /*
   * A change to the fleet gets its own line whatever it returned: the handler
   * already turned a failed container stop into a 500 with a reason, and
   * reporting that as a generic server fault would hide the one fact an
   * operator needs, which is which control was refused. Slowness rides along
   * rather than replacing it, so a slow control keeps its identity.
   */
  if (method !== "GET" && method !== "HEAD") {
    const slow = ms >= SLOW_REQUEST_MS ? { slowThresholdMs: SLOW_REQUEST_MS } : {};
    if (status >= 500) {
      countError("control_failed");
      log.error("control action failed", { ...base, authenticated: authed, ...slow });
    } else if (status >= 400) {
      log.warn("control action rejected", { ...base, authenticated: authed, outcome: "client error", ...slow });
    } else {
      log.info("control action", { ...base, authenticated: authed, outcome: "ok", ...slow });
    }
    return;
  }
  if (ms >= SLOW_REQUEST_MS) {
    log.warn("slow request", { ...base, slowThresholdMs: SLOW_REQUEST_MS });
    return;
  }
  /*
   * Readiness answering 503 is the endpoint working, not a fault: it is how a
   * wedged collector is reported. Counting it as a server error would make
   * `sparktop_server_errors_total` fire on exactly the deployment it exists to
   * describe, so it is a warning that names the reason instead. It is rate
   * limited because the caller is a prober: an orchestrator asking every ten
   * seconds would otherwise turn one wedged collector into 8,600 lines a day,
   * and the repetition carries no information the first line did not.
   */
  if (route === "/api/ready" && status === 503) {
    if (Date.now() - lastNotReadyShown >= NOT_READY_QUIET_MS) {
      lastNotReadyShown = Date.now();
      notReadySuppressed = 0;
      log.warn("not ready", { ...base, suppressedSinceLast: 0 });
    } else {
      notReadySuppressed++;
    }
    return;
  }
  if (route === "/api/ready" && notReadySuppressed > 0) {
    log.info("ready", { recoveredAfterProbes: notReadySuppressed });
    notReadySuppressed = 0;
  }
  if (status >= 500) {
    countError("request_failed");
    log.error("request failed", { ...base, reason: "server error without an exception" });
    return;
  }
  if (status === 401) {
    log.warn("request unauthorized", base);
    return;
  }
  if (status >= 400 && route !== "static") {
    log.info("request rejected", { ...base, outcome: "client error" });
    return;
  }
  log.debug("request", base);
}

/** Matches `makeFaultLog`: report once, then rarely. */
const NOT_READY_QUIET_MS = 60_000;
let lastNotReadyShown = 0;
let notReadySuppressed = 0;

/**
 * Read a query parameter as an integer inside a range.
 *
 * Anything unparseable, non-finite or out of range falls back to the default,
 * so a bad parameter narrows to the intended behaviour rather than widening the
 * query behind it.
 */
function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function authorized(req: Request): boolean {
  if (!API_TOKEN) return true;
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const url = new URL(req.url);
  const token = bearer || (url.searchParams.get("token") ?? "");
  return token.length > 0 && safeEqual(token, API_TOKEN);
}

async function persist(): Promise<void> {
  // Env-provided nodes are ephemeral by design and are not written back.
  const persistable = { ...monitor.config, nodes: monitor.config.nodes.filter((n) => !n.id.startsWith("env-")) };
  await saveConfig(persistable, cfgPath);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/**
 * Socket lifecycle.
 *
 * Connections are counted and the transitions are logged, but nothing is
 * logged per frame: a dashboard client asks for history on connect and then
 * listens, and a per-frame line would be pure noise at one line per second per
 * client. An unparseable frame is the one exception, at debug, because it
 * means a client and the server disagree about the protocol.
 */
const wsHandlers = {
  open(ws: Bun.ServerWebSocket<SocketData>) {
    sockets.add(ws);
    serverMetrics.socketClients = sockets.size;
    serverMetrics.socketConnections++;
    // Prime the client so it renders immediately instead of on next tick.
    const snap = latest ?? monitor.snapshot;
    ws.send(JSON.stringify({ type: "snapshot", data: snap } satisfies ServerMessage));
    ws.send(JSON.stringify({ type: "history", data: history.payload() } satisfies ServerMessage));
    ws.send(
      JSON.stringify({
        type: "config",
        data: {
          nodes: monitor.config.nodes.map(toPublicNode),
          fastIntervalMs: monitor.config.fastIntervalMs,
          slowIntervalMs: monitor.config.slowIntervalMs,
        },
      } satisfies ServerMessage)
    );
    log.debug("websocket opened", { socketId: ws.data.id, requestId: ws.data.requestId, clients: sockets.size });
  },
  message(ws: Bun.ServerWebSocket<SocketData>, raw: string | Buffer) {
    try {
      const msg = JSON.parse(String(raw)) as { type?: string };
      if (msg.type === "getHistory") {
        ws.send(JSON.stringify({ type: "history", data: history.payload() } satisfies ServerMessage));
      } else {
        log.debug("websocket message ignored", { socketId: ws.data.id, type: msg.type ?? null });
      }
    } catch (e) {
      // Malformed client frames are ignored rather than closing the socket.
      log.debug("websocket frame unparseable", { socketId: ws.data.id, ...errorFields(e) });
    }
  },
  close(ws: Bun.ServerWebSocket<SocketData>) {
    sockets.delete(ws);
    serverMetrics.socketClients = sockets.size;
    log.debug("websocket closed", { socketId: ws.data.id, clients: sockets.size });
  },
};

/**
 * Readiness: can this process serve a correct dashboard?
 *
 * `/api/health` answers "is the process up", which stays 200 forever once the
 * listener exists. That is the wrong signal for a load balancer: a collector
 * that has wedged leaves a server accepting requests and serving a snapshot
 * from twenty minutes ago, which reads as a healthy cluster of stale numbers.
 * Readiness goes 503 when the collector stops producing, so traffic is taken
 * away and the metric (`sparktop_snapshot_age_seconds`) says why.
 */
const STALE_SNAPSHOT_MS = envInt("SPARKTOP_STALE_SNAPSHOT_MS", { fallback: 60_000, min: 1 });

const server = Bun.serve<SocketData, never>({
  port: PORT,
  hostname: HOST,
  idleTimeout: 60,
  websocket: wsHandlers,

  async fetch(req, srv) {
    const route = routeOf(new URL(req.url).pathname);
    const id = requestId(req);
    const startedAt = performance.now();
    enterRequest(route);
    let res: Response | undefined;
    let failure: unknown;
    try {
      res = await handle(req, srv, id);
    } catch (e) {
      failure = e;
    }
    const ms = performance.now() - startedAt;
    leaveRequest(route);
    /*
     * A 101 has no body to send, and a failed upgrade returns undefined, so
     * both are counted without a response object. Everything else gets the id
     * back, which is what lets a user quote one line and have it found.
     */
    const status = res ? res.status : failure ? 500 : 101;
    if (res) {
      try {
        res.headers.set("x-request-id", id);
      } catch (e) {
        // An immutable response still gets logged and counted; only the echo is
        // lost, and at debug because the alternative is a line per response
        // from whichever handler built it that way.
        log.debug("response headers immutable, request id not echoed", { route, requestId: id, ...errorFields(e) });
      }
    }
    observeRequest(route, req.method, status, ms / 1000);
    logRequestOutcome(route, req.method, id, status, ms, authorized(req), failure);
    if (failure || !res) {
      return json({ error: "internal error", requestId: id }, 500);
    }
    return res;
  },
});

async function handle(req: Request, srv: Bun.Server<SocketData>, requestIdValue: string): Promise<Response | undefined> {
  const url = new URL(req.url);
  const { pathname } = url;

  /*
   * Health stays reachable without a token so container orchestration can
   * probe it, but it only describes the fleet to a caller that proved it is
   * allowed to know. An unauthenticated prober needs liveness; it does not
   * need to learn how many machines exist and how many are reachable.
   */
  if (pathname === "/api/health") {
    const live = { ok: true, version: VERSION, uptimeSec: Math.round(process.uptime()) };
    if (!authorized(req)) return json(live);
    return json({
      ...live,
      nodes: monitor.config.nodes.length,
      online: latest?.totals.nodesOnline ?? 0,
      // Null rather than a negative: no snapshot yet is not a negative age.
      snapshotAgeSec: serverMetrics.lastSnapshotAt === 0 ? null : Math.round(snapshotAgeSeconds()),
    });
  }

  if (pathname === "/api/ready") {
    /*
     * Nothing configured means nothing to collect. Failing readiness there
     * would pull a fresh install, which serves a perfectly accurate empty
     * cluster, out of rotation until someone adds a node.
     */
    const watching = monitor.config.nodes.some((n) => n.enabled);
    const ageMs = serverMetrics.lastSnapshotAt === 0 ? null : Date.now() - serverMetrics.lastSnapshotAt;
    const stale = watching && (ageMs === null || ageMs > STALE_SNAPSHOT_MS);
    return json(
      {
        ready: !stale,
        version: VERSION,
        watching,
        staleSnapshotMs: ageMs === null ? null : Math.round(ageMs),
        staleThresholdMs: STALE_SNAPSHOT_MS,
        nodesOnline: latest?.totals.nodesOnline ?? 0,
        // `stale` already folds in `watching`, so this one level covers both
        // the not-watching and the watching-and-fresh cases.
        reason: !stale ? null : ageMs === null ? "no snapshot collected yet" : "snapshot is stale",
      },
      stale ? 503 : 200
    );
  }

  if (pathname === "/ws") {
    if (!authorized(req)) return err("Unauthorized", 401);
    if (srv.upgrade(req, { data: { id: nextSocketId++, requestId: requestIdValue } })) return undefined;
    return err("WebSocket upgrade failed", 400);
  }

  /*
   * Prometheus scrape.
   *
   * Rendered from the snapshot the collector already produced, so a scrape
   * costs one string build and never an SSH round trip. The cluster part is
   * cached against the snapshot's timestamp: several Prometheus servers, or
   * one scraping faster than the poll interval, then share a single render
   * instead of repeating it per request. The server's own series change
   * between snapshots and are appended fresh every scrape.
   */
  if (pathname === "/metrics" && req.method === "GET") {
    if (!authorized(req)) return err("Unauthorized", 401);
    const snap = latest ?? monitor.snapshot;
    if (metricsCache.ts !== snap.ts) {
      metricsCache = { ts: snap.ts, body: renderPrometheus(snap) };
    }
    return new Response(metricsCache.body + renderServerMetrics(), {
      headers: {
        "content-type": PROMETHEUS_CONTENT_TYPE,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (pathname.startsWith("/api/")) {
    if (!authorized(req)) return err("Unauthorized", 401);

    if (pathname === "/api/snapshot" && req.method === "GET") {
      return json(latest ?? monitor.snapshot);
    }

    if (pathname === "/api/history" && req.method === "GET") {
      return json(history.payload());
    }

    if (pathname === "/api/config" && req.method === "GET") {
      return json({
        nodes: monitor.config.nodes.map(toPublicNode),
        fastIntervalMs: monitor.config.fastIntervalMs,
        slowIntervalMs: monitor.config.slowIntervalMs,
      });
    }

    if (pathname === "/api/nodes" && req.method === "GET") {
      return json(monitor.config.nodes.map(toPublicNode));
    }

    /*
     * Dry-run a connection before it is saved.
     *
     * Onboarding is the step most likely to fail (wrong key path, wrong user,
     * host unreachable), and finding out through a node that silently sits in
     * "error" is a poor first experience. This reports the real SSH error and,
     * on success, what was found on the far end.
     */
    if (pathname === "/api/nodes/test" && req.method === "POST") {
      const parsed = await readBody<NodeInput>(req);
      if (!parsed.ok) return parsed.response;
      try {
        return json(await testNodeConnection(parsed.value));
      } catch (e) {
        return json({ ok: false, error: (e as Error).message });
      }
    }

    if (pathname === "/api/nodes" && req.method === "POST") {
      const parsed = await readBody<NodeInput>(req);
      if (!parsed.ok) return parsed.response;
      try {
        /*
         * A repeated POST for a machine already in the registry updates that
         * entry rather than adding a second one for the same host. The
         * lookup and the add share one synchronous block, so two requests
         * arriving together cannot both decide the node is new.
         */
        const { node, created } = upsertNodeConfig(monitor.config.nodes, buildNodeConfig(parsed.value));
        monitor.addNode(node);
        await persist();
        broadcastConfig();
        return json(toPublicNode(node), created ? 201 : 200);
      } catch (e) {
        return err((e as Error).message);
      }
    }

    /*
     * Control plane.
     *
     * These are the only routes that change a node. Available by default,
     * since restarting your own container is ordinary operator work, and
     * switchable off with SPARKTOP_DISABLE_CONTROL for a deployment where
     * the dashboard is read-only to its audience. Every action is validated
     * against a strict pattern and confirmed twice in the UI.
     */
    if (pathname === "/api/control" && req.method === "GET") {
      return json({ enabled: controlEnabled(), tokenRequired: API_TOKEN !== "" });
    }

    const ctrl = /^\/api\/nodes\/([^/]+)\/(images|container|swap)$/.exec(pathname);
    if (ctrl?.[1] && ctrl[2]) {
      const nodeId = decodeSegment(ctrl[1]!);
      if (nodeId === null) return err("Bad request", 400);
      const collector = monitor.collector(nodeId);
      if (!collector) return err("No such node", 404);

      try {
        if (ctrl[2] === "images" && req.method === "GET") {
          // Read-only, so it stays available even with control disabled:
          // seeing what is on a node is not a change to it.
          return json({ images: await collector.withClient((c) => listImages(c)) });
        }

        if (ctrl[2] === "container" && req.method === "POST") {
          const body = (await req.json()) as {
            container?: string;
            action?: "start" | "stop" | "restart";
            dryRun?: boolean;
            timeoutSec?: number;
          };
          if (!body.container) return err("container is required");
          if (body.action !== "start" && body.action !== "stop" && body.action !== "restart") {
            return err("action must be start, stop or restart");
          }
          // A preview only prints the command, so it needs no key. Actually
          // stopping or restarting the container does, because a repeat of that
          // request interrupts the machine a second time.
          if (body.dryRun) {
            const preview = await collector.withClient((c) =>
              containerAction(c, body.container!, body.action!, { dryRun: true })
            );
            return json(preview, preview.ok ? 200 : 500);
          }
          return oncePerKey(req, fingerprint([nodeId, body.container, body.action, body.timeoutSec]), () =>
            collector
              .withClient((c) =>
                containerAction(c, body.container!, body.action!, {
                  ...(body.timeoutSec !== undefined ? { timeoutSec: body.timeoutSec } : {}),
                })
              )
              .then((res) => json(res, res.ok ? 200 : 500))
          );
        }

        if (ctrl[2] === "swap" && req.method === "POST") {
          const body = (await req.json()) as {
            container?: string;
            image?: string;
            apply?: boolean;
            pullOnly?: boolean;
          };
          if (!body.container || !body.image) return err("container and image are required");

          if (body.pullOnly) {
            // A pull is safe to repeat, but the same key is still honoured so
            // a retried request does not put a second multi-gigabyte transfer
            // on a link that is already carrying the first.
            return oncePerKey(req, fingerprint([nodeId, body.image, "pull"]), () =>
              collector
                .withClient((c) => pullImage(c, body.image!))
                .then((res) => json(res, res.ok ? 200 : 500))
            );
          }

          // A plan is always produced first; applying is a separate, explicit
          // request, so the destructive step is never a side effect of asking
          // what it would do. Planning inspects the node and changes nothing,
          // so only the apply is deduplicated.
          const plan = await collector.withClient((c) => planImageSwap(c, body.container!, body.image!));
          if (!body.apply) return json({ plan, applied: false });

          return oncePerKey(req, fingerprint([nodeId, body.container, body.image, "swap"]), () =>
            collector
              .withClient((c) => applyImageSwap(c, plan))
              .then((res) => json({ plan, applied: res.ok, result: res }, res.ok ? 200 : 500))
          );
        }
      } catch (e) {
        const msg = (e as Error).message;
        const name = (e as Error).name;
        const status = name === "ControlDisabledError" ? 403 : name === "InvalidTargetError" ? 400 : 500;
        return json({ error: msg }, status);
      }
      return err("Method not allowed", 405);
    }

    /*
     * Persisted history: serving sessions and downsampled throughput.
     */
    if (pathname === "/api/runs" && req.method === "GET") {
      if (!durable) return json({ runs: [], summary: null, disabled: true });
      /*
       * Both bounds are floors as well as ceilings. A negative LIMIT is no
       * limit at all in SQLite, so `?limit=-1` would return every run row
       * ever written; a negative window resolves to a cutoff in the future
       * and reports an empty fleet.
       */
      const limit = clampInt(url.searchParams.get("limit"), 50, 1, 500);
      const sinceDays = clampInt(url.searchParams.get("days"), 7, 1, 3650);
      return json({
        runs: durable.runs(limit),
        summary: durable.summary(Date.now() - sinceDays * 86_400_000),
        stats: durable.stats(),
        disabled: false,
      });
    }

    if (pathname === "/api/runs/samples" && req.method === "GET") {
      if (!durable) return json({ samples: [] });
      const sinceDays = clampInt(url.searchParams.get("days"), 1, 1, 3650);
      const endpoint = url.searchParams.get("endpoint") ?? undefined;
      return json({ samples: durable.samples(Date.now() - sinceDays * 86_400_000, endpoint) });
    }

    /*
     * Update checks. Read-only: they report that something newer exists and
     * never act on it.
     */
    if (pathname === "/api/updates" && req.method === "GET") {
      const force = url.searchParams.get("refresh") === "1";
      return json(await updateState(force));
    }

    const nodeMatch = /^\/api\/nodes\/([^/]+)$/.exec(pathname);
    if (nodeMatch?.[1]) {
      const id = decodeSegment(nodeMatch[1]!);
      if (id === null) return err("Bad request", 400);
      if (req.method === "DELETE") {
        if (!monitor.removeNode(id)) return err("No such node", 404);
        await persist();
        broadcastConfig();
        return json({ ok: true });
      }
      if (req.method === "PATCH") {
        const existing = monitor.config.nodes.find((n) => n.id === id);
        if (!existing) return err("No such node", 404);
        const parsed = await readBody<Partial<NodeInput>>(req);
        if (!parsed.ok) return parsed.response;
        const patch = parsed.value;
        try {
          const merged = buildNodeConfig(
            {
              host: patch.host ?? existing.host,
              port: patch.port ?? existing.port,
              username: patch.username ?? existing.username,
              ...(patch.label !== undefined ? { label: patch.label } : existing.label ? { label: existing.label } : {}),
              ...(patch.privateKeyPath !== undefined
                ? { privateKeyPath: patch.privateKeyPath }
                : existing.privateKeyPath
                  ? { privateKeyPath: existing.privateKeyPath }
                  : {}),
              ...(patch.password ? { password: patch.password } : {}),
              enabled: patch.enabled ?? existing.enabled,
            },
            id
          );
          // Preserve the stored secret when the caller did not supply a new one.
          if (!patch.password && existing.passwordEnc) merged.passwordEnc = existing.passwordEnc;
          // An edit that would point this node at a machine another entry
          // already watches is refused rather than silently left as two
          // collectors on one host.
          const clash = monitor.config.nodes.some((n) => n.id !== id && nodeIdentity(n) === nodeIdentity(merged));
          if (clash) return err("Another node is already configured for that host, port and user", 409);
          monitor.addNode(merged);
          await persist();
          broadcastConfig();
          return json(toPublicNode(merged));
        } catch (e) {
          return err((e as Error).message);
        }
      }
      }

      return err("Not found", 404);
    }

    return serveStatic(req, pathname);
  }

function broadcastConfig(): void {
  history.prune(new Set(monitor.config.nodes.map((n) => n.id)));
  broadcast(configMessage());
}

const shutdown = (signal: string): void => {
  log.info("shutting down", { signal, clients: sockets.size });
  durable?.close();
  monitor.stop();
  server.stop(true);
  process.exit(0);
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

/*
 * A collector that throws inside a timer, or a promise nobody awaits, takes
 * the process down with a stack trace on stderr and nothing on stdout, so a log
 * pipeline that keeps only one of the two loses the crash. Both are captured
 * here, counted, and given the same shape as every other line.
 */
process.on("unhandledRejection", (reason) => {
  countError("unhandled_rejection");
  log.fail("unhandled promise rejection", reason);
});
process.on("uncaughtException", (e) => {
  countError("uncaught");
  log.fail("uncaught exception", e);
  shutdown("uncaughtException");
});

const controlsEnabled = controlEnabled();
const unsecuredControls = controlsEnabled && !API_TOKEN && HOST !== "127.0.0.1" && HOST !== "localhost";

log.info("sparktop server listening", {
  url: `http://${HOST}:${PORT}`,
  version: VERSION,
  config: cfgPath,
  nodes: config.nodes.length,
  nodeHosts: config.nodes.map((n) => n.host),
  webRoot: existsSync(WEB_ROOT) ? WEB_ROOT : null,
  authEnabled: API_TOKEN !== "",
  controlEnabled: controlsEnabled,
  durableHistory: durable !== null,
});

/*
 * Controls are on by default, which is right for the usual case: your own
 * Sparks on your own LAN. The combination worth naming out loud is controls
 * live, no token, and bound to every interface: then anyone who can reach the
 * port can stop a container. Said once at startup rather than turned into a
 * banner in the UI, where it would be noise for the many people it does not
 * apply to.
 */
if (unsecuredControls) {
  log.warn("container controls are reachable without a token on this interface", {
    host: HOST,
    remediation:
      "Set SPARKTOP_TOKEN, bind to 127.0.0.1, or set SPARKTOP_DISABLE_CONTROL=1 if this dashboard is visible to people who should only read it",
  });
}
