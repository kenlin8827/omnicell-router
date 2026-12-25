import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

export function snapshotOwnerHash(keyId: string): string {
  return createHash('sha256').update(JSON.stringify(['snapshot', keyId])).digest('hex');
}

/**
 * The owner hash a record carries when it was written with NO principal (an
 * unauthenticated transport, or a pre-upgrade turn stamped by the new writer).
 * It names nobody, so it is unattributable exactly like a record with no
 * ownerHash at all.
 */
export const UNATTRIBUTED_OWNER_HASH = snapshotOwnerHash('');

function signature(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Expected a regular session archive');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

export interface SessionArchiveInspection {
  /** Re-checks that no archive appeared, disappeared, or changed since the scan. */
  unchanged: () => boolean;
  /** Distinct non-empty `apiKey.id` values observed across capture archives. */
  captureOwners: Set<string>;
  /** Distinct non-unattributed `ownerHash` values observed in the snapshot transcript. */
  snapshotOwnerHashes: Set<string>;
  /** True when the archive contents were structurally valid for this session id. */
  valid: boolean;
}

/**
 * Scan the complete archive (including records outside the UI read window) and
 * collect principal evidence plus a synchronous TOCTOU signature verifier.
 *
 * When `keyId` is non-empty, ownership is checked strictly against it. When
 * `keyId` is empty (cold session with no live/in-memory owner), the caller
 * reconciles `captureOwners` and `snapshotOwnerHashes` against every other
 * cold store so a single-owner cold session remains deletable while any
 * multi-owner conflict still fails closed.
 */
export async function inspectSessionArchivesDetailed(
  id: string, keyId: string, transcript: string, captures: () => string[],
): Promise<SessionArchiveInspection> {
  const files = [transcript, ...captures().sort()];
  const before = files.map(signature);
  const owner = keyId ? snapshotOwnerHash(keyId) : '';
  const captureOwners = new Set<string>();
  const snapshotOwnerHashes = new Set<string>();
  let valid = true;
  for (const [index, file] of files.entries()) {
    if (!before[index]) continue;
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          valid = false;
          break;
        }
        if (!record || typeof record !== 'object') {
          valid = false;
          break;
        }
        if (index === 0) {
          const recorded = record.ownerHash;
          if (typeof recorded === 'string' && recorded !== '' && recorded !== UNATTRIBUTED_OWNER_HASH) {
            snapshotOwnerHashes.add(recorded);
            if (owner && recorded !== owner) {
              valid = false;
              break;
            }
          } else if (recorded !== undefined && recorded !== '' && recorded !== UNATTRIBUTED_OWNER_HASH) {
            valid = false;
            break;
          }
          if (record.kind !== 'incomplete' && (record.kind !== 'turn' || record.sessionId !== id)) {
            valid = false;
            break;
          }
        } else {
          if (record.sessionId !== id) {
            valid = false;
            break;
          }
          if (record.eventType !== 'archive-overflow') {
            const recorded = record.apiKey?.id;
            if (typeof recorded === 'string' && recorded !== '') {
              captureOwners.add(recorded);
              if (keyId && isOtherOwner(recorded, keyId)) {
                valid = false;
                break;
              }
            }
          }
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    if (!valid) break;
  }
  return {
    valid,
    captureOwners,
    snapshotOwnerHashes,
    unchanged: () => {
      const current = [transcript, ...captures().sort()];
      return current.length === files.length && files.every((file, i) =>
        current[i] === file && signature(file) === before[i]);
    },
  };
}

/**
 * Validate the complete archive, including records outside the UI read window.
 * Keep a final synchronous check so an append during a later scan invalidates
 * the whole branch before the first deletion.
 *
 * OWNERSHIP IS EVIDENCE, NEVER A REQUIREMENT: a record that positively names a
 * DIFFERENT principal refuses the branch; a record that names none (written
 * before ownership existed, or by an unauthenticated transport) is
 * unattributable and never blocks — that is exactly what the pre-ownership
 * gateway deleted, so refusing it would make every session undeletable after
 * an upgrade.
 */
export async function inspectSessionArchives(
  id: string, keyId: string, transcript: string, captures: () => string[],
): Promise<() => boolean> {
  const res = await inspectSessionArchivesDetailed(id, keyId, transcript, captures);
  if (!res.valid) return () => false;
  return res.unchanged;
}

/** A record blocks only when it positively names a principal other than `keyId`. */
function isOtherOwner(recorded: unknown, keyId: string): boolean {
  return typeof recorded === 'string' && recorded !== '' && recorded !== keyId;
}
