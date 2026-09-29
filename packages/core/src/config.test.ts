/**
 * Node registry.
 *
 * The property under test is the one a retried request depends on: adding a
 * node twice leaves one entry, with the identity and the timestamps of the
 * first add, rather than two collectors pointed at one machine.
 */

import { describe, expect, test } from "bun:test";
import { buildNodeConfig, nodeIdentity, upsertNodeConfig } from "./config.ts";
import { ClusterMonitor } from "./cluster.ts";
import { DEFAULT_CONFIG } from "./config.ts";

const input = { host: "10.0.0.11", username: "ubuntu", privateKeyPath: "/keys/id_ed25519" };

describe("adding a node", () => {
  test("keeps one entry when the same node is added twice", () => {
    const first = upsertNodeConfig([], buildNodeConfig(input));
    expect(first.created).toBe(true);

    const second = upsertNodeConfig([first.node], buildNodeConfig(input));
    expect(second.created).toBe(false);
    // Same id: history and chart series for the node survive the repeat.
    expect(second.node.id).toBe(first.node.id);
    // Same arrival time, so a second execution does not look like a re-add.
    expect(second.node.addedAt).toBe(first.node.addedAt);
  });

  test("applies the second add's credentials to the entry it folds into", () => {
    const first = upsertNodeConfig([], buildNodeConfig(input));
    const second = upsertNodeConfig(
      [first.node],
      buildNodeConfig({ ...input, host: " 10.0.0.11 ", privateKeyPath: "/keys/other" })
    );
    expect(second.node.id).toBe(first.node.id);
    expect(second.node.privateKeyPath).toBe("/keys/other");
  });

  test("still adds a genuinely different machine", () => {
    const first = upsertNodeConfig([], buildNodeConfig(input));
    const other = upsertNodeConfig(
      [first.node],
      buildNodeConfig({ ...input, host: "10.0.0.12", label: "spark-02" })
    );
    expect(other.created).toBe(true);
    expect(other.node.id).not.toBe(first.node.id);
  });

  test("the same host under a different user or port is a different connection", () => {
    const first = upsertNodeConfig([], buildNodeConfig(input));
    expect(upsertNodeConfig([first.node], buildNodeConfig({ ...input, username: "root" })).created).toBe(true);
    expect(upsertNodeConfig([first.node], buildNodeConfig({ ...input, port: 2222 })).created).toBe(true);
  });
});

describe("the registry the server keeps", () => {
  test("two adds of one host leave the monitor with one node", () => {
    // The same two steps the POST route takes, against the real registry.
    const monitor = new ClusterMonitor({ ...DEFAULT_CONFIG });
    for (let i = 0; i < 2; i++) {
      const { node } = upsertNodeConfig(monitor.config.nodes, buildNodeConfig({ ...input, enabled: false }));
      monitor.addNode(node);
    }
    expect(monitor.config.nodes).toHaveLength(1);
    monitor.stop();
  });
});

describe("nodeIdentity", () => {
  test("names the connection, ignoring what else differs", () => {
    expect(nodeIdentity({ host: "h", port: 22, username: "u" })).toBe(
      nodeIdentity({ host: "h", port: 22, username: "u" })
    );
    expect(nodeIdentity({ host: "h", port: 22, username: "u" })).not.toBe(
      nodeIdentity({ host: "h", port: 2222, username: "u" })
    );
  });
});
