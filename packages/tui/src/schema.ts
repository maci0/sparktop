/**
 * The CLI Spec document. `sparktop schema` prints it and exits. It reads no
 * config, no credentials, and no network.
 */

import { EXIT_FAILURE, EXIT_TTY, EXIT_USAGE, releaseVersion, type OutputMode } from "./options.ts";
import { reportError, writeJSON } from "./output.ts";

export interface SchemaDoc {
  clispec: "0.3";
  name: string;
  version: string;
  description: string;
  output: { tty: string; piped: string };
  global_args: SchemaArg[];
  commands: SchemaCommand[];
  errors: SchemaError[];
}

interface SchemaArg {
  name: string;
  short?: string;
  type: string;
  enum?: string[];
  default?: string;
  description?: string;
  required?: boolean;
}

interface SchemaField {
  name: string;
  type: string;
  nullable?: boolean;
  description?: string;
  items?: { type: string };
  fields?: SchemaField[];
}

interface SchemaCommand {
  name: string;
  description: string;
  effects: "read_only" | "idempotent" | "non_idempotent";
  output_kind?: "opaque";
  media_type?: string;
  cardinality?: "single";
  requires_tty?: boolean;
  args?: SchemaArg[];
  output_fields?: SchemaField[];
  errors?: string[];
}

interface SchemaError {
  kind: string;
  exit_code: number;
  retryable: boolean;
  description: string;
}

const collectArgs = (): SchemaArg[] => [
  { name: "--server", type: "url", description: "Attach to a running sparktop server instead of collecting directly." },
  { name: "--config", type: "path", description: "Path to nodes.json. Defaults to $SPARKTOP_CONFIG or ./config/nodes.json." },
  { name: "--interval", type: "integer", description: "Fast poll interval in milliseconds when collecting directly." },
  { name: "--once", type: "boolean", description: "Same run as the snapshot command." },
];

export function schemaDocument(version: string): SchemaDoc {
  const obj = { type: "object" };
  return {
    clispec: "0.3",
    name: "sparktop",
    version,
    description: "Terminal dashboard for DGX Spark clusters.",
    output: { tty: "text", piped: "json" },
    global_args: [
      {
        name: "--output",
        short: "-o",
        type: "string",
        enum: ["auto", "text", "json"],
        default: "auto",
        description: "Output format. auto is text on a terminal and JSON otherwise. An explicit value always wins.",
      },
      { name: "--json", type: "boolean", description: "Same as --output json." },
      { name: "--help", short: "-h", type: "boolean", description: "Show help and exit." },
      { name: "--version", short: "-v", type: "boolean", description: "Print the version and exit." },
    ],
    commands: [
      {
        name: "dashboard",
        description:
          "Full-screen UI, the run with no subcommand. Needs a terminal. Without one it refuses with tty_required instead of painting control sequences or opening SSH.",
        effects: "read_only",
        output_kind: "opaque",
        media_type: "text/plain",
        requires_tty: true,
        args: collectArgs(),
        errors: ["usage", "tty_required", "failure"],
      },
      {
        name: "snapshot",
        description:
          "Print one snapshot of the readings the dashboard collects, then exit. Same run as --once. Text on a terminal, JSON when stdout is not a terminal, unless -o says otherwise. The JSON document is one object, not a list. A retry reads again and does not change the machines.",
        effects: "read_only",
        cardinality: "single",
        args: collectArgs(),
        output_fields: [
          { name: "ts", type: "integer", description: "Wall-clock instant of the snapshot, Unix milliseconds." },
          { name: "nodes", type: "array", items: obj },
          { name: "fabric", type: "object" },
          { name: "jobs", type: "array", items: obj },
          { name: "warnings", type: "array", items: obj },
          {
            name: "totals",
            type: "object",
            fields: [
              { name: "nodes", type: "integer" },
              { name: "nodesOnline", type: "integer" },
              { name: "gpus", type: "integer" },
              { name: "tokensPerSec", type: "number" },
              { name: "promptTokensPerSec", type: "number" },
              { name: "maxTempC", type: "number", nullable: true },
            ],
          },
        ],
        errors: ["usage", "failure"],
      },
      {
        name: "schema",
        description:
          "Print this CLI Spec document as one JSON object and exit. Ignores the output flag on success: the document is JSON in every mode. Needs no config, credentials, or network.",
        effects: "read_only",
        cardinality: "single",
        output_fields: [
          { name: "clispec", type: "string" },
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "output", type: "object" },
          { name: "global_args", type: "array", items: obj },
          { name: "commands", type: "array", items: obj },
          { name: "errors", type: "array", items: obj },
        ],
        errors: ["usage"],
      },
      {
        name: "version",
        description: "Print the version line. The line is the artifact; -o does not reencode it.",
        effects: "read_only",
        output_kind: "opaque",
        media_type: "text/plain",
        errors: ["usage"],
      },
      {
        name: "help",
        description: "Print the help screen. The screen is the artifact; -o does not reencode it.",
        effects: "read_only",
        output_kind: "opaque",
        media_type: "text/plain",
        errors: ["usage"],
      },
    ],
    errors: [
      { kind: "usage", exit_code: EXIT_USAGE, retryable: false, description: "The invocation was wrong. Nothing was attempted." },
      { kind: "failure", exit_code: EXIT_FAILURE, retryable: true, description: "The run could not read its config, collect a snapshot, or write its result." },
      { kind: "tty_required", exit_code: EXIT_TTY, retryable: false, description: "The full-screen UI needs a terminal and stdout is not one." },
    ],
  };
}

export function runSchema(path: string[], mode: OutputMode): number {
  const joined = path.join(" ");
  const doc = schemaDocument(releaseVersion() || "dev");
  if (joined !== "") {
    const prefix = `${joined} `;
    const matched = doc.commands.filter((c) => c.name === joined || c.name.startsWith(prefix));
    if (matched.length === 0) {
      reportError(mode, "usage", `no command ${JSON.stringify(joined)}`, "run 'sparktop schema' for the command list");
      return EXIT_USAGE;
    }
    doc.commands = matched;
  }
  writeJSON(doc);
  return 0;
}
