/**
 * Backup and restore of everything sparktop keeps on disk.
 *
 * Two things exist outside the process, and both are unreproducible from the
 * repository:
 *
 *  - `data/sparktop.db`. Weeks of run sessions and downsampled throughput. Its
 *    retention window (30 days by default) is a deletion policy, not a
 *    recovery plan: without a copy, one lost host is the end of the history.
 *  - `config/nodes.json`. The node registry, with SSH credentials sealed under
 *    SPARKTOP_SECRET. Re-entering a fleet is minutes of work; re-entering it
 *    correctly is not, and the registry also carries the ids that history is
 *    keyed by.
 *
 * A backup that has never been restored is a hypothesis, so `backup()` ends by
 * opening its own output and proving it: the copy has to pass an integrity
 * check and hold the same row counts as the source. A file that cannot be read
 * back is a failed backup, and it is deleted rather than left where the next
 * restore would find it.
 *
 * The copy is made with `VACUUM INTO` over a read-only connection, which is
 * SQLite's online backup: it reads a consistent snapshot while the server keeps
 * writing, and it produces a single file with no `-wal` sidecar to lose. A
 * plain file copy of a live database is not this — it captures whatever the
 * writer had flushed and nothing that guarantees they belong together.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "./config.ts";
import { storePath } from "./store.ts";

/** Backups kept per destination by default. */
export const DEFAULT_BACKUP_KEEP = 14;
/** File name of the copy of the history database inside a backup directory. */
export const BACKUP_DB_NAME = "sparktop.db";
/** File name of the copy of the node registry inside a backup directory. */
export const BACKUP_CONFIG_NAME = "nodes.json";
/** File name of the manifest describing what a backup contains. */
export const BACKUP_MANIFEST_NAME = "manifest.json";
const BACKUP_DIR_PREFIX = "sparktop-";

export interface BackupFile {
  name: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  /** Where the source files were read from, for a human reading a restore. */
  source: { dataPath: string; configPath: string };
  files: BackupFile[];
  /** State that a restore cannot recover from this directory alone. */
  notes: string[];
}

export interface BackupOptions {
  /** Defaults to the live store path. */
  dataPath?: string;
  /** Defaults to the live registry path. */
  configPath?: string;
  /** Directory holding one subdirectory per backup. Created if absent. */
  destDir: string;
  /** Backups to keep here; older ones are deleted. */
  keep?: number;
  /** Stamp for the directory name. Injected by tests. */
  now?: Date;
}

export interface BackupResult {
  dir: string;
  manifest: BackupManifest;
  /** Sources that were absent, so a stateless deployment is not an error. */
  skipped: string[];
}

export interface RestoreOptions {
  dataPath?: string;
  configPath?: string;
  /** Required to overwrite a file that exists. */
  force?: boolean;
}

export interface RestoreResult {
  dir: string;
  restored: string[];
  skipped: string[];
}

/** Directory name for a backup taken at `at`: sortable and filesystem safe. */
export function backupStamp(at: Date = new Date()): string {
  return at.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Row counts used to prove a copy carries the data it claimed to. */
function rowCounts(db: Database): { samples: number; runs: number } {
  return {
    samples: db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM samples").get()?.n ?? 0,
    runs: db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM runs").get()?.n ?? 0,
  };
}

function integrity(db: Database): string {
  return String(db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check ?? "");
}

/**
 * Take one backup and verify it before returning.
 *
 * Throws rather than reporting a partial result: a caller (a cron job, a
 * `docker compose exec` run by hand) needs a non-zero exit to notice, and a
 * directory that exists but holds a truncated database is the one outcome
 * worse than no backup at all.
 */
export function backup(opts: BackupOptions): BackupResult {
  const dataPath = opts.dataPath ?? storePath();
  const cfgPath = opts.configPath ?? configPath();
  const stamp = backupStamp(opts.now);
  const dir = join(opts.destDir, `${BACKUP_DIR_PREFIX}${stamp}`);
  const skipped: string[] = [];

  // A retry inside the same second lands on the same name; start clean.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const files: BackupFile[] = [];
  try {
    /*
     * A store that was never written to (SPARKTOP_DATA=off, or an install that
     * has not collected yet) is skipped rather than failed, so the same job
     * works on a stateless deployment.
     */
    if (dataPath !== ":memory:" && existsSync(dataPath) && statSync(dataPath).size > 0) {
      const target = join(dir, BACKUP_DB_NAME);
      const source = new Database(dataPath, { readonly: true });
      try {
        source.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
        const copied = new Database(target, { readonly: true });
        try {
          const check = integrity(copied);
          if (check !== "ok") throw new Error(`copied database failed integrity check: ${check}`);
          const before = rowCounts(source);
          const after = rowCounts(copied);
          if (before.samples !== after.samples || before.runs !== after.runs) {
            throw new Error(
              `copied database is missing rows: ${after.samples}/${after.runs} of ` +
                `${before.samples}/${before.runs} samples/runs`
            );
          }
        } finally {
          copied.close();
        }
      } finally {
        source.close();
      }
      files.push({ name: BACKUP_DB_NAME, bytes: statSync(target).size, sha256: sha256(target) });
    } else {
      skipped.push(dataPath);
    }

    if (existsSync(cfgPath)) {
      const target = join(dir, BACKUP_CONFIG_NAME);
      // The registry holds sealed credentials: readable by the operator taking
      // the backup, and by nobody else.
      copyFileSync(cfgPath, target);
      writeFileSync(target, readFileSync(target), { mode: 0o600 });
      files.push({ name: BACKUP_CONFIG_NAME, bytes: statSync(target).size, sha256: sha256(target) });
    } else {
      skipped.push(cfgPath);
    }

    if (files.length === 0) throw new Error("nothing to back up: neither the history database nor the registry exists");

    const manifest: BackupManifest = {
      version: 1,
      createdAt: (opts.now ?? new Date()).toISOString(),
      source: { dataPath, configPath: cfgPath },
      files,
      notes: [
        "SPARKTOP_SECRET is not in this backup. Without the same value, sealed " +
          "node credentials in " + BACKUP_CONFIG_NAME + " cannot be opened and the nodes must be re-entered.",
        "Keep backups on a different host or volume from the live install: a copy beside the file it " +
          "protects does not survive the loss of that host.",
      ],
    };
    writeFileSync(join(dir, BACKUP_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    pruneBackups(opts.destDir, opts.keep ?? DEFAULT_BACKUP_KEEP);
    return { dir, manifest, skipped };
  } catch (err) {
    // A failed backup is not left where a restore would pick it up as the newest.
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** Delete all but the newest `keep` backup directories, oldest first. */
export function pruneBackups(destDir: string, keep = DEFAULT_BACKUP_KEEP): string[] {
  if (!existsSync(destDir)) return [];
  const dirs = readdirSync(destDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(BACKUP_DIR_PREFIX))
    .map((e) => e.name)
    .sort()
    .reverse();
  const removed: string[] = [];
  for (const name of dirs.slice(keep)) {
    rmSync(join(destDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** Newest backup directory under `destDir`, or null when there is none. */
export function latestBackup(destDir: string): string | null {
  if (!existsSync(destDir)) return null;
  const names = readdirSync(destDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(BACKUP_DIR_PREFIX) && existsSync(join(destDir, e.name, BACKUP_MANIFEST_NAME)))
    .map((e) => e.name)
    .sort();
  return names.length ? join(destDir, names[names.length - 1]!) : null;
}

/** Read a backup's manifest, failing loudly when the directory is not one. */
export function readManifest(dir: string): BackupManifest {
  const path = join(dir, BACKUP_MANIFEST_NAME);
  if (!existsSync(path)) throw new Error(`No ${BACKUP_MANIFEST_NAME} in ${dir}: not a sparktop backup`);
  return JSON.parse(readFileSync(path, "utf8")) as BackupManifest;
}

/**
 * Put a backup back where the server reads it.
 *
 * Verifies checksums and integrity before touching anything, and refuses to
 * overwrite an existing store without `force`: restoring over a live database
 * destroys the very history the restore was meant to rescue, and a mistyped
 * path should not be the thing that does it.
 */
export function restore(dir: string, opts: RestoreOptions = {}): RestoreResult {
  const dataPath = opts.dataPath ?? storePath();
  const cfgPath = opts.configPath ?? configPath();
  const manifest = readManifest(dir);
  const restored: string[] = [];
  const skipped: string[] = [];

  for (const file of manifest.files) {
    const source = join(dir, file.name);
    if (!existsSync(source)) throw new Error(`Backup is incomplete: ${file.name} is listed in the manifest but missing`);
    const size = statSync(source).size;
    if (size !== file.bytes) throw new Error(`${file.name} is ${size} bytes, manifest records ${file.bytes}`);
    if (sha256(source) !== file.sha256) throw new Error(`${file.name} does not match its checksum; the copy is damaged`);
  }

  const dbFile = manifest.files.find((f) => f.name === BACKUP_DB_NAME);
  if (dbFile) {
    const check = new Database(join(dir, BACKUP_DB_NAME), { readonly: true });
    try {
      const result = integrity(check);
      if (result !== "ok") throw new Error(`Backup database failed integrity check: ${result}`);
    } finally {
      check.close();
    }
    if (existsSync(dataPath) && !opts.force) {
      throw new Error(`${dataPath} already exists. Stop sparktop and re-run with --force to overwrite it.`);
    }
    mkdirSync(dirname(dataPath), { recursive: true });
    /*
     * A `-wal` or `-shm` left by the file being replaced describes the old
     * database, and SQLite will replay it into the restored one. The copy in
     * the backup is self-contained, so the sidecars go.
     */
    rmSync(`${dataPath}-wal`, { force: true });
    rmSync(`${dataPath}-shm`, { force: true });
    copyFileSync(join(dir, BACKUP_DB_NAME), dataPath);
    restored.push(dataPath);
  } else {
    skipped.push(dataPath);
  }

  const configFile = manifest.files.find((f) => f.name === BACKUP_CONFIG_NAME);
  if (configFile) {
    if (existsSync(cfgPath) && !opts.force) {
      throw new Error(`${cfgPath} already exists. Stop sparktop and re-run with --force to overwrite it.`);
    }
    mkdirSync(dirname(cfgPath), { recursive: true });
    copyFileSync(join(dir, BACKUP_CONFIG_NAME), cfgPath);
    writeFileSync(cfgPath, readFileSync(cfgPath), { mode: 0o600 });
    restored.push(cfgPath);
  } else {
    skipped.push(cfgPath);
  }

  return { dir, restored, skipped };
}
