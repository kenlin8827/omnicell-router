import { existsSync, rmSync } from 'node:fs';
import { openJsonStore, type JsonStore } from '../kv/json-store.js';

/**
 * The environment-advisory acknowledgement LEDGER (ADR-0042) — the escape hatch
 * a SOFT warning needs.
 *
 * A package judges its own machine prerequisites, and a package can be wrong: a
 * client installed somewhere its path table does not look, a version string it
 * fails to parse, a region it did not consider. Without a way to silence that,
 * a wrong verdict is a permanent badge the operator cannot clear by doing the
 * right thing — the misjudgment failure this whole mechanism exists to avoid.
 *
 * Two rules keep it honest rather than a hole:
 *
 *  - It NEVER changes what the engine does. `loaded`, `disabled`, routes and
 *    wires are untouched; an acknowledgement only removes a badge from a
 *    PACKAGE'S ADVISORY, and the panel still lists the report as ignored.
 *  - It EXPIRES with the package VERSION, because a new build may change its
 *    requirements or fix the probe. `(pluginId, version, codes)` is the key on
 *    purpose: "I disagree with this verdict" must not become "never tell me
 *    about this again".
 *
 * This module is pure state handling over a caller-supplied path: the ROOT is
 * `pluginsRoot()` in `host.ts`, and duplicating that resolution here would be
 * the drift twin AGENTS.md forbids (its `OCR_PLUGINS_DIR` override is what a
 * test sandbox depends on).
 */

export interface PluginEnvironmentAck {
  /** The package version the acknowledgement was made against. */
  version: string;
  /** Advisory codes the operator dismissed for THAT version. */
  codes: string[];
}

export type EnvironmentAckBook = Record<string, PluginEnvironmentAck>;

function sanitize(raw: unknown): EnvironmentAckBook {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: EnvironmentAckBook = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.version !== 'string' || entry.version === '') continue;
    const codes = Array.isArray(entry.codes)
      ? entry.codes.filter((c): c is string => typeof c === 'string' && c !== '')
      : [];
    // A record with no codes says nothing; dropping it keeps "absent" the only
    // spelling of "no acknowledgements".
    if (codes.length > 0) out[id] = { version: entry.version, codes };
  }
  return out;
}

export function readEnvironmentAcks(file: string): EnvironmentAckBook {
  return readFrom(ackStore(file));
}

/**
 * One handle per turn: the aside armed by a read belongs to the write that
 * follows it, so a caller that reads then writes must use the same handle.
 */
function ackStore(file: string): JsonStore {
  return openJsonStore({ filePath: file, logTag: '[environment-ack]' });
}

/** Anything but a JSON object (an array included) is not an ack book. */
function storedBook(parsed: unknown): EnvironmentAckBook | null {
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as EnvironmentAckBook) : null;
}

function readFrom(store: JsonStore): EnvironmentAckBook {
  const outcome = store.load(storedBook);
  return outcome.status === 'ok' ? sanitize(outcome.value) : {};
}

function writeEnvironmentAcks(store: JsonStore, file: string, book: EnvironmentAckBook): void {
  // Empty bookkeeping is NO bookkeeping — the same rule `writeDisabled` and
  // `writeRegistrations` follow.
  if (Object.keys(book).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  store.write(book);
}

/**
 * The codes the operator dismissed FOR THIS VERSION of one package.
 *
 * A version mismatch answers an empty set WITHOUT deleting the record: an entry
 * made against 0.3.1 keeps describing 0.3.1 if that build is reinstalled, and a
 * genuine upgrade stops applying it — which is the expiry this file is for.
 */
export function activeEnvironmentAcks(
  file: string,
  id: string,
  version: string
): string[] {
  const entry = readEnvironmentAcks(file)[id];
  return entry && entry.version === version ? [...entry.codes] : [];
}

/** Add `codes` to one package's acknowledgement for `version`, replacing a
 *  record made against another version (those decisions described another
 *  build). Returns the book that was written. */
export function acknowledgeEnvironment(
  file: string,
  id: string,
  version: string,
  codes: readonly string[]
): EnvironmentAckBook {
  const store = ackStore(file);
  const book = readFrom(store);
  const previous = book[id];
  const merged = new Set<string>(previous?.version === version ? previous.codes : []);
  for (const code of codes) if (typeof code === 'string' && code !== '') merged.add(code);
  if (merged.size === 0) delete book[id];
  else book[id] = { version, codes: [...merged] };
  writeEnvironmentAcks(store, file, book);
  return book;
}

/** Drop every acknowledgement for one package — the console's "show these
 *  again", and what uninstall does so a reinstall starts clean. */
export function clearEnvironmentAcks(file: string, id: string): EnvironmentAckBook {
  const store = ackStore(file);
  const book = readFrom(store);
  if (!book[id]) return book;
  delete book[id];
  writeEnvironmentAcks(store, file, book);
  return book;
}

/** Whether an acknowledgement record exists for one package (fresh or made
 *  against another version) — the console uses it to offer "show ignored". */
export function hasEnvironmentAck(file: string, id: string): boolean {
  return existsSync(file) && Object.hasOwn(readEnvironmentAcks(file), id);
}
