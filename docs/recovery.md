# Recovery

What sparktop keeps, what survives losing it, and how to get it back.

## What state exists

Two things, both on the machine that runs the collector, and neither is in the
repository:

| What | Where | Cost of losing it |
|---|---|---|
| History database | `$SPARKTOP_DATA`, default `./data/sparktop.db` | Every run session and every downsampled sample. Not reconstructable: it is a record of what the fleet did, not a description of it. |
| Node registry | `$SPARKTOP_CONFIG`, default `./config/nodes.json` | The list of nodes, their ids and their sealed SSH credentials. Re-enterable, but the ids are what history is keyed by, so new ids orphan the old runs. |
| `SPARKTOP_SECRET` | your `.env` | Every sealed password and passphrase. **Not backed up.** Without the same value, `nodes.json` is unreadable and the nodes must be re-entered with keys. |
| SSH private key | `./config/id_ed25519` | Access to every node. Re-generate and re-authorise with `ssh-copy-id`. |
| Host key pins | `$SPARKTOP_HOST_KEYS`, default `./config/host-keys.json` | Which SSH key each host was first seen with. **Not in any backup.** A new host re-pins on first contact, or refuses every connection under `SPARKTOP_STRICT_HOST_KEYS=1`. |

The live charts, the update cache and the current snapshot are in memory and
rebuild themselves within one poll interval. Nothing else is stored: there is no
queue, no cache directory, and no second database.

## What is protected, and what is not

- **Mostly protected against a bad deploy.** Migrations add nullable columns and
  indexes idempotently, so an older version keeps reading the rows. One is not
  read-only: it deletes duplicate `(ts, endpoint_id)` sample rows before
  creating the unique index that forbids them. That delete is permanent and does
  not come back on rollback.
- **Protected against a process crash.** WAL journalling, so an interrupted
  write costs the current sample and nothing else.
- **Not protected against a lost disk or host** until you have run a backup.
  Retention (`SPARKTOP_RETENTION_DAYS`, 30 days by default) deletes old rows on
  purpose; it is a size policy, not a copy.
- **Not protected against deletion of the live files.** Both paths are writable
  by the same user that serves the dashboard. A backup on a different host is
  the only thing that survives that.
- **Retention is not a safety net.** Pruning runs hourly against the timestamp
  of the snapshot being written, which is the collector's own wall clock, so a
  host whose clock jumps forward prunes history that is still current.

## RPO and RTO

Set by how often you run the backup, not by the software:

- **RPO**: the gap between the newest backup and the moment of the incident.
  Hourly means an hour of history; daily means a day. There is no point-in-time
  recovery, so a gap cannot be recovered afterwards.
- **RTO**: a restore is one command and a few seconds per 10 MB or so of
  database, then a restart. The long pole is having the backups off the host
  that died.

## Taking a backup

```bash
bun run backup                          # to ./backups (or $SPARKTOP_BACKUP_DIR)
bun scripts/backup.ts --dest /mnt/nas/sparktop --keep 30
```

In the container:

```bash
docker compose exec sparktop bun run backup
```

Every run reopens the copy it just made, runs an integrity check on it and
compares its row counts with the source. A backup that fails any of those is
deleted rather than left where a restore would find it, and the command exits
non-zero, so a cron entry or an alert on the exit code is enough to notice.

Schedule it, for example:

```cron
17 * * * *  cd /opt/sparktop && /usr/local/bin/bun run backup --dest /mnt/nas/sparktop
```

The destination should be a different disk, host or NAS from the live install.
A copy in the same directory as the file it protects survives neither a failed
disk nor a stray `rm -rf`.

## Verifying a backup

```bash
bun scripts/backup.ts --verify           # newest backup under the destination
bun scripts/backup.ts --verify /path/to/sparktop-2026-09-29_10-00-00
```

Checksums are verified, the database is integrity-checked and opened, and
nothing is written to the live paths. It reads the backup back through the
restore path into a scratch directory beside the backup and deletes that
afterwards, so the destination needs free space for a second copy while the
check runs. The unit tests in `packages/core/src/backup.test.ts` do the same
round trip against a real database, so the restore path is exercised on every
`bun test` rather than first during an incident.

## Restoring

Stop the collector first. A server writing to the file while it is replaced is
how a restore becomes a second loss.

```bash
docker compose stop sparktop             # or: Ctrl-C the server
bun scripts/backup.ts --restore          # newest backup, refuses to overwrite
bun scripts/backup.ts --restore /path/to/sparktop-2026-09-29_10-00-00 --force
docker compose start sparktop
```

Then check it:

```bash
curl -s -H "Authorization: Bearer $SPARKTOP_TOKEN" \
  http://localhost:5757/api/runs | head -c 400
```

Runs you recognise, dated before the incident, mean the restore worked.

The restore refuses to overwrite an existing store without `--force`, verifies
every checksum before touching anything, and deletes the `-wal` and `-shm`
sidecars of the file it replaces. Leaving them would replay the old database's
pages into the restored one, which corrupts it silently.

### If the registry restored but the nodes are all in error

`SPARKTOP_SECRET` is not in the backup. It has to be the same value that was
used when the password was stored. With the wrong one, decryption fails and
every node reports an authentication error. Find the old value; there is no
recovery for it, which is why it belongs in a password manager rather than only
in the `.env` beside the container.

## Recovering a corrupted store

There is no point-in-time recovery: a bad version writing bad rows for an hour
is repaired by restoring the last good backup, and everything recorded since is
gone. Prune deletes whole rows and the copy is a consistent snapshot, so a
restore puts back a store that was internally consistent at the backup's
timestamp.

To keep the bad hour for inspection, stop the server and copy the damaged file
somewhere else first:

```bash
cp data/sparktop.db /mnt/nas/sparktop.db.corrupt.$(date +%s)
```

## Moving to a new host

The two state files and the secret are the whole migration. On the new host:

```bash
export SPARKTOP_DATA=/var/lib/sparktop/sparktop.db
export SPARKTOP_CONFIG=/etc/sparktop/nodes.json
export SPARKTOP_SECRET=<the old value>
bun scripts/backup.ts --restore --dest /mnt/nas/sparktop --force
```

Nothing is host-specific inside them, and nothing in the store records where it
was collected.

The host key pin file is not part of that. If you run with
`SPARKTOP_STRICT_HOST_KEYS=1`, copy it across before starting or every
connection is refused until the pins are re-seeded.
