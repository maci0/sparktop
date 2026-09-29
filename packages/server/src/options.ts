/**
 * Command line for the sparktop server.
 *
 * Parsing is a plain function that returns or throws, so the rules are testable
 * without binding a port, and the process-level decisions stay in the entry
 * point.
 */

import {
  DEFAULT_CONFIG,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SAMPLE_INTERVAL_MS,
} from "@sparktop/core";

/** A command line that cannot be run, as git reports one. */
export const EXIT_USAGE = 2;

export const USAGE = `Usage:
  bun packages/server/src/index.ts [options]

Each option overrides the environment variable it duplicates; the environment
variable is the default.

Options:
  --host <addr>    Address to bind (default: $SPARKTOP_HOST or 0.0.0.0)
  --port <n>       Port to listen on (default: $SPARKTOP_PORT or 5757)
  --config <path>  Path to nodes.json (default: $SPARKTOP_CONFIG or
                   ./config/nodes.json)
  --web-root <dir> Directory of built web assets
                   (default: $SPARKTOP_WEB_ROOT or packages/web/dist)
  -h, --help       Show this help
  -v, --version    Show the version

Environment:
  SPARKTOP_NODES           user@host[:port],user@host  nodes without a config
                           file; wins over a config entry for the same machine
  SPARKTOP_SSH_KEY         private key used for those nodes
  SPARKTOP_SSH_USER        SSH user for those nodes (default: root)
  SPARKTOP_SSH_PASSWORD    password auth (requires SPARKTOP_SECRET)
  SPARKTOP_SECRET          key for encrypting stored credentials
  SPARKTOP_TOKEN           bearer token required by the API and WebSocket
  SPARKTOP_DISABLE_CONTROL 1 turns off node control endpoints
  SPARKTOP_STRICT_HOST_KEYS
                           1 refuses an SSH host key that is not already pinned
  SPARKTOP_HOST_KEYS       host key pin file (default ./config/host-keys.json)
  SPARKTOP_FAST_MS         fast poll interval in ms (default ${DEFAULT_CONFIG.fastIntervalMs})
  SPARKTOP_SLOW_MS         slow poll interval in ms (default ${DEFAULT_CONFIG.slowIntervalMs})
  SPARKTOP_DATA            durable history database path, or the word off to
                           disable it (default: ./data/sparktop.db)
  SPARKTOP_RETENTION_DAYS  days of history to keep (default ${DEFAULT_RETENTION_DAYS})
  SPARKTOP_SAMPLE_MS       downsampling interval for stored history, in ms
                           (default ${DEFAULT_SAMPLE_INTERVAL_MS})
  SPARKTOP_LOG_LEVEL       debug, info, warn or error (default: info)
  SPARKTOP_SLOW_REQUEST_MS handling time above which a request is logged as
                           slow, at least 1 (default: 1000)
  SPARKTOP_STALE_SNAPSHOT_MS
                           snapshot age at which /api/ready reports not ready,
                           at least 1 (default: 60000)
  SPARKTOP_BACKUP_DIR      where 'bun run backup' writes (default: ./backups)
  SPARKTOP_COMMIT          commit this build came from, or unknown
  SPARKTOP_REPO            repository the update check compares against
                           (default: metaspartan/sparktop)

Every variable takes its default when unset or blank. .env.example documents
each one in full; this is the summary for the machine that is already running.`;

/** The command line, or the environment, cannot be run as given. */
export class UsageError extends Error {}

export interface ServerOptions {
  help: boolean;
  version: boolean;
  host: string;
  port: number;
  config: string | undefined;
  webRoot: string | undefined;
}

const VALUE_FLAGS: Record<string, "host" | "port" | "config" | "web-root"> = {
  "--host": "host",
  "--port": "port",
  "--config": "config",
  "--web-root": "web-root",
};

const MAX_PORT = 65_535;

/*
 * A flag beats the environment variable it duplicates, so a one-off override
 * does not require rewriting the deployment. An unusable value is reported
 * here, where a supervisor captures it, rather than left to fail later inside
 * Bun.serve with the offending value nowhere in sight.
 */
export function parseOptions(argv: string[], env: NodeJS.ProcessEnv = process.env): ServerOptions {
  const opts: ServerOptions = {
    help: false,
    version: false,
    host: env.SPARKTOP_HOST ?? "0.0.0.0",
    port: 5757,
    config: undefined,
    webRoot: undefined,
  };
  if (env.SPARKTOP_PORT !== undefined) opts.port = port(env.SPARKTOP_PORT, "SPARKTOP_PORT");
  // Help wins over anything else on the line, so a mistake earlier in the
  // arguments does not stand between the reader and the text explaining them.
  if (argv.includes("-h") || argv.includes("--help")) return { ...opts, help: true };
  if (argv.includes("-v") || argv.includes("--version")) return { ...opts, version: true };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const key = VALUE_FLAGS[arg];
    if (!key) {
      throw new UsageError(arg.startsWith("-") ? `unknown option '${arg}'` : `unexpected argument '${arg}'`);
    }

    const value = argv[i + 1];
    // A flag-looking token is a missing value, not a value. A negative number
    // is a value, and is judged on its own merits below.
    if (value === undefined || (value.startsWith("-") && Number.isNaN(Number(value)))) {
      throw new UsageError(`${arg} needs a value`);
    }

    if (key === "host") opts.host = value;
    else if (key === "port") opts.port = port(value, arg);
    else if (key === "web-root") opts.webRoot = value;
    else opts.config = value;
    i++;
  }
  return opts;
}

function port(value: string, source: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_PORT) {
    throw new UsageError(`${source} must be a port number between 0 and ${MAX_PORT}, got '${value}'`);
  }
  return parsed;
}
