import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createStaticHandler } from "./static";

const WEB_ROOT = join(import.meta.dir, "..", "test", "webroot");
const serve = createStaticHandler(WEB_ROOT);

const get = (path: string, headers: Record<string, string> = {}) =>
  serve(new Request(`http://localhost${path}`, { headers }), path);

describe("static handler", () => {
  test("compresses a large text asset when the client accepts gzip", async () => {
    const res = await get("/assets/app-abc123.js", { "accept-encoding": "gzip, deflate, br" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toBe("Accept-Encoding");

    const sent = Number(res.headers.get("content-length"));
    const original = Bun.file(join(WEB_ROOT, "assets", "app-abc123.js")).size;
    expect(sent).toBeLessThan(original);

    // The body must still be the whole file, not a truncated copy.
    const gz = Buffer.from(await res.arrayBuffer());
    expect(gz.byteLength).toBe(sent);
    expect(Bun.gunzipSync(gz).byteLength).toBe(original);
  });

  test("serves the identity encoding to a client that does not accept gzip", async () => {
    const res = await get("/assets/app-abc123.js");
    expect(res.headers.get("content-encoding")).toBeNull();
    expect((await res.arrayBuffer()).byteLength).toBe(Bun.file(join(WEB_ROOT, "assets", "app-abc123.js")).size);
  });

  test("honours gzip;q=0", async () => {
    const res = await get("/assets/app-abc123.js", { "accept-encoding": "gzip;q=0, deflate" });
    expect(res.headers.get("content-encoding")).toBeNull();
  });

  test("leaves already-compressed formats alone", async () => {
    const res = await get("/variants/nvidia.webp", { "accept-encoding": "gzip" });
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("vary")).toBeNull();
    expect((await res.arrayBuffer()).byteLength).toBe(44);
  });

  test("skips compression below the size worth the framing", async () => {
    const res = await get("/", { "accept-encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
  });

  test("content-hashed assets are immutable, everything else revalidates", async () => {
    expect((await get("/assets/app-abc123.js")).headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable"
    );
    expect((await get("/")).headers.get("cache-control")).toBe("no-cache");
  });

  test("a matching ETag revalidates to 304 with no body", async () => {
    const first = await get("/assets/app-abc123.js", { "accept-encoding": "gzip" });
    const etag = first.headers.get("etag");
    expect(etag).not.toBeNull();

    const second = await get("/assets/app-abc123.js", { "accept-encoding": "gzip", "if-none-match": etag! });
    expect(second.status).toBe(304);
    expect(await second.arrayBuffer()).toHaveLength(0);
  });

  test("the ETag differs per encoding, so a gzip copy cannot satisfy an identity request", async () => {
    const gz = (await get("/assets/app-abc123.js", { "accept-encoding": "gzip" })).headers.get("etag");
    const id = (await get("/assets/app-abc123.js")).headers.get("etag");
    expect(gz).not.toBe(id);

    const res = await get("/assets/app-abc123.js", { "if-none-match": gz! });
    expect(res.status).toBe(200);
  });

  test("client-side routes fall back to the shell", async () => {
    const res = await get("/anything/deep", { "accept-encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("a missing asset is a 404, not the shell", async () => {
    expect((await get("/assets/missing-deadbeef.js")).status).toBe(404);
  });

  test("refuses traversal out of the web root", async () => {
    expect((await get("/../package.json")).status).toBe(403);
  });

  test("reports an unbuilt UI instead of throwing", async () => {
    const missing = createStaticHandler(join(WEB_ROOT, "does-not-exist"));
    const res = await missing(new Request("http://localhost/"), "/");
    expect(res.status).toBe(503);
  });
});
