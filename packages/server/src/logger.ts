/**
 * Structured logging for the server.
 *
 * One JSON object per line, which is what a container log driver, `docker logs
 * | jq` and every aggregation backend want. The previous format was free text
 * (`sparktop: history write failed: ...`), which cannot be filtered by level,
 * grouped by event, or joined to the request that caused it.
 *
 * Level is a real threshold, not decoration: `SPARKTOP_LOG_LEVEL=debug` turns
 * on per-connection chatter, and anything below `info` is off in production so
 * a debug line can never become an incident's noise floor. The default is
 * `info`, which keeps errors, warnings and lifecycle transitions and drops the
 * per-request and per-socket detail.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const threshold: number = (() => {
  const raw = (process.env.SPARKTOP_LOG_LEVEL ?? "info").trim().toLowerCase();
  const rank = RANK[raw as LogLevel];
  // Falling back to info for an unrecognised value would make `SPARKTOP_LOG_LEVEL=debug`
  // spelled any other way a silent no-op: the operator asked for detail and
  // got a default instead, with nothing in the log to say so. Read at load, so
  // the mistake is a startup error naming the variable and its valid values.
  if (rank === undefined) {
    throw new Error(
      `SPARKTOP_LOG_LEVEL must be one of ${Object.keys(RANK).join(", ")}, got ${JSON.stringify(raw)}`
    );
  }
  return rank;
})();

export interface LogFields {
  [key: string]: unknown;
}

/** `Error` carries the stack; JSON.stringify drops it, so it is lifted out. */
export function errorFields(e: unknown): LogFields {
  if (e instanceof Error) {
    return { err: e.message, stack: e.stack, errName: e.name };
  }
  return { err: String(e) };
}

function write(level: LogLevel, msg: string, fields: LogFields): void {
  if (RANK[level] < threshold) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (msg: string, fields: LogFields = {}): void => write("debug", msg, fields),
  info: (msg: string, fields: LogFields = {}): void => write("info", msg, fields),
  warn: (msg: string, fields: LogFields = {}): void => write("warn", msg, fields),
  error: (msg: string, fields: LogFields = {}): void => write("error", msg, fields),
  /** Log an event together with the error that caused it, stack included. */
  fail: (msg: string, e: unknown, fields: LogFields = {}): void =>
    write("error", msg, { ...fields, ...errorFields(e) }),
};

/** Whether a level would be emitted, so hot paths can skip building a message. */
export const enabled = (level: LogLevel): boolean => RANK[level] >= threshold;
