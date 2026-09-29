/**
 * Config persistence.
 *
 * The node registry lives in a JSON file so nodes can be added and removed at
 * runtime without restarting the collector. Writes are atomic (temp file plus
 * rename) so a crash mid-write cannot leave an unparseable registry behind.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig, NodeConfig, PublicNodeConfig } from "./types.ts";
import { encryptSecret, hasSecret } from "./crypto.ts";

/**
 * Defaults chosen for the machines being watched, not for the dashboard.
 *
 * A GB10 serving a model is unusually sensitive to being interrupted: the
 * inference and NCCL paths busy-poll, so a monitor that takes a slice of CPU
 * every second costs throughput out of proportion to the slice. Five seconds
 * loses nothing worth seeing — GPU load, temperature and fabric throughput do
 * not carry meaningful detail below that — and cuts the interruptions by 80%.
 *
 * A 300-sample ring at this interval holds 25 minutes of history rather than
 * five, which is more useful for spotting what happened than a denser window.
 * Set SPARKTOP_FAST_MS=1000 to go back to per-second sampling on a node that
 * is not busy.
 */
export const DEFAULT_CONFIG: AppConfig = {
  nodes: [],
  fastIntervalMs: 5_000,
  slowIntervalMs: 30_000,
  historySize: 300,
};

export function configPath(): string {
  return resolve(process.env.SPARKTOP_CONFIG ?? join(process.cwd(), "config", "nodes.json"));
}

export interface IntRange {
  min?: number;
  max?: number;
}

/**
 * A whole-number environment value, checked where it is read.
 *
 * `Number(process.env.X)` accepts anything: a typo gives NaN, and NaN reaches
 * the collector as a poll interval or a listen port, where it surfaces as an
 * empty dashboard or a bind failure with nothing naming the variable. An unset
 * variable and one set to empty are both "not chosen" here, so a blank line in
 * a compose file behaves like an absent one instead of becoming a parse error.
 */
export function envInt(name: string, opts: IntRange & { fallback: number }): number;
export function envInt(name: string, opts?: IntRange): number | undefined;
export function envInt(name: string, opts: IntRange & { fallback?: number } = {}): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return opts.fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error(`${name} must be a whole number, got ${JSON.stringify(raw)}`);
  }
  const { min, max } = opts;
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    const range =
      min !== undefined && max !== undefined
        ? `in the range ${min} to ${max}`
        : min !== undefined
          ? `at least ${min}`
          : `at most ${max}`;
    throw new Error(`${name} must be ${range}, got ${value}`);
  }
  return value;
}

const MAX_PORT = 65_535;
/** Below this the collector interrupts a node more often than it reports. */
export const MIN_FAST_INTERVAL_MS = 250;
export const MIN_SLOW_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 86_400_000;
const MAX_HISTORY_SIZE = 1_000_000;

function assertWhole(label: string, value: unknown, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be a whole number between ${min} and ${max}, got ${JSON.stringify(value)}`);
  }
}

/**
 * Reject a config the collector could not run with, before it starts.
 *
 * The intervals come from a hand-editable JSON file as often as from the
 * environment, and a zero or negative one is not a slower poll: it is a
 * schedule that fires as fast as the event loop turns, over SSH, against
 * every node. That is a stalled fleet rather than a diagnosable failure, so it
 * is caught here instead.
 */
export function validateConfig(cfg: AppConfig, source = "config"): AppConfig {
  assertWhole(`${source} fastIntervalMs`, cfg.fastIntervalMs, MIN_FAST_INTERVAL_MS, MAX_INTERVAL_MS);
  assertWhole(`${source} slowIntervalMs`, cfg.slowIntervalMs, MIN_SLOW_INTERVAL_MS, MAX_INTERVAL_MS);
  assertWhole(`${source} historySize`, cfg.historySize, 1, MAX_HISTORY_SIZE);
  if (cfg.fastIntervalMs >= cfg.slowIntervalMs) {
    throw new Error(
      `${source} fastIntervalMs (${cfg.fastIntervalMs}) must be below slowIntervalMs (${cfg.slowIntervalMs})`
    );
  }
  for (const node of cfg.nodes) {
    assertWhole(`node ${node.host} port`, node.port, 1, MAX_PORT);
    if (node.intervalMs !== undefined) {
      assertWhole(`node ${node.host} intervalMs`, node.intervalMs, MIN_FAST_INTERVAL_MS, MAX_INTERVAL_MS);
    }
  }
  return cfg;
}

/**
 * Intervals the old defaults wrote into every config file.
 *
 * A config written by an earlier version carries these whether or not anyone
 * chose them, and a stored value beats a new default — so without this every
 * existing install would keep polling once a second forever, which is exactly
 * the load the new defaults exist to avoid. A value equal to the old default is
 * treated as "never chosen" and moves; anything else is a deliberate setting
 * and is left alone.
 */
const SUPERSEDED_INTERVALS = { fastIntervalMs: 1000, slowIntervalMs: 10_000 };

const CONFIG_KEYS = ["nodes", "fastIntervalMs", "slowIntervalMs", "historySize"] as const;

export async function loadConfig(path = configPath()): Promise<AppConfig> {
  let parsed: Partial<AppConfig>;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as Partial<AppConfig>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_CONFIG };
    throw new Error(`Failed to read config at ${path}: ${(err as Error).message}`);
  }
  // A misspelled key is otherwise indistinguishable from an unset one: the
  // default applies and the file looks like it took effect.
  for (const key of Object.keys(parsed)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      console.warn(`sparktop: ignoring unknown key "${key}" in ${path}`);
    }
  }
  const merged: AppConfig = {
    ...DEFAULT_CONFIG,
    ...parsed,
    nodes: (parsed.nodes ?? []).map(normalizeNode),
  };
  /*
   * Each superseded value moves only where doing so keeps the pair in the order
   * it was already in. Someone who chose fast 1000 with slow 2000 paired them
   * deliberately, and rewriting the fast half alone would run the expensive
   * checks more often than the cheap ones.
   */
  if (
    parsed.fastIntervalMs === SUPERSEDED_INTERVALS.fastIntervalMs &&
    merged.slowIntervalMs > DEFAULT_CONFIG.fastIntervalMs
  ) {
    merged.fastIntervalMs = DEFAULT_CONFIG.fastIntervalMs;
  }
  if (
    parsed.slowIntervalMs === SUPERSEDED_INTERVALS.slowIntervalMs &&
    merged.fastIntervalMs < DEFAULT_CONFIG.slowIntervalMs
  ) {
    merged.slowIntervalMs = DEFAULT_CONFIG.slowIntervalMs;
  }
  return validateConfig(merged, `config ${path}:`);
}

export async function saveConfig(cfg: AppConfig, path = configPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    // The rename is what publishes the file, so a failure before or during it
    // leaves a partial temp file beside the real one, holding sealed
    // credentials, with nothing to clean it up but the next manual sweep.
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function normalizeNode(n: Partial<NodeConfig>): NodeConfig {
  return {
    id: n.id ?? randomUUID(),
    ...(n.label !== undefined ? { label: n.label } : {}),
    host: normalizeHost(n.host ?? ""),
    port: checkPort(n.port ?? 22, n.host),
    username: n.username ?? "root",
    ...(n.privateKeyPath !== undefined ? { privateKeyPath: n.privateKeyPath } : {}),
    ...(n.passphraseEnc !== undefined ? { passphraseEnc: n.passphraseEnc } : {}),
    ...(n.passwordEnc !== undefined ? { passwordEnc: n.passwordEnc } : {}),
    ...(n.intervalMs !== undefined ? { intervalMs: checkInterval(n.intervalMs, n.host) } : {}),
    enabled: n.enabled ?? true,
    addedAt: n.addedAt ?? Date.now(),
  };
}

/**
 * A TCP port, checked rather than passed through.
 *
 * The number arrives from a JSON body or a hand-edited registry, and ssh2 takes
 * it as-is: 0 asks the OS for an arbitrary port, a negative or over-range one is
 * nonsense, and a non-numeric string slips past `??` as NaN. All three reach
 * the socket layer and fail there, far from the input that caused them.
 */
function checkPort(port: number, host: string | undefined): number {
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    throw new Error(`port must be a whole number from 1 to ${MAX_PORT}${host ? ` for ${host}` : ""}`);
  }
  return port;
}

/**
 * A per-node poll interval, in milliseconds.
 *
 * The collector schedules the next poll with this value, and setTimeout treats
 * 0 and anything negative as "as soon as possible". An unvalidated zero would
 * turn the collector into an unthrottled SSH loop against the node, so the
 * range is checked at load rather than trusted.
 */
function checkInterval(ms: number, host: string | undefined): number {
  if (!Number.isFinite(ms) || ms < 1 || ms > MAX_INTERVAL_MS) {
    throw new Error(
      `intervalMs must be between 1 and ${MAX_INTERVAL_MS}${host ? ` for ${host}` : ""}`
    );
  }
  return ms;
}

export interface NodeInput {
  label?: string;
  host: string;
  port?: number;
  username: string;
  privateKeyPath?: string;
  /** Plaintext; encrypted before it touches disk. */
  password?: string;
  passphrase?: string;
  enabled?: boolean;
}

/**
 * The host as the network sees it.
 *
 * DNS names are case-insensitive and a fully qualified one may carry a
 * trailing dot, so `Spark1.local`, `spark1.local` and `spark1.local.` are one
 * machine. The registry's natural key folds both, or the same node is added
 * three times and polled three times under three labels. The username is left
 * alone: it is not folded by DNS, and POSIX account names are case-sensitive.
 */
export function normalizeHost(host: string): string {
  const trimmed = host.trim();
  const bare = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  // An IPv6 literal is hex and colons, neither of which is case-folded.
  return bare.includes(":") ? bare : bare.toLowerCase();
}

/**
 * The connection a node is reached over.
 *
 * The natural key of a node: two registry entries naming the same user, host
 * and port are the same machine, however many times it was added. A request
 * that is retried, or a button pressed twice, has to land on the existing entry
 * rather than a second one polling the same host.
 */
export function nodeIdentity(n: Pick<NodeConfig, "host" | "port" | "username">): string {
  return `${n.username}@${normalizeHost(n.host)}:${n.port ?? 22}`;
}

/**
 * Fold a node into the registry under its connection identity.
 *
 * Adding a node is one request away from being two — a retry, a double click, a
 * replayed body — and a registry keyed on a fresh id would grow a second entry
 * for the same machine, polling it twice and showing it twice. An entry already
 * naming this connection is therefore updated in place, keeping its id so the
 * node's history and chart series stay attached across the update.
 */
export function upsertNodeConfig(
  nodes: readonly NodeConfig[],
  incoming: NodeConfig
): { node: NodeConfig; created: boolean } {
  const identity = nodeIdentity(incoming);
  const existing = nodes.find((n) => nodeIdentity(n) === identity);
  if (!existing) return { node: incoming, created: true };
  return { node: { ...incoming, id: existing.id, addedAt: existing.addedAt }, created: false };
}

export function buildNodeConfig(input: NodeInput, id: string = randomUUID()): NodeConfig {
  if (!input.host?.trim()) throw new Error("host is required");
  if (!input.username?.trim()) throw new Error("username is required");
  if (!input.privateKeyPath && !input.password) {
    throw new Error("Either privateKeyPath or password is required");
  }
  if ((input.password || input.passphrase) && !hasSecret()) {
    throw new Error(
      "SPARKTOP_SECRET must be set before storing a password or passphrase. " +
        "Generate one with: openssl rand -hex 32"
    );
  }
  return {
    id,
    ...(input.label ? { label: input.label } : {}),
    host: normalizeHost(input.host),
    port: checkPort(input.port ?? 22, input.host),
    username: input.username.trim(),
    ...(input.privateKeyPath ? { privateKeyPath: input.privateKeyPath } : {}),
    ...(input.password ? { passwordEnc: encryptSecret(input.password) } : {}),
    ...(input.passphrase ? { passphraseEnc: encryptSecret(input.passphrase) } : {}),
    enabled: input.enabled ?? true,
    addedAt: Date.now(),
  };
}

/** Strip all secret material before sending config to a client. */
export function toPublicNode(n: NodeConfig): PublicNodeConfig {
  return {
    id: n.id,
    ...(n.label !== undefined ? { label: n.label } : {}),
    host: n.host,
    port: n.port,
    username: n.username,
    authMethod: n.privateKeyPath ? "key" : n.passwordEnc ? "password" : "none",
    enabled: n.enabled,
    addedAt: n.addedAt,
  };
}

/**
 * Seed nodes from the environment, for container deployments that would rather
 * not mount a config file.
 *
 * Format: SPARKTOP_NODES="user@host:port,user@host" with SPARKTOP_SSH_KEY
 * pointing at a shared private key.
 *
 * A malformed entry is a startup error naming the entry, not a node that sits
 * in "error" forever: the difference is whether the operator is told which
 * value to fix.
 */
export function nodesFromEnv(): NodeConfig[] {
  const spec = process.env.SPARKTOP_NODES?.trim();
  if (!spec) return [];
  const keyPath = process.env.SPARKTOP_SSH_KEY?.trim();
  const password = process.env.SPARKTOP_SSH_PASSWORD?.trim();
  return spec.split(",").map((entry, i) => {
    const s = entry.trim();
    if (!s) throw new Error(`SPARKTOP_NODES entry ${i + 1} is empty`);
    const at = s.lastIndexOf("@");
    // Trimmed like every other variable here: a blank line in a compose file
    // is "not chosen", and an empty username would otherwise fail as a node
    // error rather than as the misspelled setting that caused it.
    const username = at > 0 ? s.slice(0, at) : (process.env.SPARKTOP_SSH_USER?.trim() || "root");
    const hostPart = at > 0 ? s.slice(at + 1) : s;
    const [host = hostPart, portStr] = hostPart.split(":");
    if (portStr !== undefined) {
      const port = Number(portStr);
      if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
        throw new Error(`SPARKTOP_NODES entry ${JSON.stringify(s)} has an invalid port ${JSON.stringify(portStr)}`);
      }
    }
    return buildNodeConfig(
      {
        host,
        port: portStr ? Number(portStr) : 22,
        username,
        ...(keyPath ? { privateKeyPath: keyPath } : {}),
        ...(!keyPath && password ? { password } : {}),
      },
      `env-${i}-${host}`
    );
  });
}
