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

/** The full-screen UI was started without a terminal. */
export const EXIT_TTY = 4;

/** A run that could not collect or write its result. */
export const EXIT_FAILURE = 1;

export type OutputMode = "auto" | "text" | "json";

export const USAGE = `Usage:
  sparktop [options]
  sparktop snapshot [options]     one snapshot and exit (same as --once)
  sparktop schema [command]       CLI Spec description, as JSON
  sparktop dashboard              full-screen UI (also the run with no command)

Options:
  --server <url>   Attach to a running sparktop server instead of collecting
                   directly (e.g. --server http://localhost:5757)
  --config <path>  Path to nodes.json (default: ./config/nodes.json,
                   or $SPARKTOP_CONFIG)
  --interval <ms>  Fast poll interval when collecting directly (default ${DEFAULT_CONFIG.fastIntervalMs})
  --once           Print one snapshot and exit. Exit 0 when a node answered,
                   or when no nodes are configured. Exit 1 when nodes are
                   configured and none answered.
  --output, -o <format>
                   auto, text, or json (default auto). auto is text on a
                   terminal and JSON when stdout is not one. An explicit value
                   wins, including text when piping. --json is --output json.
                   Accepted before the command.
  -h, --help       Show this help
  -v, --version    Show the version

The live dashboard needs a terminal. Without one it exits 4 (tty_required)
and does not connect. snapshot and --once are the non-interactive runs.
A snapshot is JSON when stdout is not a terminal. -o text keeps the frame.
sparktop schema prints the CLI Spec document and needs no config.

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

Exit codes:
  0  success
  1  failure (the config could not be read, or nodes are configured and none answered)
  2  usage error
  4  tty_required (the full-screen UI was started without a terminal)
  In JSON mode the last line on stderr is {"error":{"kind","message","hint"}}.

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
  /** auto, text, or json. auto follows the terminal. */
  output: OutputMode;
  /** Print the CLI Spec document and exit. */
  schema: boolean;
  /** Command path after `schema`, for example `snapshot`. */
  schemaPath: string[];
  /** `snapshot`, the same run as --once. */
  snapshot: boolean;
}

const VALUE_FLAGS: Record<string, "server" | "config" | "interval" | "output"> = {
  "--server": "server",
  "--config": "config",
  "--interval": "interval",
  "--output": "output",
  "-o": "output",
};

const OUTPUT_MODES = new Set<OutputMode>(["auto", "text", "json"]);

function isOutputMode(value: string): value is OutputMode {
  return OUTPUT_MODES.has(value as OutputMode);
}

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
    output: "auto",
    schema: false,
    schemaPath: [],
    snapshot: false,
  };
  let outputSet = false;
  let jsonSet = false;
  let command = false;

  const applyOutput = (next: string, viaJson = false): void => {
    if (!isOutputMode(next)) {
      throw new UsageError(`--output must be auto, text, or json, got '${next}'`);
    }
    if (viaJson && opts.output === "text") {
      throw new UsageError("--json conflicts with --output text");
    }
    if (!viaJson && jsonSet && next === "text") {
      throw new UsageError("--json conflicts with --output text");
    }
    if (outputSet && opts.output !== "auto" && next !== "auto" && opts.output !== next) {
      throw new UsageError(`--output given twice with different values (${opts.output} and ${next})`);
    }
    if (next !== "auto") opts.output = next;
    outputSet = true;
    if (viaJson) jsonSet = true;
  };
  // Help wins over anything else on the line, so a mistake earlier in the
  // arguments does not stand between the reader and the text that explains them.
  if (argv.includes("-h") || argv.includes("--help")) return { ...opts, help: true };
  if (argv.includes("-v") || argv.includes("--version")) return { ...opts, version: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      applyOutput("json", true);
      continue;
    }
    if (arg.startsWith("--output=") || arg.startsWith("-o=")) {
      applyOutput(arg.slice(arg.indexOf("=") + 1));
      continue;
    }
    if (opts.schema && !arg.startsWith("-")) {
      opts.schemaPath.push(arg);
      continue;
    }
    if (arg === "schema" || arg === "snapshot" || arg === "dashboard" || arg === "help" || arg === "version") {
      if (command) throw new UsageError(`unexpected argument '${arg}'`);
      command = true;
      if (arg === "schema") opts.schema = true;
      if (arg === "snapshot") {
        opts.snapshot = true;
        opts.once = true;
      }
      if (arg === "help") opts.help = true;
      if (arg === "version") opts.version = true;
      continue;
    }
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

    if (key === "output") {
      applyOutput(value);
      i++;
      continue;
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
  const n = releaseVersion();
  return n === "" ? "sparktop (unknown version)" : `sparktop ${n}`;
}

/** The version the schema document publishes. Empty when the manifest cannot be read. */
export function releaseVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

/**
 * Best-effort format for a command line that failed to parse. The usage
 * error is still the one reported; this only chooses text or the envelope.
 */
export function outputModeFromArgv(argv: string[]): OutputMode {
  let mode: OutputMode = "auto";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      mode = "json";
      continue;
    }
    let value: string | undefined;
    if (arg === "--output" || arg === "-o") {
      value = argv[++i];
    } else if (arg.startsWith("--output=")) {
      value = arg.slice("--output=".length);
    } else if (arg.startsWith("-o=")) {
      value = arg.slice("-o=".length);
    }
    if (value !== undefined && isOutputMode(value)) mode = value;
  }
  return mode;
}
