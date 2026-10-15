import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..");
const bin = join(root, "packages", "tui", "src", "index.ts");

function run(args: string[]): { stdout: string; stderr: string; code: number } {
  const home = mkdtempSync(join(tmpdir(), "sparktop-cli-"));
  const result = Bun.spawnSync(["bun", bin, ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      SPARKTOP_CONFIG: join(home, "missing-nodes.json"),
      NO_COLOR: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 8_000,
  });
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    code: result.exitCode ?? -1,
  };
}

function lastLine(s: string): string {
  const lines = s.trimEnd().split("\n");
  return lines[lines.length - 1] ?? "";
}

describe("clispec", () => {
  test("schema is the CLI Spec document and needs no config", () => {
    const { stdout, stderr, code } = run(["schema"]);
    expect(code).toBe(0);
    expect(stderr.trim()).toBe("");
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    for (const key of ["clispec", "name", "version", "output", "global_args", "commands", "errors"]) {
      expect(doc[key]).toBeDefined();
    }
    expect(doc.clispec).toBe("0.3");
    expect(doc.name).toBe("sparktop");
    expect(doc.command_layout).toBeUndefined();
    const version = run(["version"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toBe(`sparktop ${doc.version}`);
    const output = doc.output as { tty: string; piped: string };
    expect(output).toEqual({ tty: "text", piped: "json" });
    const commands = doc.commands as { name: string; description: string; effects: string; requires_tty?: boolean }[];
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.some((c) => c.requires_tty === true)).toBe(true);
    for (const c of commands) {
      expect(c.name).toBeTruthy();
      expect(c.description).toBeTruthy();
      expect(c.effects).toBeTruthy();
    }
    const errors = doc.errors as { kind: string; exit_code: number }[];
    const codes = Object.fromEntries(errors.map((e) => [e.kind, e.exit_code]));
    expect(codes.usage).toBe(2);
    expect(codes.failure).toBe(1);
    expect(codes.tty_required).toBe(4);

    const filtered = run(["schema", "snapshot"]);
    expect(filtered.code).toBe(0);
    const one = JSON.parse(filtered.stdout) as { commands: { name: string }[] };
    expect(one.commands.map((c) => c.name)).toEqual(["snapshot"]);

    const asText = run(["-o", "text", "schema"]);
    expect(asText.code).toBe(0);
    expect(JSON.parse(asText.stdout).name).toBe("sparktop");
  });

  test("an unknown schema path exits 2 with the envelope", () => {
    const { stdout, stderr, code } = run(["-o", "json", "schema", "no-such"]);
    expect(code).toBe(2);
    expect(stdout.trim()).toBe("");
    const doc = JSON.parse(lastLine(stderr)) as { error: { kind: string; message: string } };
    expect(doc.error.kind).toBe("usage");
    expect(doc.error.message).toContain("no-such");
  });

  test("a usage error in JSON mode is the envelope and the declared code", () => {
    const { stdout, stderr, code } = run(["-o", "json", "--interval", "0"]);
    expect(code).toBe(2);
    expect(stdout.trim()).toBe("");
    const doc = JSON.parse(lastLine(stderr)) as { error: { kind: string } };
    expect(doc.error.kind).toBe("usage");

    const text = run(["-o", "text", "--interval", "0"]);
    expect(text.code).toBe(2);
    expect(text.stderr.startsWith("{")).toBe(false);
    expect(text.stderr).toContain("--interval");
  });

  test("the live UI refuses a pipe with tty_required", () => {
    const json = run([]);
    expect(json.code).toBe(4);
    expect(json.stdout).toBe("");
    const doc = JSON.parse(lastLine(json.stderr)) as { error: { kind: string; message: string } };
    expect(doc.error.kind).toBe("tty_required");
    expect(doc.error.message).toContain("live dashboard");

    const text = run(["-o", "text"]);
    expect(text.code).toBe(4);
    expect(text.stdout).toBe("");
    expect(text.stderr).toContain("live dashboard");
    expect(text.stderr.trimStart().startsWith("{")).toBe(false);
  });

  test("snapshot JSON is one object and text is the frame", () => {
    const json = run(["snapshot", "-o", "json"]);
    expect(json.code).toBe(0);
    const doc = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(doc.items).toBeUndefined();
    expect(Array.isArray(doc.nodes)).toBe(true);
    expect(doc.totals).toBeTypeOf("object");
    expect(doc.fabric).toBeTypeOf("object");

    const auto = run(["snapshot"]);
    expect(auto.code).toBe(0);
    expect(Array.isArray(JSON.parse(auto.stdout).nodes)).toBe(true);

    const text = run(["snapshot", "-o", "text"]);
    expect(text.code).toBe(0);
    expect(() => JSON.parse(text.stdout)).toThrow();
    expect(text.stdout).toContain("No nodes configured");
  });
});
