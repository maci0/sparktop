#!/usr/bin/env bun
/**
 * Backup and restore from the command line.
 *
 *   bun scripts/backup.ts                       # back up to ./backups
 *   bun scripts/backup.ts --dest /mnt/nas/sparktop
 *   bun scripts/backup.ts --keep 30
 *   bun scripts/backup.ts --restore             # newest backup under --dest
 *   bun scripts/backup.ts --restore /mnt/nas/sparktop/sparktop-2026-09-29_10-00-00
 *   bun scripts/backup.ts --verify              # check the newest backup only
 *
 * The destination defaults to $SPARKTOP_BACKUP_DIR, then to ./backups. In the
 * container both the store and the backups are volumes:
 *
 *   docker compose exec sparktop bun run backup
 *
 * Exits 2 on a command line that cannot be run and 1 on a failure, so a cron
 * entry or a container health hook notices a missed or broken backup instead
 * of leaving it for the incident.
 * `--restore` refuses to overwrite a live store without `--force`, and
 * sparktop must be stopped for the duration: a server writing to the file while
 * it is replaced is how a restore turns into a second loss.
 */

import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { backup, latestBackup, readManifest, restore, BACKUP_DB_NAME } from "@sparktop/core";

const repo = resolve(import.meta.dir, "..");
const usage = `usage: bun scripts/backup.ts [--dest <dir>] [--keep <n>]
       bun scripts/backup.ts --restore [<dir>] [--force]
       bun scripts/backup.ts --verify [<dir>]

  --dest <dir>   where backups live (default: \$SPARKTOP_BACKUP_DIR, then
                 ./backups)
  --keep <n>     backups to retain (default: 14)
  --restore      restore into the live config and data paths
  --verify       read the newest backup back through a scratch copy and report;
                 the live paths are never touched
  --force        overwrite an existing live store

Exits 2 on a command line that cannot be run, 1 on a failed backup.
`;

/** A command line that cannot be run, as git reports one. */
const EXIT_USAGE = 2;

/** Options take a value; the first bare argument names a backup directory. */
const FLAGS_WITH_VALUE = new Set(["--dest", "--keep"]);
const BOOLEAN_FLAGS = new Set(["--restore", "--verify", "--force"]);
const DEFAULT_KEEP = 14;

const args = process.argv.slice(2);

/*
 * Usage goes to stderr with exit 2, as it does in the TUI and the server: a
 * wrong command line is a different class of failure from a backup that could
 * not be taken, and a caller watching the exit code can tell them apart.
 */
function usageError(message: string): never {
  console.error(`backup: ${message}\n\n${usage}`);
  process.exit(EXIT_USAGE);
}

// Help wins over anything else on the line, so a mistake earlier in the
// arguments does not stand between the reader and the text explaining them.
if (args.includes("-h") || args.includes("--help")) {
  console.log(usage);
  process.exit(0);
}

const opts = new Map<string, string>();
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (!arg.startsWith("-")) {
    positional.push(arg);
    continue;
  }
  /*
   * A flag the parser does not know is rejected rather than ignored: `--restor`
   * that silently backed up instead of restoring would copy a live store over
   * itself and report success, which is the worst outcome this script has.
   */
  if (BOOLEAN_FLAGS.has(arg)) {
    opts.set(arg, "1");
    continue;
  }
  if (!FLAGS_WITH_VALUE.has(arg)) usageError(`unknown option '${arg}'`);
  const v = args[++i];
  if (v === undefined || v.startsWith("-")) usageError(`${arg} needs a value`);
  opts.set(arg, v);
}
// Every mode acts on one backup directory, so a second bare argument is a
// command line that cannot be run rather than one that quietly ignores it.
if (positional.length > 1) usageError(`unexpected argument '${positional[1]}'`);

const flag = (name: string): boolean => opts.has(name);
const value = (name: string): string | undefined => opts.get(name);

const dest = resolve(value("--dest") ?? process.env.SPARKTOP_BACKUP_DIR ?? join(repo, "backups"));
const keep = Number(value("--keep") ?? DEFAULT_KEEP);
if (!Number.isInteger(keep) || keep < 1) usageError(`--keep must be a positive integer, got '${value("--keep")}'`);

const target = positional[0];
const mode = flag("--verify") ? "verify" : flag("--restore") ? "restore" : "backup";

try {
  if (flag("--verify")) {
    const dir = resolve(target ?? latestBackup(dest) ?? "");
    if (!target && !existsSync(dir)) throw new Error(`No backup found under ${dest}`);
    const manifest = readManifest(dir);
    // restore() into a scratch pair proves the files load. The scratch holds a
    // full copy of the backup, so it is removed on the failing path too: a
    // failed verify that quietly left one beside the backup doubles what the
    // destination holds, and nothing later reports it.
    const scratch = `${dir}.verify`;
    let result;
    try {
      result = restore(dir, { dataPath: join(scratch, "sparktop.db"), configPath: join(scratch, "nodes.json") });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    console.log(`ok  ${dir}`);
    console.log(`    taken ${manifest.createdAt}`);
    for (const f of manifest.files) console.log(`    ${f.name}  ${f.bytes} bytes  ${f.sha256.slice(0, 12)}`);
    for (const s of result.skipped) console.log(`    not restored: ${s}`);
    process.exit(0);
  }

  if (flag("--restore")) {
    const dir = resolve(target ?? latestBackup(dest) ?? "");
    if (!target && !existsSync(dir)) throw new Error(`No backup found under ${dest}`);
    const result = restore(dir, { force: flag("--force") });
    console.log(`restored from ${dir}`);
    for (const p of result.restored) console.log(`  ${p}`);
    for (const s of result.skipped) console.log(`  not present in this backup: ${s}`);
    console.log("  start sparktop and check /api/runs for the restored history");
    process.exit(0);
  }

  const result = backup({ destDir: dest, keep });
  console.log(`backed up to ${result.dir}`);
  for (const f of result.manifest.files) console.log(`  ${f.name}  ${f.bytes} bytes  ${f.sha256.slice(0, 12)}`);
  for (const s of result.skipped) console.log(`  not present: ${s}`);
  if (result.manifest.files.some((f) => f.name === BACKUP_DB_NAME)) {
    console.log("  reopened and checked: the copy loads and holds every row the source did");
  }
  process.exit(0);
} catch (err) {
  console.error(`${mode} failed: ${(err as Error).message}`);
  process.exit(1);
}
