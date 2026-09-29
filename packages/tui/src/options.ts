/**
 * Command line for the sparktop TUI.
 *
 * Parsing is a plain function that returns or throws, so the rules below are
 * testable without starting a collector, and the process-level decisions (what
 * to print, what to exit with) stay in the entry point.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@sparktop/core";

/** A command line that cannot be run, as git reports one. */
export const EXIT_USAGE = 2;

export const USAGE = `Usage:
  sparktop [options]

Options:
  --server <url>   Attach to a running sparktop server instead of collecting
                   directly (e.g. --server http://localhost:5757)
  --config <path>  Path to nodes.json (default: ./config/nodes.json,
                   or $SPARKTOP_CONFIG)
  --interval <ms>  Fast poll interval when collecting directly (default ${DEFAULT_CONFIG.fastIntervalMs})
  --once           Print a single frame and exit, with exit 1 if no node was
                   reachable. Implied when stdout is not a TTY, so \`sparktop |
                   less\` and cron jobs behave sensibly.
  -h, --help       Show this help
  -v, --version    Show the version

Environment:
  SPARKTOP_NODES         user@host[:port],user@host  nodes without a config file
  SPARKTOP_SSH_KEY       private key used for those nodes
  SPARKTOP_SSH_USER      SSH user for those nodes (default: root)
  SPARKTOP_SSH_PASSWORD  password auth (requires SPARKTOP_SECRET)
  SPARKTOP_SECRET        key for encrypting stored credentials
  SPARKTOP_HOST_KEYS     pinned SSH host key file (default: host-keys.json
                         beside the config)
  SPARKTOP_STRICT_HOST_KEYS 1 refuses a host whose key is not pinned yet
  NO_COLOR               disable colour
  FORCE_COLOR            keep colour when stdout is not a TTY

Keys:
  o/f/p/c  switch view      ←/→  select node      space  pause      q  quit`;

/** The command line cannot be run as typed. */
export class UsageError extends Error {}

export interface Options {
  /** Print help and exit 0. Set alone: `--bogus --help` is still help. */
  help: boolean;
  /** Print the version and exit 0. */
  version: boolean;
  server: string | undefined;
  config: string | undefined;
  intervalMs: number | undefined;
  once: boolean;
}

const VALUE_FLAGS: Record<string, "server" | "config" | "interval"> = {
  "--server": "server",
  "--config": "config",
  "--interval": "interval",
};

/*
 * Reject a bad command line rather than run with what was meant.
 *
 * A misspelled flag that is ignored does not fail: the dashboard comes up as if
 * the option had never been passed, which is worse than an error, because the
 * person watching it has no reason to suspect the argument they typed.
 */
export function parseOptions(argv: string[]): Options {
  const opts: Options = {
    help: false,
    version: false,
    server: undefined,
    config: undefined,
    intervalMs: undefined,
    once: false,
  };
  // Help wins over anything else on the line, so a mistake earlier in the
  // arguments does not stand between the reader and the text that explains them.
  if (argv.includes("-h") || argv.includes("--help")) return { ...opts, help: true };
  if (argv.includes("-v") || argv.includes("--version")) return { ...opts, version: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--once") {
      opts.once = true;
      continue;
    }
    const key = VALUE_FLAGS[arg];
    if (!key) {
      throw new UsageError(arg.startsWith("-") ? `unknown option '${arg}'` : `unexpected argument '${arg}'`);
    }

    const value = argv[i + 1];
    /*
     * A flag-looking token is a missing value, not a value: `--server --once`
     * would otherwise attach to a URL of "--once". A negative number is a
     * value, and is judged on its own merits by the check below.
     */
    if (value === undefined || (value.startsWith("-") && Number.isNaN(Number(value)))) {
      throw new UsageError(`${arg} needs a value`);
    }

    if (key === "server") {
      try {
        new URL(value);
      } catch {
        throw new UsageError(`--server must be a URL, got '${value}'`);
      }
      opts.server = value;
    } else if (key === "config") {
      opts.config = value;
    } else {
      const ms = Number(value);
      /*
       * `setTimeout(NaN)` fires on every tick, so a mistyped interval would turn
       * the collector into a tight loop against every node. Anything that is not
       * a positive whole number of milliseconds is rejected instead.
       */
      if (!Number.isInteger(ms) || ms <= 0) {
        throw new UsageError(`--interval must be a positive whole number of milliseconds, got '${value}'`);
      }
      opts.intervalMs = ms;
    }
    i++;
  }
  return opts;
}

/**
 * The repository's own version, read from the manifest rather than repeated as
 * a literal, so a release bump cannot leave the TUI reporting the previous one.
 */
export function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? `sparktop ${pkg.version}` : "sparktop (unknown version)";
  } catch {
    return "sparktop (unknown version)";
  }
}
