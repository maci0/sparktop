/**
 * How a collector reaches a node.
 *
 * SSH is the only way to a Spark, but it is not part of what a collector
 * decides. Everything the collector derives — rates over measured windows,
 * reconnect backoff, the slow tier's inventory, the pairing of fabric ports —
 * is a function of what a node answered and when, so those are the only two
 * things that need to come from outside. This interface is that seam: the
 * production implementation opens a socket, a simulated one answers from a
 * script, and the collector above cannot tell the difference.
 */

import { Client } from "ssh2";
import type { ConnectConfig } from "ssh2";
import type { Clock, TimerHandle } from "./clock.ts";
import { streamDecoder } from "./decode.ts";

/** One connection to a node, from connecting to closing. */
export interface NodeSession {
  on(event: "ready", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "close", listener: () => void): void;
  /** Run a probe, resolving with its stdout or rejecting on failure or timeout. */
  exec(script: string, timeoutMs: number): Promise<string>;
  /**
   * Borrow the underlying client for a control operation.
   *
   * Control commands are the one place that still needs the raw SSH connection,
   * so the transport hands it over rather than the collector holding one.
   */
  withControl<T>(fn: (client: Client) => Promise<T>): Promise<T>;
  end(): void;
}

export interface NodeTransport {
  connect(auth: ConnectConfig): NodeSession;
}

/** The real thing: an SSH connection per node. */
export class SshTransport implements NodeTransport {
  constructor(private readonly clock: Clock) {}

  connect(auth: ConnectConfig): NodeSession {
    const session = new SshSession(this.clock);
    session.open(auth);
    return session;
  }
}

class SshSession implements NodeSession {
  private readonly client = new Client();
  private ready = false;

  constructor(private readonly clock: Clock) {}

  open(auth: ConnectConfig): void {
    this.client.connect(auth);
  }

  on(event: "ready", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "ready" | "error" | "close", listener: (...args: never[]) => void): void {
    if (event === "ready") {
      this.client.on("ready", () => {
        this.ready = true;
        (listener as () => void)();
      });
      return;
    }
    if (event === "error") {
      this.client.on("error", (err) => (listener as (e: Error) => void)(err));
      return;
    }
    this.client.on("close", () => {
      this.ready = false;
      (listener as () => void)();
    });
  }

  exec(script: string, timeoutMs: number): Promise<string> {
    if (!this.ready) {
      return Promise.reject(new Error("not connected"));
    }
    return new Promise((resolve, reject) => {
      let timer: TimerHandle | null = this.clock.setTimeout(
        () => reject(new Error(`probe timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
      const settle = () => {
        if (timer === null) return;
        this.clock.clearTimeout(timer);
        timer = null;
      };
      this.client.exec(script, (err, stream) => {
        if (err) {
          settle();
          return reject(err);
        }
        const out = streamDecoder();
        let text = "";
        stream.on("data", (d: Buffer) => (text += out.push(d)));
        // stderr is intentionally discarded: probe sections guard their own
        // failures, and a missing optional tool should not fail the poll.
        stream.stderr.resume();
        stream.on("close", () => {
          settle();
          resolve(text + out.end());
        });
        stream.on("error", (e: Error) => {
          settle();
          reject(e);
        });
      });
    });
  }

  withControl<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    if (!this.ready) return Promise.reject(new Error("not connected"));
    return fn(this.client);
  }

  end(): void {
    this.client.end();
  }
}
