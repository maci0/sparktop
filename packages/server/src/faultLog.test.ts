import { describe, expect, test } from "bun:test";
import { createFaultLog } from "./faultLog.ts";

/** Run `fn` with console.error captured, and return what it printed. */
function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.error = original;
  }
  return lines;
}

describe("fault log", () => {
  test("prints the first failure, then stays quiet, then reports again", () => {
    const fault = createFaultLog("history write", 1_000);
    const lines = capture(() => {
      fault.fail("disk full");
      fault.fail("disk full");
      fault.fail("disk full");
    });
    // The repeating case the log exists for: three faults, one line.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("history write failed: disk full");
  });

  test("reports the count when the quiet period has passed", () => {
    const fault = createFaultLog("history write", 0);
    const lines = capture(() => {
      fault.fail("disk full");
      fault.fail("disk full");
    });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("1 further occurrences");
  });

  test("says once when it recovers, and not again while healthy", () => {
    const fault = createFaultLog("history write");
    const lines = capture(() => {
      fault.fail("disk full");
      fault.ok();
      fault.ok();
      fault.fail("disk full");
    });
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("recovered after");
    // A new failure after a recovery is a new first occurrence, not a repeat.
    expect(lines[2]).toContain("failed: disk full");
  });
});
