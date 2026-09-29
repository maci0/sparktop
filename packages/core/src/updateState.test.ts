import { describe, expect, test } from "bun:test";
import { createUpdateState } from "./updateState.ts";
import type { SparktopUpdate } from "./updates.ts";
import type { ClusterSnapshot, NodeSnapshot } from "./types.ts";

const SELF: SparktopUpdate = {
  checkedAt: 0,
  currentCommit: "abc",
  latestCommit: "abc",
  updateAvailable: false,
  behindBy: 0,
  latestMessage: null,
  latestUrl: null,
  error: null,
};

function node(id: string, overrides: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return {
    id,
    status: "online",
    docker: { containers: [], images: 0 },
    ...overrides,
  } as unknown as NodeSnapshot;
}

function snap(nodes: NodeSnapshot[]): ClusterSnapshot {
  return { nodes } as unknown as ClusterSnapshot;
}

describe("update state", () => {
  test("serves a second request from the cache", async () => {
    let calls = 0;
    const updateState = createUpdateState({
      latest: () => snap([]),
      collector: () => undefined,
      now: () => 0,
      checkSelf: async () => {
        calls++;
        return SELF;
      },
    });

    const first = await updateState(false);
    const second = await updateState(false);
    expect(calls).toBe(1);
    expect(second).toBe(first);
  });

  test("checks again once the hour is up", async () => {
    let calls = 0;
    let clock = 0;
    const updateState = createUpdateState({
      latest: () => snap([]),
      collector: () => undefined,
      now: () => clock,
      checkSelf: async () => {
        calls++;
        return SELF;
      },
    });

    await updateState(false);
    clock = 3_600_001;
    await updateState(false);
    expect(calls).toBe(2);
  });

  test("a forced refresh bypasses the cache", async () => {
    let calls = 0;
    const updateState = createUpdateState({
      latest: () => snap([]),
      collector: () => undefined,
      now: () => 0,
      checkSelf: async () => {
        calls++;
        return SELF;
      },
    });

    await updateState(false);
    await updateState(true);
    expect(calls).toBe(2);
  });

  test("concurrent refreshes share one round of checks", async () => {
    let calls = 0;
    const updateState = createUpdateState({
      latest: () => snap([]),
      collector: () => undefined,
      now: () => 0,
      checkSelf: async () => {
        calls++;
        return SELF;
      },
    });

    await Promise.all([updateState(true), updateState(true), updateState(true)]);
    expect(calls).toBe(1);
  });

  test("an offline node costs no image checks", async () => {
    let calls = 0;
    const updateState = createUpdateState({
      latest: () => snap([node("n1", { status: "offline" })]),
      collector: () => {
        calls++;
        return undefined;
      },
      now: () => 0,
      checkSelf: async () => SELF,
    });

    const payload = await updateState(false);
    expect(calls).toBe(0);
    expect(payload.images).toHaveLength(0);
  });
});
