/**
 * Static file serving for the built web UI.
 *
 * The bundle is the only thing a visitor waits on, so this decides what crosses
 * the wire: which bodies are deflated, which are cached hard, and which can be
 * answered with a 304 instead of the file again.
 */

import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/**
 * Headers applied to every static response.
 *
 * `nosniff` because the handler answers from a path-derived content type and
 * nothing else checks it; `DENY` on framing because the dashboard embeds
 * nothing and has no reason to be framed; and a referrer policy that keeps the
 * token a WebSocket client may put in the query string off any outbound link.
 */
export const STATIC_SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

/**
 * Content-Security-Policy for the shell.
 *
 * `script-src` inherits `default-src 'self'` and the Vite bundle loads no inline
 * or third-party script. `style-src` has to keep `'unsafe-inline'` because the
 * chart and layout code set element styles, and `frame-ancestors 'none'` is
 * the modern spelling of the same ground `x-frame-options` covers.
 */
export const STATIC_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Text types worth compressing. Everything else in a build (webp, avif, png,
 * woff2) is already in a compressed format, so deflating it costs CPU and
 * buys nothing.
 */
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".svg", ".txt", ".map"]);
/** Below this the gzip header and framing cost more than the body saves. */
const COMPRESS_MIN_BYTES = 1024;
/**
 * Highest effort, because every body here is deflated once and then re-sent for
 * as long as the build lives: the bundle is cached by the browser for a year,
 * so the work is amortised over every load after the first.
 */
const COMPRESS_LEVEL = 9;
/** Distinct files in a build; the bound only keeps a stale map from growing. */
const COMPRESS_CACHE_LIMIT = 64;

const compressedBodies = new Map<string, { mtimeMs: number; gzip: Blob }>();

/** Deflate once per (file, mtime) and reuse: assets are immutable and refetched. */
async function gzipBody(path: string, file: Blob, mtimeMs: number): Promise<Blob> {
  const hit = compressedBodies.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit.gzip;
  const gzip = new Blob([Bun.gzipSync(new Uint8Array(await file.arrayBuffer()), { level: COMPRESS_LEVEL })]);
  if (compressedBodies.size >= COMPRESS_CACHE_LIMIT) {
    const oldest = compressedBodies.keys().next();
    if (!oldest.done) compressedBodies.delete(oldest.value);
  }
  compressedBodies.set(path, { mtimeMs, gzip });
  return gzip;
}

/** True when the client accepts gzip at a non-zero quality. */
function acceptsGzip(req: Request): boolean {
  const header = req.headers.get("accept-encoding");
  if (!header) return false;
  for (const token of header.split(",")) {
    const [name, ...params] = token.trim().split(";");
    if (name?.toLowerCase() !== "gzip" && name?.trim() !== "*") continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    return q === undefined || Number.parseFloat(q.slice(2)) > 0;
  }
  return false;
}

/**
 * A request handler for `webRoot`, falling back to the SPA shell for
 * client-side routes.
 */
export function createStaticHandler(webRoot: string): (req: Request, pathname: string) => Promise<Response> {
  return async function serveStatic(req, pathname) {
    if (!existsSync(webRoot)) {
      return new Response(
        "sparktop web UI is not built.\n\nRun: bun run build:web\n\nThe API and WebSocket endpoints are available regardless.",
        { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }
    /*
     * Reject traversal before touching the filesystem. A malformed escape
     * sequence is a bad request rather than a reason to fall through to the
     * shell.
     */
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return new Response("Bad request", { status: 400, headers: STATIC_SECURITY_HEADERS });
    }
    const rel = decoded.replace(/^\/+/, "");
    const target = resolve(webRoot, rel);
    /*
     * Containment is compared on a path boundary, not as a string prefix: a
     * sibling directory whose name merely begins with the web root
     * (`/srv/web` and `/srv/web-secrets`) also satisfies `startsWith`, so
     * `/../web-secrets/id_rsa` would be read and served.
     */
    if (target !== webRoot && !target.startsWith(webRoot + sep)) {
      return new Response("Forbidden", { status: 403, headers: STATIC_SECURITY_HEADERS });
    }

    let file = Bun.file(target);
    if (!(await file.exists())) {
      /*
       * Only client-side routes fall back to the shell. A request that names a
       * file extension is asking for an asset, and answering it with index.html
       * returns HTML under a 200 — so a missing image decodes as garbage
       * instead of failing cleanly, and a missing script fails somewhere far
       * from the cause.
       */
      if (rel !== "" && /\.[a-z0-9]{2,5}$/i.test(rel)) {
        return new Response("Not found", { status: 404 });
      }
      file = Bun.file(join(webRoot, "index.html"));
    }
    if (!(await file.exists())) return new Response("Not found", { status: 404 });

    // `file.name` is the shell when the request fell back, so it is the path
    // whose mtime and length describe the bytes actually being sent.
    const sourcePath = file.name ?? target;
    const ext = sourcePath.slice(sourcePath.lastIndexOf("."));
    const compressible = COMPRESSIBLE.has(ext.toLowerCase());

    const headers: Record<string, string> = {
      "content-type": MIME[ext] ?? "application/octet-stream",
      ...STATIC_SECURITY_HEADERS,
    };
    // The policy applies to documents, which are the only responses a script
    // ever executes; sending it with a stylesheet or an image costs bytes and
    // buys nothing.
    if (ext === ".html") headers["content-security-policy"] = STATIC_CSP;
    // Vite emits content-hashed asset names, so they are safe to cache hard.
    headers["cache-control"] = rel.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    // The body differs by encoding, so a shared cache must key on the request's
    // encoding or it will hand a gzip body to a client that cannot decode it.
    if (compressible) headers["vary"] = "Accept-Encoding";

    const stat = statSync(sourcePath);
    const mtimeMs = Math.floor(stat.mtimeMs);
    headers["last-modified"] = new Date(mtimeMs).toUTCString();

    /*
     * Compress only what is worth it and only when asked: a small file ships
     * larger than it arrived, and an unsolicited encoding is a response some
     * clients refuse outright.
     */
    let body: BodyInit = file;
    let tag = "id";
    if (compressible && stat.size >= COMPRESS_MIN_BYTES && acceptsGzip(req)) {
      const gzip = await gzipBody(sourcePath, file, mtimeMs);
      body = gzip;
      tag = "gz";
      headers["content-encoding"] = "gzip";
      headers["content-length"] = String(gzip.size);
    }
    /*
     * The validator describes the bytes actually sent, so a client holding the
     * gzip copy is never handed the identity one as a match, or the reverse.
     * It is weak: mtime and length can be fooled by a file copied with its
     * timestamps intact, which is not the failure mode worth guarding here.
     */
    const etag = `W/"${tag}-${stat.size}-${mtimeMs}"`;
    headers["etag"] = etag;

    const inm = req.headers.get("if-none-match");
    if (inm && inm.split(",").some((t) => t.trim() === etag)) {
      return new Response(null, { status: 304, headers });
    }

    return new Response(body, { headers });
  };
}
