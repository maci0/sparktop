/**
 * Configuration reading, validation, and the node registry.
 *
 * The behaviour that matters is what happens to a value that is wrong: a
 * rejected poll interval and a listen port of NaN both end as an empty
 * dashboard, so each is pinned here at the point it is read. The registry
 * tests cover the property a retried request depends on: adding a node twice
 * leaves one entry, with the identity and the timestamps of the first add,
 * rather than two collectors pointed at one machine.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterMonitor } from "./cluster.ts";
import {
  DEFAULT_CONFIG,
  buildNodeConfig,
  envInt,
  loadConfig,
  nodeIdentity,
  nodesFromEnv,
  upsertNodeConfig,
  validateConfig,
} from "./config.ts";
import { controlEnabled } from "./control.ts";
import { storePath } from "./store.ts";
import type { AppConfig } from "./types.ts";

const touched = ["SPARKTOP_FAST_MS", "SPARKTOP_PORT", "SPARKTOP_NODES", "SPARKTOP_SSH_KEY"];

afterEach(() => {
  for (const name of touched) delete process.env[name];
  delete process.env.SPARKTOP_DISABLE_CONTROL;
  delete process.env.SPARKTOP_DATA;
});

function configDir(): string {
  return mkdtempSync(join(tmpdir(), "sparktop-config-"));
}

const input = { host: "10.0.0.11", username: "ubuntu", privateKeyPath: "/keys/id_ed25519" };

describe("envInt", () => {
  test("falls back when unset and when set to empty", () => {
    delete process.env.SPARKTOP_PORT;
    expect(envInt("SPARKTOP_PORT", { fallback: 5757 })).toBe(5757);
    process.env.SPARKTOP_PORT = "  ";
    expect(envInt("SPARKTOP_PORT", { fallback: 5757 })).toBe(5757);
  });

  test("has no value and no fallback when the variable is absent", () => {
    delete process.env.SPARKTOP_FAST_MS;
    expect(envInt("SPARKTOP_FAST_MS", { min: 250 })).toBeUndefined();
  });

  test("names the variable when the value is not a number", () => {
    process.env.SPARKTOP_PORT = "http";
    expect(() => envInt("SPARKTOP_PORT", { fallback: 5757, min: 1, max: 65535 })).toThrow(
      /SPARKTOP_PORT must be a whole number, got "http"/
    );
  });

  test("rejects a fractional value rather than rounding it", () => {
    process.env.SPARKTOP_FAST_MS = "1000.5";
    expect(() => envInt("SPARKTOP_FAST_MS", { fallback: 5000 })).toThrow(/SPARKTOP_FAST_MS/);
  });

  test("rejects a value outside the range", () => {
    process.env.SPARKTOP_PORT = "70000";
    expect(() => envInt("SPARKTOP_PORT", { fallback: 5757, min: 1, max: 65535 })).toThrow(
      /SPARKTOP_PORT must be in the range 1 to 65535, got 70000/
    );
  });

  test("states a one-sided range as a bound", () => {
    process.env.SPARKTOP_FAST_MS = "10";
    expect(() => envInt("SPARKTOP_FAST_MS", { min: 250 })).toThrow(
      /SPARKTOP_FAST_MS must be at least 250, got 10/
    );
  });

  test("accepts a value inside the range", () => {
    process.env.SPARKTOP_PORT = "8080";
    expect(envInt("SPARKTOP_PORT", { fallback: 5757, min: 1, max: 65535 })).toBe(8080);
  });
});

describe("validateConfig", () => {
  const base = (over: Partial<AppConfig> = {}): AppConfig => ({ ...DEFAULT_CONFIG, ...over });

  test("passes the defaults through", () => {
    expect(validateConfig(base()).fastIntervalMs).toBe(DEFAULT_CONFIG.fastIntervalMs);
  });

  test("rejects a zero interval, which would poll as fast as the loop turns", () => {
    expect(() => validateConfig(base({ fastIntervalMs: 0 }))).toThrow(/fastIntervalMs must be a whole number/);
  });

  test("rejects a fast tier that is not below the slow one", () => {
    expect(() => validateConfig(base({ fastIntervalMs: 30_000, slowIntervalMs: 5_000 }))).toThrow(
      /must be below slowIntervalMs/
    );
  });

  test("rejects a history ring with no room", () => {
    expect(() => validateConfig(base({ historySize: 0 }))).toThrow(/historySize/);
  });

  test("rejects a node port outside the valid range", () => {
    const cfg = base({
      nodes: [{ id: "n1", host: "spark", port: 0, username: "root", enabled: true, addedAt: 0 }],
    });
    expect(() => validateConfig(cfg)).toThrow(/node spark port/);
  });
});

describe("loadConfig", () => {
  test("fails on a malformed file rather than starting on defaults", async () => {
    const dir = configDir();
    const path = join(dir, "nodes.json");
    writeFileSync(path, "{ not json");
    await expect(loadConfig(path)).rejects.toThrow(/Failed to read config/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("fails on an interval the collector could not run with", async () => {
    const dir = configDir();
    const path = join(dir, "nodes.json");
    writeFileSync(path, JSON.stringify({ fastIntervalMs: -1 }));
    await expect(loadConfig(path)).rejects.toThrow(/fastIntervalMs/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("warns about an unrecognised key rather than dropping it silently", async () => {
    const dir = configDir();
    const path = join(dir, "nodes.json");
    writeFileSync(path, JSON.stringify({ fastInterval: 1000 }));
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => void warnings.push(msg);
    try {
      const loaded = await loadConfig(path);
      expect(loaded.fastIntervalMs).toBe(DEFAULT_CONFIG.fastIntervalMs);
    } finally {
      console.warn = original;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(warnings.join("\n")).toMatch(/"fastInterval"/);
  });

  test("returns the defaults when there is no file yet", async () => {
    const loaded = await loadConfig(join(configDir(), "absent.json"));
    expect(loaded.nodes).toEqual([]);
    expect(loaded.fastIntervalMs).toBe(DEFAULT_CONFIG.fastIntervalMs);
  });
});

describe("nodesFromEnv", () => {
  test("parses user@host:port entries", () => {
    process.env.SPARKTOP_NODES = "ubuntu@spark-a1b2.local:2222,ubuntu@spark-c3d4.local";
    process.env.SPARKTOP_SSH_KEY = "/config/id_ed25519";
    const nodes = nodesFromEnv();
    expect(nodes.map((n) => `${n.username}@${n.host}:${n.port}`)).toEqual([
      "ubuntu@spark-a1b2.local:2222",
      "ubuntu@spark-c3d4.local:22",
    ]);
  });

  test("rejects an entry whose port is not a port", () => {
    process.env.SPARKTOP_NODES = "ubuntu@spark-a1b2.local:ssh";
    process.env.SPARKTOP_SSH_KEY = "/config/id_ed25519";
    expect(() => nodesFromEnv()).toThrow(/invalid port "ssh"/);
  });

  test("rejects a trailing comma instead of adding a blank node", () => {
    process.env.SPARKTOP_NODES = "ubuntu@spark-a1b2.local,";
    process.env.SPARKTOP_SSH_KEY = "/config/id_ed25519";
    expect(() => nodesFromEnv()).toThrow(/entry 2 is empty/);
  });

  test("is empty when SPARKTOP_NODES is not set", () => {
    delete process.env.SPARKTOP_NODES;
    expect(nodesFromEnv()).toEqual([]);
  });

  test("a blank SPARKTOP_SSH_USER takes the default, as every other variable does", () => {
    process.env.SPARKTOP_NODES = "spark-a1b2.local";
    process.env.SPARKTOP_SSH_KEY = "/config/id_ed25519";
    process.env.SPARKTOP_SSH_USER = "  ";
    expect(nodesFromEnv()[0]?.username).toBe("root");
  });

  test("SPARKTOP_SSH_USER is trimmed, not taken with its surrounding space", () => {
    process.env.SPARKTOP_NODES = "spark-a1b2.local";
    process.env.SPARKTOP_SSH_KEY = "/config/id_ed25519";
    process.env.SPARKTOP_SSH_USER = " ubuntu ";
    expect(nodesFromEnv()[0]?.username).toBe("ubuntu");
  });
});

describe("controlEnabled", () => {
  test("is on when the variable is unset or blank", () => {
    delete process.env.SPARKTOP_DISABLE_CONTROL;
    expect(controlEnabled()).toBe(true);
    process.env.SPARKTOP_DISABLE_CONTROL = "";
    expect(controlEnabled()).toBe(true);
  });

  test("is off for the documented spellings", () => {
    for (const value of ["1", "true", "yes", "on"]) {
      process.env.SPARKTOP_DISABLE_CONTROL = value;
      expect(controlEnabled()).toBe(false);
    }
  });

  test("refuses a value it cannot interpret rather than leaving controls live", () => {
    process.env.SPARKTOP_DISABLE_CONTROL = "disable";
    expect(() => controlEnabled()).toThrow(/SPARKTOP_DISABLE_CONTROL must be 1, 0, true, false, yes, no, on or off/);
  });
});

describe("storePath", () => {
  test("falls back to the working directory for a blank value", () => {
    process.env.SPARKTOP_DATA = "  ";
    expect(storePath()).toEndWith("data/sparktop.db");
  });

  test("uses the configured path when there is one", () => {
    process.env.SPARKTOP_DATA = "/data/sparktop.db";
    expect(storePath()).toBe("/data/sparktop.db");
  });
});

describe("superseded intervals", () => {
  async function loadWith(over: Partial<AppConfig>): Promise<AppConfig> {
    const dir = configDir();
    const path = join(dir, "nodes.json");
    writeFileSync(path, JSON.stringify(over));
    try {
      return await loadConfig(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("moves a config left on the old defaults", async () => {
    const loaded = await loadWith({ fastIntervalMs: 1000, slowIntervalMs: 10_000 });
    expect(loaded.fastIntervalMs).toBe(DEFAULT_CONFIG.fastIntervalMs);
    expect(loaded.slowIntervalMs).toBe(DEFAULT_CONFIG.slowIntervalMs);
  });

  test("leaves a deliberately paired interval alone", async () => {
    const loaded = await loadWith({ fastIntervalMs: 1000, slowIntervalMs: 2000 });
    expect(loaded.fastIntervalMs).toBe(1000);
    expect(loaded.slowIntervalMs).toBe(2000);
  });
});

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

  test("folds the case and trailing dot DNS treats as the same host", () => {
    const folded = nodeIdentity({ host: "spark1.local", port: 22, username: "root" });
    expect(nodeIdentity({ host: "Spark1.Local.", port: 22, username: "root" })).toBe(folded);
    expect(buildNodeConfig({ ...input, host: "Spark1.Local." }).host).toBe("spark1.local");
  });

  test("leaves the username's case alone", () => {
    // POSIX account names are case-sensitive, so Root and root are two users.
    expect(nodeIdentity({ host: "h", port: 22, username: "Root" })).not.toBe(
      nodeIdentity({ host: "h", port: 22, username: "root" })
    );
  });

  test("leaves an IPv6 literal's case and colons alone", () => {
    expect(nodeIdentity({ host: "fe80::1", port: 22, username: "u" })).toBe(
      nodeIdentity({ host: "fe80::1", port: 22, username: "u" })
    );
  });
});

describe("numeric fields at the trust boundary", () => {
  /*
   * The port is a JSON field on a request body and a number in a hand-edited
   * registry; ssh2 takes either as-is, and setTimeout treats 0 and negatives as
   * "immediately". Both have to be refused where they arrive, since neither
   * fails anywhere near the input.
   */
  test("refuses a port outside 1-65535", () => {
    for (const port of [0, -1, 65_536, 22.5, Number.NaN]) {
      expect(() => buildNodeConfig({ ...input, port })).toThrow(/port/);
    }
  });

  test("accepts the boundary ports", () => {
    expect(buildNodeConfig({ ...input, port: 1 }).port).toBe(1);
    expect(buildNodeConfig({ ...input, port: 65_535 }).port).toBe(65_535);
    expect(buildNodeConfig(input).port).toBe(22);
  });

  test("refuses an interval that would make the poll a busy loop", () => {
    // 0 and -1 both reach setTimeout as "as soon as possible".
    for (const intervalMs of [0, -1000]) {
      expect(() => loadConfig(writeConfig({ ...input, intervalMs }))).toThrow(/intervalMs/);
    }
  });

  test("keeps a valid interval", async () => {
    const loaded = await loadConfig(writeConfig({ ...input, intervalMs: 2500 }));
    expect(loaded.nodes[0]!.intervalMs).toBe(2500);
  });
});

/** Write a one-node registry to a temp path and hand the path back. */
function writeConfig(node: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "sparktop-config-"));
  const path = join(dir, "nodes.json");
  writeFileSync(path, JSON.stringify({ nodes: [node] }));
  return path;
}
