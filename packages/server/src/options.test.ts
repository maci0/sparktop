import { describe, expect, test } from "bun:test";
import { parseOptions, UsageError, USAGE } from "./options.ts";

const fails = (argv: string[], env: NodeJS.ProcessEnv = {}): string => {
  try {
    parseOptions(argv, env);
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return (e as UsageError).message;
  }
  throw new Error(`expected ${argv.join(" ")} to be rejected`);
};

describe("server options", () => {
  test("with nothing set, the documented defaults apply", () => {
    expect(parseOptions([], {})).toEqual({
      help: false,
      version: false,
      host: "0.0.0.0",
      port: 5757,
      config: undefined,
      webRoot: undefined,
    });
  });

  test("the environment supplies the defaults", () => {
    const opts = parseOptions([], { SPARKTOP_HOST: "127.0.0.1", SPARKTOP_PORT: "8080" });
    expect(opts.host).toBe("127.0.0.1");
    expect(opts.port).toBe(8080);
  });

  // A deployment sets SPARKTOP_PORT once and an operator overrides it for one
  // run; the flag has to win or the override silently does nothing.
  test("a flag beats the environment variable it duplicates", () => {
    const opts = parseOptions(["--port", "9999", "--host", "127.0.0.1"], {
      SPARKTOP_PORT: "8080",
      SPARKTOP_HOST: "0.0.0.0",
    });
    expect(opts.port).toBe(9999);
    expect(opts.host).toBe("127.0.0.1");
  });

  test("reads the path flags", () => {
    const opts = parseOptions(["--config", "/tmp/n.json", "--web-root", "/srv/web"]);
    expect(opts.config).toBe("/tmp/n.json");
    expect(opts.webRoot).toBe("/srv/web");
  });

  test("--help wins over anything else on the line", () => {
    expect(parseOptions(["--nope", "--help"], {}).help).toBe(true);
    expect(parseOptions(["-h"], {}).help).toBe(true);
  });

  test("--version is reported on its own", () => {
    expect(parseOptions(["-v"], {}).version).toBe(true);
  });

  test("an unknown option is rejected, not ignored", () => {
    expect(fails(["--prot", "8080"])).toBe("unknown option '--prot'");
    expect(fails(["extra"])).toBe("unexpected argument 'extra'");
  });

  test("a value flag at the end of the line has no value", () => {
    expect(fails(["--config"])).toBe("--config needs a value");
    expect(fails(["--host", "--port", "80"])).toBe("--host needs a value");
  });

  // Bun.serve throws on these, with the offending value nowhere in the output
  // a supervisor captures.
  test("a port outside the range, or not a number, is rejected", () => {
    expect(fails(["--port", "abc"])).toContain("--port must be a port number");
    expect(fails(["--port", "70000"])).toContain("--port must be a port number");
    expect(fails(["--port", "1.5"])).toContain("--port must be a port number");
    expect(fails(["--port", "-1"])).toContain("--port must be a port number");
    expect(fails([], { SPARKTOP_PORT: "abc" })).toContain("SPARKTOP_PORT must be a port number");
  });

  test("port 0 is allowed, since it asks the OS to pick one", () => {
    expect(parseOptions(["--port", "0"], {}).port).toBe(0);
  });

  test("the usage text names every flag the parser accepts", () => {
    for (const flag of ["--host", "--port", "--config", "--web-root", "-h, --help", "-v, --version"]) {
      expect(USAGE).toContain(flag);
    }
  });
});
