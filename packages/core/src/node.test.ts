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
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client, ConnectConfig } from "ssh2";
import { NodeCollector, readPrivateKey } from "./node.ts";
import { systemClock } from "./clock.ts";
import type { NodeConfig, NodeStatus } from "./types.ts";
import type { NodeSession, NodeTransport } from "./transport.ts";

/** The reason an ssh2 session reports when the node refuses every credential. */
const AUTH_FAILED = "All configured authentication methods failed";

/** A session that connects instantly and fails every command. */
class DeadSession extends EventEmitter {
  exec(): Promise<string> {
    return Promise.reject(new Error(AUTH_FAILED));
  }
  withControl<T>(): Promise<T> {
    return Promise.reject(new Error(AUTH_FAILED));
  }

  end(): void {}
}

/**
 * A session whose fast probe answers and whose slow probe fails.
 *
 * The slow tier owns the inventory (host, fabric, inference endpoints) while
 * the fast tier owns the numbers, so a slow probe that fails has to leave an
 * online node serving stale inventory rather than take the node down. A client
 * that fails everything cannot show that: the fast failure would take the node
 * to `error` and the status change under test would never happen.
 */
class FastOnlySession extends EventEmitter {
  exec(script: string): Promise<string> {
    if (script.includes("S host")) return Promise.reject(new Error("probe script exited 2"));
    return Promise.resolve("");
  }
  withControl<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    return fn({} as unknown as Client);
  }

  end(): void {}
}

class FastOnlyTransport implements NodeTransport {
  connect(): NodeSession {
    const session = new FastOnlySession();
    process.nextTick(() => session.emit("ready"));
    return session;
  }
}

const started: NodeCollector[] = [];
let dir: string;
let priorSecret: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sparktop-key-"));
  writeFileSync(join(dir, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
  // encryptSecret needs one, and a developer or CI runner that happens to
  // export it should not be the only reason these tests run.
  priorSecret = process.env.SPARKTOP_SECRET;
  process.env.SPARKTOP_SECRET = "0".repeat(64);
});

afterEach(() => {
  for (const c of started) c.stop();
  started.length = 0;
  rmSync(dir, { recursive: true, force: true });
  if (priorSecret === undefined) delete process.env.SPARKTOP_SECRET;
  else process.env.SPARKTOP_SECRET = priorSecret;
});

/*
 * Auth is a key file rather than an encrypted password: the collector reads
 * the key before the transport is ever consulted, and a password would make
 * this file depend on SPARKTOP_SECRET being set by whichever test file happened
 * to run first.
 */
function collector(transport: NodeTransport): NodeCollector {
  const cfg: NodeConfig = {
    id: "n1",
    host: "10.0.0.11",
    port: 22,
    username: "spark",
    enabled: true,
    addedAt: Date.now(),
    privateKeyPath: join(dir, "id_ed25519"),
  };
  const c = new NodeCollector(cfg, { fastMs: 60_000, slowMs: 60_000 }, systemClock, transport);
  started.push(c);
  return c;
}

/** Every command on the node fails, the way a bad credential does. */
const deadTransport: NodeTransport = {
  connect(): NodeSession {
    const session = new DeadSession();
    process.nextTick(() => session.emit("ready"));
    return session;
  },
};

describe("slow poll failures", () => {
  test("report the reason instead of being discarded", async () => {
    const c = collector(deadTransport);
    const reported = new Promise<string>((resolve) => c.once("slowPoll", (e) => resolve(e)));
    c.start();
    expect(await reported).toContain(AUTH_FAILED);
  });

  test("are reported once per poll, not once per node", async () => {
    const c = collector(deadTransport);
    let calls = 0;
    c.on("slowPoll", () => calls++);
    c.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);
  });

  test("leave the node connected, so only the report changes", async () => {
    const c = collector(new FastOnlyTransport());
    const statuses: NodeStatus[] = [];
    let calls = 0;
    c.on("status", (s: NodeStatus) => statuses.push(s));
    c.on("slowPoll", () => calls++);
    c.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);
    // `online` is the only status the node ever took: the slow tier reported
    // the failure without taking the node down, and the fast tier, which
    // succeeded, left it alone.
    expect(statuses).toEqual(["connecting", "online"]);
    // The connection is still usable, which is what "still connected" means.
    await expect(c.withClient(async () => "ran")).resolves.toBe("ran");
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
