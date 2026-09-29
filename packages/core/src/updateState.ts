/**
 * The read-only update check behind `GET /api/updates`.
 *
 * The aggregation lives here rather than in the server because it is domain
 * logic over the cluster: it joins the two checks in `updates.ts` with the
 * nodes the collector already holds, and the server's only job is to hand the
 * result to a route.
 */

import { checkImageUpdate, checkSparktopUpdate, type ImageUpdate, type SparktopUpdate } from "./updates.ts";
import type { NodeCollector } from "./node.ts";
import type { ClusterSnapshot, UpdatePayload } from "./types.ts";

/** How long an update check is reused before the network is asked again. */
const UPDATE_CACHE_TTL_MS = 3_600_000;

export interface UpdateStateDeps {
  /** The most recent snapshot, or null before the first one has landed. */
  latest(): ClusterSnapshot | null;
  /** A node's collector, or undefined when no such node is registered. */
  collector(nodeId: string): NodeCollector | undefined;
  /** Monotonic clock, for the cache age. Overridable so a test can age it. */
  now?(): number;
  /** Overridable so the cache can be exercised without reaching the network. */
  checkSelf?: () => Promise<SparktopUpdate>;
  checkImage?: typeof checkImageUpdate;
}

/**
 * Build the update state, cached.
 *
 * The GitHub API is rate-limited unauthenticated and a registry query costs a
 * round trip from every node, so results are held for an hour unless a refresh
 * is asked for explicitly. `fetchedAt` is a monotonic reading while the
 * payload's own `checkedAt` stays a wall-clock instant for display: the TTL
 * counts elapsed time, and measured against the wall clock a step forward
 * expires the cache on every request in a burst, which is the request storm
 * the cache exists to prevent.
 */
export function createUpdateState(deps: UpdateStateDeps): (force: boolean) => Promise<UpdatePayload> {
  const now = deps.now ?? (() => performance.now());
  const checkSelf = deps.checkSelf ?? (() => checkSparktopUpdate());
  const checkImage = deps.checkImage ?? checkImageUpdate;
  let cache: { fetchedAt: number; data: UpdatePayload } | null = null;
  /** The check currently running, so concurrent refreshes share one round of queries. */
  let inFlight: Promise<UpdatePayload> | null = null;

  return (force: boolean): Promise<UpdatePayload> => {
    if (!force && cache && now() - cache.fetchedAt < UPDATE_CACHE_TTL_MS) {
      return Promise.resolve(cache.data);
    }
    /*
     * Every check costs a registry query per node, and a refresh is one click
     * away from being several at once: two dashboards opening together, a
     * double click, a client retrying. An in-progress check is joined rather
     * than started again, which is also what stops two refreshes from writing
     * the cache with two different answers.
     */
    if (inFlight) return inFlight;

    inFlight = (async (): Promise<UpdatePayload> => {
      const sparktop = await checkSelf();

      // Image checks touch each node, so only ask about running containers, and
      // only once per distinct image.
      const images: ImageUpdate[] = [];
      for (const node of deps.latest()?.nodes ?? []) {
        if (node.status !== "online") continue;
        const collector = deps.collector(node.id);
        if (!collector) continue;
        const seen = new Set<string>();
        for (const c of node.docker.containers) {
          if (c.state !== "running" || seen.has(c.image)) continue;
          seen.add(c.image);
          try {
            images.push(await collector.withClient((cl) => checkImage(cl, node.id, c.name, c.image)));
          } catch (e) {
            // One unreachable node must not lose the answers from the others.
            images.push({
              nodeId: node.id,
              container: c.name,
              image: c.image,
              localDigest: null,
              remoteDigest: null,
              updateAvailable: false,
              error: (e as Error).message,
            });
          }
        }
      }

      const data: UpdatePayload = { sparktop, images, checkedAt: Date.now() };
      cache = { fetchedAt: now(), data };
      return data;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}
