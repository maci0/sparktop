import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fingerprint, forgetHostKey, hostKeyVerifier, pinnedHostKey, strictHostKeys } from "./hostKeys.ts";

/** Build an ssh2-shaped public key blob: `string algo || key material`. */
function blob(algo: string, material: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(Buffer.byteLength(algo));
  return Buffer.concat([head, Buffer.from(algo), material]);
}

const ED = blob("ssh-ed25519", Buffer.from("a".repeat(32)));
const RSA = blob("ssh-rsa", Buffer.from("b".repeat(512)));
const OTHER_ED = blob("ssh-ed25519", Buffer.from("c".repeat(32)));

let dir: string;
const prev = process.env.SPARKTOP_HOST_KEYS;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sparktop-hk-"));
  process.env.SPARKTOP_HOST_KEYS = join(dir, "host-keys.json");
});

afterEach(() => {
  if (prev === undefined) delete process.env.SPARKTOP_HOST_KEYS;
  else process.env.SPARKTOP_HOST_KEYS = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe("host key pinning", () => {
  test("fingerprints match the OpenSSH SHA256 form", () => {
    const expected = createHash("sha256").update(ED).digest("base64").replace(/=+$/, "");
    expect(fingerprint(ED)).toBe(`SHA256:${expected}`);
  });

  test("pins on first contact and accepts the same key afterwards", () => {
    const verify = hostKeyVerifier("10.0.0.11");
    expect(verify(ED)).toBe(true);
    expect(pinnedHostKey("10.0.0.11")?.fingerprint).toBe(fingerprint(ED));
    expect(hostKeyVerifier("10.0.0.11")(ED)).toBe(true);
  });

  test("refuses a different key for a host already pinned", () => {
    hostKeyVerifier("10.0.0.11")(ED);
    expect(hostKeyVerifier("10.0.0.11")(OTHER_ED)).toBe(false);
    // The recorded pin is untouched by the rejected attempt.
    expect(pinnedHostKey("10.0.0.11")?.fingerprint).toBe(fingerprint(ED));
  });

  test("pins per host and per port", () => {
    hostKeyVerifier("10.0.0.11", 22)(ED);
    // Same address, different port, so a different service: not the same host.
    expect(hostKeyVerifier("10.0.0.11", 2222)(RSA)).toBe(true);
    expect(hostKeyVerifier("10.0.0.12")(RSA)).toBe(true);
    expect(hostKeyVerifier("10.0.0.11", 22)(RSA)).toBe(false);
  });

  test("forgetHostKey lets a deliberate reimage be accepted again", () => {
    hostKeyVerifier("10.0.0.11")(ED);
    expect(hostKeyVerifier("10.0.0.11")(OTHER_ED)).toBe(false);
    forgetHostKey("10.0.0.11");
    expect(hostKeyVerifier("10.0.0.11")(OTHER_ED)).toBe(true);
  });
});

describe("strictHostKeys", () => {
  const previous = process.env.SPARKTOP_STRICT_HOST_KEYS;

  afterEach(() => {
    if (previous === undefined) delete process.env.SPARKTOP_STRICT_HOST_KEYS;
    else process.env.SPARKTOP_STRICT_HOST_KEYS = previous;
  });

  test("is off when unset or blank, so a fresh cluster still comes up", () => {
    delete process.env.SPARKTOP_STRICT_HOST_KEYS;
    expect(strictHostKeys()).toBe(false);
    process.env.SPARKTOP_STRICT_HOST_KEYS = "  ";
    expect(strictHostKeys()).toBe(false);
  });

  test("takes every documented spelling, not only 1", () => {
    for (const value of ["1", "true", "yes", "on", "TRUE", " On "]) {
      process.env.SPARKTOP_STRICT_HOST_KEYS = value;
      expect(strictHostKeys()).toBe(true);
    }
    for (const value of ["0", "false", "no", "off", "OFF"]) {
      process.env.SPARKTOP_STRICT_HOST_KEYS = value;
      expect(strictHostKeys()).toBe(false);
    }
  });

  test("a misspelled value is an error, not a silent fallback to pinning", () => {
    process.env.SPARKTOP_STRICT_HOST_KEYS = "yes-please";
    expect(() => strictHostKeys()).toThrow(/SPARKTOP_STRICT_HOST_KEYS must be 1, 0/);
  });

  test("strict refuses an unpinned key that the default would have recorded", async () => {
    process.env.SPARKTOP_STRICT_HOST_KEYS = "true";
    // Read once at load, so a new value needs a fresh module.
    const strict = await import(`./hostKeys.ts?strict=${Date.now()}`);
    expect(strict.hostKeyVerifier("10.0.0.99")(ED)).toBe(false);
    expect(pinnedHostKey("10.0.0.99")).toBeUndefined();
  });
});
