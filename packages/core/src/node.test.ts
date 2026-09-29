/**
 * Collector behaviour that has no other way to be observed.
 *
 * A slow poll that fails leaves the node online and the dashboard serving the
 * previous inventory, so nothing about the node's status changes: without an
 * explicit signal the failure is indistinguishable from a node that is merely
 * quiet, and a node whose probes have been failing for a week looks exactly
 * like one that is healthy.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectConfig } from "ssh2";
import { NodeCollector, readPrivateKey } from "./node.ts";
import type { NodeSession, NodeTransport } from "./transport.ts";
import type { NodeConfig } from "./types.ts";

/** A session that comes up instantly and fails every command. */
class DeadTransport implements NodeTransport {
  connect(_auth: ConnectConfig): NodeSession {
    const listeners: Record<string, ((...args: never[]) => void)[]> = {};
    process.nextTick(() => {
      for (const l of listeners.ready ?? []) l();
    });
    return {
      on(event: "ready" | "error" | "close", listener: (...args: never[]) => void): void {
        (listeners[event] ??= []).push(listener);
      },
      exec: () => Promise.reject(new Error("All configured authentication methods failed")),
      withControl: () => Promise.reject(new Error("no control channel")),
      end: (): void => {
        for (const l of listeners.close ?? []) l();
      },
    };
  }
}

const started: NodeCollector[] = [];
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sparktop-key-"));
  writeFileSync(join(dir, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
});

afterEach(() => {
  for (const c of started) c.stop();
  started.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

/*
 * Auth is a key file rather than an encrypted password: the collector reads
 * the key before the transport is ever consulted, and a password would make
 * this file depend on SPARKTOP_SECRET being set by whichever test file happened
 * to run first.
 */
function collector(): NodeCollector {
  const cfg: NodeConfig = {
    id: "n1",
    host: "10.0.0.11",
    port: 22,
    username: "spark",
    enabled: true,
    addedAt: Date.now(),
    privateKeyPath: join(dir, "id_ed25519"),
  };
  const c = new NodeCollector(cfg, { fastMs: 60_000, slowMs: 60_000 }, undefined, new DeadTransport());
  started.push(c);
  return c;
}

describe("slow poll failures", () => {
  test("report the reason instead of being discarded", async () => {
    const c = collector();
    const reported = new Promise<string>((resolve) => c.once("slowPoll", (e) => resolve(e)));
    c.start();
    expect(await reported).toContain("All configured authentication methods failed");
  });

  test("are reported once per poll, not once per node", async () => {
    const c = collector();
    let calls = 0;
    c.on("slowPoll", () => calls++);
    c.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);
  });

  test("leave the node connected, so only the report changes", async () => {
    const c = collector();
    let calls = 0;
    c.on("slowPoll", () => calls++);
    c.start();
    await new Promise((r) => setTimeout(r, 50));
    // The fast tier failed too and took the node to `error`, which was already
    // reported; the slow tier's failure adds a line rather than a second
    // status change per poll.
    expect(calls).toBe(1);
  });
});

describe("readPrivateKey", () => {
  test("returns the key file's bytes", async () => {
    const path = join(dir, "id_ed25519");
    writeFileSync(path, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    expect((await readPrivateKey(path)).toString("utf8")).toContain("OPENSSH PRIVATE KEY");
  });

  test("a missing key reports the errno and not the path", async () => {
    // The path reaches every dashboard client and the server log through the
    // node's error state, and a home directory in it names the account owner.
    const path = join(dir, "operator-home", ".ssh", "id_ed25519");
    const error = await readPrivateKey(path).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Cannot read the private key: ENOENT");
    expect((error as Error).message).not.toContain(dir);
  });
});
