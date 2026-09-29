import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Client } from "ssh2";
import { inspectContainer, listImages, planImageSwap, run } from "./control.ts";

/** A channel shaped like the one ssh2 hands an exec callback. */
class FakeChannel extends EventEmitter {
  stderr = new EventEmitter();
  closed = false;
  close(): void {
    this.closed = true;
  }
}

type Exec = (command: string, cb: (err: Error | null | undefined, stream: FakeChannel) => void) => void;

/**
 * A client whose every exec either replays a script or fails the way the real
 * one does, so these tests exercise the shipped command paths rather than a
 * restatement of them.
 */
function fakeClient(exec: Exec): Client {
  return { exec } as unknown as Client;
}

/** Run `command` and answer with `stdout` and an exit code. */
const replies = (outputs: Record<string, { stdout?: string; stderr?: string; code?: number }>): Exec => {
  return (command, cb) => {
    const ch = new FakeChannel();
    const key = Object.keys(outputs).find((k) => command.includes(k));
    const reply = key ? outputs[key]! : { code: 0, stdout: "" };
    process.nextTick(() => {
      if (reply.stderr) ch.stderr.emit("data", Buffer.from(reply.stderr));
      if (reply.stdout) ch.emit("data", Buffer.from(reply.stdout));
      ch.emit("exit", reply.code ?? 0);
      ch.emit("close");
    });
    cb(null, ch);
  };
};

describe("run", () => {
  test("a stream error rejects instead of taking the process down", async () => {
    // No 'error' listener on an EventEmitter means Node throws it, which in the
    // server is an uncaught exception. The connection dropping mid-command is
    // routine, not exotic.
    const client = fakeClient((_cmd, cb) => {
      const ch = new FakeChannel();
      process.nextTick(() => ch.emit("error", new Error("read ECONNRESET")));
      cb(null, ch);
    });
    await expect(run(client, "docker stop web", 5_000)).rejects.toThrow("ECONNRESET");
  });

  test("a timeout closes the channel so the remote command stops", async () => {
    let ch!: FakeChannel;
    const client = fakeClient((_cmd, cb) => {
      ch = new FakeChannel();
      cb(null, ch);
    });
    const started = Date.now();
    await expect(run(client, "docker pull ghcr.io/x/y", 20)).rejects.toThrow("timed out after 20ms");
    expect(ch.closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("the failure names the command that was running", async () => {
    const client = fakeClient((_cmd, cb) => {
      const ch = new FakeChannel();
      process.nextTick(() => ch.emit("error", new Error("socket hang up")));
      cb(null, ch);
    });
    await expect(run(client, "docker restart api", 5_000)).rejects.toThrow("docker restart api");
  });
});

describe("listImages", () => {
  test("parses a successful listing", async () => {
    const client = fakeClient(
      replies({ "docker images": { code: 0, stdout: "ghcr.io/m/vllm\tlatest\tabc123\t4.2GB\t2 days ago\n" } })
    );
    expect(await listImages(client)).toEqual([
      { repository: "ghcr.io/m/vllm", tag: "latest", id: "abc123", size: "4.2GB", created: "2 days ago" },
    ]);
  });

  test("an empty node lists nothing, and says so", async () => {
    const client = fakeClient(replies({ "docker images": { code: 0, stdout: "" } }));
    expect(await listImages(client)).toEqual([]);
  });

  test("a docker that will not answer is not an empty node", async () => {
    // Returning [] here renders as "this node has no images" and the operator
    // is left with no reason and no images to pick.
    const client = fakeClient(
      replies({ "docker images": { code: 125, stderr: "Cannot connect to the Docker daemon" } })
    );
    await expect(listImages(client)).rejects.toThrow("Cannot connect to the Docker daemon");
  });
});

describe("inspectContainer", () => {
  const INSPECT = `[{"Name":"/web","Config":{"Image":"ghcr.io/m/vllm","Labels":{"com.docker.compose.project":"p","com.docker.compose.service":"web","com.docker.compose.project.working_dir":"/srv/p","com.docker.compose.project.config_files":"/srv/p/compose.yml"}}}]`;

  test("reads the compose project behind a container", async () => {
    const client = fakeClient(replies({ "docker inspect": { code: 0, stdout: INSPECT } }));
    const info = await inspectContainer(client, "web");
    expect(info?.name).toBe("web");
    expect(info?.compose?.project).toBe("p");
  });

  test("a container docker does not know is null, not an error", async () => {
    const client = fakeClient(replies({ "docker inspect": { code: 1, stderr: "Error: No such container: web" } }));
    expect(await inspectContainer(client, "web")).toBeNull();
  });

  test("unreadable output is reported rather than read as unmanaged", async () => {
    // null here would tell the swap planner this container is not compose
    // managed, and it would plan a manual recreate on the strength of a
    // response nobody could parse.
    const client = fakeClient(replies({ "docker inspect": { code: 0, stdout: "permission denied\n" } }));
    await expect(inspectContainer(client, "web")).rejects.toThrow("not JSON");
  });
});

describe("planImageSwap", () => {
  test("a compose container is swapped through compose", async () => {
    const client = fakeClient(
      replies({
        "docker inspect": {
          code: 0,
          stdout: `[{"Name":"/web","Config":{"Image":"ghcr.io/m/vllm:0.1","Labels":{"com.docker.compose.project":"p","com.docker.compose.service":"web","com.docker.compose.project.working_dir":"/srv/p","com.docker.compose.project.config_files":"/srv/p/compose.yml"}}}]`,
        },
      })
    );
    const plan = await planImageSwap(client, "web", "ghcr.io/m/vllm:0.2");
    expect(plan.strategy).toBe("compose");
    expect(plan.steps.at(-1)).toContain("docker compose");
  });

  test("a failed inspect stops the plan instead of downgrading it", async () => {
    const client = fakeClient(replies({ "docker inspect": { code: 1, stderr: "Cannot connect to the Docker daemon" } }));
    await expect(planImageSwap(client, "web", "ghcr.io/m/vllm:0.2")).rejects.toThrow("Docker daemon");
  });
});
