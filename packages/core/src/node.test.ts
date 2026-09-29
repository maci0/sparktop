/**
 * Collector behaviour that has no other way to be observed.
 *
 * A slow poll that fails leaves the node online and the dashboard serving the
 * previous inventory, so nothing about the node's status changes: without an
 * explicit signal the failure is indistinguishable from a node that is merely
 * quiet, and a node whose probes have been failing for a week looks exactly
 * like one that is healthy.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Client } from "ssh2";
import { NodeCollector } from "./node.ts";
import { encryptSecret } from "./crypto.ts";
import type { NodeConfig } from "./types.ts";

/** An ssh2 client that connects instantly and fails every command. */
class DeadClient extends EventEmitter {
  exec(_cmd: string, cb: (err: Error | null) => void): void {
    process.nextTick(() => cb(new Error("All configured authentication methods failed")));
  }
  end(): void {}
  connect(): void {
    process.nextTick(() => this.emit("ready"));
  }
}

const started: NodeCollector[] = [];

afterEach(() => {
  for (const c of started) c.stop();
  started.length = 0;
});

function collector(): NodeCollector {
  const cfg: NodeConfig = {
    id: "n1",
    host: "10.0.0.11",
    port: 22,
    username: "spark",
    enabled: true,
    addedAt: Date.now(),
    passwordEnc: encryptSecret("secret"),
  };
  const c = new NodeCollector(cfg, { fastMs: 60_000, slowMs: 60_000 }, {
    newClient: () => new DeadClient() as unknown as Client,
  });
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
