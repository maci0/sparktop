import { afterEach, describe, expect, test } from "bun:test";
import { errorFields, log } from "./logger.ts";

const captured: { level: string; line: string }[] = [];
const original = { log: console.log, error: console.error };

function capture(): void {
  captured.length = 0;
  console.log = (line: string) => captured.push({ level: "stdout", line });
  console.error = (line: string) => captured.push({ level: "stderr", line });
}

afterEach(() => {
  console.log = original.log;
  console.error = original.error;
});

const parsed = (i: number): Record<string, string | number> =>
  JSON.parse(captured[i]?.line ?? "null") as Record<string, string | number>;

describe("logger", () => {
  test("emits one JSON object per line with a timestamp, level and message", () => {
    capture();
    log.info("node online", { node: "n1", downMs: 1200 });
    expect(captured.length).toBe(1);
    expect(captured[0]?.level).toBe("stdout");
    const line = parsed(0);
    expect(line.msg).toBe("node online");
    expect(line.level).toBe("info");
    expect(line.node).toBe("n1");
    expect(line.downMs).toBe(1200);
    expect(typeof line.ts).toBe("string");
    const ts = String(line.ts);
    expect(new Date(ts).toISOString()).toBe(ts);
  });

  test("a line never contains a newline, so one event stays one line", () => {
    capture();
    log.error("failed", { err: "boom\nsecond line" });
    expect(captured.length).toBe(1);
    expect(captured[0]?.line.includes("\n")).toBe(false);
    expect(parsed(0).err).toContain("second line");
  });

  test("warn and error go to stderr, everything else to stdout", () => {
    capture();
    log.warn("slow request", {});
    log.error("request failed", {});
    expect(captured.map((c) => c.level)).toEqual(["stderr", "stderr"]);

    capture();
    log.info("control action", {});
    expect(captured.map((c) => c.level)).toEqual(["stdout"]);
  });

  test("debug is off at the default level, so it can never become the noise floor", async () => {
    capture();
    log.debug("request", { route: "/api/snapshot" });
    expect(captured).toEqual([]);

    // The threshold is read once at load, so raising it needs a fresh module.
    process.env.SPARKTOP_LOG_LEVEL = "debug";
    const verbose = await import(`./logger.ts?level=debug-${Date.now()}`);
    capture();
    verbose.log.debug("request", { route: "/api/snapshot" });
    delete process.env.SPARKTOP_LOG_LEVEL;
    expect(captured.length).toBe(1);
    expect(parsed(0).level).toBe("debug");
  });

  test("a failing request keeps the stack, which JSON.stringify would drop", () => {
    capture();
    const cause = new TypeError("cannot read x");
    log.fail("request failed", cause, { route: "/api/snapshot" });
    const line = parsed(0);
    expect(line.level).toBe("error");
    expect(line.msg).toBe("request failed");
    expect(line.err).toBe("cannot read x");
    expect(line.errName).toBe("TypeError");
    expect(line.route).toBe("/api/snapshot");
    expect(line.stack).toContain("TypeError: cannot read x");
  });

  test("a thrown non-Error is still reported", () => {
    expect(errorFields("just a string")).toEqual({ err: "just a string" });
  });

  test("an unrecognised level is a startup error, not a silent fallback to info", async () => {
    // Read once at load, so the mistake has to be made before the import.
    process.env.SPARKTOP_LOG_LEVEL = "debugg";
    try {
      await expect(import(`./logger.ts?badlevel=${Date.now()}`)).rejects.toThrow(
        /SPARKTOP_LOG_LEVEL must be one of debug, info, warn, error/
      );
    } finally {
      delete process.env.SPARKTOP_LOG_LEVEL;
    }
  });
});
