import crypto from 'node:crypto';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { APP_VERSION } from '../version.js';
import { mediaKeysOf } from './media.js';
import type { SessionSnapshotStore } from './store.js';
import {
  SNAPSHOT_BUNDLE_FORMAT,
  SNAPSHOT_BUNDLE_VERSION,
  SNAPSHOT_SCHEMA,
  type SnapshotBundleManifest,
  type SnapshotTurn,
} from './types.js';

/**
 * Portable session handoff bundle (ADR-0038) — format `ocr-session` v1.
 *
 * A zip of `manifest.json` + `transcript.jsonl` (the exact per-record lines the
 * store already holds) + `media/<sha256>.<ext>` for every payload the
 * transcript references. Deliberately its OWN envelope, not the env book-set
 * (`ocr-env`): that archive's payload whitelist is a closed two-key set and
 * explicitly excludes captured/session bytes (ADR-0007), so folding a
 * transcript into it would require reopening a decision that exists precisely
 * to keep secrets out of a shared book-set. A session bundle carries
 * conversation text, is operator-initiated per session, and never touches the
 * env archive pipeline.
 *
 * Integrity: every payload key gets a `sha256:<hex>` in the manifest and the
 * import re-verifies it byte-for-byte before writing anything — a truncated or
 * tampered bundle is refused whole, never half-imported.
 */

export const TRANSCRIPT_ENTRY = 'transcript.jsonl';
export const MANIFEST_ENTRY = 'manifest.json';
const MEDIA_PREFIX = 'media/';
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const sha256Entry = (text: string): string => 'sha256:' + crypto.createHash('sha256').update(strToU8(text)).digest('hex');
const sha256Bytes = (bytes: Uint8Array): string => 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');

export class SessionBundleError extends Error {
  readonly code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.code = code;
  }
}

/** Build a bundle from a stored session. Refuses an incomplete session. */
export function buildSessionBundle(store: SessionSnapshotStore, sessionId: string): Uint8Array {
  const snap = store.read(sessionId);
  if (!snap || !snap.turns.length) {
    throw new SessionBundleError(`Session '${sessionId}' has no snapshot transcript`, 404);
  }
  if (snap.incomplete) {
    // A cap-halted session is NOT exportable: its transcript stops mid-turn, so
    // replaying it would either fail upstream or silently drop a step. Say so
    // instead of shipping a broken conversation.
    throw new SessionBundleError(
      `Session '${sessionId}' is incomplete (${snap.incomplete.reason} at turn ${snap.incomplete.turnIndex ?? 'none'}) — it cannot be exported as a faithful transcript`,
      409
    );
  }

  const transcript = snap.turns.map((t) => JSON.stringify(t)).join('\n') + '\n';
  const entries: Zippable = { [TRANSCRIPT_ENTRY]: strToU8(transcript) };
  const checksums: Record<string, string> = { [TRANSCRIPT_ENTRY]: sha256Entry(transcript) };

  // Collect every media key referenced across the whole transcript.
  const keys = new Set<string>();
  for (const turn of snap.turns) for (const k of mediaKeysOf(turn.media)) keys.add(k);
  let mediaCount = 0;
  for (const key of keys) {
    const raw = store.readMediaByKey(key);
    if (!raw) continue; // payload evicted by the sweep — the transcript still references it, import will surface the gap
    const name = MEDIA_PREFIX + key;
    const body = new Uint8Array(raw);
    entries[name] = body;
    checksums[name] = sha256Bytes(body);
    mediaCount++;
  }

  const manifest: SnapshotBundleManifest = {
    format: SNAPSHOT_BUNDLE_FORMAT,
    version: SNAPSHOT_BUNDLE_VERSION,
    schema: SNAPSHOT_SCHEMA,
    sessionId,
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    turns: snap.turns.length,
    media: mediaCount,
    checksums,
  };
  entries[MANIFEST_ENTRY] = strToU8(JSON.stringify(manifest, null, 2));
  return zipSync(entries, { level: 6 });
}

export interface ParsedSessionBundle {
  manifest: SnapshotBundleManifest;
  turns: SnapshotTurn[];
  media: Map<string, Uint8Array>;
}

/**
 * Parse + verify a bundle. Everything is checked before the caller writes:
 * manifest shape, schema match, per-entry checksums, then turn validity. A
 * bundle that fails any check is refused whole.
 */
export function parseSessionBundle(bytes: Uint8Array): ParsedSessionBundle {
  if (bytes.byteLength > MAX_TOTAL_BYTES) {
    throw new SessionBundleError(`Session bundle exceeds the ${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)} MB limit`, 413);
  }
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch {
    throw new SessionBundleError('Session bundle is not a readable zip', 400);
  }
  const manifestRaw = files[MANIFEST_ENTRY];
  const transcriptRaw = files[TRANSCRIPT_ENTRY];
  if (!manifestRaw || !transcriptRaw) {
    throw new SessionBundleError(`Session bundle must contain ${MANIFEST_ENTRY} and ${TRANSCRIPT_ENTRY}`, 400);
  }
  let manifest: SnapshotBundleManifest;
  try {
    manifest = JSON.parse(Buffer.from(manifestRaw).toString('utf8')) as SnapshotBundleManifest;
  } catch {
    throw new SessionBundleError(`${MANIFEST_ENTRY} is not valid JSON`, 400);
  }
  if (manifest?.format !== SNAPSHOT_BUNDLE_FORMAT) {
    throw new SessionBundleError(`Not an ${SNAPSHOT_BUNDLE_FORMAT} bundle (format=${String(manifest?.format)})`, 400);
  }
  if (manifest.version > SNAPSHOT_BUNDLE_VERSION) {
    throw new SessionBundleError(`Session bundle version ${manifest.version} is newer than this build supports`, 400);
  }
  if (manifest.schema !== SNAPSHOT_SCHEMA) {
    throw new SessionBundleError(`Session bundle schema ${String(manifest.schema)} is not supported (expected ${SNAPSHOT_SCHEMA})`, 400);
  }

  // Verify checksums for every declared entry, and refuse unknown entries so a
  // bundle cannot smuggle files past the whitelist (mirrors the env-archive
  // import guard's spirit).
  const declared = manifest.checksums ?? {};
  for (const [name, checksum] of Object.entries(declared)) {
    const body = files[name];
    if (!body) throw new SessionBundleError(`Session bundle is missing a declared entry '${name}'`, 400);
    if (body.byteLength > MAX_ENTRY_BYTES) throw new SessionBundleError(`Session bundle entry '${name}' is too large`, 413);
    if (sha256Bytes(body) !== checksum) {
      throw new SessionBundleError(`Session bundle entry '${name}' failed its checksum — truncated or tampered`, 400);
    }
  }
  for (const name of Object.keys(files)) {
    if (name === MANIFEST_ENTRY || name === TRANSCRIPT_ENTRY) continue;
    if (!declared[name]) throw new SessionBundleError(`Session bundle carries an undeclared entry '${name}'`, 400);
    if (!name.startsWith(MEDIA_PREFIX)) throw new SessionBundleError(`Session bundle entry '${name}' is outside the whitelist`, 400);
  }

  const turns: SnapshotTurn[] = [];
  for (const line of Buffer.from(transcriptRaw).toString('utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SessionBundleError('Transcript contains a malformed line', 400);
    }
    const t = parsed as SnapshotTurn;
    if (t?.kind !== 'turn' || t.schema !== SNAPSHOT_SCHEMA || typeof t.sessionId !== 'string') {
      throw new SessionBundleError('Transcript contains an invalid turn record', 400);
    }
    turns.push(t);
  }
  if (!turns.length) throw new SessionBundleError('Transcript carries no turns', 400);
  if (manifest.turns !== turns.length) {
    throw new SessionBundleError(`Manifest declares ${manifest.turns} turns but the transcript carries ${turns.length}`, 400);
  }

  const media = new Map<string, Uint8Array>();
  for (const name of Object.keys(declared)) {
    if (!name.startsWith(MEDIA_PREFIX)) continue;
    media.set(name.slice(MEDIA_PREFIX.length), files[name]!);
  }
  return { manifest, turns, media };
}

/** Suggested download file name for a session bundle. */
export function sessionBundleName(sessionId: string): string {
  const safe = sessionId.replace(/[^\w.@:-]/g, '_').slice(0, 80) || 'session';
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${safe}-${today}.ocr_session.zip`;
}
