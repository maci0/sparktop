/**
 * Host key verification for the SSH connections sparktop opens.
 *
 * Without this, ssh2 completes the handshake against whatever answers on the
 * far end of the address. That is not a theoretical weakness here: every poll
 * is an authenticated shell, and the control plane runs `docker stop`,
 * `docker pull` and `docker compose up` on the far side of the connection. A
 * machine that can answer on the node's address — a spoofed ARP entry, a
 * poisoned DHCP lease, a compromised switch on the management VLAN — would
 * receive the SSH session, the operator's key or password, and every subsequent
 * command.
 *
 * Pinning is trust-on-first-use, the same model OpenSSH uses for a host not yet
 * in `known_hosts`. The first key seen for a `host:port` is recorded; every
 * later connection must present that same key, and a change fails the
 * handshake instead of being retried. A genuine reimage or key rotation
 * therefore shows up as an error on that node rather than as a silent
 * downgrade.
 *
 * Set SPARKTOP_STRICT_HOST_KEYS=1 to refuse any key not already pinned. The
 * default pins on first contact because a cluster of freshly provisioned
 * machines would otherwise not come up at all.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { configPath } from "./config.ts";

export interface PinnedHostKey {
  /** Key type from the key blob, e.g. `ssh-ed25519`. */
  algo: string;
  /** OpenSSH-format `SHA256:<base64>` fingerprint of the whole key blob. */
  fingerprint: string;
  firstSeen: number;
}

type PinFile = Record<string, PinnedHostKey>;

export function hostKeysPath(): string {
  return process.env.SPARKTOP_HOST_KEYS?.trim() || join(dirname(configPath()), "host-keys.json");
}

/**
 * Whether an unpinned host key is refused rather than recorded.
 *
 * The same spellings SPARKTOP_DISABLE_CONTROL takes, and read once at load so
 * a typo is a startup error naming the variable instead of a decision made
 * inside a handshake. Comparing against "1" alone is the wrong way round: an
 * operator who wrote `true` got the one behaviour that silently trusts whatever
 * answers on the node, which is the opposite of what the variable was set for.
 */
const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

export function strictHostKeys(): boolean {
  const raw = process.env.SPARKTOP_STRICT_HOST_KEYS?.trim().toLowerCase();
  if (raw === undefined || raw === "") return false;
  if (TRUTHY.has(raw)) return true;
  if (FALSY.has(raw)) return false;
  throw new Error(
    `SPARKTOP_STRICT_HOST_KEYS must be 1, 0, true, false, yes, no, on or off, got ${JSON.stringify(raw)}`
  );
}

const STRICT = strictHostKeys();

/**
 * The leading SSH string in a public key blob: the algorithm name.
 *
 * The blob ssh2 hands the verifier is the same one `ssh-keygen -lf` hashes, so
 * reading its first field is enough to name the key type.
 */
function blobAlgo(blob: Buffer): string {
  if (blob.length < 4) return "unknown";
  const len = blob.readUInt32BE(0);
  if (len === 0 || len > blob.length - 4) return "unknown";
  return blob.subarray(4, 4 + len).toString("utf8");
}

/** OpenSSH fingerprint: base64(sha256(blob)), unpadded, prefixed `SHA256:`. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** Pins, held for the process and written back through a temp file. */
let cache: PinFile | null = null;
let cachePath: string | null = null;

function load(): PinFile {
  const path = hostKeysPath();
  if (cache && cachePath === path) return cache;
  cachePath = path;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    cache = typeof parsed === "object" && parsed !== null ? (parsed as PinFile) : {};
  } catch {
    // No pin file yet, or one unreadable. Either way there is nothing to check
    // against yet, and the first connection repopulates it.
    cache = {};
  }
  return cache;
}

function save(pins: PinFile): void {
  const path = hostKeysPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(pins, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    // A half-written pin file is of no use to anyone, and this runs inside a
    // handshake: leaving it behind would accumulate a stray file per failed
    // write rather than report the one that failed.
    rmSync(tmp, { force: true });
    throw err;
  }
  cache = pins;
  cachePath = path;
}

/** The key currently pinned for a host, if any. Exported for diagnostics. */
export function pinnedHostKey(host: string, port = 22): PinnedHostKey | undefined {
  return load()[`${host}:${port}`];
}

/**
 * An ssh2 `hostVerifier` for one node.
 *
 * Returns false on a mismatch, which fails the handshake and surfaces on the
 * node as an error rather than as a working connection to the wrong machine.
 * The detail is written to the log here because ssh2's own rejection message
 * carries no fingerprint, and the fingerprint is the one thing an operator
 * needs in order to decide whether the change was expected.
 */
export function hostKeyVerifier(host: string, port = 22): (key: Buffer) => boolean {
  const id = `${host}:${port}`;
  return (key: Buffer): boolean => {
    const algo = blobAlgo(key);
    const got = fingerprint(key);
    const pins = load();
    const known = pins[id];

    if (!known) {
      if (STRICT) {
        console.error(
          `sparktop: refusing unpinned host key for ${id} (${algo} ${got}); ` +
            "SPARKTOP_STRICT_HOST_KEYS is set"
        );
        return false;
      }
      console.error(`sparktop: pinning host key for ${id}: ${algo} ${got}`);
      save({ ...pins, [id]: { algo, fingerprint: got, firstSeen: Date.now() } });
      return true;
    }

    if (known.fingerprint === got && known.algo === algo) return true;
    console.error(
      `sparktop: host key for ${id} changed: expected ${known.algo} ${known.fingerprint}, ` +
        `got ${algo} ${got}. If this is a deliberate reimage, remove the pin to accept the new key.`
    );
    return false;
  };
}

/** Forget a pin, so the next connection records whatever key answers. */
export function forgetHostKey(host: string, port = 22): void {
  const pins = { ...load() };
  delete pins[`${host}:${port}`];
  save(pins);
}
