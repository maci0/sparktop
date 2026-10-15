import { describe, expect, test } from "bun:test";
import { parseOptions, UsageError, version, USAGE } from "./options.ts";

const fails = (argv: string[]): string => {
  try {
    parseOptions(argv);
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return (e as UsageError).message;
  }
  throw new Error(`expected ${argv.join(" ")} to be rejected`);
};

describe("options", () => {
  test("no arguments is the live dashboard, not an implied snapshot", () => {
    expect(parseOptions([])).toEqual({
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
    });
  });

  test("reads the value flags", () => {
    const opts = parseOptions(["--server", "http://localhost:5757", "--config", "/tmp/n.json", "--interval", "250"]);
    expect(opts.server).toBe("http://localhost:5757");
    expect(opts.config).toBe("/tmp/n.json");
    expect(opts.intervalMs).toBe(250);
  });

  test("--help wins over anything else on the line", () => {
    expect(parseOptions(["--bogus", "--help"]).help).toBe(true);
    expect(parseOptions(["-h"]).help).toBe(true);
  });

  test("--version is reported on its own", () => {
    expect(parseOptions(["-v"]).version).toBe(true);
  });

  // The failure this guards against: a misspelled flag runs the dashboard as
  // if it had never been passed, so nothing tells the reader their flag was
  // ignored.
  test("an unknown option is rejected, not ignored", () => {
    expect(fails(["--serv", "http://localhost:5757"])).toBe("unknown option '--serv'");
  });

  test("a stray argument is rejected", () => {
    expect(fails(["nodes.json"])).toBe("unexpected argument 'nodes.json'");
  });

  // `--server` with nothing after it would otherwise attach to the next flag.
  test("a value flag at the end of the line has no value", () => {
    expect(fails(["--config"])).toBe("--config needs a value");
    expect(fails(["--server", "--once"])).toBe("--server needs a value");
  });

  // `setTimeout(NaN)` fires on every tick, which would turn a typo into a tight
  // collector loop against every node.
  test("a non-numeric or non-positive interval is rejected", () => {
    expect(fails(["--interval", "abc"])).toContain("--interval must be a positive whole number");
    expect(fails(["--interval", "0"])).toContain("--interval must be a positive whole number");
    expect(fails(["--interval", "-5"])).toContain("--interval must be a positive whole number");
    expect(fails(["--interval", "1.5"])).toContain("--interval must be a positive whole number");
  });

  // A malformed URL throws inside the WebSocket constructor, after the
  // alternate screen is already up.
  test("--server must be a URL", () => {
    expect(fails(["--server", "not a url"])).toBe("--server must be a URL, got 'not a url'");
  });

  test("snapshot and schema are commands, and -o selects the format", () => {
    expect(parseOptions(["snapshot"]).snapshot).toBe(true);
    expect(parseOptions(["snapshot"]).once).toBe(true);
    expect(parseOptions(["schema", "snapshot"])).toEqual({
      help: false,
      version: false,
      server: undefined,
      config: undefined,
      intervalMs: undefined,
      once: false,
      output: "auto",
      schema: true,
      schemaPath: ["snapshot"],
      snapshot: false,
    });
    expect(parseOptions(["-o", "json", "snapshot"]).output).toBe("json");
    expect(parseOptions(["--json"]).output).toBe("json");
    expect(fails(["--output", "yaml"])).toContain("--output must be auto, text, or json");
    expect(fails(["--json", "-o", "text"])).toContain("conflicts");
    expect(fails(["snapshot", "dashboard"])).toContain("unexpected argument");
  });

  test("the usage text names every flag the parser accepts", () => {
    for (const flag of ["--server", "--config", "--interval", "--once", "--output", "--json", "schema", "snapshot", "-h, --help", "-v, --version"]) {
      expect(USAGE).toContain(flag);
    }
  });

  test("the version comes from the manifest", () => {
    expect(version()).toMatch(/^sparktop \d+\.\d+\.\d+/);
  });
});
