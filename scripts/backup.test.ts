/**
 * The backup script's command line, run as a process because its exit codes are
 * part of the contract a cron entry and a container health hook depend on.
 *
 * Every case here exits before the script touches the filesystem, so none of
 * them reads or writes a store.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "backup.ts");

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

describe("backup command line", () => {
  test("--help goes to stdout and exits 0", async () => {
    const r = await run("--help");
    expect(r.code).toBe(0);
    expect(r.out).toContain("--restore");
    expect(r.err).toBe("");
  });

  // `--restor` used to be taken as a boolean flag and ignored, so a restore
  // that was really a backup reported success and changed nothing.
  test("a misspelled flag is rejected rather than ignored", async () => {
    const r = await run("--restor");
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option '--restor'");
    expect(r.out).toBe("");
  });

  // These used to throw above the try block, which Bun reported as an
  // unhandled exception with a stack trace and exit 1.
  test("a bad value is a usage error, not a crash", async () => {
    for (const args of [["--dest"], ["--keep", "x"], ["--keep", "0"]]) {
      const r = await run(...args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("backup: ");
      expect(r.err).not.toContain("\n    at ");
    }
  });

  test("a second bare argument is rejected", async () => {
    const r = await run("one", "two");
    expect(r.code).toBe(2);
    expect(r.err).toContain("unexpected argument 'two'");
  });
});
