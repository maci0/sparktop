/**
 * CycloneDX SBOM, generated from the committed lockfile.
 *
 * A lockfile already holds the two facts an inventory needs: the exact version
 * every dependency resolved to and the sha512 of the tarball it came from. So
 * the inventory is a read of a file the build already trusts, which means no
 * scanner, no advisory fetch and no new dependency to keep patched.
 *
 * Run it per release and attach the output. A consumer who cannot see what
 * shipped has to take the word of whoever shipped it.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** CycloneDX 1.6 is what osv-scanner, grype and trivy all read. */
const SPEC_VERSION = "1.6";
const BOM_FORMAT = "CycloneDX";

/** Walk up from this file for the lockfile, so the script runs from anywhere. */
const PROJECT_MARKER = "bun.lock";

/** A `workspace:packages/core` version, as opposed to a registry version. */
const WORKSPACE_PREFIX = "workspace:";

export interface LockWorkspace {
  name: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface Lockfile {
  workspaces: Record<string, LockWorkspace>;
  packages: Record<string, LockEntryTuple>;
}

/** `[name@version, registryUrl, edges, integrity]`, trailing parts optional. */
export type LockEntryTuple = [string, string?, Record<string, unknown>?, string?];

export interface BomComponent {
  type: "library" | "application";
  "bom-ref": string;
  group?: string;
  name: string;
  version: string;
  purl: string;
  scope: "required" | "optional";
  hashes?: { alg: string; content: string }[];
  licenses?: { license: { id: string } }[];
  properties?: { name: string; value: string }[];
}

export interface Bom {
  bomFormat: string;
  specVersion: string;
  serialNumber: string;
  version: number;
  metadata: {
    timestamp: string;
    component: BomComponent;
    tools: { components: { type: string; name: string }[] }[];
  };
  components: BomComponent[];
  dependencies: { ref: string; dependsOn: string[] }[];
}

/** `React_DOM` -> `React%20DOM`; a scoped name's `/` has to survive as `%2F`. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** `pkg:npm/react@19.2.8`, or `pkg:npm/%40types/react@19.2.18` when scoped. */
export function purl(name: string, version: string): string {
  const slash = name.indexOf("/");
  if (slash === -1) return `pkg:npm/${encodeSegment(name)}@${encodeSegment(version)}`;
  const group = encodeSegment(name.slice(0, slash));
  const bare = encodeSegment(name.slice(slash + 1));
  return `pkg:npm/${group}%2F${bare}@${encodeSegment(version)}`;
}

/** `ssh2@1.17.0` -> `{name, version}`. Scoped names carry a second `@`. */
export function parseResolution(spec: string): { name: string; version: string } | null {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return null;
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** `sha512-<base64>` -> the hex digest CycloneDX carries. */
export function integrityToHash(integrity: string | undefined): { alg: string; content: string } | undefined {
  const match = /^sha512-(.+)$/.exec(integrity ?? "");
  if (!match) return undefined;
  const hex = Buffer.from(match[1]!, "base64").toString("hex");
  return hex.length === 128 ? { alg: "SHA-512", content: hex } : undefined;
}

/**
 * The SPDX id a package declares. npm accepts three shapes for it: the current
 * `license` string, the deprecated `license: {type}` object, and the older
 * `licenses: [{type}]` array that ssh2 still ships. Anything else is reported
 * as absent rather than guessed at.
 */
export function licenseId(manifest: unknown): string | undefined {
  const { license, licenses } = manifest as { license?: unknown; licenses?: unknown };
  if (typeof license === "string") return license;
  if (license && typeof license === "object" && typeof (license as { type?: unknown }).type === "string") {
    return (license as { type: string }).type;
  }
  if (Array.isArray(licenses) && licenses.length > 0) {
    const first = licenses[0] as { type?: unknown };
    if (typeof first?.type === "string") return first.type;
  }
  return undefined;
}

/**
 * Every package manifest in the tree, by package name.
 *
 * Bun's default layout is an isolated store: real packages sit under
 * `node_modules/.bun/<name>@<version>[+peer]/node_modules/<name>`, and each
 * workspace's `node_modules/<name>` is a symlink into it. So the store is
 * scanned as well as the workspace links, and a name already recorded from a
 * shallower location wins. Reading the installed manifests rather than a
 * vendored table means the license reported is what actually shipped.
 */
export function buildLicenseIndex(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const record = (nodeModules: string): void => {
    for (const entry of readdirEntries(nodeModules)) {
      const dir = join(nodeModules, entry);
      if (entry.startsWith("@")) {
        for (const scoped of readdirEntries(dir)) recordOne(found, `${entry}/${scoped}`, join(dir, scoped));
        continue;
      }
      recordOne(found, entry, dir);
    }
  };

  const store = join(root, "node_modules", ".bun");
  for (const isolated of readdirEntries(store)) record(join(store, isolated, "node_modules"));
  for (const dir of [root, ...Object.values(resolveWorkspaceDirs(root))]) record(join(dir, "node_modules"));
  return found;
}

function recordOne(found: Map<string, string>, name: string, dir: string): void {
  if (found.has(name)) return;
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return;
  const license = licenseId(JSON.parse(readFileSync(manifest, "utf8")));
  if (license) found.set(name, license);
}

function readdirEntries(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Workspace directories, so a package hoisted under one of them is found. */
function resolveWorkspaceDirs(root: string): Record<string, string> {
  const dirs: Record<string, string> = {};
  for (const entry of readdirDirs(join(root, "packages"))) dirs[entry] = join(root, "packages", entry);
  return dirs;
}

function readdirDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => existsSync(join(path, name, "package.json")));
  } catch {
    return [];
  }
}

/**
 * The `packages` map is keyed by path, so a bundled dependency appears as
 * `parent/child` while a top-level one appears as `name`. Both hold the same
 * `name@version` in slot 0, so index on that and let the top-level key win.
 */
export function indexByName(lock: Lockfile): Map<string, { name: string; version: string; tuple: LockEntryTuple }> {
  const index = new Map<string, { name: string; version: string; tuple: LockEntryTuple }>();
  for (const [key, tuple] of Object.entries(lock.packages)) {
    const resolved = parseResolution(tuple[0]);
    if (!resolved) continue;
    if (key.includes("/") && index.has(resolved.name)) continue;
    index.set(resolved.name, { ...resolved, tuple });
  }
  return index;
}

/**
 * Everything reachable from a workspace's `dependencies` ships, and everything
 * reachable only from `devDependencies` is build-time. This split is what lets a
 * consumer tell what runs in the image from what only ran in CI.
 */
export function scopeOf(
  lock: Lockfile,
  index: Map<string, { name: string; version: string; tuple: LockEntryTuple }>,
): { prod: Set<string>; dev: Set<string> } {
  const prod = new Set<string>();
  const dev = new Set<string>();

  const walk = (seeds: string[], into: Set<string>): void => {
    const queue = [...seeds];
    while (queue.length > 0) {
      const name = queue.pop()!;
      if (into.has(name)) continue;
      into.add(name);
      const edges = (index.get(name)?.tuple[2] ?? {}) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      for (const group of [edges.dependencies, edges.optionalDependencies]) {
        for (const dep of Object.keys(group ?? {})) queue.push(dep);
      }
    }
  };

  const prodSeeds: string[] = [];
  const devSeeds: string[] = [];
  for (const workspace of Object.values(lock.workspaces)) {
    prodSeeds.push(...Object.keys(workspace.dependencies ?? {}));
    devSeeds.push(...Object.keys(workspace.devDependencies ?? {}));
  }
  walk(prodSeeds, prod);
  walk(devSeeds, dev);
  for (const name of prod) dev.delete(name);
  return { prod, dev };
}

function isDirect(lock: Lockfile, name: string): boolean {
  return Object.values(lock.workspaces).some(
    (workspace) => name in (workspace.dependencies ?? {}) || name in (workspace.devDependencies ?? {}),
  );
}

export function buildBom(
  lock: Lockfile,
  rootPkg: { name: string; version: string; license?: string },
  root: string,
): Bom {
  const index = indexByName(lock);
  const { prod, dev } = scopeOf(lock, index);
  const licenses = buildLicenseIndex(root);

  const components: BomComponent[] = [];
  const seen = new Set<string>();

  for (const { name, version, tuple } of index.values()) {
    const isWorkspace = version.startsWith(WORKSPACE_PREFIX);
    const ref = purl(name, isWorkspace ? (lock.workspaces[version.slice(WORKSPACE_PREFIX.length)]?.version ?? version) : version);
    if (seen.has(ref)) continue;
    seen.add(ref);

    const shipped = isWorkspace || prod.has(name);
    const component: BomComponent = {
      type: "library",
      "bom-ref": ref,
      name,
      version: ref.slice(ref.lastIndexOf("@") + 1),
      purl: ref,
      scope: shipped ? "required" : "optional",
    };
    if (name.startsWith("@")) component.group = name.slice(0, name.indexOf("/"));

    const hash = integrityToHash(tuple[3]);
    if (hash) component.hashes = [hash];

    if (isWorkspace) {
      // A workspace member has no registry metadata, so its own manifest is
      // the only place its license can come from.
      const own = join(root, version.slice(WORKSPACE_PREFIX.length), "package.json");
      const declared = existsSync(own)
        ? licenseId(JSON.parse(readFileSync(own, "utf8"))) ?? rootPkg.license
        : rootPkg.license;
      if (declared) component.licenses = [{ license: { id: declared } }];
    } else {
      const license = licenses.get(name);
      if (license) component.licenses = [{ license: { id: license } }];
    }

    component.properties = [
      { name: "sparktop:direct", value: String(isDirect(lock, name)) },
      { name: "sparktop:buildOnly", value: String(!shipped && dev.has(name)) },
    ];
    components.push(component);
  }

  components.sort((a, b) => a.purl.localeCompare(b.purl));

  const rootRef = purl(rootPkg.name, rootPkg.version);
  const metadataComponent: BomComponent = {
    type: "application",
    "bom-ref": rootRef,
    name: rootPkg.name,
    version: rootPkg.version,
    purl: rootRef,
    scope: "required",
  };
  if (rootPkg.license) metadataComponent.licenses = [{ license: { id: rootPkg.license } }];

  return {
    bomFormat: BOM_FORMAT,
    specVersion: SPEC_VERSION,
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      component: metadataComponent,
      tools: [{ components: [{ type: "application", name: "sparktop scripts/sbom.ts" }] }],
    },
    components,
    dependencies: [],
  };
}

export function findProjectRoot(from: string): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, PROJECT_MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no ${PROJECT_MARKER} found above ${from}`);
    dir = parent;
  }
}

export async function render(root: string): Promise<Bom> {
  const lock = Bun.JSONC.parse(await Bun.file(join(root, PROJECT_MARKER)).text()) as Lockfile;
  const rootPkg = JSON.parse(await Bun.file(join(root, "package.json")).text()) as {
    name: string;
    version: string;
    license?: string;
  };
  return buildBom(lock, rootPkg, root);
}

export const USAGE = `Usage:
  bun scripts/sbom.ts [<path>]

Arguments:
  <path>   Where to write the SBOM (default: <repo>/dist/sbom.cdx.json)

Options:
  -h, --help  Show this help`;

/** A command line that cannot be run, as git reports one. */
const EXIT_USAGE = 2;

export function parseArgs(argv: string[]): { help: boolean; target?: string } {
  if (argv.includes("-h") || argv.includes("--help")) return { help: true };
  /*
   * A flag-looking argument is a mistake, not a filename: `--help` used to be
   * written out as a directory's contents under a file of that name, which
   * reported success and left a stray file where nobody asked for one.
   */
  if (argv.length > 1) throw new UsageError(`unexpected argument '${argv[1]}'`);
  if (argv[0]?.startsWith("-")) throw new UsageError(`unknown option '${argv[0]}'`);
  return { help: false, ...(argv[0] ? { target: argv[0] } : {}) };
}

/** The command line cannot be run as typed. */
export class UsageError extends Error {}

if (import.meta.main) {
  const root = findProjectRoot(dirname(new URL(import.meta.url).pathname));

  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    // Usage goes to stderr, since stdout names the file that was written.
    console.error(`sbom: ${(e as UsageError).message}\n\n${USAGE}`);
    process.exit(EXIT_USAGE);
  }
  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const bom = await render(root);
  const target = args.target ? resolve(args.target) : join(root, "dist", "sbom.cdx.json");
  await Bun.write(target, `${JSON.stringify(bom, null, 2)}\n`);
  process.stdout.write(`${target} (${bom.components.length} components)\n`);
}
