#!/usr/bin/env bun
/**
 * sparktop TUI.
 *
 * Runs the same collector the server does, so the terminal view needs no server
 * — point it at a config file (or SPARKTOP_NODES) and it connects directly. It
 * can also attach to a running sparktop server with --server, which is cheaper
 * when several people are watching the same cluster.
 */

import {
  ClusterMonitor,
  buildClusterSnapshot,
  loadConfig,
  configPath,
  nodesFromEnv,
  type AppConfig,
  type ClusterSnapshot,
} from "@sparktop/core";
import { screen, scrubControl } from "./ansi.ts";
import {
  EXIT_FAILURE,
  EXIT_TTY,
  EXIT_USAGE,
  USAGE,
  UsageError,
  outputModeFromArgv,
  parseOptions,
  version,
  type Options,
} from "./options.ts";
import { reportError, resolvedFormat, writeJSON, type ResolvedFormat } from "./output.ts";
import { footer, render, type RenderState, type View } from "./render.ts";
import { runSchema } from "./schema.ts";

const raw = process.argv.slice(2);
let opts: Options;
try {
  opts = parseOptions(raw);
} catch (e) {
  if (!(e instanceof UsageError)) throw e;
  // Usage goes to stderr, since stdout is the frame a caller may be capturing.
  // JSON mode is the envelope alone, so a pipe is not handed the help screen.
  const mode = outputModeFromArgv(raw);
  if (resolvedFormat(mode, process.stdout.isTTY ?? false) === "json") {
    reportError(mode, "usage", e.message, "see 'sparktop --help'");
  } else {
    console.error(`sparktop: ${e.message}\n\n${USAGE}`);
  }
  process.exit(EXIT_USAGE);
}
if (opts.help) {
  console.log(`sparktop: terminal dashboard for DGX Spark clusters\n\n${USAGE}`);
  process.exit(0);
}
if (opts.version) {
  console.log(version());
  process.exit(0);
}
if (opts.schema) {
  process.exit(runSchema(opts.schemaPath, opts.output));
}

const format: ResolvedFormat = resolvedFormat(opts.output, process.stdout.isTTY ?? false);

/*
 * The full-screen UI paints with cursor and alt-screen sequences. Without a
 * terminal those bytes are garbage, and waiting here would also open SSH
 * before anyone asked for a snapshot. snapshot and --once are the runs that
 * print and exit.
 */
if (!opts.once && !process.stdout.isTTY) {
  reportError(
    opts.output,
    "tty_required",
    "stdout is not a terminal; the live dashboard needs one (use --once or snapshot for a snapshot)",
    "use --once or snapshot",
  );
  process.exit(EXIT_TTY);
}

/*
 * Two braille samples per character column, so this is enough history to fill a
 * chart about 120 columns wide — wider than most terminals, and the excess is
 * simply not drawn.
 */
const HISTORY_LEN = 240;

const state: RenderState = {
  view: "overview",
  selected: -1,
  width: process.stdout.columns ?? 100,
  height: process.stdout.rows ?? 30,
  paused: false,
  link: "connecting",
  history: new Map(),
};

/*
 * Held in an object rather than a bare `let`: the only writer is an async
 * callback, so TypeScript's control-flow analysis would otherwise narrow the
 * variable to `null` at every read site.
 */
const store: { snapshot: ClusterSnapshot | null } = { snapshot: null };
let dirty = true;

function recordHistory(snap: ClusterSnapshot): void {
  const push = (key: string, v: number) => {
    const arr = state.history.get(key) ?? [];
    arr.push(v);
    if (arr.length > HISTORY_LEN) arr.shift();
    state.history.set(key, arr);
  };
  for (const n of snap.nodes) {
    if (n.status !== "online") continue;
    push(`${n.id}:gpu`, n.gpu?.utilPct ?? 0);
    push(
      `${n.id}:vram`,
      n.gpu && n.gpu.vramTotalBytes > 0 ? (n.gpu.vramUsedBytes / n.gpu.vramTotalBytes) * 100 : 0
    );
    push(`${n.id}:cpu`, n.cpu.usagePct);
    push(
      `${n.id}:mem`,
      n.memory.totalBytes > 0 ? (n.memory.usedBytes / n.memory.totalBytes) * 100 : 0
    );
  }

  /*
   * Cluster-wide series for the trend charts. Kept alongside the per-node ones
   * because the charts answer a different question — what the fleet is doing
   * over the last few minutes, rather than what one machine is doing now.
   */
  push("cluster:gpu", avgGpu(snap));
  push("cluster:fabric", snap.fabric.totalTrafficGbps);
  push("cluster:tokens", snap.totals.tokensPerSec);
}

/** Mean GPU utilisation across online nodes, 0-100. */
function avgGpu(snap: ClusterSnapshot): number {
  const live = snap.nodes.filter((n) => n.status === "online" && n.gpu);
  if (!live.length) return 0;
  return live.reduce((a, n) => a + (n.gpu?.utilPct ?? 0), 0) / live.length;
}

function onSnapshot(snap: ClusterSnapshot): void {
  // The link is live whatever the frame loop does with the frame, so this is
  // settled before the pause check.
  if (state.link !== "live") {
    state.link = "live";
    dirty = true;
  }
  if (state.paused) return;
  store.snapshot = snap;
  recordHistory(snap);
  dirty = true;
}

/**
 * Say the dashboard is no longer being fed.
 *
 * A dropped server connection leaves the last frame on screen, which reads as
 * a cluster that has simply gone quiet. Marking the link down makes the frame
 * say so instead, and the redraw flag is set because nothing else is arriving
 * to trigger one.
 */
function setLink(link: RenderState["link"]): void {
  if (state.link === link) return;
  state.link = link;
  dirty = true;
}

// ---------------------------------------------------------------------------
// Data source
// ---------------------------------------------------------------------------

let stopSource: () => void = () => {};

const serverUrl = opts.server;
if (serverUrl) {
  const wsUrl = serverUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;

  const connect = (): void => {
    if (closed) return;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      attempt = 0;
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type: string; data: ClusterSnapshot };
        if (msg.type === "snapshot") onSnapshot(msg.data);
      } catch {
        // Ignore malformed frames.
      }
    };
    ws.onclose = () => {
      if (closed) return;
      setLink("connecting");
      setTimeout(connect, Math.min(10_000, 500 * 2 ** Math.min(attempt++, 4)));
    };
    ws.onerror = () => ws?.close();
  };
  connect();
  stopSource = () => {
    closed = true;
    ws?.close();
  };
} else {
  /*
   * A config that cannot be read or does not validate is reported the way the
   * server reports it: one line naming the reason, exit 1. An unhandled
   * rejection here would print a stack trace with no indication that the file
   * named on the command line was the problem.
   */
  let cfg: AppConfig;
  try {
    cfg = await loadConfig(opts.config ?? configPath());
  } catch (e) {
    reportError(opts.output, "failure", (e as Error).message, "");
    process.exit(EXIT_FAILURE);
  }
  const envNodes = nodesFromEnv();
  if (envNodes.length) {
    const seen = new Set(envNodes.map((n) => `${n.username}@${n.host}:${n.port}`));
    cfg.nodes = cfg.nodes.filter((n) => !seen.has(`${n.username}@${n.host}:${n.port}`)).concat(envNodes);
  }
  if (opts.intervalMs !== undefined) cfg.fastIntervalMs = opts.intervalMs;

  /*
   * No enabled nodes means there is nothing to dial. The snapshot is the empty
   * cluster the collector would publish, and the process does not wait out
   * the one-shot deadline looking for disks that will never appear.
   */
  if (opts.once && cfg.nodes.every((n) => !n.enabled)) {
    finishSnapshot(buildClusterSnapshot([]), format, false);
  }

  const monitor = new ClusterMonitor(cfg);
  monitor.on("snapshot", onSnapshot);
  monitor.start();
  stopSource = () => monitor.stop();
}

// ---------------------------------------------------------------------------
// Terminal lifecycle
// ---------------------------------------------------------------------------

const out = process.stdout;

/*
 * One-shot mode. A pipe is not an implied snapshot: the live UI already
 * refused above when stdout is not a terminal. --once and `snapshot` are
 * what a script asks for.
 */
if (opts.once) {
  /*
   * Monotonic deadline: this bounds elapsed time, and a wall-clock step
   * backwards mid-wait would move the deadline into the future and hang a
   * one-shot capture that is supposed to give up on its own.
   */
  const deadline = performance.now() + 30_000;
  /*
   * Wait for a frame worth printing, not merely the first one.
   *
   * The slow tier supplies disks and containers, and inference endpoints need a
   * further fast poll after that tier discovers them — so a one-shot render
   * that stops at the first snapshot reports a machine with no storage, no
   * containers and no engines. Waiting for disks to appear is the cheapest
   * signal that the slow tier has landed.
   */
  const ready = () => {
    const nodes = store.snapshot?.nodes.filter((n) => n.status === "online") ?? [];
    return nodes.length > 0 && nodes.every((n) => n.disks.length > 0);
  };
  while (performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    if (ready()) {
      // Two more fast polls: one to scrape endpoints the slow tier just
      // discovered, and one so their token counters have a delta to rate.
      await new Promise((r) => setTimeout(r, 2600));
      break;
    }
  }
  const snap = store.snapshot;
  if (!snap) {
    reportError(opts.output, "failure", "no snapshot arrived", "");
    stopSource();
    process.exit(EXIT_FAILURE);
  }
  const configured = opts.server !== undefined || snap.nodes.length > 0;
  finishSnapshot(snap, format, configured && !snap.nodes.some((n) => n.status === "online"));
}

function finishSnapshot(snap: ClusterSnapshot, fmt: ResolvedFormat, failed: boolean): never {
  if (fmt === "json") writeJSON(snap);
  else {
    // process.stdout, not `out`: the empty-cluster path calls this before
    // the terminal-lifecycle alias is initialized.
    state.width = process.stdout.columns ?? 120;
    state.height = 9999;
    process.stdout.write(scrubControl(render(snap, state).join("\n")) + "\n");
  }
  stopSource();
  if (failed) {
    // Text mode stays quiet: the snapshot on stdout is the result, and exit 1
    // is the signal a cron job already branches on. JSON mode also names it.
    if (fmt === "json") reportError("json", "failure", "no node answered", "");
    process.exit(EXIT_FAILURE);
  }
  process.exit(0);
}

function cleanup(): void {
  stopSource();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  out.write(screen.showCursor + screen.altOff);
}

function quit(): void {
  cleanup();
  process.exit(0);
}

process.on("SIGINT", quit);
process.on("SIGTERM", quit);
process.on("exit", cleanup);
process.on("uncaughtException", (err) => {
  cleanup();
  console.error("sparktop: unexpected error\n", err);
  process.exit(1);
});

out.write(screen.altOn + screen.hideCursor + screen.clear);

out.on("resize", () => {
  state.width = out.columns ?? 100;
  state.height = out.rows ?? 30;
  dirty = true;
});

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (buf) => {
    const s = buf.toString();
    const nodeCount = store.snapshot?.nodes.length ?? 0;
    // Ctrl-C and Ctrl-D.
    if (s === "\x03" || s === "\x04" || s === "q") return quit();

    const views: Record<string, View> = { o: "overview", f: "fabric", p: "processes", c: "containers" };
    if (views[s]) {
      state.view = views[s]!;
    } else if (s === " ") {
      state.paused = !state.paused;
    } else if (s === "\x1b[C" || s === "l") {
      // Right: cycle forward through nodes, wrapping back to "all".
      state.selected = state.selected + 1 >= nodeCount ? -1 : state.selected + 1;
    } else if (s === "\x1b[D" || s === "h") {
      state.selected = state.selected - 1 < -1 ? nodeCount - 1 : state.selected - 1;
    } else if (/^[1-9]$/.test(s)) {
      const i = Number(s) - 1;
      state.selected = i < nodeCount ? i : state.selected;
    } else if (s === "\t") {
      const order: View[] = ["overview", "fabric", "processes", "containers"];
      state.view = order[(order.indexOf(state.view) + 1) % order.length]!;
    } else {
      return;
    }
    dirty = true;
  });
}

/**
 * Frame loop.
 *
 * Redraws only when something changed, and repaints by rewriting each line with
 * an erase-to-end rather than clearing the screen, which is what keeps the
 * output from flickering.
 */
function draw(): void {
  if (!dirty) return;
  dirty = false;

  const H = state.height;
  const body = render(store.snapshot, state).slice(0, Math.max(0, H - 2));
  const chunks: string[] = [screen.home];

  for (const line of body) chunks.push(scrubControl(line), screen.clearLine, "\n");
  // Pad so stale content below the new frame is erased.
  for (let i = body.length; i < H - 2; i++) chunks.push(screen.clearLine, "\n");
  chunks.push(scrubControl(footer(state, state.width, store.snapshot?.nodes.length ?? 0)), screen.clearLine);

  out.write(chunks.join(""));
}

setInterval(draw, 100);
draw();
