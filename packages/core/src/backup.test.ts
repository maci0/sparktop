/**
 * Backup and restore, exercised against a real database file.
 *
 * The property that matters is not that `backup()` returns a directory: it is
 * that what comes back out of that directory opens as the database the server
 * had been writing to. Every test here writes through the public API, backs
 * up, and reads the result back through the public API — a restore path proven
 * only by inspecting files is a restore path nobody has actually used.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backup, latestBackup, pruneBackups, readManifest, restore, BACKUP_MANIFEST_NAME } from "./backup.ts";
import { HistoryDb } from "./store.ts";
import type { ClusterSnapshot, InferenceEndpoint, NodeSnapshot } from "./types.ts";

let root: string;
let dataPath: string;
let configPath: string;
let destDir: string;

beforeEach(() => {
  root = join(tmpdir(), `sparktop-backup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  dataPath = join(root, "data", "sparktop.db");
  configPath = join(root, "config", "nodes.json");
  destDir = join(root, "backups");
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ nodes: [{ id: "n1", host: "spark-a1b2.local" }] }), { mode: 0o600 });
});

/**
 * Every case here creates a database, copies it and reads the copy back, so
 * each one does a dozen real file operations. The default five-second cap is a
 * budget for in-memory tests and reads a slow disk as a failure.
 */
function fileTest(name: string, fn: () => void): void {
  test(name, fn, 120_000);
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function endpoint(over: Partial<InferenceEndpoint> = {}): InferenceEndpoint {
  return {
    id: "n1:8888",
    nodeId: "n1",
    nodeLabel: "spark-01",
    port: 8888,
    engine: "vllm",
    engineLabel: "vLLM",
    models: ["deepseek-v4"],
    reachable: true,
    requestsRunning: 1,
    requestsWaiting: 0,
    requestsFinishedTotal: 100,
    promptTokensTotal: 5000,
    generationTokensTotal: 1000,
    kvCachePct: 12,
    decodeTokensPerSec: 40,
    prefillTokensPerSec: 10,
    requestsPerMin: 6,
    cachedPromptTokensTotal: null,
    promptCacheHitPct: null,
    specAcceptanceRatePct: null,
    specMeanAcceptedLength: null,
    ttftMs: null,
    interTokenLatencyMs: null,
    perRequestDecodeTokensPerSec: null,
    prefillComputedTokensPerSec: null,
    latencyBasis: null,
    e2eLatencyMs: null,
    queueLatencyMs: null,
    prefillMs: null,
    decodeMs: null,
    specPerPosAcceptPct: null,
    mmCacheHitPct: null,
    prefixCacheHitPct: null,
    estimatedFlopsPerSec: null,
    estimatedReadBytesPerSec: null,
    estimatedWriteBytesPerSec: null,
    ...over,
  };
}

function snap(ts: number, endpoints: InferenceEndpoint[]): ClusterSnapshot {
  const node = {
    id: "n1",
    label: "spark-01",
    status: "online",
    host: "spark-a1b2.local",
    uptimeSec: 1000,
    os: "Ubuntu",
    kernel: "6.8",
    cpu: { cores: 20, usagePct: 12 },
    memory: { totalBytes: 1e10, usedBytes: 4e9 },
    gpu: { name: "GB10", utilPct: 55, vramTotalBytes: 1e10, vramUsedBytes: 5e9, powerDrawW: 120 },
    thermal: { maxC: 60 },
    fabric: { ports: [] },
    docker: { containers: [] },
    inference: endpoints,
  } as unknown as NodeSnapshot;
  return {
    ts,
    nodes: [node],
    fabric: { links: [], totalTrafficGbps: 0 },
    totals: {
      nodesOnline: 1,
      nodesTotal: 1,
      cpuUsagePct: 12,
      vramTotalBytes: 1e10,
      vramUsedBytes: 5e9,
      powerDrawW: 120,
      tokensPerSec: 40,
      promptTokensPerSec: 10,
      promptComputedTokensPerSec: 5,
      generationTokensTotal: 1000,
      promptTokensTotal: 5000,
      cachedPromptTokensTotal: 0,
    },
  } as unknown as ClusterSnapshot;
}

/** A store with a little history in it, closed the way a stopped server leaves it. */
function seeded(): HistoryDb {
  const store = new HistoryDb(dataPath, { sampleIntervalMs: 0 });
  store.record(snap(1_000, [endpoint({ generationTokensTotal: 1000, requestsFinishedTotal: 100 })]));
  store.record(snap(61_000, [endpoint({ generationTokensTotal: 1400, requestsFinishedTotal: 120 })]));
  store.record(snap(121_000, [endpoint({ generationTokensTotal: 1900, requestsFinishedTotal: 140 })]));
  return store;
}

describe("backup", () => {
  fileTest("a restored copy reads back as the history the server had written", () => {
    const store = seeded();
    const before = store.runs();
    const sampleCount = store.stats().samples;
    store.close();

    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T10:00:00Z") });
    expect(result.manifest.files.map((f) => f.name).sort()).toEqual(["nodes.json", "sparktop.db"]);

    // Restored somewhere else entirely, so nothing of the original can leak in.
    const restoredPath = join(root, "restored", "sparktop.db");
    const restoredConfig = join(root, "restored", "nodes.json");
    const out = restore(result.dir, { dataPath: restoredPath, configPath: restoredConfig });
    expect(out.restored.sort()).toEqual([restoredConfig, restoredPath].sort());

    const after = new HistoryDb(restoredPath, { sampleIntervalMs: 0 });
    expect(after.stats().samples).toBe(sampleCount);
    expect(after.samples(0).map((p) => p.tokensPerSec)).toEqual([40, 40, 40]);
    expect(after.runs()).toHaveLength(before.length);
    expect(after.runs()[0]!.tokensGenerated).toBe(before[0]!.tokensGenerated);
    expect(after.summary(0).requestsServed).toBe(before[0]!.requestsServed);
    after.close();

    expect(JSON.parse(readFileSync(restoredConfig, "utf8")).nodes[0].host).toBe("spark-a1b2.local");
  });

  fileTest("the copy is a whole database, not a fragment of a live one", () => {
    // The server writes while the backup runs, so the copy has to be taken from
    // a consistent snapshot; a file copy would capture whatever had flushed.
    const store = seeded();
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T11:00:00Z") });
    const dir = join(result.dir, "sparktop.db");
    expect(existsSync(`${dir}-wal`)).toBe(false);
    expect(existsSync(`${dir}-shm`)).toBe(false);

    // Writing afterwards cannot change what was captured.
    store.record(snap(181_000, [endpoint({ generationTokensTotal: 2400, requestsFinishedTotal: 160 })]));
    const copy = new HistoryDb(dir, { readonly: true, sampleIntervalMs: 0 });
    expect(copy.stats().samples).toBe(3);
    copy.close();
    store.close();
  });

  fileTest("a stateless deployment with no database is a skip, not a failure", () => {
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T12:00:00Z") });
    expect(result.skipped).toEqual([dataPath]);
    expect(result.manifest.files.map((f) => f.name)).toEqual(["nodes.json"]);
  });

  fileTest("nothing to back up at all fails rather than writing an empty backup", () => {
    rmSync(configPath);
    expect(() => backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T13:00:00Z") })).toThrow(
      /nothing to back up/
    );
    expect(latestBackup(destDir)).toBeNull();
  });

  fileTest("older backups are pruned to the retention count", () => {
    for (let h = 0; h < 5; h++) {
      backup({ dataPath, configPath, destDir, keep: 2, now: new Date(2026, 8, 29, h) });
    }
    const dirs = readdirSync(destDir).filter((d) => d.startsWith("sparktop-")).sort();
    expect(dirs).toHaveLength(2);
    expect(latestBackup(destDir)).toContain(dirs[1]!);
  });

  fileTest("the registry copy stays readable only by the operator", () => {
    const store = seeded();
    store.close();
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T14:00:00Z") });
    const mode = statSync(join(result.dir, "nodes.json")).mode & 0o777;
    expect(mode & 0o077).toBe(0);
    expect(readManifest(result.dir).notes.join(" ")).toContain("SPARKTOP_SECRET");
  });
});

describe("restore", () => {
  fileTest("refuses to overwrite a live store unless forced", () => {
    const store = seeded();
    store.close();
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T15:00:00Z") });

    expect(() => restore(result.dir, { dataPath, configPath })).toThrow(/already exists/);
    // The refusal left the original alone.
    const untouched = new HistoryDb(dataPath, { readonly: true, sampleIntervalMs: 0 });
    expect(untouched.stats().samples).toBe(3);
    untouched.close();

    const forced = restore(result.dir, { dataPath, configPath, force: true });
    expect(forced.restored).toContain(dataPath);
  });

  fileTest("a stale write-ahead log does not replay into the restored file", () => {
    // WAL replaying into a restored database is silent data corruption: the
    // old file's pages land on the new one. The sidecars have to go.
    const store = seeded();
    store.close();
    writeFileSync(`${dataPath}-wal`, "not a real wal");
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T16:00:00Z") });
    restore(result.dir, { dataPath, configPath, force: true });
    expect(existsSync(`${dataPath}-wal`)).toBe(false);
    const after = new HistoryDb(dataPath, { readonly: true, sampleIntervalMs: 0 });
    expect(after.stats().samples).toBe(3);
    after.close();
  });

  fileTest("a damaged copy is rejected before anything is overwritten", () => {
    const store = seeded();
    store.close();
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T17:00:00Z") });
    const copyPath = join(result.dir, "sparktop.db");
    const bytes = readFileSync(copyPath);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(copyPath, bytes);

    expect(() => restore(result.dir, { dataPath, configPath, force: true })).toThrow(/checksum/);
    const intact = new HistoryDb(dataPath, { readonly: true, sampleIntervalMs: 0 });
    expect(intact.stats().samples).toBe(3);
    intact.close();
  });

  fileTest("a missing file is a failure, not a partial restore", () => {
    const store = seeded();
    store.close();
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T18:00:00Z") });
    rmSync(join(result.dir, "nodes.json"));
    expect(() => restore(result.dir, { dataPath, configPath, force: true })).toThrow(/incomplete/);
  });

  fileTest("a directory that is not a backup is refused", () => {
    const notOne = join(root, "not-a-backup");
    mkdirSync(notOne, { recursive: true });
    writeFileSync(join(notOne, "sparktop.db"), "junk");
    expect(() => restore(notOne, { dataPath, configPath, force: true })).toThrow(/not a sparktop backup/);
  });

  fileTest("a manifest that does not parse is refused rather than trusted", () => {
    // A half-written manifest is what a power cut mid-backup leaves behind.
    // Guessing at the contents would mean restoring whatever happened to be in
    // the directory, so an unparseable one has to stop the restore.
    const store = seeded();
    store.close();
    const result = backup({ dataPath, configPath, destDir, now: new Date("2026-09-29T19:00:00Z") });
    writeFileSync(join(result.dir, BACKUP_MANIFEST_NAME), '{"version":1,"files":[{"name":"spo');
    expect(() => restore(result.dir, { dataPath, configPath, force: true })).toThrow();
  });
});

describe("pruneBackups", () => {
  fileTest("removes the oldest first and never touches unrelated files", () => {
    const store = seeded();
    store.close();
    const strays = join(destDir, "notes");
    mkdirSync(destDir, { recursive: true });
    for (let d = 0; d < 4; d++) mkdirSync(join(destDir, `sparktop-2026-01-0${d}`));
    mkdirSync(strays);
    const removed = pruneBackups(destDir, 1);
    expect(removed).toHaveLength(3);
    expect(existsSync(strays)).toBe(true);
    expect(existsSync(join(destDir, "sparktop-2026-01-03"))).toBe(true);
    expect(existsSync(join(destDir, BACKUP_MANIFEST_NAME))).toBe(false);
  });
});
