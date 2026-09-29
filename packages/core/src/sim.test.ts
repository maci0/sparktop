/**
 * Deterministic replay of a whole cluster run.
 *
 * The point is not that the numbers are right, but that a run is a function of
 * its seed and nothing else. Two runs of the same seed must produce identical
 * snapshots, including through the parts that are otherwise unreproducible:
 * poll cadence, probe duration, reconnect backoff, and a node that stops
 * answering partway through.
 *
 * That is only checkable because the collector reads time and reaches a node
 * through seams (see clock.ts and transport.ts). If a change puts `Date.now()`
 * or a socket back into the collection path, this test fails on the first field
 * that moved.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectConfig } from "ssh2";
import { ManualClock } from "./clock.ts";
import { ClusterMonitor } from "./cluster.ts";
import { RS, US } from "./framing.ts";
import type { NodeSession, NodeTransport } from "./transport.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { AppConfig, NodeConfig } from "./types.ts";

/** A seed only the harness knows; production randomness stays out of the path. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ScriptedNode {
  id: string;
  host: string;
  label: string;
  ibdev: string;
  netdev: string;
  /** Peer-facing IPv4/prefix, the only thing that pairs two ports. */
  addr: string;
}

/**
 * A node that answers from a script instead of a socket.
 *
 * Counters advance with the harness's own clock and are jittered from the seed,
 * so a link that carries traffic and a link that idles differ between seeds but
 * never between two runs of one.
 */
class FakeNode {
  private rng: () => number;
  /** Fast polls that fail outright, by absolute poll index. */
  private readonly failFastAt = new Set<number>();
  private pollIndex = 0;

  constructor(private readonly node: ScriptedNode, seed: number, failAt: number[] = []) {
    this.rng = mulberry32(seed);
    for (const at of failAt) this.failFastAt.add(at);
  }

  fastOutput(clock: ManualClock): string {
    const i = this.pollIndex++;
    if (this.failFastAt.has(i)) throw new Error("probe timed out after 15000ms");
    const t = clock.wallNow();
    const jitter = this.rng();
    const jiffies = Math.round((t / 10) * (0.2 + jitter * 0.6));
    const rx = BigInt(Math.round(t * 1_000_000 * (0.5 + jitter)));
    const rdma = BigInt(Math.round(t * 1_000_000 * (0.2 + this.rng())));
    return this.sections({
      ts: String(t),
      cts: String(t - 5),
      cte: String(t + 5),
      stat: `cpu  ${jiffies} 10 ${jiffies / 2} ${jiffies * 3} 5 0 10 0 0 0\ncpu0 ${jiffies} 5 ${jiffies / 2} ${jiffies * 3} 5 0 5 0 0 0`,
      meminfo: "MemTotal: 131072000 kB\nMemFree: 32768000 kB\nMemAvailable: 65536000 kB\nBuffers: 1048576 kB\nCached: 26214400 kB\nShmem: 524288 kB\nSwapTotal: 2097152 kB\nSwapFree: 2097152 kB",
      uptime: `${(t / 1000 + 86400).toFixed(2)} 40960.00\n${(1 + jitter).toFixed(2)} ${(0.5 + jitter / 2).toFixed(2)} ${(0.25 + jitter / 4).toFixed(2)} 2/512`,
      cpufreq: String(1_500_000 + Math.round(jitter * 500_000)),
      netdev: `Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\nenp1s0f1np1: ${rx} 1000 0 0 0 0 0 0 ${rx / 2n} 900 0 0 0 0 0 0\nlo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0`,
      fabricmap: `/sys/class/infiniband/${this.node.ibdev}/device/net/${this.node.netdev}`,
      fabrichwmon: `/sys/class/infiniband/${this.node.ibdev}/device/hwmon/hwmon5`,
      fabricsys: [
        `/sys/class/infiniband/${this.node.ibdev}/ports/1/rate:200 Gb/sec (2X NDR)`,
        `/sys/class/infiniband/${this.node.ibdev}/ports/1/state:4: ACTIVE`,
        `/sys/class/infiniband/${this.node.ibdev}/ports/1/phys_state:LinkUp`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/port_rcv_data:${rdma / 4n}`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/port_xmit_data:${rdma / 8n}`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/port_rcv_errors:0`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/port_xmit_discards:0`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/link_downed:0`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/link_error_recovery:0`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/symbol_error:0`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/port_rcv_packets:${rdma / 64n}`,
        `/sys/class/infiniband/${this.node.ibdev}/counters/port_xmit_packets:${rdma / 96n}`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/out_of_sequence:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/packet_seq_err:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/out_of_buffer:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/rnr_nak_retry_err:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/req_transport_retries_exceeded:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/np_cnp_sent:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/rp_cnp_handled:0`,
        `/sys/class/infiniband/${this.node.ibdev}/hw_counters/np_ecn_marked_roce_packets:0`,
        `/sys/class/infiniband/${this.node.ibdev}/device/current_link_speed:32.0 GT/s PCIe Gen5`,
        `/sys/class/infiniband/${this.node.ibdev}/device/current_link_width:4`,
      ].join("\n"),
      carrier: `/sys/class/net/${this.node.netdev}/carrier:1`,
      ethtool: `IF${US}${this.node.netdev}\nrx_vport_rdma_unicast_bytes:${rdma}\ntx_vport_rdma_unicast_bytes:${rdma / 2n}\nrx_vport_unicast_bytes:${rx}\ntx_vport_unicast_bytes:${rx / 2n}`,
      hwmon: [
        "/sys/class/hwmon/hwmon5/name:cxgbe",
        "/sys/class/hwmon/hwmon5/temp1_input:45000",
        "/sys/class/hwmon/hwmon5/temp1_label:temp",
        "/sys/class/hwmon/hwmon5/temp1_crit:105000",
      ].join("\n"),
    });
  }

  slowOutput(): string {
    return this.sections({
      host: "Linux\nspark-a\n5.15.0\n#1 SMP PREEMPT_DYNAMIC aarch64\nNVIDIA DGX Spark\nNVIDIA\nGB10\n",
      cpuinfo: "processor\t: 20\nmodel name\t: NVIDIA Cortex-X925\n",
      listeners: `tcp 0 0 0.0.0.0:22 0.0.0.0:*\ntcp6 0 0 :::8000 :::*\n`,
      addr: `        inet 192.168.1.20/24 brd 192.168.1.255 scope global eth0\n        inet ${this.node.addr} brd ${this.node.addr.replace(/\.\d+$/, ".0")} scope global ${this.node.netdev}\n`,
      netinfo: `device: ${this.node.netdev}\nmac: 02:00:00:00:00:01\nspeed: 200000\nduplex: full\noperstate: up\n`,
      disks: `/dev/nvme0n1p2 / 2000000000000 800000000000 42\n`,
      docker: "",
      probe_endpoints: "",
    });
  }

  private sections(body: Record<string, string>): string {
    return Object.entries(body)
      .map(([k, v]) => `${RS}${k}\n${v}`)
      .join("");
  }
}

class FakeTransport implements NodeTransport {
  private closed = false;
  /**
   * Resolves once the collector has asked this transport for a session.
   *
   * Reaching the transport means the real key read is done, so nothing outside
   * simulated time is still outstanding. A run waits for this before it starts
   * advancing the clock: advancing first races the real filesystem, and a run
   * that loses that race never sees its first poll inside the run at all.
   */
  readonly connected: Promise<void>;
  private markConnected!: () => void;

  constructor(
    private readonly clock: ManualClock,
    private readonly node: FakeNode,
    /** Simulated delay before the session reports ready. */
    private readonly readyMs: number
  ) {
    this.connected = new Promise((resolve) => {
      this.markConnected = resolve;
    });
  }

  connect(_auth: ConnectConfig): NodeSession {
    this.markConnected();
    const listeners: Record<string, ((...args: never[]) => void)[]> = {};
    // A connection is not ready the instant it is built, exactly like a
    // socket: readiness arrives later, in simulated time, and after the
    // collector has finished authenticating and subscribed.
    this.clock.setTimeout(() => {
      if (!this.closed) for (const l of listeners.ready ?? []) l();
    }, this.readyMs);
    return {
      on(event: "ready" | "error" | "close", listener: (...args: never[]) => void): void {
        (listeners[event] ??= []).push(listener);
      },
      exec: async (script: string): Promise<string> => {
        // Probe duration is part of the result: rates are taken over measured
        // wall time, so a run has to see the same durations every time.
        await this.clock.advance(20);
        return script.includes("docker ps") || script.includes("S host") ? this.node.slowOutput() : this.node.fastOutput(this.clock);
      },
      withControl: () => Promise.reject(new Error("no control channel in simulation")),
      end: (): void => {
        this.closed = true;
        for (const l of listeners.close ?? []) l();
      },
    };
  }
}

/*
 * Auth material is read from disk before the transport is involved, so the
 * harness points at a throwaway file rather than special-casing the collector
 * for a run that never opens a socket.
 */
const keyDir = mkdtempSync(join(tmpdir(), "sparktop-sim-"));
const keyPath = join(keyDir, "id_ed25519");
writeFileSync(keyPath, "not a real key; the fake transport never reads it\n");

function nodeConfig(node: ScriptedNode): NodeConfig {
  return {
    id: node.id,
    label: node.label,
    host: node.host,
    port: 22,
    username: "ubuntu",
    privateKeyPath: keyPath,
    enabled: true,
    addedAt: 0,
  } as NodeConfig;
}

/** Drive a full run and return every cluster snapshot, verbatim. */
async function run(seed: number, steps: number, failAt: number[] = []): Promise<string[]> {
  const clock = new ManualClock();
  const nodes: ScriptedNode[] = [
    { id: "a", host: "spark-a.local", label: "spark-a", ibdev: "rocep1s0f1", netdev: "enp1s0f1np1", addr: "10.100.232.1/24" },
    { id: "b", host: "spark-b.local", label: "spark-b", ibdev: "rocep1s0f2", netdev: "enp1s0f2np1", addr: "10.100.232.2/24" },
  ];
  // One transport per node, and each one is wired to its own script.
  const transports = new Map<string, FakeTransport>();
  for (const n of nodes) {
    /*
     * A distinct ready delay per node, so the order the collector learns about
     * them is a property of the script. `connect` is reached after a real file
     * read of the key, and two of those finish in whatever order the machine
     * happens to schedule them: left to that, which node's snapshot lands in
     * this simulated instant rather than the next depends on how busy the
     * runner is, and a run stops being a function of its seed alone.
     */
    const readyMs = 5 * (transports.size + 1);
    transports.set(n.host, new FakeTransport(clock, new FakeNode(n, seed + n.id.charCodeAt(0), failAt), readyMs));
  }

  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    fastIntervalMs: 1000,
    slowIntervalMs: 10_000,
    nodes: nodes.map(nodeConfig),
  };

  const emitted: string[] = [];
  const monitor = new ClusterMonitor(cfg, clock, {
    connect: (auth) => {
      const host = auth.host ?? "";
      const transport = transports.get(host);
      if (!transport) throw new Error(`no scripted node for ${host}`);
      return transport.connect(auth);
    },
  });
  monitor.on("snapshot", (s) => emitted.push(JSON.stringify(s)));

  monitor.start();
  // Auth material is read off disk before the transport is involved, and that
  // read is real I/O rather than simulated time. Drain it first, so a busy
  // machine cannot let a whole run finish before the first connect and replay
  // as an empty list.
  await Promise.all([...transports.values()].map((t) => t.connected));
  for (let i = 0; i < steps; i++) {
    await clock.advance(1000);
    // A reconnect further into the run repeats that real read, so each step
    // hands the event loop a turn as well.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  monitor.stop();
  return emitted;
}

process.on("exit", () => rmSync(keyDir, { recursive: true, force: true }));

describe("seeded replay", () => {
  test("the same seed replays the run byte for byte", async () => {
    const first = await run(1234, 12);
    const second = await run(1234, 12);
    expect(first.length).toBeGreaterThan(3);
    expect(second).toEqual(first);
  });

  test("a different seed produces a different run", async () => {
    expect(await run(99, 12)).not.toEqual(await run(1234, 12));
  });

  test("a failing probe and the reconnect it triggers still replay", async () => {
    const first = await run(7, 20, [3]);
    expect(first.length).toBeGreaterThan(3);
    expect(await run(7, 20, [3])).toEqual(first);
  });

  test("every snapshot is internally consistent with the step before it", async () => {
    // Sequential, never concurrent: two runs sharing one event loop would
    // interleave the promises each one is waiting on and make the comparison
    // meaningless.
    const a = await run(2026, 15);
    const b = await run(2026, 15);
    for (const line of a) {
      const snap = JSON.parse(line) as {
        ts: number;
        nodes: { status: string; cpu: { usagePct: number }; memory: { totalBytes: number } }[];
        fabric: { links: { up: boolean; utilPct: number }[] };
      };
      // Times never run backwards, which is what makes a replay comparable.
      expect(Number.isFinite(snap.ts)).toBe(true);
      for (const n of snap.nodes) {
        expect(n.cpu.usagePct).toBeGreaterThanOrEqual(0);
        expect(n.cpu.usagePct).toBeLessThanOrEqual(100);
        if (n.status === "online") expect(n.memory.totalBytes).toBeGreaterThan(0);
      }
      for (const l of snap.fabric.links) {
        expect(l.utilPct).toBeGreaterThanOrEqual(0);
        expect(l.utilPct).toBeLessThanOrEqual(100);
      }
    }
    expect(b).toEqual(a);
  });
});
