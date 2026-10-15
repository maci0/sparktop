/**
 * Output selection for the CLI Spec. auto is text on a terminal and JSON
 * when stdout is not one. An explicit text or json value wins either way.
 */

import type { OutputMode } from "./options.ts";

export type ResolvedFormat = "text" | "json";

export function resolvedFormat(mode: OutputMode, stdoutIsTTY: boolean): ResolvedFormat {
  if (mode === "json" || mode === "text") return mode;
  return stdoutIsTTY ? "text" : "json";
}

interface ErrorBody {
  kind: string;
  message: string;
  hint?: string;
}

/** Text mode is one human line. JSON mode is the error envelope, last on stderr. */
export function reportError(mode: OutputMode, kind: string, message: string, hint = ""): void {
  if (resolvedFormat(mode, process.stdout.isTTY ?? false) === "json") {
    const error: ErrorBody = { kind, message };
    if (hint !== "") error.hint = hint;
    console.error(JSON.stringify({ error }));
    return;
  }
  console.error(`sparktop: ${message}`);
}

/** One JSON document. Compact when stdout is not a terminal. */
export function writeJSON(value: unknown): void {
  const text = process.stdout.isTTY ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  process.stdout.write(`${text}\n`);
}
