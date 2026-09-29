/**
 * The SBOM generator reads the lockfile rather than the installed tree, so
 * these cover the parsing it does: the resolution strings, the tarball hashes,
 * the three shapes a package.json declares its license in, and the
 * shipped-versus-build-time split.
 */

import { describe, expect, test } from "bun:test";
import {
  buildBom,
  indexByName,
  integrityToHash,
  licenseId,
  parseArgs,
  parseResolution,
  purl,
  scopeOf,
  UsageError,
  USAGE,
} from "./sbom.ts";
import type { Lockfile } from "./sbom.ts";

const LOCK: Lockfile = {
  workspaces: {
    "": { name: "app", dependencies: { left: "^1.0.0" }, devDependencies: { tool: "^2.0.0" } },
    "packages/core": { name: "@app/core", version: "0.1.0", dependencies: { left: "^1.0.0" } },
  },
  packages: {
    left: ["left@1.2.3", "", { dependencies: { shared: "^1.0.0" } }, "sha512-" + Buffer.alloc(64, 1).toString("base64")],
    shared: ["shared@1.0.0", "", {}, "sha512-" + Buffer.alloc(64, 2).toString("base64")],
    tool: ["tool@2.0.0", "", {}, "sha512-" + Buffer.alloc(64, 3).toString("base64")],
    "@app/core": ["@app/core@workspace:packages/core"],
  },
};

function bom() {
  return buildBom(LOCK, { name: "app", version: "0.0.0", license: "MIT" }, "/nonexistent-root");
}

describe("resolution strings", () => {
  test("splits an unscoped name from its version", () => {
    expect(parseResolution("ssh2@1.17.0")).toEqual({ name: "ssh2", version: "1.17.0" });
  });

  test("splits a scoped name, which carries two at signs", () => {
    expect(parseResolution("@babel/core@7.29.7")).toEqual({ name: "@babel/core", version: "7.29.7" });
  });

  test("rejects a spec with no version", () => {
    expect(parseResolution("ssh2")).toBeNull();
    expect(parseResolution("@scope/pkg")).toBeNull();
  });
});

describe("purls", () => {
  test("leaves an unscoped name readable", () => {
    expect(purl("ssh2", "1.17.0")).toBe("pkg:npm/ssh2@1.17.0");
  });

  test("escapes the scope separator rather than emitting a second slash", () => {
    expect(purl("@babel/core", "7.29.7")).toBe("pkg:npm/%40babel%2Fcore@7.29.7");
  });
});

describe("integrity", () => {
  test("re-encodes a base64 sha512 as the hex CycloneDX carries", () => {
    const hash = integrityToHash("sha512-" + Buffer.alloc(64, 1).toString("base64"));
    expect(hash).toEqual({ alg: "SHA-512", content: "01".repeat(64) });
  });

  test("returns nothing for a missing or non-sha512 digest", () => {
    expect(integrityToHash(undefined)).toBeUndefined();
    expect(integrityToHash("sha1-abc")).toBeUndefined();
    expect(integrityToHash("sha512-tooshort")).toBeUndefined();
  });
});

describe("license declarations", () => {
  test("reads the SPDX string npm prefers today", () => {
    expect(licenseId({ license: "MIT" })).toBe("MIT");
  });

  test("reads the deprecated object and array forms", () => {
    expect(licenseId({ license: { type: "MIT" } })).toBe("MIT");
    expect(licenseId({ licenses: [{ type: "MIT", url: "http://x/LICENSE" }] })).toBe("MIT");
  });

  test("reports nothing rather than guessing when no id is present", () => {
    expect(licenseId({})).toBeUndefined();
    expect(licenseId({ license: "SEE LICENSE IN LICENSE" })).toBe("SEE LICENSE IN LICENSE");
    expect(licenseId({ licenses: [] })).toBeUndefined();
  });
});

describe("scope", () => {
  test("counts a transitive dependency of a production edge as shipped", () => {
    const { prod } = scopeOf(LOCK, indexByName(LOCK));
    expect(prod.has("left")).toBe(true);
    // Reached from `left`, not declared anywhere itself.
    expect(prod.has("shared")).toBe(true);
    expect(prod.has("tool")).toBe(false);
  });
});

describe("document", () => {
  test("declares CycloneDX 1.6 with a unique serial", () => {
    const [a, b] = [bom(), bom()];
    expect(a.bomFormat).toBe("CycloneDX");
    expect(a.specVersion).toBe("1.6");
    expect(a.serialNumber).not.toBe(b.serialNumber);
  });

  test("marks build-time-only packages optional and shipped ones required", () => {
    const scope = Object.fromEntries(bom().components.map((c) => [c.name, c.scope]));
    expect(scope.left).toBe("required");
    expect(scope.shared).toBe("required");
    expect(scope.tool).toBe("optional");
  });

  test("gives every registry package a sha512 from the lockfile", () => {
    for (const component of bom().components) {
      if (component.purl.startsWith("pkg:npm/%40app%2F")) continue;
      expect(component.hashes).toHaveLength(1);
    }
  });

  test("carries the root license and names the tool that wrote the file", () => {
    const document = bom();
    expect(document.metadata.component.licenses).toEqual([{ license: { id: "MIT" } }]);
    expect(document.metadata.component.purl).toBe("pkg:npm/app@0.0.0");
    expect(document.metadata.tools[0]!.components[0]!.name).toBe("sparktop scripts/sbom.ts");
  });

  test("records a workspace member under its own manifest version", () => {
    const core = bom().components.find((c) => c.name === "@app/core");
    expect(core?.purl).toBe("pkg:npm/%40app%2Fcore@0.1.0");
    expect(core?.hashes).toBeUndefined();
  });
});

describe("command line", () => {
  const fails = (argv: string[]): string => {
    try {
      parseArgs(argv);
    } catch (e) {
      expect(e).toBeInstanceOf(UsageError);
      return (e as UsageError).message;
    }
    throw new Error(`expected '${argv.join(" ")}' to be rejected`);
  };

  test("with no arguments the document goes to the default path", () => {
    expect(parseArgs([])).toEqual({ help: false });
  });

  test("takes one output path", () => {
    expect(parseArgs(["dist/sbom.json"])).toEqual({ help: false, target: "dist/sbom.json" });
  });

  // `--help` used to be taken as an output path, which wrote a document to a
  // file of that name and reported success.
  test("--help is asked for, never written to", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  test("an unknown option and a second path are rejected", () => {
    expect(fails(["--bogus"])).toBe("unknown option '--bogus'");
    expect(fails(["a.json", "b.json"])).toBe("unexpected argument 'b.json'");
  });

  test("the usage text names the one argument the parser accepts", () => {
    expect(USAGE).toContain("<path>");
    expect(USAGE).toContain("-h, --help");
  });
});
